# jarvis-backend

JARVIS 手机 App 的后端 Hub：一个 Node.js 服务 `aw-lan-agent`，对手机提供 `/agent/*` 接口（Agent 列表、话题、SSE 流式对话、审批、文件工作区、终端等）。

- **本机 Hub（推荐）**：直接跑在电脑上，手机通过局域网或 Tailscale 连过来
- **远端 Hub**：跑在常开的服务器上，手机直连，不需要经过本机中转
- 两种用法是同一份代码，只是配置不同；也可以选择把 Hub 注册到电脑端控制器（见第 4 节，可选）

相关仓库：[jarvis-phone](https://github.com/stunfollow/jarvis-phone)（手机端 App）· [jarvis-watch](https://github.com/stunfollow/jarvis-watch)（手表端 App）· [Jarvis-mac](https://github.com/stunfollow/Jarvis-mac)（macOS 桌面版）

---

## 1. 结构

```
jarvis-backend/
  bin/
    aw-lan-agent.js          Hub 服务：手机 API（/agent/*）+ 可选控制器 API
  lan/
    core-host.js             初始化核心（只加载需要的 lib）
    phone-api.js             手机 API 实现（/agent/*）
    sessions.js              Agent / 话题 / 消息映射
    files.js                 手机文件工作区
  lib/                       会话库、Supervisor、Provider、终端等核心实现
  seed/frameworks/           首次启动时复制到 data_dir/frameworks 的框架模板
  config/                    配置与 pm2 示例
  docs/                      接口、测试等文档
```

`lib/` 的来源与许可说明见第 9 节。

---

## 2. 快速上手（本机 Hub，从零到手机连上）

### 2.1 准备

- Node.js >= 20
- 已安装并能命令行运行 `claude`（Claude Code >= 2.1），且已登录
- 选一个端口，例如 `3933`
- 生成一个手机 Token：`openssl rand -hex 32`

### 2.2 安装与配置

```bash
git clone https://github.com/stunfollow/jarvis-backend.git
cd jarvis-backend
npm ci

mkdir -p ~/.jarvis-local ~/.jarvis-local/agents
cp config/local-hub.example.json ~/.jarvis-local/config.json
```

编辑 `~/.jarvis-local/config.json`：

- `phone_token`：填上面生成的 Token（为空时所有 `/agent/*` 接口都会 401）
- `bind`：手机要直连时改成 `0.0.0.0` 或本机 Tailscale IP（示例默认 `127.0.0.1` 仅本机可访问）
- `advertise_url`：手机能访问到的地址，如 `http://<本机 Tailscale IP>:3933` 或 `http://<局域网 IP>:3933`
- `this_host_id` / `display_name`：Hub 的机器名，手机按它区分不同机器
- `default_agent_id`：默认 Agent 的 `id`，示例里是 `jarvis`

在 `~/.jarvis-local/agents/` 下创建一个 Agent 配置文件，例如 `~/.jarvis-local/agents/jarvis.json`：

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

字段说明：

- `id` 必须与配置里的 `default_agent_id` 一致，或者手机端在 Agent 列表里选择
- `framework`：`claude-code` 或 `codex`（首次启动会把 `seed/frameworks/*.json` 复制到 `data_dir/frameworks/`）
- `cwd`：Agent 执行命令和读写文件的默认工作目录，按自己机器改

### 2.3 启动

```bash
# 先前台跑一遍看日志
node bin/aw-lan-agent.js --config ~/.jarvis-local/config.json
```

另开终端确认：

```bash
curl http://127.0.0.1:3933/health
# 返回里应有 "features":{"phone_api":true,...}
```

交给 pm2：

```bash
cp config/ecosystem.config.example.cjs ~/.jarvis-local/ecosystem.config.cjs
# 按本机路径修改 cwd / args
pm2 start ~/.jarvis-local/ecosystem.config.cjs --only aw-lan-agent
pm2 save
```

### 2.4 手机连接

手机 App 里添加 Hub：地址填 `http://<本机IP>:3933`，Token 填 `phone_token`。手动刷新后应能看到 Agent 列表并正常对话。

- 不注册控制器、不发心跳，只监听本机端口、提供 `/agent/*` 与 `/health`
- 实测（macOS，2026-12-05）：空闲 ~79MB、聊天中 ~115MB；SSE `delta`/`done`、消息落库正常

---

## 3. 远端 Hub（常开服务器）

和本机 Hub 同一份代码。差别只是部署在 24h 在线的机器上，手机直连它（不经本机中转，本机关机也不影响）。

```bash
git clone https://github.com/stunfollow/jarvis-backend.git
cd jarvis-backend
npm ci

mkdir -p ~/.jarvis-lan ~/.jarvis-lan/agents
cp config/local-hub.example.json ~/.jarvis-lan/config.json
# 编辑 ~/.jarvis-lan/config.json：phone_token、bind、advertise_url、
# this_host_id、display_name、default_agent_id
# 同样按 2.2 在 ~/.jarvis-lan/agents/ 下创建 Agent 配置
node bin/aw-lan-agent.js --config ~/.jarvis-lan/config.json
```

确认 `curl http://127.0.0.1:3933/health` 返回 `features.phone_api=true`。手机 Hub 填 `http://<远端IP>:3933` + `phone_token`。

安全提醒：只绑定局域网 / Tailscale，不要直接暴露到公网；见第 7 节。

---

## 4. 可选：注册到控制器

如果电脑端有控制器程序，可以让 Hub 启动时主动注册过去，走控制器的 `/prompt`、`/stop`、`/approval` 等接口（契约见 [`docs/CONTROLLER-API.md`](docs/CONTROLLER-API.md)）。不需要这一项时留空 `controller_url` 即可，不影响手机使用。

在配置里补充：

- `controller_url`：控制器地址，如 `http://100.x.x.x:7778`
- `controller_token`：与控制器约定的 Bearer Token
- `advertise_url`：控制器和手机都能访问到的地址

也可以用命令行参数覆盖配置：

```bash
node bin/aw-lan-agent.js \
  --controller http://100.x.x.x:7778 --token <controller-token> \
  --name host-a --port 7791 --bind 0.0.0.0 \
  --advertise_url http://100.x.x.x:7791
```

---

## 5. 配置参考

配置文件查找顺序：

1. `--config <path>`
2. `AW_LAN_AGENT_CONFIG`
3. `bin/config.json`
4. `~/.jarvis-lan/config.json`

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `listen_port` | `8789` | HTTP / SSE / 终端 WS 端口 |
| `bind` | `0.0.0.0` | 监听地址；建议显式写，不要直接暴露公网 |
| `data_dir` | `~/.jarvis-lan` | 数据目录（Agent、会话、事件、日志） |
| `controller_url` | 空 | 控制器地址；留空则按纯手机 Hub 运行 |
| `controller_token` | 空 | 控制器 Bearer Token |
| `this_host_id` | `display_name` 或主机名 | Hub 名，注册用；不要写 `host_id` |
| `display_name` | 同 `this_host_id` | 展示名 |
| `advertise_url` | `http://<hostname>:<port>` | 控制器/手机可达地址 |
| `pairing_code` | 空 | 交给控制器的配对码字段 |
| `phone_token` | 空 | 手机 API Bearer Token；空则全部 401 |
| `phone_home` | `<data_dir>/phone-files` | 手机文件工作区 |
| `default_agent_id` | 空 | 手机请求未带 Agent 时使用 |
| `idle_timeout_ms` | 30 分钟 | 空闲 worker 清理 |
| `daily_cleanup_hour` / `daily_cleanup_minute` | 5:00 | 每日清理时间 |

运行期文件：

```
~/.jarvis-lan/
  agents/              Agent 配置（自己创建）
  frameworks/          Claude / Codex 启动模板（首次从 seed 复制）
  state/events.jsonl   事件流（消息、增量、审批、结束）
  talk/<id>/session.json
  logs/                运行日志、worker 注册表、agent.pid
  phone-files/<talk>/  inbox / outbox
```

---

## 6. 接口

接口契约见：

- [`docs/PHONE-API.md`](docs/PHONE-API.md)（手机 API，Bearer = `phone_token`）
- [`docs/CONTROLLER-API.md`](docs/CONTROLLER-API.md)（控制器 API，Bearer = `controller_token`，可选）

简要：

- 手机：Agent 列表、话题 CRUD、SSE 发消息、停止、压缩、运行时切换、终端 + WS、文件工作区、原生会话列表/恢复、审批
- 控制器：`/api/lan/register`、`/api/lan/heartbeat`、`/prompt`（SSE）、`/stop`、`/approval`、`/cleanup`、`/health`

`/health` 不需要鉴权，只返回状态、features 与计数，不放 token / 路径 / worker 明细；只有带 `controller_token` 的控制器请求才附带 `workers`（`session_id`、`pid` 等，用于等待 worker 退出）。

---

## 7. 安全

- **token 等同远程执行权限**：持有 `phone_token` 或 `controller_token` 即可让 Agent 在本机执行命令、读写文件。只放在局域网 / Tailscale，不要暴露到公网；token 使用长随机串，疑似泄露立即更换。
- 两个入口两套 token，都是 Bearer，`timingSafeEqual` 比较（手机入口 `lan/phone-api.js`，控制器入口 `bin/aw-lan-agent.js`）。
- 示例配置 `bind` 是 `127.0.0.1`；手机直连时才改成 `0.0.0.0` 或本机 Tailscale IP。`aw-lan-agent` 未配置 `bind` 时默认 `0.0.0.0`，请显式写 `bind`。
- 默认明文 HTTP。请只绑定局域网 / Tailscale，不要把端口直接暴露到公网；需要公网时在前面加 TLS 反代。
- 终端 WebSocket 支持 `Authorization: Bearer` 与 `?token=` 两种方式：优先用 header；客户端不便设置 header 时用 query，注意 query 可能被反向代理 / 网关写进访问日志，反代日志请脱敏或关闭。
- `data_dir` 里有完整对话和 Agent 配置，按私密数据处理。
- 仓库不提交任何 token、`config.json`、`data/`、日志。

---

## 8. 已验证 / 已知限制

已验证（2026-11-25，本机回环测试）：

- 注册 / 心跳带 `features`、`agents`
- 手机 API：Agent 列表、建话题、SSE 流式增量（`delta`）、`done`
- 原生会话列表 / resume
- 终端启动、信息查询、WebSocket 数据
- 手动模式审批：`approval` → 手机批准 → 工具执行 → `approval_done` → `done`
- 控制器 `/prompt`：`chat_message` / `chat_finished` 正常

已知限制：

- 控制器 `/prompt` 和手机 `/agent/*` 目前是两套 worker 表。同一 `session_id` 若两边同时操作，可能起两个 worker；不要并发操作同一话题。
- 审批只在手机 API 的 SSE 里推送；控制器路径仍用它自己的 `/approval`。
- 跨机文件路径不共享，手机文件工作区只存在 Hub 本地。
- 终端功能需要可用的终端运行时；没有配置时仅终端不可用，聊天、话题、文件、审批不受影响。

---

## 9. 相关文档与许可

- 手机 API / 控制器 API 契约：[`docs/PHONE-API.md`](docs/PHONE-API.md)、[`docs/CONTROLLER-API.md`](docs/CONTROLLER-API.md)
- 测试记录：[`docs/TESTING.md`](docs/TESTING.md)
- 第三方依赖许可：见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)
- `lib/` 源自 Agent Workbench v4.5.21（commit `d7cdb42`），版权归 The Agent Workbench Authors；本仓库整体以 MIT-0 许可发布，见 [`LICENSE`](LICENSE)、[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) 与 [`docs/CORE-PATCHES.md`](docs/CORE-PATCHES.md)。
