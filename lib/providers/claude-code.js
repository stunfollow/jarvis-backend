'use strict';
// Claude Code provider:长会话 stream-json(参考社区成熟方案)。
// - 进程常驻:一次 spawn,多次 sendText(stdin 写),CC 自己记住上下文
// - --permission-prompt-tool stdio:权限请求走 stdio,避免 cc 等待交互输入卡死
// - 事件流解析:assistant text 流式推送 + result 兜底提取
// - 崩溃才重建 + 拼最近历史恢复

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const log = require('../log');
const { diagnose, safeLog } = require('../diagnose');
const { signalTree } = require('../kill-tree');

// 按 resolve_paths 顺序找可执行文件;找不到回退到 PATH 命令
function resolveBinary(fw) {
  const { command, resolve_paths = [] } = fw.worker_binary || {};
  for (const p of resolve_paths) {
    const expanded = p.replace(/^~/, os.homedir());
    if (fs.existsSync(expanded)) return expanded;
  }
  return command;
}

// 解析 ${AW_*} 占位符。env_inject 声明的来源从这里取值。
function resolvePlaceholders(str, ctx) {
  if (typeof str !== 'string') return str;
  return str.replace(/\$\{AW_([A-Z_]+)\}/g, (_, name) => {
    const v = ctx[`AW_${name}`];
    return v === undefined || v === null ? '' : String(v);
  });
}

// 从 dot path 取值:agents.<id>.cwd → ctx.agents.<id>.cwd;支持 [-1]
function getByPath(obj, dotPath, ctx) {
  const segs = dotPath.split('.');
  let cur = ctx;
  for (let seg of segs) {
    const arrMatch = seg.match(/^(\w+)\[(-?\d+)\]$/);
    if (arrMatch) {
      cur = cur?.[arrMatch[1]];
      const idx = Number(arrMatch[2]);
      cur = cur?.[idx < 0 ? cur.length + idx : idx];
    } else {
      cur = cur?.[seg];
    }
    if (cur === undefined || cur === null) return undefined;
  }
  return cur;
}

// 消息内容 → 纯文本(拼所有 text block + tool_use 摘要)
function contentToText(content) {
  if (!Array.isArray(content)) {
    if (typeof content === 'string' && content.trim() && content.trim() !== 'undefined') return content;
    return '';
  }
  return content
    .map((c) => {
      if (c.type === 'text') {
        const t = (c.text || '').trim();
        return t && t !== 'undefined' ? c.text : '';
      }
      if (c.type === 'tool_use') return `[tool_use:${c.name}]`;
      if (c.type === 'tool_result') return `[tool_result]`;
      return '';
    })
    .filter((s) => s && s.trim() && s.trim() !== 'undefined')
    .join('\n');
}

// 构造 Claude 启动参数(纯函数,便于测试)。
// - 已有 agent_session_id 且是新建:用 --session-id 固定 id
// - 恢复:用 --resume <id>
function buildClaudeArgs({ framework, agent, session, effort = 'medium', mode = 'auto', resumeSessionId = null }) {
  const { spawn: sc = { args: [] } } = framework;
  const ctx = {
    AW_AGENT_NAME: agent.id,
    AW_CWD: agent.cwd,
    AW_SESSION_ID: session.id,
    AW_EFFORT: effort,
  };
  const args = (sc.args || []).map((a) => resolvePlaceholders(a, ctx));
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '~') args[i] = os.homedir();
    else if (typeof args[i] === 'string' && args[i].startsWith('~/')) args[i] = path.join(os.homedir(), args[i].slice(2));
  }
  if (effort && !args.includes('--effort')) args.push('--effort', effort);
  const pmIdx = args.indexOf('--permission-mode');
  // Claude Code 2.1 起权限模式选项改为 manual / auto / bypassPermissions …,
  // 旧的 "default" 不再是合法值,会被当成自动放行 —— 手动模式必须显式写 manual。
  if (pmIdx !== -1) args[pmIdx + 1] = mode === 'manual' ? 'manual' : 'bypassPermissions';
  else args.push('--permission-mode', mode === 'manual' ? 'manual' : 'bypassPermissions');
  // full(YOLO):再显式关掉所有权限检查(bypassPermissions 之外的双保险)
  if (mode === 'full' && !args.includes('--dangerously-skip-permissions')) args.push('--dangerously-skip-permissions');
  // 手动模式:权限请求走 stdio 的 control_request,由 WorkBench 转成「待审批」给用户;
  // 不挂这个 flag 的话 -p 模式会直接自动拒绝(系统事件 permission_denied),用户永远看不到。
  if (mode === 'manual' && !args.includes('--permission-prompt-tool')) args.push('--permission-prompt-tool', 'stdio');
  if (resumeSessionId) args.push('--resume', resumeSessionId);
  else if (session.agent_session_id) args.push('--session-id', session.agent_session_id);
  return args;
}

