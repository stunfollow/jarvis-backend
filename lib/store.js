'use strict';
// 数据层:task / session / agent / framework 的纯文件读写 + 目录扫描。
// 不关心事件、不关心业务逻辑(见 actions.js)。

const fs = require('fs');
const path = require('path');
const P = require('./paths');
const sessionEvents = require('./session-events');

function readJson(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}
// session/task/agent 文件:同步写,因为 supervisor.send 调用完 actions.appendChatMessage 后
// 立即 store.loadTalkSession 读取最新内容,异步写会读到旧数据导致 user_ts 错位。
// 原子写:写 .tmp + rename(SIGKILL 也不会留半截 JSON)
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, file);
}
// 公开的原子写工具,给 config.js / lan-bridge.js 等用
function atomicWriteJsonString(file, jsonStr) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, jsonStr);
  fs.renameSync(tmp, file);
}

// ── Task ──────────────────────────────────────────────
function loadTask(id) {
  return readJson(P.taskFile(id));
}
function saveTask(task) {
  writeJson(P.taskFile(task.id), task);
}
function taskExists(id) {
  return fs.existsSync(P.taskFile(id));
}
function listTasks() {
  const dir = P.dirs.tasks;
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => loadTask(d.name))
    .filter(Boolean);
}

// ── Session ───────────────────────────────────────────
// 事件源化:session.json 存元数据;messages 数组从 events.jsonl 派生(没有 events 时为 [])。
// 老 session.json 里的 messages 字段被忽略(用户已经说旧数据不要了)。
let _events = null;
function setEvents(events) { _events = events; }

function _materializeMessages(session) {
  if (!session) return session;
  // 老数据里的 messages 不再回填(用户决定丢弃)
  const messages = _events ? sessionEvents.loadSessionMessages(_events, session.id) : [];
  session.messages = messages;
  return session;
}

function loadSession(taskId, sessionId) {
  const s = readJson(P.sessionFile(taskId, sessionId));
  return _materializeMessages(s);
}
function saveSession(session) {
  // 派生模式:不持久化 messages(它从 events 派生)
  const persisted = { ...session };
  delete persisted.messages;
  writeJson(P.sessionFile(session.task_id, session.id), persisted);
}
function listSessions(taskId) {
  const dir = P.sessionDir(taskId);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => loadSession(taskId, f.replace(/\.json$/, '')))
    .filter(Boolean);
}

// ── Talk(独立 chat session) ─────────────────────────
function loadTalkSession(sessionId) {
  const s = readJson(P.talkSessionFile(sessionId));
  return _materializeMessages(s);
}
function saveTalkSession(session) {
  const persisted = { ...session };
  delete persisted.messages;
  writeJson(P.talkSessionFile(session.id), persisted);
}
function listTalkSessions() {
  const dir = P.dirs.talk;
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => loadTalkSession(d.name))
    .filter(Boolean);
}

// ── Agent ─────────────────────────────────────────────
// agent 可选字段:remote = { url, token, display_name? },用于标识 LAN 远端 agent。
// 老 agent 没有此字段也能被 loadAgent 正常读取(JSON IO 字段无关);
// 路由判断处(如 supervisor.dispatch)需自行检查 agent.remote 是否存在。
function loadAgent(id) {
  return readJson(P.agentFile(id));
}
function saveAgent(agent) {
  writeJson(P.agentFile(agent.id), agent);
}
function listAgents() {
  const dir = P.dirs.agents;
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => loadAgent(f.replace(/\.json$/, '')))
    .filter(Boolean);
}

// ── Framework ─────────────────────────────────────────
function loadFramework(name) {
  return readJson(P.frameworkFile(name));
}
function listFrameworks() {
  const dir = P.dirs.frameworks;
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => loadFramework(f.replace(/\.json$/, '')))
    .filter(Boolean);
}
function saveFramework(fw) {
  writeJson(P.frameworkFile(fw.name), fw);
}

module.exports = {
  readJson,
  writeJson,
  atomicWriteJsonString,
  setEvents,
  loadTask,
  saveTask,
  taskExists,
  listTasks,
  loadSession,
  saveSession,
  listSessions,
  loadTalkSession,
  saveTalkSession,
  listTalkSessions,
  loadAgent,
  saveAgent,
  listAgents,
  loadFramework,
  saveFramework,
  listFrameworks,
};
