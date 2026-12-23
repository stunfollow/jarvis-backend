#!/usr/bin/env node
'use strict';
// aw-lan-agent:跑在远端 host 的薄代理,把 prompt 转发给本机 CC/Codex,把事件以 SSE 流回控制器。
// - 注册到控制器(dial-out,穿透 NAT)
// - 暴露 POST /prompt 给控制器调用,返回 SSE 流(每条 data: 是控制器 event 格式)
// - 心跳每 10s 一次,>30s 无心跳控制器会标 offline
// - 不在进程里持有历史;长会话复用同 sessionId → 进程内维护 sessionId → worker 句柄
// - SIGTERM 优雅关闭:停止接收新 prompt,等待活跃 worker 退出或超时

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

// 配置来源优先级:命令行参数 > 脚本同目录 config.json > ~/.myagents/lan-agent-config.json > 默认值
// 这样 GUI 生成的 "node aw-lan-agent.js --controller ... --token ... --name ... --port ..." 能直接跑
function parseArgv() {
  const out = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : '';
    out[key] = val;
    if (val) i++;
  }
  return out;
}
function expandHome(p) {
  return String(p).replace(/^~(?=$|\/)/, os.homedir());
}
function configPath(cli) {
  if (cli.config) return path.resolve(expandHome(cli.config));
  if (process.env.AW_LAN_AGENT_CONFIG) return path.resolve(expandHome(process.env.AW_LAN_AGENT_CONFIG));
  const local = path.join(__dirname, 'config.json');
  if (fs.existsSync(local)) return local;
  return path.join(os.homedir(), '.myagents', 'lan-agent-config.json');
}
function loadConfig() {
  const cli = parseArgv();
  const filePath = configPath(cli);
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {}
  const merged = { ...file };
  // 命令行参数覆盖
  if (cli.controller) merged.controller_url = cli.controller;
  if (cli.token) merged.controller_token = cli.token;
  if (cli.name) merged.this_host_id = cli.name;
  if (cli.agent_id) merged.this_host_id = cli.agent_id;
  if (cli.display_name) merged.display_name = cli.display_name;
  if (cli.port) merged.listen_port = Number(cli.port);
  if (cli.bind) merged.bind = cli.bind;
  if (cli.advertise_url) merged.advertise_url = cli.advertise_url;
  if (cli.framework) merged.framework = cli.framework;
  if (cli.cwd) merged.agent_cwd = cli.cwd;
  // 兼容旧配置里的 agent_id / 只有 display_name 的情况
  if (!merged.this_host_id) merged.this_host_id = merged.agent_id || merged.display_name || os.hostname();
  if (!merged.display_name) merged.display_name = merged.this_host_id;
  if (!merged.agent_cwd) merged.agent_cwd = os.homedir();
  // controller 可选：没有就只做手机 Hub（本机 hub 模式），不注册、不发心跳
  if (!merged.controller_url || !merged.controller_token) {
    console.warn('[lan-agent] 未配置 controller_url / controller_token：按手机 Hub 模式启动，不注册控制器');
  }
  return merged;
}

const CONFIG = loadConfig();
const PORT = Number(CONFIG.listen_port || 8789);
const BIND = CONFIG.bind || '0.0.0.0';

// Workbench 核心的数据目录：默认 ~/.jarvis-lan，可用 config.data_dir / AW_HOME 覆盖。
// 必须在 require('../lib/log') 和 core-host 之前设置。
const DATA_DIR = expandHome(CONFIG.data_dir || process.env.AW_HOME || path.join(os.homedir(), '.jarvis-lan'));
process.env.AW_HOME = DATA_DIR;
const log = require('../lib/log');
const { createCore } = require('../lan/core-host');
const { createPhoneApi } = require('../lan/phone-api');
const core = createCore({
  dataDir: DATA_DIR,
  seedDir: path.join(__dirname, '..', 'seed'),
  log,
});
const phoneApi = createPhoneApi({
  core,
  config: {
    phone_token: CONFIG.phone_token,
    phone_home: CONFIG.phone_home ? expandHome(CONFIG.phone_home) : '',
    default_agent_id: CONFIG.default_agent_id,
  },
  log,
});
core.P.ensureDirs();

const IDLE_TIMEOUT_MS = Math.max(60 * 1000, Number(CONFIG.idle_timeout_ms) || 30 * 60 * 1000);
const DAILY_CLEANUP_HOUR = Number.isInteger(CONFIG.daily_cleanup_hour) ? CONFIG.daily_cleanup_hour : 5;
const DAILY_CLEANUP_MINUTE = Number.isInteger(CONFIG.daily_cleanup_minute) ? CONFIG.daily_cleanup_minute : 0;
const LOG_DIR = process.env.AW_LAN_AGENT_LOG_DIR || path.join(DATA_DIR, 'logs');
const REGISTRY_FILE = path.join(LOG_DIR, 'workers.json');
const SESSION_STATE_FILE = path.join(LOG_DIR, 'sessions.json');
const AGENT_LOCK = path.join(LOG_DIR, 'agent.pid');

// session_id → { claudeSessionId, threadId, updatedAt }
// worker 被空闲清理后，下一轮仍能 --resume，不丢上下文。落盘以便 agent 重启后也能续上。
let sessionState = {};
try {
  const raw = JSON.parse(fs.readFileSync(SESSION_STATE_FILE, 'utf8'));
  const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
  for (const [k, v] of Object.entries(raw || {})) {
    if (v && (!v.updatedAt || v.updatedAt >= cutoff)) sessionState[k] = v;
  }
} catch {}
function touchSessionState(sessionId, patch) {
  const cur = sessionState[sessionId] || {};
  sessionState[sessionId] = { ...cur, ...patch, updatedAt: Date.now() };
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const tmp = `${SESSION_STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(sessionState));
    fs.renameSync(tmp, SESSION_STATE_FILE);
  } catch (e) {
    log.warn(`[lan-agent] 写会话状态失败: ${e.message}`);
  }
}

// 进程内 worker 表:sessionId -> { proc, framework, cwd, lastActivity, turnActive, ... }
const workers = new Map();

// ── worker 进程注册表(用于父进程被强杀后,下次启动清理遗留进程)──
function readRegistry() {
  try {
    const data = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}
function writeRegistry() {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const arr = [...workers.values()].filter((e) => e.proc && e.proc.pid).map((e) => ({
      pid: e.proc.pid,
      session_id: e.sessionId,
      framework: e.frameworkName,
      cwd: e.cwd,
      bin: e.bin,
      started_at: new Date(e.startedAt).toISOString(),
      lstart: e.lstart,
    }));
    const tmp = `${REGISTRY_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(arr, null, 2));
    fs.renameSync(tmp, REGISTRY_FILE);
  } catch (e) {
    log.warn(`[lan-agent] 写 worker 注册表失败: ${e.message}`);
  }
}
function psField(pid, field) {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', `${field}=`], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function killProcessGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    try { process.kill(pid, signal); } catch {}
  }
}

