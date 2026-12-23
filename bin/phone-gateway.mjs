#!/usr/bin/env node
// JARVIS 手机版 · Workbench 网关（实验）
//
// 作用：把 Workbench daemon 的本地管理 API，适配成手机端熟悉的 dashboard-hub 接口。
// 只依赖 Node 内置模块（fetch / http），不改 Workbench 原有路由。
//
// 环境变量：
//   AW_DAEMON        Workbench daemon 地址，默认 http://127.0.0.1:3931
//   AW_PHONE_PORT    网关端口，默认 3932
//   AW_PHONE_BIND    监听地址，默认 127.0.0.1；手机访问用 0.0.0.0 或 Tailscale IP
//   AW_PHONE_TOKEN   Bearer token（必填）
//   AW_PHONE_AGENT   绑定到哪个 Workbench agent，默认 jarvis
//
// 与 dashboard-hub 的差异：
//   - 手机断开不会中止 Agent（daemon 的 worker 是常驻的），这是有意为之；
//   - 历史里工具调用从 assistant 消息的 tools 数组展开；
//   - SSE 事件来自 daemon 的 /api/events，按 sessionId 过滤。

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import nodePath from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const HERE = nodePath.dirname(fileURLToPath(import.meta.url));

const DAEMON = (process.env.AW_DAEMON || 'http://127.0.0.1:3931').replace(/\/+$/, '');
const PORT = Number(process.env.AW_PHONE_PORT || 3932);
const BIND = process.env.AW_PHONE_BIND || '127.0.0.1';
const TOKEN = process.env.AW_PHONE_TOKEN || '';
const AGENT = process.env.AW_PHONE_AGENT || 'jarvis';
// 手机端文件工作区（inbox/outbox），独立于 Workbench 自己的数据目录
const HOME = process.env.AW_PHONE_HOME || nodePath.join(process.env.HOME || '/tmp', '.aw-phone');

if (!TOKEN) {
  console.error('[phone-gw] 缺少 AW_PHONE_TOKEN');
  process.exit(1);
}

const log = (...a) => console.log(new Date().toISOString(), '[phone-gw]', ...a);

function json(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function tokenOk(value) {
  const got = String(value || '').trim();
  if (!got) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function authorized(req) {
  const h = req.headers.authorization || '';
  const got = h.startsWith('Bearer ') ? h.slice(7).trim() : String(req.headers['x-api-key'] || '').trim();
  if (!got) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  const LIMIT = 25 * 1024 * 1024; // 文件上传走 base64，给 25MB 上限，别把网关内存打满
  for await (const c of req) {
    size += c.length;
    if (size > LIMIT) {
      throw new Error('请求体过大');
    }
    chunks.push(c);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// daemon 挂了自动拉起（只在本机 3931 且 AW_HOME 存在时）
let daemonStarting = false;
function ensureDaemon() {
  if (!process.env.AW_HOME || process.env.AW_DAEMON) {
    return;
  }
  if (daemonStarting) {
    return;
  }
  fetch(DAEMON + '/api/agents').then((r) => {
    if (r.ok) return null;
    throw new Error('bad');
  }).catch(() => {
    daemonStarting = true;
    try {
      const child = spawn(process.execPath, [nodePath.join(HERE, 'aw-daemon.js')], {
        env: { ...process.env, AW_PORT: '3931', AW_HC_STATE_HOME: '/tmp/awhc' },
        stdio: 'ignore',
        detached: false,
      });
      child.on('exit', () => { daemonStarting = false; });
      console.log('[phone-gw] daemon 不在，已尝试拉起 pid=' + child.pid);
    } catch (e) {
      daemonStarting = false;
      console.log('[phone-gw] 拉起 daemon 失败 ' + e.message);
    }
  });
}
setInterval(ensureDaemon, 20000);
setTimeout(ensureDaemon, 2000);

async function daemon(path, options = {}) {
  let res;
  try {
    res = await fetch(DAEMON + path, {
      ...options,
      headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    });
  } catch (e) {
    ensureDaemon();
    throw e;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`daemon ${path} -> ${res.status} ${text.slice(0, 200)}`);
  }
  return res;
}

async function currentSeq() {
  try {
    const res = await daemon('/api/events/history?limit=1');
    const data = await res.json();
    const ev = data.events && data.events[data.events.length - 1];
    return ev ? ev.seq : 0;
  } catch {
    return 0;
  }
}

// 解析 daemon 的 SSE 流（data: {...}\n\n）
async function* sseEvents(response, signal) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    if (signal.aborted) break;
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const chunk = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      for (const line of chunk.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (!raw) continue;
        try {
          yield JSON.parse(raw);
        } catch {}
      }
    }
  }
}


