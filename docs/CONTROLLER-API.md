# 控制器 API（Workbench daemon → lan-agent）

这是 PC 端 Workbench 仍在使用的旧契约，用来保证远端升级后 PC 连接不中断。
手机不走这些接口，手机走 `/agent/*`。

- 鉴权：`Authorization: Bearer <controller_token>`
- 除注册/心跳外，均由 Workbench daemon 的 LAN Bridge 调用
- `GET /health` 不需要鉴权

---

## 注册与心跳（lan-agent → daemon）

### `POST <controller_url>/api/lan/register`

```json
{
  "agent_id": "host-a",
  "url": "http://100.x.x.x:7791",
  "token": "<controller_token>",
  "pairing_code": "",
  "display_name": "host-a",
  "features": {
    "phone_api": true,
    "sessions_v2": true,
    "terminal_ws": true,
    "approvals": true
  },
  "agents": [
    {
      "id": "host-a.Jarvis",
      "workbench_id": "host-a.Jarvis",
      "display_name": "host-a.Jarvis",
      "framework": "claude-code",
      "cwd": "/Users/you/work"
    }
  ]
}
```

启动时注册；失败会继续运行，控制器稍后上线也能重试。

### `POST <controller_url>/api/lan/heartbeat`

```json
{
  "agent_id": "host-a",
  "features": { "phone_api": true, "sessions_v2": true, "terminal_ws": true, "approvals": true }
}
```

每 10 秒一次；控制器超过 30 秒没收到会标记离线。

`features` / `agents` 是 v4.5.21 之后的新字段：
- 老控制器会忽略它们，现有 PC 连接不受影响。
- 新控制器据此判断远端是否支持新的 `/agent/*`、会话代理、终端 WS、审批。

---

## `POST /prompt`（SSE）

Workbench daemon 发一轮用户消息：

```json
{
  "session_id": "talk-...",
  "agent_id": "host-a",
  "text": "你好",
  "effort": "medium",
  "mode": "auto",
  "kind": "chat",
  "task_id": null,
  "cwd": "/Users/you/work",
  "framework": "claude-code",
  "claude_session_id": "ab6b...",
  "resume": true
}
```

响应 `text/event-stream`，每条 `data:` 是一个 Workbench 事件：

```json
{"kind":"worker_dispatched","actor":"host-a","target":"talk-...","payload":{"framework":"claude-code","remote":true},"ts":"..."}
{"kind":"chat_message","actor":"talk-...","target":"talk-...","payload":{"role":"assistant","content":"...","tools":[]},"ts":"..."}
{"kind":"chat_finished","actor":"talk-...","target":"talk-...","payload":{"status":"finished"},"ts":"..."}
{"kind":"remote_error","actor":"host-a","target":"talk-...","payload":{"message":"..."},"ts":"..."}
```

同一 `session_id` 的后续 `/prompt` 会复用常驻 worker（Claude stdin，Codex 用 resume）。

---

## `POST /stop`

```json
{ "session_id": "talk-..." }
```

杀掉该会话在远端的 worker，返回 `{ "ok": true, "stopped": true }`。
控制器切终端前会先调用它，避免同一个原生会话被聊天 worker 和终端同时占用。

## `POST /approval`

```json
{
  "session_id": "talk-...",
  "request_id": "控制请求 id",
  "decision": "accept"
}
```

`decision` 取 `accept` / `decline` / `cancel`（后两者都按拒绝处理）。
返回 `{ "ok": true, "decision": "accept" }`；会话不在运行返回 404。

## `POST /cleanup`

结束本机所有空闲/活跃 worker，返回 worker 数量。控制器维护时使用。

## `GET /health`

```json
{
  "ok": true,
  "status": "healthy",
  "service": "lan-agent",
  "host": "host-a",
  "pid": 12345,
  "uptime_seconds": 3600,
  "sessions": 0,
  "idle_timeout_seconds": 1800,
  "workers": [],
  "features": { "phone_api": true, "sessions_v2": true, "terminal_ws": true, "approvals": true },
  "agents": 1,
  "chat_workers": 0
}
```

---

## 兼容性

- 旧控制器只依赖 `/prompt`、`/stop`、`/approval`、`/cleanup`、`/health`，本仓库全部保留。
- 新增 `features` / `agents` 只是附加字段，旧控制器忽略即可。
- 远端 `/prompt` 的 framework 查找顺序包含 `data_dir/frameworks`，首次启动会从 `seed/frameworks` 初始化，不依赖 `~/.myagents`。
