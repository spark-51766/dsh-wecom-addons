// dsh-wecom-addons — 企微 bot 增强插件（自管宿主版）
//
// 架构：
//   本插件把官方 dsh-wecom-bot 的 host 侧整体拷进 ./host/（MIT fork 层）自己
//   加载运行，并由本文件的 apply() 拉起 runtime。官方 dsh-wecom-bot 插件需要
//   保持禁用（企微连接 WSClient 同一 botId 只能有一个持有者），由本插件接管；
//   官方 bot 的凭证、路由 store、卡片记忆、日志仍落在 DSH_HOME/wecom-bot/，
//   禁用官方插件不影响历史数据，本插件直接读写同一份。
//
// 三层职责：
//   Layer 0 — host/（fork 层）：官方 runtime + bridge 副本，bridge/index.js 内
//             14 处 `/* @wecom-addons-hook */` 补丁块 + plan 重放，补丁清单在
//             tools/patches.cjs，官方升级后用 node tools/rebase.cjs 对齐。
//   Layer 1 — companion（自托管 HTTP 状态端点）：127.0.0.1:18771 的
//             /api/wecom-addons/status，暴露基线/运行状态，不依赖 ctx.connection。
//   Layer 2 — 本文件：Config schema（设置页开关）+ 启动/卸载 host/runtime.js +
//             实时回答正文桥（进度卡显示 AI 正在写的正文）。
//
// 可选能力：设置页「扫码接入企业微信」（qr-auth.js / qr-onboarding.js），
// 扫码后把机器人 secret 写入 DSH 凭据库并绑定 botId，支持换机即用。
//
// 官方 bot 升级后：状态端点报 baselineStale:true → node tools/rebase.cjs →
// 重启 DSH。

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'node:http';

import { createJournal, pluginHome, resolveDshHome } from './host/journal.js';
import { createRuntime } from './host/runtime.js';
import { stateRoute, storeRoute } from './host/routes.js';
import { WecomQrAuth } from './qr-auth.js';
import { createQrOnboarding, qrFetchRoutes } from './qr-onboarding.js';

const require = createRequire(import.meta.url);
const fs = require('node:fs');
const HERE = path.dirname(fileURLToPath(import.meta.url)); // 必须在 CONFIG_PATH / TOOLS 之前定义

// 基线自检（普通 CJS，独立可跑：node tools/check-baseline.cjs）
// 每次调用都清掉 require 缓存重新加载：这个文件是纯读逻辑，改完不必重启宿主，
// 状态端点下一次请求就能反映新判定（否则改了 check-baseline.cjs 还得再重启一次）。
const CHECK_BASELINE_PATH = require.resolve('./tools/check-baseline.cjs');
// 单例守卫句柄：同一进程内同一时刻只允许一个 wecom-addons 实例持有
// 企微 WS 连接、18771 状态端点与 journal。重载（ctx.fiber.restart / HMR /
// 重复 apply）时新实例先同步拆掉旧实例，再由旧实例的 cleanup 兜底 stop：
// 否则旧 runtime 的 WS 与新连接互踢，状态端点停在 displaced（12-16 事故）。
const INSTANCE_KEY = Symbol.for('wecom-addons.active-instance.v1');
function loadCheckBaseline() {
  try {
    delete require.cache[CHECK_BASELINE_PATH];
    return require('./tools/check-baseline.cjs');
  } catch (e) {
    console.warn('[wecom-addons] 未能加载 tools/check-baseline.cjs：' + (e && e.message || e));
    return null;
  }
}
// 启动时先加载一次：模块本身有问题就在 apply 早期以 console.warn 暴露出来。
loadCheckBaseline();

// ===== 实时回答正文桥（供企微流式进度卡显示 AI 正在写的正文）=====
// 本插件（index.js，有活的 cordis ctx）监听 agent/assistant-stream，把 AI 逐块
// 生成的回答正文按 sessionId 累积到 globalThis 上的共享 Map；被 host/bridge 以 CJS
// require 加载的 addons.cjs 从同一个 Map 读取，进度卡即可显示逐字正文而非步骤计数。
// 两侧用同一个 Symbol.for key → 同一进程内共享，无需改 bridge 的 submitPrompt，
// 也不依赖任何第三方的私有流式接口。
const LIVE_TEXT_KEY = Symbol.for('wecom-addons.live-assistant-text.v1');
const LIVE_TEXT_MAX = 64; // 最多保留多少个会话的累积文本，防内存泄漏
function liveTextStore() {
  let m = globalThis[LIVE_TEXT_KEY];
  if (!m) { m = new Map(); globalThis[LIVE_TEXT_KEY] = m; }
  return m;
}
function clearLiveText(sid) {
  try { if (sid) liveTextStore().delete(String(sid)); } catch { }
}
// 宿主机真实事件 payload = { agent, frame }：会话 ID 在 agent.session.id，
// 逐字正文在 frame.chunk.type 'text-delta'/'reasoning-delta' 的 chunk.text 里。
// frame.type 'start'/'end' 不带正文；'start' 用来给新一轮清空重来。
function onAssistantStream({ agent, frame } = {}) {
  try {
    const sid = agent && agent.session ? agent.session.id : null;
    if (!sid || !frame || typeof frame !== 'object') return;
    const store = liveTextStore();
    const key = String(sid);
    // 新一轮开始：清空上一轮残留（正常完成时 addons.cjs 也会清，这里兜底）。
    if (frame.type === 'start') { store.delete(key); return; }
    if (frame.type === 'end') return;
    const chunk = frame.chunk;
    if (!chunk || typeof chunk !== 'object') return;
    let e = store.get(key);
    if (!e) {
      e = { answer: '', thinking: '', updatedAt: Date.now() };
      store.set(key, e);
      if (store.size > LIVE_TEXT_MAX) {
        const oldest = store.keys().next().value;
        if (oldest !== undefined && oldest !== key) store.delete(oldest);
      }
    }
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') e.answer += chunk.text;
    else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') e.thinking += chunk.text;
    else return; // usage 等非正文 chunk 不推进 updatedAt
    e.updatedAt = Date.now();
  } catch { /* 实时文本是增强，任何异常都不影响 AI 主流程 */ }
}

