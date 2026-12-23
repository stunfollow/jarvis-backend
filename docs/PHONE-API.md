# 手机 Hub API（`/agent/*`）

lan-agent 和本机 phone-gateway 对手机暴露同一套接口。手机 App 不区分本机/远端。

- 基础地址：`http://<host>:<port>`
- 鉴权：`Authorization: Bearer <phone_token>`；WebSocket 可用 `?token=<phone_token>`
- 所有响应 JSON；SSE 接口为 `text/event-stream`
- `GET /health` 不需要鉴权

---

## Agent

### `GET /agent/agents`

```json
{
  "agents": [
    {
      "id": "host-a.Jarvis",
      "name": "host-a.Jarvis",
      "framework": "claude-code",
      "dir": "/Users/you/work",
      "online": true,
      "remote": false,
      "aliases": ["m1-jarvis"]
    }
  ]
}
```

`resolveAgent` 支持 `id`、`workbench_id`、`phone_id`、`display_name`、`name`、`aliases` 任一匹配。

---

## 话题

### `GET /agent/conversations`

返回数组，按 `updated_at` 倒序：

```json
[
  {
    "id": "talk-2026-11-25-151511-867",
    "title": "MBP · 示例话题",
    "agentId": "host-a.Jarvis",
    "agentName": "host-a.Jarvis",
    "updatedAt": "2026-11-25T07:15:11.000Z",
    "createdAt": "2026-11-25T07:00:00.000Z",
    "messageCount": 4,
    "status": "active",
    "runtime": "structured",
    "source": "lan-agent"
  }
]
```

原生会话标题（Claude `custom-title` / `agent-name`）会覆盖本地标题；标题语义见 `jarvis-phone/WORKBENCH-PATCH.md`。

### `POST /agent/conversations`

```json
{ "title": "可选", "agentId": "host-a.Jarvis", "mode": "auto" }
```

返回新建的话题对象。`agentId` 省略时用 `default_agent_id`。

### `GET /agent/conversations/:id`

返回单个话题；会先 hydrate 原生 transcript。

### `PATCH /agent/conversations/:id`

```json
{ "title": "新标题", "mode": "manual", "effort": "high" }
```

`title` 走 `renameChatSession`；`mode` / `effort` 等直接写到话题。返回 `{ "ok": true }`。

### `DELETE /agent/conversations/:id`

停止生成、停止终端、删除话题。返回 `{ "ok": true }`。

---

## 消息

### `GET /agent/conversations/:id/messages`

```json
{ "messages": [ { "role": "user", "content": "..." }, { "role": "assistant", "content": "...", "tools": [] } ] }
```

### `POST /agent/conversations/:id/messages`（SSE）

请求：

```json
{ "text": "你好", "mode": "manual", "effort": "medium" }
```

`mode`：`manual` / `auto` / `full`；省略时用话题或 Agent 的默认值。

响应事件：

| event | data | 说明 |
| --- | --- | --- |
| `delta` | `{ "text": "片段" }` | token 级增量 |
| `tool` | `{ "name": "Bash", "detail": "{...}" }` | 工具调用 |
| `approval` | 审批对象（见下） | 手动模式下需要批准 |
| `approval_done` | `{ "id", "decision", "ok" }` | 审批结果 |
| `done` | `{}` | 本轮结束 |
| `error` | `{ "message": "..." }` | 本轮失败 |

补充：

- 已配置手机文件工作区且 inbox 有文件时，服务端会在 prompt 前面加一段文件路径说明。
- 手机断开 SSE 不会中止远端 Agent；要停止请调 `/stop`。
- 超时 180 秒。

---

## 控制

### `POST /agent/conversations/:id/stop`

停止当前生成，保留话题。`{ "ok": true }`。

### `POST /agent/conversations/:id/compact`

执行 `/compact`。失败返回 409。

### `POST /agent/conversations/:id/switch-runtime`

```json
{ "runtime": "structured" }
```

`structured`（聊天）或 `terminal`（TUI）。

---

## 终端

### `GET /agent/conversations/:id/terminal`

```json
{ "terminal": { "id": "t1", "...": "..." }, "info": { "finished_ms": null } }
```

`info` 可能为 `null`；`finished_ms` 非空表示已结束。

### `POST /agent/conversations/:id/terminal`

```json
{ "cols": 100, "rows": 32 }
```

启动终端，返回终端对象。

### `POST /agent/conversations/:id/terminal/kill`

结束终端。

### WebSocket `GET /agent/conversations/:id/terminal/ws?cols=100&rows=32&token=...`

升级为终端 WebSocket；协议与 Workbench 终端一致。

---

## 文件工作区

每个话题目录：`<phone_home>/<talkId>/inbox` 和 `outbox`。

### `GET /agent/conversations/:id/files`

```json
[ { "name": "a.txt", "size": 12 } ]
```

### `POST /agent/conversations/:id/files`

```json
{ "name": "a.txt", "data": "<base64>", "scope": "inbox" }
```

返回 `{ name, size, path }`。文件名会做 basename 和非法字符清理。

### `GET /agent/conversations/:id/files/:scope/:name`

返回 base64：`{ name, size, data }`。

### `DELETE /agent/conversations/:id/files/:scope/:name`

删除文件。

---

## 原生会话

### `GET /agent/sessions?agentId=host-a.Jarvis&limit=300`

```json
{ "sessions": [ { "id": "ab6b...", "title": "...", "updated_at": "...", "source": "claude" } ] }
```

Claude 标题优先取 transcript 末尾 `custom-title` / `agent-name`，没有才用第一条用户消息。

### `POST /agent/sessions/resume`

```json
{ "sessionId": "ab6b...", "agentId": "host-a.Jarvis", "title": "可选" }
```

已有同原生会话的话题则直接返回；否则新建话题并绑定 `agent_session_id`。

---

## 审批

### `GET /agent/approvals?sessionId=<id>`

```json
{
  "approvals": [
    {
      "id": "talk-...:请求id",
      "sessionId": "talk-...",
      "agentId": "host-a.Jarvis",
      "kind": "command",
      "summary": "touch /tmp/x",
      "command": "touch /tmp/x",
      "cwd": "/path",
      "reason": "...",
      "startedAtMs": 1795592228292
    }
  ]
}
```

### `POST /agent/approvals/:id`

```json
{ "decision": "accept" }
```

`decision`：`accept` / `acceptForSession` / `decline` / `cancel`。

返回 `{ ok, sessionId }`；审批不存在返回 404。

---

## 健康

### `GET /health`

```json
{
  "ok": true,
  "status": "healthy",
  "service": "lan-agent",
  "host": "host-a",
  "features": { "phone_api": true, "sessions_v2": true, "terminal_ws": true, "approvals": true },
  "agents": 1,
  "workers": 0
}
```