// 同一份安装目录只允许一个实例。否则第二个实例启动时会把第一个实例的 worker 当孤儿杀掉。
function acquireAgentLock() {
  try {
    const pid = Number(fs.readFileSync(AGENT_LOCK, 'utf8').trim());
    if (pid && pid !== process.pid && isAlive(pid) && psField(pid, 'command').includes('aw-lan-agent.js')) {
      console.error(`[lan-agent] 已有实例在运行 (pid=${pid}),拒绝重复启动`);
      process.exit(3);
    }
  } catch {}
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.writeFileSync(AGENT_LOCK, String(process.pid));
  } catch (e) {
    log.warn(`[lan-agent] 写 pid 文件失败: ${e.message}`);
  }
}
function releaseAgentLock() {
  try {
    if (Number(fs.readFileSync(AGENT_LOCK, 'utf8').trim()) === process.pid) fs.unlinkSync(AGENT_LOCK);
  } catch {}
}
process.on('exit', releaseAgentLock);

// 启动时清理上次遗留的 worker:注册表里有、进程还活着、命令行和启动时间都对得上才杀
function cleanupOrphans() {
  const records = readRegistry();
  let killed = 0;
  for (const r of records) {
    const pid = Number(r.pid);
    if (!pid || !isAlive(pid)) continue;
    const cmd = psField(pid, 'command');
    const binBase = r.bin ? path.basename(r.bin) : '';
    // 命令行不含原 worker 二进制 → PID 已被系统复用,不动
    if (!binBase || !cmd.includes(binBase)) {
      log.warn(`[lan-agent] 注册表 pid=${pid} 已被复用,跳过清理`);
      continue;
    }
    // 启动时间不一致 → 同样是 PID 复用
    if (r.lstart && psField(pid, 'lstart') !== r.lstart) {
      log.warn(`[lan-agent] 注册表 pid=${pid} 启动时间不匹配,跳过清理`);
      continue;
    }
    log.info(`[lan-agent] 清理遗留 worker session=${r.session_id} pid=${pid} (${r.framework || '?'})`);
    killProcessGroup(pid, 'SIGTERM');
    const t = setTimeout(() => killProcessGroup(pid, 'SIGKILL'), 5000);
    t.unref?.();
    killed++;
  }
  if (killed) log.info(`[lan-agent] 已清理 ${killed} 个遗留 worker`);
  writeRegistry();
  return killed;
}

function touchWorker(sessionId) {
  const e = workers.get(sessionId);
  if (e) e.lastActivity = Date.now();
}

function killWorker(entry, reason) {
  if (!entry || entry.killing || !entry.proc || !entry.proc.pid) return;
  entry.killing = true;
  const pid = entry.proc.pid;
  const idleSec = Math.round((Date.now() - entry.lastActivity) / 1000);
  log.info(`[lan-agent] 清理 worker session=${entry.sessionId} pid=${pid} framework=${entry.frameworkName} 空闲=${idleSec}s 原因=${reason}`);
  killProcessGroup(pid, 'SIGTERM');
  const t = setTimeout(() => killProcessGroup(pid, 'SIGKILL'), 5000);
  t.unref?.();
}

// aggressive=true: 只杀不在回合中的(每日兜底/手动清理);false: 空闲超过 30 分钟才杀
function cleanupWorkers({ reason, aggressive = false }) {
  const now = Date.now();
  const killed = [];
  const kept = [];
  for (const [sid, entry] of workers) {
    if (entry.killing) continue;
    const idleMs = now - entry.lastActivity;
    const inactive = !entry.turnActive;
    const due = aggressive ? inactive : (inactive && idleMs >= IDLE_TIMEOUT_MS);
    if (due) {
      killWorker(entry, `${reason}(空闲 ${Math.round(idleMs / 1000)}s)`);
      killed.push(sid);
    } else {
      kept.push({ session_id: sid, turn_active: !!entry.turnActive, idle_seconds: Math.round(idleMs / 1000) });
    }
  }
  if (killed.length) log.info(`[lan-agent] ${reason}:清理 ${killed.length} 个,保留 ${kept.length} 个`);
  return { killed, kept };
}

// 从 framework 解析 worker 二进制:优先 resolve_paths 里的完整路径(远端 PATH 可能不含 claude),
// 找不到再用 command 命令名(spawn 时靠 PATH)。command 也可能带路径。
function resolveBinary(fw) {
  if (!fw || !fw.worker_binary) return null;
  const cmd = fw.worker_binary.command;
  const paths = fw.worker_binary.resolve_paths || [];
  // 1) resolve_paths 里的存在项
  for (const p of paths) {
    try {
      const expanded = String(p).replace(/^~/, os.homedir());
      if (fs.existsSync(expanded)) return expanded;
    } catch {}
  }
  // 2) command 本身就是完整路径且存在
  if (cmd && cmd.includes('/')) {
    const expanded = String(cmd).replace(/^~/, os.homedir());
    if (fs.existsSync(expanded)) return expanded;
  }
  // 3) 退化为命令名(靠 PATH)
  return cmd || null;
}

// 判断是否 Codex:不能只看 delegation_role(新版 seed codex.json 是 persistent),
// 否则会把 codex 当 Claude 拼参数,传 --effort/--permission-mode 直接启动失败。
function isCodexFramework(framework) {
  if (!framework) return false;
  return /codex/i.test(String(framework.name || ''))
    || framework.worker === 'codex-appserver'
    || framework.delegation_role === 'one_shot';
}

