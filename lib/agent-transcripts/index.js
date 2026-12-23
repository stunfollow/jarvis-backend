'use strict';
// transcript 适配器编排:按 framework 选择 Claude/Codex,读增量,幂等补入 events。

const fs = require('fs');
const claude = require('./claude');
const codex = require('./codex');
const { nowUtc } = require('../time');
const { isInjectedContextPrompt } = require('../session-events');

function adapterFor(framework) {
  return framework && framework.name === 'codex' ? codex : claude;
}

function _existing(events, sessionId) {
  const ids = new Set();
  const legacy = new Map();
  if (!events || typeof events.replay !== 'function') return { ids, legacy };
  events.replay((ev) => {
    if (ev.target !== sessionId) return;
    const p = ev.payload || {};
    if (p.external_id) { ids.add(p.external_id); return; }
    if (typeof p.content !== 'string') return;
    const key = `${p.role || ''}\u0000${p.content.trim()}`;
    legacy.set(key, (legacy.get(key) || 0) + 1);
  });
  return { ids, legacy };
}

function hydrateChatSession({ session, agent, framework, events, adapterDeps = {} }) {
  const adapter = adapterFor(framework);
  const file = (adapter === codex ? (adapterDeps.codex && adapterDeps.codex.file) : (adapterDeps.claude && adapterDeps.claude.file))
    || (adapter === codex ? codex.findRollout(session.agent_session_id) : claude.findSessionFile(session.agent_session_id));
  const offset = (session.transcript && session.transcript.offset) || 0;
  if (!session.agent_session_id || !file || !fs.existsSync(file)) {
    return { added: 0, offset, name: null };
  }
  const r = adapter.readSince(file, offset);
  const { ids: existingIds, legacy } = _existing(events, session.id);
  let added = 0;
  for (const m of r.messages) {
    // 注入的项目上下文(AGENTS.md/CLAUDE.md)会作为 user 消息出现在原生转录里,
    // 不是用户真正说的话,不要导入(daemon 已单独记录真实用户消息)。
    if (m.role === 'user' && isInjectedContextPrompt(m.content)) continue;
    if (m.external_id && existingIds.has(m.external_id)) continue;
    // 旧版本写入的消息没有 external_id:按 role + 正文匹配一次,避免重复。
    const key = `${m.role || ''}\u0000${String(m.content || '').trim()}`;
    if (legacy.get(key) > 0) { legacy.set(key, legacy.get(key) - 1); continue; }
    if (!m.external_id) continue;
    const payload = {
      role: m.role,
      content: m.content,
      external_id: m.external_id,
      source: 'agent-transcript',
    };
    if (m.tools && m.tools.length) payload.tools = m.tools;
    if (m.ts) payload.ts = m.ts;
    events.append('message_appended', 'agent-transcript', session.id, payload);
    added++;
  }

  const changed = added > 0 || r.offset !== offset;
  if (changed) {
    try {
      const actions = require('../actions');
      actions.setAgentSession(session.id, {
        transcript: {
          framework: framework && framework.name ? framework.name : 'claude-code',
          path: file,
          offset: r.offset,
          synced_at: nowUtc(),
        },
      });
    } catch {}
  }

  // Agent 侧改名:本地名字不是用户手动命名的才跟随。
  // 原生侧的名字可能带我们写的 `WB · ` 标识,本地显示不能重复带前缀。
  let agentName = String(r.name || '');
  while (/^WB\s*·\s*/.test(agentName)) agentName = agentName.replace(/^WB\s*·\s*/, '');
  if (agentName && agentName !== session.name && session.name_source !== 'user') {
    try {
      const actions = require('../actions');
      actions.renameChatSession(session.id, agentName, 'agent', { source: 'agent' });
    } catch {}
  }

  return { added, offset: r.offset, name: r.name || null };
}

async function renameAgentSession({ session, agent, framework, name, deps = {} }) {
  const adapter = adapterFor(framework);
  if (adapter === claude) {
    const file = deps.claude && deps.claude.file;
    if (!file) return { ok: false, name: null, source: 'claude', reason: 'no-file' };
    if (deps.live) return { ok: false, name: null, source: 'claude', reason: 'live' };
    return { ...claude.renameOffline(file, session.agent_session_id, name), source: 'claude' };
  }
  const rpc = deps.rpc;
  if (!rpc) return { ok: false, name: null, source: 'codex', reason: 'no-rpc' };
  return { ...(await codex.rename({ threadId: session.agent_session_id, name, rpc })), source: 'codex' };
}

async function syncAgentName({ session, agent, framework, deps = {} }) {
  const adapter = adapterFor(framework);
  let name = null;
  if (adapter === claude) {
    const file = deps.claude && deps.claude.file;
    name = file ? claude.readName(file) : null;
  } else if (deps.rpc) {
    name = await codex.readName({ threadId: session.agent_session_id, rpc: deps.rpc });
  }
  // 原生会话名带 Workbench 标识(`WB · xxx`)时,同步回话题名要去掉,别把前缀带进 UI
  if (name) name = String(name).replace(/^WB\s*·\s*/, '');
  if (!name || name === session.name) return { changed: false, name };
  // 刚写回的名字不要立刻被 Agent 侧的旧值覆盖。
  const localAt = Date.parse(session.name_synced_at || 0) || 0;
  if (localAt > Date.now() - 5000) return { changed: false, name };
  try {
    const actions = require('../actions');
    actions.renameChatSession(session.id, name, 'agent', { source: 'agent' });
    return { changed: true, name };
  } catch {
    return { changed: false, name };
  }
}

// Agent 自己的会话文件是否存在。终端刚起、一句话没说时 Claude 不落盘,
// 这时 --resume 会 exit 1(2026-11-17 实测) —— 调用方据此决定能不能 resume。
function hasTranscript({ session, framework, deps = {} }) {
  if (!session || !session.agent_session_id) return false;
  const adapter = adapterFor(framework);
  const file = (adapter === codex ? (deps.codex && deps.codex.file) : (deps.claude && deps.claude.file))
    || (adapter === codex ? codex.findRollout(session.agent_session_id) : claude.findSessionFile(session.agent_session_id));
  return !!(file && fs.existsSync(file));
}

module.exports = { adapterFor, hasTranscript, hydrateChatSession, renameAgentSession, syncAgentName };
