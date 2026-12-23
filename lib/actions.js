'use strict';
// 业务动作层:任务 / 会话 / agent / framework 的完整生命周期。
// 供 daemon 与 CLI 共用。所有变更遵循 §4.9 写入顺序:文件先写,事件最后 append。
// 约定:每个动作最后一个参数是 actor(触发者名,如 ronnie / daemon / main)。

const fs = require('fs');
const store = require('./store');
const { EventLog, shared } = require('./events');
const { newTaskId, newSessionId, todayStr } = require('./id');
const { nowUtc } = require('./time');
const { manifestFile, agentFile, taskDir, dirs, sessionFile } = require('./paths');
const processMd = require('./process-md');
const sessionEvents = require('./session-events');
const events = shared();
// 启动时把 events 实例注入 store,store 才能派生 messages
store.setEvents(events);

const TASK_STATUS = ['pending', 'in_progress', 'verifying', 'completed', 'terminated'];

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// ── Task ──────────────────────────────────────────────
// 重复规则归一化。老任务没有 repeat 字段 → { freq: 'once' }。
// weekdays 只在 weekly 时有意义,统一成升序去重的 0-6 整数数组(0=周日)。
function normalizeRepeat(r) {
  const src = (r && typeof r === 'object') ? r : {};
  const freq = ['once', 'daily', 'weekly'].includes(src.freq) ? src.freq : 'once';
  const weekdays = Array.isArray(src.weekdays)
    ? [...new Set(src.weekdays.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort()
    : [];
  return { freq, weekdays };
}

function createTask({ title, requirements = '', actor, due_at = null, assigned_to = 'jarvis', attachments = [], kind = 'task', goal = null, repeat = null }) {
  assert(title, 'title 必填');
  const id = newTaskId(title);
  const now = nowUtc();
  const task = {
    schema_version: 1,
    id,
    title,
    status: 'pending',
    due_at,
    created_at: now,
    updated_at: now,
    created_by: actor,
    assigned_to,
    iteration: 1,
    requirements,
    next_action: null,
    attachments, // [{ path, name, size }]
    goal: (typeof goal === 'string' && goal.trim()) ? goal.trim() : null, // 目标(可选):派活时作为 /goal 指令附给 worker
    // 重复规则:{ freq: 'once'|'daily'|'weekly', weekdays: [0-6] }(weekdays 仅 weekly 用,0=周日)
    // 老任务没有这个字段 → 读取处一律按 { freq:'once' } 处理,保持一次性语义
    repeat: normalizeRepeat(repeat),
    history: [{ ts: now, by: actor, kind: 'created', text: '任务创建' }],
    sessions: [],
    result_path: null,
    kind, // 'task'(显式任务)| 'chat'(聊天载体,不出现在任务清单)
  };
  store.saveTask(task);
  events.append('task_created', actor, id, { title, kind });
  return task;
}

function updateTask(id, { title, requirements, next_action, due_at, actor, goal, repeat, assigned_to, pinned }) {
  const task = store.loadTask(id);
  assert(task, `任务不存在: ${id}`);
  const now = nowUtc();
  const changed = [];
  if (title !== undefined && title !== task.title) {
    task.title = title;
    changed.push('title');
  }
  if (requirements !== undefined) {
    task.requirements = requirements;
    changed.push('requirements');
    task.history.push({ ts: now, by: actor, kind: 'requirement_update', text: '需求更新' });
  }
  if (next_action !== undefined) {
    task.next_action = next_action;
    changed.push('next_action');
  }
  if (due_at !== undefined) {
    task.due_at = due_at;
    task.due_fired = false; // 重新排期后可再次触发 task_due
    changed.push('due_at');
  }
  if (repeat !== undefined) {
    task.repeat = normalizeRepeat(repeat);
    task.due_fired = false; // 改了重复规则 → 重新武装
    changed.push('repeat');
  }
  if (assigned_to !== undefined) {
    task.assigned_to = assigned_to || null; // 空 = 只提醒不派活
    changed.push('assigned_to');
  }
  if (goal !== undefined) {
    task.goal = (typeof goal === 'string' && goal.trim()) ? goal.trim() : null;
    changed.push('goal');
  }
  if (pinned !== undefined) {
    task.pinned = !!pinned;
    changed.push('pinned');
  }
  task.updated_at = now;
  store.saveTask(task);
  if (changed.length) events.append('task_updated', actor, id, { fields: changed });
  return task;
}

// 派活:建 session + 更新 task,发 task_assigned / worker_assigned / session_created。
// 实际 spawn worker 由 daemon 的 WorkerSupervisor 负责(见 supervisor.js)。
function assignTask(taskId, workerId, actor, { role = 'assigned', kind = 'task' } = {}) {
  const task = store.loadTask(taskId);
  assert(task, `任务不存在: ${taskId}`);
  const agent = store.loadAgent(workerId);
  assert(agent, `agent 不存在: ${workerId}`);
  assert(agent.enabled !== false, `agent 已禁用: ${workerId}`);

  const sessionId = newSessionId(taskId);
  const now = nowUtc();
  const session = {
    schema_version: 1,
    id: sessionId,
    task_id: taskId,
    worker: workerId,
    owner: task.assigned_to || 'jarvis',
    status: 'active',
    kind, // task(任务派活) | chat(聊天)——只有 task 反映到 agent 状态圆点
    created_at: now,
    messages: [],
    result_path: null,
  };

  store.saveSession(session);
  task.status = 'in_progress';
  task.assigned_to = workerId; // 派活即转移归属(原先只在 createTask 时写默认值 'jarvis',导致统计/详情一直显示 jarvis)
  task.updated_at = now;
  task.history.push({ ts: now, by: actor, kind: 'worker_assigned', text: `派给 ${workerId}` });
  task.sessions.push({ id: sessionId, worker: workerId, role, created_at: now });
  store.saveTask(task);

  events.append('task_assigned', actor, taskId, { worker: workerId });
  events.append('worker_assigned', actor, taskId, { worker: workerId });
  events.append('session_created', actor, sessionId, { task_id: taskId, worker: workerId });
  return { task, session };
}

// 完成任务。result 来自 session 最后一条 assistant 消息里的 ## Result 块(§4.5)。
// result.status: completed | failed;daemon 联动见 §4.5 表格。
function completeTask(taskId, result, actor) {
  const task = store.loadTask(taskId);
  assert(task, `任务不存在: ${taskId}`);
  const now = nowUtc();

  // 先写 manifest(§4.9:文件先,事件最后)
  const manifest = {
    schema_version: 1,
    task_id: taskId,
    completed_at: now,
    status: result.status,
    summary: result.summary || '',
    result_files: result.result_files || [],
    actions_taken: result.actions_taken || [],
    verification: result.verification || { mode: 'none' },
    error: result.error || null,
    // 保留 agent 输出的完整 Result 对象:如果它没按协议写 summary/result_files/actions_taken
    // (而是自定义字段,如 uid_range/delivered),这里照样能查到,不丢信息。
    raw: result,
  };
  store.writeJson(manifestFile(taskId), manifest);
  task.result_path = manifestFile(taskId);

  if (result.status === 'failed') {
    task.status = 'terminated';
    task.history.push({ ts: now, by: actor, kind: 'completed', text: `任务失败: ${result.summary || ''}` });
    events.append('task_failed', actor, taskId, { error: result.error, summary: result.summary });
  } else {
    const mode = result.verification?.mode || 'none';
    if (mode === 'human' || mode === 'peer') {
      task.status = 'verifying';
      task.next_action = mode === 'peer' ? `等验收 worker 确认` : `等主人确认`;
    } else {
      task.status = 'completed';
    }
    task.history.push({
      ts: now,
      by: actor,
      kind: 'completed',
      text: `交付完成 (${mode}): ${result.summary || ''}`,
    });
    events.append('task_completed', actor, taskId, { result_manifest_path: manifestFile(taskId), verification: mode });
  }

  task.updated_at = now;
  store.saveTask(task);
  processMd.regenerate(taskId); // §4.9:task_completed 事件落地后重生成
  return { task, manifest };
}

// 验收通过:verifying → completed。主人确认 Agent 交付的成果。
function approveTask(taskId, actor) {
  const task = store.loadTask(taskId);
  assert(task, `任务不存在: ${taskId}`);
  assert(task.status === 'verifying', `任务不在待审状态(当前: ${task.status})`);
  const now = nowUtc();
  task.status = 'completed';
  task.next_action = '';
  task.history.push({ ts: now, by: actor, kind: 'completed', text: '主人验收通过' });
  task.updated_at = now;
  store.saveTask(task);
  events.append('task_approved', actor, taskId, { title: task.title });
  processMd.regenerate(taskId);
  _markNotesOrganized(taskId);
  return task;
}

// 任务完成/验收通过后,把关联的整理记录从 organizing 标为 organized。
// approveTask 和 setTaskStatus(completed) 共用 —— 否则从卡片「完成」按钮走
// setTaskStatus 时记录会一直停在"整理中"(2026-09-09 实测)。
function _markNotesOrganized(taskId) {
  try {
    const notes = require('./notes');
    const found = notes.findByTaskId(taskId);
    const nowIso = new Date().toISOString();
    for (const r of found) {
      if (r.status === 'organizing') {
        const patch = { status: 'organized', organized: { task_id: taskId, at: nowIso, output_path: (r.organized && r.organized.output_path) || '' } };
        if (r.type === 'meeting') notes.updateMeetingMeta(r.id, patch);
        else if (r.type === 'quick_note') notes.updateQuickNoteMeta(r.id, patch);
        else if (r.type === 'text_note') notes.updateTextNote(r.id, patch);
        else if (r.type === 'file') notes.updateFileMeta(r.id, patch);
      }
    }
  } catch {}
}

// 退回修改:verifying → in_progress。Agent 继续做(带着主人的反馈)。
function rejectTask(taskId, reason, actor) {
  const initial = store.loadTask(taskId);
  assert(initial, `任务不存在: ${taskId}`);
  assert(initial.status === 'verifying', `任务不在待审状态(当前: ${initial.status})`);
  const now = nowUtc();
  // 把反馈写进最新 session 的 milestones,Agent 下一轮能读到。
  // appendMilestone 内部会自己 load/save,所以之后必须重新读任务,不能用旧快照覆盖。
  appendMilestone(taskId, { summary: `[主人退回] ${reason || '请调整'}` }, actor);
  const task = store.loadTask(taskId) || initial;
  task.status = 'in_progress';
  task.next_action = `主人退回修改: ${reason || '(无理由)'}`;
  task.history.push({ ts: now, by: actor, kind: 'rejected', text: `退回: ${reason || '(无理由)'}` });
  task.updated_at = now;
  store.saveTask(task);
  events.append('task_rejected', actor, taskId, { title: task.title, reason: reason || '' });
  processMd.regenerate(taskId);
  // 若关联记录,保持 organizing(Agent 继续做,退回原因已写 milestones)
  try {
    const notes = require('./notes');
    const found = notes.findByTaskId(taskId);
    for (const r of found) {
      if (r.status === 'organizing') {
        const patch = { status: 'organizing' };
        if (r.type === 'meeting') notes.updateMeetingMeta(r.id, patch);
        else if (r.type === 'quick_note') notes.updateQuickNoteMeta(r.id, patch);
        else if (r.type === 'text_note') notes.updateTextNote(r.id, patch);
        else if (r.type === 'file') notes.updateFileMeta(r.id, patch);
      }
    }
  } catch {}
  return task;
}

// 手动标记任务状态(如手动完成) — 直接改 status,不依赖 Result 块
function setTaskStatus(taskId, status, actor) {
  assert(TASK_STATUS.includes(status), `非法任务状态: ${status}`);
  const task = store.loadTask(taskId);
  assert(task, `任务不存在: ${taskId}`);
  task.status = status;
  task.updated_at = nowUtc();
  task.history.push({ ts: nowUtc(), by: actor, kind: 'completed', text: `手动标记为 ${status}` });
  store.saveTask(task);
  events.append('task_updated', actor, taskId, { fields: ['status'] });
  // 手动标记完成也要把关联的整理记录标为已整理(与 approveTask 一致)
  if (status === 'completed') _markNotesOrganized(taskId);
  return task;
}

function assertNoActive(taskId) {
  const active = store.listSessions(taskId).some((s) => s.status === 'active');
  if (active) throw new Error(`任务 ${taskId} 有进行中的会话,请先中止`);
}

// 归档任务(软删除):标记 archived,不删除数据。有活跃会话时拒绝。
function archiveTask(taskId, actor) {
  const task = store.loadTask(taskId);
  assert(task, `任务不存在: ${taskId}`);
  assertNoActive(taskId);
  if (task.archived) return task;
  task.archived = true;
  task.updated_at = nowUtc();
  store.saveTask(task);
  events.append('task_archived', actor, taskId, { title: task.title });
  return task;
}

// 从归档恢复
function restoreTask(taskId, actor) {
  const task = store.loadTask(taskId);
  assert(task, `任务不存在: ${taskId}`);
  task.archived = false;
  task.updated_at = nowUtc();
  store.saveTask(task);
  events.append('task_restored', actor, taskId, { title: task.title });
  return task;
}

// 彻底删除:移除 tasks/<id>/ 目录(events.jsonl 保留作 audit)。有活跃会话时拒绝。
function deleteTask(taskId, actor) {
  const task = store.loadTask(taskId);
  assert(task, `任务不存在: ${taskId}`);
  assertNoActive(taskId);
  fs.rmSync(taskDir(taskId), { recursive: true, force: true });
  events.append('task_deleted', actor, taskId, { title: task.title });
  return task;
}

// 软删除任务:标记 deleted=true,不真删文件。前端彻底隐藏(默认 + 归档 tab 都不显示),数据保留
function deleteTaskSoft(taskId, actor) {
  const task = store.loadTask(taskId);
  assert(task, `任务不存在: ${taskId}`);
  task.deleted = true;
  task.updated_at = nowUtc();
  store.saveTask(task);
  events.append('task_deleted', actor, taskId, { title: task.title, soft: true });
  return task;
}

function abortTask(taskId, actor, reason = 'user_requested') {
  const task = store.loadTask(taskId);
  assert(task, `任务不存在: ${taskId}`);
  const now = nowUtc();
  if (task.status !== 'terminated') {
    task.status = 'terminated';
    task.updated_at = now;
    task.history.push({ ts: now, by: actor, kind: 'completed', text: `任务终止 (${reason})` });
    store.saveTask(task);
  }
  events.append('task_aborted', actor, taskId, { reason });
  return task;
}

function appendMilestone(taskId, milestone, actor) {
  const task = store.loadTask(taskId);
  if (task) {
    task.history.push({ ts: nowUtc(), by: actor, kind: 'progress', text: milestone.summary });
    task.updated_at = nowUtc();
    store.saveTask(task);
  }
  events.append('milestone_appended', actor, taskId, milestone);
  processMd.regenerate(taskId);
}

// 追加一条消息到 session(不负责投递给 worker,那是 supervisor 的事)。
// 返回 { session, event }。
function appendMessage(taskId, sessionId, { role, content, tools, result }, actor) {
  const session = store.loadSession(taskId, sessionId);
  assert(session, `session 不存在: ${sessionId}`);
  const msg = { ts: nowUtc(), role, content };
  if (tools && tools.length) msg.tools = tools;
  if (result) msg.result = result;
  // 事件源化:只写事件 + 更新 session 元数据,消息从 events 派生
  session.updated_at = msg.ts;
  store.saveSession(session);
  const payload = { role, content };
  if (msg.tools) payload.tools = msg.tools;
  if (msg.result) payload.result = msg.result;
  const ev = events.append(sessionEvents.EV.MESSAGE, actor, sessionId, payload);
  // 派生的 messages 装入返回的 session
  session.messages = sessionEvents.loadSessionMessages(events, sessionId);
  return { session, event: ev };
}

function finishSession(taskId, sessionId, status, actor, { result_path = null } = {}) {
  const session = store.loadSession(taskId, sessionId);
  assert(session, `session 不存在: ${sessionId}`);
  session.status = status; // finished | finished_without_result | aborted
  if (result_path) session.result_path = result_path;
  store.saveSession(session);
  events.append('session_finished', actor, sessionId, { status });
  return session;
}

function abortSession(taskId, sessionId, actor) {
  const session = store.loadSession(taskId, sessionId);
  assert(session, `session 不存在: ${sessionId}`);
  session.status = 'aborted';
  store.saveSession(session);
  events.append('session_aborted', actor, sessionId, {});
  return session;
}

// ── Talk(独立 chat session) ─────────────────────────
// chat session 不依赖任务,会话数据存放在 talk/<id>/session.json。
function newTalkId() {
  // 形如 talk-<日期>-<HHMMSS>-<毫秒后3位>:带时间戳,永不复用。
  // 之前用序号(数量/max+1)在删除会话后会复用旧 id,
  // 远端 aw-lan-agent 的 workers 表按 session_id 缓存 worker → 撞号拿到旧进程串上下文。
  const date = todayStr();
  const t = new Date();
  const hh = String(t.getHours()).padStart(2, '0');
  const mm = String(t.getMinutes()).padStart(2, '0');
  const ss = String(t.getSeconds()).padStart(2, '0');
  const ms = String(t.getMilliseconds()).padStart(3, '0');
  return `talk-${date}-${hh}${mm}${ss}-${ms}`;
}

function createChatSession({ worker, actor, name, runtime = 'structured', agentSessionId = null, agentSessionStarted = false, scope = null }) {
  assert(worker, 'worker 必填');
  const agent = store.loadAgent(worker);
  assert(agent, `agent 不存在: ${worker}`);
  assert(agent.enabled !== false, `agent 已禁用: ${worker}`);
  const sessionId = newTalkId();
  const now = nowUtc();
  const session = {
    schema_version: 2,
    id: sessionId,
    worker,
    owner: actor || 'jarvis',
    status: 'active',
    kind: 'chat',
    name: name || `与 ${agent.display_name || worker} 聊天`,
    scope: scope || null,
    runtime,
    agent_session_id: agentSessionId || null,
    // 接入的是已存在的原生会话(agentSessionStarted=true):下次发消息必须 resume;
    // 新会话预先分配 id 的场景保持 false,首轮由 CLI 自己 start。
    agent_session_started: !!(agentSessionId && agentSessionStarted),
    name_source: 'user',
    name_synced_at: null,
    transcript: null,
    created_at: now,
    updated_at: now,
    messages: [],
    attachments: [],
    result_files: [],
  };
  store.saveTalkSession(session);
  try { require('./chat-tabs').addTab(worker, sessionId); } catch {}
  events.append('chat_started', actor || 'ronnie', sessionId, { worker, name: session.name, runtime });
  return session;
}

// 把 Agent 原生会话 id / transcript 游标写回会话元数据。
// 只做增量;不会覆盖已有字段之外的内容。
// 支持两类会话:独立话题(talk) 和 任务会话(挂在 task 下);任务会话也要落原生 id,
// 否则 daemon 重启 / 切 TUI 后接不回同一个 Codex/Claude session。
function _loadSessionAny(sessionId) {
  const talk = store.loadTalkSession(sessionId);
  if (talk) return { session: talk, taskId: null };
  for (const task of store.listTasks()) {
    try { if (!fs.existsSync(sessionFile(task.id, sessionId))) continue; } catch { continue; }
    const full = store.loadSession(task.id, sessionId);
    if (full) return { session: full, taskId: task.id };
  }
  return null;
}

function setAgentSession(sessionId, { agent_session_id, transcript, name_source } = {}) {
  const found = _loadSessionAny(sessionId);
  assert(found, `session 不存在: ${sessionId}`);
  const { session, taskId } = found;
  const prevAgentSessionId = session.agent_session_id || null;
  if (agent_session_id) {
    session.agent_session_id = agent_session_id;
    session.agent_session_started = true;
  }
  if (transcript) session.transcript = { ...(session.transcript || {}), ...transcript };
  if (name_source) session.name_source = name_source;
  session.updated_at = nowUtc();
  if (taskId) store.saveSession(session);
  else store.saveTalkSession(session);
  // 新绑定的原生会话:异步打上 `WB · ` 标识,方便在 TUI / 其它工具里认出来(失败不影响聊天)
  if (agent_session_id && agent_session_id !== prevAgentSessionId) {
    try { require('./session-labels').labelSessionAsync(sessionId); } catch {}
  }
  events.append('chat_agent_session', 'daemon', sessionId, {
    agent_session_id: session.agent_session_id || null,
    transcript: session.transcript || null,
  });
  return session;
}

// 终端运行时元数据。terminal 保留最后一次的 id/name,便于切回终端时 resume。
function setTerminalRuntime(sessionId, { terminal, runtime = 'terminal' } = {}) {
  const session = store.loadTalkSession(sessionId);
  assert(session, `chat session 不存在: ${sessionId}`);
  if (terminal) session.terminal = { ...(session.terminal || {}), ...terminal, active: true };
  if (runtime) session.runtime = runtime;
  session.updated_at = nowUtc();
  store.saveTalkSession(session);
  events.append('chat_runtime_changed', 'daemon', sessionId, {
    runtime: session.runtime,
    terminal: session.terminal || null,
  });
  return session;
}

function clearTerminalRuntime(sessionId, { runtime = 'structured' } = {}) {
  const session = store.loadTalkSession(sessionId);
  assert(session, `chat session 不存在: ${sessionId}`);
  if (session.terminal) session.terminal = { ...session.terminal, active: false };
  session.runtime = runtime;
  session.updated_at = nowUtc();
  store.saveTalkSession(session);
  events.append('chat_runtime_changed', 'daemon', sessionId, {
    runtime: session.runtime,
    terminal: session.terminal || null,
  });
  return session;
}

function appendChatMessage(sessionId, { role, content, tools, result, attachments }, actor) {
  const session = store.loadTalkSession(sessionId);
  assert(session, `chat session 不存在: ${sessionId}`);
  const msg = { ts: nowUtc(), role, content };
  if (tools && tools.length) msg.tools = tools;
  if (result) msg.result = result;
  if (attachments && attachments.length) msg.attachments = attachments;
  // 事件源化:只写事件 + 更新元数据,消息从 events 派生
  if (result && result.result_files && result.result_files.length) {
    session.result_files = [...(session.result_files || []), ...result.result_files];
  }
  session.updated_at = msg.ts;
  store.saveTalkSession(session);
  const payload = { role, content };
  if (msg.tools) payload.tools = msg.tools;
  if (msg.result) payload.result = msg.result;
  if (msg.attachments) payload.attachments = msg.attachments;
  events.append(sessionEvents.EV.MESSAGE, actor || 'ronnie', sessionId, payload);
  // 派生的 messages 装入返回的 session
  session.messages = sessionEvents.loadSessionMessages(events, sessionId);
  return session;
}

function finishChatSession(sessionId, status = 'finished', actor, { result = null } = {}) {
  const session = store.loadTalkSession(sessionId);
  assert(session, `chat session 不存在: ${sessionId}`);
  session.status = status;
  if (result && result.result_files) session.result_files = [...(session.result_files || []), ...result.result_files];
  session.updated_at = nowUtc();
  store.saveTalkSession(session);
  events.append('chat_finished', actor || 'ronnie', sessionId, { status });
  return session;
}

function abortChatSession(sessionId, actor) {
  return finishChatSession(sessionId, 'aborted', actor);
}

function renameChatSession(sessionId, name, actor, { source = 'user', syncedAt = null } = {}) {
  const session = store.loadTalkSession(sessionId);
  assert(session, `chat session 不存在: ${sessionId}`);
  session.name = name;
  session.name_source = source;
  session.name_synced_at = syncedAt || nowUtc();
  session.updated_at = nowUtc();
  store.saveTalkSession(session);
  // 用户改名 → 原生会话名跟着改(agent 同步过来的名字不反向覆盖,避免 WB 前缀叠加)
  if (source !== 'agent') {
    try { require('./session-labels').labelSessionAsync(sessionId); } catch {}
  }
  events.append('chat_renamed', actor || 'ronnie', sessionId, { name, source });
  return session;
}

// 归档/取消归档 chat session(不删数据)
function archiveChatSession(sessionId, archived, actor) {
  const session = store.loadTalkSession(sessionId);
  assert(session, `chat session 不存在: ${sessionId}`);
  const v = archived !== false;
  if (!!session.archived === v) return session;
  session.archived = v;
  // 归档进行中的会话 = 结束它:status active → finished,避免"进行中+归档"异常组合
  // (分类显示时归档会话应归"结束",不是"进行中")
  if (v && session.status === 'active') session.status = 'finished';
  session.updated_at = nowUtc();
  store.saveTalkSession(session);
  events.append(v ? 'chat_archived' : 'chat_restored', actor || 'ronnie', sessionId, {});
  return session;
}

// 软删除会话:标记 deleted=true,不真删文件。完全从默认列表隐藏(比归档更强)
function deleteChatSession(sessionId, actor) {
  const session = store.loadTalkSession(sessionId);
  assert(session, `chat session 不存在: ${sessionId}`);
  session.deleted = true;
  session.updated_at = nowUtc();
  store.saveTalkSession(session);
  events.append('chat_deleted', actor || 'ronnie', sessionId, { name: session.name });
  return session;
}

// ── Agent / Framework ─────────────────────────────────
// remote: { url, token, display_name? } — LAN Bridge 用来识别远端薄 agent 的连接信息(可选)
// 不传 = 本地 agent(走 WorkerSupervisor 本地 spawn);传了 = 走 lan-bridge 转发到远端
// 快捷指令:每个 agent 独立,数组,最多 6 条;空串过滤
function normalizeQuickCommands(list) {
  if (!Array.isArray(list)) return [];
  return list.map((s) => String(s == null ? '' : s).trim()).filter(Boolean).slice(0, 6);
}

function registerAgent({ id, display_name, icon, framework, cwd, capability_tags, enabled, source = 'local', endpoint = null, description = '', remote = null, quick_commands = [] }, actor) {
  assert(id && framework, 'id / framework 必填');
  assert(!store.loadAgent(id), `agent "${id}" 已存在,不能重复注册`);
  if (source === 'local') assert(cwd, '本地 agent 需要 cwd');
  const fw = store.loadFramework(framework);
  assert(fw, `framework 不存在: ${framework}`);
  const agent = {
    schema_version: 1,
    id,
    display_name: display_name || id,
    icon: icon || '🤖',
    framework,
    cwd: cwd || '',
    capability_tags: capability_tags || [],
    enabled: enabled !== false,
    source, // local | remote
    endpoint, // source=remote: 远程协议/URL/handle 等
    remote, // { url, token, display_name? } | null — 显式 LAN 远端连接信息(可选)
    description, // 职能描述,供超级 API/Agent 调用时了解
    quick_commands: normalizeQuickCommands(quick_commands),
  };
  store.saveAgent(agent);
  events.append('agent_registered', actor, id, { framework, source });
  return agent;
}

function setAgentEnabled(id, enabled, actor) {
  const agent = store.loadAgent(id);
  assert(agent, `agent 不存在: ${id}`);
  agent.enabled = enabled;
  store.saveAgent(agent);
  events.append(enabled ? 'agent_enabled' : 'agent_disabled', actor, id, {});
  return agent;
}

// 更新 agent 信息(名称/图标/标签/framework/cwd/enabled/remote)
// 会话偏好的合法取值(与 gui/src/index.html 的按钮组一一对应)
const EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const APPROVAL_MODES = new Set(['auto', 'manual', 'full']);
const DISPLAY_MODES = new Set(['full', 'medium', 'mini']);

function updateAgent(id, fields, actor) {
  const agent = store.loadAgent(id);
  assert(agent, `agent 不存在: ${id}`);
  const prevFramework = agent.framework;
  if (fields.display_name !== undefined) agent.display_name = fields.display_name;
  if (fields.icon !== undefined) agent.icon = fields.icon;
  if (fields.capability_tags !== undefined) agent.capability_tags = fields.capability_tags;
  if (fields.framework !== undefined) agent.framework = fields.framework;
  if (fields.cwd !== undefined) agent.cwd = fields.cwd;
  if (fields.enabled !== undefined) agent.enabled = fields.enabled;
  if (fields.description !== undefined) agent.description = fields.description;
  if (fields.remote !== undefined) agent.remote = fields.remote; // 允许更新 LAN 连接信息
  if (fields.pinned !== undefined) agent.pinned = !!fields.pinned; // 置顶(排在最前)
  if (fields.quick_commands !== undefined) agent.quick_commands = normalizeQuickCommands(fields.quick_commands);
  // 会话偏好:思考强度 / 审批模式 / 显示方式 —— 每个 agent 独立,切走再切回来要记得上次的选择。
  // 之前这三个字段不在白名单里,前端 PATCH 过来被**静默丢弃**(返回 200 但没落盘),
  // 表现为「改成手动 → 切走 → 切回来又变回自动」。2026-09-13 修复。
  // 取值做白名单校验:脏值一旦写进 agent json 会一直生效,且前端读到时无从判断合法性。
  if (fields.effort !== undefined && EFFORT_LEVELS.has(fields.effort)) agent.effort = fields.effort;
  if (fields.mode !== undefined && APPROVAL_MODES.has(fields.mode)) agent.mode = fields.mode;
  if (fields.display_mode !== undefined && DISPLAY_MODES.has(fields.display_mode)) {
    agent.display_mode = fields.display_mode;
  }
  store.saveAgent(agent);
  // 换框架后旧的原生 session id 不再是合法 resume 目标(Claude UUID / Codex thread id 不通用)。
  // 不清掉会拿错 id 去 --session-id / thread/start,上下文静默丢失。
  if (fields.framework !== undefined && fields.framework !== prevFramework) {
    const clearBind = (s) => {
      if (!s || s.worker !== id || !s.agent_session_id) return false;
      s.agent_session_id = null;
      s.agent_session_started = false;
      s.transcript = null;
      s.updated_at = nowUtc();
      return true;
    };
    for (const t of store.listTasks()) {
      for (const s of store.listSessions(t.id)) {
        if (clearBind(s)) store.saveSession(s);
      }
    }
    for (const s of store.listTalkSessions()) {
      if (clearBind(s)) store.saveTalkSession(s);
    }
  }
  events.append('agent_updated', actor, id, {});
  return agent;
}

// 解绑 agent:删除 agents/<id>.json。若有进行中的会话则拒绝(避免孤儿 worker)。
function unregisterAgent(id, actor) {
  const agent = store.loadAgent(id);
  assert(agent, `agent 不存在: ${id}`);
  for (const task of store.listTasks()) {
    for (const s of store.listSessions(task.id)) {
      if (s.worker === id && s.status === 'active') {
        throw new Error(`agent "${id}" 有进行中的会话(${s.id}),请先中止相关任务`);
      }
    }
  }
  fs.unlinkSync(agentFile(id));
  events.append('agent_unregistered', actor, id, {});
  return agent;
}

function registerFramework(fw, actor) {
  assert(fw && fw.name, 'framework.name 必填');
  store.saveFramework(fw);
  events.append('framework_registered', actor, fw.name, {});
  return fw;
}

module.exports = {
  TASK_STATUS,
  createTask,
  updateTask,
  assignTask,
  completeTask,
  approveTask,
  rejectTask,
  archiveTask,
  restoreTask,
  setTaskStatus,
  deleteTask,
  deleteTaskSoft,
  abortTask,
  appendMilestone,
  appendMessage,
  finishSession,
  abortSession,
  createChatSession,
  setAgentSession,
  setTerminalRuntime,
  clearTerminalRuntime,
  appendChatMessage,
  finishChatSession,
  abortChatSession,
  renameChatSession,
  archiveChatSession,
  deleteChatSession,
  registerAgent,
  updateAgent,
  setAgentEnabled,
  unregisterAgent,
  registerFramework,
};
