'use strict';
// WorkerSupervisor(§4.8):跨 framework 统一管理 worker 进程生命周期。
// - 进程池:按 session 管理,一次 spawn 多次 ask
// - Fan-out 取消:写 shutdown → SIGTERM → SIGKILL 梯度
// - Settlement unconditional:worker 结束必发 worker_settled 事件
// - Result / Milestone 块解析:驱动 task 状态流转

const fs = require('fs');
const store = require('./store');
const actions = require('./actions');
const config = require('./config');
const P = require('./paths');
const { signalTree, pidAlive } = require('./kill-tree');
const { ClaudeCodeWorker } = require('./providers/claude-code');
const { CodexWorker } = require('./providers/codex');
const { CodexAppServerWorker } = require('./providers/codex-appserver');
const { extractResult, extractMilestone } = require('./result');
const { LanBridge } = require('./lan-bridge');
const log = require('./log');

// 全局搜 session(task session 或 chat session 都要能找到)
function findSession(sessionId) {
  // 优先从 task 里找
  for (const task of store.listTasks()) {
    for (const s of store.listSessions(task.id)) {
      if (s.id === sessionId) return { session: s, task, kind: 'task' };
    }
  }
  // 再找 chat session
  const cs = store.loadTalkSession(sessionId);
  if (cs) return { session: cs, task: null, kind: 'chat' };
  return null;
}


// 远端转发失败必须**通知前端**,不能只写日志。
// 2026-10-13 实际症状:家里 Air 在 Tailscale 里离线,发过去的消息 connect 超时 60s →
// 这里只有一行 log.error → GUI 那边的三圆点占位**永远转下去**,用户看到的是「一直卡着没回复」。
// 本地 worker 失联走的是 worker_stalled 事件(daemon 的 stall 清扫),GUI 已经会清占位并提示,
// 所以远端也复用同一个事件,GUI 不用改协议。
function _emitRemoteFailed(events, sessionId, stage, err) {
  try {
    events.append('worker_stalled', 'daemon', sessionId, {
      reason: 'remote_failed',
      stage,
      detail: err && err.message ? err.message : String(err),
    });
  } catch {}
}

class WorkerSupervisor {
  constructor({ events, workerClasses = null, transcriptExists = null }) {
    this.events = events;
    this.lanBridge = null; // 由 daemon 注入(可选);用于把 remote agent 的 prompt 转给 LAN Bridge
    this.workers = new Map(); // sessionId → { worker, session, task, turnText }
    this.approvals = new Map(); // "sessionId:rpcId" → 待用户批准的请求(Codex manual 模式)
    this.workerClasses = workerClasses || {
      claude: ClaudeCodeWorker,
      codex: CodexAppServerWorker,
      oneShot: CodexWorker,
    };
    // 能不能 --resume 由「Agent 原生会话文件在不在」决定:
    // 终端刚开、还没说过话时 Claude 不落盘,硬 resume 会 exit 1。
    this._transcriptExists = transcriptExists || ((args) => require('./agent-transcripts').hasTranscript(args));
  }

  setLanBridge(lanBridge) {
    this.lanBridge = lanBridge;
    if (lanBridge) lanBridge.approvalHost = this;
  }

  // 远端 worker 的审批(远端 claude 的 can_use_tool):存进和本地同一张表,
  // GET /api/approvals 能列出来;resolveApproval 时调 decide() 转回远端。
  registerRemoteApproval(info, decide) {
    if (!info || !info.id) return;
    this.approvals.set(info.id, { ...info, _remote: true, _decide: decide });
  }

  get(sessionId) {
    return this.workers.get(sessionId);
  }

