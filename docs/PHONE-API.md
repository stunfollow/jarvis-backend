# Phone Hub API (`/agent/*`)

`aw-lan-agent` provides the following endpoints to the phone; the mobile App does not distinguish local / remote.

- Base URL: `http://<host>:<port>`
- Authentication: `Authorization: Bearer <phone_token>`; WebSocket can use `?token=<phone_token>`
- All responses are JSON; SSE endpoints use `text/event-stream`
- `GET /health` requires no authentication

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

`resolveAgent` supports matching any of `id`, `workbench_id`, `phone_id`, `display_name`, `name`, `aliases`.

---

## Conversations

### `GET /agent/conversations`

Returns an array, sorted by `updated_at` descending:

```json
[
  {
    "id": "talk-2026-11-25-151511-867",
    "title": "MBP · Example conversation",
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

Native session titles (Claude `custom-title` / `agent-name`) override the local title.

### `POST /agent/conversations`

```json
{ "title": "optional", "agentId": "host-a.Jarvis", "mode": "auto" }
```

Returns the newly created conversation object. If `agentId` is omitted, `default_agent_id` is used.

### `GET /agent/conversations/:id`

Returns a single conversation; it first hydrates the native transcript.

### `PATCH /agent/conversations/:id`

```json
{ "title": "New title", "mode": "manual", "effort": "high" }
```

`title` goes through `renameChatSession`; `mode` / `effort` etc. are written directly to the conversation. Returns `{ "ok": true }`.

### `DELETE /agent/conversations/:id`

Stops generation, stops the terminal, and deletes the conversation. Returns `{ "ok": true }`.

---

## Messages

### `GET /agent/conversations/:id/messages`

```json
{ "messages": [ { "role": "user", "content": "..." }, { "role": "assistant", "content": "...", "tools": [] } ] }
```

### `POST /agent/conversations/:id/messages` (SSE)

Request:

```json
{ "text": "Hello", "mode": "manual", "effort": "medium" }
```

`mode`: `manual` / `auto` / `full`; if omitted, the conversation or Agent default is used.

Response events:

| event | data | Description |
| --- | --- | --- |
| `delta` | `{ "text": "chunk" }` | Token-level delta |
| `tool` | `{ "name": "Bash", "detail": "{...}" }` | Tool call |
| `approval` | Approval object (see below) | Approval required in manual mode |
| `approval_done` | `{ "id", "decision", "ok" }` | Approval result |
| `done` | `{}` | End of this round |
| `error` | `{ "message": "..." }` | This round failed |

Notes:

- When the phone file workspace is configured and the inbox has files, the server prepends a section describing the file paths to the prompt.
- Disconnecting the phone's SSE does not abort the remote Agent; call `/stop` to stop it.
- Timeout is 180 seconds.

---

## Control

### `POST /agent/conversations/:id/stop`

Stops the current generation, keeping the conversation. `{ "ok": true }`.

### `POST /agent/conversations/:id/compact`

Runs `/compact`. Returns 409 on failure.

### `POST /agent/conversations/:id/switch-runtime`

```json
{ "runtime": "structured" }
```

`structured` (chat) or `terminal` (TUI).

---

## Terminal

### `GET /agent/conversations/:id/terminal`

```json
{ "terminal": { "id": "t1", "...": "..." }, "info": { "finished_ms": null } }
```

`info` may be `null`; a non-empty `finished_ms` means it has ended.

### `POST /agent/conversations/:id/terminal`

```json
{ "cols": 100, "rows": 32 }
```

Starts the terminal and returns the terminal object.

### `POST /agent/conversations/:id/terminal/kill`

Ends the terminal.

### WebSocket `GET /agent/conversations/:id/terminal/ws?cols=100&rows=32&token=...`

Upgrades to a terminal WebSocket; for the binary frame protocol, see `lib/terminal-ws.js`.

---

## File workspace

Per-conversation directories: `<phone_home>/<talkId>/inbox` and `outbox`.

### `GET /agent/conversations/:id/files`

```json
[ { "name": "a.txt", "size": 12 } ]
```

### `POST /agent/conversations/:id/files`

```json
{ "name": "a.txt", "data": "<base64>", "scope": "inbox" }
```

Returns `{ name, size, path }`. File names are sanitized with basename and invalid character cleanup.

### `GET /agent/conversations/:id/files/:scope/:name`

Returns base64: `{ name, size, data }`.

### `DELETE /agent/conversations/:id/files/:scope/:name`

Deletes the file.

---

## Native sessions

### `GET /agent/sessions?agentId=host-a.Jarvis&limit=300`

```json
{ "sessions": [ { "id": "ab6b...", "title": "...", "updated_at": "...", "source": "claude" } ] }
```

The Claude title prefers the last `custom-title` / `agent-name` at the end of the transcript, falling back to the first user message.

### `POST /agent/sessions/resume`

```json
{ "sessionId": "ab6b...", "agentId": "host-a.Jarvis", "title": "optional" }
```

If a conversation for the same native session already exists, it is returned directly; otherwise a new conversation is created and bound to `agent_session_id`.

---

## Approvals

### `GET /agent/approvals?sessionId=<id>`

```json
{
  "approvals": [
    {
      "id": "talk-...:request-id",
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

`decision`: `accept` / `acceptForSession` / `decline` / `cancel`.

Returns `{ ok, sessionId }`; returns 404 if the approval does not exist.

---

## Health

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
