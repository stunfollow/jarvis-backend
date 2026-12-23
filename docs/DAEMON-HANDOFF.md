# Workbench daemon 侧改动交接

目标：本仓库的 lan-agent 接管“远端 Agent 服务”后，PC Workbench 和手机 JARVIS 能连接同一台远端机器，且不出现两套会话历史。本文列出 daemon / lan-bridge 需要补的能力。

基线：Workbench v4.5.21（commit `d7cdb42`），lan-agent 内嵌同版本核心。

---

## 0. 远端结构（前提）

```
host-a 远端
  aw-lan-agent（一个 pm2 进程）
    ├─ 控制器 API   /prompt /stop /approval /cleanup /health
    ├─ 手机 API     /agent/*
    └─ Workbench 核心（store / supervisor / transcripts / terminal）
       data_dir: ~/.jarvis-lan
```

远端不装 Workbench App、不跑 daemon、不跑 dashboard-hub。
my-pc 本机仍是 Workbench App + daemon，另加 phone-gateway（只代理本机）。

---

## P0：不做则 PC / 手机看到的远端会话会分叉

### P0-1 注册与心跳接受 v2 能力字段

`lib/lan-bridge.js`：

- `/api/lan/register`、`/api/lan/heartbeat` 接收并持久化：
  - `features`: `phone_api` / `sessions_v2` / `terminal_ws` / `approvals`
  - `agents`: `[{ id, workbench_id, display_name, framework, cwd }]`
- `/api/lan/agents` 返回 capabilities。
- 保留现有 token 校验。v4.5.21 已收紧“重复注册 / 注销”的 token 校验，远端和控制器必须使用同一个 `controller_token`。
- 没有 `features` 的旧远端继续走旧逻辑，不能因此报错。

验收：旧远端照常上线；新远端注册后 PC 能看到 features 与 agents 列表。

### P0-2 远端会话统一代理

现在 PC 走 `/prompt`，手机走 `/agent/*`。远端 lan-agent 的旧 `/prompt` 路径不写 Workbench `store` 的话题库，因此：

- PC 在 Workbench 看到的是控制器本地记录；
- 手机在远端看到的是远端 `store`；
- 同一个 `session_id` 可能在两边各有一份历史，甚至两个 worker。

推荐做法：

1. 控制器生成 `session_id` 并随 `/prompt` 传给远端（现有行为）。
2. 远端第一次收到某 `session_id` 时，在本地 `store` 建/绑定同名 talk；后续 `/prompt` 复用同一个 talk。
3. daemon 对 “remote agent + `sessions_v2`” 的以下接口代理到远端：
   - `GET /agent/conversations`
   - `GET /agent/conversations/:id`
   - `GET /agent/conversations/:id/messages`
   - `PATCH /agent/conversations/:id`
   - `DELETE /agent/conversations/:id`
   - `GET /agent/conversations/:id/events?since=`（新增，用于 SSE 重放）
4. 控制器 `/api/talks`、`/api/talks/:id`、`/messages`、`PATCH/DELETE` 对这类远端 Agent 直接转发，不要再写第二份消息历史。
5. 如果希望不改远端，另一条路是 daemon 用远端 `phone_token` 代理 `/agent/*`；但不推荐把 phone token 再复制给 daemon，建议让 lan-agent 同时接受 `controller_token` 调用 `/agent/*`，或新增一套控制器鉴权的 `/sessions/*` 别名。

验收：

- PC 新建话题 → 手机看到同一 `id`、同一标题、同一消息。
- 手机新建话题 → PC 打开后能看到同一 `id`、同一消息。
- 两边先后发消息，历史不重复、不丢。
- PC 和手机对同一话题不会同时起两个 worker。

### P0-3 原生会话代理

`/api/agents/:id/native-sessions` 对 remote agent 代理远端的：

- `GET /agent/sessions?agentId=...`
- `POST /agent/sessions/resume`

这样 PC 的 `/resume` 选择器和手机看到同一批 Claude/Codex 原生会话。

### P0-4 审批代理

- 远端会话的批准/拒绝代理到远端 `/agent/approvals/:id` 或旧 `/approval`。
- 控制器现有的审批列表合并远端审批，`id` 保持远端原值，避免点击后找不到。
- 远端审批的 `sessionId` 与统一后的 `session_id` 一致。

### P0-5 远端模式切换要真正生效

现状：旧 `/prompt` 远端 worker 启动后，`--permission-mode` 只在进程参数里。PC 从自动切手动/完整时，如果不重启 worker，模式不会变。

需要：

- 记录每个远端 worker 的 `spawnMode`。
- `/prompt` 收到的 `mode` 与 `spawnMode` 不同且 Claude `needsRestart` 时，先 `/stop` 远端 worker，再带 `claude_session_id` / `resume` 重新启动。
- Codex app-server 同理，切模式时重启或下发对应配置。
- 这与本仓库 `lib/providers/claude-code.js` 的 `spawnMode` / `needsRestart` 逻辑保持一致。

注意：Claude Code 2.1 起合法权限模式是 `manual` / `auto` / `bypassPermissions` 等，**旧值 `default` 会被当成自动放行**。本仓库已修正为 `manual`；daemon 侧如自己拼参数也要改。

---

## P1：体验与运维

1. **Agent 自动注册**：远端注册带 `agents`，daemon 自动 upsert 到 `store`（`remote.host/url/token`），GUI 不用手工配 Agent。
2. **终端租约**：手机 TUI 直连远端时，PC 的 hc 终端与远端服务终端要互斥/租约，避免同一原生会话两个终端同时写。
3. **headless host 入口**：把本仓库 `lan/core-host.js` 的能力上移到 Workbench 核心，提供“只初始化核心、不启动 GUI/产品模块”的入口，减少远端重复代码；不阻塞当前交付。
4. **事件重放**：为远端话题提供 `since` 游标，手机/PC 断线重连后补事件，而不是只靠当前 SSE。
5. **运行状态上报**：heartbeat 带 `workers` / `chat_workers` / 版本号，PC 能看到远端负载与版本。

---

## 不需要改

- `lib/supervisor.js`、`lib/providers/*`、`lib/store.js`、`lib/actions.js`、`lib/agent-transcripts/*`、审批核心逻辑（本仓库已复用并打小补丁）
- 手机 API 路由本身（由 lan-agent / phone-gateway 提供，保持 `/agent/*` 向后兼容）
- 语音桥、tasks、todo、calendar、飞书等本机产品模块

---

## 兼容与验收清单

- [ ] 旧版远端（不带 features）注册、心跳、`/prompt`、`/stop`、`/approval` 不受影响
- [ ] 新版远端注册后被标记 `sessions_v2`
- [ ] PC 与手机看到同一远端话题 id / 标题 / 消息
- [ ] PC `/resume` 与手机原生会话列表一致
- [ ] 远端手动模式能弹出审批；批准后工具执行；拒绝后工具不执行
- [ ] 远端模式切换后 `spawnMode` 与实际进程参数一致
- [ ] 远端重启后，未完成话题不会出现重复历史或双 worker