// 起一个 CC/Codex 进程并把 stdout JSONL 流式回写到 SSE res
// resumeThreadId:codex 长会话时传上一轮的 thread_id,用 `codex exec resume <id>` 保持上下文
function spawnWorker({ framework, cwd, initialText, effort, mode, claudeSessionId, resumeThreadId, sseRes, sessionLog, onThreadStart }) {
  const isCodex = isCodexFramework(framework);
  // codex exec 是非交互的:manual 模式下它不会问,而是自己默默提权(实测 approval_policy=on-request
  // 会把联网命令直接跑到沙箱外)。要真正的「逐条审批」只能走 app-server 的 JSON-RPC 请求通道。
  if (isCodex && mode === 'manual') {
    return spawnCodexAppServer({ framework, cwd, initialText, effort, resumeThreadId: resumeThreadId || (sessionState[sessionLog] || {}).threadId || null, sseRes, sessionLog, onThreadStart });
  }
  // 优先用控制器给的 id，其次用本地记住的（worker 被回收/agent 重启后仍能续上下文）
  const saved = sessionState[sessionLog] || {};
  const effectiveClaudeSessionId = claudeSessionId || saved.claudeSessionId || null;
  const effectiveResumeThreadId = resumeThreadId || saved.threadId || null;
  const baseArgs = (framework.spawn && framework.spawn.args) || [];
  // 占位符替换
  const ctx = {
    AW_AGENT_NAME: CONFIG.this_host_id,
    AW_CWD: cwd,
    AW_SESSION_ID: sessionLog,
    AW_EFFORT: effort || 'medium',
  };
  // 占位符替换后移除 --mcp-config 及它的值:远端机器没有本机的 mcp-config.json,
  // 该参数会让 claude 启动失败(MCP config file not found)。远端 agent 不需要本机 MCP。
  let args = baseArgs.map((a) => String(a).replace(/\$\{AW_([A-Z_]+)\}/g, (_, n) => ctx[`AW_${n}`] || ''));
  args = args.filter((a) => !a.startsWith('--mcp-config'));
  // --strict-mcp-config 在没有 mcp-config 时会报错,一并移除
  args = args.filter((a) => !a.startsWith('--strict-mcp-config'));
  // 顺带过滤掉孤立的值(如果 --mcp-config 的值没被上面的 filter 吃掉,残留的路径字符串)
  args = args.filter((a) => !String(a).includes('mcp-config.json'));
  if (isCodex) {
    // codex 长会话:第二问起用 `codex exec resume <thread_id>`,保持上下文
    // 不能用 stdin 复用(codex exec 在 stdin end 后退出进程,复用已死进程会卡住)
    if (effectiveResumeThreadId) {
      // 显式构造 resume 参数(不依赖过滤,避免漏 --cd 值/残留占位符)
      // codex exec resume 不支持 --cd,用 cwd 目录代替;保留 --json/--skip-git-repo-check/--ephemeral
      args = ['exec', 'resume', effectiveResumeThreadId, '--skip-git-repo-check', '--ephemeral', '--json'];
      if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
      if (mode === 'full') {
        // YOLO:不进沙箱、不问
        if (!args.includes('approval_policy=')) args.push('-c', 'approval_policy="never"');
        if (!args.includes('--dangerously-bypass-approvals-and-sandbox')) args.push('--dangerously-bypass-approvals-and-sandbox');
      } else if (mode === 'auto') {
        if (!args.includes('approval_policy=')) args.push('-c', 'approval_policy="never"');
        // 自动:工作区沙箱 + 放开联网
        args.push('-c', 'sandbox_workspace_write.network_access=true');
      } else {
        // manual:保留 sandbox 语义(用 -c sandbox_mode)
        args.push('-c', 'sandbox_mode="workspace-write"');
      }
      // stdin 用 '-' 传 prompt
      if (!args.includes('-')) args.push('-');
    } else {
      if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
      if (mode === 'full') {
        // YOLO:保留 base args 里的 bypass,并显式关审批
        if (!args.includes('approval_policy=')) args.push('-c', 'approval_policy="never"');
      } else if (mode === 'auto') {
        // codex exec 的 approval_policy 用 -c 配置(全版本通用)。不能用 --approve-for-me:
        // 某些 codex 版本不认该 flag → exit_2 usage error。这里统一用 -c approval_policy="never"。
        if (!args.includes('approval_policy=')) args.push('-c', 'approval_policy="never"');
        // 自动:工作区沙箱 + 放开联网
        args.push('-c', 'sandbox_workspace_write.network_access=true');
        const bi = args.indexOf('--dangerously-bypass-approvals-and-sandbox');
        if (bi !== -1) args.splice(bi, 1);
      } else {
        // manual:保留 --sandbox,去掉 bypass
        const bi = args.indexOf('--dangerously-bypass-approvals-and-sandbox');
        if (bi !== -1) args.splice(bi, 1);
      }
      if (!args.includes('-')) args.push('-');
    }
  } else {
    if (effort && !args.includes('--effort')) args.push('--effort', effort);
    // base args 里已经带了 --permission-mode bypassPermissions:手动模式要就地改值,不能只 push
    // Claude Code 2.1 起合法值是 manual / auto / bypassPermissions,旧的 "default" 会被自动放行
    const pmIdx = args.indexOf('--permission-mode');
    if (pmIdx !== -1) args[pmIdx + 1] = mode === 'manual' ? 'manual' : 'bypassPermissions';
    else args.push('--permission-mode', mode === 'manual' ? 'manual' : 'bypassPermissions');
    // 手动模式:工具授权走 stdio control_request,由远端这里转成 approval 事件回控制器。
    // 不挂这个 flag 的话 -p 模式会静默自动拒绝。
    if (mode === 'manual' && !args.includes('--permission-prompt-tool')) args.push('--permission-prompt-tool', 'stdio');
    // 完全权限(YOLO):跳过所有权限检查
    if (mode === 'full' && !args.includes('--dangerously-skip-permissions')) args.push('--dangerously-skip-permissions');
  }
  if (!isCodex && effectiveClaudeSessionId && !args.includes('--resume')) {
    args.push('--resume', effectiveClaudeSessionId);
  }
  const bin = resolveBinary(framework);
  if (!bin) throw new Error(`framework 缺少 worker_binary.command: ${framework.name}`);
  // 补全 spawn 时的 PATH:远端 launchd/手动启动的 PATH 可能不含 claude/codex 安装目录
  const PATH_EXTRA = [
    '/usr/local/bin', '/usr/local/sbin', '/opt/homebrew/bin', '/opt/homebrew/sbin',
    `${os.homedir()}/.local/bin`, `${os.homedir()}/.npm-global/bin`,
    '/usr/bin', '/bin', '/usr/sbin', '/sbin',
  ];
  const env = { ...process.env, PATH: [...new Set([...(process.env.PATH || '').split(':').filter(Boolean), ...PATH_EXTRA])].join(':') };
  log.info(`[lan-agent] spawn ${bin} ${JSON.stringify(args)} cwd=${cwd}`);
  const proc = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  let buffer = '';
  let closed = false;
  // 流式回写:把 stdout 每行 JSON 直接包成 SSE data: 推到控制器
  const writeEvent = (obj) => {
    if (closed) return;
    touchWorker(sessionLog);
    try { sseRes.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { closed = true; }
  };
  // 等控制器那边「允许/拒绝」的工具授权:request_id → { input, tool }
  const pendingApprovals = new Map();
  proc.pendingApprovals = pendingApprovals;
  const replyControl = (requestId, response) => {
    try {
      proc.stdin.write(JSON.stringify({
        type: 'control_response',
        response: { subtype: 'success', request_id: requestId, response },
      }) + '\n');
      return true;
    } catch { return false; }
  };
  proc.replyApproval = (requestId, decision) => {
    const p = pendingApprovals.get(requestId);
    if (!p) return false;
    pendingApprovals.delete(requestId);
    if (decision === 'accept' || decision === 'acceptForSession') {
      return replyControl(requestId, { behavior: 'allow', updatedInput: p.input });
    }
    return replyControl(requestId, { behavior: 'deny', message: '用户在 WorkBench 里拒绝了这次操作' });
  };
  proc.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      // Claude 手动模式:工具授权请求 → 转成 approval_requested 事件回控制器,等用户决定
      if (ev.type === 'control_request') {
        const req = ev.request || {};
        const requestId = ev.request_id;
        if (!requestId) continue;
        if (req.subtype !== 'can_use_tool') {
          replyControl(requestId, { subtype: 'error', error: `不支持的 control_request: ${req.subtype}` });
          continue;
        }
        const tool = req.tool_name || 'tool';
        const input = req.input || {};
        let kind = 'tool';
        let summary = tool;
        if (tool === 'Bash') { kind = 'command'; summary = input.command || '(空命令)'; }
        else if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) { kind = 'file'; summary = input.file_path || input.notebook_path || `修改文件(${tool})`; }
        pendingApprovals.set(requestId, { input, tool });
        writeEvent({
          kind: 'approval_requested',
          actor: CONFIG.this_host_id,
          target: sessionLog,
          payload: {
            id: `${sessionLog}:${requestId}`,
            requestId,
            sessionId: sessionLog,
            kind,
            summary,
            command: input.command || null,
            cwd: input.cwd || cwd,
            reason: req.description || req.decision_reason || null,
            startedAtMs: Date.now(),
          },
          ts: new Date().toISOString(),
        });
        continue;
      }
      // 记住会话 id:worker 被回收后下一轮还能 --resume
      if (ev.type === 'system' && ev.subtype === 'init' && ev.session_id) {
        touchSessionState(sessionLog, { claudeSessionId: ev.session_id });
      }
      // codex 长会话:捕获 thread.started 的 thread_id,下一轮用 `codex exec resume` 续上下文
      if (ev.type === 'thread.started' && ev.thread_id) {
        touchSessionState(sessionLog, { threadId: ev.thread_id });
        if (onThreadStart) onThreadStart(ev.thread_id);
      }
      // 把 CC/Codex 原生事件包成控制器的 event 格式(kind/actor/target/payload/ts)
      const mapped = mapToControllerEvent(ev, sessionLog);
      if (mapped) {
        writeEvent(mapped);
        // 回合结束/出错 → 允许空闲清理(用户可能只是关掉了对话窗口)
        if (mapped.kind === 'chat_finished' || mapped.kind === 'remote_error' || mapped.kind === 'worker_settled') {
          const e = workers.get(sessionLog);
          if (e) { e.turnActive = false; e.lastActivity = Date.now(); }
        }
      }
    }
  });
  // 捕获 stderr 尾部(启动失败的报错),随 exit 事件回传,方便控制器侧定位
  let stderrTail = '';
  proc.stderr.on('data', (c) => {
    const s = c.toString();
    stderrTail = (stderrTail + s).slice(-500);
    log.warn(`[lan-agent] stderr: ${s.trim()}`);
  });
  proc.on('error', (e) => writeEvent({ kind: 'remote_error', actor: CONFIG.this_host_id, target: sessionLog, payload: { message: e.message }, ts: new Date().toISOString() }));
  proc.on('exit', (code, signal) => {
    const reason = code === 0 ? 'success' : (signal ? `signal_${signal}` : `exit_${code}`);
    // 非 0 退出时把 stderr 摘要带回,方便判断失败原因(如 claude 不在 PATH / cwd 不存在)
    const payload = { reason, code, signal, remote: true };
    if (code !== 0 && stderrTail.trim()) payload.error = stderrTail.trim().split('\n').slice(-3).join(' | ');
    writeEvent({ kind: 'worker_settled', actor: CONFIG.this_host_id, target: sessionLog, payload, ts: new Date().toISOString() });
    // 进程退出时还没答的授权请求一律作废,别让控制器/界面挂着一个永远点不掉的卡片
    for (const requestId of pendingApprovals.keys()) {
      writeEvent({
        kind: 'approval_resolved',
        actor: CONFIG.this_host_id,
        target: sessionLog,
        payload: { id: `${sessionLog}:${requestId}`, decision: 'expired', reason: 'worker_exit' },
        ts: new Date().toISOString(),
      });
    }
    pendingApprovals.clear();
    if (!closed) { try { sseRes.end(); } catch {} closed = true; }
    // 只有当前 session 仍指向这个进程时才删(避免旧进程退出把新进程的记录删掉)
    const cur = workers.get(sessionLog);
    if (cur && cur.proc === proc) {
      workers.delete(sessionLog);
      writeRegistry();
    }
  });
  // 写首条消息
  if (initialText) {
    setTimeout(() => {
      try {
        if (isCodex) { proc.stdin.write(initialText); proc.stdin.end(); }
        else { proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: initialText }] } }) + '\n'); }
      } catch (e) { log.warn(`[lan-agent] 写 initialText 失败: ${e.message}`); }
    }, 300);
  }
  return proc;
}

