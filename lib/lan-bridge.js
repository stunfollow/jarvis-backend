'use strict';
// LAN Bridge(控制器侧):管理远端注册的 agent,转发 prompt,流式回放事件到 GUI SSE。
// - 远端 dial-out 注册(穿透 NAT):薄薄一层 aw-lan-agent.js 在远端 host 上跑
// - 共享 Bearer token 鉴权(constant-time compare);daemon 仍在 127.0.0.1,LAN 暴露仅由薄 agent 负责
// - 历史存在控制器侧,远端只持有 CC/Codex 进程;重连用 --resume <claude_session_id>

const fs = require('fs');
const path = require('path');
const http = require('http');
const { timingSafeEqual } = require('crypto');
const P = require('./paths');
const log = require('./log');
const actions = require('./actions');
const { atomicWriteJsonString } = require('./store');
const store = require('./store');

// 心跳超时:超过 HEARTBEAT_TIMEOUT_MS 没收到 ping 即视为离线
const HEARTBEAT_INTERVAL_MS = 10000;
const HEARTBEAT_TIMEOUT_MS = 30000;
// 持久化文件:每次 register/unregister 同步落盘
function remotesFile() { return path.join(P.BASE, 'lan-remotes.json'); }

function loadRemotes() {
  try {
    const raw = JSON.parse(fs.readFileSync(remotesFile(), 'utf8'));
    if (Array.isArray(raw)) return raw; // 旧格式兼容
    return raw.remotes || [];
  } catch {
    return [];
  }
}
function saveRemotes(remotes) {
  try {
    fs.mkdirSync(P.BASE, { recursive: true });
    // 含远端明文 token,权限收到 0600(仅当前用户可读)
    fs.writeFileSync(remotesFile(), JSON.stringify({ remotes }, null, 2), { mode: 0o600 });
    try { fs.chmodSync(remotesFile(), 0o600); } catch {}
  } catch (e) {
    log.error(`[lan-bridge] 持久化失败: ${e.message}`);
  }
}

// 常数时间 token 比较:长度不等立即 false(同时避免抛错);Node 14+ 内置 timingSafeEqual
function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

// 生成 32 字节十六进制 token(64 字符)。Mac 端生成,远端在首次注册响应里拿到并保存。
function generateToken() {
  return require('crypto').randomBytes(32).toString('hex');
}

// 远端 dial-out 注册时 controller 必须能识别其身份:从 Authorization Bearer 拿 token 比对
function authFromReq(req) {
  const h = req.headers['authorization'] || '';
  return h.startsWith('Bearer ') ? h.slice(7) : null;
}

class LanBridge {
  constructor({ events, onRemoteUpdated }) {
    this.events = events;
    this.onRemoteUpdated = typeof onRemoteUpdated === 'function' ? onRemoteUpdated : null;
    // agentId -> { url, token, displayName, lastSeen, registeredAt, status }
    this.remotes = new Map();
    // 加载持久化记录:url / displayName / **token**(Mac 端生成 → 也存,方便 GUI 显示和重置)
    for (const r of loadRemotes()) {
      if (!r || !r.agent_id) continue;
      this.remotes.set(r.agent_id, {
        url: r.url,
        displayName: r.display_name || r.agent_id,
        ssh: r.ssh || '',
        token: r.token || null, // 旧格式(无 token)→ 首次心跳时由远端带过来填上,或调用 rotate 生成
        lastSeen: 0,
        registeredAt: r.registered_at || Date.now(),
        status: 'offline', // 重启后默认离线,等心跳恢复
        pending: !r.url, // 还没地址 = 等心跳绑定
      });
    }
    // sessionId -> { agentId, claudeSessionId, lastEventTs }
    this.sessions = new Map();
    // 心跳清扫:每 10s 扫一次,>30s 没心跳标记 offline
    this._sweepTimer = setInterval(() => this._sweepHeartbeats(), HEARTBEAT_INTERVAL_MS);
  }

  shutdown() {
    if (this._sweepTimer) { clearInterval(this._sweepTimer); this._sweepTimer = null; }
    for (const r of this.remotes.values()) r.status = 'offline';
  }

