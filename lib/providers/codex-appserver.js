'use strict';
// Codex 常驻 provider:`codex app-server` over stdio JSON-RPC。
// 一个进程 + 一个 thread 跑多轮,上下文由 Codex thread 本身保持;
// 与 `codex exec` 的区别:不用每轮冷启动,也不用把历史重新拼进 prompt。

const { spawn } = require('child_process');
const log = require('../log');
const { signalTree } = require('../kill-tree');
const { resolveBinary } = require('./claude-code');
const registry = require('../process-registry');
const { withCodexAuth } = require('./codex-auth');

const BOOT_TIMEOUT_MS = 120000; // MCP 冷启动约 10s,留足余量
const FIRST_REPLY_TIMEOUT_MS = 90000;

function chooseThreadRequest(resumeThreadId) {
  if (resumeThreadId) return { method: 'thread/resume', params: { threadId: resumeThreadId } };
  return { method: 'thread/start', params: {} };
}

// 从终端 TUI 切回界面时,TUI 进程还没完全退干净,thread 会短暂"仍被写入"。
// 这种情况等一会儿重试就能成功,不必让整个切换失败。
function isActiveWriterError(message) {
  return /already has an active writer/i.test(String(message || ''));
}

class CodexAppServerWorker {
  constructor({ framework, agent, session, onAssistant, onToolCall, onTurnEnd, onExit, onUsage, onStream, onApprovalRequest, effort, mode, resumeSessionId = null, onSessionId = null }) {
    this.framework = framework;
    this.agent = agent;
    this.session = session;
    this.effort = effort || 'medium';
    this.mode = mode || 'auto';
    this.resumeSessionId = resumeSessionId;
    this.onSessionId = onSessionId;
    this.onAssistant = onAssistant;
    this.onToolCall = onToolCall;
    this.onTurnEnd = onTurnEnd;
    this.onExit = onExit;
    this.onUsage = onUsage;
    this.onStream = onStream;
    this.onApprovalRequest = onApprovalRequest;
    this.approvals = new Map();   // rpcId → { method, params }

    this.proc = null;
    this.buf = '';
    this.nextId = 1;
    this.pending = new Map();
    this.threadId = null;
    this.booted = false;
    this.booting = false;
    this.turnActive = false;
    this.turnId = null;
    this.turnHadAssistant = false;
    this.pendingTexts = [];
    this.assistantByItem = new Map();
    this.lastUsage = null;
    this.turnText = '';
    this.settled = false;
    this.turnEnded = false;
    this.firstReplyAt = 0;
    this.timeoutTimer = null;
    this.bootTimer = null;
    this.killed = false;
    this.stderrSample = '';
    this.modeDirty = false;   // 会话中途切模式:等这一轮结束再重建进程(否则 -c 参数不生效)
  }

  start(prompt) {
    this._enqueue(prompt);
    this._boot();
    return this;
  }

  // 常驻模式下真正可用:同一 thread 继续下一轮。
  // 如果当前轮还没结束,先排队,等 turn/completed 再发。
  sendText(text) {
    if (!text || !String(text).trim()) return;
    if (this.settled || this.killed) return; // 已结束的 worker 不再入队,否则消息被吞且界面一直等
    this._enqueue(String(text));
  }

  setEffort(effort) { if (effort) this.effort = effort; }
  setMode(mode) {
    if (!mode || mode === this.mode) return;
    this.mode = mode;
    // -c 参数只在进程启动时生效:空闲时立刻重建,正在跑就等本轮结束再重建
    if (this.turnActive || this.booting || this.pendingTexts.length) { this.modeDirty = true; return; }
    this._restartForMode();
  }

  _restartForMode() {
    this.modeDirty = false;
    if (!this.booted || !this.proc || this.proc.exitCode !== null || this.killed) return;
    this.modeDirty = false;
    // 新进程用 thread/resume 接回同一个会话
    this.resumeSessionId = this.threadId || this.resumeSessionId;
    const old = this.proc;
    this.proc = null;
    this.booted = false;
    this.booting = false;
    this.threadId = null;
    try { old.kill('SIGTERM'); } catch {}
    try { process.kill(-old.pid, 'SIGTERM'); } catch {}
    const t = setTimeout(() => { try { process.kill(-old.pid, 'SIGKILL'); } catch {} }, 1500);
    t.unref?.();
    this._boot();
  }

  _enqueue(text) {
    if (text == null || text === '') return;
    this.pendingTexts.push(String(text));
    if (this.booted && !this.turnActive) this._nextTurn();
  }

