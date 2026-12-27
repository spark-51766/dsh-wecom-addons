# dsh-wecom-addons

把**企业微信智能机器人**接入 DeepSeek Harness（DSH）的增强插件：**扫码绑定、换机即用**，聊天里用一张流式卡片显示执行状态和回答正文，长回复自动分片，支持文件推送、图片聚合与任务管理。

> 本插件自带一份 `dsh-wecom-bot` 的 host 侧 fork（`host/`），由插件自己连接企业微信。**官方 `dsh-wecom-bot` 插件需要保持禁用**（同一个 botId 只允许一条 WebSocket 连接）。两者不是同一个项目，详见下文「与官方插件的关系」。

## 功能

- **扫码接入企业微信**：设置页点「扫码接入企业微信」，企业微信扫一扫并确认即可绑定机器人；换一台机器只要装好 DSH 和本插件，再扫一次码。secret 写入 DSH 凭据库，身份信息写入本机 `DSH_HOME/wecom-addons/connection.json`，旧配置自动保留回退。
- **隐式状态单卡流式正文（dsh-im 风格）**：回答过程中只更新同一张卡片，`<think>` 里是一句状态（`正在思考中…` / `正在使用X…` / `正在整理结果…`），外面是逐字生成中的回答正文；完成后只保留最终正文，不列出工具调用明细。
- **长回复自动分片**：按 Markdown 结构分片，代码块、表格保持完整，超长表格自动重复表头；整段镜像正文超长时自动分卡接续。
- **`/push` 文件推送队列**：通过队列文件或 HTTP 接口把白名单目录内的文件发送到聊天（默认 `DSH_HOME/wecom-bot/outbox` + 当前 Workspace 的 `01_产物`/`02_脚本`/`06_数据`，可用环境变量追加目录）。
- **图片 / 文件入站**：企业微信发来的图片可连发聚合后一次提交给模型；文件落盘到当前 Workspace 的 `01_产物/inbox`（无可用 Workspace 时回退 `DSH_HOME/wecom-bot/inbox`），交给 DSH 自有工具解析。
- **会话与命令**：`/menu` 可点击命令面板、`/model`、`/plan`、`/use`、`/subscribe`、`/queue`、`/cleanup` 等会话管理命令。
- **`/task`（可选，默认关闭）**：用自然语言写入/查询 Obsidian TaskNotes 任务库，需要已有对应 Vault。

## 安装

