# 测试记录

日期：2026-11-25
环境：macOS，Node v22.21，Claude Code 2.1.329
方式：本机回环（lan-agent 监听 127.0.0.1:3941，控制器指向本机 Workbench daemon 3931 的测试 fork）
测试数据：`/tmp/jarvis-lan-test`（不在仓库内）

> 本轮没有跨真机/跨机器测试；正式上线前需要在 host-a 上按 `docs/TESTING.md` 再跑一遍。

---

## 通过项

### 1. 注册 / 心跳

- `POST /api/lan/register` 带 `features` + `agents` 成功
- 每 10 秒 `heartbeat` 成功
- 控制器测试 fork 能看到 `TestLan` 的远端注册

### 2. 手机 API

- `GET /agent/agents` 返回 `Test.Jarvis`
- `POST /agent/conversations` 新建 `talk-2026-11-25-155138-541`
- `POST /agent/conversations/:id/messages` 流式返回：
  - `delta` 逐 token：`PH` `ONE` `-` `RE` `GR` `ESSION` `-` `OK`
  - `done`
- `GET /agent/conversations/:id/messages` 能读到完整历史
- 刷新后历史不丢（消息由事件物化）

### 3. 原生会话

- `GET /agent/sessions` 能列出 `/tmp` 工作目录的 Claude 会话
  - 修复前因 `/tmp` → `/private/tmp` 软链为空；增加 realpath 兜底后正常
- `POST /agent/sessions/resume` 返回已存在话题，不重复建

### 4. 终端

- `POST /agent/conversations/:id/terminal` 启动 `t1`
- `GET .../terminal` 返回 terminal + info
- WebSocket 连接终端，收到初始输出（实测 1294 字节）

### 5. 手机手动模式审批

流程：发送“用 bash 执行 touch /tmp/approve-lan-test，然后只回复 MANUAL-OK”，`mode=manual`。

结果：

```
APPROVAL {"id":"talk-...:08af...","kind":"command","summary":"touch /tmp/approve-lan-test",...}
RESOLVE {"ok":true,"sessionId":"talk-..."}
SSE: tool → approval → approval_done → delta MAN UAL - OK → done
FILE /tmp/approve-lan-test = true
```

说明：

- 修复前 `--permission-mode default` 在 Claude Code 2.1 被当成自动放行，审批永远不出现。
- 改成 `--permission-mode manual` 后，`control_request` 正常转成 `approval`，手机批准后工具执行。

### 6. 控制器旧接口 `/prompt`

- 新会话 `ctrl-1795593253`：收到 `worker_dispatched` → `system/init` →
  `chat_message CTRL-OK` → `chat_finished`
- 长会话复用同一 worker 正常
- framework 从 `data_dir/frameworks` 读取成功（不依赖 `~/.myagents`）

### 7. 控制器手动审批

- `mode=manual` 触发 `approval_requested`
- `POST /approval` 用 `request_id` 批准
- 工具执行，返回 `chat_message CTRL-MANUAL-OK` + `chat_finished`
- `/tmp/ctrl-manual-probe` 文件生成

### 8. 模式切换

- 同一手机话题从 `auto` 切 `manual`：日志出现
  `--permission-mode manual --permission-prompt-tool stdio --resume <id>`，说明 worker 已重启
- 切换回 `auto`：`--permission-mode bypassPermissions`

### 9. `npm run check`

```bash
node --check bin/aw-lan-agent.js
node --check bin/phone-gateway.mjs
node --check lan/phone-api.js
node --check lan/core-host.js
node --check lan/sessions.js
node --check lan/files.js
```

全部通过。

---

## 未覆盖 / 待真机验证

- host-a 实机：跨机器注册、心跳、手机直连、Tailscale 延迟
- 手机 App 实际连接 lan-agent（本轮只测 HTTP/SSE/WS 契约）
- 终端 WebSocket 交互输入、窗口尺寸变化
- Codex Agent 的远端路径
- 断线重连、daemon 重启、lan-agent 重启后的会话恢复
- PC 与手机同时操作同一远端话题（当前会起两个 worker，见 README 已知限制）

---

## 复测命令（简版）

```bash
# 1. 启动
node bin/aw-lan-agent.js --config ~/.jarvis-lan/config.json

# 2. 健康
curl -s http://127.0.0.1:7791/health | jq .

# 3. 手机 Agent
curl -s -H "Authorization: Bearer $PHONE_TOKEN" http://127.0.0.1:7791/agent/agents | jq .

# 4. 手机流式
curl -sN -H "Authorization: Bearer $PHONE_TOKEN" -H 'content-type: application/json' \
  -d '{"text":"只回复 LAN-OK"}' \
  http://127.0.0.1:7791/agent/conversations/<id>/messages

# 5. 控制器旧接口
curl -sN -H "Authorization: Bearer $CONTROLLER_TOKEN" -H 'content-type: application/json' \
  -d '{"session_id":"ctrl-test","text":"只回复 PC-OK","framework":"claude-code","cwd":"/path"}' \
  http://127.0.0.1:7791/prompt
```
