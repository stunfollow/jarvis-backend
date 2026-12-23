'use strict';
// 列出 Agent 的「原生会话」(Claude / Codex 自己的会话文件),供 UI 里的 /resume 选择器用。
// 标题取**第一条真实用户消息**:Codex 会把 AGENTS.md 指令块当第一条 user 消息写进会话,
// 直接拿第一条会满屏「AGENTS.md」——这里统一跳过注入块。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { isInjectedContextPrompt } = require('./session-events');

const CACHE_TTL = 3000;
const cache = new Map();

function _expandCwd(cwd) {
  const t = String(cwd || '').trim();
  if (!t) return '';
  if (t === '~') return os.homedir();
  if (t.startsWith('~/')) return path.join(os.homedir(), t.slice(2));
  return t.replace(/\/+$/, '');
}

function _claudeDir(cwd, root) {
  // Claude 的目录名:/Users/a/b.c → -Users-a-b-c(非字母数字统一变成 '-')
  const slug = (p) => String(p).replace(/[^A-Za-z0-9]/g, '-');
  const direct = path.join(root, slug(cwd));
  if (fs.existsSync(direct)) return direct;
  // macOS 的 /tmp 是 /private/tmp 的软链；Claude 落盘时用 realpath，列表也要跟着找
  try {
    const real = fs.realpathSync(cwd);
    if (real && real !== cwd) {
      const alt = path.join(root, slug(real));
      if (fs.existsSync(alt)) return alt;
    }
  } catch {}
  return direct;
}

function _eachLine(file, fn, maxBytes = 512 * 1024) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return; }
  const buf = Buffer.alloc(64 * 1024);
  let pos = 0;
  let rest = '';
  try {
    while (pos < maxBytes) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (!n) break;
      pos += n;
      const chunk = rest + buf.subarray(0, n).toString('utf8');
      const parts = chunk.split('\n');
      rest = parts.pop();
      for (const line of parts) {
        if (fn(line) === false) return;
      }
    }
    if (rest) fn(rest);
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function _firstLine(file) {
  let line = '';
  _eachLine(file, (l) => { line = l; return false; }, 4 << 20);
  return line;
}

function _parse(line) {
  try { return JSON.parse(line); } catch { return null; }
}

// 注入块不是用户说的话:跳过;超长/多行只保留第一行当标题。
function userTitle(raw) {
  const t = String(raw || '').replace(/^﻿/, '').trim();
  if (!t) return null;
  if (isInjectedContextPrompt(t)) return null;
  if (t.startsWith('<INSTRUCTIONS>')) return null;
  if (/^<[a-z][a-z0-9_]*_context>/i.test(t)) return null;
  // codex /compact 续接时会塞一段「agent history」当 user 消息,不是用户说的话
  if (/^The following is the (Codex|Claude) agent history/i.test(t)) return null;
  const line = t.split('\n').map((x) => x.trim()).find(Boolean) || '';
  const clean = line.replace(/^[#>\-\s]+/, '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  return clean.length > 80 ? `${clean.slice(0, 80)}…` : clean;
}

// ── Codex:rollout-*.jsonl,第一行 session_meta 带 cwd ──
function _walk(root, fn) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile() && e.name.endsWith('.jsonl')) fn(p);
    }
  }
}

function _codexTitleAndCwd(file) {
  let cwd = null;
  let id = null;
  let title = null;
  _eachLine(file, (line) => {
    const d = _parse(line);
    if (!d) return;
    if (d.type === 'session_meta' && d.payload) {
      if (!cwd) cwd = d.payload.cwd || null;
      if (!id) id = d.payload.session_id || d.payload.id || null;
      return;
    }
    if (title) return;
    if (d.type === 'event_msg' && d.payload && d.payload.type === 'user_message') {
      title = userTitle(d.payload.message);
    } else if (d.type === 'response_item' && d.payload && d.payload.type === 'message' && d.payload.role === 'user') {
      const text = (d.payload.content || []).map((c) => (c && c.text) || '').join('\n');
      title = userTitle(text);
    }
    if (title) return false;
  });
  return { cwd, id, title };
}

function _codexThreadNames() {
  // Codex 的线程名(会话标题)存在 ~/.codex/session_index.jsonl，rollout 里没有。
  const file = path.join(os.homedir(), '.codex', 'session_index.jsonl');
  const map = new Map();
  try {
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split('\n')) {
      const d = _parse(line);
      if (d && d.id && typeof d.thread_name === 'string' && d.thread_name.trim()) {
        map.set(d.id, d.thread_name.trim());
      }
    }
  } catch {}
  return map;
}