  // agent 状态(任务中 / 会话中 分开):running(正在出活)/ offline(进程断)/ idle(无)
  // 判定只看「worker 进程活不活 + 当前是否在一轮里」,不看 session.status:
  // 给已结束的会话续发一条消息时 session.status 还是 finished,但 worker 确实在跑,
  // 之前按 status==='active' 过滤会把它当成空闲(2026-11-20 行程助手实际在工作,右侧栏显示空闲)。
  agentStatus(agentId) {
    const st = { task: 'idle', chat: 'idle' };
    const rank = { idle: 0, running: 1, offline: 2 };
    const pick = (cur, next) => (rank[next] > rank[cur] ? next : cur);
    const stateOf = (session) => {
      const entry = this.workers.get(session.id);
      const w = entry && entry.worker;
      if (!w) return 'idle';
      if (!w.isAlive()) return session.status === 'active' ? 'offline' : 'idle';
      return (typeof w.isBusy === 'function' ? w.isBusy() : true) ? 'running' : 'idle';
    };
    for (const task of store.listTasks()) {
      if (task.archived === true) continue; // 归档任务不统计
      for (const s of store.listSessions(task.id)) {
        if (s.worker !== agentId) continue;
        if (s.kind === 'chat') continue; // 跳过旧的 chat-as-task(只算 talk/)
        st.task = pick(st.task, stateOf(s));
      }
    }
    // chat sessions from talk/
    for (const cs of store.listTalkSessions()) {
      if (cs.archived === true) continue; // 归档会话不统计
      if (cs.worker !== agentId) continue;
      // TUI 终端会话没有 daemon worker,状态来自 herdr 的 OSC 7501(status 事件)
      if (cs.runtime === 'terminal') {
        if (cs.chat_state === 'working' || cs.chat_state === 'blocked') st.chat = pick(st.chat, 'running');
        continue;
      }
      st.chat = pick(st.chat, stateOf(cs));
    }
    return st;
  }

  // 派活:给 session 起 worker 进程并发送初始 prompt。
  // initialText 为空时用任务需求拼默认派活 prompt。
  // 支持 task session(有 task)和 chat session(无 task,纯聊天)。
  dispatch(sessionId, initialText, { resumeMessages = [], effort = 'medium', mode = 'auto' } = {}) {
    const found = findSession(sessionId);
    if (!found) throw new Error(`session 不存在: ${sessionId}`);
    const { session, task, kind } = found;
    const agent = store.loadAgent(session.worker);
    if (agent) agent.cwd = P.expandHome(agent.cwd); // 存储可用 ~/ 相对,使用层展开(便于移植)
    if (!agent) throw new Error(`agent 不存在: ${session.worker}`);
    const framework = store.loadFramework(agent.framework);
    if (!framework) throw new Error(`framework 不存在: ${agent.framework}`);

    // Remote agent(配置了 remote 字段):走 LAN Bridge,不在本机起进程
    // 事件由 lan-bridge 转发到 EventLog,GUI SSE 链路与本地无差异
    if (agent.remote && this.lanBridge) {
      // 不再手工拼项目上下文:Claude/Codex 自己会从 cwd 读 CLAUDE.md / AGENTS.md。
      // 手工注入会作为一条 user 消息落进原生会话,TUI resume 时会被显示出来。
      const taskPrompt = kind === 'chat' ? buildChatPrompt(session) : buildDispatchPrompt(task, framework);
      const prompt = (initialText || taskPrompt).trim();
      // 异步转发;不返回 worker(remote worker 在远端),但上层不需要句柄
      this.lanBridge.dispatchToRemote({
        agent, text: prompt, sessionId, actor: 'daemon', effort, mode, kind,
        taskId: task ? task.id : null,
        resume: resumeMessages.length > 0,
      }).catch((e) => {
        log.error(`[supervisor] remote dispatch 失败: ${e.message}`);
        _emitRemoteFailed(this.events, sessionId, 'dispatch', e);
      });
      return null;
    }

    // 清理旧 worker(如重派)— 同步 SIGKILL 旧 worker,等异步 setTimeout 不可靠
    const old = this.workers.get(sessionId);
    if (old && old.worker && old.worker.proc?.pid && !old.worker.proc.killed) {
      try { signalTree(old.worker.proc.pid, 'SIGKILL'); } catch {}
    }
    this.workers.delete(sessionId);

    const entry = { session, task, agent, kind, turnText: '', turnTools: [], settled: false, turnResult: null };
    // worker 字段优先:codex-appserver = 常驻 app-server;codex-exec = 旧 one-shot 路径。
    // 没写 worker 时保持旧行为:one_shot(OpenClaw 等)→ CodexWorker,其余 → ClaudeCodeWorker。
    const WorkerClass = framework.worker === 'codex-appserver'
      ? this.workerClasses.codex
      : framework.delegation_role === 'one_shot'
        ? this.workerClasses.oneShot
        : this.workerClasses.claude;
    // 只有 Agent 原生会话真落盘了才 resume;否则退回拼历史(或新建)
    const canResume = !!(session.agent_session_started && session.agent_session_id
      && this._transcriptExists({ session, agent, framework }));
    const worker = new WorkerClass({
      framework,
      agent,
      session,
      effort,
      mode,
      resumeSessionId: canResume ? session.agent_session_id : null,
      onSessionId: (id) => {
        if (!id || id === session.agent_session_id) return;
        try {
          actions.setAgentSession(session.id, { agent_session_id: id });
          session.agent_session_id = id;
          session.agent_session_started = true;
        } catch (e) {
          log.warn(`[${session.id}] 持久化 agent session id 失败: ${e.message}`);
        }
      },
      onAssistant: (text) => this._onAssistant(entry, text),
      onToolCall: (tool) => this._onToolCall(entry, tool),
      // JARVIS backend: 把 token 级增量推成 message_delta，给手机做流式气泡/TTS
      onStream: (ev) => this._onStream(entry, ev),
      onTurnEnd: (result) => this._onTurnEnd(entry, result),
      onExit: (r) => this._onExit(entry, r),
      onUsage: (usage) => this._onUsage(entry, usage),  // codex turn.completed 上报 token 用量
      onApprovalRequest: (req) => this._onApprovalRequest(entry, sessionId, req),
    });
    entry.worker = worker;
    this.workers.set(sessionId, entry);

    // 首轮 prompt = 用户消息 / 任务需求。项目上下文由 CLI 自己从 cwd 读取,
    // daemon 不再注入(避免在原生会话里多出一条 user 消息,切 TUI 时被显示)。
    // 已有 Agent 原生会话时交给 provider 自己 resume,不再拼历史文本。
    const taskPrompt = kind === 'chat' ? buildChatPrompt(session) : buildDispatchPrompt(task, framework);
    const prompt = (initialText || taskPrompt).trim();
    if (resumeMessages.length && !canResume) {
      // 旧会话没有可 resume 的原生 id:退回拼历史。
      const ctx = resumeMessages.map((m) => `[${m.role}] ${String(m.content).slice(0, 500)}`).join('\n');
      worker.start(`${prompt}\n\n--- 之前会话上下文 ---\n${ctx}`);
    } else {
      worker.start(prompt);
    }
    // 登记 pid(start 之后 proc 才存在):重启时只按登记表 + 环境标记清理自己的遗留进程
    try {
      const pid = worker.proc && worker.proc.pid;
      if (pid) require('./process-registry').register(pid, 'worker', { sessionId, agentId: agent.id });
    } catch {}
    const payload = { worker: agent.id, kind };
    if (task) payload.task_id = task.id;
    this.events.append('worker_dispatched', 'daemon', sessionId, payload);
    return worker;
  }