// ── 文件工作区：与 dashboard-hub 的 inbox/outbox 语义保持一致 ──
function safeName(name) {
  const base = nodePath.basename(String(name || '')).replace(/[\\/:*?"<>|]/g, '_');
  if (!base || base === '.' || base === '..') throw new Error('文件名无效');
  return base.slice(0, 180);
}

// URL 里的会话 ID 只允许安全字符（挡住 %2F/.. 这类路径穿越）
function validTalkId(id) {
  return /^[A-Za-z0-9._-]+$/.test(String(id || '')) && id !== '.' && id !== '..';
}

function wsRoot(id) {
  // id 来自 URL：只允许安全字符，并确认解析后仍在 workspaces 目录内
  if (!/^[A-Za-z0-9._-]+$/.test(String(id || '')) || id === '.' || id === '..') {
    throw new Error('无效会话 ID');
  }
  const base = nodePath.resolve(HOME, 'workspaces');
  const root = nodePath.resolve(base, id);
  if (root !== base && !root.startsWith(base + nodePath.sep)) {
    throw new Error('无效会话 ID');
  }
  fs.mkdirSync(nodePath.join(root, 'inbox'), { recursive: true });
  fs.mkdirSync(nodePath.join(root, 'outbox'), { recursive: true });
  return root;
}

function scopeDir(id, scope) {
  const s = scope === 'outbox' ? 'outbox' : 'inbox';
  return nodePath.join(wsRoot(id), s);
}

function listScope(id, scope) {
  const dir = scopeDir(id, scope);
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => {
      const st = fs.statSync(nodePath.join(dir, e.name));
      return { name: e.name, size: st.size, mtime: st.mtime.toISOString() };
    })
    .sort((a, b) => b.mtime.localeCompare(a.mtime));
}

function listFiles(id) {
  return { workspace: wsRoot(id), inbox: listScope(id, 'inbox'), outbox: listScope(id, 'outbox') };
}

function mapTalk(t) {
  return {
    id: t.id,
    title: t.name || '新对话',
    agentId: t.worker,
    agentName: t.worker,
    updatedAt: t.updated_at || t.created_at || null,
    createdAt: t.created_at || null,
    messageCount: Array.isArray(t.messages) ? t.messages.length : 0,
    status: t.status || 'idle',
    runtime: t.runtime || 'structured',
    source: 'workbench',
  };
}

// Workbench 把工具挂在 assistant 消息的 tools 数组里；手机端按 meta.kind=tool 的消息渲染
function mapMessages(talk) {
  const out = [];
  // supervisor 落库的工具消息和转录水合的工具消息会重复：按名字+入参去重
  const seenToolCards = new Set();
  const messages = Array.isArray(talk.messages) ? talk.messages : [];
  messages.forEach((m, i) => {
    if (m.role === 'assistant' && Array.isArray(m.tools)) {
      m.tools.forEach((tool, j) => {
        const key = `${tool.name || '工具'}|${JSON.stringify(tool.input || {})}`;
        if (seenToolCards.has(key)) {
          return;
        }
        seenToolCards.add(key);
        out.push({
          id: `${i}-tool-${j}`,
          role: 'assistant',
          content: '',
          ts: m.ts || null,
          meta: {
            kind: 'tool',
            name: tool.name || '工具',
            detail: tool.input ? JSON.stringify(tool.input).slice(0, 2000) : (tool.result || ''),
          },
        });
      });
    }
    if (!m.content) return;
    // Workbench / Codex 会把项目说明、环境上下文当成 user 消息落库，手机端不显示
    const c = String(m.content).trim();
    // 远端 Codex 流式事件会落成只有换行的空 assistant 消息，跳过，别在手机上刷一串空气泡
    if (m.role === 'assistant' && c.length === 0) return;
    // 终端里跑本地命令时 Claude Code 的固定应答，不是聊天内容
    if (m.role === 'assistant' && c === 'No response requested.') return;
    // supervisor 把工具调用拼成 `[tool_use:Bash]` 文本；工具卡片上面已经展开，这段 marker 不当正文
    if (m.role === 'assistant' && /^\[tool_(use|result)/.test(c)) return;
    if (m.role === 'user' && (
      /^---\s*项目/.test(c) ||
      /^---\s*(CLAUDE|AGENTS)\.md/.test(c) ||
      /^#\s*AGENTS\.md instructions/.test(c) ||
      /^<environment_context>/.test(c) ||
      /^<user_instructions>/.test(c) ||
      /^<turn_aborted>/.test(c) ||
      /^<INSTRUCTIONS>/.test(c) ||
      // 终端里执行的斜杠命令(/context、/clear…)在转录里是 user 消息的信封,
      // 不是用户说的话;显示出来就是一条蓝色气泡
      /^<(command-name|command-message|command-args|local-command-stdout|local-command-caveat)>/i.test(c) ||
      // Claude skill 注入块不是用户说的话
      /^Base directory for this skill/i.test(c) ||
      // 老版本已经把 /context 的输出（isMeta 消息）导进历史了，显示层兜底隐藏
      /^##\s*Context Usage\b/i.test(c)
    )) return;
    // 发送时拼给 agent 的工作区提示，落库了但不该出现在手机上
    let content = String(m.content);
    if (m.role === 'user' && content.trimStart().startsWith('手机端文件工作区：')) {
      const i = content.indexOf('\n\n');
      if (i >= 0) content = content.slice(i + 2);
    }
    out.push({
      id: `${i}-${m.role}`,
      role: m.role,
      content,
      ts: m.ts || null,
      meta: m.result ? { kind: 'result', result: m.result } : undefined,
    });
  });
  return out;
}

// 手机端可能带着旧 Hub 的 agentId（UUID），Workbench 只认 worker 名（jarvis/covis…）。
// 认不出来就回落到默认 agent，避免 500。
async function resolveWorker(agentId) {
  const id = String(agentId || '').trim();
  if (!id) return AGENT;
  try {
    const agents = await (await daemon('/api/agents')).json();
    const hit = (Array.isArray(agents) ? agents : []).find((a) => a.id === id);
    if (hit) return hit.id;
  } catch {}
  return AGENT;
}

// 远端 Agent 在线探测：打对方 bridge 的 /health，1.2s 超时，结果缓存 10s
const onlineCache = new Map();
async function remoteOnlineCached(agentId, url) {
  const now = Date.now();
  const c = onlineCache.get(agentId);
  if (c && now - c.at < 10000) return c.ok;
  let ok = false;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1200);
    const r = await fetch(`${String(url).replace(/\/$/, '')}/health`, { signal: ctrl.signal });
    clearTimeout(timer);
    ok = r.ok;
  } catch {}
  onlineCache.set(agentId, { ok, at: now });
  return ok;
}