// 远端 Codex 手动模式:codex app-server + JSON-RPC,审批走 server request → 控制器 → 回 response。
// 事件格式对齐 exec --json 里我们用到的那几种(item/started、item/completed、turn/completed)。
function spawnCodexAppServer({ framework, cwd, initialText, effort, resumeThreadId, sseRes, sessionLog, onThreadStart }) {
  const bin = resolveBinary(framework);
  if (!bin) throw new Error(`framework 缺少 worker_binary.command: ${framework.name}`);
  const PATH_EXTRA = [
    '/usr/local/bin', '/usr/local/sbin', '/opt/homebrew/bin', '/opt/homebrew/sbin',
    `${os.homedir()}/.local/bin`, `${os.homedir()}/.npm-global/bin`,
    '/usr/bin', '/bin', '/usr/sbin', '/sbin',
  ];
  const env = { ...process.env, PATH: [...new Set([...(process.env.PATH || '').split(':').filter(Boolean), ...PATH_EXTRA])].join(':') };
  log.info(`[lan-agent] spawn ${bin} app-server cwd=${cwd} resume=${resumeThreadId || '-'}`);
  // 远端 ~/.codex/config.toml 可能写了 approval_policy=never / danger-full-access,
  // 会盖过 thread/start 的参数(实测:手动模式照样不问、直接全盘跑)。这里用 -c 强制覆盖。
  const proc = spawn(bin, ['app-server',
    '-c', 'approval_policy="on-request"',
    '-c', 'sandbox_mode="workspace-write"',
    '-c', 'approvals_reviewer="user"',
  ], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  let closed = false;
  const writeEvent = (obj) => {
    if (closed) return;
    touchWorker(sessionLog);
    try { sseRes.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { closed = true; }
  };
  const send = (obj) => { try { proc.stdin.write(JSON.stringify(obj) + '\n'); } catch {} };
  let nextId = 1;
  const calls = new Map();
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    calls.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
    setTimeout(() => { if (calls.has(id)) { calls.delete(id); reject(new Error(`${method} 超时`)); } }, 60000);
  });
  const pending = new Map();          // String(JSON-RPC id) → { id, kind, params }
  const pendingApprovals = new Map(); // 与 claude 路径同一接口:request_id → 任意值
  proc.pendingApprovals = pendingApprovals;
  proc.replyApproval = (requestId, decision) => {
    const key = String(requestId);
    const p = pending.get(key);
    if (!p) return false;
    pending.delete(key);
    pendingApprovals.delete(key);
    const accept = decision === 'accept' || decision === 'acceptForSession';
    let result;
    if (p.kind === 'permissions') {
      const perms = p.params.permissions || {};
      result = accept ? { permissions: perms, scope: 'turn' } : { permissions: { fileSystem: null, network: null }, scope: 'turn' };
    } else {
      result = { decision: accept ? 'accept' : 'decline' };
    }
    send({ jsonrpc: '2.0', id: p.id, result });
    return true;
  };
  let threadId = resumeThreadId || null;
  const onApprovalServerRequest = (msg) => {
    const method = String(msg.method || '');
    const params = msg.params || {};
    let kind = null;
    let summary = '';
    if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
      kind = 'command';
      const cmd = Array.isArray(params.command) ? params.command.join(' ') : (params.command || '');
      summary = cmd || '(空命令)';
    } else if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
      kind = 'file';
      const files = params.fileChanges ? Object.keys(params.fileChanges) : [];
      summary = params.reason || (files.length ? `修改 ${files.slice(0, 3).join(', ')}${files.length > 3 ? ' 等' : ''}` : '修改文件');
    } else if (method === 'item/permissions/requestApproval') {
      kind = 'permissions';
      summary = params.reason || '申请额外权限(沙箱/网络)';
    } else {
      return false;
    }
    const key = String(msg.id);
    pending.set(key, { id: msg.id, kind, params });
    pendingApprovals.set(key, true);
    writeEvent({
      kind: 'approval_requested',
      actor: CONFIG.this_host_id,
      target: sessionLog,
      payload: {
        id: `${sessionLog}:${key}`,
        requestId: key,
        sessionId: sessionLog,
        kind,
        summary,
        command: params.command || null,
        cwd: params.cwd || cwd,
        reason: params.reason || null,
        startedAtMs: params.startedAtMs || Date.now(),
      },
      ts: new Date().toISOString(),
    });
    return true;
  };
  const handleNotification = (method, params) => {
    const p = params || {};
    if (method === 'item/started') {
      const item = p.item || {};
      if (item.type === 'commandExecution') {
        writeEvent({ kind: 'chat_message', actor: sessionLog, target: sessionLog, payload: { role: 'assistant', content: '', tools: [{ name: 'Bash', input: { command: item.command || '' }, id: item.id }] }, ts: new Date().toISOString() });
      } else if (item.type === 'mcpToolCall') {
        writeEvent({ kind: 'chat_message', actor: sessionLog, target: sessionLog, payload: { role: 'assistant', content: '', tools: [{ name: item.tool || item.name || 'MCP', input: item.arguments || item.input || {}, id: item.id }] }, ts: new Date().toISOString() });
      }
    } else if (method === 'item/completed') {
      const item = p.item || {};
      if (item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) {
        writeEvent({ kind: 'chat_message', actor: sessionLog, target: sessionLog, payload: { role: 'assistant', content: item.text }, ts: new Date().toISOString() });
      }
    } else if (method === 'turn/completed') {
      writeEvent({ kind: 'chat_finished', actor: sessionLog, target: sessionLog, payload: { status: 'finished', trigger: 'turn_completed' }, ts: new Date().toISOString() });
    } else if (method === 'error') {
      writeEvent({ kind: 'remote_error', actor: CONFIG.this_host_id, target: sessionLog, payload: { message: p.message || JSON.stringify(p) }, ts: new Date().toISOString() });
    }
  };
  let buffer = '';
  proc.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      // 响应
      if (msg.id != null && !msg.method && calls.has(msg.id)) {
        const { resolve, reject } = calls.get(msg.id);
        calls.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message || JSON.stringify(msg.error))) : resolve(msg.result);
        continue;
      }
      // 服务端请求(带 method + id)
      if (msg.method && msg.id != null) {
        if (!onApprovalServerRequest(msg)) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unsupported server request' } });
        }
        continue;
      }
      if (msg.method) handleNotification(msg.method, msg.params);
    }
  });
  let stderrTail = '';
  proc.stderr.on('data', (c) => {
    const s = c.toString();
    stderrTail = (stderrTail + s).slice(-500);
    log.warn(`[lan-agent] codex stderr: ${s.trim()}`);
  });
  proc.on('error', (e) => writeEvent({ kind: 'remote_error', actor: CONFIG.this_host_id, target: sessionLog, payload: { message: e.message }, ts: new Date().toISOString() }));
  proc.on('exit', (code, signal) => {
    const reason = code === 0 ? 'success' : (signal ? `signal_${signal}` : `exit_${code}`);
    const payload = { reason, code, signal, remote: true };
    if (code !== 0 && stderrTail.trim()) payload.error = stderrTail.trim().split('\n').slice(-3).join(' | ');
    writeEvent({ kind: 'worker_settled', actor: CONFIG.this_host_id, target: sessionLog, payload, ts: new Date().toISOString() });
    for (const key of pendingApprovals.keys()) {
      writeEvent({ kind: 'approval_resolved', actor: CONFIG.this_host_id, target: sessionLog, payload: { id: `${sessionLog}:${key}`, decision: 'expired', reason: 'worker_exit' }, ts: new Date().toISOString() });
    }
    pendingApprovals.clear();
    pending.clear();
    if (!closed) { try { sseRes.end(); } catch {} closed = true; }
    const cur = workers.get(sessionLog);
    if (cur && cur.proc === proc) { workers.delete(sessionLog); writeRegistry(); }
  });
  // 启动:initialize → (thread/resume | thread/start) → turn/start
  (async () => {
    try {
      await call('initialize', { clientInfo: { name: 'aw-lan-agent', title: 'Agent Workbench LAN', version: '1.0' }, capabilities: {} });
      send({ jsonrpc: '2.0', method: 'initialized', params: {} });
      const base = {
        cwd,
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandbox: 'workspace-write',
      };
      const res = threadId
        ? await call('thread/resume', { threadId, ...base })
        : await call('thread/start', base);
      threadId = (res && res.thread && res.thread.id) || threadId;
      if (!threadId) throw new Error('thread 未返回 id');
      touchSessionState(sessionLog, { threadId });
      if (onThreadStart) onThreadStart(threadId);
      writeEvent({ type: 'thread.started', thread_id: threadId, ts: new Date().toISOString() });
      const turnParams = {
        threadId,
        input: [{ type: 'text', text: initialText || '' }],
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
      };
      if (effort) turnParams.effort = effort;
      await call('turn/start', turnParams);
    } catch (e) {
      writeEvent({ kind: 'remote_error', actor: CONFIG.this_host_id, target: sessionLog, payload: { message: `app-server 启动失败: ${e.message}` }, ts: new Date().toISOString() });
      try { killProcessGroup(proc.pid, 'SIGKILL'); } catch {}
    }
  })();
  return proc;
}