  _boot() {
    if (this.booted || this.booting || this.killed) return;
    this.booting = true;

    const bin = resolveBinary(this.framework);
    const args = [
      'app-server',
      '-c', 'analytics_enabled=false',
      // MCP 走 Codex 自己的 ~/.codex/config.toml
    ];
    // 自动:保持在 workspace-write 里,但放开联网(以前被沙箱拦网,拉邮箱这类命令直接失败)。
    // 手动不放网,才能让它为越界命令弹审批;完全档本来就没有沙箱。
    // 三种模式都在 -c 层显式声明:用户 ~/.codex/config.toml 里的 sandbox_mode / approval_policy
    // 会盖过 thread 参数(实测 manual 也会静默不问),不显式覆盖就控制不住。
    if (this.mode === 'auto') {
      args.push('-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"',
        '-c', 'sandbox_workspace_write.network_access=true');
    } else if (this.mode === 'manual') {
      args.push('-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="on-request"');
    }
    // 完全:用 -c 覆盖用户 config.toml(有人写了 sandbox_mode=workspace-write,会盖过 thread 参数)
    if (this.mode === 'full') args.push('-c', 'sandbox_mode="danger-full-access"', '-c', 'approval_policy="never"');
    log.info(`[${this.session.id}] spawn codex app-server args=${JSON.stringify(args)} cwd=${this.agent.cwd}`);

    try {
      this.proc = spawn(bin, args, {
        cwd: this.agent.cwd,
        env: withCodexAuth({
          ...process.env,
          OTEL_SDK_DISABLED: 'true',
          OTEL_EXPORTER_OTLP_METRICS_TIMEOUT: '2000',
          OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: '2000',
          OTEL_EXPORTER_OTLP_LOGS_TIMEOUT: '2000',
          AW_WORKBENCH_WORKER: '1',
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      });
    } catch (e) {
      this.booting = false;
      this._fail(`app-server spawn 失败: ${e.message}`);
      return;
    }

    // 登记到本应用 PID 表:退出/下次启动只清理这条记录指向的进程
    try { registry.register(this.proc.pid, 'codex-app-server', { sessionId: this.session.id }); } catch {}

    // 捕获本次进程:重建时旧进程退出不能影响新进程的状态
    const proc = this.proc;
    proc.stdout.on('data', (c) => { if (proc === this.proc) this._onStdout(c); });
    // stderr 只留有限样本用于排障,不直接写日志(可能含敏感信息)
    proc.stderr.on('data', (c) => { this.stderrSample = (this.stderrSample + c.toString()).slice(-2048); });
    proc.on('error', (e) => {
      if (proc !== this.proc) return;
      log.error(`[${this.session.id}] codex app-server 进程错误: ${e.message}`);
      this._fail(e.message);
    });
    proc.on('exit', (code, signal) => this._onProcExit(code, signal, proc));

    this.bootTimer = setTimeout(() => {
      if (!this.booted) this._fail(`app-server 启动超时(${BOOT_TIMEOUT_MS / 1000}s)`);
    }, BOOT_TIMEOUT_MS);

    this._request('initialize', {
      clientInfo: { name: 'agent-workbench', title: 'Agent Workbench', version: '3.0.0' },
      capabilities: {},
    })
      .then(() => {
        this._notify('initialized', {});
        const req = chooseThreadRequest(this.resumeSessionId);
        return this._openThread(req);
      })
      .then((res) => {
        const tid = res && res.thread && res.thread.id;
        if (!tid) throw new Error('thread 未返回 thread.id');
        this.threadId = tid;
        try { this.onSessionId?.(tid); } catch {}
        this.booted = true;
        this.booting = false;
        this._clearBootTimer();
        log.info(`[${this.session.id}] codex thread 就绪 ${tid}`);
        this._nextTurn();
      })
      .catch((e) => {
        this._clearBootTimer();
        this.booting = false;
        this._fail(`app-server 初始化失败: ${e.message}`);
      });
  }

  async _openThread(req) {
    const params = {
      ...req.params,
      cwd: this.agent.cwd,
      approvalPolicy: this.mode === 'manual' ? 'on-request' : 'never',
      // 用户 config.toml 里设了 approvals_reviewer="auto_review",会把审批交给 Codex 自己的
      // 审查子代理、客户端永远收不到请求。这里强制改回 user,审批才会到 Workbench。
      approvalsReviewer: 'user',
      // full = YOLO:完全放开沙箱(网络/文件都不拦);auto 仍留在 workspace-write 里
      sandbox: this.mode === 'full' ? 'danger-full-access' : 'workspace-write',
    };
    for (let attempt = 0; ; attempt++) {
      try {
        return await this._request(req.method, params);
      } catch (e) {
        const retriable = req.method === 'thread/resume' && isActiveWriterError(e.message) && attempt < 8;
        if (!retriable) throw e;
        log.warn(`[${this.session.id}] thread 仍被终端占用,400ms 后重试(${attempt + 1}/8)`);
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  }

  _nextTurn() {
    if (!this.booted || this.turnActive || this.killed) return;
    // 本轮开始前如果切过审批模式:重建进程,让新的 -c 沙箱/审批配置生效
    if (this.modeDirty) { this._restartForMode(); return; }
    const text = this.pendingTexts.shift();
    if (text === undefined) return;

    this.turnActive = true;
    this.turnEnded = false;
    this.turnText = '';
    this.turnHadAssistant = false;
    this.assistantByItem.clear();
    this.firstReplyAt = 0;

    const params = {
      threadId: this.threadId,
      input: [{ type: 'text', text }],
      effort: this.effort,
      approvalPolicy: this.mode === 'manual' ? 'on-request' : 'never',
      approvalsReviewer: 'user',
    };
    this._request('turn/start', params)
      .then((res) => { this.turnId = (res && res.turn && res.turn.id) || this.turnId; })
      .catch((e) => this._failTurn(`turn/start 失败: ${e.message}`));
    this._armFirstReplyTimeout();
  }

  _armFirstReplyTimeout() {
    this._clearFirstReplyTimeout();
    this.timeoutTimer = setTimeout(() => {
      if (this.settled || this.turnEnded || this.firstReplyAt > 0) return;
      const msg = `Codex ${FIRST_REPLY_TIMEOUT_MS / 1000}s 无响应,已中断本轮。可重试。`;
      log.warn(`[${this.session.id}] ${msg}`);
      try { this.onAssistant?.(`⚠️ ${msg}`); } catch {}
      this._interruptTurn();
    }, FIRST_REPLY_TIMEOUT_MS);
  }

  _clearFirstReplyTimeout() {
    if (this.timeoutTimer) { clearTimeout(this.timeoutTimer); this.timeoutTimer = null; }
  }

  _clearBootTimer() {
    if (this.bootTimer) { clearTimeout(this.bootTimer); this.bootTimer = null; }
  }

  _interruptTurn() {
    if (this.threadId && this.turnId) {
      this._request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }).catch(() => {});
    } else {
      this._fail('Codex 无响应且无法中断');
    }
  }

  _request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
        return reject(new Error('app-server 未运行'));
      }
      this.pending.set(id, { resolve, reject, method });
      try {
        this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (e) {
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  _notify(method, params) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) return;
    try {
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    } catch {}
  }

  _onStdout(chunk) {
    this.buf += chunk.toString();
    let nl;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      this._onMessage(msg);
    }
  }

