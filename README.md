# jarvis-backend

JARVIS 手机 App 的后端：一份**本机手机网关**，一份**远端 lan-agent**。两端都不依赖 dashboard-hub。

相关仓库：[jarvis-phone](https://github.com/stunfollow/jarvis-phone)（手机端 App）· [jarvis-watch](https://github.com/stunfollow/jarvis-watch)（手表端 App）· [Jarvis-mac](https://github.com/stunfollow/Jarvis-mac)（macOS 桌面版）

- 手机连本机（my-pc）：`jarvis-phone` → `phone-gateway` → 本机 Workbench daemon → 本机 Agent
- 手机连远端（host-a）：`jarvis-phone` → **直连 host-a 的 lan-agent**（不经 my-pc；my-pc 关机不影响）
- PC Workbench 连远端：Workbench daemon → host-a 的 lan-agent（控制器 `/prompt` 旧契约）

远端 lan-agent 自带 Workbench v4.5.21 的核心（会话库、Supervisor、终端、原生会话），因此远端只需要一个 pm2 进程：**不装 Workbench App，不跑 daemon，不跑 dashboard-hub**。

---

## 1. 结构

```
jarvis-backend/
  bin/
    aw-lan-agent.js          远端服务：控制器 API + 手机 Hub API + Workbench 核心
    phone-gateway.mjs        本机服务：把本机 daemon 适配成手机 Hub API
  lan/
    core-host.js             初始化 Workbench 核心（只加载需要的 lib）
    phone-api.js             手机 API 实现（/agent/*）
    sessions.js              Agent / 话题 / 消息映射
    files.js                 手机文件工作区
  lib/                       Workbench v4.5.21 核心副本（含少量 JARVIS 补丁）
  seed/frameworks/           首次启动时复制到 data_dir/frameworks 的框架模板
  config/                    配置与 pm2 示例
  docs/                      接口、补丁、交接、测试文档
```

`lib/` 的上游是 Workbench v4.5.21（commit `d7cdb42`）。对上游的改动全部记录在
[`docs/CORE-PATCHES.md`](docs/CORE-PATCHES.md)。

---

## 2. 远端部署（host-a 这类 24h 机器）

### 2.1 准备

- Node.js >= 20
- 已安装并能命令行运行 `claude`（Claude Code >= 2.1）
- 选一个端口，例如 `7791`
- 准备两个 token：
  - `controller_token`：与 Workbench daemon 的 LAN token 相同（用于 PC 注册/转发）
  - `phone_token`：手机 App 给这个 Hub 配的 Token（独立，不要复用）

### 2.2 配置

```bash
git clone <repo> jarvis-backend
cd jarvis-backend
npm ci

mkdir -p ~/.jarvis-lan
cp config/lan-agent.example.json ~/.jarvis-lan/config.json
# 编辑 ~/.jarvis-lan/config.json：controller_url、controller_token、phone_token、
# this_host_id、advertise_url、listen_port、default_agent_id
```

关键点：

- `this_host_id` 是 Hub 名（如 `host-a`），手机/PC 都按它区分机器。
- `advertise_url` 必须是控制器和手机都能访问到的地址（局域网 IP 或 Tailscale IP）。
- `bind` 示例默认为 `127.0.0.1`（仅本机）；手机直连要改成 `0.0.0.0` 或具体网卡 / Tailscale IP。只绑定局域网 / Tailscale，不要暴露到公网。
- `data_dir` 默认 `~/.jarvis-lan`，会话、Agent、事件、日志都放这里。
- `phone_token` 为空时，所有 `/agent/*` 手机接口都会 401。

### 2.3 Agent 配置

首次启动会把 `seed/frameworks/*.json` 复制到 `~/.jarvis-lan/frameworks/`。Agent 需要自己放：

```json
// ~/.jarvis-lan/agents/host-a.Jarvis.json
{
  "schema_version": 1,
  "id": "host-a.Jarvis",
  "display_name": "host-a.Jarvis",
  "icon": "robot",
  "framework": "claude-code",
  "cwd": "/Users/you/work",
  "capability_tags": [],
  "enabled": true,
  "source": "local",
  "mode": "auto",
  "effort": "medium",
  "aliases": ["m1-jarvis"]
}
```

`id` 不必带点；示例中的 `host-a.Jarvis` 可按需替换。手机按 `display_name` 显示，PC 注册时上报同一个 Agent。

### 2.4 启动（pm2）

```bash
npm ci
node bin/aw-lan-agent.js --config ~/.jarvis-lan/config.json   # 先前台跑一遍看日志
```

确认 `curl http://127.0.0.1:7791/health` 返回 `features.phone_api=true`，再交给 pm2：

```bash
pm2 start config/ecosystem.config.example.cjs --only aw-lan-agent
pm2 save
```

也可以用命令行参数覆盖配置：

```bash
node bin/aw-lan-agent.js \
  --controller http://100.x.x.x:7778 --token <controller-token> \
  --name host-a --port 7791 --bind 0.0.0.0 \
  --advertise_url http://100.x.x.x:7791
```

---

## 3. 本机 Hub 模式（推荐，不依赖 Workbench）

手机只认 Hub，不关心机器远近。本机也可以直接跑 `aw-lan-agent`，**不配 controller** 即为纯手机 Hub：

```bash
cp config/local-hub.example.json ~/.jarvis-local/config.json
# 填 phone_token（64 位 hex）、advertise_url、默认 Agent
# 手机直连时把 bind 改成 0.0.0.0 或本机 Tailscale IP（示例默认 127.0.0.1 仅本机可访问）
node tools/import-agents.js --from ~/.myagents --to ~/.jarvis-local
node bin/aw-lan-agent.js --config ~/.jarvis-local/config.json
```

- 不注册 controller、不发心跳，只开 `/agent/*` + `/health`
- 手机 Hub 填 `http://<本机IP>:3933` + `phone_token`
- 和远端 `aw-lan-agent` 是同一份代码，只是配置不同
- `tools/import-agents.js` 会导入 Workbench 里的本机 Agent（跳过 remote / disabled）
- 实测（macOS，2026-12-05）：空闲 ~79MB、聊天中 ~115MB；SSE `delta`/`done`、消息落库正常

pm2 托管示例：

```js
// ~/.jarvis-local/ecosystem.config.js
module.exports = { apps: [{
  name: 'jarvis-hub-local',
  script: '/path/to/jarvis-backend/bin/aw-lan-agent.js',
  args: '--config /Users/you/.jarvis-local/config.json',
  cwd: '/path/to/jarvis-backend',
  env: { PATH: '/usr/local/bin:' + process.env.PATH, AW_HC_BIN: '/Users/you/.local/bin/herdr-core' },
  autorestart: true,
  max_memory_restart: '500M'
}]};
```

## 3.1 本机网关部署（旧方案：代理 Workbench daemon）


本机网关只代理本机 daemon，不转发远端：

```bash
cp config/phone-gateway.env.example ~/.jarvis-phone-gateway.env
# 填 AW_PHONE_TOKEN，按需改 AW_PHONE_BIND / AW_PHONE_AGENT
set -a; . ~/.jarvis-phone-gateway.env; set +a
node bin/phone-gateway.mjs
```

或把 `bin/phone-gateway.mjs` 加进 pm2（见 `config/ecosystem.config.example.cjs`）。

手机 App 里本机 Hub 填 `http://<本机IP>:3932` + `AW_PHONE_TOKEN`；远端 Hub 填 `http://<远端IP>:7791` + `phone_token`。两个 Hub 的 token 可以不同，App 侧各自保存。

环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `AW_DAEMON` | `http://127.0.0.1:3931` | 本机 Workbench daemon |
| `AW_PHONE_PORT` | `3932` | 网关监听端口 |
| `AW_PHONE_BIND` | `127.0.0.1` | 手机访问改成 `0.0.0.0` 或 Tailscale IP |
| `AW_PHONE_TOKEN` | 必填 | 手机 Bearer Token |
| `AW_PHONE_AGENT` | `jarvis` | 默认 Agent |
| `AW_PHONE_HOME` | `~/.aw-phone` | 手机文件工作区 |

---

## 4. lan-agent 配置参考

配置文件查找顺序：

1. `--config <path>`
2. `AW_LAN_AGENT_CONFIG`
3. `bin/config.json`
4. `~/.myagents/lan-agent-config.json`

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `listen_port` | `8789` | HTTP / SSE / 终端 WS 端口 |
| `bind` | `0.0.0.0` | 监听地址 |
| `data_dir` | `~/.jarvis-lan` | Workbench 核心数据目录 |
| `controller_url` | 必填 | Workbench daemon 地址 |
| `controller_token` | 必填 | 控制器 Bearer Token |
| `this_host_id` | `display_name` 或主机名 | Hub 名，注册用；不要写 `host_id` |
| `display_name` | 同 `this_host_id` | 展示名 |
| `advertise_url` | `http://<hostname>:<port>` | 控制器/手机可达地址 |
| `pairing_code` | 空 | 交给控制器的配对码字段 |
| `phone_token` | 空 | 手机 API Bearer Token；空则全部 401 |
| `phone_home` | `<data_dir>/phone-files` | 手机文件工作区 |
| `default_agent_id` | 空 | 手机请求未带 Agent 时使用 |
| `idle_timeout_ms` | 30 分钟 | 旧控制器 worker 空闲清理 |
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

## 5. 接口

手机 API（`/agent/*`，Bearer = `phone_token`）与控制器 API 的完整契约见：

- [`docs/PHONE-API.md`](docs/PHONE-API.md)
- [`docs/CONTROLLER-API.md`](docs/CONTROLLER-API.md)

简要：

- 手机：Agent 列表、话题 CRUD、SSE 发消息、停止、压缩、运行时切换、终端 + WS、文件工作区、原生会话列表/恢复、审批
- 控制器：`/api/lan/register`、`/api/lan/heartbeat`、`/prompt`（SSE）、`/stop`、`/approval`、`/cleanup`、`/health`

`/health` 不需要鉴权，只返回状态、features 与计数，不放 token / 路径 / worker 明细；只有带 `controller_token` 的控制器请求才附带 `workers`（`session_id`、`pid` 等，用于等待 worker 退出）。

---

## 6. 安全

- **token 等同远程执行权限**：持有 `phone_token` 或 `controller_token` 即可让 Agent 在本机执行命令、读写文件。只放在局域网 / Tailscale，不要暴露到公网；token 使用长随机串，疑似泄露立即更换。
- 两个入口两套 token，都是 Bearer，`timingSafeEqual` 比较（手机入口 `lan/phone-api.js`，控制器入口 `bin/aw-lan-agent.js`）。
- 示例配置两处 `bind` 都是 `127.0.0.1`；手机直连时才改成 `0.0.0.0` 或本机 Tailscale IP（`phone-gateway` 默认 `127.0.0.1`，`aw-lan-agent` 未配置 `bind` 时默认 `0.0.0.0`，请显式写 `bind`）。
- 默认明文 HTTP。请只绑定局域网 / Tailscale，不要把端口直接暴露到公网；需要公网时在前面加 TLS 反代。
- 终端 WebSocket 支持 `Authorization: Bearer` 与 `?token=` 两种方式：优先用 header；客户端不便设置 header 时用 query，注意 query 可能被反向代理 / 网关写进访问日志，反代日志请脱敏或关闭。
- `data_dir` 里有完整对话和 Agent 配置，按私密数据处理。
- 仓库不提交任何 token、`config.json`、`data/`、日志。

---

## 7. 与 Workbench 的关系

- 本机：Workbench App + daemon 仍是产品主体；本仓库只提供 `phone-gateway`。
- 远端：本仓库的 `lan-agent` 内嵌 Workbench 核心，但**不启动** Workbench GUI、tasks / todo / calendar / 飞书 / 语音桥等本机模块。
- PC 通过 Workbench daemon 连远端，仍走原有 `/prompt` 契约；手机走新增的 `/agent/*` 契约。
- 后续要让 PC 和手机看到**同一批远端会话**，需要 Workbench daemon 侧做代理。所需改动已写成交接文档：
  [`docs/DAEMON-HANDOFF.md`](docs/DAEMON-HANDOFF.md)。

---

## 8. 已验证 / 已知限制

已验证（2026-11-25，本机回环测试）：

- 注册 / 心跳带 `features`、`agents`
- 手机 API：Agent 列表、建话题、SSE 流式增量（`delta`）、`done`
- 原生会话列表 / resume
- 终端启动、信息查询、WebSocket 数据
- 手动模式审批：`approval` → 手机批准 → 工具执行 → `approval_done` → `done`
- 控制器旧 `/prompt`：`chat_message` / `chat_finished` 正常

已知限制：

- 控制器旧 `/prompt` 和手机 `/agent/*` 目前是两套 worker 表。同一 `session_id` 若 PC、手机同时操作，可能起两个 worker；不要并发操作同一话题，等 daemon 侧做统一代理后再解决。
- 审批只在手机 API 的 SSE 里推送；控制器旧路径仍用它自己的 `/approval`。
- 跨机文件路径不共享，手机文件工作区只存在远端本地。

---

## 9. 相关文档与上游

- Workbench 核心源自 Agent Workbench v4.5.21（commit `d7cdb42`），许可与版权见 [`LICENSE`](LICENSE)（MIT-0，The Agent Workbench Authors）及 [`docs/CORE-PATCHES.md`](docs/CORE-PATCHES.md)。
- 手机 API / 控制器 API 契约：[`docs/PHONE-API.md`](docs/PHONE-API.md)、[`docs/CONTROLLER-API.md`](docs/CONTROLLER-API.md)
- Workbench daemon 侧远端集成交接： [`docs/DAEMON-HANDOFF.md`](docs/DAEMON-HANDOFF.md)
- 测试记录：[`docs/TESTING.md`](docs/TESTING.md)
- 第三方依赖许可：见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)
