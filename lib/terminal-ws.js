'use strict';
// WebSocket ⇄ herdr-core attach 桥。
// 二进制帧:PTY 字节;文本 JSON:resize / focus / consumed。

const { DATA, CREDIT, RESIZE, FOCUS } = require('./terminal-runtime');

function size4(cols, rows) {
  const b = Buffer.alloc(4);
  b.writeUInt16LE(Math.max(1, Math.min(65535, cols | 0)), 0);
  b.writeUInt16LE(Math.max(1, Math.min(65535, rows | 0)), 2);
  return b;
}
function credit4(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
}

async function handleConnection(ws, { sessionId, getSession, runtime, size } = {}) {
  const send = (obj) => {
    if (ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); } catch {} }
  };
  const session = getSession(sessionId);
  if (!session) { send({ type: 'error', message: '会话不存在' }); ws.close(); return; }
  const address = session.terminal && session.terminal.id;
  if (!address) { send({ type: 'error', message: '该会话没有运行中的终端' }); ws.close(); return; }

  // attach 是异步的,而前端的 resize 在 onopen 就发了。
  // 先收进队列,attach 完成后再按序处理,否则开终端时第一帧 resize 会丢。
  const pending = [];
  let attached = null;
  const handle = (data, isBinary) => {
    if (isBinary) {
      try { attached.conn.send(attached.channel, DATA, Buffer.from(data)); } catch {}
      return;
    }
    let msg;
    try { msg = JSON.parse(data.toString('utf8')); } catch { return; }
    try {
      if (msg.type === 'resize') attached.conn.send(attached.channel, RESIZE, size4(msg.cols, msg.rows));
      else if (msg.type === 'focus') attached.conn.send(attached.channel, FOCUS, Buffer.from([msg.focused ? 1 : 0]));
      else if (msg.type === 'consumed') attached.conn.send(attached.channel, CREDIT, credit4(msg.n));
    } catch {}
  };
  ws.on('message', (data, isBinary) => {
    if (!attached) { pending.push([data, isBinary]); return; }
    handle(data, isBinary);
  });

  try {
    attached = await runtime.attachTerminal(address, {
      cols: (size && size.cols) || 120,
      rows: (size && size.rows) || 40,
      history: 2000,
      autoCredit: false,
      onData: (buf) => {
        if (ws.readyState === 1) { try { ws.send(buf, { binary: true }); } catch {} }
      },
      onResize: (cols, rows) => send({ type: 'resize', cols, rows }),
      onClose: (reason) => send({ type: 'closed', reason }),
    });
  } catch (e) {
    send({ type: 'error', message: e.message });
    ws.close();
    return;
  }
  while (pending.length) {
    const [data, isBinary] = pending.shift();
    handle(data, isBinary);
  }

  ws.on('close', () => { try { attached.close(); } catch {} });
  ws.on('error', () => { try { attached.close(); } catch {} });
}

module.exports = { handleConnection };
