'use strict';
// 终端会话生命周期:创建/停止/运行方式切换。
// 通过 terminal-runtime 访问 hc;测试可注入 fake runtime。

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const P = require('./paths');
const store = require('./store');
const actions = require('./actions');
const codexAdapter = require('./agent-transcripts/codex');
const machines = require('./machines');
const log = require('./log');
const { resolveBinary } = require('./providers/claude-code');
const { withCodexAuth } = require('./providers/codex-auth');

let impl = require('./terminal-runtime');
function _setRuntime(rt) { impl = rt || require('./terminal-runtime'); }

// agent.remote.host → hc 机器名;测试可注入
let resolveMachineFor = (agent) => machines.resolveForAgent(agent, impl);
function _setMachineResolver(fn) { resolveMachineFor = fn || ((agent) => machines.resolveForAgent(agent, impl)); }

function lockFile(sessionId) {
  return path.join(P.talkDir(sessionId), '.runtime.lock');
}

const heldLocks = new Set();

function acquireLock(sessionId) {
  if (heldLocks.has(sessionId)) throw new Error('会话正在被另一个运行时写入');
  const file = lockFile(sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      heldLocks.add(sessionId);
      return () => { heldLocks.delete(sessionId); try { fs.unlinkSync(file); } catch {} };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let info = null;
      try { info = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
      const pid = info && Number(info.pid);
      const alive = pid && (() => { try { process.kill(pid, 0); return true; } catch { return false; } })();
      if (alive && pid !== process.pid) throw new Error('会话正在被另一个运行时写入');
      try { fs.unlinkSync(file); } catch {}
    }
  }
  throw new Error('无法获取会话运行时锁');
}

function terminalArgv({ agent, framework, session, remote = false, binOverride = null }) {
  // 远端机器上不一定有本机这个绝对路径,交给远端 PATH 解析命令名
  const bin = binOverride || (remote
    ? ((framework.worker_binary && framework.worker_binary.command) || (framework.name === 'codex' ? 'codex' : 'claude'))
    : resolveBinary(framework));
  const started = !!(session.agent_session_started && session.agent_session_id);
  // 手机端按话题设置 mode/effort；本机 GUI 走 agent 配置。session 优先。
  const tmode = session.mode || agent.mode || 'auto';
  const teffort = session.effort || agent.effort;
  if (framework.name === 'codex') {
    // 关掉 Codex TUI 的巨型欢迎 logo(用户要求):只保留可用的输入区。
    // check_for_update_on_startup=false:npm 装的版本落后时会弹「Update available」菜单(1/2/3),
    // TUI 卡在菜单上永远不起会话(studio 实测);关掉后直接进输入区。
    // 全局 -c 必须放在 resume 子命令之前。
    const args = ['-c', 'tui.effects.welcome=false', '-c', 'check_for_update_on_startup=false'];
    // 三种模式显式声明,和聊天侧保持一致,也避免 ~/.codex/config.toml 的 sandbox_mode/
    // approval_policy 把 TUI 的行为改掉
    if (tmode === 'full') args.push('-c', 'sandbox_mode="danger-full-access"', '-c', 'approval_policy="never"');
    // 自动:留在 workspace-write,但放开联网、不问(和聊天里的「自动」一致)
    else if (tmode === 'manual') args.push('-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="on-request"');
    else args.push('-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"', '-c', 'sandbox_workspace_write.network_access=true');
    const effort = teffort;
    if (effort && effort !== 'medium') args.push('-c', `model_reasoning_effort=${effort}`);
    if (started) args.push('resume', session.agent_session_id);
    return { bin, args };
  }
  const args = [];
  // 与聊天侧一致:手动=默认(在终端里问);自动=bypassPermissions(不问);完全=再叠加 YOLO
  if (tmode === 'full') args.push('--dangerously-skip-permissions');
  // Claude Code 2.1 起手动模式是 "manual";旧 "default" 会被当成自动放行
  else args.push('--permission-mode', tmode === 'manual' ? 'manual' : 'bypassPermissions');
  if (started) args.push('--resume', session.agent_session_id);
  else if (session.agent_session_id) args.push('--session-id', session.agent_session_id);
  const effort = teffort;
  if (effort) args.push('--effort', effort);
  if (session.name) args.push('-n', session.name);
  return { bin, args };
}