// 把 CC/Codex 原生事件映射成控制器期望的事件格式
// 控制器侧的 lan-bridge 会再 append 到 EventLog,让 GUI SSE 链路直接看到
function mapToControllerEvent(ev, sessionId) {
  const ts = new Date().toISOString();
  if (ev.type === 'system' && ev.subtype === 'init') {
    return { type: 'system', subtype: 'init', session_id: ev.session_id, ts };
  }
  if (ev.type === 'thread.started') return { type: 'thread.started', thread_id: ev.thread_id, ts };
  if (ev.type === 'assistant') {
    const blocks = Array.isArray(ev.message?.content) ? ev.message.content : [];
    const tools = [];
    let text = '';
    for (const b of blocks) {
      if (b?.type === 'text') text += (text ? '\n' : '') + (b.text || '');
      if (b?.type === 'tool_use') tools.push({ name: b.name, input: b.input, id: b.id });
    }
    // 工具调用是分段的:先一条 tool_use(无 text)再一条 text。只有 tool_use 时不能 return null,
    // 否则工具调用事件被丢弃,前端显示不出工具块。无 text 有 tools → 发一条空文本带 tools 的事件。
    if (!text && !tools.length) return null;
    return { kind: 'chat_message', actor: sessionId, target: sessionId, payload: { role: 'assistant', content: text, ...(tools.length ? { tools } : {}) }, ts };
  }
  if (ev.type === 'item.completed' || ev.type === 'item.updated') {
    const item = ev.item || {};
    if (item.type === 'agent_message' && typeof item.text === 'string') {
      return { kind: 'chat_message', actor: sessionId, target: sessionId, payload: { role: 'assistant', content: item.text }, ts };
    }
    // 工具调用(item.completed 里 item.type === 'tool_use'):
    // 前端靠 chat_message 带 tools 字段渲染工具块,所以把 tool_use 映射成 assistant chat_message
    // (content 为空,tools 带工具信息)。tool_result 不单独转发——CC 的最终 text 已含执行结果,
    // 避免前端重复渲染结果文本。
    if (item.type === 'tool_use') {
      const name = item.name || (item.input && item.input.command ? 'Bash' : 'Unknown');
      return { kind: 'chat_message', actor: sessionId, target: sessionId, payload: { role: 'assistant', content: '', tools: [{ name, input: item.input || {}, id: item.id }] }, ts };
    }
    return null;
  }
  if (ev.type === 'result') {
    return { kind: 'chat_finished', actor: sessionId, target: sessionId, payload: { status: 'finished', result_text: ev.result || '' }, ts };
  }
  if (ev.type === 'turn.completed') {
    return { kind: 'chat_finished', actor: sessionId, target: sessionId, payload: { status: 'finished', trigger: 'turn_completed' }, ts };
  }
  return null;
}

