'use strict';
// 集成数据缓存(待办/日历/公司任务共用)。
// 内存 + 落盘 state/cache/*.json;TTL 内直接返回,过期重新拉取;
// 拉取失败时退回上次缓存并标 stale,错误一起返回给 UI。

const fs = require('fs');
const path = require('path');
const P = require('./paths');

const DIR = path.join(P.BASE, 'state', 'cache');
const mem = new Map(); // key -> { data, fetchedAt }

function fileOf(key) {
  return path.join(DIR, `${key}.json`);
}

function writeEntry(key, entry) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const tmp = `${fileOf(key)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(entry));
    fs.renameSync(tmp, fileOf(key));
  } catch {}
}

function readEntry(key) {
  try {
    const e = JSON.parse(fs.readFileSync(fileOf(key), 'utf8'));
    if (e && typeof e.fetchedAt === 'number') return e;
  } catch {}
  return null;
}

// opts: { force, ttlMs, fetcher }
// 返回 { data, fetchedAt, stale, error? }
async function get(key, { force = false, ttlMs = 300000, fetcher } = {}) {
  if (typeof fetcher !== 'function') throw new Error('integration-cache: 缺少 fetcher');
  let entry = mem.get(key) || readEntry(key);
  if (entry) mem.set(key, entry);

  const now = Date.now();
  const fresh = entry && ttlMs > 0 && now - entry.fetchedAt < ttlMs;
  if (!force && fresh) {
    return { data: entry.data, fetchedAt: entry.fetchedAt, stale: false };
  }

  try {
    const epoch = epochOf(key);
    const data = await fetcher();
    if (epoch !== epochOf(key)) {
      // 拉取期间被 invalidate:结果可能早于失效,交给本次调用方,但不写缓存
      return { data, fetchedAt: Date.now(), stale: false };
    }
    const next = { data, fetchedAt: Date.now() };
    mem.set(key, next);
    writeEntry(key, next);
    return { data, fetchedAt: next.fetchedAt, stale: false };
  } catch (e) {
    if (entry) {
      return { data: entry.data, fetchedAt: entry.fetchedAt, stale: true, error: e.message };
    }
    throw e;
  }
}

function invalidate(key) {
  bumpEpoch(key);
  inflight.delete(key);
  mem.delete(key);
  try { fs.unlinkSync(fileOf(key)); } catch {}
}

function invalidateAll() {
  for (const key of [...mem.keys()]) invalidate(key);
  try {
    for (const f of fs.readdirSync(DIR)) {
      if (f.endsWith('.json')) { try { fs.unlinkSync(path.join(DIR, f)); } catch {} }
    }
  } catch {}
}

// 同一资源的并发刷新合并成一次(避免连点刷新起一堆 lark-cli)
const inflight = new Map();
// 失效代数:invalidate 后旧请求的结果可能早于失效,不能写回缓存
const epochs = new Map();
function epochOf(key) { return epochs.get(key) || 0; }
function bumpEpoch(key) { epochs.set(key, epochOf(key) + 1); }

function coalesce(key, fn, { force = false } = {}) {
  const cur = inflight.get(key);
  // force 不能复用更早发起的请求:它拿的可能是失效前的数据
  if (cur && !force) return cur;
  const p = Promise.resolve().then(fn).finally(() => {
    if (inflight.get(key) === p) inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

module.exports = { get, invalidate, invalidatePrefix, invalidateAll, coalesce };

function invalidatePrefix(prefix) {
  for (const key of [...mem.keys()]) if (key.startsWith(prefix)) invalidate(key);
  try {
    for (const f of fs.readdirSync(DIR)) {
      if (f.startsWith(prefix) && f.endsWith('.json')) { try { fs.unlinkSync(path.join(DIR, f)); } catch {} }
    }
  } catch {}
}