  // 给 worker 发消息;进程不在则新建(§4.2 接力机制)
  async send(sessionId, text, actor = 'ronnie', effort = 'medium', mode = 'auto', opts = {}) {
    const found = findSession(sessionId);
    if (!found) throw new Error(`session 不存在: ${sessionId}`);
    const { session, kind } = found;
    const agent = store.loadAgent(session.worker);
    if (agent) agent.cwd = P.expandHome(agent.cwd); // 存储可用 ~/ 相对,使用层展开(便于移植)
    // 失败重试：这条用户消息已经在会话里，别再追加一条重复的
    const skipUserMessage = !!(opts && opts.skipUserMessage);

    if (kind === 'chat') {
      if (!skipUserMessage) {
        actions.appendChatMessage(sessionId, { role: 'user', content: text }, actor);
      }
      // 用户发起新一轮 → 清除上一轮 interrupted 标记
      try {
        const s = store.loadTalkSession(sessionId);
        if (s && s.interrupted) { s.interrupted = false; store.saveTalkSession(s); }
      } catch {}
    } else if (!skipUserMessage) {
      actions.appendMessage(session.task_id, sessionId, { role: 'user', content: text }, actor);
    }
    // Remote agent:走 LAN Bridge(短消息直接转发;同 session 复用远端 worker)
    if (agent && agent.remote && this.lanBridge) {
      this.lanBridge.dispatchToRemote({
        agent, text, sessionId, actor, effort, mode, kind,
        taskId: session.task_id || null,
        // 从终端切回界面后第一条消息:带原生会话 id 去远端 --resume,上下文不丢
        resume: kind === 'chat' && !!session.agent_session_id,
      }).catch((e) => {
        log.error(`[supervisor] remote send 失败: ${e.message}`);
        _emitRemoteFailed(this.events, sessionId, 'send', e);
      });
      return { dispatched: true, remote: true };
    }
    const entry = this.workers.get(sessionId);

    // 长会话复用(社区成熟方式):worker 活着 → sendText 用户消息,CC 自己记住上下文
    // 每次只发用户消息,不重发历史 → 快、不卡
    if (entry && entry.worker && entry.worker.isAlive() && !(entry.worker.needsRestart && entry.worker.needsRestart())) {
      entry.turnText = '';
      // 先应用本轮偏好:codex 切模式需要重建进程;claude 需要先判断要不要重启(见 needsRestart)
      entry.worker.setEffort?.(effort);
      entry.worker.setMode?.(mode);
      if (entry.worker.needsRestart && entry.worker.needsRestart()) {
        // claude 的 --permission-mode 只在启动参数里:模式和启动时不同 → 杀掉重起(带 --resume 接回)
        try { if (entry.worker.proc?.pid) signalTree(entry.worker.proc.pid, 'SIGKILL'); } catch {}
        this.workers.delete(sessionId);
      } else {
        entry.worker.sendText(text);
        return { dispatched: false };
      }
    }
    // worker 死了/失联 → 杀残留 + 新建(全新 spawn,上下文从 session 历史重建)
    if (entry?.worker?.proc?.pid) {
      try { signalTree(entry.worker.proc.pid, 'SIGKILL'); } catch {}
    }
    this.workers.delete(sessionId);
    const prior = kind === 'chat' ? store.loadTalkSession(sessionId).messages.slice(0, -1) : store.loadSession(session.task_id, sessionId).messages.slice(0, -1);
    this.dispatch(sessionId, text, { resumeMessages: prior, effort, mode });
    return { dispatched: true };
  }

