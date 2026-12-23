'use strict';
// 每个 Agent 的聊天标签顺序与活跃标签。
// 只存 UI 状态;会话本身仍在 talk/<id>/session.json。

const fs = require('fs');
const path = require('path');
const P = require('./paths');
const store = require('./store');

function tabsFile() {
  return path.join(P.dirs.state, 'chat-tabs.json');
}

function _readAll() {
  const file = tabsFile();
  if (!fs.existsSync(file)) return {};
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    return d && typeof d === 'object' && d.agents && typeof d.agents === 'object' ? d.agents : {};
  } catch {
    try { fs.renameSync(file, `${file}.corrupt-${Date.now()}`); } catch {}
    return {};
  }
}

function _writeAll(agents) {
  store.atomicWriteJsonString(tabsFile(), JSON.stringify({ agents }, null, 2));
}

function loadTabs(agentId) {
  const t = _readAll()[agentId];
  const order = Array.isArray(t && t.order) ? t.order.filter((x) => typeof x === 'string') : [];
  const active = t && typeof t.active === 'string' && order.includes(t.active) ? t.active : (order[0] || null);
  return { active, order };
}

function saveTabs(agentId, state) {
  const agents = _readAll();
  const order = Array.isArray(state.order) ? [...new Set(state.order.filter((x) => typeof x === 'string'))] : [];
  const active = state.active && order.includes(state.active) ? state.active : (order[0] || null);
  agents[agentId] = { active, order };
  _writeAll(agents);
}

function addTab(agentId, sessionId) {
  const s = loadTabs(agentId);
  if (!s.order.includes(sessionId)) s.order.push(sessionId);
  s.active = sessionId;
  saveTabs(agentId, s);
}

function removeTab(agentId, sessionId) {
  const s = loadTabs(agentId);
  s.order = s.order.filter((x) => x !== sessionId);
  if (s.active === sessionId) s.active = s.order[s.order.length - 1] || null;
  saveTabs(agentId, s);
}

function setActive(agentId, sessionId) {
  const s = loadTabs(agentId);
  if (!s.order.includes(sessionId)) return;
  s.active = sessionId;
  saveTabs(agentId, s);
}

function reorder(agentId, order) {
  saveTabs(agentId, { active: loadTabs(agentId).active, order });
}

// 返回前端标签栏需要的稳定结构。只包含未归档、未删除的会话;
// 顺序以 chat-tabs 为准,新会话(不在 order 里)追加到末尾。
function tabPayload(agentId, tabs, talks) {
  const sessions = (talks || [])
    .filter((t) => t && t.worker === agentId && !t.archived && !t.deleted)
    .sort((a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')));
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const order = [];
  for (const id of (tabs && tabs.order) || []) {
    if (byId.has(id) && !order.includes(id)) order.push(id);
  }
  for (const s of sessions) if (!order.includes(s.id)) order.push(s.id);
  const active = tabs && byId.has(tabs.active) ? tabs.active : (order[0] || null);
  return {
    active,
    order,
    sessions: order.map((id) => {
      const s = byId.get(id);
      return {
        id,
        name: s.name || '新会话',
        runtime: s.runtime || 'structured',
        state: s.chat_state || null,
        terminal: s.terminal ? { active: !!s.terminal.active, machine: s.terminal.machine || '' } : null,
      };
    }),
  };
}

module.exports = { tabsFile, loadTabs, saveTabs, addTab, removeTab, setActive, reorder, tabPayload };