// 原生会话列表：直接用 daemon 的 native-sessions（去重/标题规则与 PC 完全一致）
async function listNativeSessions(agentId, limit) {
  try {
    const r = await daemon(`/api/agents/${encodeURIComponent(agentId)}/native-sessions?limit=${limit || 80}`);
    const j = await r.json();
    const list = Array.isArray(j) ? j : (j.sessions || []);
    for (const s of list) s.agentId = agentId;
    return list;
  } catch {
    return [];
  }
}

// 原生会话标题缓存：PC TUI 的 /rename 只改原生 transcript，不会改 Workbench 话题名。
// 手机展示话题时以原生标题为准（仅 Claude：Codex 的列表标题是首条消息，不是 thread 名）。
const nativeTitleCache = new Map(); // agentId -> { at, map }
async function nativeTitleMap(agentId) {
  const now = Date.now();
  const hit = nativeTitleCache.get(agentId);
  if (hit && now - hit.at < 4000) return hit.map;
  const map = new Map();
  try {
    const list = await listNativeSessions(agentId, 200);
    for (const s of list) {
      if (s && s.id && s.title && s.source === 'claude') map.set(s.id, s.title);
    }
  } catch {}
  nativeTitleCache.set(agentId, { at: now, map });
  return map;
}

async function withNativeTitle(talk) {
  if (!talk || !talk.agent_session_id || !talk.worker) return talk;
  try {
    const map = await nativeTitleMap(talk.worker);
    const title = map.get(talk.agent_session_id);
    if (title && title !== talk.name) return { ...talk, name: title };
  } catch {}
  return talk;
}

