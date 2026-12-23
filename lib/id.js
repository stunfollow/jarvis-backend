'use strict';
// ID 生成(§十一决策#1 / 决策表):task-<date>-<slug>,slug 重名加 -2。
// session id:sess-<n>,agent/framework id 由主人指定。

const fs = require('fs');
const path = require('path');
const { taskDir } = require('./paths');

// 生成 slug:小写、非字母数字转 -,中文标题退化为空 → 用 task 兜底
function slugify(title) {
  const s = String(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || 'task';
}

function todayStr() {
  // 本地日期(上海时区),如 2026-08-16
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  return parts.replace(/\//g, '-');
}

// 生成不冲突的 task id:task-<date>-<slug>,存在则 -2 / -3 ...
function newTaskId(title) {
  const base = `task-${todayStr()}-${slugify(title)}`;
  let id = base;
  let n = 2;
  while (fs.existsSync(path.join(taskDir(id), 'task.json'))) {
    id = `${base}-${n++}`;
  }
  return id;
}

// 会话序号:带任务 id 前缀,保证全局唯一(避免跨任务 sess-001 冲突)
function newSessionId(taskId) {
  const dir = path.join(taskDir(taskId), 'sessions');
  let n = 0;
  if (fs.existsSync(dir)) {
    n = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length;
  }
  return `sess-${taskId}-${n + 1}`;
}

// 记录模块 ID:<type>-<YYYY-MM-DD>-<HHMMSS>[-<rnd4>]
// 记录在 notes/<type>s/<id>/ 目录下(meetings / quick-notes / files)
// 同秒可能冲突,加 4 位 random 防撞
function nowTimeStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getHours()}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
function newNoteId(type) {
  const base = `${type}-${todayStr()}-${nowTimeStr()}`;
  const P = require('./paths');
  let id = base;
  if (fs.existsSync(path.join(P.dirs.notes, type + 's', id))) {
    // 同秒冲突 → 加 4 位 random
    id = `${base}-${Math.random().toString(16).slice(2, 6)}`;
  }
  return id;
}

// 随笔(text_note):essay-<date>-<hhmmss>,目录 notes/text-notes/<id>
function newTextNoteId() {
  const base = `essay-${todayStr()}-${nowTimeStr()}`;
  const P = require('./paths');
  let id = base;
  if (fs.existsSync(P.textNoteDir(id))) {
    id = `${base}-${Math.random().toString(16).slice(2, 6)}`;
  }
  return id;
}

module.exports = { slugify, todayStr, newTaskId, newSessionId, newNoteId, newTextNoteId };
