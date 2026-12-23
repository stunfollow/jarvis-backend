'use strict';
// 飞书 CLI 桥:所有 lark-cli 调用都从这里走 —— 探测路径、超时、错误映射统一。
// 路径探测顺序:/usr/local/bin → /opt/homebrew/bin → PATH;调试可用 AW_LARK_CLI 覆盖。

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const TIMEOUT_MS = 20000;
let cachedBin;

function findLarkCli(env = process.env) {
  if (env.AW_LARK_CLI && fs.existsSync(env.AW_LARK_CLI)) return env.AW_LARK_CLI;
  for (const p of ['/usr/local/bin/lark-cli', '/opt/homebrew/bin/lark-cli']) {
    if (fs.existsSync(p)) return p;
  }
  for (const dir of String(env.PATH || '').split(':')) {
    if (!dir) continue;
    const p = path.join(dir, 'lark-cli');
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function cliPath() {
  // 只缓存找到的路径:没找到时下次重新探测(否则用户在 App 启动后装了 lark-cli 也永远用不了)
  if (cachedBin === undefined) {
    const found = findLarkCli();
    if (found) cachedBin = found;
    return found;
  }
  return cachedBin;
}

function resetCache() {
  cachedBin = undefined;
}

// 把 lark-cli 的原始报错转成用户能照着做的提示
function friendlyError(msg) {
  const m = String(msg || '').trim();
  if (!m) return 'lark-cli 执行失败';
  if (/not logged in|unauthorized|invalid access token|99991663|99991661|401/i.test(m)) {
    return '飞书登录状态已失效,请在终端运行 lark-cli auth login';
  }
  if (/scope|permission|forbidden|权限/i.test(m)) {
    return `飞书授权缺少权限:${m.slice(0, 160)}`;
  }
  return m.slice(0, 240);
}

function childEnv() {
  const parts = ['/usr/local/bin', '/opt/homebrew/bin', process.env.PATH].filter(Boolean);
  return { ...process.env, PATH: parts.join(':') };
}

function runLarkOnce(args, params, withFormat) {
  return new Promise((resolve, reject) => {
    const bin = cliPath();
    if (!bin) {
      reject(new Error('未找到 lark-cli,请先安装并运行 lark-cli auth login'));
      return;
    }
    const argv = [...args];
    if (params) argv.push('--params', JSON.stringify(params));
    if (withFormat) argv.push('--format', 'json');

    let child;
    try {
      child = spawn(bin, argv, { env: childEnv() });
    } catch (e) {
      reject(new Error(`无法调用 lark-cli:${e.message}`));
      return;
    }

    let out = '';
    let err = '';
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(reject, new Error('lark-cli 超时(20 秒)'));
    }, TIMEOUT_MS);
    if (timer.unref) timer.unref();

    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => finish(reject, new Error(`无法调用 lark-cli:${e.message}`)));
    child.on('close', (code) => {
      if (code !== 0) {
        const raw = err.trim() || out.trim();
        // 有些子命令(如 auth status)没有 --format 标志:标记出来让外层不带格式重试
        const e = new Error(friendlyError(raw));
        if (/unknown flag:\s*--format/i.test(raw)) e.unknownFormatFlag = true;
        finish(reject, e);
        return;
      }
      let value;
      try {
        value = JSON.parse(out);
      } catch {
        finish(reject, new Error('lark-cli 返回的不是 JSON'));
        return;
      }
      if (value && typeof value.code === 'number' && value.code !== 0) {
        finish(reject, new Error(friendlyError(value.msg || 'lark-cli 返回错误')));
        return;
      }
      if (value && value.ok === false) {
        finish(reject, new Error(friendlyError(value.msg || value.message || '飞书授权可能已失效')));
        return;
      }
      finish(resolve, value && value.data !== undefined ? value.data : value);
    });
  });
}

// 默认带 --format json;子命令不支持时报 unknown flag,自动去掉重试一次
async function runLark(args, params) {
  try {
    return await runLarkOnce(args, params, true);
  } catch (e) {
    if (e && e.unknownFormatFlag) return runLarkOnce(args, params, false);
    throw e;
  }
}

// 登录状态:给设置页展示用(路径/用户/token 状态)
async function status() {
  const pathUsed = cliPath();
  if (!pathUsed) return { ok: false, path: null, error: '未找到 lark-cli' };
  try {
    const d = await runLark(['auth', 'status']);
    return {
      ok: true,
      path: pathUsed,
      user: d.userName || '',
      openId: d.userOpenId || '',
      expiresAt: d.expiresAt || '',
      tokenStatus: d.tokenStatus || '',
    };
  } catch (e) {
    return { ok: false, path: pathUsed, error: e.message };
  }
}

module.exports = { findLarkCli, runLark, status, resetCache, _private: { friendlyError } };
