'use strict';
// daemon HTTP 客户端 + 确保 daemon 运行(§6.4:CLI 需要 daemon 时先拉起)。
// 用于需要 daemon 执行的命令:assign / session send / abort。

const http = require('http');
const { spawn } = require('child_process');
const path = require('path');
const { dirs } = require('./paths');

const DAEMON_PORT = 7778;

function isDaemonUp() {
  return new Promise((resolve) => {
    const req = http.get(`http://localhost:${DAEMON_PORT}/api/health`, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(800, () => {
      req.destroy();
      resolve(false);
    });
  });
}

// CLI 侧拉起 daemon(detached)。daemon 自带端口占用检测,重复拉起会自行退出。
async function ensureDaemon() {
  if (await isDaemonUp()) return;
  spawn(process.execPath, [path.join(dirs.base, 'bin', 'aw-daemon.js')], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  }).unref();
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 150));
    if (await isDaemonUp()) return;
  }
  throw new Error('daemon 启动失败(见 logs/)');
}

function request(method, pathname, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: 'localhost',
        port: DAEMON_PORT,
        path: pathname,
        method,
        headers: data
          ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }
          : {},
      },
      (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(buf);
          } catch {}
          if (res.statusCode >= 400) reject(new Error((json && json.error) || `HTTP ${res.statusCode}`));
          else resolve(json ?? buf);
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

module.exports = { DAEMON_PORT, ensureDaemon, request, isDaemonUp };
