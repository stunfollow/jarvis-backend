'use strict';
// 工作台路径解析:所有数据落盘路径统一从这里取。
// AW_HOME 可覆盖 base 目录(测试用),默认 ~/.myagents。

const os = require('os');
const path = require('path');
const fs = require('fs');

const BASE = process.env.AW_HOME || path.join(os.homedir(), '.myagents');

const dirs = {
  base: BASE,
  frameworks: path.join(BASE, 'frameworks'),
  agents: path.join(BASE, 'agents'),
  tasks: path.join(BASE, 'tasks'),
  talk: path.join(BASE, 'talk'),
  state: path.join(BASE, 'state'),
  logs: path.join(BASE, 'logs'),
  notes: path.join(BASE, 'notes'),
};

const files = {
  events: path.join(dirs.state, 'events.jsonl'),
  notesIndex: path.join(dirs.notes, 'index.json'),
};

function ensureDirs() {
  for (const d of [dirs.frameworks, dirs.agents, dirs.tasks, dirs.talk, dirs.state, dirs.logs, dirs.notes]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

// ── 记录模块(notes)子目录 ──
// id 来自 HTTP 路径,必须只含安全字符:防止 %2F 解出 `../` 让 path.join 逃出数据目录
const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
function isSafeId(id) {
  return typeof id === 'string' && SAFE_ID_RE.test(id) && id !== '.' && id !== '..';
}
function assertSafeId(id, label = 'id') {
  if (!isSafeId(id)) {
    const e = new Error(`非法${label}`);
    e.statusCode = 400;
    throw e;
  }
  return id;
}
function notesRoot() { return dirs.notes; }
function meetingDir(meetingId) { return path.join(dirs.notes, 'meetings', assertSafeId(meetingId, '会议 id')); }
function quickNoteDir(noteId) { return path.join(dirs.notes, 'quick-notes', assertSafeId(noteId, '记录 id')); }
function textNoteDir(noteId) { return path.join(dirs.notes, 'text-notes', assertSafeId(noteId, '记录 id')); }
function fileDir(fileId) { return path.join(dirs.notes, 'files', assertSafeId(fileId, '文件 id')); }

// Talk(独立 chat session,不依赖任务):talk/<session-id>/session.json
function talkDir(sessionId) {
  return path.join(dirs.talk, sessionId);
}

// 展开 ~/ 前缀为 home 目录(UI 显示层用 ~/ 便于移植;后端读路径时展开)
function expandHome(p) {
  if (typeof p === 'string' && p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}
function talkSessionFile(sessionId) {
  return path.join(talkDir(sessionId), 'session.json');
}

// 任务目录: tasks/<task-id>/;子目录 sessions/;文件 task.json / result.manifest.json / process.md
function taskDir(taskId) {
  return path.join(dirs.tasks, taskId);
}
function sessionDir(taskId) {
  return path.join(taskDir(taskId), 'sessions');
}
function taskFile(taskId) {
  return path.join(taskDir(taskId), 'task.json');
}
function sessionFile(taskId, sessionId) {
  return path.join(sessionDir(taskId), `${sessionId}.json`);
}
function manifestFile(taskId) {
  return path.join(taskDir(taskId), 'result.manifest.json');
}
function processMdFile(taskId) {
  return path.join(taskDir(taskId), 'process.md');
}
function agentFile(agentId) {
  return path.join(dirs.agents, `${agentId}.json`);
}
function frameworkFile(name) {
  return path.join(dirs.frameworks, `${name}.json`);
}

module.exports = { BASE, dirs, files, ensureDirs, taskDir, sessionDir, taskFile, sessionFile, manifestFile, processMdFile, agentFile, frameworkFile, talkDir, talkSessionFile, expandHome, notesRoot, meetingDir, quickNoteDir, textNoteDir, fileDir, isSafeId, assertSafeId };
