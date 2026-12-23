'use strict';
// 会话事件源化(借鉴 dsh#4):session.json 存元数据 + lastEventSeq;
// 消息数组从 events.jsonl 按 seq 派生,不再作为主存。
// 迁移策略:首次读老 session(messages 数组非空 + 无 message_appended 事件)→ 一次性回填,
// 之后永远走派生。
//
// chunk 双记录(借鉴 dsh#5):assistant 文本以"块"形式记事件,UI 端按 ts 排序拼装即可。
// 暂不强制要求每次 emit chunk(向后兼容:整条 text 也算一块);后续可让 provider 切 stream 增量。

const fs = require('fs');
const path = require('path');
const { files, ensureDirs } = require('./paths');

// 事件类型常量(集中管理,避免散落字符串)
const EV = {
  // 会话生命周期
  CHAT_STARTED: 'chat_started',
  CHAT_FINISHED: 'chat_finished',
  CHAT_ABORTED: 'chat_aborted',
  SESSION_STARTED: 'session_started',
  SESSION_FINISHED: 'session_finished',
  SESSION_ABORTED: 'session_aborted',
  // 消息(单一类型,role + content 完整)
  MESSAGE: 'message_appended',
  // 状态/元数据更新
  META: 'session_meta_updated',
};

// 把已存的 session.messages 数组转成事件数组(仅用于首次迁移,不会重复执行)
function migrateMessagesToEvents(session, actor = 'migration') {
  if (!Array.isArray(session.messages)) return [];
  const out = [];
  for (const m of session.messages) {
    const payload = { role: m.role, content: m.content };
    if (m.tools) payload.tools = m.tools;
    if (m.result) payload.result = m.result;
    if (m.attachments) payload.attachments = m.attachments;
    out.push({
      kind: EV.MESSAGE,
      actor,
      target: session.id,
      payload,
      // 保留原 ts(秒级精度),便于和派生 messages 对齐
      _legacyTs: m.ts,
    });
  }
  return out;
}

// 标记迁移完成
function markMigrated(session) {
  session.lastEventSeq = session.messagesMigratedThroughSeq || 0;
  delete session.messages; // 不再需要
  session.eventsMigrated = true;
}

// ── 事件索引缓存 ──
// events.jsonl 是 append-only;原来 loadSessionMessages 每次调用都全量读盘 + 逐行 JSON.parse,
// 而 listTalkSessions/listSessions 会给每个 session 调一次 → /api/agents 变成 351 次全量扫描(2.5s)。
// 这里按 (文件路径, 大小) 缓存"按 sessionId 分桶"的索引:文件没变直接查 Map;
// 文件变长了(append)只解析新增的尾部行,追加进已有桶。
let _msgIndex = null; // { path, size, map: Map<sessionId, msg[]> }

function _isMessageEvent(ev) {
  return ev.kind === EV.MESSAGE || ev.kind === 'session_message' || ev.kind === 'chat_message';
}

// 派活时注入给 agent 的项目上下文 / 环境信息,会被 codex / claude 的原生转录当成
// user 消息拾取,再由 agent-transcripts 导入 events。它们不是用户说的话,展示层一律滤掉:
//   - 4.5.1+:"项目说明文件(需要时自行读取):AGENTS.md"
//   - 旧版:"--- 项目 AGENTS.md ---" + 全文
//   - codex 自带的 AGENTS.md 注入:"# AGENTS.md instructions for <cwd>"
//   - codex 环境注入:"<environment_context> ..."
//   - 中断/系统提醒标记:"<turn_aborted>" / "<system-reminder>"
const INJECTED_PREFIXES = [
  '项目说明文件',
  '--- 项目 ',
  '# AGENTS.md instructions for ',
  '# CLAUDE.md instructions for ',
  '<environment_context>',
  '<turn_aborted>',
  '<system-reminder>',
];
function isInjectedContextPrompt(content) {
  const t = String(content || '').replace(/^﻿/, '').trimStart();
  return INJECTED_PREFIXES.some((p) => t.startsWith(p));
}

