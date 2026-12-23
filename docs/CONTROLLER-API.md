# Controller API (desktop controller → lan-agent)

Interface contract for the desktop controller to call lan-agent.
The phone does not use these endpoints; the phone uses `/agent/*`.

- Authentication: `Authorization: Bearer <controller_token>`
- Except for registration/heartbeat, all are called by the controller
- `GET /health` requires no authentication

---

## Registration and heartbeat (lan-agent → daemon)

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

Registers on startup; if it fails, the service keeps running and retries once the controller comes online later.

### `POST <controller_url>/api/lan/heartbeat`

```json
{
  "agent_id": "host-a",
  "features": { "phone_api": true, "sessions_v2": true, "terminal_ws": true, "approvals": true }
}
```

Sent every 10 seconds; the controller marks the agent offline if it has not been received for over 30 seconds.

`features` / `agents` are new fields added after v4.5.21:
- Old controllers ignore them; existing PC connections are unaffected.
- New controllers use them to determine whether the remote supports the new `/agent/*`, session proxy, terminal WS, and approvals.

---

## `POST /prompt` (SSE)

The controller sends one round of user messages:

```json
{
  "session_id": "talk-...",
  "agent_id": "host-a",
  "text": "Hello",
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

Responds with `text/event-stream`; each `data:` is an event:

```json
{"kind":"worker_dispatched","actor":"host-a","target":"talk-...","payload":{"framework":"claude-code","remote":true},"ts":"..."}
{"kind":"chat_message","actor":"talk-...","target":"talk-...","payload":{"role":"assistant","content":"...","tools":[]},"ts":"..."}
{"kind":"chat_finished","actor":"talk-...","target":"talk-...","payload":{"status":"finished"},"ts":"..."}
{"kind":"remote_error","actor":"host-a","target":"talk-...","payload":{"message":"..."},"ts":"..."}
```

Subsequent `/prompt` calls for the same `session_id` reuse the persistent worker (Claude stdin, Codex uses resume).

---

## `POST /stop`

```json
{ "session_id": "talk-..." }
```

Kills the remote worker for that session; returns `{ "ok": true, "stopped": true }`.
The controller calls it before switching to terminal mode, to avoid the same native session being held by both the chat worker and the terminal at once.

## `POST /approval`

```json
{
  "session_id": "talk-...",
  "request_id": "control request id",
  "decision": "accept"
}
```

`decision` is one of `accept` / `decline` / `cancel` (the latter two are both treated as decline).
Returns `{ "ok": true, "decision": "accept" }`; returns 404 if the session is not running.

## `POST /cleanup`

Ends all idle/active workers on this machine and returns the worker count. Used by the controller for maintenance.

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

## Compatibility

- Old controllers rely only on `/prompt`, `/stop`, `/approval`, `/cleanup`, and `/health`; this repository keeps all of them.
- The new `features` / `agents` are just additional fields; old controllers can ignore them.
- The framework lookup order for remote `/prompt` includes `data_dir/frameworks`, initialized from `seed/frameworks` on first start.
