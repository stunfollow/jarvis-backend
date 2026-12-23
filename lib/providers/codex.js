'use strict';
// Codex provider(§4.4):one_shot 模式。
// 每次派活/聊天 spawn 一个 codex exec 进程,prompt 走 stdin,输出 JSONL 事件流,进程结束即交付。
// 与 ClaudeCodeWorker(长会话)的区别:不维护进程内会话,退出即结束。

const { spawn } = require('child_process');
const log = require('../log');
const { diagnose, safeLog } = require('../diagnose');
const { signalTree } = require('../kill-tree');
const { resolveBinary, resolvePlaceholders } = require('./claude-code');
const { withCodexAuth } = require('./codex-auth');

class CodexWorker {
  // 注意:onToolCall 必须接收并保存 —— supervisor 会传它,但构造参数漏了它会导致
  // _onEvent 里的 `if (this.onToolCall)` 恒为 false,tools 永远不挂到消息上
  // (前端因此看不到 Codex 的工具调用,「完整模式」形同虚设)。2026-09-11 修复。
  constructor({ framework, agent, session, onAssistant, onToolCall, onTurnEnd, onExit, onUsage, effort, mode }) {
    this.framework = framework;
    this.agent = agent;
    this.session = session;
    this.effort = effort || 'medium';
    this.mode = mode || 'auto';
    this.onAssistant = onAssistant;
    this.onToolCall = onToolCall;
    this.onTurnEnd = onTurnEnd;
    this.onExit = onExit;
    this.onUsage = onUsage;
    this.proc = null;
    this.lineBuffer = '';
    this.threadId = null;
    this.assistantText = '';
    this.settled = false;
    this.turnEnded = false;
    this.lastEmitted = null;
    this.stderrSample = ''; // 有限样本,仅用于失败归类,不进日志
    this.firstReplyAt = 0;    // 首条 agent_message 到达时刻
    this.timeoutTimer = null; // 首条响应超时定时器
  }