// ===== 设置页可配置开关（DSH Config schema，与官方插件一致）=====
// 开关经 Config schema 投影到「桌面插件设置页」；apply 把生效值写入本机
// DSH_HOME/wecom-addons/addons.config.json（与 connection.json 同目录），由 addons.cjs
// 实时读取（见 addons.cjs 的 FEATURE 代理）。volatile 字段改动即时生效；
// botId / secretEnv / hookLayerEnabled / companionEnabled 改动会重载插件。
// 不写进插件目录：重装/升级不会被覆盖，也不依赖工作区路径。旧版留在插件目录里的
// addons.config.json 仍会作为回退读取，便于平滑迁移。
const CONFIG_PATH = path.join(resolveDshHome(process.env), 'wecom-addons', 'addons.config.json');
const LEGACY_CONFIG_PATH = path.join(HERE, 'addons.config.json');

const SWITCH_DESC = {
  botId: '企业微信智能机器人的 Bot ID（必填）。改动会重建连接。',
  secretEnv: 'Bot Secret 在 DSH 凭据库中的引用名（默认 WECOM_BOT_SECRET）；Secret 本身不写入任何配置文件。',
  menuEnabled: '命令菜单：发送 /menu 弹出可点击的命令面板。',
  menuCommands: '菜单显示哪些命令：留空=全部；可勾选子集并排序（只影响菜单，命令本身总能手打）。',
  imagesEnabled: '图片入站：接收企微发来的图片并转发给 DSH。',
  filesEnabled: '文件入站：接收企微发来的文件（PDF/Word/Excel/图片等），落盘后用 DSH 自有工具读取（默认开）。',
  imageBatchEnabled: '图片连发聚合：把一定窗口内连发的多张图片合并为一次提交。',
  imageBatchWindowMinutes: '图片聚合窗口（分钟）：连发图片后等待文字说明的时长；可调 1–120 分钟。',
  liveProgressEnabled: '流式进度：单条消息原地刷新「进行中」进度，不刷屏。',
  bootNotifyEnabled: '重启通知：DSH 重启完成后给管理员推一条「服务已重启」。',
  queueHintEnabled: '已排队提示：提交时若该会话正在跑，明确回「已排队」。',
  queueChoiceEnabled: '排队/插队卡片：提交到正在跑的会话时，推卡片让你选「排队」还是「插队」。',
  queueBoardEnabled: '排队队列卡片：/queue 列出当前会话排队消息，可删除/改内容/转即时引导（默认开）。',
  notifyUnboundSessions: '管理员通知范围：开=恢复官方行为（管理员收所有会话通知）；关=只收有绑定的会话（推荐）。',
  textAnswerEnabled: '文字答题：直接回文字即喂回模型（已交回原生卡片，默认关）。',
  textApprovalEnabled: '文字审批：允许/拒绝用文字（已交回原生卡片，默认关）。',
  splitReplyEnabled: '长回复分片：超长回复自动拆成多条发送。',
  pushEnabled: '文件推送：/push 把工作区文件推到聊天。',
  taskEnabled: 'Obsidian 任务：/task 写/查 Obsidian TaskNotes 任务。',
  addonCommandsEnabled: '自有命令：18 个自有命令与合并版 /help（含 /model、/plan、/say 等）。',
  quoteContextEnabled: '引用即上下文：引用一条消息后，把被引用原文拼进提交内容（默认关，需主动开启）。',
  hookLayerEnabled: '企微接管：开=本插件自己作为企微 bot 运行（host/ 自管副本）；关=不连企微（官方 bot 已停用，等于整体停服）。改动需重载插件。',
  companionEnabled: '状态端点：127.0.0.1:18771 的 /api/wecom-addons/status 自检端点（改动需重载插件）。',
  structuredChunkEnabled: '结构化分片：长回复按代码块/表格边界切分，避免 markdown 渲染破碎。',
  sendLimitPerMinute: '发送限流：每会话每分钟最多发多少条（1–30，默认 15），超限自动等待，防企微 45009 限流。',
  progressThrottleSeconds: '进度帧节流：流式进度至少间隔多少秒刷一帧（0=不节流保持现状，1–60）。',
  progressFrameNumbering: '进度帧编号：在进度文本前加「[帧n]」序号，方便观察刷新节奏。',
  progressAdaptiveEnabled: '自适应刷新：新内容字数达标就立即刷新进度卡，没新内容时不空转（推荐开）。',
  progressAdaptiveChars: '自适应字数阈值：累计新增多少字就刷新一次（50–2000，默认 200）。',
  progressRefreshSeconds: '兜底刷新间隔：没有新内容时最多多久看一次进度（2–60 秒，默认 10）。',
  progressThinkMaxChars: '思考降噪：思考阶段最多显示前多少字+省略，不滚完整推理（100–4000，默认 400）。',
  progressDoneChars: '完成态保留正文尾字数：0=只留一行「完整回复见下」（0–2000，默认 0）。',
  progressSessionTagEnabled: '会话标签：进度卡标注目标会话标题，/say 跨会话或多个订阅时可分辨。',
  progressBlockChars: '正文滚动块大小：进度卡每次显示多少字（500–8000，默认 2400）。',
  progressThinkingEnabled: '思考镜像：关=思考阶段只显示「思考中…」，不镜像推理过程。',
  mirrorMode: '进度卡镜像模式：off=只显示进行中；task=只镜像步骤/工具；compact=正文末尾一段（默认）；full=滚动正文只显示最新一块；whole=dsh-im 风格隐式状态+完整正文（单卡原地更新，执行中在 <think> 里显示一句状态——正在思考中…/正在使用X…/正在整理结果…，完成只留最终正文，不显示工具流明细、不显示思考正文；超长自动分卡接续）；thinking=正文+思考；all=任务+正文+思考。',
  progressCompactChars: '精简正文窗口：compact 模式显示正文末尾多少字（100–4000，默认 600）。',
  todoMirrorEnabled: '任务清单镜像：进度卡叠加显示会话自己维护的任务及状态刷新（默认开，可与任意正文模式叠加）。',
  autoTitleEnabled: '会话自动命名：新会话首句后自动改成「工作/杂项_日期_序号」并 pin 住标题；默认开，关掉则不再自动改名。',
  autoSubscribeOnSelect: '选中会话即自动订阅：用 /session（或 /use、引用跳转）选中会话时把它加入本对话订阅；默认开，关掉则不再自动订阅。',
};