已发布到 npm：[`dsh-wecom-addons`](https://www.npmjs.com/package/dsh-wecom-addons)（当前 `1.0.3`；npm 的 `0.0.0-stage` 是首次发布时的占位版本，忽略即可）。需要 Node.js ≥ 22 和 DSH。

1. 安装插件（任选一种）：
   - **npm（推荐）**：
     ```powershell
     dsh plugin --profile desktop add dsh-wecom-addons
     ```
     （`--profile` 换成你实际使用的 profile 名，如 `web`；也可在 DSH 插件管理里按 npm 包名安装。）
   - **自包含 tgz（换机/离线推荐）**：在插件目录执行下面命令，把运行时依赖一起打进 `dist/dsh-wecom-addons-<version>.tgz`；这个文件可以拷到任意位置/机器，在 DSH 插件管理里选 **Add plugin → tgz/本地目录** 并选中它即可。安装后解包为 profile `node_modules` 里的真实目录，不依赖工作区路径。
     ```powershell
     npm install --omit=dev
     npm run pack:self
     ```
     也可以从 [Releases](https://github.com/spark-51766/dsh-wecom-addons/releases) 下载最新 `dsh-wecom-addons-*.tgz` 安装。
   - **本地目录 / 源码（开发调试）**：`git clone https://github.com/spark-51766/dsh-wecom-addons.git`（或下载 `main` zip 解压），在插件目录执行 `npm install --omit=dev`，然后在 DSH 插件管理里选 **Add plugin → 本地目录**。注意本地目录安装会在 profile 里留下指向该目录的链接，**换机或移动目录后需要重新安装**；长期使用建议改用上面的自包含 tgz。
2. **禁用官方 `dsh-wecom-bot` 插件**（同一 botId 只能有一个连接持有者）。
3. 重启对应的 DSH profile（desktop / web）。
4. 打开 **设置 → 企业微信 bot**，点 **「扫码接入企业微信」**，用企业微信 App「扫一扫」并在手机上确认。绑定成功后插件会自动重载并上线。

## 与官方插件的关系

`host/` 目录是本插件随包携带的 host 侧代码，源自 [dsh-wecom-bot](https://github.com/lastorder/dsh-wecom-bot) **1.2.3**（MIT License）。其中 `host/bridge/index.js` 带有 14 处 `@wecom-addons-hook` 钩子调用本插件的 `addons.cjs`，其余 host 文件保持官方原样（见 `host/BASELINE.md`）。插件运行期间**官方 `dsh-wecom-bot` 必须禁用**，但历史数据不受影响：凭据、路由、卡片记忆与日志仍位于 `DSH_HOME/wecom-bot/`，本插件直接读写同一份数据。

官方插件升级后如需跟进新版桥，可运行：

```powershell
node tools/rebase.cjs --dry-run   # 先看计划
node tools/rebase.cjs             # 从已安装的官方版本对齐 host/ 并重打钩子
```

本项目为独立增强插件，与上游作者无关，也不受其背书。上游版权与许可声明见 [`LICENSE.dsh-wecom-bot`](./LICENSE.dsh-wecom-bot) 与 [`NOTICE`](./NOTICE)。

## 配置

主要开关都在插件设置页（扫码卡片下方），写入 `DSH_HOME/wecom-addons/addons.config.json`（与 `connection.json` 同目录，重装/升级不会被覆盖；旧版插件目录里的 `addons.config.json` 仍会作为回退读取），多数改动即时生效。以下为可选的环境变量：

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `WECOM_ADDONS_ALLOWED_DIRS` | 仅 `DSH_HOME/wecom-bot/outbox` | 在默认 outbox 和工作区目录之外追加 `/push` 白名单目录，多个用系统路径分隔符（Windows `;`，macOS/Linux `:`） |
| `WECOM_ADDONS_ADMIN_CHAT` | 空（取已配置管理员） | 推送队列/HTTP 接口未指定 `chat` 时的默认接收人 |
| `WECOM_ADDONS_INBOUND_DIR` | 当前 Workspace 的 `01_产物/inbox`（无可用 Workspace 时 `DSH_HOME/wecom-bot/inbox`） | 入站文件的落盘目录 |
| `WECOM_ADDONS_OBSIDIAN_VAULT` | `~/Documents/Obsidian Vault` | `/task` 使用的 Obsidian Vault 路径 |
| `WECOM_TASK_DIR` | `<Vault>/TaskNotes/Tasks` | 直接覆盖 `/task` 使用的任务目录（设置后忽略 Vault 环境变量） |
| `WECOM_EXTRA_WORKSPACES` | 空 | 额外纳入白名单/入站推导的工作区根目录，多个用系统路径分隔符 |
| `WECOM_ADDONS_HTTP_PORT` | `18771` | 只读状态端点 `/api/wecom-addons/status` 与扫码回退接口的端口 |

数据与凭据：

- 企业微信机器人 secret 写入 DSH 凭据库（默认凭据名 `WECOM_BOT_SECRET`，可在设置页修改 `secretEnv`）。
- 扫码绑定的 botId / secretRef / 绑定时间存于 `DSH_HOME/wecom-addons/connection.json`；没有该文件时回退到插件配置中的 botId 与凭据名。
- 设置页的功能开关存于 `DSH_HOME/wecom-addons/addons.config.json`。
- 会话、路由、卡片记忆、日志和文件都在 `DSH_HOME/wecom-bot/` 下，与官方插件共用。

## 开发与自检

```powershell
npm test            # 扫码流程测试 + DSH 0.4 兼容测试 + 路径可移植性测试 + 离线冒烟
npm run check       # 入口文件语法检查
npm run pack:self   # 生成自包含 tgz（dist/dsh-wecom-addons-<version>.tgz）
node tools/patches.cjs          # 桥补丁往返自检（需已安装官方 1.2.3 作为基线）
node tools/check-baseline.cjs   # 当前 host/ 基线是否与已安装官方版一致
```

目录结构：

| 路径 | 说明 |
|---|---|
| `index.js` | DSH 插件入口：Config schema、凭据与扫码绑定、状态端点、启停 host runtime |
| `client.js` | 设置页浏览器半边：扫码卡片与功能开关 |
| `qr-auth.js` / `qr-onboarding.js` | 企业微信扫码授权与本地绑定会话 |
| `host/` | 官方 host 侧 fork 层（MIT，见 `host/BASELINE.md`） |
| `addons.cjs` / `commands.cjs` | 增强能力与命令实现 |
| `tools/` | 基线对齐、补丁定义与测试 |

## 许可证

[MIT](./LICENSE)。`host/` 中包含的 `dsh-wecom-bot` 代码同样为 MIT 许可，版权归 lastorder 所有，详见 [`LICENSE.dsh-wecom-bot`](./LICENSE.dsh-wecom-bot) 与 [`NOTICE`](./NOTICE)。
