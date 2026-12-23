'use strict';
// Codex 原生会话读取。
// 会话文件:~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
// 名称:app-server thread/list 的 name/title;写入:thread/name/set。

const fs = require('fs');
const os = require('os');
const path = require('path');

function sessionsDir() {
  return path.join(os.homedir(), '.codex', 'sessions');
}

function findRollout(sessionId, { sessionsDir: root = sessionsDir() } = {}) {
  if (!sessionId) return null;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile() && e.name.endsWith(`${sessionId}.jsonl`)) return p;
    }
  }
  return null;
}

// 读文件第一整行。session_meta 带 base_instructions,一行可能几十 KB,
// 只读固定 4KB 会把 JSON 截断导致解析失败、整条 rollout 被跳过。
function _firstLine(file, max = 4 << 20) {
  const fd = fs.openSync(file, 'r');
  const parts = [];
  const buf = Buffer.alloc(16384);
  let total = 0;
  try {
    while (total < max) {
      const n = fs.readSync(fd, buf, 0, buf.length, total);
      if (!n) break;
      const chunk = buf.subarray(0, n);
      const nl = chunk.indexOf(0x0a);
      if (nl >= 0) {
        parts.push(chunk.subarray(0, nl));
        return Buffer.concat(parts).toString('utf8');
      }
      parts.push(Buffer.from(chunk));
      total += n;
    }
    return Buffer.concat(parts).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// cwd 比较前统一解析(符号链接、/tmp → /private/tmp 这类差异否则永远匹配不上)
function _cwdKey(p) {
  if (!p) return '';
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

// 新 TUI 会话没有预先的 thread id:按 cwd + 启动时间找最新的 rollout。
// excludeIds:启动前就存在的 thread,不能算成这次新开的(否则会捡到同目录别人的会话)。
function latestRollout({ cwd, sinceMs = 0, excludeIds = [], sessionsDir: root = sessionsDir() } = {}) {
  const skip = new Set(excludeIds.filter(Boolean));
  const want = _cwdKey(cwd);
  let best = null;
  _walk(root, (p) => {
    let stat;
    try { stat = fs.statSync(p); } catch { return; }
    if (stat.mtimeMs < sinceMs - 2000) return;
    if (best && stat.mtimeMs <= best.mtimeMs) return;
    let first = '';
    try { first = _firstLine(p); } catch { return; }
    const d = _parse(first);
    if (!d || d.type !== 'session_meta' || !d.payload) return;
    if (want && _cwdKey(d.payload.cwd) !== want) return;
    const id = d.payload.session_id || d.payload.id || null;
    if (id && skip.has(id)) return;
    best = { mtimeMs: stat.mtimeMs, id };
  });
  return best && best.id;
}

// 当前 cwd 下已经存在的 thread id(启动新 TUI 前做基线,用来排除旧会话)。
function rolloutIds({ cwd, sessionsDir: root = sessionsDir() } = {}) {
  const ids = new Set();
  const want = _cwdKey(cwd);
  _walk(root, (p) => {
    let first = '';
    try { first = _firstLine(p); } catch { return; }
    const d = _parse(first);
    if (!d || d.type !== 'session_meta' || !d.payload) return;
    if (want && _cwdKey(d.payload.cwd) !== want) return;
    const id = d.payload.session_id || d.payload.id;
    if (id) ids.add(id);
  });
  return [...ids];
}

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

function _parse(line) {
  try { return JSON.parse(line); } catch { return null; }
}

function readSince(file, offset = 0) {
  if (!file || !fs.existsSync(file)) return { messages: [], offset, sessionId: null };
  const buf = fs.readFileSync(file);
  const start = Math.max(0, Math.min(offset, buf.length));
  const text = buf.subarray(start).toString('utf8');
  const lastNl = text.lastIndexOf('\n');
  const complete = lastNl >= 0 ? text.slice(0, lastNl + 1) : '';
  const nextOffset = start + Buffer.byteLength(complete, 'utf8');
  const messages = [];
  let sessionId = null;
  for (const line of complete.split('\n')) {
    const d = _parse(line);
    if (!d) continue;
    if (d.type === 'session_meta' && d.payload) {
      sessionId = d.payload.session_id || d.payload.id || sessionId;
      continue;
    }
    if (d.type !== 'response_item' || !d.payload) continue;
    const p = d.payload;
    if (p.type === 'message') {
      const role = p.role === 'assistant' ? 'assistant' : p.role === 'user' ? 'user' : null;
      if (!role) continue;
      const texts = [];
      for (const c of p.content || []) {
        if (!c || typeof c !== 'object') continue;
        if (c.type === 'input_text' || c.type === 'output_text' || c.type === 'text') texts.push(c.text || '');
      }
      const content = texts.join('\n').trim();
      if (!content) continue;
      messages.push({
        external_id: p.id || null,
        role,
        content,
        tools: [],
        ts: d.timestamp || null,
        raw_type: 'codex:message',
      });
    } else if (p.type === 'function_call' || p.type === 'custom_tool_call') {
      let input = {};
      try { input = JSON.parse(p.arguments || '{}'); } catch {}
      messages.push({
        external_id: p.id || p.call_id || null,
        role: 'assistant',
        content: '',
        tools: [{ name: p.name || 'tool', input }],
        ts: d.timestamp || null,
        raw_type: 'codex:tool',
      });
    }
  }
  return { messages, offset: nextOffset, sessionId };
}

async function readName({ threadId, rpc }) {
  if (!threadId || !rpc) return null;
  const r = await rpc.call('thread/list', { limit: 100 });
  const list = (r && (r.data || r.threads)) || [];
  const hit = list.find((x) => x && (x.id === threadId || x.threadId === threadId));
  return hit ? (hit.name || hit.title || null) : null;
}

async function rename({ threadId, name, rpc }) {
  if (!threadId || !rpc) return { ok: false, name: null };
  await rpc.call('thread/name/set', { threadId, name });
  return { ok: true, name };
}

module.exports = { sessionsDir, findRollout, latestRollout, rolloutIds, readSince, readName, rename };