function _listCodex({ cwd, root, limit }) {
  // 同一个 thread 每次 resume 都会新开一个 rollout 文件 → 按 id 去重,保留最新的那个
  const byId = new Map();
  const threadNames = _codexThreadNames();
  _walk(root, (file) => {
    let stat;
    try { stat = fs.statSync(file); } catch { return; }
    const first = _firstLine(file);
    const meta = _parse(first);
    if (!meta || meta.type !== 'session_meta' || !meta.payload) return;
    if ((meta.payload.cwd || '').replace(/\/+$/, '') !== cwd) return;
    const id = meta.payload.session_id || meta.payload.id;
    if (!id) return;
    const { title } = _codexTitleAndCwd(file);
    if (!title) return;   // 只有 AGENTS.md 注入、没有真实用户内容的会话不列
    const entry = { id, title: threadNames.get(id) || title, updated_at: new Date(stat.mtimeMs).toISOString(), source: 'codex' };
    const prev = byId.get(id);
    if (!prev || prev.updated_at < entry.updated_at) byId.set(id, entry);
  });
  const out = [...byId.values()];
  out.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  return out.slice(0, limit);
}

// ── Claude Code:~/.claude/projects/<cwd-slug>/<sessionId>.jsonl ──
// 从文件尾部往前找最后一条 custom-title / agent-name。
// PC TUI /rename 和大 transcript 的新标题都在末尾；只扫开头会读到旧名字。
function _lineAt(fd, size, offset) {
  let span = 8192;
  for (;;) {
    const start = Math.max(0, offset - span);
    const end = Math.min(size, offset + span);
    const buf = Buffer.alloc(end - start);
    let n = 0;
    try { n = fs.readSync(fd, buf, 0, buf.length, start); } catch { return ''; }
    const view = buf.subarray(0, n);
    if (!view.length) return '';
    const local = Math.min(Math.max(offset - start, 0), view.length - 1);
    const nlBefore = view.lastIndexOf(0x0a, local);
    const nlAfter = view.indexOf(0x0a, local + 1);
    if ((nlBefore >= 0 || start === 0) && (nlAfter >= 0 || end === size)) {
      const s = nlBefore >= 0 ? nlBefore + 1 : 0;
      const e = nlAfter >= 0 ? nlAfter : view.length;
      return view.subarray(s, e).toString('utf8');
    }
    if (start === 0 && end === size) return view.toString('utf8');
    span *= 2;
    if (span > size) span = size;
  }
}

function _lastTitle(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const size = fs.fstatSync(fd).size;
    const chunk = 256 * 1024;
    let end = size;
    while (end > 0) {
      const start = Math.max(0, end - chunk);
      const buf = Buffer.alloc(end - start);
      let n = 0;
      try { n = fs.readSync(fd, buf, 0, buf.length, start); } catch { return null; }
      const view = buf.subarray(0, n);
      const a = view.lastIndexOf('custom-title');
      const b = view.lastIndexOf('agent-name');
      const idx = Math.max(a, b);
      if (idx >= 0) {
        const d = _parse(_lineAt(fd, size, start + idx));
        if (d) {
          if (d.type === 'custom-title' && typeof d.customTitle === 'string') return d.customTitle;
          if (d.type === 'agent-name' && typeof d.agentName === 'string') return d.agentName;
        }
      }
      end = start;
    }
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
  return null;
}

function _firstUserTitle(file) {
  let title = null;
  _eachLine(file, (line) => {
    const d = _parse(line);
    if (!d || d.type !== 'user' || d.isMeta || d.isSidechain) return;
    const c = d.message && d.message.content;
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x && x.text) || '').join('\n') : '';
    title = userTitle(text);
    if (title) return false;
  });
  return title;
}

const titleCache = new Map(); // file -> { key, title }

function _claudeTitle(file, stat) {
  const key = `${stat.size}:${stat.mtimeMs}`;
  const hit = titleCache.get(file);
  if (hit && hit.key === key) return hit.title;
  const title = _lastTitle(file) || _firstUserTitle(file);
  titleCache.set(file, { key, title });
  return title;
}

function _listClaude({ cwd, root, limit }) {
  const dir = _claudeDir(cwd, root);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const file = path.join(dir, name);
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    const title = _claudeTitle(file, stat);
    if (!title) continue;
    out.push({ id: name.slice(0, -6), title, updated_at: new Date(stat.mtimeMs).toISOString(), source: 'claude' });
  }
  out.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  return out.slice(0, limit);
}

// frameworkName: 'codex' | 'claude-code' 等(取自 agent.framework,字符串或对象都兼容)
function listNativeSessions({ agent, frameworkName, limit = 80, deps = {} } = {}) {
  const cwd = _expandCwd(agent && agent.cwd);
  if (!cwd) return [];
  const isCodex = frameworkName === 'codex';
  const root = isCodex
    ? (deps.codexSessionsDir || path.join(os.homedir(), '.codex', 'sessions'))
    : (deps.claudeProjectsDir || path.join(os.homedir(), '.claude', 'projects'));
  const key = `${isCodex ? 'codex' : 'claude'}|${cwd}|${root}|${limit}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.list;
  const list = isCodex ? _listCodex({ cwd, root, limit }) : _listClaude({ cwd, root, limit });
  cache.set(key, { at: Date.now(), list });
  return list;
}

function clearCache() { cache.clear(); }

module.exports = { listNativeSessions, userTitle, clearCache };