// ── HTTP 服务 ──
// 常数时间 token 比较：长度不等直接 false，避免字符逐个比较导致时序泄露
function tokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}
function authorized(req) {
  const auth = (req.headers['authorization'] || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  return tokenEquals(token, CONFIG.controller_token);
}
const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'authorization,content-type' });
      return res.end();
    }
    // 手机 Hub API（/agent/*）。控制器 API 仍是下面的 /prompt、/stop、/approval…
    {
      let u = null;
      try { u = new URL(req.url, 'http://localhost'); } catch {}
      if (u && u.pathname.startsWith('/agent/')) {
        return await phoneApi.handle(req, res, u);
      }
    }
    if (req.method === 'GET' && req.url === '/health') {
      const now = Date.now();
      const detail = [...workers.values()].map((e) => ({
        session_id: e.sessionId,
        framework: e.frameworkName,
        pid: e.proc && e.proc.pid,
        turn_active: !!e.turnActive,
        idle_seconds: Math.round((now - e.lastActivity) / 1000),
        started_at: new Date(e.startedAt).toISOString(),
      }));
      const payload = {
        ok: true,
        status: 'healthy',
        service: 'lan-agent',
        host: CONFIG.this_host_id,
        uptime_seconds: Math.round(process.uptime()),
        sessions: workers.size,
        features: { phone_api: true, sessions_v2: true, terminal_ws: true, approvals: true },
        agents: core.store.listAgents().filter((a) => a && a.enabled !== false).length,
        chat_workers: core.supervisor.workers.size,
      };
      // 未鉴权只返回状态与计数；worker 明细（session_id / pid）仅带 controller_token 的控制器可查
      if (authorized(req)) {
        payload.pid = process.pid;
        payload.idle_timeout_seconds = Math.round(IDLE_TIMEOUT_MS / 1000);
        payload.workers = detail;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(payload));
    }
    if (req.method === 'POST' && req.url === '/cleanup') {
      if (!authorized(req)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'unauthorized' }));
      }
      const r = cleanupWorkers({ reason: '手动 /cleanup', aggressive: true });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, ...r, sessions: workers.size }));
    }
    // 控制器切到终端前调用:结束这个会话在远端的聊天 worker,免得它占着同一个原生会话
    if (req.method === 'POST' && req.url === '/stop') {
      if (!authorized(req)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'unauthorized' }));
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      let sid = null;
      try { sid = JSON.parse(body || '{}').session_id || null; } catch {}
      const entry = sid ? workers.get(sid) : null;
      if (entry) {
        workers.delete(sid);
        try { entry.killing = true; killProcessGroup(entry.proc.pid, 'SIGKILL'); } catch {}
        // 等进程真的退出再回,控制器接着要起终端 --resume 同一个会话
        await new Promise((r) => setTimeout(r, 700));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, stopped: !!entry }));
    }
    if (req.method === 'POST' && req.url === '/approval') {
      if (!authorized(req)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'unauthorized' }));
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch {}
      const entry = payload.session_id ? workers.get(payload.session_id) : null;
      const requestId = payload.request_id;
      const decision = payload.decision === 'decline' || payload.decision === 'cancel' ? 'decline' : 'accept';
      if (!entry || !entry.proc || !entry.proc.replyApproval) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'session 不在运行' }));
      }
      const ok = entry.proc.replyApproval(requestId, decision);
      res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok, decision }));
    }
    if (req.method === 'POST' && req.url === '/prompt') {
      // 仅授权控制器调用:校验 Bearer token
      if (!authorized(req)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'unauthorized' }));
      }
      // 读 body
      let body = '';
      for await (const c of req) body += c;
      let payload;
      try { payload = JSON.parse(body); } catch { res.writeHead(400); return res.end(JSON.stringify({ error: 'bad json' })); }
      const { session_id, text, effort, mode, cwd, framework: fwName, claude_session_id } = payload;
      if (!session_id || typeof text !== 'string') { res.writeHead(400); return res.end(JSON.stringify({ error: 'session_id / text 必填' })); }

      // SSE headers
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'access-control-allow-origin': '*',
      });
      res.write(': ping\n\n');

      // 复用现成 worker(长会话)
      // - CC:stdin 复用(进程常驻,写 user 消息即可)
      // - codex:stdin.end() 后进程必退,不能复用 stdin;用 `codex exec resume <thread_id>` 续上下文(新 spawn)
      let entry = workers.get(session_id);
      const isCodexEntry = entry && isCodexFramework(entry.framework);
      const procAlive = entry && entry.proc && entry.proc.exitCode === null && entry.proc.signalCode === null;
      if (procAlive && !isCodexEntry) {
        entry.turnActive = true;
        entry.lastActivity = Date.now();
        try {
          entry.proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n');
        } catch (e) {
          entry.turnActive = false;
          try { res.write(`data: ${JSON.stringify({ kind: 'remote_error', actor: CONFIG.this_host_id, target: session_id, payload: { message: 'sendText 失败: ' + e.message }, ts: new Date().toISOString() })}\n\n`); } catch {}
        }
        return; // 流由现有 proc 的 stdout 监听器维持
      }

      // 新会话(或 codex 续上下文):加载 framework(简化版:从环境变量或本地 framework 文件读;此处用本地缓存)
      const framework = getFramework(fwName || 'claude-code');
      if (!framework) { res.write(`data: ${JSON.stringify({ kind: 'remote_error', actor: CONFIG.this_host_id, target: session_id, payload: { message: `framework 不存在: ${fwName}` }, ts: new Date().toISOString() })}\n\n`); return res.end(); }

      try {
        // codex 长会话:用上一轮的 thread_id 走 resume;
        // 从终端切回聊天时,控制器会把终端的 thread id 放在 claude_session_id 里带过来。
        const resumeThreadId = (entry && entry.threadId)
          || (framework.name === 'codex' && claude_session_id ? claude_session_id : null)
          || null;
        const proc = spawnWorker({ framework, cwd: cwd || CONFIG.agent_cwd, initialText: text, effort, mode, claudeSessionId: claude_session_id, resumeThreadId, sseRes: res, sessionLog: session_id, onThreadStart: (tid) => { const e = workers.get(session_id); if (e) { e.threadId = tid; workers.set(session_id, e); } } });
        entry = {
          proc,
          framework,
          frameworkName: fwName || 'claude-code',
          cwd: cwd || CONFIG.agent_cwd,
          threadId: resumeThreadId || null,
          sessionId: session_id,
          bin: resolveBinary(framework),
          startedAt: Date.now(),
          lastActivity: Date.now(),
          turnActive: true,
          killing: false,
          lstart: psField(proc.pid, 'lstart'),
        };
        workers.set(session_id, entry);
        writeRegistry();
        // 写一个 worker_dispatched 给控制器(便于占位等)
        res.write(`data: ${JSON.stringify({ kind: 'worker_dispatched', actor: CONFIG.this_host_id, target: session_id, payload: { framework: fwName, remote: true }, ts: new Date().toISOString() })}\n\n`);
      } catch (e) {
        try { res.write(`data: ${JSON.stringify({ kind: 'remote_error', actor: CONFIG.this_host_id, target: session_id, payload: { message: e.message }, ts: new Date().toISOString() })}\n\n`); } catch {}
        try { res.end(); } catch {}
      }
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  } catch (e) {
    log.error(`[lan-agent] handler 异常: ${e.message}`);
    if (!res.headersSent) { res.writeHead(500); }
    try { res.end(); } catch {}
  }
});