// 加载 schemastery 构建 Config schema。
// 关键：必须让宿主把 schemastery 解析到当前 profile 的 node_modules（与官方
// dsh-wecom-bot 的 `import z from '@deepseek-ai/schemastery'` 一致），否则
// runtime.Config 为 undefined，设置页命名空间永远不进入 describe()（表单全灰、
// 不可点击）。策略：先走裸 specifier（宿主会拦截解析）；失败再退到若干绝对路径。
// 注：自管 host/ 用的是插件自身 node_modules 里的 schemastery（package.json 已声明），
// 这里保留多路径兜底只是为了兼容宿主解析行为差异。
let Schema = null;
{
  const bare = '@deepseek-ai/schemastery';
  const urls = [bare];
  const nmRoots = [
    path.join(HERE, 'node_modules'),
    process.env.DSH_PROFILE_DIR && path.join(process.env.DSH_PROFILE_DIR, 'node_modules'),
    process.env.DSH_HOME && path.join(process.env.DSH_HOME, 'profiles', process.env.DSH_PROFILE || 'desktop', 'node_modules'),
    path.join(process.env.USERPROFILE || require('node:os').homedir(), '.dsh', 'profiles', 'desktop', 'node_modules'),
    path.join(process.env.USERPROFILE || require('node:os').homedir(), '.dsh', 'profiles', 'web', 'node_modules'),
  ].filter(Boolean);
  for (const nm of nmRoots) urls.push(pathToFileURL(path.join(nm, '@deepseek-ai', 'schemastery', 'lib', 'index.mjs')).href);
  for (const spec of urls) {
    try {
      const mod = await import(spec);
      Schema = mod.default || mod;
      if (Schema && typeof Schema.object === 'function') break;
      Schema = null;
    } catch { /* try next */ }
  }
}
if (!Schema) console.warn('[wecom-addons] 未找到 @deepseek-ai/schemastery：设置页开关不可用，外挂按默认值运行。');

// DSH 把 .volatile() 字段以稳定的 Volatile 包装对象 { get() } 传给 apply()
// （见 @deepseek-ai/schemastery 的 Schema.resolve / wecom-bot 的 config.botId.get()）；
// 非 volatile 字段则是裸值。统一解包，避免把包装对象误当成布尔值/数字——
// 包装对象 !== false 恒为 true、Number(包装对象) 为 NaN，曾导致开关/窗口值读错。
function readVal(v) {
  return v && typeof v === 'object' && typeof v.get === 'function' ? v.get() : v;
}

function resolveConfig(config = {}) {
  const v = (k) => readVal(config[k]);
  const menuCommands = v('menuCommands');
  return {
    // —— 连接身份（原官方 bot Config 的两个字段，官方 bot 停用后由本插件提供）——
    botId: String(v('botId') || '').trim(),
    secretEnv: String(v('secretEnv') || '').trim() || 'WECOM_BOT_SECRET',
    menuEnabled: v('menuEnabled') !== false,
    menuCommands: Array.isArray(menuCommands) ? menuCommands.slice() : [],
    imagesEnabled: v('imagesEnabled') !== false,
    filesEnabled: v('filesEnabled') !== false,
    imageBatchEnabled: v('imageBatchEnabled') !== false,
    liveProgressEnabled: v('liveProgressEnabled') !== false,
    bootNotifyEnabled: v('bootNotifyEnabled') !== false,
    queueHintEnabled: v('queueHintEnabled') !== false,
    queueChoiceEnabled: v('queueChoiceEnabled') !== false,
    queueBoardEnabled: v('queueBoardEnabled') !== false,
    notifyUnboundSessions: v('notifyUnboundSessions') === true,
    textAnswerEnabled: v('textAnswerEnabled') === true,
    textApprovalEnabled: v('textApprovalEnabled') === true,
    splitReplyEnabled: v('splitReplyEnabled') !== false,
    pushEnabled: v('pushEnabled') !== false,
    taskEnabled: v('taskEnabled') !== false,
    addonCommandsEnabled: v('addonCommandsEnabled') !== false,
    quoteContextEnabled: v('quoteContextEnabled') === true,
    hookLayerEnabled: v('hookLayerEnabled') !== false,
    companionEnabled: v('companionEnabled') !== false,
    imageBatchWindowMinutes: (() => {
      // 新版：分钟数，1–120；兼容旧的 imageBatchWindowMs（毫秒）存储值。
      const m = Number(v('imageBatchWindowMinutes'));
      if (Number.isFinite(m) && m > 0) return Math.min(120, Math.max(1, Math.round(m)));
      const legacyMs = Number(v('imageBatchWindowMs'));
      if (Number.isFinite(legacyMs) && legacyMs > 0) return Math.min(120, Math.max(1, Math.round(legacyMs / 60000)));
      return 1;
    })(),
    // —— 健壮性增强的四项新增配置（默认保守）——
    structuredChunkEnabled: v('structuredChunkEnabled') !== false,
    sendLimitPerMinute: (() => {
      const n = Number(v('sendLimitPerMinute'));
      return Number.isFinite(n) && n > 0 ? Math.min(30, Math.max(1, Math.round(n))) : 15;
    })(),
    progressThrottleSeconds: (() => {
      const n = Number(v('progressThrottleSeconds'));
      return Number.isFinite(n) && n > 0 ? Math.min(60, Math.max(0, Math.round(n))) : 0;
    })(),
    progressFrameNumbering: v('progressFrameNumbering') === true,
    progressAdaptiveEnabled: v('progressAdaptiveEnabled') !== false,
    progressAdaptiveChars: (() => {
      const n = Number(v('progressAdaptiveChars'));
      return Number.isFinite(n) && n > 0 ? Math.min(2000, Math.max(50, Math.round(n))) : 200;
    })(),
    progressRefreshSeconds: (() => {
      const n = Number(v('progressRefreshSeconds'));
      return Number.isFinite(n) && n > 0 ? Math.min(60, Math.max(2, Math.round(n))) : 10;
    })(),
    progressThinkMaxChars: (() => {
      const n = Number(v('progressThinkMaxChars'));
      return Number.isFinite(n) && n > 0 ? Math.min(4000, Math.max(100, Math.round(n))) : 400;
    })(),
    progressDoneChars: (() => {
      const n = Number(v('progressDoneChars'));
      return Number.isFinite(n) && n >= 0 ? Math.min(2000, Math.max(0, Math.round(n))) : 0;
    })(),
    progressSessionTagEnabled: v('progressSessionTagEnabled') !== false,
    progressBlockChars: (() => {
      const n = Number(v('progressBlockChars'));
      return Number.isFinite(n) && n > 0 ? Math.min(8000, Math.max(500, Math.round(n))) : 2400;
    })(),
    progressThinkingEnabled: v('progressThinkingEnabled') !== false,
    mirrorMode: (() => {
      const m = String(v('mirrorMode') || '');
      return ['off', 'task', 'compact', 'full', 'whole', 'thinking', 'all'].includes(m) ? m : 'compact';
    })(),
    progressCompactChars: (() => {
      const n = Number(v('progressCompactChars'));
      return Number.isFinite(n) && n > 0 ? Math.min(4000, Math.max(100, Math.round(n))) : 600;
    })(),
    todoMirrorEnabled: v('todoMirrorEnabled') !== false,
    autoTitleEnabled: v('autoTitleEnabled') !== false,
    autoSubscribeOnSelect: v('autoSubscribeOnSelect') !== false,
  };
}
const DEFAULT_CONFIG = resolveConfig({}); // 与 addons.cjs 的 DEFAULT_CONFIG 保持一致

