# host/ 基线记录

本目录是 `dsh-wecom-bot` **host 侧的整体副本（fork 层）**，由 `dsh-wecom-addons` 自己加载运行。
官方 `dsh-wecom-bot` 插件被禁用，不再运行它的 host；官方升级、重装、覆盖都碰不到这里的文件。

## 当前基线

<!-- BASELINE:GENERATED:BEGIN -->
<!-- 本区块由 node tools/rebase.cjs 自动生成，手改会被下次 rebase 覆盖。 -->

| 项 | 值 |
|---|---|
| 基线官方版本 | **1.2.3** |
| 基线来源 | 已安装的 `dsh-wecom-bot@1.2.3` 包内 `dist/host` |
| 对齐日期 | 2026-12-14 |
| 文件数 | 36 个 `.js`（22 个 host 根模块 + 13 个 `bridge/` 模块 + 1 个 `shared/protocol.js`） |
| 补丁标记 | `bridge/index.js` 内 14 处（期望 14） |
| plan 重放 | 已生效，落在第 575、576 行 |

`/* @wecom-addons-hook */` 标记行号：

17, 60, 63, 144, 145, 165, 227, 299, 440, 461, 483, 484, 539, 1040

<!-- BASELINE:GENERATED:END -->

## 布局说明

host 侧的模块解析是**相对路径**：

- `host/*.js` → `import ... from '../shared/protocol.js'`（指向 `host/shared/protocol.js`）
- `host/bridge/*.js` → `import ... from '../catalog.js'`（指向 `host/catalog.js`）

所以 `host/shared/protocol.js` 是**必须存在**的，不能省。官方 `dist/` 里 `host/` 与 `shared/` 是**同级**目录，
我们这边把 `shared/` 折叠进了 `host/shared/`，让整个 fork 自包含。

## 打了补丁的文件（仅一个）

`host/bridge/index.js`——含 14 处 `/* @wecom-addons-hook */` 标记 + 1 处 plan-review 重放块。
其余 35 个文件是官方原样字节，未做任何修改，可直接被新版覆盖。

补丁内容（逐条对应 `tools/patches.cjs` 的 PATCHES 数组；编号沿用旧 `inject.cjs` 的 HOOKS 序号）：

| # | 作用 |
|---|---|
| 1 | `createRequire` 引导 + `__wecomAddonsRequire` |
| 2 | 构造 `__wecomAddons`（含 require 缓存自清），在 `createBridge` 内 |
| 3 | `reply()` 改名 `__wecomAddonsReplyBase` 保留原实现 |
| 4 | 新增 `reply()` wrapper 走分片 |
| 5 | outbox `allow()` 末尾追加订阅群放行 |
| 6-7 | admin 通知收尾 + 订阅群 chat 补齐 |
| 8 | `content` 归一 + 图片入站钩 |
| 9 | 非文本消息（图片）前置处理 |
| 10 | 命令文本前置处理 |
| 11 | 纯文本前置处理 |
| 12-13 | turn-complete 分片信标 |
| 14 | 在线回调末尾 `notifyBoot()` |

另有 plan-review 重放（`PLAN_ANCHOR` → `PLAN_REPLACEMENT`），落在 onQuestion 的 plan-review 分支：

```js
journal.write({ event: 'dsh.question', sessionId, delegated: 'review-wecom', questions: request.questions, chats });
void __wecomAddons.pushPlanDocument(chats, request.questions, info.title);
```

把「只发文字通知」改成「推计划正文 + 走标准问答卡链路」。

**相对原注入版的唯一改动**：`createAddons` 的 `require` 从硬编码绝对路径改成 `require('../../addons.cjs')`（相对本文件解析）。这样包目录改名、整体搬迁都不会失效。

## 官方升级后怎么对齐

```bash
node tools/rebase.cjs --dry-run     # 先看计划
node tools/rebase.cjs               # 默认 desktop profile
node tools/rebase.cjs --from web    # 换 profile
```

流程：读官方新版 `dist/host/` → 逐文件比对 `host/` → 无标记的文件整文件覆盖 → `bridge/index.js` 用
`tools/patches.cjs` 把 14 处 + plan 重放按锚点重打进新版 → 全部命中才写回并更新上面的生成区；
任一锚点失配则**不改写** `bridge/index.js`（保留上一份能跑的副本），把失配详情落到 `host/PENDING-PATCHES.md`。

补丁有多版本变体机制：同一处逻辑在不同官方版本里源码形状不同时，在 `tools/patches.cjs` 对应项里加
`[[锚点新, 注入新], [锚点旧, 注入旧]]`。锚点与注入文本必须**成对**——注入文本要贴合该版本上下文
（例如 1.2.2 的 `runCommand` 调用没有 `replyCards` 参数，注入里就不能出现它）。

自检：`node tools/check-baseline.cjs` 输出 `{ baseline, installed, stale, reason }`；
状态端点 `http://127.0.0.1:18771/api/wecom-addons/status` 的 `baseline` / `installedOfficial` / `baselineStale` 同源。
`baselineStale: true` 表示官方已升到别的版本，增强功能仍跑在旧桥上——不致命，但应尽快 rebase。

## 不能碰的东西

- `pluginHome()` 由 `host/journal.js:16` 从 `DSH_HOME` 环境变量算出（`DSH_HOME/wecom-bot`），**与本目录位置无关**；
  凭证、路由 store、卡片记忆、日志全部还在 `DSH_HOME/wecom-bot`，禁用官方插件不影响数据。
- `host/bridge/index.js` 必须保持 **UTF-8 无 BOM + LF 行尾**。手工编辑时不要用会转 CRLF 的工具。
- 本目录里不要引入新的裸 specifier import：目前只有 `host/config.js` 的 `@deepseek-ai/schemastery` 与
  `host/runtime.js` 的 `@wecom/aibot-node-sdk` 两个，靠 `index.js` 顶部的 `registerHooks` 映射到 profile 的 node_modules。