function _pushEventToIndex(map, ev) {
  if (!ev.target || !_isMessageEvent(ev)) return;
  const p = ev.payload || {};
  if (p.role === 'user' && isInjectedContextPrompt(p.content)) return;
  let arr = map.get(ev.target);
  if (!arr) { arr = []; map.set(ev.target, arr); }
  const m = { ts: ev.ts, ...ev.payload };
  if (ev.seq) m.seq = ev.seq;
  arr.push(m);
}

// 返回按 sessionId 分桶的消息索引(可能为 null = 文件不存在)
function _eventIndex(events) {
  const file = events.file;
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  // 命中缓存(文件未变化;inode 变了说明被替换,即使大小相同也要重建)
  if (_msgIndex && _msgIndex.path === file && _msgIndex.size === st.size && _msgIndex.ino === st.ino) return _msgIndex.map;
  // 文件被截断/换过 → 全量重建
  if (!_msgIndex || _msgIndex.path !== file || _msgIndex.ino !== st.ino || st.size < _msgIndex.size) {
    const map = new Map();
    const raw = fs.readFileSync(file, 'utf8');
    // 末尾没换行 = 正在写的半行:重建时也只消费到最后一个完整行,游标停在那里等下次
    const cut = raw.lastIndexOf('\n');
    const complete = cut >= 0 ? raw.slice(0, cut + 1) : '';
    for (const line of complete.split('\n')) {
      if (!line) continue;
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      _pushEventToIndex(map, ev);
    }
    _msgIndex = { path: file, size: Buffer.byteLength(complete, 'utf8'), ino: st.ino, map };
    return map;
  }
  // 增量:只解析新增的尾部。末尾没有换行说明是正在写的半行,
  // 游标只推进到最后一个完整行,否则这条消息会被永久跳过。
  const tail = Buffer.alloc(st.size - _msgIndex.size);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, tail, 0, tail.length, _msgIndex.size); } finally { fs.closeSync(fd); }
  const text = tail.toString('utf8');
  const lastNl = text.lastIndexOf('\n');
  if (lastNl < 0) return _msgIndex.map; // 全是半行,等下次
  const complete = text.slice(0, lastNl + 1);
  for (const line of complete.split('\n')) {
    if (!line) continue;
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    _pushEventToIndex(_msgIndex.map, ev);
  }
  _msgIndex.size += Buffer.byteLength(complete, 'utf8');
  return _msgIndex.map;
}

// 从 events.jsonl 读取某 session 的所有 message 事件(也兼容老的 session_message/chat_message)
function loadSessionMessages(events, sessionId) {
  const index = _eventIndex(events);
  if (!index) return [];
  const msgs = index.get(sessionId) || [];
  // 按时间排序,seq 只做同一毫秒内的兜底。
  // 不能只按 seq:events.jsonl 被截断/重建后 seq 会重置,新消息的 seq 可能小于旧消息,
  // 单按 seq 会把新消息排到最前面(2026-11-07 WeChat 会话实测)。
  return msgs.slice().sort((a, b) => {
    const ta = String(a.ts || '');
    const tb = String(b.ts || '');
    if (ta !== tb) return ta < tb ? -1 : 1;
    return (a.seq || 0) - (b.seq || 0);
  });
}

// 读取某 session 截至 lastEventSeq 的事件(用于增量同步)
function tailSessionEvents(events, sessionId, sinceSeq = 0) {
  if (!fs.existsSync(events.file)) return [];
  const lines = fs.readFileSync(events.file, 'utf8').split('\n').filter(Boolean);
  const out = [];
  for (const line of lines) {
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.target !== sessionId) continue;
    if (ev.seq && ev.seq <= sinceSeq) continue;
    out.push(ev);
  }
  return out;
}

module.exports = { EV, migrateMessagesToEvents, markMigrated, loadSessionMessages, tailSessionEvents, isInjectedContextPrompt };