  // 取消 session(§4.8 取消梯度)。返回 Promise。
  async cancelSession(sessionId, reason = 'user_requested') {
    const found = findSession(sessionId);
    const entry = found && this.workers.get(sessionId);
    if (entry && entry.worker) {
      entry.settled = true; // 阻止进程退出时重复发 settlement
      await cancelWorker(entry);
    }
    if (found) {
      if (found.kind === 'chat') {
        actions.abortChatSession(sessionId, 'daemon');
      } else {
        actions.abortSession(found.session.task_id, sessionId, 'daemon');
      }
      this.events.append('worker_settled', 'daemon', sessionId, { reason: 'cancelled' });
    }
  }

  // 停止当前生成(保留会话:仅杀 worker,不标记 session 为 aborted,
  // 下次 send 会自动 dispatch 新 worker 续上)
  async stopGeneration(sessionId) {
    const entry = this.workers.get(sessionId);
    if (!entry || !entry.worker) {
      // 没有正在跑的本地 worker:不要发 chat_stopped,否则前端会假显示"已停止生成"
      let remote = false;
      try {
        const found = findSession(sessionId);
        const agent = found && store.loadAgent(found.session.worker);
        remote = !!(agent && agent.remote);
      } catch {}
      return { stopped: false, remote };
    }
    entry.settled = true; // 阻止进程退出时重复发 settlement
    const w = entry.worker;
    const targetPid = w.proc?.pid;
    // 先请求 app-server 中断本轮(优雅),再拆整个进程树
    try { w.interrupt?.(); } catch {}
    try { w.shutdown(); } catch {}
    this.workers.delete(sessionId);

    const groupAlive = (pid) => {
      if (!pid) return false;
      try { process.kill(-pid, 0); return true; } catch { return false; }
    };
    if (targetPid) {
      try { signalTree(targetPid, 'SIGTERM'); } catch {}
      setTimeout(() => { try { signalTree(targetPid, 'SIGTERM'); } catch {} }, 500);
      setTimeout(() => { try { signalTree(targetPid, 'SIGKILL'); } catch {} }, 1500);
      // 等进程组真正退出(最多 2.5s),再通知前端"已停止生成"
      const t0 = Date.now();
      while (Date.now() - t0 < 2500) {
        if (!pidAlive(targetPid) && !groupAlive(targetPid)) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (pidAlive(targetPid) || groupAlive(targetPid)) {
        try { signalTree(targetPid, 'SIGKILL'); } catch {}
      }
    }
    // 不调 abortChatSession,保持 session.status='active';只发事件让前端摘掉占位
    this.events.append('chat_stopped', 'daemon', sessionId, { reason: 'user_stopped' });
    return { stopped: true };
  }

  // 取消 task 下所有 active session
  async cancelTask(taskId, reason = 'user_requested') {
    const found = store.listSessions(taskId).map((session) => ({ session }));
    for (const { session } of found) {
      const entry = this.workers.get(session.id);
      if (entry && entry.worker) {
        entry.settled = true;
        await cancelWorker(entry);
      }
      actions.abortSession(taskId, session.id, 'daemon');
      this.events.append('worker_settled', 'daemon', session.id, { reason: 'cancelled' });
    }
    actions.abortTask(taskId, 'daemon', reason);
  }

  // 关闭所有 worker(daemon 退出)— 同步 kill,避免 setTimeout 来不及
  // (否则 daemon 退出后 worker 变孤儿,会卡在「running」状态污染下个 daemon)
  shutdown() {
    for (const entry of this.workers.values()) {
      const w = entry.worker;
      if (!w || !w.proc || w.proc.exitCode !== null) continue;
      const pid = w.proc.pid;
      try { w.shutdown(); } catch {}
      try { signalTree(pid, 'SIGTERM'); } catch {}
      try { signalTree(pid, 'SIGKILL'); } catch {}
    }
    this.workers.clear();
  }

  // 清理 daemon 重启前残留的 worker 进程。
  // 只清理「我们登记过 + 环境变量带 AW_WORKBENCH_WORKER=1」的进程:
  // 不能按命令行正则杀 PPID=1 的 claude/codex —— 用户自己在终端后台起的也会被误杀。
  reclaimOrphanWorkers() {
    const cp = require('child_process');
    const registry = require('./process-registry');
    let count = 0;
    for (const child of registry.load().children || []) {
      const pid = Number(child.pid);
      if (!pid) continue;
      let marker = false;
      try {
        const out = cp.execSync(`ps eww -p ${pid} -o command=`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        marker = out.includes('AW_WORKBENCH_WORKER=1');
      } catch { marker = false; }
      if (!marker) { registry.unregister(pid); continue; }
      // detached 进程的 pid 就是进程组 id,连子孙一起收掉;失败再单杀
      try { process.kill(-pid, 'SIGKILL'); count++; }
      catch { try { process.kill(pid, 'SIGKILL'); count++; } catch {} }
      registry.unregister(pid);
    }
    if (count > 0) log.info(`daemon 启动清理 ${count} 个遗留 agent 进程`);
  }

  // 启动时标记被打断的对话:某会话最后一条 worker 事件是 worker_dispatched(没有 worker_settled)
  // = 上一轮在派活后被打断(daemon 重启/崩溃),给会话打 interrupted 标记,前端据此提示,不丢已答内容。
  markInterruptedTurns() {
    try {
      const lines = fs.readFileSync(P.files.events, 'utf8').split('\n').filter(Boolean);
      const lastWorker = new Map(); // target(sessionId) -> 最后一条 worker 事件 kind
      for (const line of lines) {
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.kind === 'worker_dispatched' || ev.kind === 'worker_settled') lastWorker.set(ev.target, ev.kind);
      }
      let marked = 0;
      for (const [sid, kind] of lastWorker) {
        if (kind !== 'worker_dispatched') continue;
        try {
          if (fs.existsSync(P.talkSessionFile(sid))) {
            const sess = store.loadTalkSession(sid);
            if (sess && !sess.interrupted) {
              sess.interrupted = true;
              store.saveTalkSession(sess);
              marked++;
            }
          }
        } catch {}
      }
      if (marked > 0) log.info(`daemon 启动: 标记 ${marked} 个被打断的会话`);
    } catch (e) {
      log.warn(`markInterruptedTurns 失败: ${e.message}`);
    }
  }

  // ── 内部 ──

  _onAssistant(entry, text) {
    if (!entry || entry.settled) return; // 已停止生成:迟到的输出不再落库
    entry.turnText += (entry.turnText ? '\n' : '') + text;
    // 每条 assistant 消息只带它自己的 tool_use(拿完即清,避免跨消息累积)
    const toolsThisMsg = entry.turnTools;
    entry.turnTools = [];
    // result 只在 turnEnd 后贴给最后一条,避免一轮里多条消息都重复挂 result_files → 渲染多个附件
    const msgPayload = { role: 'assistant', content: text, tools: toolsThisMsg.length ? [...toolsThisMsg] : undefined };
    if (entry.kind === 'chat') {
      actions.appendChatMessage(entry.session.id, msgPayload, entry.session.worker);
    } else {
      actions.appendMessage(entry.session.task_id, entry.session.id, msgPayload, entry.session.worker);
    }
    // milestone 仅对 task session 有意义
    if (entry.kind === 'task') {
      const milestone = extractMilestone(text);
      if (milestone) actions.appendMilestone(entry.task.id, milestone, entry.session.worker);
    }
  }

  // ── 审批请求(Codex manual / on-request)──
  _onApprovalRequest(entry, sessionId, req) {
    const id = `${sessionId}:${req.rpcId}`;
    const info = {
      id,
      sessionId,
      taskId: entry.task ? entry.task.id : null,
      agentId: entry.agent ? entry.agent.id : null,
      kind: req.kind,
      summary: req.summary,
      command: req.command || null,
      cwd: req.cwd || null,
      reason: req.reason || null,
      startedAtMs: req.startedAtMs || Date.now(),
    };
    this.approvals.set(id, { ...info, rpcId: req.rpcId });
    try {
      this.events.append('approval_requested', 'worker', sessionId, info);
    } catch (e) {
      log.warn(`[${sessionId}] 记录审批请求失败: ${e.message}`);
    }
  }

  listApprovals() {
    return [...this.approvals.values()].map((a) => {
      const { rpcId, _decide, ...rest } = a;
      return rest;
    });
  }

  // decision: accept / acceptForSession / decline / cancel
  resolveApproval(id, decision = 'accept') {
    const a = this.approvals.get(id);
    if (!a) return { ok: false, error: '审批请求不存在或已处理' };
    if (typeof a._decide === 'function') {
      // 远端审批:异步转给远端 worker,先回 ok 让界面立刻收起卡片
      this.approvals.delete(id);
      Promise.resolve()
        .then(() => a._decide(decision))
        .then((ok) => {
          try { this.events.append('approval_resolved', 'ronnie', a.sessionId, { id, decision, ok, agentId: a.agentId }); } catch {}
        })
        .catch((e) => {
          try { this.events.append('approval_resolved', 'ronnie', a.sessionId, { id, decision, ok: false, error: e.message, agentId: a.agentId }); } catch {}
        });
      return { ok: true, sessionId: a.sessionId, remote: true };
    }
    const entry = this.workers.get(a.sessionId);
    const worker = entry && entry.worker;
    const ok = worker && typeof worker.respondApproval === 'function'
      ? worker.respondApproval(a.rpcId, decision)
      : false;
    this.approvals.delete(id);
    try {
      this.events.append('approval_resolved', 'ronnie', a.sessionId, { id, decision, ok, agentId: a.agentId });
    } catch {}
    return { ok, sessionId: a.sessionId };
  }

  // 轮次结束/进程退出:清掉该会话还没答的审批
  _clearApprovals(sessionId, reason) {
    let n = 0;
    for (const [id, a] of this.approvals) {
      if (a.sessionId !== sessionId) continue;
      this.approvals.delete(id);
      n++;
      try {
        this.events.append('approval_resolved', 'daemon', sessionId, { id, decision: 'expired', reason });
      } catch {}
    }
    return n;
  }

  _onToolCall(entry, tool) {
    // tool:{ name, input, id, status }
    entry.turnTools.push(tool);
    // 推到 SSE 让 GUI 显示"正在跑: $command"(item.started 时 status=in_progress)
    try { this.events.append('tool_call', 'codex', entry.session.id, { ...tool, ts: Date.now() }); } catch {}
  }

  // JARVIS backend: Claude CLI --include-partial-messages 的 stream_event → message_delta。
  // 原版 Workbench 的 GUI 只需整段 assistant 消息，手机语音要 token 级增量。
  _onStream(entry, ev) {
    if (!ev || ev.type !== 'stream_event') return;
    const delta = ev.event && ev.event.delta && ev.event.delta.text;
    if (!delta) return;
    try {
      this.events.append('message_delta', 'worker', entry.session.id, { text: delta, ts: Date.now() });
    } catch {}
  }

  // Codex turn.completed 上报 token 用量(借鉴 codex 0.149 的 turn.completed.usage)
  // 写到 events.jsonl 供后续按任务/会话计费
  _onUsage(entry, usage) {
    try {
      if (!this.events) return;
      this.events.append('usage_record', 'codex', entry.session.id, {
        session_id: entry.session.id,
        agent_id: entry.agent.id,
        ...usage,
      });
    } catch (e) {
      log.warn(`[_onUsage] 写 usage 失败: ${e.message}`);
    }
  }

  _onTurnEnd(entry, passedResult) {
    if (!entry || entry.settled) return; // 用户已停止:不再落结果/完成任务
    if (entry.session) this._clearApprovals(entry.session.id, 'turn_end');
    // 每轮结束都发明确信号:GUI/桌宠靠它把「工作中」收回,而不是等 worker 退出。
    // 任务会话的 codex/claude worker 是常驻的,不发这个事件右侧栏会一直显示「工作」。
    if (entry && entry.session) {
      try { this.events.append('chat_turn_end', 'daemon', entry.session.id, { worker: entry.session.worker, kind: entry.kind }); } catch {}
    }
    const result = passedResult || extractResult(entry.turnText);
    entry.turnResult = result;
    // result 持久化:用 message_appended 事件把 result 挂到对应消息上(events.jsonl 重启后仍可重放)
    if (result && entry.kind === 'chat' && entry.agent && String(entry.agent.framework || '').includes('claude')) {
      try {
        const sess = store.loadTalkSession(entry.session.id);
        if (sess && sess.messages && sess.messages.length) {
          // 找最后一个 assistant 消息
          for (let i = sess.messages.length - 1; i >= 0; i--) {
            if (sess.messages[i].role === 'assistant') {
              const ts = sess.messages[i].ts || sess.messages[i].user_ts || '';
              this.events.append('result_attached', 'daemon', entry.session.id, {
                role: 'assistant',
                ts,
                result,
              });
              break;
            }
          }
        }
      } catch {}
    }
    if (!result) return; // 没交付,继续等指令
    if (entry.kind === 'chat') {
      // 聊天会话:每轮结束只记录交付文件,**不结束会话、不杀进程**。
      // 会话保持 active,worker 保持存活,下一条消息直接继续对话。
      if (result && result.result_files && result.result_files.length) {
        try {
          const sess = store.loadTalkSession(entry.session.id);
          if (sess) {
            sess.result_files = [...(sess.result_files || []), ...result.result_files];
            store.saveTalkSession(sess);
          }
        } catch {}
      }
      return;
    }
    try {
      actions.completeTask(entry.task.id, result, entry.session.worker);
      const fresh = store.loadTask(entry.task.id);
      actions.finishSession(entry.task.id, entry.session.id, 'finished', 'daemon', {
        result_path: fresh && fresh.result_path,
      });
    } catch (e) {
      // 失败也继续(可能任务已被终止)
    }
    entry.settled = true; // 阻止进程退出时 _onExit 重复发 settlement
    this.events.append('worker_settled', 'daemon', entry.session.id, { reason: 'success', result_status: result.status });
    // 交付完成,关掉 worker 进程
    this._teardown(entry.session.id);
  }

  _onExit(entry, { reason, detail, claude_session_id }) {
    if (entry && entry.session) this._clearApprovals(entry.session.id, 'worker_exit');
    if (entry.settled) return;
    entry.settled = true;
    if (claude_session_id && claude_session_id !== entry.session.agent_session_id) {
      try {
        actions.setAgentSession(entry.session.id, { agent_session_id: claude_session_id });
        entry.session.agent_session_id = claude_session_id;
        entry.session.agent_session_started = true;
      } catch (e) {
        log.warn(`[${entry.session.id}] 退出时持久化 agent session id 失败: ${e.message}`);
      }
    }
    this.events.append('worker_settled', 'daemon', entry.session.id, { reason, detail, claude_session_id });
    // 进程退出但无 Result:session 保持 active,task 留在 in_progress(等重派)
    if (reason !== 'success' && reason !== 'cancelled') {
      // 不自动标记,留给调用方;只记录事件
    }
  }

  _teardown(sessionId) {
    const entry = this.workers.get(sessionId);
    if (!entry) return;
    if (entry.worker) entry.worker._superseded = true;
    const w = entry.worker;
    if (!w || !w.proc || w.proc.exitCode !== null) {
      this.workers.delete(sessionId);
      return;
    }
    const targetPid = w.proc.pid; // 锁定 PID,避免误杀替换进程
    try { w.shutdown(); } catch {}
    setTimeout(() => {
      // PID 校验:目标进程是否还活着(避免 OS PID recycling 误杀新进程)
      if (pidAlive(targetPid)) {
        try { signalTree(targetPid, 'SIGTERM'); } catch {}
      }
    }, 2000);
    setTimeout(() => {
      if (pidAlive(targetPid)) {
        try { signalTree(targetPid, 'SIGKILL'); } catch {}
      }
    }, 5000);
    this.workers.delete(sessionId);
  }
}

// 单个 worker 的取消梯度(§4.8)
function cancelWorker(entry) {
  return new Promise((resolve) => {
    const w = entry.worker;
    const cfg = w.framework.cancellation || {};
    const graceful = cfg.graceful_timeout_ms ?? 5000;
    const hard = cfg.hard_timeout_ms ?? 10000;
    w.shutdown();
    let sigTermSent = false;
    const timer = setInterval(() => {
      if (!w.isAlive()) {
        clearInterval(timer);
        resolve();
        return;
      }
      const elapsed = Date.now() - start;
      if (elapsed > graceful && !sigTermSent) {
        sigTermSent = true;
        w.proc?.kill('SIGTERM');
      } else if (elapsed > hard) {
        w.kill();
        clearInterval(timer);
        resolve();
      }
    }, 200);
    const start = Date.now();
  });
}

function buildDispatchPrompt(task, framework) {
  const due = task.due_at ? `(到期: ${task.due_at})` : '';
  // 报告协议文件因 framework 而异:claude-code 用 CLAUDE.md,codex/openclaw 用 AGENTS.md
  const ctxFiles = (framework && framework.agent_context_files) || ['CLAUDE.md'];
  const reportFile = ctxFiles.find((f) => f.endsWith('.md')) || 'CLAUDE.md';
  const goalLine = task.goal ? `\n/goal ${task.goal}\n` : '';
  return [
    `你被指派执行任务 ${task.id}${due}。`,
    `标题: ${task.title}`,
    `需求: ${task.requirements}` + goalLine,
    '',
    `请开始执行。任务全部完成后,最后一条消息必须以 ## Result JSON 块结尾(格式见项目根 ${reportFile} 的「任务报告协议」章节)。`,
    // ⚠️ 这段必须放在**平台注入的 prompt** 里,不能只靠 agent 项目文件 ——
    // 2026-09-09 的教训:8 个 agent 只有 2 个写了「任务报告协议」章节;2026-09-22 又踩了一次:
    // records agent 写不进 Obsidian(沙箱拦),它老实把情况写进了 summary,**状态却报 completed**
    // → 任务进「待审」队列,主人以为已经做完了。平台的 `status==='failed' → terminated` 分支
    // 早就写好了,但没有一个 agent 知道要这么报。放在这里所有 agent 都能收到。
    '',
    '⚠️ **如实报告状态**:如果你**没能完成要求的产出**(权限/沙箱被拦、依赖或模型缺失、输入读不到、关键步骤失败),',
    '必须报 `"status": "failed"` 并在 `"error"` 里写清具体原因,**不要报 `completed` 再把问题塞进 summary**。',
    '平台据此把任务标成「终止」等你处理;报成 completed 会让它进「待审」队列,看起来像已经做完了。',
    '反过来,如果产出确实完成了、只是有次要瑕疵,那才该报 completed,把瑕疵写进 summary。',
    '',
    '⚠️ **result_files 只列交付物**:只放主人需要验收/使用的最终文件(通常 1-3 个);',
    '不要列日志、过程稿、归档副本、临时脚本,或你顺手修的工具代码 —— 这些写进 actions_taken/summary 即可。',
    '列太多过程文件会让待审列表和桌宠把过程文件当成待确认文件,增加主人的确认负担。',
  ].join('\n');
}

// Chat session prompt(没有 task context):简短提示这是对话
function buildChatPrompt(session) {
  return `你是 ${session.worker}。这是一场普通对话(非任务派活),用你的常用风格直接回复主人的问题或请求即可,无需返回 ## Result 块。`;
}

// 项目上下文(CLAUDE.md / AGENTS.md)由 CLI 自己从 cwd 读取,daemon 不再拼进 prompt。



module.exports = { WorkerSupervisor };