// 写进 addons.config.json 的只有「功能开关」；botId / secretEnv 属连接身份，留在
// Config（DSH 的 settings 文档）里，不落到工作区的明文 JSON。
const CONNECTION_KEYS = new Set(['botId', 'secretEnv']);

// onlyKeys 为空 = 整份覆盖（设置页改动，值是可信的完整快照）；
// 否则只覆盖这些键，其余键保留磁盘原值。
// apply 期间必须传 onlyKeys —— 那里拿到的是 patch 层投影出来的配置，缺项会解析成
// 默认值；曾经因为无条件整份覆盖，把磁盘上的 imageBatchWindowMinutes=15 冲成 1。
// 读磁盘上的 addons.config.json。必须剥掉 BOM：这台机器上的编辑器/Set-Content 会
// 悄悄写 UTF-8 BOM，而 JSON.parse 遇到 BOM 直接抛错 —— 一旦被吞成 {}，
// 合并写入就会把整份配置清空。
function readAddonsConfig() {
  for (const candidate of [CONFIG_PATH, LEGACY_CONFIG_PATH]) {
    try {
      return JSON.parse(fs.readFileSync(candidate, 'utf8').replace(/^\uFEFF/, ''));
    } catch { /* 试下一个候选路径 */ }
  }
  return {};
}

function writeAddonsConfig(config, onlyKeys) {
  try {
    const picked = {};
    for (const [k, val] of Object.entries(config)) if (!CONNECTION_KEYS.has(k)) picked[k] = val;
    let features = picked;
  if (Array.isArray(onlyKeys)) {
      features = readAddonsConfig();
      for (const k of onlyKeys) if (!CONNECTION_KEYS.has(k) && k in picked) features[k] = picked[k];
    }
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(features, null, 2));
  }
  catch (e) { console.warn('[wecom-addons] 写 addons.config.json 失败：' + (e && e.message || e)); }
}

// ===== 扫码接入：每机连接身份（botId + secretRef）与 DSH 凭据 =====
// 凭据（secret）只进 DSH 凭据库（ctx.credentials.set）；这里只保存非敏感的 botId
// 与 secretRef，放在本机 DSH_HOME 下，不写进插件目录/工作区，也不改 profile 配置。
// 换机时插件目录可以整体复制，新机器在设置页扫码后即可绑定自己的机器人身份，
// 不会带着旧机器的 botId 去抢同一条企微长连接（同一 botId 只能有一个持有者）。
function connectionFilePath() {
  return path.join(resolveDshHome(process.env), 'wecom-addons', 'connection.json');
}
function readStoredConnection() {
  try {
    const info = JSON.parse(fs.readFileSync(connectionFilePath(), 'utf8').replace(/^\uFEFF/, ''));
    if (info && typeof info.botId === 'string' && info.botId.trim()) return info;
  } catch { /* 没绑定过：回退到 DSH 配置里的 botId */ }
  return null;
}
function writeStoredConnection(info) {
  const file = connectionFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2));
  fs.renameSync(tmp, file);
}
function maskBotId(botId) {
  const s = String(botId || '').trim();
  if (!s) return '';
  if (s.length <= 10) return s.slice(0, 2) + '***';
  return s.slice(0, 6) + '…' + s.slice(-4);
}
function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch { reject(new Error('请求体不是 JSON')); }
    });
    req.on('error', reject);
  });
}

function buildConfig(S) {
  if (!S) return undefined;
  try {
    const b = (k) => S.boolean().default(DEFAULT_CONFIG[k]).description(SWITCH_DESC[k] || k);
    return S.object({
      // 连接身份：原官方 dsh-wecom-bot 的 Config 只有这两个字段，官方 bot 停用后
      // 必须在设置页可填，否则 runtime 拿不到 botId / secretRef，永远不连。
      botId: S.string().default('').volatile().description(SWITCH_DESC.botId),
      secretEnv: S.string().role('credential-ref').default('WECOM_BOT_SECRET').volatile().description(SWITCH_DESC.secretEnv),
      menuEnabled: b('menuEnabled').volatile(),
      menuCommands: S.array(S.string()).default([]).description(SWITCH_DESC.menuCommands).volatile(),
      imagesEnabled: b('imagesEnabled').volatile(),
      filesEnabled: b('filesEnabled').volatile(),
      imageBatchEnabled: b('imageBatchEnabled').volatile(),
      liveProgressEnabled: b('liveProgressEnabled').volatile(),
      bootNotifyEnabled: b('bootNotifyEnabled').volatile(),
      queueHintEnabled: b('queueHintEnabled').volatile(),
      queueChoiceEnabled: b('queueChoiceEnabled').volatile(),
      queueBoardEnabled: b('queueBoardEnabled').volatile(),
      notifyUnboundSessions: b('notifyUnboundSessions').volatile(),
      textAnswerEnabled: b('textAnswerEnabled').volatile(),
      textApprovalEnabled: b('textApprovalEnabled').volatile(),
      splitReplyEnabled: b('splitReplyEnabled').volatile(),
      pushEnabled: b('pushEnabled').volatile(),
      taskEnabled: b('taskEnabled').volatile(),
      addonCommandsEnabled: b('addonCommandsEnabled').volatile(),
      quoteContextEnabled: S.boolean().default(false).description(SWITCH_DESC.quoteContextEnabled).volatile(),
      imageBatchWindowMinutes: S.number().default(DEFAULT_CONFIG.imageBatchWindowMinutes).description(SWITCH_DESC.imageBatchWindowMinutes).volatile(),
      hookLayerEnabled: b('hookLayerEnabled').volatile(),
      companionEnabled: b('companionEnabled').volatile(),
      structuredChunkEnabled: b('structuredChunkEnabled').volatile(),
      sendLimitPerMinute: S.number().default(DEFAULT_CONFIG.sendLimitPerMinute).description(SWITCH_DESC.sendLimitPerMinute).volatile(),
      progressThrottleSeconds: S.number().default(DEFAULT_CONFIG.progressThrottleSeconds).description(SWITCH_DESC.progressThrottleSeconds).volatile(),
      progressFrameNumbering: b('progressFrameNumbering').volatile(),
      progressAdaptiveEnabled: b('progressAdaptiveEnabled').volatile(),
      progressAdaptiveChars: S.number().default(DEFAULT_CONFIG.progressAdaptiveChars).description(SWITCH_DESC.progressAdaptiveChars).volatile(),
      progressRefreshSeconds: S.number().default(DEFAULT_CONFIG.progressRefreshSeconds).description(SWITCH_DESC.progressRefreshSeconds).volatile(),
      progressThinkMaxChars: S.number().default(DEFAULT_CONFIG.progressThinkMaxChars).description(SWITCH_DESC.progressThinkMaxChars).volatile(),
      progressDoneChars: S.number().default(DEFAULT_CONFIG.progressDoneChars).description(SWITCH_DESC.progressDoneChars).volatile(),
      progressSessionTagEnabled: b('progressSessionTagEnabled').volatile(),
      progressBlockChars: S.number().default(DEFAULT_CONFIG.progressBlockChars).description(SWITCH_DESC.progressBlockChars).volatile(),
      progressThinkingEnabled: b('progressThinkingEnabled').volatile(),
      mirrorMode: S.union([
        S.const('off'), S.const('task'), S.const('compact'), S.const('full'),
        S.const('whole'), S.const('thinking'), S.const('all'),
      ]).default(DEFAULT_CONFIG.mirrorMode).description(SWITCH_DESC.mirrorMode).volatile(),
      progressCompactChars: S.number().default(DEFAULT_CONFIG.progressCompactChars).description(SWITCH_DESC.progressCompactChars).volatile(),
      todoMirrorEnabled: b('todoMirrorEnabled').volatile(),
      autoTitleEnabled: b('autoTitleEnabled').volatile(),
      autoSubscribeOnSelect: b('autoSubscribeOnSelect').volatile(),
    }).description('wecom-addons 的功能开关；标注「需重载」的除外，其余改动即时生效。');
  } catch (e) {
    console.warn('[wecom-addons] 构建 Config schema 失败：' + (e && e.message || e));
    return undefined;
  }
}
export const Config = buildConfig(Schema);