// 读 framework 定义:优先脚本旁边 frameworks/(整个文件夹可放桌面),回退 ~/.myagents/frameworks/
const _fwCache = new Map();
function getFramework(name) {
  if (_fwCache.has(name)) return _fwCache.get(name);
  // 1) 脚本同级 frameworks/(打包文件夹放哪都行)
  const candidates = [
    path.join(DATA_DIR, 'frameworks', `${name}.json`),
    path.join(__dirname, '..', 'frameworks', `${name}.json`),
    path.join(__dirname, 'frameworks', `${name}.json`),
    path.join(os.homedir(), '.myagents', 'frameworks', `${name}.json`),
  ];
  for (const p of candidates) {
    try {
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      _fwCache.set(name, data);
      return data;
    } catch {}
  }
  return null;
}

// 心跳:每 10s 向控制器 POST /api/lan/heartbeat(失败重试;连续多次失败则放弃当前 host_id 重注册)
async function sendHeartbeat() {
  if (!CONFIG.controller_url || !CONFIG.controller_token) return;
  try {
    const r = await fetch(`${CONFIG.controller_url}/api/lan/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${CONFIG.controller_token}` },
      // 带上端口,让控制器的"待连接"记录能从首次心跳里推断 url
      body: JSON.stringify({
        agent_id: CONFIG.this_host_id,
        port: PORT,
        features: { phone_api: true, sessions_v2: true, terminal_ws: true, approvals: true },
      }),
      // 短超时:网络不稳可快速重试
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok && r.status === 401) log.warn(`[lan-agent] 心跳 401,token 可能不匹配`);
  } catch (e) {
    log.warn(`[lan-agent] 心跳失败: ${e.message}`);
  }
}

