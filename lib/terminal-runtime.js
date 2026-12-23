'use strict';
// herdr-core 终端适配层。
// 生产使用独立 HC_SESSION=aw,绝不碰用户自己的 default 会话。
// 测试用 AW_HC_SESSION / AW_HC_STATE_HOME 指向 scratch 目录。

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const P = require('./paths');

const HEADER = 9;
const DATA = 0;
const CREDIT = 1;
const CLOSE = 2;
const RESIZE = 3;
const FOCUS = 4;

function hcBin() {
  if (process.env.AW_HC_BIN) return process.env.AW_HC_BIN;
  const bundled = path.join(__dirname, '..', 'runtime', 'herdr', 'herdr-core');
  if (fs.existsSync(bundled)) return bundled;
  return 'hc';
}

function hcEnv() {
  const state = process.env.AW_HC_STATE_HOME || path.join(P.BASE, 'runtime', 'state');
  try { fs.mkdirSync(state, { recursive: true }); } catch {}
  return {
    HC_SESSION: process.env.AW_HC_SESSION || 'aw',
    XDG_STATE_HOME: state,
  };
}

// 继承来的 Claude Code 会话标记会让终端里的 claude 以为自己是"子会话":
// 实测会关掉 transcript 落盘("Transcript saving is off — inherited
// CLAUDE_CODE_CHILD_SESSION marker"),切回聊天就读不到终端里聊的内容。
// hc 的 holder 会把自己的环境整份传给终端进程,所以在起 hc 之前就剔掉。
// 模型路由变量(ANTHROPIC_BASE_URL 等)是用户自己的配置,必须保留。
const SESSION_MARKERS = [
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_AUTO_MODE_SERVER',
  'CLAUDECODE',
  'CLAUDE_PID',
];

function cleanEnv(source = process.env) {
  const env = { ...source };
  for (const k of SESSION_MARKERS) delete env[k];
  return env;
}

function encode(channel, kind, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(HEADER);
  head.writeUInt32LE(channel >>> 0, 0);
  head.writeUInt8(kind, 4);
  head.writeUInt32LE(payload.length, 5);
  return Buffer.concat([head, payload]);
}

function credit(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
}

function connect({ bin = hcBin(), env = {}, timeout = 30000 } = {}) {
  const proc = spawn(bin, ['connect'], {
    env: { ...cleanEnv(), ...hcEnv(), ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let pre = '';
  let framed = false;
  let acc = Buffer.alloc(0);
  let nextId = 1;
  const pending = new Map(); // id → { resolve, reject, timer }
  const streamHandlers = new Map(); // channel → fn(channel, kind, payload)
  const buffered = new Map(); // channel → frames before handler attached
  let eventHandler = null;
  let closed = false;
  let stderr = '';
  let readyResolve;
  let readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  // 未被 call() 等待就关闭的连接不应产生 unhandledRejection。
  ready.catch(() => {});

  function fail(err) {
    if (closed) return;
    closed = true;
    readyReject(err);
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    pending.clear();
  }

  function onFrame(channel, kind, payload) {
    if (channel === 0) {
      if (kind !== DATA) return;
      let msg;
      try { msg = JSON.parse(payload.toString('utf8')); } catch { return; }
      if (msg.id != null && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(Object.assign(new Error(msg.error.message || 'hc rpc error'), msg.error));
        else p.resolve(msg.result);
      } else if (msg.method && eventHandler) {
        try { eventHandler(msg); } catch {}
      }
      return;
    }
    const fn = streamHandlers.get(channel);
    if (fn) fn(channel, kind, payload);
    else {
      const arr = buffered.get(channel) || [];
      arr.push({ kind, payload });
      buffered.set(channel, arr);
    }
  }

  function parseFrames(chunk) {
    acc = Buffer.concat([acc, chunk]);
    while (acc.length >= HEADER) {
      const channel = acc.readUInt32LE(0);
      const kind = acc[4];
      const len = acc.readUInt32LE(5);
      if (acc.length < HEADER + len) return;
      const payload = acc.subarray(HEADER, HEADER + len);
      acc = Buffer.from(acc.subarray(HEADER + len));
      onFrame(channel, kind, payload);
    }
  }

  proc.stdout.on('data', (chunk) => {
    if (!framed) {
      pre += chunk.toString('utf8');
      const nl = pre.indexOf('\n');
      if (nl < 0) return;
      const line = pre.slice(0, nl);
      const rest = pre.slice(nl + 1);
      pre = '';
      let msg;
      try { msg = JSON.parse(line); } catch (e) { fail(e); return; }
      if (msg.error) { fail(new Error(msg.error.message || 'hc hello error')); return; }
      framed = true;
      readyResolve(msg.result || {});
      if (rest) parseFrames(Buffer.from(rest));
    } else {
      parseFrames(chunk);
    }
  });
  proc.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-2000); });
  proc.on('error', fail);
  proc.on('exit', () => fail(new Error(`hc connect 已退出${stderr ? `: ${stderr.trim()}` : ''}`)));

  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'hello', params: { framed: true } }) + '\n');

  async function call(method, params = {}) {
    await ready;
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`hc ${method} 超时`));
      }, timeout);
      pending.set(id, { resolve, reject, timer });
      const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }), 'utf8');
      proc.stdin.write(encode(0, DATA, body));
    });
  }

  function onStream(fn) { streamHandlers.set(fn.channel, fn); }
  function setEventHandler(fn) { eventHandler = fn; }
  function takeBuffered(channel) {
    const arr = buffered.get(channel) || [];
    buffered.delete(channel);
    return arr;
  }
  function send(channel, kind, payload) { proc.stdin.write(encode(channel, kind, payload)); }
  function close() {
    closed = true;
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error('hc connect 已关闭')); }
    pending.clear();
    try { proc.stdin.end(); } catch {}
    try { proc.kill('SIGTERM'); } catch {}
  }

  return { proc, ready, call, onStream, setEventHandler, takeBuffered, send, close };
}