// ===== 自管 host runtime =====

// 自管 host 直接消费官方的三个关键 service（与官方 host/index.js 的 inject 一致）：
//   credentials       —— 按 secretRef 取 Bot Secret
//   sessionController —— 列/建会话、切模型、读权限
//   connection        —— 给客户端挂 state/store 路由（拿不到就跳过，不影响连接）
// 不声明 inject 的话，cordis 对未声明 service 的访问会直接抛 "without inject"，
// 整个 apply 会在第一行 runtime 构造时炸掉。
export const inject = ['credentials', 'sessionController', 'connection'];

// 当前 profile 目录（用于基线自检）。DSH_PROFILE_DIR 可能是 profiles 根，也可能是
// 具体 profile 目录；两种都兼容，取不到则回落到 DSH_HOME/profiles/<DSH_PROFILE>。
function currentProfileDir() {
  const dir = process.env.DSH_PROFILE_DIR;
  if (dir && !/(?:^|[\\/])profiles$/i.test(dir)) return dir;
  const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || require('node:os').homedir(), '.dsh');
  const name = process.env.DSH_PROFILE;
  if (name) return path.join(home, 'profiles', name);
  return null;
}

// bridge 的创建发生在 apply 期间，但 14 处补丁块里的 `__wecomAddonsRequire('../../addons.cjs')`
// 是相对 host/bridge/index.js 解析的 —— 也就是本包的 addons.cjs，不需要额外桥接。