// 注册:启动时 POST /api/lan/register;失败也继续(允许控制器稍后上线)
async function registerSelf() {
  try {
    const r = await fetch(`${CONFIG.controller_url}/api/lan/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent_id: CONFIG.this_host_id,
        url: CONFIG.advertise_url || `http://${os.hostname()}:${PORT}`,
        token: CONFIG.controller_token,
        pairing_code: CONFIG.pairing_code,
        display_name: CONFIG.display_name || CONFIG.this_host_id,
        // v2 能力协商：老控制器会忽略；新控制器据此代理远端会话
        features: { phone_api: true, sessions_v2: true, terminal_ws: true, approvals: true },
        agents: core.store.listAgents()
          .filter((a) => a && a.enabled !== false)
          .map((a) => ({
            id: a.id,
            workbench_id: a.workbench_id || a.id,
            display_name: a.display_name || a.name || a.id,
            framework: a.framework,
            cwd: a.cwd,
          })),
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) log.warn(`[lan-agent] 注册失败 HTTP ${r.status}`);
    else log.info(`[lan-agent] 已注册到 ${CONFIG.controller_url}`);
  } catch (e) {
    log.warn(`[lan-agent] 注册失败: ${e.message}`);
  }
}

// 优雅关闭
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`[lan-agent] 收到 ${signal},关闭中...`);
  for (const [, entry] of workers) {
    if (entry.proc && entry.proc.pid) killProcessGroup(entry.proc.pid, 'SIGTERM');
  }
  // 手机 Hub 的会话 worker（supervisor）
  for (const [sid] of core.supervisor.workers) {
    try { core.supervisor.cancelSession(sid, 'agent_shutdown'); } catch {}
  }
  // 2s 后强杀
  setTimeout(() => {
    for (const [, entry] of workers) {
      if (entry.proc && entry.proc.pid) killProcessGroup(entry.proc.pid, 'SIGKILL');
    }
    workers.clear();
    writeRegistry();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000);
  }, 2000);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// 启动
acquireAgentLock();
cleanupOrphans();
server.on('upgrade', (req, socket, head) => {
  try {
    phoneApi.handleUpgrade(req, socket, head);
  } catch (e) {
    try { socket.destroy(); } catch {}
  }
});
server.listen(PORT, BIND, () => {
  log.info(`[lan-agent] listening on ${BIND}:${PORT} (host=${CONFIG.this_host_id})`);
});

// 每分钟扫一次:回合结束且空闲超过 30 分钟的 worker 杀掉
setInterval(() => {
  try { cleanupWorkers({ reason: '空闲超时清理' }); } catch (e) { log.warn(`[lan-agent] 空闲清理失败: ${e.message}`); }
}, 60 * 1000);

// 每天 05:00 兜底:杀掉所有不在回合中的 worker(用户在睡觉,不会有正常对话)
let lastDailyCleanup = '';
setInterval(() => {
  const now = new Date();
  if (now.getHours() !== DAILY_CLEANUP_HOUR || now.getMinutes() !== DAILY_CLEANUP_MINUTE) return;
  const key = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  if (lastDailyCleanup === key) return;
  lastDailyCleanup = key;
  try {
    const r = cleanupWorkers({ reason: `每日 ${String(DAILY_CLEANUP_HOUR).padStart(2, '0')}:${String(DAILY_CLEANUP_MINUTE).padStart(2, '0')} 清理`, aggressive: true });
    log.info(`[lan-agent] 每日清理完成: 清理 ${r.killed.length} 个,保留 ${r.kept.length} 个`);
  } catch (e) {
    log.warn(`[lan-agent] 每日清理失败: ${e.message}`);
  }
}, 30 * 1000);

// 只有配了 controller 才注册/心跳；本机 hub 模式不碰控制器
if (CONFIG.controller_url && CONFIG.controller_token) {
  registerSelf();
  sendHeartbeat();
  setInterval(sendHeartbeat, 10000);
}