'use strict';
// 给 Workbench 创建的会话打标识:原生会话名统一以 `WB · ` 开头。
// - Codex:通过 app-server thread/name/set 写会话名(TUI 的 resume 选择器读的是 thread/list 的 name)
// - Claude Code:往原生 transcript 追加 custom-title 记录
// 这样不管在 Workbench、终端还是以后别的版本里 resume,一眼能看出是谁建的。

const fs = require('fs');
const store = require('./store');
const claude = require('./agent-transcripts/claude');
const codexRpc = require('./agent-transcripts/codex-rpc');
const log = require('./log');
const { sessionFile } = require('./paths');

const PREFIX = 'WB · ';

function labelFor(name) {
  // 已经带前缀的不要再叠一层(同步/重复打标都安全)
  let cleaned = String(name || '').replace(/\s+/g, ' ').trim();
  while (/^WB\s*·\s*/.test(cleaned)) cleaned = cleaned.replace(/^WB\s*·\s*/, '');
  return `${PREFIX}${cleaned.slice(0, 60) || '会话'}`;
}

// Codex 改名要起 app-server:多个会话同时接入时合并成一次调用
let queue = [];
let flushTimer = null;
function codexBinFor(agent) {
  try {
    const fw = store.loadFramework(agent && agent.framework);
    if (!fw) return 'codex';
    // 用和真实 worker 相同的解析逻辑(resolve_paths),否则 App 启动时 PATH 里找不到 codex
    const { resolveBinary } = require('./providers/claude-code');
    return resolveBinary(fw) || 'codex';
  } catch { return 'codex'; }
}
function enqueueCodex(threadId, name, bin = 'codex') {
  queue.push({ threadId, name, bin });
  scheduleFlush(800);
}
function scheduleFlush(delay) {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushCodex().catch((e) => log.warn(`[label] codex 改名失败: ${e.message}`));
  }, delay);
}

async function flushCodex() {
  const items = queue;
  queue = [];
  if (!items.length) return;
  const rpc = codexRpc.spawnAppServer({ bin: items[0].bin, cwd: process.env.HOME });
  try {
    await rpc.initialize();
    for (const it of items) {
      try {
        await rpc.call('thread/name/set', { threadId: it.threadId, name: it.name });
      } catch (e) {
        // worker 正在跑这个 thread 时可能拒绝,5 秒后再试一次
        if ((it.tries || 0) < 2) {
          queue.push({ ...it, tries: (it.tries || 0) + 1 });
          scheduleFlush(5000);
        } else {
          log.warn(`[label] thread/name/set ${it.threadId} 失败: ${e.message}`);
        }
      }
    }
  } finally {
    rpc.close();
  }
}

function isCodex(framework) {
  const name = framework && framework.name ? framework.name : framework;
  return String(name || '') === 'codex';
}

// 异步、尽力而为:失败不影响会话本身。
function labelSessionAsync(sessionId) {
  let session = null;
  let name = '';
  try { session = store.loadTalkSession(sessionId); } catch { session = null; }
  if (session) {
    name = session.name;
  } else {
    // 任务会话也打标:任务面板里跑的 TUI 会话同样会出现在 resume 列表里
    try {
      for (const task of store.listTasks()) {
        try { if (!fs.existsSync(sessionFile(task.id, sessionId))) continue; } catch { continue; }
        const full = store.loadSession(task.id, sessionId);
        if (full) {
          session = full;
          name = `${task.title || '任务'} · ${full.role || String(sessionId).slice(-4)}`;
          break;
        }
      }
    } catch {}
  }
  if (!session || !session.agent_session_id) return;
  const agent = store.loadAgent(session.worker);
  if (!agent) return;
  if (agent.remote) return;   // 原生会话在别的机器上,本地改不了
  const label = labelFor(name);
  if (isCodex(agent.framework)) {
    enqueueCodex(session.agent_session_id, label, codexBinFor(agent));
    return;
  }
  try {
    const file = claude.findSessionFile(session.agent_session_id);
    if (file) claude.renameOffline(file, session.agent_session_id, label);
  } catch (e) {
    log.warn(`[label] claude 改名失败 ${sessionId}: ${e.message}`);
  }
}

// 启动时回填:把所有已绑定原生会话的本地会话都标上 WB(幂等,名字相同就不动)
async function labelAllExisting({ dryRun = false } = {}) {
  const entries = [];
  for (const t of store.listTalkSessions()) {
    if (!t || t.deleted || !t.agent_session_id) continue;
    entries.push({ sid: t.id, worker: t.worker, nativeId: t.agent_session_id, name: t.name });
  }
  try {
    for (const task of store.listTasks()) {
      for (const s of store.listSessions(task.id)) {
        if (!s || !s.agent_session_id) continue;
        entries.push({
          sid: s.id,
          worker: s.worker,
          nativeId: s.agent_session_id,
          name: `${task.title || '任务'} · ${s.role || String(s.id).slice(-4)}`,
        });
      }
    }
  } catch {}
  const out = { total: entries.length, named: 0, skipped: 0 };
  const codexItems = [];
  for (const e of entries) {
    const agent = store.loadAgent(e.worker);
    if (!agent || agent.remote) { out.skipped++; continue; }
    const name = labelFor(e.name);
    if (isCodex(agent.framework)) {
      codexItems.push({ threadId: e.nativeId, name, bin: codexBinFor(agent) });
    } else {
      try {
        const file = claude.findSessionFile(e.nativeId);
        if (!file) { out.skipped++; continue; }
        const current = claude.readName(file);
        if (current !== name && !dryRun) claude.renameOffline(file, e.nativeId, name);
      } catch { out.skipped++; continue; }
    }
    out.named++;
  }
  if (codexItems.length && !dryRun) {
    const rpc = codexRpc.spawnAppServer({ bin: (codexItems[0] && codexItems[0].bin) || 'codex', cwd: process.env.HOME });
    try {
      await rpc.initialize();
      for (const it of codexItems) {
        try { await rpc.call('thread/name/set', { threadId: it.threadId, name: it.name }); }
        catch (e) { log.warn(`[label] 回填 ${it.threadId} 失败: ${e.message}`); }
      }
    } finally { rpc.close(); }
  }
  return out;
}

// 测试/退出前确保队列写完
async function flush() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  await flushCodex();
}

module.exports = { PREFIX, labelFor, labelSessionAsync, labelAllExisting, flush };