export function apply(ctx, config = {}) {
  const log = ctx.logger?.('wecom-addons') ?? console;
  let settings = resolveConfig(config);
  const takeover = settings.hookLayerEnabled; // 默认开；关掉等于停掉企微 bot
  const companionEnabled = settings.companionEnabled; // 默认开
  // 单例守卫：先同步拆掉上一个实例（停 WS / 停状态端点 / 停 timer），
  // 再让本实例接管。旧实例的 cleanup 之后仍可能被宿主调用，靠 stopped 兜底。
  try {
    const prev = globalThis[INSTANCE_KEY];
    if (prev && typeof prev.dispose === 'function') {
      log.info('[wecom-addons] 检测到上一个实例仍在，先同步拆除再接管');
      prev.dispose();
    }
  } catch (e) {
    log.warn('[wecom-addons] 拆除上一个实例失败：' + (e && e.message || e));
  }

  // 把设置页的开关值写到 addons.config.json，供 bridge 内加载的 addons.cjs 实时读取。
  // 只同步本层实际声明过的键：apply 拿到的 config 是 patch/settings 的投影，
  // 未声明的键会被 resolveConfig 解析成默认值，整份覆盖会把用户存在磁盘上的值冲掉。
  writeAddonsConfig(settings, Object.keys(config || {}));

  // ---- 自管 host runtime（Layer 0）----
  // 官方 dsh-wecom-bot 已禁用，本插件就是企微 bot 本体：建 journal → 建 runtime →
  // 注册 state/store 路由（官方设置页的接口，保留以便将来恢复官方 client）→ start。
  let runtime = null;
  let journal = null;
  let removeState = null;
  let removeStore = null;
  let starting = null;
  let stopped = false;
  let server = null;
  let qrController = null;
  const removeQrRoutes = [];
  // 同步拆除本实例持有的全部外部资源：WS/bridge（runtime.stop 的第一段是同步的）、
  // 事件监听、state/store 路由、18771 状态端点。新实例 apply 时先调它，
  // 旧实例 cleanup 再调同一份（幂等）。
  let dispose = () => {};
  // 启动期错误留档：apply 期间的异常只进宿主控制台（用户在 GUI 里看不到），
  // 所以这里自己存一份，状态端点与 README 的排障步骤都靠它定位。
  let bootError = null;
  // 供状态端点在 runtime 未建立时用【真实 ctx】重试构造（见 probeRuntime）。
  let configShim = null;
  let startSettled = false;
  let probeRuntime = null;
  let lastProbeAt = 0;
  // ctx.on(...) 的退订句柄：cleanup 时一并调用，避免热重载后旧闭包继续收事件（泄漏）。
  const ctxOffs = [];
  const keepOff = (off) => {
    if (typeof off === 'function') ctxOffs.push(off);
    else if (off && typeof off.dispose === 'function') ctxOffs.push(() => off.dispose());
  };

  // 本机当前生效的连接身份：扫码绑定过（connection.json）以它为准（新机器扫一次码
  // 就覆盖了 profile 里可能带过来的旧 botId）；没绑定过则用 DSH 配置里的值。
  const currentConnection = () => {
    const stored = readStoredConnection();
    const configBotId = String(readVal(config.botId) ?? '').trim();
    const configSecretRef = String(readVal(config.secretEnv) ?? '').trim() || 'WECOM_BOT_SECRET';
    if (stored) {
      const secretRef = String(stored.secretRef || '').trim() || configSecretRef;
      return {
        botId: String(stored.botId).trim(),
        secretRef,
        source: 'qr',
        boundAt: String(stored.boundAt || ''),
      };
    }
    return { botId: configBotId, secretRef: configSecretRef, source: 'config', boundAt: '' };
  };

  if (takeover) {
    try {
      journal = createJournal({
        directory: path.join(pluginHome(), 'logs'),
        enabled: () => runtime?.journalSettings().enabled ?? true,
        retentionDays: () => runtime?.journalSettings().retentionDays ?? 14,
        secrets: () => runtime?.secrets() ?? [],
        onError: () => log.warn('[wecom-addons] 企微日志写入失败'),
      });
    } catch (e) {
      bootError = { stage: 'journal', message: String(e && e.message || e), stack: String(e && e.stack || '').split('\n').slice(0, 6).join('\n') };
      log.error('[wecom-addons] 创建企微日志失败：' + bootError.message);
    }

    // 官方 runtime 只从 Config 读两个字段：botId 与 secretEnv（Volatile 包装）。
    // 其余（wsUrl / adminUserIds / adminWorkspaces / 超时 / remoteApprovals / 日志）
    // 全部来自 DSH_HOME/wecom-bot/settings.json，由 runtime 自己读写，不必进 Config。
    configShim = {
      botId: { get: () => currentConnection().botId },
      secretEnv: { get: () => currentConnection().secretRef },
    };

    starting = (async () => {
      // createRuntime 是同步构造：它里面依次建 catalog/store/cards/workspace/model/
      // preset/permission/title/provisioner/router/bridge 十余个服务，任一环节碰到
      // 未注入的 ctx 服务就抛。构造阶段抛错时 runtime 仍是 null，若不单独包一层，
      // 状态端点只会显示 runtimeStarted:false 而看不到原因。
      const t0 = Date.now();
      try {
        runtime = createRuntime({ ctx, config: configShim, log, journal });
      } catch (e) {
        bootError = {
          stage: 'createRuntime',
          message: String(e && e.message || e),
          stack: String(e && e.stack || '').split('\n').slice(0, 8).join('\n'),
        };
        log.error('[wecom-addons] createRuntime 构造失败：' + bootError.message + '\n' + bootError.stack);
        try { journal?.write({ event: 'bridge.error', level: 'error', stage: 'createRuntime', error: e }); } catch { }
        return;
      }
      bootError = null;
      log.info(`[wecom-addons] host runtime 构造完成（${Date.now() - t0}ms）`);
      // 官方 bot 的 client 调这两个路由（设置页数据源）；我们接管后自己提供，
      // 免得任何残留调用 404。失败只记日志：路由是本插件的可选项。
      try {
        if (ctx.connection && ctx.connection.fetch) {
          removeState = ctx.connection.fetch.register(stateRoute(runtime));
          removeStore = ctx.connection.fetch.register(storeRoute(runtime));
        }
      } catch (e) {
        log.warn('[wecom-addons] 注册 /api/wecom-bot/state|store 路由失败（不影响企微连接）：' + (e && e.message || e));
      }
      try {
        await runtime.start();
        log.info('[wecom-addons] 企微 bot（自管 host）已启动。');
      } catch (error) {
        bootError = {
          stage: 'runtime.start',
          message: String(error && error.message || error),
          stack: String(error && error.stack || '').split('\n').slice(0, 8).join('\n'),
        };
        log.error('[wecom-addons] 企微 bot 启动失败（详情见 DSH_HOME/wecom-bot/logs）：' + bootError.message + '\n' + bootError.stack);
        try { journal.write({ event: 'bridge.error', level: 'error', stage: 'start', error }); } catch { }
      }
      if (stopped) { try { await runtime.stop(); } catch { } }
      try { journal.write({ event: 'plugin.start', pid: process.pid, node: process.version, host: 'wecom-addons-selfhosted' }); } catch { }
    })().catch((e) => log.warn('[wecom-addons] 自管 host 启动异常：' + (e && e.message || e)))
      .finally(() => { startSettled = true; });

    // 自愈探测：首轮启动若失败（runtime 仍为 null），每次访问状态端点时用真实 ctx
    // 再构造一次并真的 start()。构造/启动成功即恢复企微连接，失败则把完整堆栈留在
    // bootError 里 —— 这样排障不必依赖看不到的宿主控制台。
    probeRuntime = () => {
      if (runtime || stopped || !startSettled || !configShim) return;
      const now = Date.now();
      if (now - lastProbeAt < 1000) return;
      lastProbeAt = now;
      try {
        runtime = createRuntime({ ctx, config: configShim, log, journal });
      } catch (e) {
        bootError = {
          stage: 'createRuntime(probe)',
          message: String(e && e.message || e),
          stack: String(e && e.stack || '').split('\n').slice(0, 10).join('\n'),
        };
        log.error('[wecom-addons] 探测：createRuntime 仍失败：' + bootError.message + '\n' + bootError.stack);
        return;
      }
      bootError = null;
      log.info('[wecom-addons] 探测：host runtime 构造成功，开始连接企微…');
      void (async () => {
        try {
          if (ctx.connection && ctx.connection.fetch && typeof removeState !== 'function') {
            try {
              removeState = ctx.connection.fetch.register(stateRoute(runtime));
              removeStore = ctx.connection.fetch.register(storeRoute(runtime));
            } catch (e) { log.warn('[wecom-addons] 探测：注册 state/store 路由失败：' + (e && e.message || e)); }
          }
          await runtime.start();
          log.info('[wecom-addons] 探测：企微 bot 已启动。');
        } catch (e) {
          bootError = {
            stage: 'runtime.start(probe)',
            message: String(e && e.message || e),
            stack: String(e && e.stack || '').split('\n').slice(0, 10).join('\n'),
          };
          log.error('[wecom-addons] 探测：runtime.start 失败：' + bootError.message + '\n' + bootError.stack);
        }
      })();
    };
  }

  // ---- 扫码接入（企业微信官方二维码授权 → DSH 凭据库 → 本机连接身份 → 重载插件）----
  try {
    if (ctx.credentials && typeof ctx.credentials.set === 'function') {
      qrController = createQrOnboarding({
        qrAuth: new WecomQrAuth(),
        credentials: ctx.credentials,
        getSecretRef: () => currentConnection().secretRef || 'WECOM_BOT_SECRET',
        persistConnection: (info) => writeStoredConnection(info),
        requestRestart: async () => {
          if (ctx.fiber && typeof ctx.fiber.restart === 'function') { ctx.fiber.restart(); return; }
          throw new Error('当前 DSH 不支持热重载插件，请手动重启 DSH');
        },
        log: {
          info: (...a) => { try { log.info(...a); } catch { } },
          warn: (...a) => { try { log.warn(...a); } catch { } },
        },
      });
      if (ctx.connection && ctx.connection.fetch && typeof ctx.connection.fetch.register === 'function') {
        for (const route of qrFetchRoutes(qrController)) {
          try {
            const off = ctx.connection.fetch.register(route);
            if (typeof off === 'function') removeQrRoutes.push(off);
          } catch (e) { log.warn('[wecom-addons] 注册扫码路由失败：' + (e && e.message || e)); }
        }
        try {
          const off = ctx.connection.fetch.register({
            path: '/api/wecom-addons/qr/info',
            methods: ['GET'],
            requestBody: 'buffered',
            async fetch() {
              const c = currentConnection();
              let conn = null;
              try { conn = runtime ? runtime.status.connection() : null; } catch { /* 忽略 */ }
              return new Response(JSON.stringify({
                ok: true,
                connectionInfo: { botIdMasked: maskBotId(c.botId), secretRef: c.secretRef, source: c.source, boundAt: c.boundAt },
                connection: conn,
              }), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
            },
          });
          if (typeof off === 'function') removeQrRoutes.push(off);
        } catch (e) { log.warn('[wecom-addons] 注册扫码信息路由失败：' + (e && e.message || e)); }
      }
    } else {
      log.warn('[wecom-addons] ctx.credentials.set 不可用，扫码接入已禁用（可手动在设置里填 botId）');
    }
  } catch (e) {
    qrController = null;
    log.warn('[wecom-addons] 初始化扫码接入失败：' + (e && e.message || e));
  }

  // ---- companion 自托管 HTTP 状态端点（不依赖 ctx.connection）----
  if (companionEnabled) {
    const port = Number(process.env.WECOM_ADDONS_HTTP_PORT || 18771);
    server = createServer(async (req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = reqUrl.pathname;
      if (pathname.startsWith('/api/wecom-addons/qr/')) {
        // 写操作（绑定机器人）：只允许本机页面（DSH 桌面/网页 GUI）或无 Origin 的本机工具调用。
        const origin = req.headers.origin;
        const localOrigin = !origin || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(origin));
        if (localOrigin) {
          if (origin) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
          else res.setHeader('Access-Control-Allow-Origin', '*');
        }
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        if (req.method === 'OPTIONS') { res.writeHead(localOrigin ? 204 : 403); res.end(); return; }
        if (!localOrigin) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'forbidden origin' }));
          return;
        }
        if (req.method !== 'POST') {
          res.writeHead(405, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
          return;
        }
        if (!qrController) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: '扫码接入未启用（凭据服务不可用）' }));
          return;
        }
        const action = pathname.slice('/api/wecom-addons/qr/'.length).replace(/\/+$/, '');
        try {
          const qrBody = await readJsonBody(req);
          const result = await qrController.handle(action, qrBody);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
          res.end(JSON.stringify(result));
        } catch (e) {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: String(e && e.message || e) }));
        }
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      if (req.method !== 'GET' || pathname !== '/api/wecom-addons/status') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'not found' }));
        return;
      }
      let baseline = { baseline: null, installed: null, stale: false, reason: '基线自检模块未加载' };
      try {
        // 不传 profile：宿主进程里「我是哪个 profile」没有可靠来源（DSH 不注入
        // DSH_PROFILE_DIR/DSH_PROFILE，凭这里猜出来的值 2026-12-14 把 web 的 1.2.2
        // 当成官方版本，报了一整天假 baselineStale）。check-baseline.cjs 现在自己扫
        // profiles/ 下所有装了官方包的目录，取最高版本与基线比 —— 与运行在哪个 profile 无关。
        const check = loadCheckBaseline();
        if (check) baseline = check();
      } catch (e) {
        baseline = { baseline: null, installed: null, stale: false, reason: '基线自检失败：' + (e && e.message || e) };
      }
      // runtime 没建起来时，用真实 ctx 现场重试一次（成功即自动恢复连接）。
      try { if (probeRuntime && !runtime && !stopped) probeRuntime(); } catch { }
      const notices = [];
      if (baseline.stale) notices.push(baseline.reason);
      if (!takeover) notices.push('企微接管已关闭（hookLayerEnabled=false）：本插件未连接企微。');
      if (takeover && runtime && journal) {
        try {
          const conn = runtime.status.connection();
          if (conn && conn.state && conn.state !== 'online') {
            notices.push(`企微连接状态：${conn.state}${conn.detail ? '（' + conn.detail + '）' : ''}`);
          }
        } catch { }
      }
      const body = {
        plugin: 'dsh-wecom-addons',
        mode: 'self-hosted-host',
        build: (() => { try { return require('./addons.cjs').ADDONS_BUILD || ''; } catch { return ''; } })(),
        baseline: baseline.baseline,
        installedOfficial: baseline.installed,
        baselineStale: baseline.stale,
        baselineReason: baseline.reason,
        profileDir: baseline.profileDir ?? currentProfileDir(),
        // 机器上各 profile 装的官方版本（排障用：一眼看出「1.2.2 是 web 那台旧的」）
        profiles: baseline.profiles ?? [],
        takeover,
        runtimeStarted: Boolean(runtime),
        bootError,
        connectionInfo: (() => {
          try {
            const c = currentConnection();
            return { botIdMasked: maskBotId(c.botId), secretRef: c.secretRef, source: c.source, boundAt: c.boundAt };
          } catch { return null; }
        })(),
        connection: (() => {
          try { return runtime ? runtime.status.connection() : null; } catch { return null; }
        })(),
        hostPatches: (() => {
          try {
            const p = require('./tools/patches.cjs');
            return { expectedMarkers: p.EXPECTED_MARKERS, patches: p.PATCHES.length };
          } catch { return null; }
        })(),
        notices,
      };
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify(body, null, 2));
    });
    server.listen(port, '127.0.0.1', () => {
      log.info(`[wecom-addons] companion HTTP 状态端点已启动：http://127.0.0.1:${port}/api/wecom-addons/status`);
    });
    server.on('error', (e) => log.warn(`[wecom-addons] companion HTTP 服务错误：${e?.message ?? e}`));
  }

  // 实时回答正文：监听 agent/assistant-stream，逐块累积到 globalThis 共享 Map，
  // addons.cjs 的 streamText() 读取它让企微进度卡显示 AI 正在写的正文。
  // agent/assistant-stream 是 agent-scoped dispatch（见 asar 事件文档：
  // "Scope-filtered dispatch: agent-scoped listeners receive only that agent"），
  // 而本插件 ctx 未绑定任何 agent；默认 scoped 监听收不到，必须 { global: true }
  // 才能收到所有会话的帧（与 dsh-wsl-tool/channel.js:939 官方消费者一致）。
  if (typeof ctx.on === 'function') {
    keepOff(ctx.on('agent/assistant-stream', onAssistantStream, { global: true }));
  }

  // 设置页改了一个 volatile 开关：即时把新值写到 addons.config.json，
  // 由 bridge 内加载的 addons.cjs 在下次命令/事件时读到（无需重载 bot）。
  // botId / secretEnv / hookLayerEnabled / companionEnabled 现也为 volatile（否则
  // DSH 设置表单拒写、开关点不动），但 DSH 不会因 volatile 变化自动重载插件；
  // 它们控制连接身份、接管开关与 HTTP 服务（在 apply 里一次性初始化），
  // 因此这里检测到变化时主动重载插件。
  if (typeof ctx.on === 'function') {
    keepOff(ctx.on('loader/volatile-update', (paths) => {
      try {
        settings = resolveConfig(config);
        // 只同步「本层实际声明过 / 本次变化」的键，绝不整份覆盖：
        // 整份覆盖会把 config 投影里缺项解析出的默认值写回磁盘，
        // 12-15 曾把磁盘上的 mirrorMode=whole 冲成 full。
        const changedKeys = Array.isArray(paths)
          ? paths.map(p => (Array.isArray(p) ? p[0] : p)).filter(Boolean)
          : [];
        const onlyKeys = [...new Set([...Object.keys(config || {}), ...changedKeys])];
        writeAddonsConfig(settings, onlyKeys);
        log.info('[wecom-addons] 设置页开关已即时生效，写入 addons.config.json：' + Object.keys(settings).filter(k => settings[k] !== DEFAULT_CONFIG[k]).join(','));
        const needsReload = ['botId', 'secretEnv', 'hookLayerEnabled', 'companionEnabled'];
        const changed = Array.isArray(paths) && paths.some(p => p && needsReload.includes(p[0]));
        if (changed && ctx.fiber && typeof ctx.fiber.restart === 'function') {
          log.info('[wecom-addons] 连接身份 / 接管开关 变化，重载插件以重建企微连接与状态服务…');
          // 延迟到当前 volatile 提交流程结束后再重载，避免在 emit 调用栈内重入。
          setTimeout(() => {
            try { ctx.fiber.restart(); }
            catch (e) { log.warn('[wecom-addons] 重载插件失败：' + (e && e.message || e)); }
          }, 0);
        }
      } catch (e) {
        log.warn('[wecom-addons] 应用即时开关改动失败：' + (e && e.message || e));
      }
    }));
  }

  // 拆除闭包：同步部分（事件退订 / 路由 / 状态端点 / 停 runtime 的 bridge）+
  // 异步收尾（等启动完成 / 停 runtime / 关 journal）。新实例接管时先同步拆旧，
  // 旧实例 cleanup 再调一次，幂等。
  dispose = () => {
    if (stopped && !server) return;
    stopped = true;
    try { if (globalThis[INSTANCE_KEY] && globalThis[INSTANCE_KEY].dispose === dispose) delete globalThis[INSTANCE_KEY]; } catch { }
    for (const off of ctxOffs.splice(0)) { try { off(); } catch { } }
    try { if (typeof removeState === 'function') removeState(); } catch { }
    try { if (typeof removeStore === 'function') removeStore(); } catch { }
    try { if (qrController) { qrController.dispose(); qrController = null; } } catch { }
    for (const off of removeQrRoutes.splice(0)) { try { if (typeof off === 'function') off(); } catch { } }
    try {
      if (server) {
        server.close();
        try { server.closeAllConnections?.(); } catch { }
        server = null;
      }
    } catch { }
    // runtime.stop() 的第一段是同步的（teardown → bridge.stop → client.disconnect），
    // 但整体返回 Promise；这里不 await，靠下一次异步收尾兜底。
    try { if (runtime && typeof runtime.stop === 'function') void Promise.resolve(runtime.stop()).catch(() => {}); } catch { }
  };
  globalThis[INSTANCE_KEY] = { dispose };

  return () => {
    dispose();
    const shut = async () => {
      try { if (starting) await starting; } catch { }
      try { if (runtime) await runtime.stop(); } catch (e) { log.warn('[wecom-addons] 停止企微 bot 失败：' + (e && e.message || e)); }
      try { if (journal) { journal.write({ event: 'plugin.stop' }); await journal.close(); } } catch { }
    };
    return shut();
  };
}

// DSH 的插件加载器会优先解包 default 导出，并把解包后对象的 Config 交给 Cordis
// （cordis registry: runtime.Config = plugin.Config，dsh-settings 据此生成设置表单）。
// 因此必须把 Config 一并放进 default 对象，否则命名导出的 Config 会被解包丢掉，
// 设置页命名空间永远不会进入 describe()，表单一直 unavailable / 不可点击。
//
// inject 同理必须一起放：cordis 只有在插件声明了 inject 之后才允许访问未内建的
// service。host/runtime.js 在【构造期】就访问 ctx.sessionController（sessions.js /
// session-ops.js 里传参），一旦 inject 被解包丢掉，createRuntime 会当场抛
// `cannot get property "sessionController" without inject`，表现为
// runtimeStarted:false 且状态端点看不到任何原因。官方 dist/host/index.js 只有命名
// 导出、没有 default，所以不受这个解包影响。
export default { apply, Config, inject };