  _sweepHeartbeats() {
    const now = Date.now();
    for (const r of this.remotes.values()) {
      if (r.status === 'offline') continue;
      if (now - r.lastSeen > HEARTBEAT_TIMEOUT_MS) {
        r.status = 'offline';
        log.warn(`[lan-bridge] ${r.displayName} 心跳超时(${Math.round((now - r.lastSeen) / 1000)}s),标记 offline`);
      }
    }
  }

  // 路由处理器:供 aw-daemon.js 在请求进入时调用
  // 鉴权统一走 Bearer(token 与各远端注册的 token 比对;register/unregister 不要求鉴权,允许首次接入)
  async handleHttp(req, res, { pathname, method, body, segments }) {
    const seg = segments; // ['api','lan', ...]
    // POST /api/lan/register { agent_id, url, token, display_name? }
    if (pathname === '/api/lan/register' && method === 'POST') {
      return this._handleRegister(body, res);
    }
    // POST /api/lan/unregister { agent_id, token }
    if (pathname === '/api/lan/unregister' && method === 'POST') {
      return this._handleUnregister(body, res);
    }
    // POST /api/lan/heartbeat { agent_id } — Bearer 鉴权
    if (pathname === '/api/lan/heartbeat' && method === 'POST') {
      return this._handleHeartbeat(req, body, res);
    }
    // GET /api/lan/agents — 列注册远端 + 心跳状态
    if (pathname === '/api/lan/agents' && method === 'GET') {
      return this._handleList(res);
    }
    // POST /api/lan/tokens/generate { name } — 生成新 token,创建 pending 记录(无 URL,等心跳绑定)
    if (pathname === '/api/lan/tokens/generate' && method === 'POST') {
      return this._json(res, 200, this.generatePending(body && body.name));
    }
    // POST /api/lan/tokens/rotate { agent_id } — 生成新 token,远端旧 token 失效
    if (pathname === '/api/lan/tokens/rotate' && method === 'POST') {
      return this._json(res, 200, this.rotateToken(body && body.agent_id));
    }
    // POST /api/lan/tokens/reveal { agent_id } — 返回明文 token(GUI 显示/复制)
    if (pathname === '/api/lan/tokens/reveal' && method === 'POST') {
      return this._json(res, 200, this.revealToken(body && body.agent_id));
    }
    // PATCH /api/lan/agents/:id — 改远端显示名(display_name) / 可选改 agent_id
    if (seg[0] === 'api' && seg[1] === 'lan' && seg[2] === 'agents' && seg[3] && method === 'PATCH') {
      const id = decodeURIComponent(seg[3]);
      return this._json(res, 200, this.updateRemote(id, body));
    }
    return false; // 未命中,让 daemon 继续尝试其他路由
  }

  _handleRegister(body, res) {
    const agentId = body && body.agent_id;
    const url = body && body.url;
    if (!agentId || !url) return this._json(res, 400, { error: 'agent_id / url 必填' });
    // 远端带 token 就用,没带就生成一个(Mac 端做主)
    const incomingToken = (body && body.token) || '';
    const prev = this.remotes.get(agentId);
    // 已注册过的 agent:必须带对 token,否则任何人都能用自己的地址覆盖记录(之后派活的 prompt 会被劫走)
    if (prev && (!incomingToken || incomingToken !== prev.token)) {
      return this._json(res, 401, { error: 'token 不匹配' });
    }
    // 可选配对码:控制器设置 AW_LAN_PAIRING_CODE 后,新的远端必须带同一个码才能注册。
    // 未设置时保持旧行为,不影响已有远程 agent。
    const pairingCode = process.env.AW_LAN_PAIRING_CODE;
    if (pairingCode && !prev && body.pairing_code !== pairingCode) {
      return this._json(res, 401, { error: '配对码不正确' });
    }
    const token = incomingToken || prev?.token || generateToken();
    const rec = {
      url: String(url).replace(/\/$/, ''),
      displayName: body.display_name || agentId,
      token,
      lastSeen: Date.now(),
      registeredAt: prev?.registeredAt || Date.now(),
      status: 'online',
    };
    this.remotes.set(agentId, rec);
    this._persist();
    this.events.append('lan_remote_registered', 'daemon', agentId, { url: rec.url, display_name: rec.displayName });
    log.info(`[lan-bridge] 注册 ${agentId} ${rec.url}`);
    // 返回 token,远端首次注册时记下
    return this._json(res, 200, { ok: true, agent_id: agentId, token });
  }

