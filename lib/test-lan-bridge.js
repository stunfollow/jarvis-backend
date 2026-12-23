#!/usr/bin/env node
'use strict';
// 单元测试:LanBridge 的注册 / 心跳 / 列管理 / token 鉴权(不依赖真实 daemon,用 EventLog mock)
const { LanBridge, safeTokenEqual } = require('./lan-bridge');

// mock EventLog:append() 推到 listeners;只关心 append 的次数,不落盘
function mockEvents() {
  const evs = [];
  return {
    seq: 0,
    events: evs,
    append(kind, actor, target, payload) {
      this.seq++;
      const ev = { seq: this.seq, kind, actor, target, payload };
      evs.push(ev);
      for (const fn of this.listeners) try { fn(ev); } catch {}
      return ev;
    },
    onEvent(fn) { this.listeners.push(fn); },
    listeners: [],
  };
}

// 简单 req/res mock:解析 res.end() 写入的 JSON 字符串为 data 对象
function mockReqRes({ method = 'POST', body = {}, auth = null } = {}) {
  const req = {
    method,
    headers: { authorization: auth ? `Bearer ${auth}` : '' },
    url: '/',
  };
  const res = {
    headersSent: false,
    _status: 200,
    headers: null,
    data: null,
    writeHead(code, headers) { this._status = code; this.headers = headers; },
    end(data) { this.headersSent = true; try { this.data = data ? JSON.parse(data) : null; } catch { this.data = data; } },
    get statusCode() { return this._status; },
  };
  return { req, res, body };
}

async function run() {
  const events = mockEvents();
  const bridge = new LanBridge({ events });
  let pass = 0, fail = 0;
  function ok(name, cond, extra) {
    if (cond) { console.log(`  ✓ ${name}`); pass++; }
    else { console.log(`  ✗ ${name}${extra ? ': ' + extra : ''}`); fail++; }
  }

  // 1) register
  let { req, res } = mockReqRes({ body: { agent_id: 'host-A', url: 'http://10.0.0.5:8789', token: 'tok-A', display_name: 'Host A' } });
  let handled = await bridge.handleHttp(req, res, { pathname: '/api/lan/register', method: 'POST', body: { agent_id: 'host-A', url: 'http://10.0.0.5:8789', token: 'tok-A', display_name: 'Host A' }, segments: ['api', 'lan', 'register'] });
  ok('register returns ok', handled && res.data && res.data.ok === true);
  ok('remotes map has host-A', bridge.remotes.has('host-A'));
  ok('register event emitted', events.events.some((e) => e.kind === 'lan_remote_registered' && e.target === 'host-A'));

  // 2) heartbeat with correct token
  ({ req, res } = mockReqRes({ method: 'POST', auth: 'tok-A' }));
  handled = await bridge.handleHttp(req, res, { pathname: '/api/lan/heartbeat', method: 'POST', body: { agent_id: 'host-A' }, segments: ['api', 'lan', 'heartbeat'] });
  ok('heartbeat with correct token ok', handled && res.data && res.data.ok === true);
  ok('host-A marked online', bridge.remotes.get('host-A').status === 'online');

  // 3) heartbeat with wrong token → 401
  ({ req, res } = mockReqRes({ method: 'POST', auth: 'wrong-token' }));
  handled = await bridge.handleHttp(req, res, { pathname: '/api/lan/heartbeat', method: 'POST', body: { agent_id: 'host-A' }, segments: ['api', 'lan', 'heartbeat'] });
  ok('heartbeat with wrong token rejected', handled && res.statusCode === 401);

  // 4) heartbeat for unknown agent → 404
  ({ req, res } = mockReqRes({ method: 'POST', auth: 'tok-A' }));
  handled = await bridge.handleHttp(req, res, { pathname: '/api/lan/heartbeat', method: 'POST', body: { agent_id: 'unknown' }, segments: ['api', 'lan', 'heartbeat'] });
  ok('heartbeat for unknown agent 404', handled && res.statusCode === 404);

  // 5) list
  ({ req, res } = mockReqRes({ method: 'GET' }));
  handled = await bridge.handleHttp(req, res, { pathname: '/api/lan/agents', method: 'GET', body: {}, segments: ['api', 'lan', 'agents'] });
  ok('list returns ok', handled && res.data && Array.isArray(res.data.agents));
  ok('list contains host-A', res.data && res.data.agents && res.data.agents.some((a) => a.agent_id === 'host-A' && a.status === 'online'));

  // 6) safeTokenEqual
  ok('safeTokenEqual true', safeTokenEqual('abc123', 'abc123'));
  ok('safeTokenEqual false diff content', !safeTokenEqual('abc123', 'abc124'));
  ok('safeTokenEqual false diff length', !safeTokenEqual('abc123', 'abc1234'));
  ok('safeTokenEqual null safe', !safeTokenEqual(null, 'x') && !safeTokenEqual('x', null));

  // 7) heartbeat timeout → offline (手测:把 lastSeen 改到 31s 前,触发 sweep)
  bridge.remotes.get('host-A').lastSeen = Date.now() - 31000;
  bridge._sweepHeartbeats();
  ok('heartbeat timeout marks offline', bridge.remotes.get('host-A').status === 'offline');

  // 8) unregister
  ({ req, res } = mockReqRes({ method: 'POST' }));
  handled = await bridge.handleHttp(req, res, { pathname: '/api/lan/unregister', method: 'POST', body: { agent_id: 'host-A' }, segments: ['api', 'lan', 'unregister'] });
  ok('unregister returns ok', handled && res.data && res.data.ok === true);
  ok('remotes map no longer has host-A', !bridge.remotes.has('host-A'));

  bridge.shutdown();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

run().catch((e) => { console.error(e); process.exit(1); });