// terminal.run 的请求体。机器字段在 hc 里叫 `on`(CLI: --on <machine>)。
function runParams({ argv, cwd, name, labels, machine, cols, rows, env } = {}) {
  const params = { argv, cwd, name, labels, keep: true };
  if (machine) params.on = machine;
  if (cols && rows) params.size = { cols, rows };
  if (env) params.env = env;
  return params;
}

async function runTerminal(opts = {}) {
  const c = connect();
  try {
    return await c.call('terminal.run', runParams(opts));
  } finally {
    c.close();
  }
}

async function listTerminals() {
  const c = connect();
  try { return await c.call('terminal.list', {}); } finally { c.close(); }
}

async function getTerminal(address) {
  const c = connect();
  try { return await c.call('terminal.get', { terminal: address }); } finally { c.close(); }
}

async function listMachines() {
  const c = connect();
  try { return await c.call('machine.list', {}); } finally { c.close(); }
}

async function addMachine({ target, name }) {
  const c = connect({ timeout: 90000 });
  try { return await c.call('machine.add', { target, name }); } finally { c.close(); }
}

// 在远端机器上跑一行 shell(hc machine.exec),返回解码后的 stdout/stderr。
async function execOnMachine(machine, line, timeout = 20) {
  const c = connect({ timeout: 90000 });
  try {
    const list = await c.call('machine.list', {}).catch(() => ({ machines: [] }));
    const hit = ((list && list.machines) || []).find((m) => m.name === machine || m.target === machine);
    if (!hit) throw new Error(`hc 机器未注册: ${machine}`);
    await c.call('machine.connect', { machine: hit.name }).catch(() => null);
    const r = await c.call('machine.exec', { on: hit.name, line, timeout });
    return {
      code: r.code,
      stdout: Buffer.from(r.stdout || '', 'base64').toString('utf8'),
      stderr: Buffer.from(r.stderr || '', 'base64').toString('utf8'),
    };
  } finally {
    c.close();
  }
}

