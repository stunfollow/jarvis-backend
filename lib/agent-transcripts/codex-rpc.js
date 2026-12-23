'use strict';
// 最小 Codex app-server JSON-RPC 客户端。
// 只用于 WorkBench 的会话元数据操作(thread/list、thread/name/set、thread/resume);
// 不参与结构化聊天的 worker 生命周期。

const { spawn } = require('child_process');

function spawnAppServer({ bin = 'codex', cwd = process.cwd() } = {}) {
  const proc = spawn(bin, ['app-server', '-c', 'analytics_enabled=false'], {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, AW_WORKBENCH_WORKER: '1' },
  });
  let buf = '';
  let nextId = 1;
  const pending = new Map();
  const stderr = [];
  const failAll = (err) => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    pending.clear();
  };
  // spawn 失败(找不到 codex)如果不监听 error,会变成未捕获异常把 daemon 带走
  proc.on('error', (err) => failAll(new Error(`codex app-server 启动失败: ${err.message}`)));
  proc.on('exit', (code, signal) => failAll(new Error(`codex app-server 退出(code=${code} signal=${signal})`)));
  proc.stdin.on('error', () => {}); // EPIPE 不能让进程崩
  proc.stdout.on('data', (chunk) => {
    buf += chunk.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject, timer } = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new Error(msg.error.message || 'codex rpc error'));
        else resolve(msg.result);
      }
    }
  });
  proc.stderr.on('data', (chunk) => {
    stderr.push(chunk.toString());
    if (stderr.length > 20) stderr.shift();
  });

  function call(method, params = {}, { timeoutMs = 30000 } = {}) {
    return new Promise((resolve, reject) => {
      if (proc.exitCode !== null) return reject(new Error('codex app-server 已退出'));
      const id = nextId++;
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new Error(`codex rpc 超时: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try {
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (e) {
        pending.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    });
  }

  async function initialize() {
    await call('initialize', {
      clientInfo: { name: 'agent-workbench', title: 'Agent Workbench', version: '3.5.0' },
      capabilities: {},
    });
    // app-server 的 initialized 是通知,没有 id
    try { proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n'); } catch {}
  }

  function close() {
    try { proc.stdin.end(); } catch {}
    try { proc.kill('SIGTERM'); } catch {}
  }

  return { proc, call, initialize, close, stderr };
}

module.exports = { spawnAppServer };