async function discoverCodexThread({ cwd, sinceMs, excludeIds = [] }) {
  for (let i = 0; i < 25; i++) {
    const id = codexAdapter.latestRollout ? codexAdapter.latestRollout({ cwd, sinceMs, excludeIds }) : null;
    if (id) return id;
    await new Promise((r) => setTimeout(r, 300));
  }
  return null;
}

// ── 原生 transcript 存在性:--resume 之前必须确认文件真在,否则 claude/codex 直接退出 ──
function _findLocalTranscript(root, id) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isDirectory()) stack.push(path.join(dir, e.name));
      else if (e.name.endsWith(`${id}.jsonl`)) return true; // claude: <id>.jsonl;codex: rollout-<ts>-<id>.jsonl
    }
  }
  return false;
}

async function agentTranscriptExists({ framework, id, machine } = {}) {
  if (!id || !/^[A-Za-z0-9._-]+$/.test(String(id))) return false;
  const sub = framework === 'codex' ? '.codex/sessions' : '.claude/projects';
  if (!machine) return _findLocalTranscript(path.join(os.homedir(), sub), id);
  if (!impl.execOnMachine) return false;
  try {
    const r = await impl.execOnMachine(machine, `find "$HOME/${sub}" -name "*${id}.jsonl" | head -1`, 15);
    return !!(r && (r.stdout || '').trim());
  } catch {
    return false;
  }
}

// 远端 ~/.claude/projects 或 ~/.codex/sessions 里按 cwd + 启动时间找最新的原生会话 id。
const REMOTE_DISCOVER_PY = [
  'import os,sys,glob,json,base64',
  'kind=os.environ["AW_KIND"]; cwd=base64.b64decode(os.environ["AW_CWD_B64"]).decode(); since=float(os.environ["AW_SINCE"])',
  'home=os.path.expanduser("~")',
  'def newest(files):',
  '    best=None',
  '    for p in files:',
  '        try: m=os.stat(p).st_mtime',
  '        except Exception: continue',
  '        if m < since-2: continue',
  '        if best is None or m > best[0]: best=(m,p)',
  '    return best[1] if best else ""',
  'if kind=="claude":',
  '    enc="".join(c if c.isalnum() else "-" for c in cwd)',
  '    p=newest(glob.glob(os.path.join(home,".claude","projects",enc,"*.jsonl")))',
  '    print(os.path.basename(p)[:-6] if p else "")',
  'else:',
  '    best=None',
  '    for p in glob.glob(os.path.join(home,".codex","sessions","**","*.jsonl"),recursive=True):',
  '        try: m=os.stat(p).st_mtime',
  '        except Exception: continue',
  '        if m < since-2: continue',
  '        if best is not None and m <= best[0]: continue',
  '        try:',
  '            f=open(p,encoding="utf-8"); first=f.readline(); f.close(); d=json.loads(first)',
  '        except Exception: continue',
  '        if d.get("type")!="session_meta": continue',
  '        pay=d.get("payload") or {}',
  '        if cwd and pay.get("cwd")!=cwd: continue',
  '        best=(m, pay.get("session_id") or pay.get("id") or "")',
  '    print(best[1] if best else "")',
].join('\n');

async function discoverRemoteAgentSession({ machine, framework, cwd, sinceMs }) {
  if (!machine || !impl.execOnMachine) return null;
  const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
  const py = b64(REMOTE_DISCOVER_PY);
  const line = `AW_KIND=${framework === 'codex' ? 'codex' : 'claude'} AW_CWD_B64=${b64(cwd)} AW_SINCE=${Math.floor((sinceMs || Date.now()) / 1000)} sh -c 'echo ${py} | base64 -d | python3 -'`;
  const r = await impl.execOnMachine(machine, line, 25);
  const id = ((r && r.stdout) || '').trim().split('\n')[0];
  return id || null;
}

// 远端 codex 的 PATH 里可能是 npm 包装脚本(启动时自更新,缓存权限坏了就起不来)。
// 有原生 CLI 就直接用原生的,没有就回退到 PATH 里的 codex。
async function resolveRemoteCodexBin(machine) {
  if (!machine || !impl.execOnMachine) return null;
  try {
    const r = await impl.execOnMachine(machine, 'ls -dt "$HOME"/.codex/packages/app-server-daemon/releases/*/bin/codex 2>/dev/null | head -1', 10);
    const p = ((r && r.stdout) || '').trim().split('\n')[0];
    return p || null;
  } catch {
    return null;
  }
}

