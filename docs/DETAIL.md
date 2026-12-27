# dsh-wecom-addons 详情

## 它是什么

`dsh-wecom-addons` 是 DSH（DeepSeek Harness）的社区插件，为企业微信智能机器人提供增强体验：扫码绑定、单卡流式正文、长回复分片、文件推送队列、图片与文件入站、会话命令与可选的任务管理。

插件采用「自管宿主」结构：包内自带一份 `dsh-wecom-bot@1.2.3` 的 host 侧 fork（`host/`），由本插件加载并持有企业微信 WebSocket 连接。**官方 `dsh-wecom-bot` 插件必须禁用**：同一个 botId 只允许一个连接持有者，同时启用会把对方挤下线；禁用官方插件不影响 `DSH_HOME/wecom-bot/` 下的历史数据。

## 架构

| 层 | 位置 | 职责 |
|---|---|---|
| Host fork | `host/` | 官方 host（MIT）副本；`host/bridge/index.js` 含 14 处 `@wecom-addons-hook` 钩子，调用 `addons.cjs` |
| 插件入口 | `index.js` | 注册设置、凭据与扫码路由，拉起/停止 `host/runtime.js`，转发模型流式正文 |
| 浏览器半边 | `client.js` | 设置页的扫码接入卡片与各功能开关 |
| 扫码接入 | `qr-auth.js`、`qr-onboarding.js` | 申请企业微信登录二维码、轮询状态、写入凭据并落盘绑定信息、重载插件 |
| 增强能力 | `addons.cjs`、`commands.cjs` | 流式卡片、分片、`/push`、图片/文件入站、会话命令、`/task` |
| 状态端点 | `index.js` | `GET http://127.0.0.1:18771/api/wecom-addons/status` 只读观测运行状态（端口可配） |

## 扫码接入流程

1. 设置页请求 `/qr/start`，插件向企业微信申请登录二维码并返回二维码图片与过期时间（约 5 分钟）。
2. 页面定时轮询 `/qr/poll`；用户用企业微信扫码并确认。
3. 插件拿到机器人凭据后：将 secret 写入 DSH 凭据库（默认引用名 `WECOM_BOT_SECRET`），将 `botId / secretRef / boundAt / source` 写入 `DSH_HOME/wecom-addons/connection.json`。
4. 约 500ms 后自动重载插件，用新身份连接企业微信。
5. 连接身份读取顺序：`connection.json` → 插件设置里的 `botId / secretEnv`。旧配置不会被删除，可作为回退。

## 流式卡片（dsh-im 风格）

- 只显示一张卡片：执行中正文前是 `<think>` 状态头，例如 `正在思考中…`、`正在使用 shell…`、`正在整理结果…`；随模型输出逐字更新正文。
- 完成后去掉状态头，卡片内只保留最终正文；不展示工具调用清单或耗时明细。
- 超长正文按字节预算自动续页，标记 `（1/n）`、`（续 i/n）`。
- 中文等 UTF-8 文本按字符边界截断，不会切坏多字节字符。

## 文件与图片

- `/push <绝对路径>` 或 `POST /api/wecom-addons/push`（`{chat, path}`）：文件必须位于白名单目录内。默认白名单为 `DSH_HOME/wecom-bot/outbox`，可用 `WECOM_ADDONS_ALLOWED_DIRS` 追加目录。
- 队列文件 `DSH_HOME/wecom-bot/push-queue.jsonl`，每行一条 `{"path":"...","chat":"..."}`，由插件每 5 秒轮询并上传发送。
- 企业微信内发送图片：默认 20 秒内连发聚合，随后文字说明一次性提交给模型。
- 入站文件保存到 `DSH_HOME/wecom-bot/inbox`（可用 `WECOM_ADDONS_INBOUND_DIR` 覆盖），上限 100 MB。
- 模型生成的方案文件会写到白名单第一个目录（默认 `outbox`），推送失败时降级为直接发送文本。

## 可选：/task 与 Obsidian

`/task` 支持把自然语言解析为 Obsidian TaskNotes 任务（写入 `TaskNotes/Tasks`）或按时间筛选用中文回答。默认关闭（`taskEnabled: false`）。开启后可设置 `WECOM_ADDONS_OBSIDIAN_VAULT` 指向 Vault（默认 `~/Documents/Obsidian Vault`）。

## 设置与状态

- 功能开关保存在插件目录的 `addons.config.json`，多数即时生效；`mirrorMode` 默认 `whole`（隐式状态单卡正文）。
- `/api/wecom-addons/status` 返回：构建号、host 基线版本、连接状态、绑定身份（脱敏 botId）、运行错误等，便于排障。
- `GET /api/wecom-addons/qr/info` 返回脱敏后的当前绑定信息。

## 排障

- **插件未连接**：确认官方 `dsh-wecom-bot` 已禁用且没有其他进程/机器使用同一 botId（或重新扫码绑定一个新的机器人）。
- **扫码后没有上线**：查看状态端点或 DSH 日志里的重载结果；重新扫码会自动作废旧二维码。
- **/push 报「仅允许推送白名单目录内的文件」**：把文件放到 `DSH_HOME/wecom-bot/outbox`，或通过环境变量 `WECOM_ADDONS_ALLOWED_DIRS` 添加目录后重启 DSH。
- **host 基线提示不一致**：运行 `node tools/rebase.cjs --dry-run` 查看计划，再运行 `node tools/rebase.cjs` 对齐官方已安装版本。

## 许可证

MIT。见根目录 `LICENSE`、`LICENSE.dsh-wecom-bot` 与 `NOTICE`。