class ClaudeCodeWorker {
  constructor({ framework, agent, session, onAssistant, onTurnEnd, onExit, onStream, onToolCall, onApprovalRequest, effort, mode, resumeSessionId = null, onSessionId = null }) {
    this.framework = framework;
    this.agent = agent;
    this.session = session;
    this.effort = effort || 'medium';
    this.mode = mode || 'auto';
    this.onAssistant = onAssistant;
    this.onTurnEnd = onTurnEnd;
    this.onExit = onExit;
    this.onStream = onStream;
    this.onToolCall = onToolCall;
    this.onApprovalRequest = onApprovalRequest;
    this.approvals = new Map(); // request_id → 待用户决定的 can_use_tool 授权请求
    this.resumeSessionId = resumeSessionId;
    this.onSessionId = onSessionId;
    this.proc = null;
    this.lineBuffer = '';
    this.claudeSessionId = null;
    this.settled = false;
    this.spawnMode = this.mode; // --permission-mode 只在启动参数里,切模式要重启进程
    this.lastToolCall = null;
    this.toolPending = false;
    this.lastEmitted = null;
    this.lastStdoutTs = Date.now();
    this.stderrSample = ''; // 有限样本,仅用于失败归类,不进日志
    this.stallLogged = false;
    this.turnActive = false; // 只表示「这一轮还在跑」,不表示进程是否存活
  }

  buildContext() {
    const { spawn: sc, worker_binary } = this.framework;
    const ctx = {
      AW_AGENT_NAME: this.agent.id,
      AW_CWD: this.agent.cwd,
      AW_SESSION_ID: this.session.id,
      AW_EFFORT: this.effort || 'medium',
    };
    const env = {};
    if (sc && sc.env_inject) {
      for (const [envName, sourcePath] of Object.entries(sc.env_inject)) {
        const v = getByPath(sourcePath, '', { agents: { [this.agent.id]: this.agent }, session: this.session });
        if (v !== undefined) {
          ctx[envName] = v;
          env[envName] = v;
        }
      }
    }
    return { ctx, env };
  }