// Codex 的 rollout 文件是 TUI 启动后才落盘的,启动瞬间常常扫不到。
// 切回界面 / 再次进终端前补一次,保证复用同一个 thread(内容一致)。
// allowRemote: 远端会话按需在远端机器上扫(python3),不在每次打开页面时都跑。
async function ensureAgentSession(sessionId, { allowRemote = false } = {}) {
  const session = store.loadTalkSession(sessionId);
  if (!session || session.agent_session_id) return session;
  const agent = store.loadAgent(session.worker);
  const framework = agent && store.loadFramework(agent.framework);
  if (!agent || !framework) return session;
  // 只认终端启动之后的 rollout:窗口开太大(-60s)会把同目录里刚被别的会话写过的旧 thread 认领过来
  const since = (Date.parse((session.terminal && session.terminal.started_at) || session.created_at || 0) || Date.now()) - 5000;
  const machine = session.terminal && session.terminal.machine;
  if (machine) {
    if (!allowRemote) return session; // 远端 rollout 在远端
    try {
      // Codex 的 rollout 可能正好在切换这一刻才落盘:重试几秒,别把没写完的当没有
      let id = null;
      for (let i = 0; i < 5 && !id; i++) {
        id = await discoverRemoteAgentSession({ machine, framework: framework.name, cwd: P.expandHome(agent.cwd), sinceMs: since });
        if (!id) await new Promise((r) => setTimeout(r, 1000));
      }
      if (!id) return session;
      log.info(`[terminal] ${sessionId} 远端补到 ${framework.name} 会话 ${id}`);
      return actions.setAgentSession(sessionId, { agent_session_id: id });
    } catch (e) {
      log.warn(`[terminal] 远端扫描 ${sessionId} 失败: ${e.message}`);
      return session;
    }
  }
  if (framework.name !== 'codex') return session;
  const cwd = P.expandHome(agent.cwd);
  const id = codexAdapter.latestRollout ? codexAdapter.latestRollout({ cwd, sinceMs: since }) : null;
  if (!id) return session;
  log.info(`[terminal] ${sessionId} 补到 codex thread ${id}`);
  return actions.setAgentSession(sessionId, { agent_session_id: id });
}