// 测试一台机器:连一下,再看远端有没有 claude/codex 和目录。
// 传已注册机器名(或它的 target)走 hc;传任意 SSH 目标(别名/user@host)直接 ssh。
function probeScript(cwd) {
  const parts = [
    'uname -n',
    'export PATH=/usr/local/bin:/opt/homebrew/bin:$PATH',
    'command -v claude || echo NO_CLAUDE',
    'command -v codex || echo NO_CODEX',
  ];
  if (cwd) {
    // 单引号包裹 + 标准 shell 转义:防止配置里的 $()/反引号在远端被执行
    const q = `'${String(cwd).replace(/'/g, `'\\''`)}'`;
    parts.push(`[ -d ${q} ] && echo DIR_OK || echo NO_DIR`);
  }
  return parts.join('; ');
}

function sshProbeArgs(target, cwd) {
  return ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', String(target), '--', probeScript(cwd)];
}

function sshTest(target, { cwd } = {}) {
  return new Promise((resolve) => {
    const { execFile } = require('child_process');
    execFile('ssh', sshProbeArgs(target, cwd), { timeout: 30000 }, (err, stdout, stderr) => {
      const code = err && typeof err.code === 'number' ? err.code : (err ? 255 : 0);
      resolve({ ok: !err, code, output: `${stdout || ''}${stderr ? `\n${stderr}` : ''}`.trim() });
    });
  });
}

async function testMachine({ machine, name, target, cwd } = {}) {
  const label = machine || name || target;
  if (!label) return { ok: false, code: -1, output: '缺少机器名或 SSH 目标' };
  const c = connect({ timeout: 90000 });
  try {
    const list = await c.call('machine.list', {}).catch(() => ({ machines: [] }));
    const hit = ((list && list.machines) || []).find((m) => m.name === label || m.target === label);
    if (hit) {
      await c.call('machine.connect', { machine: hit.name }).catch(() => null);
      const r = await c.call('machine.exec', { on: hit.name, line: probeScript(cwd), timeout: 25 });
      const out = Buffer.from(r.stdout || '', 'base64').toString('utf8');
      const err = Buffer.from(r.stderr || '', 'base64').toString('utf8');
      return { ok: r.code === 0, code: r.code, output: (out + (err ? `\n${err}` : '')).trim() };
    }
  } finally {
    c.close();
  }
  // 没注册过就是 ~/.ssh/config 里的别名或 user@host,直接 ssh 探一下
  return sshTest(label, { cwd });
}

async function killTerminal(address) {
  const c = connect();
  try { return await c.call('terminal.kill', { terminal: address }); } finally { c.close(); }
}

async function rmTerminal(address) {
  const c = connect();
  try { return await c.call('terminal.rm', { terminal: address }); } finally { c.close(); }
}

async function ifNeeded(method) {
  const c = connect();
  try { return await c.call(method, {}); } finally { c.close(); }
}
function serverStatus() { return ifNeeded('server.status'); }
function serverStop() { return ifNeeded('server.stop'); }

async function attachTerminal(address, { cols = 120, rows = 40, history = 2000, autoCredit = true, onData, onResize, onClose } = {}) {
  const c = connect();
  let res;
  try {
    res = await c.call('terminal.attach', {
      terminal: address,
      cols,
      rows,
      history,
      display: {},
      caller: 'agent-workbench',
    });
  } catch (e) {
    // 失败必须关连接,否则每打开一个过期终端就漏一个常驻 hc connect 进程
    try { c.close(); } catch {}
    throw e;
  }
  const channel = res.channel;
  const handler = (ch, kind, payload) => {
    if (ch !== channel) return;
    if (kind === DATA) {
      try { onData?.(payload); } catch {}
      // autoCredit:没有 ack 协议的客户端(手机桥/简单 CLI)由适配层直接确认;
      // WS 模式由前端 xterm 写完后发 consumed,避免慢客户端被灌爆。
      if (autoCredit) c.send(channel, CREDIT, credit(payload.length));
    } else if (kind === RESIZE) {
      if (payload.length >= 4) onResize?.(payload.readUInt16LE(0), payload.readUInt16LE(2));
    } else if (kind === CLOSE) {
      onClose?.(payload.toString('utf8'));
    }
  };
  handler.channel = channel;
  c.onStream(handler);
  for (const f of c.takeBuffered(channel)) handler(channel, f.kind, f.payload);
  return { conn: c, channel, close: () => c.close() };
}

async function subscribeEvents(onEvent) {
  const c = connect();
  let res;
  try {
    res = await c.call('events.subscribe', {});
  } catch (e) {
    try { c.close(); } catch {}
    throw e;
  }
  const channel = res.channel;
  let pendingLines = '';
  const handler = (ch, kind, payload) => {
    if (ch !== channel) return;
    if (kind !== DATA) return;
    pendingLines += payload.toString('utf8');
    let i;
    while ((i = pendingLines.indexOf('\n')) >= 0) {
      const line = pendingLines.slice(0, i);
      pendingLines = pendingLines.slice(i + 1);
      if (!line.trim()) continue;
      try {
        let ev = JSON.parse(line);
        // hc 的事件是 JSON-RPC 通知:{"jsonrpc":"2.0","method":"event","params":{type,terminal,data}}
        // 之前直接把整包交给上层,取不到 ev.type / ev.data → 终端的 working/idle 永远不生效
        if (ev && ev.method === 'event' && ev.params) ev = ev.params;
        onEvent?.(ev);
      } catch {}
    }
    c.send(channel, CREDIT, credit(payload.length));
  };
  handler.channel = channel;
  c.onStream(handler);
  for (const f of c.takeBuffered(channel)) handler(channel, f.kind, f.payload);
  return { conn: c, snapshot: res, close: () => c.close() };
}

module.exports = {
  HEADER, DATA, CREDIT, CLOSE, RESIZE, FOCUS,
  hcBin, hcEnv, cleanEnv, connect,
  runParams, runTerminal, listTerminals, getTerminal, killTerminal, rmTerminal,
  listMachines, addMachine, testMachine, sshProbeArgs, execOnMachine,
  serverStatus, serverStop, attachTerminal, subscribeEvents,
};
