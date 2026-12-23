'use strict';
// 远端 lan-agent 的 Workbench 核心宿主。
// 复用 Workbench v4.5.21 的 lib：store / actions / supervisor / transcripts / terminal。
// 不启动 daemon 的 GUI、任务、待办、日历、语音桥等本机产品模块。
//
// 注意：AW_HOME 必须在 require('../lib/paths') 之前设置。

const fs = require('fs');
const path = require('path');

function ensureSeed(dir, seedDir, log) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const existing = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    if (existing.length > 0) return;
    if (!fs.existsSync(seedDir)) return;
    for (const f of fs.readdirSync(seedDir)) {
      const src = path.join(seedDir, f);
      const dst = path.join(dir, f);
      if (fs.existsSync(dst)) continue;
      fs.copyFileSync(src, dst);
      log && log.info(`[core] 初始化 ${dst}`);
    }
  } catch (e) {
    log && log.warn(`[core] 初始化 ${dir} 失败: ${e.message}`);
  }
}

function createCore({ dataDir, seedDir, log } = {}) {
  if (!dataDir) throw new Error('dataDir 必填');
  process.env.AW_HOME = dataDir;

  const P = require('../lib/paths');
  P.ensureDirs();
  if (seedDir) {
    ensureSeed(P.dirs.frameworks, path.join(seedDir, 'frameworks'), log);
    ensureSeed(P.dirs.agents, path.join(seedDir, 'agents'), log);
  }

  const store = require('../lib/store');
  const actions = require('../lib/actions');
  const { shared } = require('../lib/events');
  const { WorkerSupervisor } = require('../lib/supervisor');
  const transcripts = require('../lib/agent-transcripts');
  const nativeSessions = require('../lib/native-sessions');
  const terminalSession = require('../lib/terminal-session');
  const terminalRuntime = require('../lib/terminal-runtime');
  const terminalWs = require('../lib/terminal-ws');
  const sessionLabels = require('../lib/session-labels');
  const { runCommand } = require('../lib/chat-commands');

  const events = shared();
  for (const w of events.load()) log && log.warn(`[core] ${w}`);
  const supervisor = new WorkerSupervisor({ events });

  return {
    P,
    store,
    actions,
    events,
    supervisor,
    transcripts,
    nativeSessions,
    terminalSession,
    terminalRuntime,
    terminalWs,
    sessionLabels,
    runCommand,
  };
}

module.exports = { createCore };