  start(initialText) {
    this.spawnMode = this.mode;
    const { env } = this.buildContext();
    const args = buildClaudeArgs({
      framework: this.framework,
      agent: this.agent,
      session: this.session,
      effort: this.effort || 'medium',
      mode: this.mode,
      resumeSessionId: this.resumeSessionId,
    });
    log.info(`[${this.session.id}] spawn claude args=${JSON.stringify(args)} cwd=${this.agent.cwd}`);

    this.proc = spawn(resolveBinary(this.framework), args, {
      cwd: this.agent.cwd,
      env: { ...process.env, ...env, AW_WORKBENCH_WORKER: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      // 独立进程组:杀进程时能级联 MCP/shell 子孙,不留孤儿
      detached: true,
    });

    this.proc.stdout.on('data', (chunk) => { this.lastStdoutTs = Date.now(); this._onStdout(chunk); });
    // stdin 对端已关时写入会发 EPIPE;没有监听器会变成未捕获异常把 daemon 带走
    this.proc.stdin.on('error', () => {});
    // stderr 只留有限样本用于失败归类,不写日志(可能含敏感信息)
    this.proc.stderr.on('data', (chunk) => { this.stderrSample = (this.stderrSample + chunk.toString()).slice(-2048); });
    this.proc.on('error', (err) => {
      const d = diagnose({ phase: 'start', code: null, signal: null, stderrSample: this.stderrSample, stdoutLen: 0 });
      log.error(`[${this.session.id}] spawn 失败 ${safeLog(d)}`);
      this._settle('error', d.category);
    });
    this.proc.on('exit', (code, signal) => {
      const d = diagnose({ phase: 'run', code, signal, stderrSample: this.stderrSample, stdoutLen: this.seenAssistantCount });
      log.info(`[${this.session.id}] claude 退出 ${safeLog(d)}`);
      this._settle(d.category === 'success' ? 'success' : 'error', d.category);
    });

    // 等 stdin fd 就绪后写首条消息(300ms 保险)
    if (initialText) {
      setTimeout(() => {
        try { this.sendText(initialText); } catch (e) { log.warn(`start sendText failed: ${e.message}`); }
      }, 300);
    }
    return this;
  }

  // 发送用户消息:数组 content(stream-json 协议标准)
  sendText(text) {
    if (!this.isAlive()) return false;
    this.lastEmitted = null; // 新一轮:允许同文本出现
    this.turnActive = true;
    const msg = { type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } };
    try {
      this.proc.stdin.write(JSON.stringify(msg) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  setEffort(effort) {
    const v = effort || 'medium';
    if (v === this.effort) return;
    this.effort = v;
  }
  setMode(mode) {
    const v = mode || 'auto';
    if (v === this.mode) return;
    this.mode = v;
  }
  // 启动参数里的 --permission-mode 已过期:上层应重建 worker(带 --resume 接回会话)
  needsRestart() {
    return !!this.proc && this.mode !== this.spawnMode;
  }

  shutdown() {
    try { this.proc?.stdin.write(JSON.stringify({ type: 'shutdown' }) + '\n'); } catch {}
  }
  kill() {
    signalTree(this.proc?.pid, 'SIGKILL');
  }

  isAlive() {
    if (!this.proc || this.proc.exitCode !== null || this.proc.killed) return false;
    try {
      if (!this.proc.stdin || this.proc.stdin.destroyed || !this.proc.stdin.writable) return false;
    } catch {
      return false;
    }
    return true;
  }

  // 卡死判定与「进程是否活着」分开:长工具(Bash 跑 build/测试)期间本来就没有 stdout,
  // 不能据此当成进程死亡去 SIGKILL。只有「没有待审批、没有在跑工具、10 分钟无任何输出」才算卡住。
  isStalled() {
    if (!this.isAlive()) return false;
    if (this.approvals.size || this.toolPending) return false;
    if (!this.lastStdoutTs) return false;
    if ((Date.now() - this.lastStdoutTs) <= 600000) return false;
    if (!this.stallLogged) {
      this.stallLogged = true;
      log.warn(`[${this.session.id}] ${safeLog({ category: 'timeout', stage: 'run' })}`);
    }
    return true;
  }

  _onStdout(chunk) {
    this.lineBuffer += chunk.toString();
    let nl;
    while ((nl = this.lineBuffer.indexOf('\n')) >= 0) {
      const line = this.lineBuffer.slice(0, nl);
      this.lineBuffer = this.lineBuffer.slice(nl + 1);
      if (!line.trim()) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue; // 非 JSON 输出忽略
      }
      this._onEvent(ev);
    }
  }

  _onEvent(ev) {
    if (ev.type === 'system' && ev.subtype === 'init') {
      this.claudeSessionId = ev.session_id || ev.sessionId || null;
      if (this.claudeSessionId) {
        try { this.onSessionId?.(this.claudeSessionId); } catch {}
      }
    } else if (ev.type === 'assistant') {
      const blocks = Array.isArray(ev.message?.content) ? ev.message.content : [];
      for (const b of blocks) {
        if (b?.type === 'tool_use' && this.onToolCall) {
          this.toolPending = true;
          this.onToolCall({ name: b.name, input: b.input, id: b.id });
        }
      }
      const text = contentToText(blocks);
      if (!text) return;
      // 去重:同一消息会被 item.updated + item.completed 各推一次
      if (text === this.lastEmitted) return;
      this.lastEmitted = text;
      this.onAssistant(text, ev);
    } else if (ev.type === 'user') {
      // tool_result 反馈
      const blocks = Array.isArray(ev.message?.content) ? ev.message.content : [];
      for (const b of blocks) {
        if (b?.type === 'tool_result') {
          this.toolPending = false;
          if (this.lastToolCall) this.lastToolCall.result = String(b.content ?? '').slice(0, 500);
        }
      }
    } else if (ev.type === 'result') {
      // 一轮结束;result 可能直接带最终文本(无 streaming assistant block)
      const finalText = ev.result || ev.output_text || ev.final_text || '';
      if (finalText && finalText !== this.lastEmitted) {
        this.lastEmitted = finalText;
        this.onAssistant(finalText, ev);
      }
      this.turnActive = false;
      this.toolPending = false;
      // 不把 CC 的结果信封当交付结果传下去:supervisor 要从 turnText 解析 `## Result`
      this.onTurnEnd();
    } else if (ev.type === 'control_request') {
      this._onControlRequest(ev);
    }
    this.onStream?.(ev);
  }

  // Claude --permission-prompt-tool stdio:工具要授权时发 control_request(can_use_tool)。
  // 转成 WorkBench 的审批(和 Codex 同一套 UI),用户点允许/拒绝后回 control_response。
  _onControlRequest(ev) {
    const req = ev.request || {};
    const requestId = ev.request_id;
    if (!requestId) return;
    if (req.subtype !== 'can_use_tool') {
      this._writeControl(requestId, { subtype: 'error', error: `不支持的 control_request: ${req.subtype}` });
      return;
    }
    const tool = req.tool_name || 'tool';
    const input = req.input || {};
    let kind = 'tool';
    let summary = tool;
    if (tool === 'Bash') { kind = 'command'; summary = input.command || '(空命令)'; }
    else if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) { kind = 'file'; summary = input.file_path || input.notebook_path || `修改文件(${tool})`; }
    else summary = `${tool}${input.description ? ' · ' + input.description : ''}`;
    this.approvals.set(requestId, { input, tool });
    try {
      this.onApprovalRequest?.({
        rpcId: requestId,
        kind,
        method: 'can_use_tool',
        summary,
        command: input.command || null,
        cwd: input.cwd || this.agent.cwd || null,
        reason: req.description || req.decision_reason || null,
        startedAtMs: Date.now(),
      });
    } catch (e) {
      log.warn(`[${this.session.id}] onApprovalRequest 回调失败: ${e.message}`);
    }
  }

  _writeControl(requestId, response) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) return false;
    try {
      this.proc.stdin.write(JSON.stringify({
        type: 'control_response',
        response: { subtype: 'success', request_id: requestId, response },
      }) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  // decision: accept / acceptForSession / decline / cancel
  respondApproval(requestId, decision) {
    const p = this.approvals.get(requestId);
    if (!p) return false;
    this.approvals.delete(requestId);
    if (decision === 'accept' || decision === 'acceptForSession') {
      return this._writeControl(requestId, { behavior: 'allow', updatedInput: p.input });
    }
    return this._writeControl(requestId, { behavior: 'deny', message: '用户在 WorkBench 里拒绝了这次操作' });
  }

  _settle(reason, detail) {
    if (this.settled) return;
    this.settled = true;
    this.turnActive = false;
    this.onExit({ reason, detail, claude_session_id: this.claudeSessionId });
  }

  isBusy() {
    return !!this.turnActive;
  }
}

module.exports = { ClaudeCodeWorker, buildClaudeArgs, resolveBinary, resolvePlaceholders, contentToText };