  _handleUnregister(body, res) {
    const agentId = body && body.agent_id;
    if (!agentId) return this._json(res, 400, { error: 'agent_id 必填' });
    const prev = this.remotes.get(agentId);
    if (prev && String((body && body.token) || '') !== prev.token) {
      return this._json(res, 401, { error: 'token 不匹配' });
    }
    const existed = this.remotes.delete(agentId);
    if (existed) {
      this._persist();
      // 清理该 agent 下所有 session 引用
      for (const [sid, s] of this.sessions) {
        if (s.agentId === agentId) this.sessions.delete(sid);
      }
      this.events.append('lan_remote_unregistered', 'daemon', agentId, {});
      log.info(`[lan-bridge] 解注册 ${agentId}`);
    }
    return this._json(res, 200, { ok: true, existed });
  }

  _handleHeartbeat(req, body, res) {
    const token = authFromReq(req);
    const agentId = body && body.agent_id;
    if (!agentId) return this._json(res, 400, { error: 'agent_id 必填' });
    const rec = this.remotes.get(agentId);
    if (!rec) return this._json(res, 404, { error: `未注册: ${agentId}` });
    if (!safeTokenEqual(token || '', rec.token || '')) return this._json(res, 401, { error: 'token 不匹配' });
    rec.lastSeen = Date.now();
    // 首次心跳:把远端的来源 URL 绑到这条 pending 记录(用户不需要填)
    if (rec.pending) {
      const remote = req.socket && req.socket.remoteAddress;
      const port = (body && body.port) || (req.headers['x-remote-port']);
      const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0];
      const host = req.headers['x-forwarded-host'] || req.headers['host'];
      if (host) {
        const h = String(host).split(':')[0];
        const p = port || String(host).split(':')[1] || '7790';
        rec.url = `${proto}://${h}:${p}`;
      } else if (remote) {
        rec.url = `http://${remote.replace(/^::ffff:/, '')}:${port || '7790'}`;
      }
      rec.pending = false;
      this._persist();
      this.events.append('lan_remote_bound', 'daemon', agentId, { url: rec.url });
      log.info(`[lan-bridge] ${agentId} 首次心跳,绑定 url=${rec.url}`);
    }
    if (rec.status !== 'online') {
      rec.status = 'online';
      log.info(`[lan-bridge] ${agentId} 心跳恢复`);
    }
    return this._json(res, 200, { ok: true, t: rec.lastSeen });
  }

  _handleList(res) {
    const now = Date.now();
    const list = [];
    for (const [agentId, r] of this.remotes) {
      list.push({
        agent_id: agentId,
        url: r.url,
        display_name: r.displayName,
        ssh: r.ssh || '',
        status: r.status,
        pending: !!r.pending,
        last_seen: r.lastSeen,
        age_ms: r.lastSeen ? now - r.lastSeen : null,
        registered_at: r.registeredAt,
      });
    }
    return this._json(res, 200, { agents: list });
  }

  _persist() {
    const out = [];
    for (const [agentId, r] of this.remotes) {
      // token 也落盘:Mac 端 GUI 能显示/复制/重置
      out.push({
        agent_id: agentId,
        url: r.url,
        display_name: r.displayName,
        ssh: r.ssh || '',
        registered_at: r.registeredAt,
        token: r.token,
      });
    }
    saveRemotes(out);
  }

  // 重置某远端的 token(生成新的、持久化、广播事件让远端知道)
  rotateToken(agentId) {
    const rec = this.remotes.get(agentId);
    if (!rec) return { ok: false, error: 'agent 不存在' };
    rec.token = generateToken();
    rec.lastSeen = 0;
    rec.status = 'offline';
    this._persist();
    this.events.append('lan_remote_registered', 'daemon', agentId, { url: rec.url, display_name: rec.displayName, rotated: true });
    return { ok: true, agent_id: agentId, token: rec.token };
  }

  // 改远端显示名 / 地址(绑定时手填)。可选改 agent_id(需改名且不冲突)。
  updateRemote(agentId, body) {
    const rec = this.remotes.get(agentId);
    if (!rec) return { ok: false, error: 'agent 不存在' };
    const newName = (body && body.display_name !== undefined) ? String(body.display_name).trim() : null;
    const newId = (body && body.agent_id !== undefined) ? String(body.agent_id).trim() : null;
    const hasUrl = body && body.url !== undefined;
    const hasSsh = body && body.ssh !== undefined;
    const newSsh = hasSsh ? String(body.ssh).trim() : null;
    let newUrl = null;
    if (hasUrl) {
      newUrl = String(body.url).trim().replace(/\/+$/, '');
      // 空地址 = 清空绑定(等远端心跳自己报上来)
      if (newUrl) {
        let parsed;
        try { parsed = new URL(newUrl); } catch { parsed = null; }
        if (!parsed || !/^https?:$/.test(parsed.protocol)) {
          return { ok: false, error: '地址需形如 http://主机:7790' };
        }
      }
    }
    if (newName === '') return { ok: false, error: '显示名不能为空' };
    if (newId === '') return { ok: false, error: 'agent_id 不能为空' };
    // 改 agent_id:目标名不能与已有记录冲突,且要搬 remotes 表 + 持久化
    if (newId && newId !== agentId) {
      if (this.remotes.has(newId)) return { ok: false, error: `agent_id「${newId}」已存在` };
      rec.agentId = newId;
      this.remotes.delete(agentId);
      this.remotes.set(newId, rec);
    }
    if (newName) rec.displayName = newName;
    if (hasUrl) {
      rec.url = newUrl;
      // 手动填了地址就不再是"等心跳绑定"状态;清空地址则回到待绑定
      rec.pending = !newUrl;
    }
    if (hasSsh) rec.ssh = newSsh;
    this._persist();
    const finalId = newId || agentId;
    this.events.append('lan_remote_updated', 'daemon', finalId, { display_name: rec.displayName, url: rec.url, ssh: rec.ssh || '' });
    // 通知 daemon 把新地址/SSH 同步到对应 agent 的 remote 绑定(否则要重启才生效)
    if (((hasUrl && newUrl) || hasSsh) && typeof this.onRemoteUpdated === 'function') {
      try { this.onRemoteUpdated({ agentId: finalId, url: rec.url, token: rec.token, ssh: rec.ssh || '' }); } catch {}
    }
    return { ok: true, agent_id: finalId, display_name: rec.displayName, url: rec.url, ssh: rec.ssh || '' };
  }

  // 揭示某远端的明文 token(GUI 显示/复制用,不后端验证用)
  revealToken(agentId) {
    const rec = this.remotes.get(agentId);
    if (!rec) return { ok: false, error: 'agent 不存在' };
    return { ok: true, agent_id: agentId, token: rec.token };
  }

  // 生成新 token 并创建"待连接"记录(无 URL,等首次心跳绑定)
  // 简化 UX:用户只需填名字(给远端机器起名),不用知道远端地址
  generatePending(name) {
    const agentId = String(name || '').trim();
    if (!agentId) return { ok: false, error: '缺少 name' };
    if (this.remotes.has(agentId)) return { ok: false, error: `名称「${agentId}」已存在,请删除或换名` };
    const token = generateToken();
    this.remotes.set(agentId, {
      url: '', // 待心跳绑定
      displayName: agentId,
      token,
      lastSeen: 0,
      registeredAt: Date.now(),
      status: 'pending', // 等首次心跳
      pending: true, // 标记尚未绑定
    });
    this._persist();
    this.events.append('lan_remote_pending_created', 'daemon', agentId, { display_name: agentId });
    log.info(`[lan-bridge] 生成待连接 token for ${agentId}`);
    return { ok: true, agent_id: agentId, token, display_name: agentId };
  }

  _json(res, code, data) {
    if (res.headersSent) return false;
    // 必须带 CORS 头:浏览器(GUI WebView)跨源 fetch 到 daemon,缺它会报 "Failed to fetch"
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
      'access-control-allow-headers': 'content-type,authorization',
    });
    res.end(JSON.stringify(data));
    return true;
  }

  // 机器标识匹配:大小写/标点不敏感(agent.remote.host 可能是 host-b,注册名是 host-b)
  findRemote(hostId) {
    let rec = this.remotes.get(hostId);
    if (!rec) {
      const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const key = [...this.remotes.keys()].find((k) => norm(k) === norm(hostId));
      if (key) rec = this.remotes.get(key);
    }
    return rec;
  }

  // 切到终端前,先让远端的聊天 worker 退出(否则它占着同一个原生会话,终端 --resume 会失败)
  async stopRemote(agent, sessionId) {
    const hostId = (agent && agent.remote && agent.remote.host) || (agent && agent.id);
    const rec = this.findRemote(hostId);
    if (!rec) return false;
    try {
      const r = await fetch(`${rec.url}/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rec.token || ''}` },
        body: JSON.stringify({ session_id: sessionId }),
      });
      if (!r.ok) return false;
      // 等远端 worker 真的退出:否则终端 --resume 会报 "Session ID ... is already in use"
      for (let i = 0; i < 20; i++) {
        try {
          const h = await fetch(`${rec.url}/health`, { headers: { authorization: `Bearer ${rec.token || ''}` } }).then((x) => x.json());
          if (!((h && h.workers) || []).some((w) => w.session_id === sessionId)) return true;
        } catch {}
        await new Promise((res) => setTimeout(res, 300));
      }
      return true;
    } catch {
      return false;
    }
  }

  // 供 supervisor 调用:把 prompt 转发到远端,流式接收 SSE 事件并落到本地 EventLog。
  // 返回 { ok, dispatched } 让 supervisor 与本地路径返回一致;失败抛错让 supervisor 透传。
  async dispatchToRemote({ agent, text, sessionId, actor = 'ronnie', effort = 'medium', mode = 'auto', kind = 'task', taskId = null, resume = false }) {
    // 机器标识:优先 agent.remote.host(可多 agent 共用一台机器),fallback agent.id
    // 一台 Mac Studio 上可有多个 Agent(不同目录/人设),它们 remote.host 都指向同一台机器
    const hostId = (agent.remote && agent.remote.host) || agent.id;
    let rec = this.remotes.get(hostId);
    if (!rec) {
      // agent.remote.host 可能来自 hc 机器名(host-b),而 LAN 注册的是 host-b —— 忽略大小写/标点再找一次
      const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const key = [...this.remotes.keys()].find((k) => norm(k) === norm(hostId));
      if (key) rec = this.remotes.get(key);
    }
    if (!rec) throw new Error(`remote agent 未注册: ${hostId}`);
    // 注意:不查 rec.status。daemon 重启后远端默认 offline(等心跳),但 URL/token 都在,
    // 直接发起请求即可——真连不上会由 HTTP 层报错(connect refused / timeout)。
    // 乐观置 online:心跳清扫在 30s 无心跳后会标回 offline,真挂了不会一直显示 online
    if (rec.status !== 'online') {
      rec.status = 'online';
      log.info(`[lan-bridge] ${hostId} dispatch 乐观置 online`);
    }
    const sess = this.sessions.get(sessionId) || { agentId: agent.id, claudeSessionId: null };
    // 内存里没有(daemon 重启 / 刚从终端切回)时,用会话文件里持久化的原生会话 id
    if (!sess.claudeSessionId && resume) {
      try { sess.claudeSessionId = store.loadTalkSession(sessionId)?.agent_session_id || null; } catch {}
    }
    sess.lastEventTs = Date.now();
    this.sessions.set(sessionId, sess);

    // 给 GUI 一个 worker_dispatched 提示(与本地路径一致)
    const payload = { worker: agent.id, kind, remote: true };
    if (taskId) payload.task_id = taskId;
    this.events.append('worker_dispatched', 'daemon', sessionId, payload);

    // 组装远端请求:session_id 由控制器生成,远端不另起;claude_session_id 用于 resume
    // 新会话(resume=false)必须传 null claude_session_id——即使 sessions 表残留旧 id
    // (talk id 撞号场景),也不该 resume 旧会话串上下文。
    const reqBody = {
      session_id: sessionId,
      agent_id: hostId, // 机器标识(远端不校验,仅语义),允许多 agent 共享一台机器
      text,
      effort, mode, kind,
      task_id: taskId,
      cwd: agent.cwd || null,
      framework: agent.framework,
      claude_session_id: resume ? sess.claudeSessionId : null,
      resume,
    };
    const urlObj = new URL(`${rec.url}/prompt`);
    return new Promise((resolve, reject) => {
      const headers = {
        'content-type': 'application/json',
        'authorization': `Bearer ${rec.token || ''}`,
        'accept': 'text/event-stream',
      };
      let settled = false;
      let gotFirstEvent = false;
      let firstEventTimer = null;
      let idleTimer = null;
      const settle = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        clearTimeout(firstEventTimer);
        clearTimeout(idleTimer);
        fn(val);
      };
      // 连接超时:远端挂死(socket 没建)时 60s 内 reject
      const connectTimer = setTimeout(() => {
        req.destroy(new Error('remote /prompt 连接超时(60s)'));
      }, 60000);
      // idle 超时:已开始流式输出后,30 分钟没新 chunk 视为挂起
      const resetIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          req.destroy(new Error('remote /prompt idle 超时(30min)'));
        }, 30 * 60 * 1000);
      };
      const req = http.request({
        protocol: urlObj.protocol,
        hostname: urlObj.hostname,
        port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
        path: urlObj.pathname + urlObj.search,
        method: 'POST',
        headers,
        timeout: 0, // 不超时,等远端流走完
      }, (res2) => {
        clearTimeout(connectTimer);
        // 注意:这里不能 settle。收到响应头只代表连接建立;
        // 如果之后远端不发任何事件,必须让首次事件超时能 reject,
        // 否则 Promise 永远不结束,前端三个点会一直转。
        if (res2.statusCode !== 200) {
          let buf = '';
          res2.on('data', (c) => { buf += c.toString(); });
          res2.on('end', () => settle(reject, new Error(`remote /prompt HTTP ${res2.statusCode}: ${buf.slice(0, 200)}`)));
          return;
        }
        // 首次事件超时:连接成功但 120s 内一个事件都没有 → 判定远端没接住
        firstEventTimer = setTimeout(() => {
          if (!gotFirstEvent) req.destroy(new Error('remote /prompt 首次响应超时(120s)'));
        }, 120000);
        let buf = '';
        res2.setEncoding('utf8');
        res2.on('data', (chunk) => {
          if (!gotFirstEvent) {
            gotFirstEvent = true;
            clearTimeout(firstEventTimer);
          }
          resetIdle();
          buf += chunk;
          // SSE 事件以 \n\n 分隔;按 data: 行解析 JSON
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const ev = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            this._handleRemoteEvent(agent.id, sessionId, ev, sess);
          }
        });
        res2.on('end', () => {
          if (buf.trim()) this._handleRemoteEvent(agent.id, sessionId, buf, sess);
          this.events.append('worker_settled', 'daemon', sessionId, { reason: 'remote_stream_end', remote: true });
          settle(resolve, { ok: true, dispatched: true });
        });
        res2.on('error', (e) => settle(reject, new Error(`remote /prompt 流异常: ${e.message}`)));
        resetIdle();
      });
      req.on('error', (e) => settle(reject, new Error(`remote /prompt 请求失败: ${e.message}`)));
      try {
        req.write(JSON.stringify(reqBody));
        req.end();
      } catch (e) {
        settle(reject, new Error(`remote /prompt 写入失败: ${e.message}`));
      }
    });
  }

  _handleRemoteEvent(agentId, sessionId, rawEvent, sess) {
    // SSE event 可能多行,只取 data: 行
    const dataLines = [];
    for (const line of rawEvent.split('\n')) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return;
    let ev;
    try { ev = JSON.parse(dataLines.join('\n')); } catch { return; }
    sess.lastEventTs = Date.now();
    // 远端把 CC/Codex 的 init 事件带回来,记录 claude_session_id 用于下次 resume
    if (ev.type === 'system' && ev.subtype === 'init' && ev.session_id) {
      const changed = sess.claudeSessionId !== ev.session_id;
      sess.claudeSessionId = ev.session_id;
      this.sessions.set(sessionId, sess);
      // 落进 talk/<id>/session.json,切终端/重启后仍能 --resume(无缝衔接)
      if (changed) { try { actions.setAgentSession(sessionId, { agent_session_id: ev.session_id }); } catch {} }
    }
    if (ev.type === 'thread.started' && ev.thread_id) {
      const changed = sess.claudeSessionId !== ev.thread_id;
      sess.claudeSessionId = ev.thread_id;
      this.sessions.set(sessionId, sess);
      if (changed) { try { actions.setAgentSession(sessionId, { agent_session_id: ev.thread_id }); } catch {} }
    }
    // 远端 Claude 手动模式的工具授权:登记到 supervisor 的审批表,用户决定后转回远端
    if (ev.kind === 'approval_requested') {
      const p = ev.payload || {};
      const agent = store.loadAgent(agentId);
      const hostId = (agent && agent.remote && agent.remote.host) || agentId;
      if (p.id && this.approvalHost) {
        this.approvalHost.registerRemoteApproval(
          { ...p, agentId, sessionId, remote: true },
          async (decision) => {
            const rec = this.findRemote(hostId);
            if (!rec) return false;
            try {
              const r = await fetch(`${rec.url}/approval`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', authorization: `Bearer ${rec.token || ''}` },
                body: JSON.stringify({ session_id: sessionId, request_id: p.requestId, decision }),
              });
              return r.ok;
            } catch {
              return false;
            }
          },
        );
      }
    } else if (ev.kind === 'approval_resolved') {
      // 远端进程退出时会把没答的审批作废,本地也要摘掉,否则界面上留着点不掉的卡片
      const p = ev.payload || {};
      if (p.id && this.approvalHost && this.approvalHost.approvals) this.approvalHost.approvals.delete(p.id);
    }
    // 透传到 EventLog(让 GUI SSE 链路直接看到);同时落 session.json / task.json
    let messageTs = null;
    if (ev.kind === 'session_message' || ev.kind === 'chat_message') {
      const m = ev.payload || {};
      const msg = { ts: ev.ts || new Date().toISOString(), role: m.role, content: m.content || '' };
      messageTs = msg.ts;
      if (m.tools && m.tools.length) msg.tools = m.tools;
      if (m.result) msg.result = m.result;
      if (m.attachments && m.attachments.length) msg.attachments = m.attachments;
      // 写文件 + append EventLog(supervisor 的 _onAssistant 也这么干)
      try {
        if (ev.kind === 'chat_message') {
          // 直接写 talk/<sid>/session.json,不依赖 actions(避免循环依赖)
          const file = P.talkSessionFile(sessionId);
          const sessData = JSON.parse(fs.readFileSync(file, 'utf8'));
          sessData.messages = sessData.messages || [];
          sessData.messages.push(msg);
          sessData.updated_at = new Date().toISOString();
          atomicWriteJsonString(file, JSON.stringify(sessData, null, 2));
        } else if (ev.task_id) {
          const sessFile = P.sessionFile(ev.task_id, sessionId);
          const sessData = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
          sessData.messages = sessData.messages || [];
          sessData.messages.push(msg);
          atomicWriteJsonString(sessFile, JSON.stringify(sessData, null, 2));
        }
      } catch (e) {
        log.warn(`[lan-bridge] 落盘消息失败: ${e.message}`);
      }
    }
    if (ev.kind === 'chat_finished' || ev.kind === 'session_finished') {
      try {
        if (ev.kind === 'chat_finished') {
          // 聊天场景:CC 回复完成 ≠ 对话结束。本地 CC 回复后不标 finished(会话保持 active 可续聊),
          // 远端保持行为一致——不把 status 改成 finished,避免"反馈一次就变成已结束"。
          // 只更新 updated_at(时间戳仍前进,排序/最近会话判断正常)。
          const file = P.talkSessionFile(sessionId);
          const data = JSON.parse(fs.readFileSync(file, 'utf8'));
          data.updated_at = new Date().toISOString();
          atomicWriteJsonString(file, JSON.stringify(data, null, 2));
        } else if (ev.task_id) {
          const sessFile = P.sessionFile(ev.task_id, sessionId);
          const data = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
          data.status = ev.payload?.status || 'finished';
          atomicWriteJsonString(sessFile, JSON.stringify(data, null, 2));
        }
      } catch (e) {
        log.warn(`[lan-bridge] 落盘 finish 失败: ${e.message}`);
      }
    }
    // EventLog.append 会自动 fan-out 到 SSE 客户端;但需要把 ev 调整为 { kind, actor, target, payload } 形式
    // 消息额外带 ts:远端生成时间。否则 EventLog 用本机收到时间,
    // 远端慢/重连时上一轮回复会晚于用户下一条指令,排序就会把指令顶到上一轮前面。
    try {
      const payload = { ...(ev.payload || {}) };
      if (messageTs) payload.ts = messageTs;
      this.events.append(ev.kind, ev.actor || agentId, sessionId, payload);
    } catch (e) {
      log.warn(`[lan-bridge] append event 失败: ${e.message}`);
    }
  }
}

module.exports = { LanBridge, safeTokenEqual };