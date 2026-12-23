'use strict';
// Claude Code 原生会话读取。
// 会话文件:~/.claude/projects/<cwd-slug>/<sessionId>.jsonl
// 名称:最后一条 custom-title(customTitle)/ agent-name(agentName)。
// 只读解析;renameOffline 追加 custom-title + agent-name 两条记录。

const fs = require('fs');
const os = require('os');
const path = require('path');

function projectsDir() {
  return path.join(os.homedir(), '.claude', 'projects');
}

function findSessionFile(sessionId, { projectsDir: root = projectsDir() } = {}) {
  if (!sessionId) return null;
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch { return null; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const f = path.join(root, d.name, `${sessionId}.jsonl`);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

function _parse(line) {
  try { return JSON.parse(line); } catch { return null; }
}

function readName(file) {
  if (!file || !fs.existsSync(file)) return null;
  let name = null;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const d = _parse(line);
    if (!d) continue;
    if (d.type === 'custom-title' && typeof d.customTitle === 'string') name = d.customTitle;
    else if (d.type === 'agent-name' && typeof d.agentName === 'string' && name === null) name = d.agentName;
  }
  return name;
}

function readSince(file, offset = 0) {
  if (!file || !fs.existsSync(file)) return { messages: [], offset, name: null };
  const buf = fs.readFileSync(file);
  const start = Math.max(0, Math.min(offset, buf.length));
  const text = buf.subarray(start).toString('utf8');
  // 只消费完整的行;写入方可并发 append,最后半行留到下一次。
  const lastNl = text.lastIndexOf('\n');
  const complete = lastNl >= 0 ? text.slice(0, lastNl + 1) : '';
  const nextOffset = start + Buffer.byteLength(complete, 'utf8');
  const messages = [];
  let name = null;
  for (const line of complete.split('\n')) {
    const d = _parse(line);
    if (!d) continue;
    if (d.type === 'custom-title' && typeof d.customTitle === 'string') { name = d.customTitle; continue; }
    if (d.type === 'agent-name' && typeof d.agentName === 'string' && !name) { name = d.agentName; continue; }
    if (d.isSidechain) continue;
    // CC 写入的 meta 用户消息(system-reminder、local-command-caveat、跨会话消息等)不是用户发言
    if (d.isMeta) continue;
    if (d.type !== 'user' && d.type !== 'assistant') continue;
    const content = d.message && d.message.content;
    // 终端里敲的消息,content 是字符串(不是 block 数组)
    if (typeof content === 'string') {
      const textOut = content.trim();
      if (!textOut) continue;
      messages.push({
        external_id: d.uuid || null,
        role: d.type === 'user' ? 'user' : 'assistant',
        content: textOut,
        tools: [],
        ts: d.timestamp || null,
        raw_type: `claude:${d.type}`,
      });
      continue;
    }
    if (!Array.isArray(content)) continue;
    const texts = [];
    const tools = [];
    for (const c of content) {
      if (!c || typeof c !== 'object') continue;
      if (c.type === 'text' && c.text) texts.push(c.text);
      else if (c.type === 'tool_use') tools.push({ name: c.name || 'tool', input: c.input || {} });
    }
    const textOut = texts.join('\n').trim();
    if (!textOut && !tools.length) continue;
    messages.push({
      external_id: d.uuid || null,
      role: d.type === 'user' ? 'user' : 'assistant',
      content: textOut,
      tools,
      ts: d.timestamp || null,
      raw_type: `claude:${d.type}`,
    });
  }
  return { messages, offset: nextOffset, name: name || readName(file) };
}

function renameOffline(file, sessionId, name) {
  if (!file || !fs.existsSync(file)) return { ok: false, name: null };
  const recs = [
    { type: 'custom-title', customTitle: name, sessionId },
    { type: 'agent-name', agentName: name, sessionId },
  ];
  fs.appendFileSync(file, recs.map((x) => JSON.stringify(x)).join('\n') + '\n');
  const got = readName(file);
  return { ok: got === name, name: got };
}

module.exports = { projectsDir, findSessionFile, readSince, readName, renameOffline };