  start(prompt) {
    const sc = this.framework.spawn || { args: [] };
    const ctx = {
      AW_AGENT_NAME: this.agent.id,
      AW_CWD: this.agent.cwd,
      AW_SESSION_ID: this.session.id,
      AW_MESSAGE: prompt,
      AW_EFFORT: this.effort,
    };
    const args = (sc.args || []).map((a) => resolvePlaceholders(a, ctx));
    // effort:Codex 用 model_reasoning_effort 配置(插到所有 -c 之后、stdin 的 - 之前)
    if (this.effort) args.push('-c', `model_reasoning_effort=${this.effort}`);
    // mode(与 aw-lan-agent.js 保持一致,那侧已踩过坑):
    //   auto   = -c approval_policy="never"(全版本通用,永不询问)
    //   manual = 不覆盖 approval_policy,保留 codex 默认策略(比 auto 保守)
    // 两种模式都去掉 --dangerously-bypass-approvals-and-sandbox(不再全绕过),
    // 保留 codex.json 里的 --sandbox workspace-write(可写但不出工作区)。
    // ⚠️ 不能用 --approve-for-me:某些 codex 版本不认该 flag → run 阶段权限错误退出 code 1
    //    (2026-09-11 实测:mode=auto 派 codex 任务立刻 permission 失败)
    const dropFlag = (name, takesValue = false) => {
      const i = args.indexOf(name);
      if (i !== -1) args.splice(i, takesValue ? 2 : 1);
    };
    if (this.mode === 'auto') {
      if (!args.some((a) => String(a).includes('approval_policy='))) {
        args.push('-c', 'approval_policy="never"');
      }
    }
    dropFlag('--approve-for-me');
    dropFlag('--dangerously-bypass-approvals-and-sandbox');
    // MCP 走 Codex 自己的 ~/.codex/config.toml,不再注入 Workbench hub。
    // 确保 stdin 的 '-' 在最后(codex exec 的 prompt 输入)
    const dashIdx = args.indexOf('-');
    if (dashIdx !== -1 && dashIdx !== args.length - 1) {
      args.splice(dashIdx, 1);
      args.push('-');
    }
    log.info(`[${this.session.id}] spawn codex args=${JSON.stringify(args)} cwd=${this.agent.cwd}`);

    this.proc = spawn(resolveBinary(this.framework), args, {
      cwd: this.agent.cwd,
      // codex 退出时 OtelProvider::shutdown 会把 metrics flush 到 ab.chatgpt.com,网络不通时等 ~60s 超时,
      // 导致 stdout 不输出、进程迟迟不退。用 OTEL 超时环境变量强制快速失败(2s)。
      env: withCodexAuth({
        ...process.env,
        OTEL_SDK_DISABLED: 'true',
        OTEL_EXPORTER_OTLP_METRICS_TIMEOUT: '2000',
        OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: '2000',
        OTEL_EXPORTER_OTLP_LOGS_TIMEOUT: '2000',
        AW_WORKBENCH_WORKER: '1',
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
      // 独立进程组:杀进程时能级联子孙,不留孤儿
      detached: true,
    });

    this.proc.stdout.on('data', (chunk) => this._onStdout(chunk));
    // stderr 只留有限样本用于失败归类,不写日志(可能含敏感信息)
    this.proc.stderr.on('data', (chunk) => { this.stderrSample = (this.stderrSample + chunk.toString()).slice(-2048); });
    this.proc.on('error', (err) => {
      const d = diagnose({ phase: 'start', code: null, signal: null, stderrSample: this.stderrSample, stdoutLen: 0 });
      log.error(`[${this.session.id}] codex spawn 失败 ${safeLog(d)}`);
      this._settle('error', d.category);
    });
    this.proc.on('exit', (code, signal) => {
      if (this.timeoutTimer) { clearTimeout(this.timeoutTimer); this.timeoutTimer = null; }
      const d = diagnose({ phase: 'run', code, signal, stderrSample: this.stderrSample, stdoutLen: this.assistantText ? 1 : 0 });
      log.info(`[${this.session.id}] codex 退出 ${safeLog(d)}`);
      // one_shot:进程退出即交付。assistant 文本已在 _onEvent 流式输出,这里只收尾。
      // 注意:turn.completed 已收尾过(turnEnded=true)就不能再调一次 —— 否则 supervisor 会重复
      // completeTask,事件流出现两条 task_completed、历史出现两条"交付完成"(2026-09-09 实测)。
      if (!this.turnEnded) {
        this.turnEnded = true;
        this.onTurnEnd();
      }
      this._settle(d.category === 'success' ? 'success' : 'error', d.category);
    });

    // 把 effort 提示写到 prompt 开头(Codex 不支持原生 effort 参数)
    const effortHint = `[用户期望思考强度: ${this.effort === 'high' ? '高' : this.effort === 'low' ? '低' : '中'} —— 请相应地详尽/简洁]\n\n`;
    try {
      this.proc.stdin.write(effortHint + prompt);
      this.proc.stdin.end();
    } catch {
      /* 进程可能已死 */
    }
    // 首条响应超时兜底:codex 连不上模型后端(如 DeepSeek 断网)时会无限重连,永不发 agent_message。
    // 90s 内无首条回复 → 杀进程 + 报错,避免前端无限转圈。
    this.firstReplyAt = 0;
    this.timeoutTimer = setTimeout(() => {
      if (this.settled || this.turnEnded || this.firstReplyAt > 0) return;
      const errMsg = `Codex 90s 无响应(可能模型后端连接超时,如 DeepSeek 断网)。已自动停止,可重试。`;
      log.warn(`[${this.session.id}] codex 首条响应超时,杀进程: ${this.stderrSample.slice(0, 200)}`);
      try { if (this.onAssistant) this.onAssistant(`⚠️ ${errMsg}`); } catch {}
      try { if (this.proc?.pid) process.kill(this.proc.pid, 'SIGKILL'); } catch {}
      // 让 exit 处理器 settle(它会把 reason 记成 error)
    }, 90000);
    return this;
  }

  _onStdout(chunk) {
    this.lineBuffer += chunk.toString();
    let nl;
    while ((nl = this.lineBuffer.indexOf('\n')) >= 0) {
      const line = this.lineBuffer.slice(0, nl).trim();
      this.lineBuffer = this.lineBuffer.slice(nl + 1);
      if (!line) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue; // 非 JSON 行忽略
      }
      this._onEvent(ev);
    }
  }

  _onEvent(ev) {
    const t = ev.type;
    if (t === 'thread.started') {
      this.threadId = ev.thread_id || ev.threadId || null;
    } else if (t === 'item.started') {
      // 工具调用开始 → onToolCall(supervisor 会把 tools 挂到该轮 assistant 消息上,
      // 供前端「完整/适中/精简」三种显示模式渲染)。
      // 形状对齐 Claude Code 的 tool_use(name=Bash/Read…+ input.command/path…),
      // 这样前端 toolShortDesc 能统一渲染出简短描述,而不是甩一整条命令。
      const item = ev.item || ev;
      if (item && item.type === 'command_execution') {
        if (this.onToolCall) {
          this.onToolCall({
            name: 'Bash',
            input: { command: item.command || '' },
            id: item.id,
            status: 'in_progress',
          });
        }
      } else if (item && item.type === 'mcp_tool_call') {
        if (this.onToolCall) {
          this.onToolCall({
            name: item.tool || item.name || 'MCP',
            input: item.arguments || item.input || {},
            id: item.id,
            status: 'in_progress',
          });
        }
      }
    } else if (t === 'item.completed' || t === 'item.updated') {
      const item = ev.item || ev;
      const itemType = item && item.type;
      // Q5:reasoning 文本(Codex 思考过程)— 通过 onStream 单独通道推,不混入 assistantText
      if (itemType === 'reasoning' && item.text) {
        if (this.onStream) {
          this.onStream({ type: 'reasoning', text: item.text, itemId: item.id });
        }
        return; // 思考过程不当作正式回复文本
      }
      const text = extractItemText(ev);
      if (text) {
        // 去重:同一个 agent_message 会先 item.updated 后 item.completed 各推一次,内容相同只发一次
        if (text !== this.lastEmitted) {
          this.lastEmitted = text;
          this.assistantText += (this.assistantText ? '\n' : '') + text;
          if (!this.firstReplyAt) {
            this.firstReplyAt = Date.now();
            if (this.timeoutTimer) { clearTimeout(this.timeoutTimer); this.timeoutTimer = null; }
          }
          // 流式输出:收到 agent_message 立即反馈,不等进程退出(退出可能卡在网络遥测 30-60s)
          this.onAssistant(text);
        }
      }
    } else if (t === 'turn.completed') {
      // 临时调试:写到 /tmp/codex-debug.log
      try { require('fs').appendFileSync('/tmp/codex-debug.log', `turn.completed keys=${Object.keys(ev).join(',')} usage=${JSON.stringify(ev.usage||null)}\n`); } catch {}
      // 这一轮已完成(agent_message 已输出)。不等进程退出(退出卡遥测 flush),立即收尾。
      if (!this.turnEnded) {
        this.turnEnded = true;
        this.onTurnEnd();
      }
      // 写 token 用量到 events.jsonl(按会话计费/统计)
      const u = ev.usage;
      if (u && this.onUsage) {
        try {
          this.onUsage({
            input_tokens: u.input_tokens || 0,
            cached_input_tokens: u.cached_input_tokens || 0,
            cache_write_input_tokens: u.cache_write_input_tokens || 0,
            output_tokens: u.output_tokens || 0,
            reasoning_output_tokens: u.reasoning_output_tokens || 0,
          });
        } catch (e) { /* 不阻塞主流程 */ }
      }
    } else if (t === 'error') {
      log.warn(`[${this.session.id}] codex error event: ${ev.message || ''}`);
    }
  }

  // one_shot 进程退出后不支持中途发消息
  sendText() {
    /* no-op */
  }

  shutdown() {
    try {
      this.proc?.kill('SIGTERM');
    } catch {
      /* 忽略 */
    }
  }

  kill() {
    signalTree(this.proc?.pid, 'SIGKILL');
  }

  isAlive() {
    return this.proc && this.proc.exitCode === null && !this.proc.killed;
  }

  isBusy() {
    return !!this.isAlive();
  }

  _settle(reason, detail) {
    if (this.settled) return;
    this.settled = true;
    this.onExit({ reason, detail, thread_id: this.threadId });
  }
}

// 从 item 事件提取 assistant 的文本回复(AgentMessageItem.text)
// codex exec --json 的 item 事件结构(容错多种字段名):
//   {"type":"item.completed","item":{"type":"agent_message","text":"..."}}
// 严格白名单:只接受 agent_message 类型(避免其他 item 类型的 text 字段漏出 "undefined")
function extractItemText(ev) {
  const item = ev.item || ev;
  if (!item || typeof item !== 'object') return null;
  const type = String(item.type || item.item_type || '').toLowerCase();
  if (type !== 'agent_message') return null;
  if (typeof item.text !== 'string') return null;
  const text = item.text.trim();
  if (!text || text === 'undefined') return null;
  return item.text;
}

module.exports = { CodexWorker };
