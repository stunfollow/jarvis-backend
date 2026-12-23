# Test Record

Date: 2026-11-25
Environment: macOS, Node v22.21, Claude Code 2.1.329
Method: Local loopback (lan-agent listening on 127.0.0.1:3941, registered to a local test controller on 3931)
Test data: `/tmp/jarvis-lan-test` (not in the repository)

> This round did not include real-device / cross-machine tests; before going live, run through `docs/TESTING.md` again on host-a.

---

## Passing items

### 1. Registration / heartbeat

- `POST /api/lan/register` with `features` + `agents` succeeds
- `heartbeat` every 10 seconds succeeds
- The controller test fork can see `TestLan`'s remote registration

### 2. Phone API

- `GET /agent/agents` returns `Test.Jarvis`
- `POST /agent/conversations` creates `talk-2026-11-25-155138-541`
- `POST /agent/conversations/:id/messages` streams back:
  - `delta` token by token: `PH` `ONE` `-` `RE` `GR` `ESSION` `-` `OK`
  - `done`
- `GET /agent/conversations/:id/messages` can read the full history
- History is preserved after refresh (messages are materialized from events)

### 3. Native sessions

- `GET /agent/sessions` lists Claude sessions in the `/tmp` working directory
  - Before the fix, it was empty due to the `/tmp` → `/private/tmp` symlink; works normally after adding the realpath fallback
- `POST /agent/sessions/resume` returns the existing conversation without creating a duplicate

### 4. Terminal

- `POST /agent/conversations/:id/terminal` starts `t1`
- `GET .../terminal` returns terminal + info
- WebSocket connects to the terminal and receives initial output (measured 1294 bytes)

### 5. Phone manual mode approval

Flow: send "Use bash to run touch /tmp/approve-lan-test, then reply only MANUAL-OK", `mode=manual`.

Result:

```
APPROVAL {"id":"talk-...:08af...","kind":"command","summary":"touch /tmp/approve-lan-test",...}
RESOLVE {"ok":true,"sessionId":"talk-..."}
SSE: tool → approval → approval_done → delta MAN UAL - OK → done
FILE /tmp/approve-lan-test = true
```

Notes:

- Before the fix, `--permission-mode default` was treated as auto-approve in Claude Code 2.1, so approvals never appeared.
- After changing to `--permission-mode manual`, `control_request` is properly converted to `approval`, and the tool executes after phone approval.

### 6. Controller legacy endpoint `/prompt`

- New session `ctrl-1795593253`: received `worker_dispatched` → `system/init` →
  `chat_message CTRL-OK` → `chat_finished`
- Long conversation reuses the same worker normally
- Framework loaded successfully from `data_dir/frameworks`

### 7. Controller manual approval

- `mode=manual` triggers `approval_requested`
- `POST /approval` approves using `request_id`
- Tool executes, returning `chat_message CTRL-MANUAL-OK` + `chat_finished`
- `/tmp/ctrl-manual-probe` file is created

### 8. Mode switching

- Switching the same phone conversation from `auto` to `manual`: logs show
  `--permission-mode manual --permission-prompt-tool stdio --resume <id>`, indicating the worker has restarted
- Switching back to `auto`: `--permission-mode bypassPermissions`

### 9. `npm run check`

```bash
node --check bin/aw-lan-agent.js
node --check lan/phone-api.js
node --check lan/core-host.js
node --check lan/sessions.js
node --check lan/files.js
```

All pass.

---

## Not covered / pending real-device verification

- host-a real machine: cross-machine registration, heartbeat, direct phone connection, Tailscale latency
- Actual mobile App connection to lan-agent (this round only tested HTTP/SSE/WS contracts)
- Interactive input over the terminal WebSocket, window resize
- Remote path for Codex Agents
- Reconnect after disconnection, session recovery after daemon restart or lan-agent restart
- PC and phone operating the same remote conversation at the same time (currently starts two workers; see README known limitations)

---

## Retest commands (abridged)

```bash
# 1. Start
node bin/aw-lan-agent.js --config ~/.jarvis-lan/config.json

# 2. Health
curl -s http://127.0.0.1:7791/health | jq .

# 3. Phone Agent
curl -s -H "Authorization: Bearer $PHONE_TOKEN" http://127.0.0.1:7791/agent/agents | jq .

# 4. Phone streaming
curl -sN -H "Authorization: Bearer $PHONE_TOKEN" -H 'content-type: application/json' \
  -d '{"text":"Reply only LAN-OK"}' \
  http://127.0.0.1:7791/agent/conversations/<id>/messages

# 5. Controller legacy endpoint
curl -sN -H "Authorization: Bearer $CONTROLLER_TOKEN" -H 'content-type: application/json' \
  -d '{"session_id":"ctrl-test","text":"Reply only PC-OK","framework":"claude-code","cwd":"/path"}' \
  http://127.0.0.1:7791/prompt
```
