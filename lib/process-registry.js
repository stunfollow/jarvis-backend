'use strict';
// 本应用创建的后台进程登记表。
// 目的:退出/下次启动时只清理「自己 spawn 出来的」进程,绝不按进程名误杀别的应用。
// 记录内容:{ pid, role, match?, sessionId?, startedAt }

const fs = require('fs');
const path = require('path');
const P = require('./paths');

const FILE = path.join(P.BASE, 'state', 'app-processes.json');

function ensureDir() {
  try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); } catch {}
}

function load() {
  try {
    const d = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return { children: Array.isArray(d.children) ? d.children : [] };
  } catch {
    return { children: [] };
  }
}

function save(data) {
  ensureDir();
  try {
    fs.writeFileSync(FILE, JSON.stringify({ ...data, updatedAt: Date.now() }, null, 2));
  } catch {}
}

function register(pid, role, meta = {}) {
  if (!pid) return;
  const id = Number(pid);
  const data = load();
  data.children = (data.children || []).filter((c) => Number(c.pid) !== id);
  data.children.push({ pid: id, role, ...meta, startedAt: Date.now() });
  save(data);
}

function unregister(pid) {
  if (!pid) return;
  const id = Number(pid);
  const data = load();
  const before = data.children.length;
  data.children = data.children.filter((c) => Number(c.pid) !== id);
  if (data.children.length !== before) save(data);
}

function clear() {
  save({ children: [] });
}

module.exports = { FILE, load, save, register, unregister, clear };