  _onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    // 服务端 → 客户端请求(需要客户端回复,比如审批)
    if (msg.id !== undefined && msg.method) {
      this._onServerRequest(msg);
      return;
    }

    // JSON-RPC response
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
      return;
    }

    const method = msg.method;
    const params = msg.params || {};
    if (method === 'thread/started') {
      this.threadId = (params.thread && params.thread.id) || this.threadId;
    } else if (method === 'turn/started') {
      this.turnId = (params.turn && params.turn.id) || this.turnId;
      this.turnActive = true;
    } else if (method === 'item/started') {
      this._onItemStarted(params.item || params);
    } else if (method === 'item/agentMessage/delta') {
      this._onDelta(params);
    } else if (method === 'item/completed') {
      this._onItemCompleted(params.item || params);
    } else if (method === 'item/reasoning/summaryTextDelta') {
      if (this.onStream && params.delta) {
        this.onStream({ type: 'reasoning', text: params.delta, itemId: params.itemId });
      }
    } else if (method === 'thread/tokenUsage/updated') {
      const u = params.tokenUsage && params.tokenUsage.last;
      if (u) this.lastUsage = u;
    } else if (method === 'turn/completed') {
      this._onTurnCompleted(params);
    } else if (method === 'error') {
      log.warn(`[${this.session.id}] codex app-server error: ${params.message || JSON.stringify(params)}`);
    }
  }

  // Codex 在 manual 模式(on-request)下会停下来问:这条命令/这组文件改动能不能做。
  // 我们把它转成 onApprovalRequest 交给上层(daemon → SSE → 桌宠/主界面),
  // 用户点允许/拒绝后再由 respondApproval() 回一个 JSON-RPC response。
  _onServerRequest(msg) {
    const method = String(msg.method || '');
    const params = msg.params || {};
    let kind = null;
    let summary = '';
    if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
      kind = 'command';
      const cmd = Array.isArray(params.command) ? params.command.join(' ') : (params.command || '');
      summary = cmd || '(空命令)';
    } else if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
      kind = 'file';
      const files = params.fileChanges ? Object.keys(params.fileChanges) : [];
      summary = params.reason || (files.length ? `修改 ${files.slice(0, 3).join(', ')}${files.length > 3 ? ' 等' : ''}` : '修改文件');
    } else if (method === 'item/permissions/requestApproval') {
      kind = 'permissions';
      summary = params.reason || '申请额外权限(沙箱/网络)';
    } else {
      // 其它服务端请求(工具输入、MCP elicitation/OAuth 等)暂不接管:
      // 必须回一个 response,否则 app-server 会一直等 → 整个 turn 挂死。
      log.warn(`[${this.session.id}] 未处理的 app-server 请求: ${method}(回 error 让本轮继续)`);
      try {
        this.proc?.stdin?.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `unsupported request: ${method}` },
        }) + '\n');
      } catch {}
      return;
    }

    this.approvals.set(msg.id, { method, params, kind });
    try {
      this.onApprovalRequest?.({
        rpcId: msg.id,
        kind,
        method,
        summary,
        command: params.command,
        cwd: params.cwd,
        reason: params.reason || null,
        threadId: params.threadId || null,
        turnId: params.turnId || null,
        startedAtMs: params.startedAtMs || Date.now(),
      });
    } catch (e) {
      log.warn(`[${this.session.id}] onApprovalRequest 回调失败: ${e.message}`);
    }
  }

  // decision: accept / acceptForSession / decline / cancel
  respondApproval(rpcId, decision) {
    const pending = this.approvals.get(rpcId);
    if (!pending) return false;
    this.approvals.delete(rpcId);
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) return false;
    const d = ['accept', 'acceptForSession', 'decline', 'cancel'].includes(decision) ? decision : 'decline';
    let result;
    if (pending.kind === 'permissions') {
      // permissions 请求没有 accept/decline:同意就授予所申请的档位,拒绝就授予空档位
      const p = pending.params.permissions || {};
      result = d.startsWith('accept')
        ? { permissions: p, scope: 'turn' }
        : { permissions: { fileSystem: null, network: null }, scope: 'turn' };
    } else {
      result = { decision: d };
    }
    try {
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: rpcId, result }) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  _onItemStarted(item) {
    if (!item) return;
    if (item.type === 'commandExecution') {
      this.onToolCall?.({
        name: 'Bash',
        input: { command: item.command || '' },
        id: item.id,
        status: 'in_progress',
      });
    } else if (item.type === 'mcpToolCall') {
      this.onToolCall?.({
        name: item.tool || item.name || 'MCP',
        input: item.arguments || item.input || {},
        id: item.id,
        status: 'in_progress',
      });
    }
  }

  _onDelta(params) {
    const id = params.itemId || (params.item && params.item.id) || 'current';
    const delta = params.delta || '';
    if (!delta) return;
    this.assistantByItem.set(id, (this.assistantByItem.get(id) || '') + delta);
    if (!this.firstReplyAt) {
      this.firstReplyAt = Date.now();
      this._clearFirstReplyTimeout();
    }
  }

  _onItemCompleted(item) {
    if (!item) return;
    // 只把 agentMessage 当正文;reasoning 等其它 item 不念、也不落消息。
    if (item.type === 'agentMessage') {
      const text = String(item.text || '').trim();
      if (!text) return;
      this.turnHadAssistant = true;
      this.turnText += (this.turnText ? '\n' : '') + text;
      this.onAssistant?.(text, item);
    }
  }

  _onTurnCompleted(params) {
    this._clearFirstReplyTimeout();
    this.approvals.clear();
    const turn = (params && params.turn) || {};
    const ok = !turn.status || turn.status === 'completed';
    if (!this.turnEnded) {
      this.turnEnded = true;
      // 兜底:有些版本只发 delta、不发 item/completed —— 用累积文本收尾,避免丢回复
      if (!this.turnHadAssistant && this.assistantByItem.size) {
        const text = [...this.assistantByItem.values()].join('').trim();
        if (text) {
          this.turnHadAssistant = true;
          this.turnText += (this.turnText ? '\n' : '') + text;
          try { this.onAssistant?.(text); } catch {}
        }
      }
      if (!ok) {
        const em = (turn.error && (turn.error.message || turn.error.code)) || `turn ${turn.status}`;
        try { this.onAssistant?.(`⚠️ ${em}`); } catch {}
      }
      if (this.lastUsage && this.onUsage) {
        try {
          const u = this.lastUsage;
          this.onUsage({
            input_tokens: u.inputTokens || 0,
            cached_input_tokens: u.cachedInputTokens || 0,
            cache_write_input_tokens: u.cacheWriteInputTokens || 0,
            output_tokens: u.outputTokens || 0,
            reasoning_output_tokens: u.reasoningOutputTokens || 0,
          });
        } catch {}
      }
      this.lastUsage = null;
      // 不传 turn 对象:supervisor 的 _onTurnEnd 需要的是 extractResult() 形状,
      // 传 Codex 的 turn 会绕过结果提取。让它从 entry.turnText 里自己提。
      try { this.onTurnEnd?.(); } catch {}
    }
    this.turnActive = false;
    this.turnId = null;
    this._nextTurn();
  }

  _failTurn(msg) {
    this._clearFirstReplyTimeout();
    log.error(`[${this.session.id}] ${msg}`);
    if (!this.turnEnded) {
      this.turnEnded = true;
      try { this.onAssistant?.(`⚠️ ${msg}`); } catch {}
      try { this.onTurnEnd?.(); } catch {}
    }
    this.turnActive = false;
    this.turnId = null;
    this._nextTurn();
  }

  _fail(msg) {
    if (this.settled) return;
    log.error(`[${this.session.id}] codex app-server 失败: ${msg}`);
    if (!this.turnEnded) {
      this.turnEnded = true;
      try { this.onAssistant?.(`⚠️ ${msg}`); } catch {}
      try { this.onTurnEnd?.(); } catch {}
    }
    this._settle('error', msg);
    try { this.kill(); } catch {}
  }

  _onProcExit(code, signal, proc) {
    try { registry.unregister(proc?.pid); } catch {}
    // 切换模式重建进程时,旧进程的退出是预期内的:不要动新进程/不要 settle
    if (proc && proc !== this.proc) return;
    this.approvals.clear();
    this._clearFirstReplyTimeout();
    this._clearBootTimer();
    for (const [, p] of this.pending) {
      try { p.reject(new Error('app-server 已退出')); } catch {}
    }
    this.pending.clear();
    if (this.settled) return;
    if (!this.killed && !this.turnEnded) {
      this.turnEnded = true;
      const detail = `codex app-server 退出 (code=${code}, signal=${signal})`;
      log.warn(`[${this.session.id}] ${detail}`);
      try { this.onAssistant?.(`⚠️ ${detail}`); } catch {}
      try { this.onTurnEnd?.(); } catch {}
    }
    this._settle(this.killed ? 'success' : 'error', { code, signal });
  }

  _settle(reason, detail) {
    if (this.settled) return;
    this.settled = true;
    try {
      this.onExit?.({ reason, detail, thread_id: this.threadId, claude_session_id: this.threadId });
    } catch {}
  }

  // 用户点"停止生成"时先优雅中断当前 turn,再走 shutdown 拆进程
  interrupt() {
    this._clearFirstReplyTimeout();
    if (this.threadId && this.turnId) {
      this._request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }).catch(() => {});
    }
  }

  shutdown() {
    this.killed = true;
    this._clearFirstReplyTimeout();
    this._clearBootTimer();
    try { this.proc?.kill('SIGTERM'); } catch {}
    this._settle('success', 'shutdown');
  }

  kill() {
    this.killed = true;
    this._clearFirstReplyTimeout();
    this._clearBootTimer();
    try { signalTree(this.proc?.pid, 'SIGKILL'); } catch {}
  }

  isAlive() {
    return !!this.proc && this.proc.exitCode === null && !this.killed;
  }

  // 常驻 app-server 空闲时进程仍活着,不能用 isAlive() 判断「正在工作」
  isBusy() {
    return !!this.turnActive || !!this.booting;
  }
}

module.exports = { CodexAppServerWorker, chooseThreadRequest, isActiveWriterError };
