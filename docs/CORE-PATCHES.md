# Workbench 核心补丁清单

`lib/` 来自 Workbench v4.5.21（commit `d7cdb42`）。相对上游只有下面 4 个文件有功能性差异；另对少数字段注释中的机器名示例做了脱敏（不影响逻辑）。
合并回 Workbench 时建议逐个小 patch 上提，不要整目录覆盖。

---

## 1. `lib/providers/claude-code.js`

**问题**：Claude Code 2.1 起 `--permission-mode` 的合法值变成
`manual` / `auto` / `bypassPermissions` / `dontAsk` / `plan`，旧的 `default` 不再是合法值。
实测传 `default` 时工具会被自动放行，手动模式形同虚设。

**改动**：

```diff
- args[pmIdx + 1] = mode === 'manual' ? 'default' : 'bypassPermissions';
+ args[pmIdx + 1] = mode === 'manual' ? 'manual' : 'bypassPermissions';
```

手动模式仍保留 `--permission-prompt-tool stdio`，`control_request(can_use_tool)` 才会回到
`supervisor._onApprovalRequest`。

影响：本机 Workbench、远端 lan-agent 的聊天模式。**必须上游合并**，否则所有手动审批都不会触发。

---

## 2. `lib/terminal-session.js`

**问题**：

1. 终端参数只看 `agent.mode/effort`，手机按话题设置的 `session.mode/effort` 不生效。
2. 手动模式同样用了旧的 `default`。

**改动**：

```diff
+ const tmode = session.mode || agent.mode || 'auto';
+ const teffort = session.effort || agent.effort;
...
- else args.push('--permission-mode', agent.mode === 'manual' ? 'default' : 'bypassPermissions');
+ else args.push('--permission-mode', tmode === 'manual' ? 'manual' : 'bypassPermissions');
```

所有 `agent.mode` / `agent.effort` 分支改用 `tmode` / `teffort`，包括 Codex 的
`sandbox_mode` 和 `approval_policy`。

影响：手机切到终端模式后，按话题保存的模式/强度才真正生效。

---

## 3. `lib/supervisor.js`

**问题**：上游只把整段 assistant 消息写入事件；手机语音需要 token 级增量才能流式显示和边收边 TTS。

**改动**：

1. 创建 worker 时挂 `onStream`：

```js
onStream: (ev) => this._onStream(entry, ev),
```

2. 新增：

```js
_onStream(entry, ev) {
  if (!ev || ev.type !== 'stream_event') return;
  const delta = ev.event && ev.event.delta && ev.event.delta.text;
  if (!delta) return;
  try { this.events.append('message_delta', 'worker', entry.session.id, { text: delta, ts: Date.now() }); } catch {}
}
```

3. 配套 `seed/frameworks/claude-code.json` 的启动参数加 `--include-partial-messages`，
   否则 Claude CLI 不会产生 `stream_event`。

影响：本机手机网关和远端手机 API 的流式气泡、语音 TTS。上游若不需要可保持可选，但字段要保留。

---

## 4. `lib/native-sessions.js`

**问题**：

1. 只扫会话文件开头 512KB。PC TUI `/rename` 和大 transcript 的新标题在文件末尾，手机读到旧名字。
2. macOS 的 `/tmp` 是 `/private/tmp` 软链，Claude 落盘用 realpath，按字面 cwd 找不到会话目录。
3. 缓存 10 秒，重命名后手机要等很久才刷新。

**改动**：

- 新增 `_lineAt()` / `_lastTitle()`，从文件尾部向前找最后一条 `custom-title` / `agent-name`；
  仍保留 `_firstUserTitle()` 兜底。
- `_claudeDir()` 先按字面 cwd 找，找不到再 `fs.realpathSync(cwd)` 找一次。
- `_claudeTitle()` 按 `size:mtime` 缓存；`CACHE_TTL` 10 秒改为 3 秒。

影响：PC TUI 重命名后手机快速看到新标题；`/tmp` 等工作目录的原生会话能列出来。

---

## 5. `seed/frameworks/claude-code.json`

相对上游新增一个参数：

```json
"--include-partial-messages"
```

用于配合 `supervisor.onStream`。`seed/frameworks/codex.json` 原样保留。

---

## 6. 非 `lib/` 的集成代码（本仓库新增，不要求上游）

- `lan/core-host.js`：只初始化 Workbench 核心，不启动 daemon / GUI / 产品模块。
- `lan/sessions.js`：把 Workbench talk 映射成手机 API 形状。
- `lan/files.js`：手机文件工作区。
- `lan/phone-api.js`：`/agent/*` 全套手机接口。
- `bin/aw-lan-agent.js`：
  - 内嵌核心与手机 API
  - 注册/心跳带 `features` / `agents`
  - 旧 `/prompt` 的 framework 查找加入 `data_dir/frameworks`
  - 手动模式改用 `manual`
- `bin/phone-gateway.mjs`：本机 daemon → 手机 API。

如果后续把 `core-host` 上移成官方 headless host，这些集成代码可以大幅收缩。

---

## 合并建议

1. 先合 `providers/claude-code.js` 和 `terminal-session.js` 的 `manual` 修复（独立、风险低、影响大）。
2. 再合 `supervisor.js` + framework 的 `--include-partial-messages`（新增事件，不影响旧前端）。
3. 最后合 `native-sessions.js` 的尾部标题扫描（只影响列表显示）。
4. 每步跑一遍现有 Workbench GUI 的聊天、终端、`/resume` 回归。
