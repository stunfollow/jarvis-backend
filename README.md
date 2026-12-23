# jarvis-backend

Backend Hub for the JARVIS mobile App: a Node.js service `aw-lan-agent` that exposes `/agent/*` endpoints to the phone (Agent list, conversations, SSE streaming chat, approvals, file workspace, terminal, etc.).

- **Local Hub (recommended)**: runs directly on your computer; the phone connects over the LAN or Tailscale
- **Remote Hub**: runs on an always-on server; the phone connects directly, with no relay through your local machine
- Both modes use the same code with different configuration; you can also optionally register the Hub with a desktop controller (see Section 4)

Related repositories: [jarvis-phone](https://github.com/stunfollow/jarvis-phone) (mobile App) · [jarvis-watch](https://github.com/stunfollow/jarvis-watch) (watch App) · [Jarvis-mac](https://github.com/stunfollow/Jarvis-mac) (macOS desktop app)

---

## 1. Structure

```
jarvis-backend/
  bin/
    aw-lan-agent.js          Hub service: phone API (/agent/*) + optional controller API
  lan/
    core-host.js             Initializes the core (loads only the needed libs)
    phone-api.js             Phone API implementation (/agent/*)
    sessions.js              Agent / conversation / message mapping
    files.js                 Phone file workspace
  lib/                       Core implementations: session store, Supervisor, Providers, terminal, etc.
  seed/frameworks/           Framework templates copied to data_dir/frameworks on first start
  config/                    Configuration and pm2 examples
  docs/                      API, testing, and other documentation
```

For the source and licensing of `lib/`, see Section 9.

---

## 2. Quick start (local Hub, from scratch to phone connected)

### 2.1 Prerequisites

- Node.js >= 20
- `claude` installed and runnable from the command line (Claude Code >= 2.1), and logged in
- Pick a port, for example `3933`
- Generate a phone Token: `openssl rand -hex 32`

### 2.2 Install and configure

```bash
git clone https://github.com/stunfollow/jarvis-backend.git
cd jarvis-backend
npm ci

mkdir -p ~/.jarvis-local ~/.jarvis-local/agents
cp config/local-hub.example.json ~/.jarvis-local/config.json
```

Edit `~/.jarvis-local/config.json`:

- `phone_token`: fill in the Token generated above (if empty, all `/agent/*` endpoints return 401)
- `bind`: change to `0.0.0.0` or this machine's Tailscale IP when the phone connects directly (the example defaults to `127.0.0.1`, local access only)
- `advertise_url`: an address the phone can reach, such as `http://<this machine's Tailscale IP>:3933` or `http://<LAN IP>:3933`
- `this_host_id` / `display_name`: the Hub's machine name; the phone uses it to distinguish machines
- `default_agent_id`: the default Agent's `id`; `jarvis` in the example

Create an Agent config file under `~/.jarvis-local/agents/`, for example `~/.jarvis-local/agents/jarvis.json`:

```json
{
  "schema_version": 1,
  "id": "jarvis",
  "display_name": "jarvis",
  "icon": "robot",
  "framework": "claude-code",
  "cwd": "/Users/you/work",
  "capability_tags": [],
  "enabled": true,
  "source": "local",
  "mode": "auto",
  "effort": "medium"
}
```

Field reference:

- `id` must match `default_agent_id` in the config, or you can select it from the Agent list on the phone
- `framework`: `claude-code` or `codex` (on first start, `seed/frameworks/*.json` is copied to `data_dir/frameworks/`)
- `cwd`: default working directory for the Agent to run commands and read/write files; adjust for your machine

### 2.3 Start

```bash
# Run in the foreground first to check the logs
node bin/aw-lan-agent.js --config ~/.jarvis-local/config.json
```

In another terminal, verify:

```bash
curl http://127.0.0.1:3933/health
# The response should include "features":{"phone_api":true,...}
```

Hand it over to pm2:

```bash
cp config/ecosystem.config.example.cjs ~/.jarvis-local/ecosystem.config.cjs
# Adjust cwd / args for your machine's paths
pm2 start ~/.jarvis-local/ecosystem.config.cjs --only aw-lan-agent
pm2 save
```

### 2.4 Connect from the phone

Add a Hub in the mobile App: address `http://<local IP>:3933`, Token `phone_token`. After a manual refresh, you should see the Agent list and be able to chat normally.

- Does not register with a controller or send heartbeats; listens only on a local port and serves `/agent/*` and `/health`
- Measured (macOS, 2026-12-05): ~79 MB idle, ~115 MB during chat; SSE `delta`/`done` and message persistence work normally

---

## 3. Remote Hub (always-on server)

Same code as the local Hub. The only difference is that it is deployed on a machine that is online 24/7, and the phone connects to it directly (no relay through your local machine; turning off your local machine has no effect).

```bash
git clone https://github.com/stunfollow/jarvis-backend.git
cd jarvis-backend
npm ci

mkdir -p ~/.jarvis-lan ~/.jarvis-lan/agents
cp config/local-hub.example.json ~/.jarvis-lan/config.json
# Edit ~/.jarvis-lan/config.json: phone_token, bind, advertise_url,
# this_host_id, display_name, default_agent_id
# Also create the Agent config under ~/.jarvis-lan/agents/ as in 2.2
node bin/aw-lan-agent.js --config ~/.jarvis-lan/config.json
```

Confirm that `curl http://127.0.0.1:3933/health` returns `features.phone_api=true`. On the phone, enter `http://<remote IP>:3933` + `phone_token` for the Hub.

Security note: bind only to the LAN / Tailscale, do not expose directly to the public internet; see Section 7.

---

## 4. Optional: register with a controller

If you have a controller program on your computer, the Hub can actively register with it on startup and use the controller's `/prompt`, `/stop`, `/approval`, and other endpoints (contract in [`docs/CONTROLLER-API.md`](docs/CONTROLLER-API.md)). If you do not need this, leave `controller_url` empty; phone usage is unaffected.

Add to the config:

- `controller_url`: controller address, e.g. `http://100.x.x.x:7778`
- `controller_token`: the Bearer Token agreed with the controller
- `advertise_url`: an address reachable by both the controller and the phone

You can also override the config with command-line arguments:

```bash
node bin/aw-lan-agent.js \
  --controller http://100.x.x.x:7778 --token <controller-token> \
  --name host-a --port 7791 --bind 0.0.0.0 \
  --advertise_url http://100.x.x.x:7791
```

---

## 5. Configuration reference

Config file lookup order:

1. `--config <path>`
2. `AW_LAN_AGENT_CONFIG`
3. `bin/config.json`
4. `~/.jarvis-lan/config.json`

| Field | Default | Description |
| --- | --- | --- |
| `listen_port` | `8789` | HTTP / SSE / terminal WS port |
| `bind` | `0.0.0.0` | Listen address; set it explicitly and do not expose directly to the public internet |
| `data_dir` | `~/.jarvis-lan` | Data directory (Agents, conversations, events, logs) |
| `controller_url` | empty | Controller address; leave empty to run as a phone-only Hub |
| `controller_token` | empty | Controller Bearer Token |
| `this_host_id` | `display_name` or hostname | Hub name, used for registration; do not use `host_id` |
| `display_name` | same as `this_host_id` | Display name |
| `advertise_url` | `http://<hostname>:<port>` | Address reachable by the controller/phone |
| `pairing_code` | empty | Pairing code field passed to the controller |
| `phone_token` | empty | Phone API Bearer Token; if empty, everything returns 401 |
| `phone_home` | `<data_dir>/phone-files` | Phone file workspace |
| `default_agent_id` | empty | Used when a phone request omits the Agent |
| `idle_timeout_ms` | 30 minutes | Idle worker cleanup |
| `daily_cleanup_hour` / `daily_cleanup_minute` | 5:00 | Daily cleanup time |

Runtime files:

```
~/.jarvis-lan/
  agents/              Agent configs (you create these)
  frameworks/          Claude / Codex launch templates (copied from seed on first start)
  state/events.jsonl   Event stream (messages, deltas, approvals, completion)
  talk/<id>/session.json
  logs/                Runtime logs, worker registry, agent.pid
  phone-files/<talk>/  inbox / outbox
```

---

## 6. API

API contracts:

- [`docs/PHONE-API.md`](docs/PHONE-API.md) (phone API, Bearer = `phone_token`)
- [`docs/CONTROLLER-API.md`](docs/CONTROLLER-API.md) (controller API, Bearer = `controller_token`, optional)

Summary:

- Phone: Agent list, conversation CRUD, SSE messages, stop, compact, runtime switch, terminal + WS, file workspace, native session list/resume, approvals
- Controller: `/api/lan/register`, `/api/lan/heartbeat`, `/prompt` (SSE), `/stop`, `/approval`, `/cleanup`, `/health`

`/health` requires no authentication and returns only status, features, and counts — no token / path / worker details; only controller requests carrying `controller_token` include `workers` (`session_id`, `pid`, etc., used to wait for worker exit).

---

## 7. Security

- **Tokens are equivalent to remote execution privileges**: anyone holding `phone_token` or `controller_token` can make the Agent execute commands and read/write files on this machine. Keep it on the LAN / Tailscale only and do not expose it to the public internet; use long random tokens and rotate immediately if they may have leaked.
- Two entry points, two token sets, both Bearer, compared with `timingSafeEqual` (phone entry `lan/phone-api.js`, controller entry `bin/aw-lan-agent.js`).
- The example config sets `bind` to `127.0.0.1`; change it to `0.0.0.0` or this machine's Tailscale IP only when the phone connects directly. `aw-lan-agent` defaults to `0.0.0.0` when `bind` is not configured, so set `bind` explicitly.
- Plain HTTP by default. Bind only to the LAN / Tailscale and do not expose the port directly to the public internet; if public access is needed, put a TLS reverse proxy in front.
- Terminal WebSocket supports both `Authorization: Bearer` and `?token=`: prefer the header; use the query parameter when the client cannot easily set headers, but note that queries may be written to access logs by reverse proxies / gateways — redact or disable reverse proxy logs.
- `data_dir` contains full conversations and Agent configs; treat it as private data.
- The repository does not commit any tokens, `config.json`, `data/`, or logs.

---

## 8. Verified / Known limitations

Verified (2026-11-25, local loopback test):

- Registration / heartbeat with `features`, `agents`
- Phone API: Agent list, create conversation, SSE streaming deltas (`delta`), `done`
- Native session list / resume
- Terminal start, info query, WebSocket data
- Manual mode approval: `approval` → phone approves → tool executes → `approval_done` → `done`
- Controller `/prompt`: `chat_message` / `chat_finished` work normally

Known limitations:

- Controller `/prompt` and phone `/agent/*` currently use two separate worker tables. If the same `session_id` is operated from both sides at once, two workers may be started; do not operate the same conversation concurrently.
- Approvals are pushed only in the phone API's SSE; the controller path still uses its own `/approval`.
- File paths are not shared across machines; the phone file workspace exists only locally on the Hub.
- Terminal functionality requires a working terminal runtime; if not configured, only the terminal is unavailable — chat, conversations, files, and approvals are unaffected.

---

## 9. Related documentation and license

- Phone API / controller API contracts: [`docs/PHONE-API.md`](docs/PHONE-API.md), [`docs/CONTROLLER-API.md`](docs/CONTROLLER-API.md)
- Test records: [`docs/TESTING.md`](docs/TESTING.md)
- Third-party dependency licenses: see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)
- `lib/` is derived from Agent Workbench v4.5.21 (commit `d7cdb42`), copyright The Agent Workbench Authors; this repository as a whole is released under the MIT-0 license, see [`LICENSE`](LICENSE), [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md), and [`docs/CORE-PATCHES.md`](docs/CORE-PATCHES.md).
