# Workbench Core Patch List

`lib/` is from Workbench v4.5.21 (commit `d7cdb42`). Relative to upstream, only the following 4 files have functional differences; in addition, machine-name examples in comments on a few fields have been redacted (no logic impact).
When merging back into Workbench, it is recommended to upstream each small patch one at a time rather than overwriting the whole directory.

---

## 1. `lib/providers/claude-code.js`

**Problem**: Since Claude Code 2.1, the valid values for `--permission-mode` became
`manual` / `auto` / `bypassPermissions` / `dontAsk` / `plan`; the old `default` is no longer valid.
In testing, passing `default` caused tools to be auto-approved, making manual mode ineffective.

**Change**:

```diff
- args[pmIdx + 1] = mode === 'manual' ? 'default' : 'bypassPermissions';
+ args[pmIdx + 1] = mode === 'manual' ? 'manual' : 'bypassPermissions';
```

Manual mode still keeps `--permission-prompt-tool stdio`, so `control_request(can_use_tool)` returns to
`supervisor._onApprovalRequest`.

Impact: chat mode in local Workbench and remote lan-agent. **Must be merged upstream**, otherwise no manual approvals will ever trigger.

---

## 2. `lib/terminal-session.js`

**Problem**:

1. Terminal arguments only look at `agent.mode/effort`; `session.mode/effort` set per conversation on the phone has no effect.
2. Manual mode also uses the old `default`.

**Change**:

```diff
+ const tmode = session.mode || agent.mode || 'auto';
+ const teffort = session.effort || agent.effort;
...
- else args.push('--permission-mode', agent.mode === 'manual' ? 'default' : 'bypassPermissions');
+ else args.push('--permission-mode', tmode === 'manual' ? 'manual' : 'bypassPermissions');
```

All `agent.mode` / `agent.effort` branches now use `tmode` / `teffort`, including Codex's
`sandbox_mode` and `approval_policy`.

Impact: after switching to terminal mode on the phone, the mode/effort saved per conversation actually takes effect.

---

## 3. `lib/supervisor.js`

**Problem**: Upstream writes the whole assistant message to the event stream; phone voice needs token-level deltas for streaming display and TTS while receiving.

**Change**:

1. Attach `onStream` when creating a worker:

```js
onStream: (ev) => this._onStream(entry, ev),
```

2. Add:

```js
_onStream(entry, ev) {
  if (!ev || ev.type !== 'stream_event') return;
  const delta = ev.event && ev.event.delta && ev.event.delta.text;
  if (!delta) return;
  try { this.events.append('message_delta', 'worker', entry.session.id, { text: delta, ts: Date.now() }); } catch {}
}
```

3. Correspondingly add `--include-partial-messages` to the launch arguments in `seed/frameworks/claude-code.json`,
   otherwise the Claude CLI will not produce `stream_event`.

Impact: streaming bubbles and voice TTS in the local phone gateway and remote phone API. Upstream can keep it optional if not needed, but the fields must be preserved.

---

## 4. `lib/native-sessions.js`

**Problem**:

1. Only scans the first 512 KB of session files. New titles from PC TUI `/rename` and large transcripts are at the end of the file, so the phone reads the old name.
2. On macOS, `/tmp` is a symlink to `/private/tmp`; Claude writes using realpath, so the session directory cannot be found from the literal cwd.
3. Cache is 10 seconds; after renaming, the phone waits a long time to refresh.

**Change**:

- Added `_lineAt()` / `_lastTitle()` to scan backward from the end of the file for the last `custom-title` / `agent-name`;
  `_firstUserTitle()` is kept as fallback.
- `_claudeDir()` first looks up the literal cwd, and if not found, tries `fs.realpathSync(cwd)` once.
- `_claudeTitle()` caches by `size:mtime`; `CACHE_TTL` changed from 10 seconds to 3 seconds.

Impact: after renaming in the PC TUI, the phone quickly sees the new title; native sessions in working directories like `/tmp` can be listed.

---

## 5. `seed/frameworks/claude-code.json`

Adds one argument relative to upstream:

```json
"--include-partial-messages"
```

Used with `supervisor.onStream`. `seed/frameworks/codex.json` is kept as-is.

---

## 6. Integration code outside `lib/` (added in this repository; not required upstream)

- `lan/core-host.js`: initializes only the Workbench core, without starting the daemon / GUI / product modules.
- `lan/sessions.js`: maps Workbench talks into the phone API shape.
- `lan/files.js`: phone file workspace.
- `lan/phone-api.js`: the full set of `/agent/*` phone endpoints.
- `bin/aw-lan-agent.js`:
  - Embeds the core and phone API
  - Registration/heartbeat includes `features` / `agents`
  - Framework lookup for the old `/prompt` adds `data_dir/frameworks`
  - Manual mode uses `manual`

If `core-host` is later promoted to an official headless host, this integration code can shrink substantially.

---

## Merge recommendations

1. First merge the `manual` fix in `providers/claude-code.js` and `terminal-session.js` (standalone, low risk, high impact).
2. Then merge `supervisor.js` + framework `--include-partial-messages` (adds new events, does not affect old frontends).
3. Finally merge `native-sessions.js` tail title scanning (only affects list display).
4. After each step, run the existing Workbench GUI regression for chat, terminal, and `/resume`.