async function createTalk(title, worker, nativeSessionId) {
  const w = worker || AGENT;
  // 同一个原生会话已经挂过 talk（比如 PC Workbench 建的 WB- 话题）→ 直接复用，避免一个会话两个话题
  if (nativeSessionId) {
    try {
      const talks = await (await daemon('/api/talks')).json();
      const hit = (Array.isArray(talks) ? talks : []).find((t) =>
        t && !t.deleted && t.worker === w && t.agent_session_id === nativeSessionId);
      if (hit) return hit;
    } catch {}
  }
  // 手机 App 新建的会话统一带 `MBP · ` 前缀（和 PC Workbench 的 `WB · ` 区分），各端 resume 时一眼认出
  let raw = String(title || 'JARVIS').replace(/\s+/g, ' ').trim();
  raw = raw.replace(/^(WB|MB|MBP)\s*·\s*/, '');
  raw = raw.replace(/^WB-/, '').replace(/^手机app-/, '');
  const name = `MBP · ${raw.slice(0, 60) || '会话'}`;
  const body = { worker: w, name: name, auto_dispatch: false };
  if (nativeSessionId) {
    // 从原生会话恢复：直接绑定 claude/codex 的 session id
    body.agent_session_id = nativeSessionId;
    body.runtime = 'structured';
  }
  const res = await daemon('/api/talks', { method: 'POST', body: JSON.stringify(body) });
  return res.json();
}

async function getTalk(id) {
  const res = await daemon(`/api/talks/${encodeURIComponent(id)}`);
  return res.json();
}

