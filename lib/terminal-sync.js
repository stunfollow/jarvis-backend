'use strict';
// 终端事件 → 会话状态;daemon 启动时按 hc 终端列表对账。

function eventPatch(ev) {
  if (!ev || !ev.type) return null;
  const d = ev.data || {};
  if (ev.type === 'status') {
    // hc 实际事件形状:data.status = { app, state, turn? }
    // (旧代码读 data.state,永远拿不到 → TUI 的工作/空闲状态一直不更新)
    const st = d.status || d;
    const state = st.state || d.state || null;
    if (!state) return null;
    const turn = typeof st.turn === 'number' ? st.turn : (typeof d.turn === 'number' ? d.turn : null);
    return { state, title: st.title || d.title || null, turn };
  }
  if (ev.type === 'turn') return { turn: typeof d === 'number' ? d : (d.turn ?? null) };
  if (ev.type === 'title') return { title: typeof d === 'string' ? d : (d.title || null) };
  if (ev.type === 'finished' || ev.type === 'removed' || ev.type === 'lost') {
    return { state: 'lost', active: false, reason: ev.type };
  }
  return null;
}

function reconcile({ sessions = [], live = [] } = {}) {
  const liveSet = new Set(live);
  const updates = [];
  for (const s of sessions) {
    const id = s.terminal && s.terminal.id;
    if (!id) continue;
    if (liveSet.has(id)) updates.push({ sessionId: s.id, terminal: id, active: true, state: s.chat_state || null });
    else updates.push({ sessionId: s.id, terminal: id, active: false, state: 'lost', reason: 'missing' });
  }
  return updates;
}

module.exports = { eventPatch, reconcile };
