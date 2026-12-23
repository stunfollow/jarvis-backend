'use strict';
// Agent 级状态(参考 herdr):状态属于 Agent,不属于某个会话。
// - state: working | blocked | idle(error 归到 blocked 展示)
// - turn: 离开 working / blocked 时 +1
// - seenTurn: 用户看过之后 = turn;turn > seenTurn → UI 显示「完成未看」
// - lastActiveAt: 交互过的 Agent 永久保留(右侧栏不因会话删除而消失)
// 落盘 state/agent-status.json,daemon 重启后接着用。

const fs = require('fs');
const path = require('path');
const P = require('./paths');

const file = path.join(P.BASE, 'state', 'agent-status.json');
let data = {};
try { data = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch {}
let saveTimer = null;

function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data));
    } catch {}
  }, 800);
  if (saveTimer.unref) saveTimer.unref();
}

function ensure(agentId) {
  return data[agentId] || (data[agentId] = { state: 'idle', turn: 0, seenTurn: 0, lastActiveAt: 0 });
}

function get(agentId) { return data[agentId] || null; }
function all() { return data; }

function touch(agentId) {
  if (!agentId) return;
  const s = ensure(agentId);
  s.lastActiveAt = Date.now();
  saveSoon();
}

function setWorking(agentId) {
  if (!agentId) return;
  const s = ensure(agentId);
  s.state = 'working';
  s.lastActiveAt = Date.now();
  saveSoon();
}

function setBlocked(agentId) {
  if (!agentId) return;
  const s = ensure(agentId);
  s.state = 'blocked';
  s.lastActiveAt = Date.now();
  saveSoon();
}

// 一轮结束:离开 working/blocked 时 turn +1;UI 用 turn>seenTurn 判定「完成未看」
function finish(agentId) {
  if (!agentId) return;
  const s = ensure(agentId);
  if (s.state === 'working' || s.state === 'blocked') s.turn = (s.turn || 0) + 1;
  s.state = 'idle';
  s.lastActiveAt = Date.now();
  saveSoon();
}

// TUI 状态(hc OSC 7501)
function onTerminal(agentId, state) {
  if (!agentId) return;
  const s = ensure(agentId);
  if (state === 'working') s.state = 'working';
  else if (state === 'blocked') s.state = 'blocked';
  else if (state === 'error') s.state = 'blocked';
  else if (state === 'lost' || state === 'finished' || state === 'removed') {
    // 终端退出/失联:清掉「工作中」,但不算完成一轮(否则会误亮「完成未看」)
    s.state = 'idle';
  } else {
    if (s.state === 'working' || s.state === 'blocked') s.turn = (s.turn || 0) + 1;
    s.state = 'idle';
  }
  s.lastActiveAt = Date.now();
  saveSoon();
}

function markSeen(agentId) {
  if (!agentId || !data[agentId]) return null;
  data[agentId].seenTurn = data[agentId].turn || 0;
  saveSoon();
  return data[agentId];
}

module.exports = { get, all, touch, setWorking, setBlocked, finish, onTerminal, markSeen };