async function handleSend(req, res, id, body) {
  let text = String(body.text || '').trim();
  if (!text) return json(res, 400, { error: 'text 不能为空' });
  const talk = await getTalk(id).catch(() => null);
  if (!talk || talk.deleted) return json(res, 404, { error: '会话不存在或已删除' });
  try {
    const files = listScope(id, 'inbox');
    if (files.length > 0) {
      const dir = nodePath.join(wsRoot(id), 'inbox');
      text = `手机端文件工作区：${files.map((f) => f.name).join('、')} 在 ${dir}，需要时直接读；要给手机发文件就写到 ${nodePath.join(wsRoot(id), 'outbox')}。\n\n${text}`;
    }
  } catch {}

  const seq = await currentSeq();
  const controller = new AbortController();

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  const send = (event, data) => {
    if (res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  let closed = false;
  res.on('close', () => {
    closed = true;
    controller.abort();
    // 注意：不中止 daemon 的 Agent。手机只是断开观察，任务继续跑。
  });
  const timeout = setTimeout(() => {
    send('error', { message: '网关等待超时' });
    res.end();
    controller.abort();
  }, 180000);
  timeout.unref?.();

  // 先订阅再发送，避免丢掉开头的事件
  let upstream;
  try {
    upstream = await fetch(`${DAEMON}/api/events?after=${seq}`, {
      headers: { accept: 'text/event-stream' },
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timeout);
    send('error', { message: `订阅事件失败：${e.message}` });
    return res.end();
  }

  try {
    await daemon(`/api/talks/${encodeURIComponent(id)}/send`, {
      method: 'POST',
      body: JSON.stringify({ text, effort: body.effort || 'low', mode: body.mode || 'auto' }),
    });
  } catch (e) {
    clearTimeout(timeout);
    send('error', { message: `发送失败：${e.message}` });
    return res.end();
  }

  let sawDelta = false;
  let finished = false;
  const seenTools = new Set();
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);
    send('done', {});
    res.end();
    controller.abort();
  };

  try {
    for await (const ev of sseEvents(upstream, controller.signal)) {
      if (ev.target !== id) continue;
      if (ev.kind === 'message_delta') {
        const t = ev.payload && ev.payload.text;
        if (t) {
          sawDelta = true;
          send('delta', { text: t });
        }
      } else if (ev.kind === 'tool_call') {
        const p = ev.payload || {};
        const key = p.id || `${p.name}:${JSON.stringify(p.input || {})}`;
        if (seenTools.has(key)) continue;
        seenTools.add(key);
        send('tool', {
          name: p.name || '工具',
          detail: p.input ? JSON.stringify(p.input).slice(0, 2000) : '',
        });
      } else if (ev.kind === 'message_appended') {
        const p = ev.payload || {};
        // supervisor 会把工具调用拼成 `[tool_use:xxx]` 文本落库，那不是回复正文
        const text = String(p.content || '');
        const marker = /^\[tool_(use|result)/.test(text.trim());
        // 没有 token 增量时，用整条 assistant 消息兜底
        if (p.role === 'assistant' && text && !marker && !sawDelta) {
          sawDelta = true;
          send('delta', { text });
        }
      } else if (ev.kind === 'chat_message') {
        // 远端 Agent 的回复走 chat_message，不是 message_delta
        const p = ev.payload || {};
        if (p.role === 'assistant' && Array.isArray(p.tools)) {
          for (const tool of p.tools) {
            const key = tool.id || `${tool.name}:${JSON.stringify(tool.input || {})}`;
            if (seenTools.has(key)) continue;
            seenTools.add(key);
            send('tool', {
              name: tool.name || '工具',
              detail: tool.input ? JSON.stringify(tool.input).slice(0, 2000) : '',
            });
          }
        }
        const text = String(p.content || '');
        if (p.role === 'assistant' && text) {
          sawDelta = true;
          send('delta', { text });
        }
      } else if (ev.kind === 'chat_turn_end' || ev.kind === 'chat_finished') {
        finish();
        break;
      } else if (ev.kind === 'chat_stopped' || ev.kind === 'worker_settled' || ev.kind === 'worker_stalled') {
        // 用户停止/worker 退出/卡死也要立刻收尾，否则手机要等满 180 秒
        finish();
        break;
      } else if (ev.kind === 'remote_error') {
        const p = ev.payload || {};
        send('error', { message: p.error || p.message || '远端错误' });
        finish();
        break;
      }
    }
  } catch (e) {
    if (!closed) send('error', { message: e.message });
  } finally {
    if (!finished && !closed) finish();
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const path = url.pathname;
  const method = req.method;

  if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });

  try {
    if (method === 'GET' && path === '/health') {
      const health = await (await daemon('/api/health')).json();
      const agents = await (await daemon('/api/agents')).json();
      return json(res, 200, {
        ok: true,
        name: 'workbench-fork',
        backend: 'workbench',
        ...health,
        agents,
      });
    }

    if (method === 'GET' && path === '/agent/agents') {
      const agents = await (await daemon('/api/agents')).json();
      const list = Array.isArray(agents) ? agents : [];
      // 远端 Agent 探一次 /health，判断在线（10 秒缓存，避免每次刷新都打远端）
      const withOnline = await Promise.all(list.map(async (a) => {
        const remote = a.remote || {};
        const online = remote.url ? await remoteOnlineCached(a.id, remote.url) : true;
        return {
          id: a.id,
          name: a.display_name || a.id,
          framework: a.framework || 'claude',
          dir: a.cwd || '',
          online,
          remote: !!remote.url,
        };
      }));
      return json(res, 200, { agents: withOnline });
    }

    // 原生会话：claude / codex 自己的历史
    if (method === 'GET' && path === '/agent/sessions') {
      const agentId = url.searchParams.get('agentId') || url.searchParams.get('agent') || AGENT;
      const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 200);
      return json(res, 200, { sessions: await listNativeSessions(agentId, limit) });
    }
    if (method === 'POST' && path === '/agent/sessions/resume') {
      const body = await readJson(req);
      const agentId = body.agentId || AGENT;
      const sessionId = String(body.sessionId || '').trim();
      if (!sessionId) return json(res, 400, { error: 'sessionId 必填' });
      // 优先走 daemon 的 native-sessions/open：已绑定就复用，未绑定才新建（PC 同一套语义）
      try {
        const r = await daemon(`/api/agents/${encodeURIComponent(agentId)}/native-sessions/open`, {
          method: 'POST',
          body: JSON.stringify({ session_id: sessionId, actor: 'ronnie' }),
        });
        const j = await r.json();
        const id = j.session_id || j.id;
        if (id) {
          // 接入已有的原生会话时不要改名：PC TUI /rename 的结果就是它的真名，
          // 手机只负责 resume 过来显示。只有手机自己新建的话题才用 MBP · 前缀。
          const talk = await getTalk(id);
          return json(res, 200, mapTalk(await withNativeTitle(talk)));
        }
      } catch {}
      try {
        const talk = await createTalk(body.title || '恢复的会话', agentId, sessionId);
        return json(res, 200, mapTalk(talk));
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    if (method === 'GET' && path === '/agent/conversations') {
      const talks = await (await daemon('/api/talks')).json();
      const live = talks.filter((t) => !t.deleted);
      const shown = await Promise.all(live.map((t) => withNativeTitle(t)));
      return json(res, 200, shown.map(mapTalk));
    }

    if (method === 'POST' && path === '/agent/conversations') {
      const body = await readJson(req);
      const worker = await resolveWorker(body.agentId);
      const talk = await createTalk(body.title, worker, body.nativeSessionId);
      return json(res, 200, mapTalk(talk));
    }

    // 文件工作区：列表
    const fm = path.match(/^\/agent\/conversations\/([^/]+)\/files(?:\/([^/]+)\/([^/]+))?$/);
    if (fm) {
      const cid = decodeURIComponent(fm[1]);
      if (!validTalkId(cid)) return json(res, 400, { error: '无效会话 ID' });
      if (method === 'GET' && !fm[2]) {
        return json(res, 200, listFiles(cid));
      }
      if (method === 'POST' && !fm[2]) {
        const body = await readJson(req);
        if (!body.name || !body.data) return json(res, 400, { error: '缺少文件名或内容' });
        const dir = scopeDir(cid, body.scope);
        const file = nodePath.join(dir, safeName(body.name));
        fs.writeFileSync(file, Buffer.from(String(body.data), 'base64'), { mode: 0o600 });
        return json(res, 200, { name: nodePath.basename(file), size: fs.statSync(file).size, path: file });
      }
      if (fm[2] && (method === 'GET' || method === 'DELETE')) {
        const file = nodePath.join(scopeDir(cid, fm[2]), safeName(decodeURIComponent(fm[3])));
        if (!fs.existsSync(file)) return json(res, 404, { error: '文件不存在' });
        if (method === 'DELETE') {
          fs.unlinkSync(file);
          return json(res, 200, { ok: true });
        }
        const data = fs.readFileSync(file);
        return json(res, 200, { name: nodePath.basename(file), size: data.length, data: data.toString('base64') });
      }
    }

    // 终端模式：TUI 开关与信息（转发 Workbench 的 talks/*/terminal）
    const tm = path.match(/^\/agent\/conversations\/([^/]+)\/terminal(?:\/(kill))?$/);
    if (tm) {
      const id = decodeURIComponent(tm[1]);
      if (!validTalkId(id)) return json(res, 400, { error: '无效会话 ID' });
      // 软删除的话题不能再开终端/探查：否则会对着已删话题起一个孤儿终端
      if (method !== 'POST' || !tm[2]) {
        const t = await getTalk(id).catch(() => null);
        if (!t || t.deleted) return json(res, 404, { error: '会话不存在或已删除' });
      }
      if (method === 'GET' && !tm[2]) {
        const r = await daemon(`/api/talks/${encodeURIComponent(id)}/terminal`);
        return json(res, r.status, await r.json());
      }
      if (method === 'POST' && tm[2] === 'kill') {
        await daemon(`/api/talks/${encodeURIComponent(id)}/terminal/kill`, { method: 'POST', body: '{}' });
        return json(res, 200, { ok: true });
      }
      if (method === 'POST') {
        const body = await readJson(req);
        const r = await daemon(`/api/talks/${encodeURIComponent(id)}/terminal`, {
          method: 'POST',
          body: JSON.stringify({ cols: body.cols || 100, rows: body.rows || 32 }),
        });
        return json(res, r.status, await r.json());
      }
    }
    const rm = path.match(/^\/agent\/conversations\/([^/]+)\/switch-runtime$/);
    if (rm && method === 'POST') {
      const id = decodeURIComponent(rm[1]);
      if (!validTalkId(id)) return json(res, 400, { error: '无效会话 ID' });
      const t0 = await getTalk(id).catch(() => null);
      if (!t0 || t0.deleted) return json(res, 404, { error: '会话不存在或已删除' });
      const body = await readJson(req);
      const r = await daemon(`/api/talks/${encodeURIComponent(id)}/switch-runtime`, {
        method: 'POST',
        body: JSON.stringify({ runtime: body.runtime }),
      });
      return json(res, r.status, await r.json());
    }

    const m = path.match(/^\/agent\/conversations\/([^/]+)(?:\/(messages|stop|compact))?$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (!validTalkId(id)) return json(res, 400, { error: '无效会话 ID' });
      if (method === 'GET' && !m[2]) {
        const talk = await getTalk(id);
        if (talk.deleted) return json(res, 404, { error: '会话不存在或已删除' });
        return json(res, 200, mapTalk(await withNativeTitle(talk)));
      }
      if (method === 'GET' && m[2] === 'messages') {
        const talk = await getTalk(id);
        if (talk.deleted) return json(res, 404, { error: '会话不存在或已删除' });
        return json(res, 200, { messages: mapMessages(talk) });
      }
      if (method === 'POST' && m[2] === 'messages') {
        const body = await readJson(req);
        return handleSend(req, res, id, body);
      }
      if (method === 'DELETE' && !m[2]) {
        await daemon(`/api/talks/${encodeURIComponent(id)}`, { method: 'DELETE' });
        return json(res, 200, { ok: true });
      }
      if (method === 'POST' && m[2] === 'compact') {
        const r = await daemon('/api/chat/command', {
          method: 'POST',
          body: JSON.stringify({ cmd: 'compact', session_id: id }),
        });
        const out = await r.json();
        // Workbench 的 compact 是任务级的；失败要让手机看到真实原因，别假报成功
        if (out && out.ok === false) {
          return json(res, 409, { error: out.message || '压缩失败' });
        }
        return json(res, 200, out);
      }
      if (method === 'POST' && m[2] === 'stop') {
        await daemon(`/api/talks/${encodeURIComponent(id)}/stop`, {
          method: 'POST',
          body: '{}',
        });
        return json(res, 200, { ok: true });
      }
      if (method === 'PATCH' && !m[2]) {
        const body = await readJson(req);
        if (body.title) {
          // 手机端改名：保留已有的 WB · / MBP · 前缀，没有前缀就补 MBP ·
          // （手机创建或改名的话题都带手机标识；没有改名动作时不碰 PC 的名字）
          let raw = String(body.title).replace(/\s+/g, ' ').trim();
          raw = raw.replace(/^WB-/, '').replace(/^手机app-/, '');
          const name = /^(WB|MB|MBP)\s*·\s*/.test(raw)
            ? raw.slice(0, 80)
            : `MBP · ${raw.slice(0, 60) || '会话'}`;
          await daemon(`/api/talks/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ name }),
          });
          // 手机刚改完名：原生标题缓存里还是旧名字，覆盖成新名字，
          // 否则接下来几秒的列表/详情会被旧 custom-title 顶回去。
          try {
            const t = await getTalk(id);
            if (t && t.worker && t.agent_session_id) {
              const hit = nativeTitleCache.get(t.worker);
              const map = hit ? hit.map : new Map();
              map.set(t.agent_session_id, name);
              nativeTitleCache.set(t.worker, { at: Date.now(), map });
            }
          } catch {}
        }
        return json(res, 200, { ok: true });
      }
    }

    return json(res, 404, { error: `未找到路由: ${method} ${path}` });
  } catch (e) {
    log('error', e.message);
    return json(res, 500, { error: e.message });
  }
});

// 终端 WebSocket 代理：/agent/conversations/:id/terminal/ws?token=&cols=&rows=
// 上游 daemon 只认本机 + Origin 白名单，这里用 Node ws 客户端（不带 Origin），二进制/文本原样双向转发。
const wss = new WebSocketServer({ noServer: true });

function proxyTerminal(client, id, url) {
  const cols = Number(url.searchParams.get('cols')) || 100;
  const rows = Number(url.searchParams.get('rows')) || 32;
  const wsBase = DAEMON.replace(/^http/, 'ws');
  const upstream = new WebSocket(
    `${wsBase}/api/talks/${encodeURIComponent(id)}/terminal/ws?cols=${cols}&rows=${rows}`,
    { handshakeTimeout: 10000 }
  );
  upstream.binaryType = 'nodebuffer';
  let pending = [];
  upstream.on('open', () => {
    for (const p of pending.splice(0)) {
      try { upstream.send(p.data, { binary: p.binary }); } catch {}
    }
  });
  upstream.on('message', (data, isBinary) => {
    if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
  });
  upstream.on('close', () => {
    pending = [];
    try { client.close(1000); } catch {}
  });
  upstream.on('error', (e) => {
    pending = [];
    log('terminal upstream error', e.message);
    try { client.send(JSON.stringify({ type: 'error', message: e.message })); } catch {}
    try { client.close(1011); } catch {}
  });
  client.on('message', (data, isBinary) => {
    if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
    else if (pending.length < 200) pending.push({ data, binary: isBinary });
  });
  client.on('close', () => {
    try { upstream.close(); } catch {}
  });
}

server.on('upgrade', (req, socket, head) => {
  let url;
  try {
    url = new URL(req.url, `http://localhost:${PORT}`);
  } catch {
    socket.destroy();
    return;
  }
  const m = url.pathname.match(/^\/agent\/conversations\/([^/]+)\/terminal\/ws$/);
  if (!m) {
    socket.destroy();
    return;
  }
  const token = url.searchParams.get('token') || (req.headers.authorization || '').replace(/^Bearer /, '');
  if (!tokenOk(token)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (client) => {
    // handleUpgrade 的回调是同步执行的：这里抛异常会直接崩掉整个网关
    try {
      const id = decodeURIComponent(m[1]);
      if (!validTalkId(id)) {
        client.close(1008, 'bad id');
        return;
      }
      proxyTerminal(client, id, url);
    } catch (e) {
      try { client.terminate(); } catch {}
    }
  });
});

server.listen(PORT, BIND, () => {
  log(`listening http://${BIND}:${PORT} -> ${DAEMON} agent=${AGENT}`);
});