async function startTerminal({ sessionId, cols = 120, rows = 40 }) {
  const session = store.loadTalkSession(sessionId);
  if (!session) throw new Error(`chat session 不存在: ${sessionId}`);
  const agent = store.loadAgent(session.worker);
  if (!agent) throw new Error(`agent 不存在: ${session.worker}`);
  const framework = store.loadFramework(agent.framework);
  if (!framework) throw new Error(`framework 不存在: ${agent.framework}`);
  // 远端 agent:终端跑在已注册的 hc 机器上(SSH),本地目录不存在是正常的
  const machine = await Promise.resolve(resolveMachineFor(agent)).catch(() => null);
  const cwd = P.expandHome(agent.cwd);
  // 目录不存在时 hc 会报 "cannot start <bin>: No such file or directory",指向完全错误的地方
  if (!machine && (!cwd || !fs.existsSync(cwd))) throw new Error(`Agent 工作目录不存在: ${cwd || '(未配置)'}`);
  const release = acquireLock(sessionId);
  try {
    // Claude 需要一开始就知道 id;Codex 启动后再发现。
    let current = session;
    if (framework.name !== 'codex' && !current.agent_session_id) {
      current = actions.setAgentSession(sessionId, { agent_session_id: crypto.randomUUID() });
      // 刚生成的 id 仅用于新会话,不允许 provider 走 resume。
      current.agent_session_started = false;
      store.saveTalkSession(current);
    }
    // --resume 之前确认原生 transcript 真存在;不存在就按同一个 id 新建(或新 thread),避免终端秒退。
    if (current.agent_session_started && current.agent_session_id) {
      const exists = await agentTranscriptExists({ framework: framework.name, id: current.agent_session_id, machine });
      if (!exists) {
        log.info(`[terminal] ${sessionId} ${framework.name} 会话 ${current.agent_session_id} 没有 transcript,改为新建`);
        current = { ...current, agent_session_started: false };
        if (framework.name === 'codex') {
          current.agent_session_id = null;
          try { store.saveTalkSession(current); } catch {}
        }
      }
    }
    // Codex 新会话:如果还挂着上一次扫描留下的 thread id,先清掉,否则下面的发现逻辑会跳过,
    // TUI 新开的 thread 永远记不上,切回界面还去 resume 那个旧 thread(被别人占着 → active writer)。
    if (framework.name === 'codex' && !current.agent_session_started && current.agent_session_id) {
      log.info(`[terminal] ${sessionId} 清掉未启动的 codex thread ${current.agent_session_id}`);
      current = { ...current, agent_session_id: null };
      try { store.saveTalkSession(current); } catch {}
    }
    // 启动前记下这个目录已有的 codex thread,启动后只认「新出现的」那个,
    // 避免同目录里刚被别的会话写过的旧 rollout 被误认成本次 TUI 的会话。
    const baselineThreads = framework.name === 'codex' && !current.agent_session_id && !machine
      ? (codexAdapter.rolloutIds ? codexAdapter.rolloutIds({ cwd }) : [])
      : [];
    const binOverride = machine && framework.name === 'codex' ? await resolveRemoteCodexBin(machine) : null;
    const { bin, args } = terminalArgv({ agent, framework, session: current, remote: !!machine, binOverride });
    const name = `aw-${sessionId}`;
    const labels = { 'aw.session': sessionId, 'aw.agent': agent.id, 'aw.runtime': 'terminal' };
    const startedMs = Date.now();
    // Codex 的 TUI 走终端路径，不经过 app-server 的 env 注入。
    // 恢复旧 thread 时，如果它的 provider 带 env_key=OPENAI_API_KEY，
    // 终端里会直接报 "Missing environment variable: OPENAI_API_KEY"。
    // 这里从本机 ~/.codex/auth.json 补一份；不改用户任何配置文件。
    const termEnv = {};
    if (machine) {
      // 远端 hc 的非交互 PATH 只有 /usr/bin:/bin:...;claude/codex 通常装在 /usr/local/bin
      termEnv.PATH = '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin';
    } else if (framework.name === 'codex') {
      Object.assign(termEnv, withCodexAuth({}));
    }
    const res = await impl.runTerminal({
      argv: [bin, ...args],
      cwd,
      name,
      labels,
      machine: machine || undefined,
      env: Object.keys(termEnv).length > 0 ? termEnv : undefined,
      keep: true,
      cols,
      rows,
    });
    const address = res.address || (res.terminal && res.terminal.address) || res.terminal;
    if (!address) throw new Error('hc 未返回终端地址');
    let updated = actions.setTerminalRuntime(sessionId, {
      terminal: { id: address, name, machine: machine || '', active: true, started_at: new Date().toISOString() },
      runtime: 'terminal',
    });
    if (!updated.agent_session_started) {
      updated.agent_session_started = true;
      store.saveTalkSession(updated);
    }
    // Codex 的 thread 要等 TUI 落盘后才知道:本地扫 rollout,远端让远端 python3 扫
    if (framework.name === 'codex' && !updated.agent_session_id) {
      if (machine) {
        try {
          const id = await discoverRemoteAgentSession({ machine, framework: 'codex', cwd: P.expandHome(agent.cwd), sinceMs: startedMs });
          if (id) updated = actions.setAgentSession(sessionId, { agent_session_id: id });
        } catch {}
      } else {
        const id = await discoverCodexThread({ cwd: P.expandHome(agent.cwd), sinceMs: startedMs, excludeIds: baselineThreads });
        if (id) updated = actions.setAgentSession(sessionId, { agent_session_id: id });
      }
    }
    return { terminal: address, session: updated };
  } catch (e) {
    try {
      const s = store.loadTalkSession(sessionId);
      if (s && s.terminal && s.terminal.id) {
        await impl.killTerminal(s.terminal.id).catch(() => {});
        await impl.rmTerminal(s.terminal.id).catch(() => {});
      }
    } catch {}
    throw e;
  } finally {
    release();
  }
}

async function stopTerminal(sessionId) {
  const session = store.loadTalkSession(sessionId);
  if (!session) return null;
  const id = session.terminal && session.terminal.id;
  if (id) {
    try { await impl.killTerminal(id); } catch (e) { log.warn(`[terminal] kill ${id} 失败: ${e.message}`); }
    try { await impl.rmTerminal(id); } catch {}
  }
  return actions.clearTerminalRuntime(sessionId, { runtime: 'structured' });
}

module.exports = { _setRuntime, _setMachineResolver, acquireLock, terminalArgv, ensureAgentSession, startTerminal, stopTerminal, discoverCodexThread, agentTranscriptExists, discoverRemoteAgentSession };
