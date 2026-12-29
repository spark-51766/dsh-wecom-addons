'use strict';
/**
 * addons.cjs — dsh-wecom-addons 的能力实现（企微 bot 增强，与官方包解耦）
 *
 * 架构：
 *  - 本文件是增强能力的实现层，由 host/bridge/index.js 的 14 处
 *    `@wecom-addons-hook` 钩子直接调用 createAddons()。
 *  - host/ 是本插件自带的 host 侧 fork 副本（源自官方 dsh-wecom-bot，MIT）；
 *    官方 dsh-wecom-bot 插件需保持禁用，由本插件持有企微连接。
 *  - 本模块通过 api 拿到 bridge 的闭包能力：client / rounds / interactions /
 *    submitPrompt / notify / directory / observations 等（接口随 host/ 基线走）。
 *  - 本模块绝不 new WSClient，只复用 api.client。
 *
 * 主要能力：
 *   1. 长回复自动分片（不再被 4000 字节截断）
 *   2. 单卡流式进度（dsh-im 风格隐式状态 + 正文逐字镜像）
 *   3. /push 文件推送队列 + `/push <路径>` 命令（白名单目录可配置）
 *   4. 图片/文件入站 + 连发聚合（client.downloadFile → image 块）
 *   5. 会话管理、排队/插队、订阅通知、/task 写查 Obsidian TaskNotes 等
 *
 * 注意：ctx 维度的监听/定时器只注册一次（WeakMap），reconfigure 重建 bridge 时
 *       只刷新 hub.api，避免重复监听与旧 client 引用。
 */
const fs = require('node:fs');
const os = require('node:os');
const pathMod = require('node:path');
const { randomUUID } = require('node:crypto');

/**
 * 构建标记（2026-12-14 宿主自管化）：改完 addons.cjs 必须重载宿主才生效
 *（host/bridge/index.js 用 createRequire 在启动时 require 并缓存本文件）。
 * 重载后发 /reload 即可自证当前进程跑的是哪一版；index.js 的状态端点
 *（/api/wecom-addons/status 的 build 字段）也会回读同一行字符串。
 * 每次改动本文件里的实质逻辑时，务必同步改这里的时间戳。
 */
const ADDONS_BUILD = '2026-12-29T21-14 dsh04-workspace-register';

const DSH_DATA_HOME = process.env.DSH_HOME || pathMod.join(os.homedir(), '.dsh');
const PUSH_QUEUE = (DSH_DATA_HOME + '/wecom-bot/push-queue.jsonl').replace(/\\/g, '/');
// 管理/推送默认会话：可用环境变量 WECOM_ADDONS_ADMIN_CHAT 指定（不指定时取已配置的管理员）。
const PUSH_ADMIN_CHAT = String(process.env.WECOM_ADDONS_ADMIN_CHAT || '').trim();

/* ------------------------------------------------------------------ *
 * [孤儿卡片修复 C] 未收口进度卡的持久化台账
 *
 * 背景：进度卡是「流式卡片」，必须由同一进程里记住的 streamId + 入站帧 req_id
 * 发一帧 finish:true 才会真正结束；supervisor.stop() 只是停本地定时器，卡片会
 * 一直停在「<think>正在使用…」或「（续）继续执行中…」。覆盖旧卡只 stop 不收口、
 * HMR/重启导致内存里的 supervisor 丢失，都会留下孤儿卡。
 *
 * 办法：每开一张卡 / 每换一页 / 每次正文刷新，都把 {streamId, reqId, startedAt,
 * body} 落到 DSH_HOME/wecom-bot/live-cards.json；正常收口或主动收口成功就删记录。
 * 新进程首次认证（notifyBoot）时读台账：开卡未满 10 分钟（企微流式有效期）的，
 * 用保存的 req_id 补发 finish:true 把卡收掉；过期的只清记录并记日志。
 * ------------------------------------------------------------------ */
const LIVE_CARDS_FILE = (process.env.DSH_HOME || pathMod.join(os.homedir(), '.dsh')) + '/wecom-bot/live-cards.json';
function writeLiveCardsLedger(ledger) {
  try {
    fs.mkdirSync(pathMod.dirname(LIVE_CARDS_FILE), { recursive: true });
    const tmp = `${LIVE_CARDS_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(ledger), 'utf8');
    fs.renameSync(tmp, LIVE_CARDS_FILE);
  } catch (e) {
    try { if (globalThis.__wecomJournalWarn) globalThis.__wecomJournalWarn('live-cards', e && e.message || e); } catch { }
  }
}
function liveCardsUpdate(mutator) {
  const ledger = readStateJson(LIVE_CARDS_FILE, () => ({ version: 1, cards: {} }));
  if (!ledger.cards || typeof ledger.cards !== 'object' || Array.isArray(ledger.cards)) ledger.cards = {};
  let touched = false;
  try { touched = mutator(ledger.cards) !== false; } catch { touched = false; }
  if (touched) writeLiveCardsLedger(ledger);
}
function liveCardOpen(streamId, info) {
  if (!streamId) return;
  liveCardsUpdate((cards) => {
    cards[streamId] = {
      streamId,
      reqId: String((info && info.reqId) || ''),
      chat: String((info && info.chat) || ''),
      sid: String((info && info.sid) || ''),
      mode: info && info.mode === 'whole' ? 'whole' : 'plain',
      startedAt: Number(info && info.startedAt) || Date.now(),
      updatedAt: Date.now(),
      body: String((info && info.body) || ''),
    };
    return true;
  });
}
function liveCardBody(streamId, body) {
  if (!streamId) return;
  liveCardsUpdate((cards) => {
    const rec = cards[streamId];
    if (!rec) return false;
    const text = String(body == null ? '' : body);
    if (rec.body === text) return false;
    rec.body = text;
    rec.updatedAt = Date.now();
    return true;
  });
}
function liveCardClose(streamId) {
  if (!streamId) return;
  liveCardsUpdate((cards) => {
    if (!(streamId in cards)) return false;
    delete cards[streamId];
    return true;
  });
}
/** 新进程首次认证后，把上一进程（HMR 重载 / 崩溃重启）遗留的未收口进度卡补发 finish。 */
async function recoverOrphanLiveCards(api) {
  let ledger;
  try { ledger = readStateJson(LIVE_CARDS_FILE, () => ({ version: 1, cards: {} })); } catch { return; }
  const cards = ledger && ledger.cards && typeof ledger.cards === 'object' ? ledger.cards : {};
  const ids = Object.keys(cards);
  if (!ids.length) return;
  const client = api && api.client;
  const journal = api && api.journal;
  for (const id of ids) {
    const rec = cards[id] || {};
    const reqId = String(rec.reqId || '');
    const age = Date.now() - (Number(rec.startedAt) || 0);
    let outcome = 'expired';
    if (reqId && age >= 0 && age < 9.5 * 60 * 1000 && client && typeof client.replyStream === 'function') {
      const note = 'DSH 服务已重启，本进度卡已关闭；最终结果稍后单独发送。';
      const body = String(rec.body || '').slice(0, 19000);
      const content = rec.mode === 'whole'
        ? (body ? `${body}\n\n—— ${note}` : note)
        : `▣ ${note}`;
      try {
        await client.replyStream({ headers: { req_id: reqId } }, id, content, true);
        outcome = 'finished';
      } catch (e) {
        outcome = 'failed';
        try { journal && journal.write({ event: 'wecom.live_stream.recover', level: 'warn', streamId: id, outcome, error: String(e && e.message || e) }); } catch { }
      }
    }
    delete cards[id];
    try { journal && journal.write({ event: 'wecom.live_stream.recover', streamId: id, reqId: reqId || undefined, ageMs: age, outcome }); } catch { }
  }
  ledger.cards = cards;
  writeLiveCardsLedger(ledger);
}

/**
 * 宿主注入的 isClosed 是 `() => closed`（bridge/index.js 的闭包变量），
 * 而 `let closed = false` 声明在注入点之后。createBridge 初始化尚未走完时
 * 调用会抛 `ReferenceError: Cannot access 'closed' before initialization`，
 * 定时器里的未捕获异常会让整个 dsh 进程 fatal 退出
 * （2026-11-09 19:04 起每 30s 崩一次，企微消息全部 buffered）。
 * 外挂的状态探针不应具备杀死宿主的能力：统一容错为 false。
 */
function isClosedSafe(api) {
  if (!api || typeof api.isClosed !== 'function') return false;
  try { return !!api['isClosed'](); } catch { return false; }
}
/* ------------------------------------------------------------------ *
 * 交互健壮性基础设施（5 项，均为本地状态、无需配置开关）
 *
 *  1) 菜单序号快照：保存"出卡那一刻"的选项列表，点击序号时按快照解析，
 *     避免出卡到点击之间目录变化导致序号错位。TTL 15 分钟 / 容量 256 / LRU。
 *  2) 会话切换串行锁：同一会话的"绑定/切换"操作按 (state,key) 排队，
 *     防止快速连点产生竞态（后到的覆盖先到的中间态）。
 *  3) 智能选项卡片：超过阈值时分页 + 跨页导航，选项多于按钮位时用
 *     select_list 承载、按钮只做"应用/翻页"。
 *  4) 历史答复找回：从已完成的回合中按时间窗定位唯一一条答复，
 *     用于"引用某条消息"时精准取回（取不到则安全返回 null）。
 *  5) 配置读取损坏保护：所有本地 JSON 状态文件统一走安全读取，
 *     损坏/未知版本时回退默认值，绝不让一个坏文件拖垮功能。
 * ------------------------------------------------------------------ */

// ---- 1) 菜单序号快照 ----
const SNAPSHOT_TTL_MS = 15 * 60 * 1000;
const SNAPSHOT_MAX = 256;
const _snapshots = new WeakMap();
function saveListSnapshot(state, key, value) {
  if (!state || (typeof state !== 'object' && typeof state !== 'function')) return;
  let entries = _snapshots.get(state);
  if (!entries) _snapshots.set(state, entries = new Map());
  const now = Date.now();
  for (const [k, e] of entries) if (e.expiresAt <= now) entries.delete(k);
  entries.delete(key);
  entries.set(key, { value, expiresAt: now + SNAPSHOT_TTL_MS });
  while (entries.size > SNAPSHOT_MAX) entries.delete(entries.keys().next().value);
}
function loadListSnapshot(state, key) {
  const entries = state && _snapshots.get(state);
  const e = entries && entries.get(key);
  if (!e) return null;
  if (e.expiresAt <= Date.now()) { entries.delete(key); return null; }
  entries.delete(key); entries.set(key, e); // LRU：最近使用移到末尾
  return e.value;
}

// ---- 2) 会话切换串行锁 ----
const _bindingLocks = new WeakMap();
const BINDING_STATE_ID = Symbol('wecom-binding-state');
async function withBindingLock(state, key, operation) {
  const t = typeof state;
  if (!state || (t !== 'object' && t !== 'function')) throw new TypeError('state is required');
  if (typeof key !== 'string' || !key) throw new TypeError('conversation key is required');
  if (typeof operation !== 'function') throw new TypeError('operation is required');
  const identity = state[BINDING_STATE_ID] || state;
  let locks = _bindingLocks.get(identity);
  if (!locks) _bindingLocks.set(identity, locks = new Map());
  const previous = locks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  locks.set(key, current);
  await previous;
  try { return await operation(); }
  finally {
    release();
    if (locks.get(key) === current) { locks.delete(key); if (!locks.size) _bindingLocks.delete(identity); }
  }
}

// ---- 5) 配置读取损坏保护：统一安全读取本地 JSON 状态文件 ----
function readStateJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const doc = JSON.parse(raw);
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return fallback();
    return doc;
  } catch (e) {
    // 文件缺失/损坏一律回退默认值，并记录一次告警（若 journal 可用）。
    try { if (globalThis.__wecomJournalWarn) globalThis.__wecomJournalWarn(file, e && e.message || e); } catch { }
    return fallback();
  }
}

// /push 文件白名单：默认 DSH_HOME/wecom-bot/outbox，可用 WECOM_ADDONS_ALLOWED_DIRS 追加
// （多个目录用系统路径分隔符分隔：Windows 下 `;`，macOS/Linux 下 `:`）。
// 另外自动放行当前 DSH 各 Workspace 下的 01_产物/02_脚本/06_数据（见 allowedDirs）。
const ALLOWED_DIRS = (() => {
  const dirs = [pathMod.join(DSH_DATA_HOME, 'wecom-bot', 'outbox')];
  for (const p of String(process.env.WECOM_ADDONS_ALLOWED_DIRS || '').split(pathMod.delimiter)) {
    const t = p.trim();
    if (t) dirs.push(pathMod.resolve(t));
  }
  return [...new Set(dirs.map((d) => pathMod.resolve(d)))];
})();

// 可移植路径解析：工作区根不写死本机绝对路径，而是从 DSH 的 Workspace 注册表 /
// 管理员 Workspace 设置动态解析；/push 白名单、入站目录、计划文件目录都由此派生。
const ALLOWED_SUBDIRS = ['01_产物', '02_脚本', '06_数据'];

function resolveDshHomePath() {
  return expandHomePath(process.env.DSH_HOME) || pathMod.join(os.homedir(), '.dsh');
}

function expandHomePath(p) {
  const raw = String(p || '').trim();
  if (!raw) return '';
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return pathMod.join(os.homedir(), raw.slice(2));
  return raw;
}

function workspacePathFromRegistry(registry, w) {
  if (w && typeof w.path === 'string' && w.path.trim()) return w.path.trim();
  const envId = w && w.defaultEnvironmentId;
  if (envId === undefined || envId === null) return '';
  try {
    const dir = registry && registry.environments && typeof registry.environments.mainDirectory === 'function'
      ? registry.environments.mainDirectory(envId) : '';
    return typeof dir === 'string' ? dir : '';
  } catch { return ''; }
}

// 返回当前已知的 Workspace 根目录（管理员 Workspace + 注册表里全部 Workspace）。
// 兼容旧 DSH（workspace.path）和 DSH 0.4（defaultEnvironmentId + environments.mainDirectory）。
function workspaceRoots(api, user) {
  const roots = [];
  const caseFold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const add = (p) => {
    const norm = String(p || '').trim().replace(/[/\\]+$/, '');
    if (!norm) return;
    if (!roots.some((r) => caseFold(r) === caseFold(norm))) roots.push(norm);
  };
  try {
    const store = api && api.router && api.router.store;
    if (user && store && typeof store.adminWorkspace === 'function') add(store.adminWorkspace(user));
  } catch { }
  try {
    const ctx = api && api.ctx;
    const registry = ctx && typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined;
    if (registry && typeof registry.list === 'function') {
      for (const w of registry.list() || []) add(workspacePathFromRegistry(registry, w));
    }
  } catch { }
  const extra = process.env.WECOM_EXTRA_WORKSPACES;
  if (extra) for (const p of String(extra).split(pathMod.delimiter)) add(p);
  return roots;
}

function allowedDirs(api, user) {
  const dirs = [];
  for (const root of workspaceRoots(api, user)) {
    for (const sub of ALLOWED_SUBDIRS) dirs.push(pathMod.join(root, sub));
  }
  return dirs;
}

function isPathWithinDir(file, dir) {
  const rel = pathMod.relative(dir, file);
  return rel === '' || (!rel.startsWith('..') && !pathMod.isAbsolute(rel));
}

// Obsidian 任务库（/task，可选）：WECOM_TASK_DIR 优先，其次 WECOM_ADDONS_OBSIDIAN_VAULT，
// 默认 ~/Documents/Obsidian Vault。
function taskDirectory() {
  const override = process.env.WECOM_TASK_DIR && String(process.env.WECOM_TASK_DIR).trim();
  if (override) return expandHomePath(override);
  const vault = expandHomePath(process.env.WECOM_ADDONS_OBSIDIAN_VAULT)
    || pathMod.join(os.homedir(), 'Documents', 'Obsidian Vault');
  return pathMod.join(vault, 'TaskNotes', 'Tasks');
}

// ---- 功能开关：由「桌面插件设置页」（index.js 的 apply / loader/volatile-update 钩子）
//      写入本机 DSH_HOME/wecom-addons/addons.config.json（与 connection.json 同目录），
//      这里实时读取（按文件路径 + mtime 缓存，改开关即刻生效，无需重启）。
//      默认值与 index.js 的 DEFAULT_CONFIG 保持一致。addons.cjs 与写文件的 index.js
//      始终位于同一个已安装包内；不写插件目录，重装不会被覆盖，也不依赖工作区路径。
//      旧版本留在插件目录里的 addons.config.json 仍作为回退读取，便于平滑迁移。
const LEGACY_CONFIG_PATH = pathMod.join(__dirname, 'addons.config.json');
const CONFIG_CANDIDATE_PATHS = [
  pathMod.join(resolveDshHomePath(), 'wecom-addons', 'addons.config.json'),
  LEGACY_CONFIG_PATH,
];
const DEFAULT_CONFIG = {
  menuEnabled: true,            // /menu 可点击命令面板
  menuCommands: [],             // /menu 展示哪些命令（有序 cmd 列表）；[] = 全部命令（见 menuEntriesFrom）
  imagesEnabled: true,          // 图片入站
  imageBatchEnabled: true,      // 图片连发聚合（20s 窗口）
  liveProgressEnabled: true,    // 单条流式进度原地刷新
  bootNotifyEnabled: true,      // DSH 重启后推「服务已重启完成」
  queueHintEnabled: true,       // 会话在跑时先回「已排队」
  queueChoiceEnabled: true,     // 忙碌时推「排队/插队」选择卡片（可配）
  queueBoardEnabled: true,      // /queue 排队队列可点卡片：列出/删除/修改/转引导（默认开）
  notifyUnboundSessions: false, // 管理员通知是否含未绑定会话（false=只推有绑定的）
  textAnswerEnabled: false,     // 文字直接回答提问（已交回官方卡片按钮）
  textApprovalEnabled: false,   // 文字直接审批（已交回官方卡片按钮）
  splitReplyEnabled: true,      // 长回复分片：超长回复自动拆多条
  pushEnabled: true,            // /push 文件推送
  taskEnabled: true,            // /task Obsidian 任务
  addonCommandsEnabled: true,   // 18 个自有命令 + 合并 /help
  quoteContextEnabled: false,   // 引用即上下文（默认关：引用原文需要用户主动开启才会拼进提交内容）
  voiceEnabled: true,           // 语音输入：企微已转写的语音文字当文字指令提交
  filesEnabled: true,           // 文件入站：下载企微文件并用模型原生能力读取（PDF/Word/Excel/图片等）
  hookLayerEnabled: true,       // 注入层总开关（非 volatile，改动重载插件）
  companionEnabled: true,       // 伴侣进程（非 volatile，改动重载插件）
  imageBatchWindowMinutes: 1,   // 图片聚合等待窗口（分钟，设置页可配）
  // —— 照抄 dsh-im 的四功能新增项（默认保守）——
  structuredChunkEnabled: true, // 结构化分片：代码块/表格保持整体（dsh-im markdown-chunks）
  sendLimitPerMinute: 15,       // 每会话发送限流：1–30 条/分，超限等待（防企微 45009）
  progressThrottleSeconds: 0,   // 进度帧节流：0=不节流保持现状；>0=至少间隔 N 秒才刷一帧
  progressFrameNumbering: false,// 进度帧编号：在进度文本前加「[#n]」帧序号
  // —— 流式进度体验旋钮（均按 mtime 热生效，无需重启）——
  progressAdaptiveEnabled: true,// 自适应刷新：正文新增足够字数立即刷，空转时不刷（替代固定 10s 空转）
  progressAdaptiveChars: 200,   // 自适应触发阈值：累计新增多少字才刷一次（50–2000）
  progressRefreshSeconds: 10,   // 自适应下的兜底间隔（秒）：新内容不足阈值时最多这么久看一次（2–60）
  progressThinkMaxChars: 400,   // 思考降噪：思考阶段最多显示前 N 字 + 省略，不滚完整长推理（100–4000）
  progressDoneChars: 0,         // 完成态保留正文尾字数：0=收成一行「完整回复见下」（0–2000）
  progressSessionTagEnabled: true,// 卡片会话标签：进度卡标注目标会话标题，多会话/排队时可分辨
  progressBlockChars: 2400,     // 正文滚动块大小（字符，500–8000）
  progressThinkingEnabled: true,// 思考降噪开关：关=思考阶段只显示「思考中…」不镜像推理
  mirrorMode: 'compact',        // 进度卡镜像模式：off/task/compact/full/whole/thinking/all（见 MIRROR_MODES；默认精简正文末尾一段）
  progressCompactChars: 600,    // compact 模式正文末尾窗口字数（100–4000）
  todoMirrorEnabled: true,      // 任务清单镜像：进度卡叠加显示会话自己维护的任务及状态刷新（默认开，可与任意正文模式叠加）
  autoTitleEnabled: true,       // 会话自动命名：新会话首句后改成「工作/杂项_日期_序号」；默认开，可一键关
  autoSubscribeOnSelect: true,  // 选中会话即自动订阅：selection.set（/session 卡片点选·序号·token、/use、引用跳转）时把目标会话加入订阅；默认开
};
let _cfgCache = null;
let _cfgMtime = 0;
let _cfgPath = '';
function readFeatureConfig() {
  for (const candidate of CONFIG_CANDIDATE_PATHS) {
    try {
      const st = fs.statSync(candidate);
      if (_cfgCache && _cfgPath === candidate && _cfgMtime === st.mtimeMs) return _cfgCache;
      const raw = JSON.parse(fs.readFileSync(candidate, 'utf8').replace(/^\uFEFF/, ''));
      _cfgPath = candidate;
      _cfgMtime = st.mtimeMs;
      _cfgCache = Object.assign({}, DEFAULT_CONFIG, raw);
      return _cfgCache;
    } catch { /* 试下一个候选路径 */ }
  }
  return DEFAULT_CONFIG;
}
const FEATURE = new Proxy({}, {
  get(_t, key) {
    const cfg = readFeatureConfig();
    return key in cfg ? cfg[key] : DEFAULT_CONFIG[key];
  },
});

const IMAGE_BATCH_WINDOW_MS = 60000; // 默认窗口 1 分钟；实际值由 FEATURE.imageBatchWindowMinutes × 60000 覆盖（设置页可配）
const IMAGE_BATCH_MAX = 8;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const LIVE_PROGRESS_INTERVAL_MS = 10000; // 单块内刷新频率，不产生新消息

/* ------------------------------------------------------------------ *
 * 结构化 Markdown 分片（照抄 dsh-im 的 markdown-chunks.mjs，改为 CJS 本地函数）
 *
 * 与纯按字节切分不同：完整的代码块、GFM 表格会保持整体；超长代码块补齐围栏，
 * 超长表格为每段重复表头，超长行才在安全边界硬切。避免把一个 markdown 代码块
 * 拆到两条消息里导致渲染破碎。limit 单位是「字符」，字节安全由 splitReply 兜底。
 * ------------------------------------------------------------------ */
const MD_CHUNK_DEFAULT = 4500;
const CODE_FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/;

function mdSafeSliceIndex(value, limit) {
  let index = Math.min(limit, value.length);
  const before = value.charCodeAt(index - 1);
  const after = value.charCodeAt(index);
  if (before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF) index -= 1;
  return Math.max(1, index);
}
function mdOpeningFence(line) {
  const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
  const match = CODE_FENCE_OPEN.exec(normalized);
  if (!match) return null;
  if (match[2][0] === '`' && match[3].includes('`')) return null;
  return { delimiter: match[2], info: match[3], indent: match[1].length };
}
function mdClosesFence(line, opening) {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return Boolean(match && match[1][0] === opening.delimiter[0] && match[1].length >= opening.delimiter.length);
}
function mdLongestLeadingRun(text, character) {
  let longest = 0;
  for (const line of text.split('\n')) {
    let offset = 0;
    while (offset < 3 && line[offset] === ' ') offset += 1;
    let length = 0;
    while (line[offset + length] === character) length += 1;
    longest = Math.max(longest, length);
  }
  return longest;
}
function mdSafeCodeFence(text, info) {
  const backticks = '`'.repeat(Math.max(3, mdLongestLeadingRun(text, '`') + 1));
  const tildes = '~'.repeat(Math.max(3, mdLongestLeadingRun(text, '~') + 1));
  if (info.includes('`')) return tildes;
  return backticks.length <= tildes.length ? backticks : tildes;
}
function mdRemoveFenceIndent(line, indent) {
  let index = 0, column = 0, remaining = indent;
  while (remaining > 0 && index < line.length) {
    if (line[index] === ' ') { index += 1; column += 1; remaining -= 1; continue; }
    if (line[index] === '\t') {
      const width = 4 - (column % 4);
      if (width <= remaining) { index += 1; column += width; remaining -= width; continue; }
      return `${' '.repeat(width - remaining)}${line.slice(index + 1)}`;
    }
    break;
  }
  return line.slice(index);
}
function mdNormalizeFencedContent(lines, indent) {
  return indent === 0 ? lines : lines.map((line) => mdRemoveFenceIndent(line, indent));
}
function mdSplitRawText(text, limit) {
  if (text.length <= limit) return [text];
  const parts = [];
  let remaining = text;
  while (remaining.length > limit) {
    let index = mdSafeSliceIndex(remaining, limit);
    const newline = remaining.lastIndexOf('\n', index - 1);
    if (newline >= 0) index = newline + 1;
    parts.push(remaining.slice(0, index));
    remaining = remaining.slice(index);
  }
  if (remaining || parts.length === 0) parts.push(remaining);
  return parts;
}
function mdSplitAsFencedCode(text, info, limit) {
  if (limit < 8) return mdSplitRawText(text, limit).map((part) => ({ markdown: part, plain: part }));
  const delimiter = mdSafeCodeFence(text, info);
  let opening = `${delimiter}${info}`;
  if (opening.length + delimiter.length + 2 >= limit) opening = delimiter;
  const payloadLimit = limit - opening.length - delimiter.length - 2;
  if (payloadLimit < 1) return mdSplitRawText(text, limit).map((part) => ({ markdown: part, plain: part }));
  return mdSplitRawText(text, payloadLimit).map((part) => ({
    markdown: `${opening}\n${part}${part.endsWith('\n') ? '' : '\n'}${delimiter}`,
    plain: part,
  }));
}
function mdHasClosingBacktickRun(text, start, length) {
  for (let index = start; index < text.length;) {
    if (text[index] !== '`') { index += 1; continue; }
    let end = index + 1;
    while (text[end] === '`') end += 1;
    if (end - index === length) return true;
    index = end;
  }
  return false;
}
function mdGfmTableCells(line) {
  const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
  if (normalized.startsWith('    ') || normalized.startsWith('\t')) return null;
  const text = normalized.trim();
  if (!text) return null;
  const cells = [];
  let cell = '', separators = 0, codeRun = 0;
  for (let index = 0; index < text.length;) {
    const character = text[index];
    if (character === '\\' && index + 1 < text.length) { cell += text.slice(index, index + 2); index += 2; continue; }
    if (character === '`') {
      let end = index + 1;
      while (text[end] === '`') end += 1;
      const length = end - index;
      if (codeRun === length) codeRun = 0;
      else if (codeRun === 0 && mdHasClosingBacktickRun(text, end, length)) codeRun = length;
      cell += text.slice(index, end); index = end; continue;
    }
    if (character === '|' && codeRun === 0) { cells.push(cell); cell = ''; separators += 1; index += 1; continue; }
    cell += character; index += 1;
  }
  if (separators === 0) return null;
  cells.push(cell);
  if (cells[0].trim() === '') cells.shift();
  if (cells.length && cells[cells.length - 1].trim() === '') cells.pop();
  return cells.length > 0 ? cells : null;
}
function mdGfmTableStart(lines, index) {
  const headerCells = mdGfmTableCells(lines[index]);
  const separatorCells = mdGfmTableCells(lines[index + 1] ?? '');
  if (!headerCells || !separatorCells || headerCells.length !== separatorCells.length) return null;
  if (!separatorCells.every((cell) => /^\s*:?-+:?\s*$/.test(cell))) return null;
  return { headerCells };
}
function mdSupportedTableBodyCells(line) {
  const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
  const content = normalized.replace(/^ {0,3}/, '');
  if (mdOpeningFence(normalized) || /^(?:#{1,6}(?:[ \t]+|$)|>|(?:[-+*]|\d{1,9}[.)])[ \t]+)/.test(content)) return null;
  return mdGfmTableCells(normalized);
}
function mdSplitOversizedTable(lines, limit) {
  const source = lines.join('\n');
  if (lines.length < 2 || !mdGfmTableStart(lines, 0)) return mdSplitAsFencedCode(source, 'text', limit);
  const prefix = `${lines[0]}\n${lines[1]}`;
  const rows = lines.slice(2);
  if (prefix.length > limit || rows.some((row) => `${prefix}\n${row}`.length > limit)) {
    return mdSplitAsFencedCode(source, 'text', limit);
  }
  const chunks = [];
  let current = prefix, currentRows = [];
  for (const row of rows) {
    const candidate = `${current}\n${row}`;
    if (candidate.length > limit) {
      chunks.push({ markdown: current, plain: chunks.length === 0 ? current : currentRows.join('\n') });
      current = `${prefix}\n${row}`; currentRows = [row];
    } else { current = candidate; currentRows.push(row); }
  }
  chunks.push({ markdown: current, plain: chunks.length === 0 ? current : currentRows.join('\n') });
  return chunks;
}
/** 按换行边界切分 Markdown：完整代码块/GFM 表格保持整体，超长块补齐围栏/重复表头，超长行安全硬切。
 *  limit 单位为字符。返回 [{ markdown, plain }]。 */
function chunkMarkdownParts(text, limit = MD_CHUNK_DEFAULT) {
  const value = typeof text === 'string' ? text : '';
  const bound = Number.isInteger(limit) && limit > 0 ? limit : MD_CHUNK_DEFAULT;
  if (value.length <= bound) return value ? [{ markdown: value, plain: value }] : [];
  const lines = value.replace(/\r\n?/g, '\n').split('\n');
  const chunks = [];
  let current = null;
  const flushCurrent = () => { if (current !== null) { if (current.length > 0) chunks.push({ markdown: current, plain: current }); current = null; } };
  const appendBlock = (block) => {
    if (block.length <= bound) {
      if (current === null) { current = block; return; }
      const candidate = `${current}\n${block}`;
      if (candidate.length > bound) { if (current.length > 0) chunks.push({ markdown: current, plain: current }); current = block; }
      else current = candidate;
      return;
    }
    flushCurrent();
    let remaining = block;
    while (remaining.length > bound) {
      const index = mdSafeSliceIndex(remaining, bound);
      chunks.push({ markdown: remaining.slice(0, index), plain: remaining.slice(0, index) });
      remaining = remaining.slice(index);
    }
    current = remaining;
  };
  const appendLine = (line) => {
    let remaining = line;
    while (remaining.length > bound) {
      flushCurrent();
      const index = mdSafeSliceIndex(remaining, bound);
      chunks.push({ markdown: remaining.slice(0, index), plain: remaining.slice(0, index) });
      remaining = remaining.slice(index);
    }
    appendBlock(remaining);
  };
  for (let index = 0; index < lines.length;) {
    const fence = mdOpeningFence(lines[index]);
    if (fence) {
      flushCurrent();
      let end = index + 1;
      while (end < lines.length && !mdClosesFence(lines[end], fence)) end += 1;
      const hasClosingFence = end < lines.length;
      const blockLines = lines.slice(index, hasClosingFence ? end + 1 : lines.length);
      const block = blockLines.join('\n');
      if (block.length <= bound) appendBlock(block);
      else {
        const contentLines = blockLines.slice(1, hasClosingFence ? -1 : undefined);
        chunks.push(...mdSplitAsFencedCode(mdNormalizeFencedContent(contentLines, fence.indent).join('\n'), fence.info, bound));
      }
      index = hasClosingFence ? end + 1 : lines.length;
      continue;
    }
    if (mdGfmTableStart(lines, index)) {
      let end = index + 2;
      while (end < lines.length && mdSupportedTableBodyCells(lines[end])) end += 1;
      const tableLines = lines.slice(index, end);
      const table = tableLines.join('\n');
      if (table.length <= bound) appendBlock(table);
      else { flushCurrent(); chunks.push(...mdSplitOversizedTable(tableLines, bound)); }
      index = end;
      continue;
    }
    appendLine(lines[index]); index += 1;
  }
  flushCurrent();
  return chunks.filter((c) => c.markdown.length > 0 || c.plain.length > 0);
}
function chunkMarkdownText(text, limit) { return chunkMarkdownParts(text, limit).map((c) => c.markdown); }

/* ------------------------------------------------------------------ *
 * 失败参考号日志（照抄 dsh-im 的 delivery-failure-log.mjs + wecom/send-error.mjs）
 * 每条投递失败生成一个 MF-XXXXXXXX 参考号，单行 JSON 落 journal，方便用户
 * 凭号搜索定位；token 形如 bot123:xxx 的描述字段会脱敏（消息正文原样记录）。
 * 官方 bot client 没有 channelDeliveryFailure，这里自建等价包装。
 * ------------------------------------------------------------------ */
const DELIVERY_FAILURE_CODES = new Set([
  'CHANNEL_DELIVERY', 'CHANNEL_DELIVERY_UNCERTAIN', 'CHANNEL_PERMISSION', 'CHANNEL_RATE_LIMIT',
]);
const TOKEN_SHAPE = /bot\d+:[A-Za-z0-9_-]{20,}/gu;
function logSafeText(value) {
  return typeof value === 'string' ? value.replace(TOKEN_SHAPE, '<redacted>') : value;
}
function createFailureReferenceId() {
  return `MF-${randomUUID().slice(0, 8).toUpperCase()}`;
}
function channelDeliveryFailure(error, opts = {}) {
  const message = String((error && (error.message || error.errmsg)) || 'delivery failed');
  const rawCode = error && (error.code || error.codeName);
  return {
    referenceId: createFailureReferenceId(),
    code: typeof rawCode === 'string' && rawCode ? rawCode : 'CHANNEL_DELIVERY',
    reason: message,
    provider_reason: message,
    deliveryOutcome: opts && opts.uncertain ? 'uncertain' : 'failed',
    attempt_count: 1,
    attempts: [],
  };
}
function deliveryFailureLogLine(channelKey, failure, evidence = null) {
  const referenceId = (failure && failure.referenceId) || 'unknown';
  const record = {
    referenceId,
    code: (failure && failure.code) || 'CHANNEL_DELIVERY',
    reason: logSafeText(failure && failure.reason),
    provider_reason: logSafeText(failure && failure.provider_reason),
    deliveryOutcome: (failure && failure.deliveryOutcome) || 'failed',
    attempt_count: (failure && failure.attempt_count) || 1,
    attempts: Array.isArray(failure && failure.attempts) ? failure.attempts : [],
    chat_id: evidence && evidence.chat_id || null,
    message_thread_id: evidence && evidence.message_thread_id || null,
    parse_mode: evidence && evidence.parse_mode || null,
    failed_part: evidence && evidence.failed_part || null,
    parts: evidence && evidence.parts || null,
  };
  return `[dsh-im:${channelKey}] delivery failed [${referenceId}]: ${JSON.stringify(record)}`;
}
function logDeliveryFailure(logger, channelKey, failure, evidence) {
  if (!failure || !failure.referenceId) return null;
  if (!evidence && !DELIVERY_FAILURE_CODES.has(failure.code)) return null;
  const line = deliveryFailureLogLine(channelKey, failure, evidence);
  try {
    const sink = logger && (logger.error || logger.warn);
    if (typeof sink === 'function') sink.call(logger, line);
  } catch { }
  return line;
}
/** 把企微 SDK 的 ack frame / 错误规整成带 code 的失败对象（含 48002 权限、45009 限流映射）。 */
function wecomSendError(error, operation) {
  if (!error || error.wecomOperation) return error;
  const name = error.name;
  if (name === 'AbortError' || name === 'TypeError' || name === 'ReferenceError' || name === 'SyntaxError') return error;
  const value = error.errcode !== undefined ? error.errcode
    : error.body && error.body.errcode !== undefined ? error.body.errcode : error.providerCode;
  let providerCode;
  if (typeof value === 'number') providerCode = value;
  else if (typeof value === 'string' && /^-?\d+$/.test(value)) providerCode = Number(value);
  const rejected = Number.isSafeInteger(providerCode) && providerCode !== 0;
  const disconnected = error.message === 'WebSocket not connected, unable to send data';
  const wrapped = channelDeliveryFailure(error, { uncertain: !rejected && !disconnected });
  if (providerCode === 48002) wrapped.code = 'channel-permission';
  else if (providerCode === 45009) wrapped.code = 'channel-rate-limit';
  if (providerCode !== undefined) wrapped.providerCode = providerCode;
  wrapped.wecomOperation = operation;
  wrapped.message = `Enterprise WeChat ${operation} failed (${wrapped.code}, provider=${providerCode !== undefined ? providerCode : '-'})`;
  return wrapped;
}

/* ------------------------------------------------------------------ *
 * 发送限流（照抄 dsh-im 的 send-limit.mjs 规则常量；滑动窗口运行时自建）
 * 每会话 1–30 条/分（默认 15），超限等待到窗口腾出名额再发，不丢消息。
 * 主要挂在 reply 的长回复分片与开流处——分片是最容易产生大量消息的路径，
 * 能直接规避企微 45009「api freq out of limit」。
 * ------------------------------------------------------------------ */
const SEND_LIMIT_DEFAULT = 15, SEND_LIMIT_MIN = 1, SEND_LIMIT_MAX = 30;
function clampSendLimit(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(SEND_LIMIT_MAX, Math.max(SEND_LIMIT_MIN, Math.round(n))) : SEND_LIMIT_DEFAULT;
}
function normalizeSendLimitPerMinute(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return clampSendLimit(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return clampSendLimit(Number(value));
  return SEND_LIMIT_DEFAULT;
}
const SEND_STAMPS = new Map(); // chat -> 最近 60s 的发送时间戳(ms)
async function throttleSend(chat, perMinute) {
  const limit = clampSendLimit(perMinute);
  const key = String(chat || '__global__');
  for (;;) {
    const now = Date.now();
    const stamps = (SEND_STAMPS.get(key) || []).filter((t) => now - t < 60000);
    SEND_STAMPS.set(key, stamps);
    if (stamps.length < limit) { stamps.push(now); return; }
    const waitMs = Math.max(50, 60000 - (now - stamps[0]) + 10);
    await new Promise((r) => setTimeout(r, waitMs));
  }
}

/* ------------------------------------------------------------------ *
 * 进度帧节流 + 编号（照抄 dsh-im 的 thinking-cadence.mjs 规则常量；运行时自建）
 * intervalSeconds=0（默认）保持现状：每个心跳 tick 都刷帧；
 * >0 则至少间隔 N 秒才发一帧（0–60），并可在帧文本前加「[帧n]」序号。
 * done 终态帧始终发送，不受节流影响。
 * ------------------------------------------------------------------ */
const THINKING_INTERVAL_MAX = 60;
function normalizeThinkingIntervalSeconds(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const i = Math.round(n);
  return i < 0 ? 0 : Math.min(THINKING_INTERVAL_MAX, i);
}
function normalizeThinkingNumbering(value) { return value === true; }
const PROGRESS_CADENCE = new Map(); // sid -> { last, frame }
function progressCadence(sid, intervalSeconds, numbering) {
  const intervalMs = normalizeThinkingIntervalSeconds(intervalSeconds) * 1000;
  let state = PROGRESS_CADENCE.get(sid);
  if (!state) { state = { last: 0, frame: 0 }; PROGRESS_CADENCE.set(sid, state); }
  const now = Date.now();
  if (intervalMs > 0 && state.last && now - state.last < intervalMs) return null; // 本 tick 被节流
  state.last = now;
  state.frame += 1;
  return { frame: state.frame, prefix: numbering ? `[帧${state.frame}] ` : '' };
}
function clearProgressCadence(sid) { PROGRESS_CADENCE.delete(sid); }

/** 照抄 dsh-im 的 UTF-8 安全切分：按码点切、不切字符、无序号前缀。
 *  maxBytes 默认 18000（dsh-im 的 MAX_REPLY_BYTES），超出部分按字符边界另起一块。 */
function splitUtf8(text, maxBytes = 18000) {
  const source = String(text ?? '').trim();
  if (!source) return [];
  const chunks = [];
  let cur = '', bytes = 0;
  for (const ch of source) {
    const size = Buffer.byteLength(ch);
    if (cur && bytes + size > maxBytes) { chunks.push(cur); cur = ch; bytes = size; }
    else { cur += ch; bytes += size; }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

/** 带 （n/n） 序号前缀的切分（我方多消息分片用）。
 *  structured=true 时先用 dsh-im 的结构化分片器（代码块/表格保持整体），再把每段
 *  按字节安全二次切分；false 时沿用原纯字节切分。两种都保留（n/n）前缀语义。 */
function splitReply(text, maxBytes, structured) {
  const source = String(text ?? '');
  if (!source.trim()) return [source];
  let pieces;
  if (structured) {
    // 先按「字符」结构切成语义块，再对每块按字节上限二次切分（企微按字节计费）。
    const limit = Math.max(1, Math.floor((maxBytes - 16) / 3)); // 中文 3 字节/字，保守换算成字符
    const blocks = chunkMarkdownParts(source, limit);
    pieces = [];
    for (const b of blocks) pieces.push(...splitUtf8(b.markdown, Math.max(1, maxBytes - 16)));
  } else {
    pieces = splitUtf8(source, Math.max(1, maxBytes - 16)); // 给「（n/n）\n」前缀留位
  }
  if (!pieces.length) return [source];
  if (pieces.length === 1) return [pieces[0]];
  const total = pieces.length;
  return pieces.map((c, i) => `（${i + 1}/${total}）\n${c}`);
}

/** 把 `1 3` / `1,3` / `123` 连写 / 选项原文 / 自由文字映射成一个答案项。
 *  自带实现，避免 dist 里再多 import 一个符号（升级时少一处耦合）。 */
function parseAnswer(question, raw) {
  const value = String(raw || '').trim();
  if (!value) return { ok: false };
  const options = (question && question.options) || [];
  let selected = [];
  if (options.length && /^\d+$/.test(value) && value.length > 1) {
    const digits = [...value].map(Number).filter(n => n >= 1 && n <= options.length);
    if (digits.length === value.length) selected = [...new Set(digits)].map(n => options[n - 1].label);
  }
  if (!selected.length) {
    const indices = value.split(/[,，、\s]+/).filter(Boolean).map(Number);
    if (options.length && indices.length && indices.every(n => Number.isInteger(n) && n >= 1 && n <= options.length))
      selected = [...new Set(indices)].map(n => options[n - 1].label);
    else if (options.some(o => o.label === value)) selected = [value];
  }
  if (selected.length > 1 && !question.multiSelect) return { ok: false, error: '这道题只能选择一个选项' };
  return { ok: true, item: { id: question.id, selected, ...(selected.length ? {} : { custom: value }) } };
}

/** 会话当前是否在跑一个回合。读不到就返回 false（宁可少提示，不可误报排队）。 */
async function sessionBusy(hub, sessionId) {
  const api = hub.api;
  if (!api || !sessionId) return false;
  try {
    const info = await api.directory.describe(sessionId);
    if (info && info.running === true) return true;
  } catch { /* 退回下面的 rounds 判断 */ }
  try {
    // 兜底：本进程正在为这个会话开着一个存活流式块，说明它确实在跑。
    const s = hub.liveStream;
    if (s && s.sid === sessionId && !s.done) return true;
  } catch { /* ignore */ }
  return false;
}

/* ---- 每会话「忙时提交模式」持久化 ---------------------------------- *
 * 三态：ask（每次弹卡询问，默认）/ enqueue（总是排队）/ jump（总是插队）。
 * 按企微会话 chat 独立，存 <DSH_HOME>/wecom-bot/queue-modes.json，重启后保留。
 * 由 menu 的「忙时模式」子卡或 /mode 命令设置；handlePlainText 据此决定
 * 忙时是弹卡询问还是直接按记忆模式处理（见下方 5b 钩子）。
 * ------------------------------------------------------------------ */
const QUEUE_MODES_PATH = (process.env.DSH_HOME || pathMod.join(os.homedir(), '.dsh')) + '/wecom-bot/queue-modes.json';
const QUEUE_MODES = new Set(['ask', 'enqueue', 'jump']);
const QUEUE_MODE_LABEL = { ask: '每次询问', enqueue: '总是排队', jump: '总是插队' };
function readQueueModes() {
  return readStateJson(QUEUE_MODES_PATH, () => ({}));
}
function getQueueMode(chat) {
  const m = readQueueModes()[String(chat)];
  return QUEUE_MODES.has(m) ? m : 'ask';
}
function setQueueMode(chat, mode) {
  if (!QUEUE_MODES.has(mode)) throw new Error('未知模式：' + mode);
  const all = readQueueModes();
  all[String(chat)] = mode;
  try {
    fs.mkdirSync(pathMod.dirname(QUEUE_MODES_PATH), { recursive: true });
    fs.writeFileSync(QUEUE_MODES_PATH, JSON.stringify(all, null, 2), 'utf8');
  } catch (e) { throw new Error('保存模式失败：' + String(e && e.message || e)); }
  return mode;
}

/* ---- 会话收藏夹：一个企微对话可绑定多个 DSH 会话，/subscribe 列出并切换 ---- *
  * 存自己的 <DSH_HOME>/wecom-bot/session-favorites.json（每个 chat 一个会话列表），
  * 不碰官方 store 的单一 sessionId（那仍是「当前激活会话」，保证路由不变）。
  * 结构：{ "<bindingKey>": [ { id, label, addedAt }, ... ] }
  * ------------------------------------------------------------------ */
const FAVORITES_PATH = (process.env.DSH_HOME || pathMod.join(os.homedir(), '.dsh')) + '/wecom-bot/session-favorites.json';
const FAVORITES_MAX = 30;
function readFavorites() {
  const doc = readStateJson(FAVORITES_PATH, () => ({}));
  return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {};
}
function saveFavorites(all) {
  try {
    fs.mkdirSync(pathMod.dirname(FAVORITES_PATH), { recursive: true });
    fs.writeFileSync(FAVORITES_PATH, JSON.stringify(all, null, 2), 'utf8');
    return true;
  } catch { return false; }
}
function favoriteList(chat) { const l = readFavorites()[String(chat)]; return Array.isArray(l) ? l : []; }

/* ---- /use 会话选择持久化 ---- *
 * 官方 selection store（selection.js）是纯内存 Map，重启即丢，/use 临时切换
 * 因此重启后回落到绑定会话。这里把官方注入给 addons 的 api.selection 包一层：
 *   - 进程启动（createAddons）时把上次落盘的 (chat,user)->sid 恢复到内存；
 *   - 每次 set/clear 同步写盘，使 /use /new /reset 及 currentTarget 的
 *     permitted 失败 clear 都实时反映到磁盘。
 * 用 WeakSet 按 store 对象去重（reconfigure 复用同一 store 时不重复 wrap）。
 * key 用 "\0" 分隔 chat/user，与官方 selection.js 的 key() 完全一致。
 * 归档/不可操作会话无需特殊处理：currentTarget 的 directory.permitted()
 * 校验失败时会自行 selection.clear()，连带把磁盘记录清掉，形成自愈。
 * ------------------------------------------------------------------ */
const PERSIST_SELECTION_PATH = (process.env.DSH_HOME || pathMod.join(os.homedir(), '.dsh')) + '/wecom-bot/persisted-selection.json';
const SELECTION_PERSISTED = new WeakSet();
function readPersistedSelection() {
  const doc = readStateJson(PERSIST_SELECTION_PATH, () => ({}));
  return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {};
}
function savePersistedSelection(all) {
  try {
    fs.mkdirSync(pathMod.dirname(PERSIST_SELECTION_PATH), { recursive: true });
    fs.writeFileSync(PERSIST_SELECTION_PATH, JSON.stringify(all, null, 2), 'utf8');
    return true;
  } catch { return false; }
}
function installSelectionPersist(api, journal) {
  const sel = api && api.selection;
  if (!sel || typeof sel.get !== 'function' || typeof sel.set !== 'function' || typeof sel.clear !== 'function') return false;
  if (SELECTION_PERSISTED.has(sel)) return true;
  // 1) 恢复：把上次的 (chat,user)->sid 塞回内存（用原始 set，不触发写盘）。
  //    只填当前为空的键，避免覆盖本轮启动后已经发生的显式切换。
  const saved = readPersistedSelection();
  for (const [k, sid] of Object.entries(saved)) {
    if (typeof sid !== 'string' || !sid) continue;
    const sep = k.indexOf('\0');
    if (sep < 0) continue;
    const chat = k.slice(0, sep), user = k.slice(sep + 1);
    try { if (!sel.get(chat, user)) sel.set(chat, user, sid); } catch { }
  }
  // 2) 包装 set/clear：内存操作照旧，另同步落盘。
  const origSet = sel.set.bind(sel);
  const origClear = sel.clear.bind(sel);
  sel.set = (chat, user, sessionId) => {
    let r;
    try { r = origSet(chat, user, sessionId); } finally {
      try {
        const all = readPersistedSelection();
        const k = `${chat}\0${user}`;
        if (sessionId) all[k] = sessionId; else delete all[k];
        savePersistedSelection(all);
      } catch { }
      // 选中会话即自动订阅：覆盖 /session 卡片点选、/session 序号、/session <token>
      // 以及 /use、引用跳转等所有 selection.set 路径（卡片点选不走 runCommand，
      // HOOK 13 抓不到，只能在这里兜住）。失败绝不影响 selection 本身。
      if (sessionId && FEATURE.autoSubscribeOnSelect) {
        try {
          const r2 = favoriteAdd(chat, sessionId, '');
          try {
            journal && journal.write && journal.write({
              event: 'wecom.session.auto_subscribe', chatId: chat, user, sessionId,
              outcome: r2 && r2.ok ? 'added' : ((r2 && r2.reason) || 'failed'),
              source: 'selection.set',
            });
          } catch { }
        } catch { }
      }
    }
    return r;
  };
  sel.clear = (chat, user) => {
    let r;
    try { r = origClear(chat, user); } finally {
      try {
        const all = readPersistedSelection();
        delete all[`${chat}\0${user}`];
        savePersistedSelection(all);
      } catch { }
    }
    return r;
  };
  SELECTION_PERSISTED.add(sel);
  try { journal && journal.write && journal.write({ event: 'wecom.selection.persist', level: 'info', restored: Object.keys(saved).length }); } catch { }
  return true;
}

/* ---- 会话自动命名：新会话首句对话后按内容命名 + 当日同类递增计数 ---- *
   * 规则（用户 2026-11-18 定）：首句含「工作」二字 → 工作，否则 → 杂项；
   *   标题 = <类型>_<YYYYMMDD>_<NN>，NN 两位补零，按当日该类第几个递增。
   *   例：工作_20261118_01、杂项_20261118_01。
   * 计数存 <DSH_HOME>/wecom-bot/auto-titles.json（原子替换，损坏回退）：
   *   { "20261118": { "工作": 2, "杂项": 1 } }
   * 命名时机 = turn/start（session 已 live，titles.rename 能 pin，阻断官方自动命名）。
   * ------------------------------------------------------------------ */
const AUTO_TITLE_PATH = (process.env.DSH_HOME || pathMod.join(os.homedir(), '.dsh')) + '/wecom-bot/auto-titles.json';
function readAutoTitleCounts() {
  const doc = readStateJson(AUTO_TITLE_PATH, () => ({}));
  return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {};
}
function saveAutoTitleCounts(doc) {
  try {
    fs.mkdirSync(pathMod.dirname(AUTO_TITLE_PATH), { recursive: true });
    const tmp = AUTO_TITLE_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), 'utf8');
    fs.renameSync(tmp, AUTO_TITLE_PATH); // 原子替换
    return true;
  } catch { return false; }
}
function _localDateKey(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}
/** 给一批首句文本分配下一个序号并落盘。返回 { title, type, seq, dateKey }。 */
function nextAutoTitle(firstText, now, forcedType) {
  const type = forcedType || (String(firstText || '').includes('工作') ? '工作' : '杂项');
  const dateKey = _localDateKey(now || new Date());
  const doc = readAutoTitleCounts();
  const day = doc[dateKey] && typeof doc[dateKey] === 'object' && !Array.isArray(doc[dateKey]) ? doc[dateKey] : {};
  const seq = (Number(day[type]) || 0) + 1;
  day[type] = seq;
  doc[dateKey] = day;
  saveAutoTitleCounts(doc);
  return { title: `${type}_${dateKey}_${String(seq).padStart(2, '0')}`, type, seq, dateKey };
}
function favoriteAdd(chat, id, label) {
  const all = readFavorites();
  const key = String(chat), clean = String(id || '').trim();
  if (!clean) return { ok: false, reason: 'empty' };
  const list = Array.isArray(all[key]) ? all[key] : [];
  const found = list.find(x => x && x.id === clean);
  if (found) { if (label) found.label = String(label).slice(0, 60); }
  else {
    // 订阅满时淘汰最旧的一项，绝不能因列表满而拒收新会话——否则新会话的
    // turn-complete 通知被静默吞掉（2026-12-11「完整回复见下但没有下文」根因）。
    if (list.length >= FAVORITES_MAX) {
      let oldest = 0;
      for (let i = 1; i < list.length; i++) {
        if ((Number(list[i] && list[i].addedAt) || 0) < (Number(list[oldest] && list[oldest].addedAt) || 0)) oldest = i;
      }
      list.splice(oldest, 1);
    }
    list.push({ id: clean, label: String(label || '').slice(0, 60), addedAt: Date.now() });
  }
  all[key] = list;
  return saveFavorites(all) ? { ok: true, list } : { ok: false, reason: 'write' };
}
function favoriteRemove(chat, token) {
  const all = readFavorites();
  const key = String(chat);
  const list = Array.isArray(all[key]) ? all[key] : [];
  const t = String(token || '').trim().toLowerCase();
  const idx = list.findIndex(x => x && (x.id === t || String(x.label).toLowerCase() === t || x.id.toLowerCase().startsWith(t)));
  if (idx < 0) return { ok: false, list };
  const removed = list.splice(idx, 1)[0];
  all[key] = list;
  return saveFavorites(all) ? { ok: true, removed, list } : { ok: false, list };
}
function favoriteActivate(chat, token) {
  const list = favoriteList(chat);
  const t = String(token || '').trim().toLowerCase();
  const found = list.find(x => x && (x.id === t || String(x.label).toLowerCase() === t || x.id.toLowerCase().startsWith(t)));
  return found || null;
}
/** 反查：哪些对话订阅了给定 sessionId（供 recipients() 把通知投给它们）。
 *  订阅存储是「chat → 多个 sessionId」，这里做反向投影；只返回订阅项而不是
 *  该 chat 的当前绑定会话，避免与官方 bindings 重复。 */
function subscriberChats(sessionId) {
  if (!sessionId) return [];
  const all = readFavorites();
  const out = [];
  for (const [chat, list] of Object.entries(all)) {
    if (Array.isArray(list) && list.some(x => x && x.id === sessionId)) out.push(chat);
  }
  return out;
}
/** 供 outbox.allow 精确判定：某对话是否显式订阅了该会话（审批类不适用）。 */
function isSubscriberChat(chat, sessionId) {
  if (!chat || !sessionId) return false;
  const list = favoriteList(chat);
  return list.some(x => x && x.id === sessionId);
}

/* ---- 投递失败补发（deferred outbox；照抄 dsh-im deferred-delivery 的「档1」简化版）---- *
 * reply() 的长回复分片 sendMessage 失败时，正文已经在手——把失败分片缓存到
 * <DSH_HOME>/wecom-bot/deferred.json，由定时器 / 下次消息 / 重连触发重投。
 * 关键纪律（与 dsh-im 一致）：
 *   - uncertain（投递结果不确定）绝不重试：消息可能已送达，重投会造成重复消息；
 *   - 成功即从队列删除；attempts>=3 置 failed；每会话最多 4 条待补发；
 *   - 幂等键 = chat + round + partIndex，天然区分分片、避免整条重发。
 * ------------------------------------------------------------------ */
const DEFERRED_PATH = (process.env.DSH_HOME || pathMod.join(os.homedir(), '.dsh')) + '/wecom-bot/deferred.json';
const DEFERRED_MAX_PER_KEY = 4;
const DEFERRED_MAX_ATTEMPTS = 3;
const DEFERRED_RETRY_BASE_MS = 1000;
const DEFERRED_TIMERS = new Map(); // id -> timer
const DEFERRED_CHAINS = new Map(); // key -> Promise（每会话串行，防并发重入）

function loadDeferred() {
  const doc = readStateJson(DEFERRED_PATH, () => ({}));
  return Array.isArray(doc && doc.items) ? doc.items : [];
}
function saveDeferred(items) {
  try {
    fs.mkdirSync(pathMod.dirname(DEFERRED_PATH), { recursive: true });
    const tmp = DEFERRED_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ items }, null, 2), 'utf8');
    fs.renameSync(tmp, DEFERRED_PATH); // 原子替换，避免半写
  } catch { }
}
function deferredId(chat, round, partIndex) {
  return `wecom ${String(chat)} ${String(round || 'any')} ${partIndex}`;
}
function enqueueDeferred(api, { chat, round, partIndex, text, ref }) {
  try {
    const items = loadDeferred();
    const id = deferredId(chat, round, partIndex);
    if (items.some((e) => e.id === id)) return; // 幂等：同分片已在队列
    const same = items.filter((e) => e.key === String(chat) && e.status === 'pending');
    if (same.length >= DEFERRED_MAX_PER_KEY) {
      const victim = same[0];
      items.splice(items.indexOf(victim), 1);
      const t = DEFERRED_TIMERS.get(victim.id);
      if (t) { clearTimeout(t); DEFERRED_TIMERS.delete(victim.id); }
    }
    items.push({
      id, key: String(chat), chat, round: round || null, partIndex, text,
      ref: ref || null, attempts: 0, status: 'pending', createdAt: Date.now(),
    });
    saveDeferred(items);
    scheduleDeferred(api, id, DEFERRED_RETRY_BASE_MS);
    try { api.journal.write({ event: 'wecom.deferred.enqueued', chat, part: partIndex, ref: ref || null }); } catch { }
  } catch { }
}
function runDeferred(key, task) {
  const prev = DEFERRED_CHAINS.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(task).catch(() => {})
    .finally(() => { if (DEFERRED_CHAINS.get(key) === next) DEFERRED_CHAINS.delete(key); });
  DEFERRED_CHAINS.set(key, next);
  return next;
}
function isUncertainFailure(err) {
  if (!err) return false;
  if (err.deliveryOutcome === 'uncertain' || err.code === 'CHANNEL_DELIVERY_UNCERTAIN') return true;
  const f = wecomSendError(err, 'sendMessage');
  return Boolean(f && (f.deliveryOutcome === 'uncertain' || f.code === 'CHANNEL_DELIVERY_UNCERTAIN'));
}
async function processDeferred(api, id) {
  const items = loadDeferred();
  const entry = items.find((e) => e.id === id);
  if (!entry || entry.status !== 'pending') return;
  try {
    await api.client.sendMessage(entry.chat, { msgtype: 'markdown', markdown: { content: entry.text } });
    saveDeferred(items.filter((e) => e.id !== id)); // 成功即删
    try { api.journal.write({ event: 'wecom.deferred.sent', chat: entry.chat, part: entry.partIndex, ref: entry.ref, attempts: entry.attempts }); } catch { }
  } catch (e) {
    if (isUncertainFailure(e)) {
      // 结果不确定：绝不重试，直接置 failed，防止重复消息。
      entry.status = 'failed';
      entry.deliveryOutcome = 'unknown';
      entry.attempts += 1;
      saveDeferred(items);
      try { api.journal.write({ event: 'wecom.deferred.failed', level: 'warn', reason: 'uncertain', chat: entry.chat, part: entry.partIndex, ref: entry.ref }); } catch { }
      return;
    }
    entry.attempts += 1;
    entry.status = entry.attempts >= DEFERRED_MAX_ATTEMPTS ? 'failed' : 'pending';
    saveDeferred(items);
    if (entry.status === 'pending') {
      scheduleDeferred(api, id, DEFERRED_RETRY_BASE_MS * (2 ** (entry.attempts - 1))); // 1s, 2s 退避
    } else {
      try { api.journal.write({ event: 'wecom.deferred.failed', level: 'warn', reason: 'max-attempts', chat: entry.chat, part: entry.partIndex, ref: entry.ref }); } catch { }
    }
  }
}
function scheduleDeferred(api, id, delay) {
  if (DEFERRED_TIMERS.has(id)) return;
  const t = setTimeout(() => {
    DEFERRED_TIMERS.delete(id);
    const e = loadDeferred().find((x) => x.id === id);
    if (e) void runDeferred(e.key, () => processDeferred(api, id));
  }, delay);
  if (t.unref) t.unref(); // 不阻塞进程退出
  DEFERRED_TIMERS.set(id, t);
}
function resumeDeferred(api) {
  try {
    for (const e of loadDeferred()) {
      if (e.status === 'pending' && !DEFERRED_TIMERS.has(e.id)) {
        void runDeferred(e.key, () => processDeferred(api, e.id));
      }
    }
  } catch { }
}

/** 管理员名单。插件把设置存在自己的 store 里，不通过 bridge 暴露，
 *  所以直接读 <DSH home>/wecom-bot/settings.json（只读，失败返回空数组）。 */
function readAdminIds() {
  const p = pathMod.join(
    process.env.DSH_HOME || pathMod.join(os.homedir(), '.dsh'),
    'wecom-bot', 'settings.json',
  );
  const doc = readStateJson(p, () => ({}));
  const ids = doc && doc.settings && doc.settings.adminUserIds;
  return Array.isArray(ids) ? ids.filter(x => typeof x === 'string' && x.trim()) : [];
}

/** 从 page() 的记录里挑出最近的 N 条「用户提问 + 助手最终回答」。
 *  只认 surfaceOp=append 的用户消息和 turn 结束时的完整助手消息；
 *  工具中间步骤、被中断的轮次都不算，避免把过程当答案。 */
function takeRecentMessages(records, limit) {
  const out = [];
  let pendingAssistant = null;
  const textOf = (content) => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.flatMap((b) => {
      if (!b || typeof b !== 'object') return [];
      if (b.type === 'text' && typeof b.text === 'string') return [b.text];
      if (b.type === 'image') return ['[图片]'];
      if (b.type === 'file') return ['[文件]'];
      return [];
    }).join('\n');
  };
  for (const rec of records) {
    const e = rec && (rec.event || rec);
    const type = e && e.type;
    const data = e && e.data;
    if (type === 'user/message' && e.surfaceOp === 'append' && data && data.source && data.source.kind === 'user') {
      const text = textOf(data.content).trim();
      if (text) out.push({ role: 'user', text });
    } else if (type === 'assistant/message' && e.surfaceOp === 'append' && data && Number.isSafeInteger(data.turn) && data.turn >= 0) {
      // 同一轮里最后一帧才算最终回答（流式分会多次 append）。
      pendingAssistant = { turn: data.turn, text: textOf(data.content).trim(), interrupted: data.interrupted === true };
    } else if (type === 'turn/end') {
      const turn = data && data.turn;
      if (pendingAssistant && pendingAssistant.turn === turn) {
        const reason = data && data.reason;
        const kind = reason && typeof reason === 'object' ? reason.kind : reason;
        if (kind === 'completed' && !pendingAssistant.interrupted && pendingAssistant.text) {
          out.push({ role: 'assistant', text: pendingAssistant.text });
        }
        pendingAssistant = null;
      }
    }
  }
  return out.slice(-limit);
}

/** 历史答复找回：从 page() 记录里提取「已完成的回合」的最终助手答复，
 *  再按可选关键词/时间窗定位唯一一条。取不到或命中多条都安全返回 null，
 *  避免拿错答复。企微入站拿不到被引用消息的精确时间戳，故以关键词为主。 */
function recoverAssistantAnswer(records, { keyword = '', nearMs = 0, toleranceMs = 60000 } = {}) {
  const textOf = (content) => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.flatMap((b) => (b && b.type === 'text' && typeof b.text === 'string' ? [b.text] : [])).join('\n').trim();
  };
  const starts = new Map(), assistants = new Map(), out = [];
  for (const rec of records) {
    const e = rec && (rec.event || rec);
    if (!e || !Number.isSafeInteger(e.seq)) continue;
    const type = e.type, data = e.data || {}, time = Number.isFinite(e.time) ? e.time : 0;
    if (type === 'turn/start' && Number.isSafeInteger(data.turn)) starts.set(data.turn, time);
    if (type === 'assistant/message' && e.surfaceOp === 'append' && Number.isSafeInteger(data.turn)) {
      const t = textOf(data.content);
      if (t) assistants.set(data.turn, { turn: data.turn, text: t, time });
    }
    if (type === 'turn/end' && Number.isSafeInteger(data.turn)) {
      const final = assistants.get(data.turn);
      assistants.delete(data.turn);
      const reason = data.reason && typeof data.reason === 'object' ? data.reason.kind : data.reason;
      if (reason === 'completed' && final) {
        out.push({ ...final, startedAt: starts.get(data.turn), completedAt: time });
      }
    }
  }
  let candidates = out;
  if (keyword) {
    const kw = String(keyword).toLowerCase();
    candidates = candidates.filter((x) => x.text.toLowerCase().includes(kw));
  }
  if (nearMs) {
    candidates = candidates.filter((x) =>
      (Number.isFinite(x.time) && Math.abs(x.time - nearMs) <= toleranceMs) ||
      (Number.isFinite(x.startedAt) && Number.isFinite(x.completedAt) &&
        nearMs >= x.startedAt - toleranceMs && nearMs <= x.completedAt + toleranceMs));
  }
  return candidates.length === 1 ? candidates[0].text : null; // 唯一命中保护
}

/** 每个 ctx 只装一次：心跳监听、推送队列、图片聚合缓存都挂在 hub 上。 */
const INSTALLED = new WeakMap();

/* ------------------------------------------------------------------ *
 * 主动投递 HTTP 接口
 *
 * POST /api/wecom-addons/push
 *   { "chat": "<chatId>", "text": "..." }        纯文字
 *   { "chat": "<chatId>", "path": "/path/to/report.html" } 白名单目录内的文件
 *   { "text": "..." }                             省略 chat 时发给第一个管理员
 *
 * 挂在 DSH 自己的 webServer 上：复用 Harness 的浏览器认证与 Host/Origin 校验，
 * 不需要再实现一套鉴权。用 ctx.effect 注册，插件卸载自动注销。
 * ------------------------------------------------------------------ */
const PUSH_ROUTE = '/api/wecom-addons/push';
const PUSH_MAX_BYTES = 60 * 1024;

function createPushHandler(hub) {
  const json = (res, status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': String(Buffer.byteLength(text)),
    });
    res.end(text);
  };
  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > PUSH_MAX_BYTES) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(new Error('invalid JSON')); }
    });
    req.on('error', reject);
  });

  return async function handler(req, res) {
    const api = hub.api;
    if (!api || isClosedSafe(api)) return json(res, 503, { ok: false, error: 'bridge not ready' });
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'POST only' });
    let body;
    try { body = await readBody(req); }
    catch (e) { return json(res, 400, { ok: false, error: String(e.message || e) }); }

    const admins = readAdminIds();
    const chat = String(body.chat || admins[0] || PUSH_ADMIN_CHAT).trim();
    if (!chat) return json(res, 400, { ok: false, error: 'missing chat（请传 chat，或配置 WECOM_ADDONS_ADMIN_CHAT / 管理员）' });

    // 文件推送：复用 /push 的同一套白名单与上传逻辑
    if (body.path) {
      try {
        const r = await pushFileToChat(hub, chat, body.path);
        return json(res, r.ok ? 200 : 422, r);
      } catch (e) {
        return json(res, 500, { ok: false, error: String(e && e.message || e) });
      }
    }

    if (typeof body.text !== 'string' || !body.text.trim()) {
      return json(res, 400, { ok: false, error: 'text or path required' });
    }
    try {
      // 走官方 notify -> outbox：离线时自动排队，上线后补发，不丢消息。
      api.notify([chat], body.text, 'api-push');
      api.journal.write({ event: 'wecom.api.push', chat, bytes: body.text.length });
      return json(res, 200, { ok: true, chat, queued: true });
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e && e.message || e) });
    }
  };
}

function registerPushRoute(hub) {
  const ctx = hub.api && hub.api.ctx;
  if (!ctx || typeof ctx.inject !== 'function') return false;
  try {
    // cordis：未 inject 的属性直接读会抛 "cannot get property X without inject"。
    // createAddons 在 reconfigure 阶段同步执行，异常冒泡会让整个 bridge 建不起来
    // （19:37 的 bot phase=unconfigured 就是这么来的）。官方用法是
    // ctx.inject(['webServer'], webCtx => webCtx.effect(...))，依赖就绪时才注册。
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => webCtx.webServer.register({
        kind: 'exact',
        path: PUSH_ROUTE,
        handler: createPushHandler(hub),
      }), `wecom-addons: ${PUSH_ROUTE}`);
    });
    return true;
  } catch (e) {
    try { hub.api.journal.write({ event: 'wecom.api.route', level: 'warn', error: String(e && e.message || e) }); } catch {}
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * 6) /menu 静态可点击面板（抄 dsh-im 的 menu 形态，落在企微卡片上）
 *
 *  - 卡片用 button_interaction，task_id 前缀 "menu_"（与官方 apv_/qst_ 不冲突，
 *    官方 onCardEvent 会因缺 action/nonce 提前 return，不会被它认领）。
 *  - 每个按钮的 event_key = 真实命令字符串（如 "/model"），点按即执行。
 *  - 卡片点击经本模块自己挂的 client.on('event.template_card_event') 监听，
 *    识别 menu_ 前缀后，把 event_key 当作命令重新走自有命令分发。
 *  - 因此「按钮能执行的命令 = 本外挂接管的命令」（16 OWNED + /task + /push + /help）。
 *  - 卡片不支持时降级为纯文本编号菜单。
 *  - 企微 button_interaction 单卡最多 6 个按钮，18 条命令按 6 个一组拆成多张卡。
 *  - 是否启用由 FEATURE.menuEnabled 控制（桌面插件设置页可配置）。
 * ------------------------------------------------------------------ */
const MENU_LISTENERS = new WeakSet(); // 已挂 menu 卡片监听的 client 集合（去重）

/* ---- 一次性卡片幂等（照抄 dsh-im wecom-bridge 的「消费即删 + claim」机制）---- *
 * 每张我方卡片出卡时以 task_id 登记为 ACTIVE；点击时在第一个 await 之前同步
 * claim（ACTIVE→CLAIMED），重复点击看到非 ACTIVE 直接吞掉，杜绝双击重复执行
 * 破坏性动作（尤其 @queue:jump 的 cancelSession + submitPrompt）。
 * ACK 良性卡（空按钮）+ 业务完成后 settle，令卡片视觉与状态双重失效。
 * 另加 msgid 事件级去重。TTL 30 分钟 / 容量 256，过期与淘汰照抄 dsh-im。
 * ------------------------------------------------------------------ */
const MENU_CARDS = new Map();     // taskId -> {taskId, chatKey, action, status, expiresAt, claimedAt, settledAt}
const MENU_EVENT_IDS = new Map(); // msgid -> 时间戳（事件级去重，5 分钟 TTL）
const MENU_CARD_TTL_MS = 30 * 60 * 1000;
const MENU_CARD_MAX = 256;
const MENU_EVENT_TTL_MS = 5 * 60 * 1000;
const CARD_ACTIVE = 'active', CARD_CLAIMED = 'claimed', CARD_RESOLVED = 'resolved',
  CARD_EXPIRED = 'expired', CARD_STALE = 'stale', CARD_SUPERSEDED = 'superseded';
const CARD_LIVE = new Set([CARD_ACTIVE, CARD_CLAIMED]);

function purgeMenuCards() {
  const now = Date.now();
  for (const [id, e] of MENU_CARDS) if (now >= e.expiresAt) MENU_CARDS.delete(id);
  for (const [mid, ts] of MENU_EVENT_IDS) if (now - ts >= MENU_EVENT_TTL_MS) MENU_EVENT_IDS.delete(mid);
}
function issueMenuCard(taskId, chatKey, action) {
  if (!taskId) return;
  purgeMenuCards();
  MENU_CARDS.set(String(taskId), {
    taskId: String(taskId), chatKey: chatKey || '', action: action || '',
    status: CARD_ACTIVE, expiresAt: Date.now() + MENU_CARD_TTL_MS,
  });
  while (MENU_CARDS.size > MENU_CARD_MAX) MENU_CARDS.delete(MENU_CARDS.keys().next().value);
}
function claimMenuCard(taskId) {
  purgeMenuCards();
  const e = MENU_CARDS.get(String(taskId));
  if (!e) return { status: 'unknown', entry: null };
  if (Date.now() >= e.expiresAt) { e.status = CARD_EXPIRED; return { status: 'expired', entry: e }; }
  const prev = e.status;
  if (prev === CARD_ACTIVE) { e.status = CARD_CLAIMED; e.claimedAt = Date.now(); }
  return { status: prev, entry: e };
}
function settleMenuCard(taskId, status = CARD_RESOLVED) {
  const e = MENU_CARDS.get(String(taskId));
  if (e && CARD_LIVE.has(e.status)) { e.status = status; e.settledAt = Date.now(); return true; }
  return false;
}
// 导航/翻页类点击不消费卡片：把 CLAIMED 复位为 ACTIVE，允许在本卡上继续操作。
function releaseMenuClaim(taskId) {
  const e = MENU_CARDS.get(String(taskId));
  if (e && e.status === CARD_CLAIMED) { e.status = CARD_ACTIVE; e.claimedAt = undefined; return true; }
  return false;
}
function menuEventSeen(msgid) {
  if (!msgid) return false;
  purgeMenuCards();
  if (MENU_EVENT_IDS.has(msgid)) return true;
  MENU_EVENT_IDS.set(msgid, Date.now());
  return false;
}
/** ACK：点击后立刻把卡片换成「已收到·处理中」良性卡（同 task_id、空按钮）。
 *  注意：这里**不是**必须的——企微一个事件帧的 req_id 只能回执一次，
 *  若这里先用掉，业务结束时那张「✅ 已执行」结算卡就再也发不出去
 *  （SDK 会回 errcode=846606 request already responded）。因此默认不调用；
 *  保留函数供特殊场景按需使用，回执去重由 respondCard 统一把关。 */
async function ackMenuCard(hub, frame, taskId, key) {
  try {
    const api = hub.api;
    if (!api || !api.client) return;
    const k = String(key || '');
    const label = k.startsWith('@queue:') ? '已收到，正在处理…'
      : k.startsWith('@mode:') ? '正在设置…' : '已收到，正在执行…';
    const card = {
      card_type: 'button_interaction',
      main_title: { title: '⏳ ' + label, desc: '请勿重复点击' },
      task_id: String(taskId),
      button_list: [{ text: '处理中', key: '@dd:keep', style: 2 }],
    };
    await respondCard(api, frame, card);
  } catch { }
}

/** 每个事件帧只回执一次：企微按 req_id 计，第二次回执必报 846606 且内容被丢弃。
 *  返回 true=这次可以真正发出去。没有 req_id 的帧（测试桩/内部桩对象）无法去重，
 *  直接放行——真实企微事件帧一定带 headers.req_id。 */
const RESPONDED_REQ_IDS = new Map(); // reqId -> ts
const RESPOND_TTL_MS = 5 * 60 * 1000;
function claimResponse(frame) {
  const rid = frame && frame.headers && frame.headers.req_id;
  if (!rid || !String(rid).length) return true;
  const key = String(rid);
  const now = Date.now();
  for (const [k, t] of RESPONDED_REQ_IDS) if (now - t > RESPOND_TTL_MS) RESPONDED_REQ_IDS.delete(k);
  if (RESPONDED_REQ_IDS.has(key)) return false;
  RESPONDED_REQ_IDS.set(key, now);
  return true;
}
/** 用卡片回执一次（换卡 = 回执）。同一帧重复调用会被拦，避免 846606 与重复推送。 */
async function respondCard(api, frame, card) {
  if (!frame) return false;
  if (!api || !api.client || typeof api.client.updateTemplateCard !== 'function') return false;
  if (!claimResponse(frame)) return false;
  try { await api.client.updateTemplateCard(frame, card); return true; } catch { return false; }
}

const MENU_COMMANDS = [
  { cmd: '/help',      label: '帮助', desc: '全部命令说明' },
  { cmd: '/model',     label: '模型', desc: '切换模型/推理强度', submenu: 'model' },
  { cmd: '/variant',   label: '强度', desc: '思考强度', submenu: 'variant' },
  { cmd: '/permission',label: '权限', desc: 'danger-full-access 等' },
  { cmd: '/plan',      label: '方案', desc: '查看当前方案' },
  { cmd: '/usage',     label: '用量', desc: 'token 用量' },
  { cmd: '/history',   label: '历史', desc: '最近对话' },
  { cmd: '/overview',  label: '概览', desc: '会话概览' },
  { cmd: '/cleanup',   label: '清理', desc: '清理缓冲' },
  { cmd: '/title',     label: '改名', desc: '重命名会话' },
  { cmd: '/subscribe', label: '订阅', desc: '订阅/绑定其它会话的通知' },
  { cmd: '/say',       label: '发消息', desc: '给订阅会话发消息' },
  { cmd: '/steer',     label: '插话', desc: '中途补充指令' },
  { cmd: '/batch',     label: '批量', desc: '批量输入' },
  { cmd: '/send',      label: '提交', desc: '提交批量' },
  { cmd: '/abort',     label: '放弃', desc: '放弃批量' },
  { cmd: '/interrupt', label: '中断', desc: '中断当前轮' },
  { cmd: '/push',      label: '推送', desc: '推送文件' },
  { cmd: '/queue',     label: '排队', desc: '列出/删除/修改排队消息' },
  { cmd: '/task',      label: '任务', desc: 'Obsidian 任务' },
  { cmd: '/mode',      label: '忙时模式', desc: '当前会话排队/插队', submenu: 'mode' },
  { cmd: '/use',       label: '切换会话', desc: '下拉切换后续消息发往的会话' },
];

// /menu 下拉卡：企微一个下拉框硬上限约 10 项（占位+8 选项+自己回答）。
// 把 21 条命令按用途分 3 组，一张卡放 3 个下拉框，每框 7 条命令 + 1 项「不修改」= 8 项，安全在线内。
const MENU_GROUPS = [
  { key: 'mg0', title: '① 模型与查看', cmds: ['/help', '/model', '/variant', '/permission', '/plan', '/usage', '/history'] },
  { key: 'mg1', title: '② 会话与订阅', cmds: ['/overview', '/cleanup', '/title', '/subscribe', '/say', '/use', '/mode'] },
  { key: 'mg2', title: '③ 输入与任务', cmds: ['/steer', '/batch', '/send', '/abort', '/interrupt', '/push', '/task'] },
];

// 参照 dsh-im「指令面板」：全量目录固定，用户挑子集 + 排序；面板只决定展示，不影响命令本身。
// menuCommands 配置语义：空数组/未配置 = 全部（按 MENU_COMMANDS 顺序）；非空 = 只展示其中合法命令，
// 且按配置顺序排列；配置里重复的 cmd 去重；非法/未知 cmd 忽略。
function menuEntriesFrom(configured) {
  const byCmd = new Map(MENU_COMMANDS.map((m) => [m.cmd, m]));
  const wanted = Array.isArray(configured) ? configured : [];
  if (wanted.length === 0) return MENU_COMMANDS;
  const out = [];
  const seen = new Set();
  for (const raw of wanted) {
    const cmd = typeof raw === 'string' && raw.trim().startsWith('/') ? raw.trim().toLowerCase() :
      (typeof raw === 'string' && raw.trim() ? '/' + raw.trim().toLowerCase() : null);
    if (!cmd || seen.has(cmd)) continue;
    const entry = byCmd.get(cmd);
    if (!entry) continue;
    seen.add(cmd); out.push(entry);
  }
  return out.length ? out : MENU_COMMANDS; // 配置全是无效项时回退全部，避免空菜单
}

// 生成 WeCom 友好的 task_id：仅 [A-Za-z0-9_]，无连字符（UUID 的 - 会被企微拒收导致卡片静默丢失）。
function menuTaskId() {
  return 'menu_main_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

// 把 modelCatalog() 的 groups/models 拍平成可选 selection 列表（与 commands.cjs 同口径）。
function selectionsOf(catalog) {
  const out = [];
  for (const group of (catalog && catalog.groups) || []) {
    for (const m of group.models || []) {
      const efforts = (m.reasoning && m.reasoning.efforts) ? m.reasoning.efforts.map(e => e.id) : [];
      out.push({
        provider: group.id, providerName: group.name, model: m.id, name: m.name,
        efforts, defaultEffort: m.reasoning && m.reasoning.defaultEffort,
      });
    }
  }
  return out;
}

// 当前生效的菜单项（读取设置页配置的 menuCommands 子集/顺序）。
// 文本菜单、卡片菜单、序号映射三处都走这里，保证「看到的序号 = 能点/能回的序号」一致。
function menuEntries() {
  const base = menuEntriesFrom(FEATURE.menuCommands);
  const entries = base.slice();
  // /mode（忙时模式）是系统级必备设置：用户 pin 了 menuCommands 子集时也要能从菜单进入，
  // 否则当前 desktop patch 固定为 4 项时 /mode 不会出现。已含则不重复追加。
  if (!entries.some(m => m.cmd === '/mode')) {
    const modeEntry = MENU_COMMANDS.find(m => m.cmd === '/mode');
    if (modeEntry) entries.push(modeEntry);
  }
  return entries;
}

// 拼一个纯文本编号菜单（卡片不支持时的降级）。
function menuTextList() {
  const entries = menuEntries();
  const lines = entries.map((m, i) => `${i + 1}. ${m.cmd} — ${m.label}（${m.desc}）`);
  return ['📋 命令菜单（回复序号或命令本身即可执行）：', ...lines,
    '', `> 回复「序号」或命令本身即可执行，例如「1」等同 ${entries[0] ? entries[0].cmd : '/help'}。`].join('\n');
}

/* ------------------------------------------------------------------ *
 * 安全回执：只有「真入站消息」才允许走 replyBase。
 *
 * replyBase 底层是官方 __wecomAddonsReplyBase → client.replyStream(message.frame, ...)，
 * 而 SDK 的 reply() 第一行就是 frame.headers?.req_id —— frame 为 undefined 时直接抛
 * TypeError: Cannot read properties of undefined (reading 'headers')。
 * 更坑的是官方那层 catch 把异常吞了（只写 wecom.reply warn 日志），所以调用方
 * try/catch 根本感知不到失败，回执就这么静默丢了（2026-11-19 /queue 实测）。
 *
 * 因此：frame/req_id 齐备才用 replyBase（能进 round 回执记录）；否则一律用
 * client.sendMessage 主动推 markdown（不需要 req_id，且失败会真的 reject）。
 * ------------------------------------------------------------------ */
function canReplyBase(message) {
  const frame = message && message.frame;
  if (!frame) return false;
  // 只有「真入站消息帧」才能走 replyBase：卡片事件帧（aibot_event_callback）同样带
  // headers.req_id，但那个 req_id 已被 ackMenuCard 的 updateTemplateCard 用掉，
  // 再 replyStream 一次就会换来 errcode=846606 "request already responded"
  // （2026-11-19 seq 938/943 实测）→ 因此事件帧一律改用 sendMessage 主动推。
  if (frame.cmd !== 'aibot_msg_callback') return false;
  if (frame.body && frame.body.event) return false;
  const rid = frame.headers && frame.headers.req_id;
  return !!(rid && String(rid).length);
}

/** 一条回执：能走官方 stream 就走，否则主动推 markdown。返回 true=已发出。 */
async function safeReply(api, message, round, chat, text) {
  if (canReplyBase(message) && api && typeof api.replyBase === 'function') {
    try { await api.replyBase(message, round, text); return true; } catch { }
  }
  const target = chat || (message && message.chat);
  if (target && api && api.client && typeof api.client.sendMessage === 'function') {
    try { await api.client.sendMessage(target, { msgtype: 'markdown', markdown: { content: text } }); return true; } catch { }
  }
  return false;
}

// 发 /menu（卡片即菜单）。2026-12-10 改成与 /model 同款的 button_interaction：
// 原来用 multiple_interaction + 3 个下拉框 + button_list「不修改」，企微对
// multiple_interaction 会丢弃 button_list 字段、且多下拉框形态在部分客户端不渲染，
// 观感就是「菜单卡没按钮/翻不了页」。改成单下拉框（每页 6 条命令，避开 option_list
// 上限 42037）+ 上一页/下一页/应用按钮，和 smartModelCard 完全同一套机制。
// 卡片发送失败才降级为纯文本编号菜单，保证可见性兜底。
const MENU_PAGE_SIZE = 6;
const MENU_PAGE_CARDS = new Map(); // taskId -> { page, cmds:[cmd], chat, expiresAt }
const MENU_PAGE_TTL_MS = 15 * 60 * 1000;
function purgeMenuPages() {
  const now = Date.now();
  for (const [id, e] of MENU_PAGE_CARDS) if (e.expiresAt <= now) MENU_PAGE_CARDS.delete(id);
}
function menuPageCard(taskId, page, entries) {
  const pages = Math.max(1, Math.ceil(entries.length / MENU_PAGE_SIZE));
  const p = Math.min(Math.max(0, page), pages - 1);
  const visible = entries.slice(p * MENU_PAGE_SIZE, p * MENU_PAGE_SIZE + MENU_PAGE_SIZE);
  const optionList = visible.map((e, i) => ({
    id: String(i), text: String(e.cmd + ' ' + e.label).slice(0, 60),
  }));
  const buttons = [{ text: '应用', key: '@mnu:apply', style: 1 }];
  if (p > 0) buttons.push({ text: '上一页', key: '@mnu:prev', style: 2 });
  if (p + 1 < pages) buttons.push({ text: '下一页', key: '@mnu:next', style: 2 });
  return {
    card: {
      card_type: 'button_interaction',
      task_id: taskId,
      main_title: { title: '📋 命令菜单', desc: `第 ${p + 1}/${pages} 页 · 下拉选中后点「应用」` },
      button_selection: { question_key: 'menu_choice', title: '命令', selected_id: '0', option_list: optionList },
      button_list: buttons,
    },
    page: p,
    visible,
  };
}
async function sendMenuCard(hub, message, round, page = 0) {
  const api = hub.api;
  const chat = (message && message.chat)
    || (message && message.frame && message.frame.body && (message.frame.body.chatid || (message.frame.body.from && message.frame.body.from.userid)));
  let cardSent = false;
  try {
    purgeMenuPages();
    const entries = menuEntries();
    if (!entries.length) throw new Error('menu entries empty');
    const taskId = menuTaskId(); // menu_main_ 前缀，复用菜单卡 claim/ack/settle
    const built = menuPageCard(taskId, Number(page) || 0, entries);
    MENU_PAGE_CARDS.set(taskId, {
      page: built.page, cmds: built.visible.map((e) => e.cmd), chat,
      expiresAt: Date.now() + MENU_PAGE_TTL_MS,
    });
    issueMenuCard(taskId, chat, 'menu-page');
    await api.client.sendMessage(chat, { msgtype: 'template_card', template_card: built.card });
    cardSent = true;
  } catch (e) {
    try { api.journal.write({ event: 'wecom.menu.card', level: 'warn', error: String(e && e.message || e) }); } catch { }
  }
  if (!cardSent) {
    await safeReply(api, message, round, chat, menuTextList());
    try { saveListSnapshot(MENU_SNAPSHOT_STATE, String(chat), menuEntries().map((e) => e.cmd)); } catch { }
  }
}

// 兼容旧引用：分组卡已废弃，保留空实现避免别处调用报错。
const MENU_GROUP_CARDS = new Map();
function purgeMenuGroups() { MENU_PAGE_CARDS.clear(); }

/** 读取菜单卡下拉框选中项：兼容 selected_items 的多种 SDK 回传形态，返回 0-based 序号。 */
function readMenuChoice(cardEv) {
  const items = cardEv && (cardEv.selected_items || (cardEv.selected_item && { selected_item: cardEv.selected_item }));
  let list = items && (items.selected_item || items.selected_id || items.selected_ids || items);
  if (list && !Array.isArray(list)) list = [list];
  const first = Array.isArray(list) ? list[0] : null;
  const raw = first && (first.option_ids ? (first.option_ids.option_id || first.option_ids) : (first.option_id ?? first.id ?? first));
  const arr = Array.isArray(raw) ? raw : [raw];
  const n = parseInt(arr[0], 10);
  return Number.isFinite(n) ? n : 0;
}

/** 应用菜单卡选中的命令：选中序号 → 本页 cmd → 走 dispatchMenuTap（与原按钮/文字路径同语义）。 */
async function applyMenuChoice(hub, frame, taskId, cardEv) {
  const api = hub.api;
  const body = frame && frame.body;
  const chat = body && (body.chatid || (body.from && body.from.userid));
  const reply = (t) => { if (!chat) return Promise.resolve(); const p = api.client.sendMessage(chat, { msgtype: 'markdown', markdown: { content: t } }); return p && p.then ? p.then(() => {}, () => {}) : Promise.resolve(); };
  const entry = MENU_PAGE_CARDS.get(taskId);
  if (!entry) { await reply('⚠️ 菜单卡已过期，请重新发 /menu。'); return; }
  try {
    const idx = readMenuChoice(cardEv || (body && body.event && body.event.template_card_event) || {});
    const cmd = entry.cmds[idx];
    if (!cmd) { await reply('↩️ 未读到有效选择，保持原样。'); }
    else await dispatchMenuTap(hub, frame, cmd);
    try {
      settleMenuCard(taskId, CARD_RESOLVED);
      const card = { card_type: 'button_interaction', main_title: { title: '✅ 已执行', desc: cmd || '未选择' }, task_id: taskId, button_list: [{ text: '已完成', key: '@dd:keep', style: 2 }] };
      await respondCard(api, frame, card);
    } catch { }
  } catch (e) {
    try { await reply('⚠️ 执行失败：' + String(e && e.message || e).slice(0, 200)); } catch { }
    try { settleMenuCard(taskId, CARD_RESOLVED); } catch { }
  }
}

/* ------------------------------------------------------------------ *
 * /queue 排队队列可点卡片：列出 / 删除 / 修改 / 转向（可见 + 可改删）
 * 读：ctx.sessionController.state({sessionId}).queue = [{id,placement,rpcId,content}]
 * 改删：ctx.sessionController.updateQueue({sessionId,itemId,action})
 * ------------------------------------------------------------------ */
const QLIST_CARDS = new Map(); // taskId -> {sid, items:[{shortId,fullId,placement,summary}], chat, expiresAt}
function purgeQueueCards() {
  const now = Date.now();
  for (const [id, e] of QLIST_CARDS) if (e.expiresAt <= now) QLIST_CARDS.delete(id);
}
/** 把排队项的 content（内容块数组）拼成一行摘要。 */
function queueItemSummary(content, max = 60) {
  let text = '';
  try {
    if (Array.isArray(content)) {
      text = content.map((b) => (b && (b.text || b.content) ? String(b.text || b.content) : '')).filter(Boolean).join(' ');
    } else if (content && typeof content === 'object') {
      text = String(content.text || content.content || '');
    } else if (typeof content === 'string') {
      text = content;
    }
  } catch { text = ''; }
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max) + '…' : (text || '（无文本）');
}
/** 从 state().queue 读队列；冷会话 queue:null → 返回 []。
 *  [排队治理 E / 2026-12-19] 异常不再静默吞：写 journal 让「为什么读到空」可追。
 *  api 可选；有则记录 wecom.queue.readError。 */
async function readSessionQueue(ctx, sid, api) {
  try {
    const ctrl = ctx && ctx.sessionController;
    if (!ctrl || typeof ctrl.state !== 'function') {
      try { api && api.journal && api.journal.write({ event: 'wecom.queue.readError', sid, reason: 'no-controller' }); } catch { }
      return [];
    }
    // [修复 2026-12-19] state(request, signal) 两个参数都必需，和 page/prompt 同一个坑：
    //   少带 signal -> 底层 signal.throwIfAborted() -> "reading 'throwIfAborted'"
    //   -> 队列读空 -> 拿不到 itemId -> 删除/改内容/提交(steer) 全废。
    const ctl = new AbortController();
    const state = await ctrl.state({ sessionId: sid }, ctl.signal);
    const q = state && state.queue;
    return Array.isArray(q) ? q : [];
  } catch (e) {
    try { api && api.journal && api.journal.write({ event: 'wecom.queue.readError', sid, error: String(e && e.message || e) }); } catch { }
    return [];
  }
}

/** 从入站帧提取用户原始文本（text / voice / file / image）。 */
function frameUserText(frame, max = 60) {
  let t = '';
  try {
    const b = frame && frame.body || {};
    const mt = b.msgtype;
    if (mt === 'text' || !mt) t = String((b.text && (b.text.content || b.text.text)) || '');
    else if (mt === 'voice') t = '[语音] ' + String((b.voice && (b.voice.content || b.voice.text)) || '');
    else if (mt === 'file') t = '[文件] ' + String((b.file && (b.file.filename || b.file.name)) || '');
    else if (mt === 'image') t = '[图片]';
  } catch { t = ''; }
  t = t.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : (t || '（非文本内容）');
}

/** [排队治理 E] 读 bot 自己的排队账本 hub.queueFrames[sid]（ack 时缓存的入站帧）。
 *  返回 [{n, summary, at}]；这些项没有官方 id，不能在卡片里 rm/edit/steer。 */
function readBotQueueLedger(hub, sid) {
  const qf = hub && hub.queueFrames && hub.queueFrames.get(sid);
  if (!Array.isArray(qf) || !qf.length) return [];
  return qf.slice(0, 8).map((it, i) => ({
    n: i + 1,
    summary: frameUserText(it && it.frame),
    at: (it && it.at) || 0,
  }));
}

const QLIST_ACTIONS = ['rm', 'edit', 'steer']; // @q 操作框 option_id 1/2/3
/** 生成并推送一张「排队队列」双下拉卡：框1=选消息，框2=选操作，点「执行」。
 *  用下拉而非按钮，规避企微 button_interaction 每卡 6 按钮上限；一框最多 8 条排队消息。 */
async function sendQueueBoard(hub, sid, chat, round, note, message) {
  const api = hub.api;
  // replyBase 底层要 message.frame.headers(req_id)：文字命令带来真实 message 时可用；
  // 卡片事件回调只有 {body:{chatid}} 没有 headers，直接 replyBase 会抛
  // "Cannot read properties of undefined (reading 'headers')" 让回执静默丢失。
  // safeReply 已内建「有 req_id 才用 replyBase，否则/失败降级独立 markdown」。
  const notice = (t) => safeReply(api, message, round, chat, t);
  const items = await readSessionQueue(api.ctx, sid, api);
  if (!items.length) {
    // [排队治理 E / 2026-12-19] 官方队列为空时，回退读 bot 自己的排队账本。
    // 根因：ack 的「已排队」来自 sessionBusy()+queueFrames，/queue 读 state().queue，
    // 两套账不一致 → 明明回执说排队了，/queue 却说没有。这里以 bot 账本兜底，
    // 让用户看到「bot 认为在排队」的消息（无官方 id，不能删除/改内容，只展示）。
    try { api.journal.write({ event: 'wecom.queue.board', sid, official: 0, fallback: true }); } catch { }
    const botQ = readBotQueueLedger(hub, sid);
    if (botQ.length) {
      const lines = botQ.map((x) => `${x.n}. ${x.summary}`);
      await notice(
        '⏳ 官方队列暂无排队项，但 bot 记录有以下「已排队、等待前一轮结束」的消息：\n'
        + lines.join('\n')
        + '\n（这些由 bot 暂存，轮到后自动开始；无 DSH 队列 id，暂不支持删除/改内容。）'
      );
      return null;
    }
    await notice('📭 该会话当前没有排队消息。');
    return null;
  }
  purgeQueueCards();
  const taskId = `qlist_${randomUUID()}`;
  const snapshot = [];
  const itemOptions = [{ id: '0', text: '不修改' }];
  items.slice(0, 8).forEach((it, i) => {
    const fullId = String((it && it.id) || '');
    if (!fullId) return;
    const n = snapshot.length + 1;
    const summary = queueItemSummary(it && it.content);
    const placement = (it && it.placement) || 'queued';
    snapshot.push({ n, shortId: fullId.slice(0, 8), fullId, placement, summary });
    itemOptions.push({ id: String(n), text: `${n}. ${summary}`.slice(0, 60) });
  });
  if (!snapshot.length) {
    await notice('📭 排队消息缺少可操作 id，请稍后重试。');
    return null;
  }
  const lines = snapshot.map((s) => `${s.n}. [${s.placement}] ${s.summary}  （id ${s.shortId}）`);
  const desc = [
    note ? `ℹ️ ${note}` : '',
    ...lines,
    '框1选消息、框2选操作（删除/改内容/转引导），点「执行」。',
  ].filter(Boolean).join('\n').slice(0, 500);
  const card = {
    card_type: 'multiple_interaction',
    task_id: taskId,
    main_title: { title: `📋 排队队列（${snapshot.length}）`, desc },
    select_list: [
      { question_key: 'qitem', title: '① 选择消息', selected_id: '0', option_list: itemOptions },
      { question_key: 'qact', title: '② 选择操作', selected_id: '0', option_list: [
        { id: '0', text: '不修改' },
        { id: '1', text: '🗑️ 删除' },
        { id: '2', text: '✏️ 改内容' },
        { id: '3', text: '⚡ 转即时引导' },
      ] },
    ],
    submit_button: { text: '执行', key: '@q:apply' },
    button_list: [{ text: '🔄 刷新', key: '@q:refresh', style: 1 }, { text: '不修改', key: '@dd:keep', style: 2 }],
  };
  QLIST_CARDS.set(taskId, { sid, items: snapshot, chat, expiresAt: Date.now() + MENU_CARD_TTL_MS });
  issueMenuCard(taskId, chat, 'queue-list');
  await api.client.sendMessage(chat, { msgtype: 'template_card', template_card: card });
  return taskId;
}

/** 读取排队卡两个下拉框的选择：返回 {item(1-based), act('rm'|'edit'|'steer')} 或 null。 */
function readQueueBoardChoices(cardEv) {
  const items = cardEv && cardEv.selected_items;
  let list = items && (Array.isArray(items) ? items : items.selected_item || items.selected_id || items.selected_ids || items);
  if (list && !Array.isArray(list)) list = [list];
  const entries = Array.isArray(list) ? list : [];
  const byKey = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = entry.option_ids && entry.option_ids.option_id;
    const first = Array.isArray(raw) ? raw[0] : raw;
    const n = parseInt(first, 10);
    if (Number.isFinite(n)) byKey.set(entry.question_key, n);
  }
  const item = byKey.get('qitem') || 0;
  const actN = byKey.get('qact') || 0;
  const act = actN >= 1 && actN <= QLIST_ACTIONS.length ? QLIST_ACTIONS[actN - 1] : '';
  return item >= 1 && act ? { item, act } : null;
}

/** 执行排队卡的选择：refresh 重发卡；apply 按 消息×操作 调 updateQueue。
 *  edit 走两段式：记 hub.pendingQueueEdit[chat]，等下一条文字作为新内容。 */
async function handleQueueBoardAction(hub, frame, taskId, key, cardEv) {
  const api = hub.api;
  const body = frame && frame.body || {};
  const chat = body.chatid || (body.from && body.from.userid);
  const ctrl = api.ctx && api.ctx.sessionController;
  const reply = (t) => { if (!chat) return Promise.resolve(); const p = api.client.sendMessage(chat, { msgtype: 'markdown', markdown: { content: t } }); return p && p.then ? p.then(() => {}, () => {}) : Promise.resolve(); };

  const entry = QLIST_CARDS.get(taskId);
  if (!entry) { await reply('⚠️ 排队卡已过期，请重新发 /queue。'); return; }
  const sid = entry.sid;

  if (key === '@q:refresh') {
    releaseMenuClaim(taskId);
    QLIST_CARDS.delete(taskId);
    await sendQueueBoard(hub, sid, chat, null, '已刷新');
    return;
  }

  const sel = readQueueBoardChoices(cardEv);
  if (!sel) {
    releaseMenuClaim(taskId);
    await sendQueueBoard(hub, sid, chat, null, '未选择消息或操作，已重新列出');
    return;
  }
  const target = entry.items[sel.item - 1];
  if (!target) { await reply('⚠️ 选中的消息已不在队列，请刷新。'); settleMenuCard(taskId, CARD_RESOLVED); return; }

  try {
    if (sel.act === 'edit') {
      hub.pendingQueueEdit.set(chat, { sid, itemId: target.fullId, at: Date.now(), taskId });
      await reply(`✏️ 已选「${target.n}. ${target.summary}」。请直接发送新内容（60 秒内），我将替换该排队消息。`);
    } else {
      // 官方 QueueAction.kind 是 'edit' | 'remove' | 'steer'，删除要用 'remove'（不是 'rm'）。
      const action = { kind: sel.act === 'rm' ? 'remove' : sel.act };
      if (typeof ctrl.updateQueue === 'function') {
        await ctrl.updateQueue({ sessionId: sid, itemId: target.fullId, action });
      } else {
        throw new Error('当前部署不支持修改排队消息（updateQueue 不可用）');
      }
      const verb = sel.act === 'rm' ? '已删除' : '已转为即时引导';
      try { api.journal.write({ event: 'wecom.queue.action', sid, itemId: target.shortId, action: sel.act }); } catch { }
      await reply(`✅ ${verb}：${target.n}. ${target.summary}`);
    }
  } catch (e) {
    await reply('⚠️ 操作失败：' + String(e && e.message || e).slice(0, 200));
  }
  try {
    settleMenuCard(taskId, CARD_RESOLVED);
    const card = { card_type: 'button_interaction', main_title: { title: '✅ 已处理', desc: `${target.n}. ${target.summary}` }, task_id: taskId, button_list: [{ text: '已完成', key: '@dd:keep', style: 2 }] };
    await respondCard(api, frame, card);
  } catch { }
  if (sel.act !== 'edit') {
    QLIST_CARDS.delete(taskId);
    // [排队治理 2026-12-19] 不再重发整张看板卡：每次操作后重发会让会话里
    // 越堆越多卡片（用户反馈"一直弹 queue 窗口"）。简短确认已由上面 reply()
    // 就地给出（✅ 已删除/已转为即时引导），原卡也已 respondCard 就地更新为「已处理」。
  }
}

/** 消费「改内容」两段式的下一条文字：非命令、60 秒内、有 pending 才接管。返回 true=已消费。 */
async function consumeQueueEdit(hub, message, round, content) {
  const api = hub.api;
  const chat = message.chat;
  const pending = hub.pendingQueueEdit.get(chat);
  if (!pending || Date.now() - pending.at > 60 * 1000) {
    if (pending) hub.pendingQueueEdit.delete(chat);
    return false;
  }
  hub.pendingQueueEdit.delete(chat);
  const trimmed = String(content || '').trim();
  if (!trimmed || trimmed.startsWith('/')) {
    await api.replyBase(message, round, '⚠️ 新内容需为非空文字（不能是命令），已取消修改。');
    return true;
  }
  const ctrl = api.ctx && api.ctx.sessionController;
  try {
    if (!ctrl || typeof ctrl.updateQueue !== 'function') throw new Error('updateQueue 不可用');
    await ctrl.updateQueue({ sessionId: pending.sid, itemId: pending.itemId, action: { kind: 'edit', content: [{ type: 'text', text: trimmed }] } });
    try { api.journal.write({ event: 'wecom.queue.action', sid: pending.sid, itemId: String(pending.itemId).slice(0, 8), action: 'edit' }); } catch { }
    await api.replyBase(message, round, '✅ 排队消息内容已更新。');
    if (pending.taskId) {
      try {
        settleMenuCard(pending.taskId, CARD_RESOLVED);
        QLIST_CARDS.delete(pending.taskId);
        // [排队治理 2026-12-19] 同上：改内容后只保留上面的 replyBase 简短确认，
        // 不再重发整张看板卡，避免每次操作叠一张新卡。
      } catch { }
    }
  } catch (e) {
    await api.replyBase(message, round, '⚠️ 修改失败：' + String(e && e.message || e).slice(0, 200));
  }
  return true;
}

// 序号快照的稳定 state（模块级对象，跨 bridge 重建保持不变）。
const MENU_SNAPSHOT_STATE = {};
// 智能选项卡：taskId -> 该卡当前页的选项数组（用于把选中序号映射回实体）。
const SMART_CARD_OPTIONS = new Map();
const SMART_CARD_TTL_MS = 15 * 60 * 1000;
function saveSmartOptions(taskId, options, page = 0) {
  const now = Date.now();
  for (const [id, e] of SMART_CARD_OPTIONS) if (e.expiresAt <= now) SMART_CARD_OPTIONS.delete(id);
  SMART_CARD_OPTIONS.set(String(taskId), { options, page, expiresAt: now + SMART_CARD_TTL_MS });
}
function loadSmartOptions(taskId) {
  const e = SMART_CARD_OPTIONS.get(String(taskId));
  if (!e) return null;
  if (e.expiresAt <= Date.now()) { SMART_CARD_OPTIONS.delete(String(taskId)); return null; }
  return e;
}

// 把「回复序号」解析成菜单命令；命中返回命令字符串，否则返回 undefined。
// 仅当内容是单个 1..N 的整数时生效，避免误吞正常数字输入。
// 关键：只有该 chat 最近真的出过「文本编号菜单」（15 分钟内）才认序号，快照不存在/过期时
// 一律返回 undefined；绝不可 fallback 到全量命令目录，否则用户回答任何带数字的选择题
// （如「我选 2」）都会被吞成 /model 等命令（2026-12-05 实测坑）。
function menuPickByNumber(content, chat) {
  const m = String(content || '').trim().match(/^(\d{1,2})$/);
  if (!m) return undefined;
  const n = parseInt(m[1], 10);
  const cmds = chat ? loadListSnapshot(MENU_SNAPSHOT_STATE, String(chat)) : null;
  if (Array.isArray(cmds) && n >= 1 && n <= cmds.length) return cmds[n - 1];
  return undefined;
}

// 智能选项卡：选项多于按钮位时用企业微信原生 select_list 承载选项，
// 每页 6 项、带「上一页/下一页/应用」导航，避免硬截断看不到后面的选项。
// 注意：企微 template_card 的 select_list 单组 option_list 有数量上限（约 6 项），
// 超过会报 42037 Template_Card option_list Invalid Size，故每页不能超过 6。
// key 语义：@smart:prev / @smart:next / @smart:apply（选中项从 card event 的 selected_items 读）。
const SMART_PAGE_SIZE = 6;
function smartModelCard(taskId, page, allSelections, currentSel) {
  const pages = Math.max(1, Math.ceil(allSelections.length / SMART_PAGE_SIZE));
  const p = Math.min(Math.max(0, page), pages - 1);
  const visible = allSelections.slice(p * SMART_PAGE_SIZE, p * SMART_PAGE_SIZE + SMART_PAGE_SIZE);
  const optionList = visible.map((s, i) => ({
    id: String(i),
    text: String(s.model || s.label || ('选项' + (p * SMART_PAGE_SIZE + i + 1))).slice(0, 60),
  }));
  const buttons = [{ text: '应用选择', key: '@smart:apply', style: 1 }];
  if (p > 0) buttons.push({ text: '上一页', key: '@smart:prev', style: 2 });
  if (p + 1 < pages) buttons.push({ text: '下一页', key: '@smart:next', style: 2 });
  buttons.push({ text: '返回菜单', key: '@smart:back', style: 2 });
  return {
    card: {
      // 必须用 button_interaction：它同时支持 button_selection（下拉）+ button_list（按钮）。
      // 原来用 multiple_interaction 并把翻页按钮塞进 button_list——但该类型根本没有 button_list
      // 字段，企微静默丢弃，只渲染 submit_button「应用选择」，所以 /model 永远只显示一页、翻不了页。
      card_type: 'button_interaction',
      task_id: taskId,
      main_title: { title: '🧠 选择模型', desc: `第 ${p + 1}/${pages} 页 · 下拉选中后点「应用选择」` },
      button_selection: {
        question_key: 'model_choice', title: '模型', selected_id: '0', option_list: optionList,
      },
      button_list: buttons,
    },
    page: p,
    visible,
  };
}

// 卡片点击事件里的选中项 → 选项序号。兼容多种 SDK 回传形态。
function readSmartSelection(cardEv) {
  const items = cardEv && (cardEv.selected_items || (cardEv.selected_item && { selected_item: cardEv.selected_item }));
  let list = items && (items.selected_item || items.selected_id || items.selected_ids || items);
  if (list && !Array.isArray(list)) list = [list];
  const first = Array.isArray(list) ? list[0] : null;
  const raw = first && (first.option_ids ? (first.option_ids.option_id || first.option_ids) : (first.option_id ?? first.id ?? first));
  const arr = Array.isArray(raw) ? raw : [raw];
  const n = parseInt(arr[0], 10);
  return Number.isFinite(n) ? n : 0;
}

// 应用智能选项卡里选中的模型：选中序号 → 存快照里的模型实体。
async function applySmartModel(hub, frame, taskId, sel, chosenIndex) {
  const api = hub.api;
  const body = frame && frame.body;
  const chat = body && (body.chatid || (body.from && body.from.userid));
  const reply = (t) => { const p = api.client.sendMessage(chat, { msgtype: 'markdown', markdown: { content: t } }); return p && p.then ? p.then(() => {}, () => {}) : Promise.resolve(); };
  try {
    if (!sel || !Array.isArray(sel.options)) { await reply('⚠️ 选项卡已过期，请重新发 /menu。'); return; }
    const options = sel.options;
    const idx = sel.page * SMART_PAGE_SIZE + (chosenIndex || 0);
    const picked = options[idx];
    if (!picked) { await reply('⚠️ 未读到有效选择，请重试。'); return; }
    const a = buildCommandApi(hub, api);
    const sid = await a.currentTarget({ chat, chatType: 'single', user: (body && body.from && body.from.userid) || chat }).then(t => t && t.sessionId).catch(() => '');
    if (!sid) { await reply('⚠️ 无法切换：读不到当前会话。'); return; }
    await a.selectModel(sid, { provider: picked.provider, model: picked.model });
    settleMenuCard(taskId, CARD_RESOLVED);
    await reply('✅ 模型已切换：' + picked.provider + '/' + picked.model + '\n下一条消息生效。');
  } catch (e) {
    await reply('⚠️ 切换失败：' + String(e && e.message || e).slice(0, 200));
  }
}

// 给「返回菜单」用的极简 message/round 桩（sendMenuCard 只用到 chat 与 replyBase）。
function messageStub(chat) {
  return { chat, chatType: 'single', user: chat };
}

/* ================= 通用「下拉选择卡」 =================
 * 需求：固定的几个选项的命令，只发命令名就推一张原生下拉卡，点选即执行，
 * 每张卡都带「不修改 / 保持当前」出口（点它只回执，不改动任何东西）。
 * 卡片 task_id 用 menu_dd_ 前缀，复用现有菜单卡的 claim/ack/settle 状态机。 */
const DROPDOWN_CARDS = new Map();       // taskId -> { options, chat, apply, kind, expiresAt }
const DROPDOWN_TTL_MS = 10 * 60 * 1000;
// 选项 id 必须是「数字字符串」（=options 数组下标）：企微 card event 回传的是 option_id，
// readSmartSelection 会把 parseInt(option_id) 当下标。第 0 项固定为「不修改」。

function purgeDropdowns() {
  const now = Date.now();
  for (const [id, e] of DROPDOWN_CARDS) if (e.expiresAt <= now) DROPDOWN_CARDS.delete(id);
}
function ddTaskId() {
  return 'menu_dd_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/** 发一张下拉卡。opts = {kind, title, desc, question, options:[{text,...业务字段}],
 *  currentIndex(可选, 原始 options 的下标), apply: async(sel)=>回复文本 }。
 *  第一项固定为「不修改 / 保持当前」，默认选中它（安全默认：不点=不改动）。 */
async function sendDropdownCard(hub, message, opts) {
  const api = hub.api;
  const chat = message && message.chat;
  if (!chat) return false;
  try {
    purgeDropdowns();
    const taskId = ddTaskId();
    const options = [{ id: '0', text: '不修改 / 保持当前' }]
      .concat((opts.options || []).map((o, i) => Object.assign({}, o, { id: String(i + 1) })));
    const selected = Number.isInteger(opts.currentIndex) ? String(opts.currentIndex + 1) : '0';
    const card = {
      card_type: 'multiple_interaction',
      task_id: taskId,
      main_title: {
        title: opts.title || '请选择',
        desc: opts.desc || '下拉选择后点「应用」；选「不修改」直接退出',
      },
      select_list: [{
        question_key: 'dd_choice',
        title: opts.question || '选项',
        selected_id: selected,
        option_list: options.map((o) => ({ id: String(o.id), text: String(o.text).slice(0, 60) })),
      }],
      submit_button: { text: '应用', key: '@dd:apply' },
      button_list: [{ text: '不修改', key: '@dd:keep', style: 2 }],
    };
    DROPDOWN_CARDS.set(taskId, {
      options, chat, kind: opts.kind || '', apply: opts.apply,
      expiresAt: Date.now() + DROPDOWN_TTL_MS,
    });
    issueMenuCard(taskId, chat, 'dropdown:' + (opts.kind || ''));
    await api.client.sendMessage(chat, { msgtype: 'template_card', template_card: card });
    return true;
  } catch (e) {
    try { api.journal.write({ event: 'wecom.dropdown.send', level: 'warn', error: String(e && e.message || e) }); } catch { }
    return false;
  }
}

/** 通用「不修改」回执：任何带 @dd:keep 按钮的卡都能用，不依赖下拉快照。 */
async function handleKeepChoice(hub, frame, taskId) {
  const api = hub.api;
  const body = frame && frame.body;
  const chat = body && (body.chatid || (body.from && body.from.userid));
  const reply = (t) => { if (!chat) return Promise.resolve(); const p = api.client.sendMessage(chat, { msgtype: 'markdown', markdown: { content: t } }); return p && p.then ? p.then(() => {}, () => {}) : Promise.resolve(); };
  await reply('↩️ 未做任何修改，保持原样。');
  try {
    if (taskId) settleMenuCard(taskId, CARD_RESOLVED);
    const card = { card_type: 'button_interaction', main_title: { title: '↩️ 未修改', desc: '已保持原样' }, task_id: taskId || '', button_list: [{ text: '已完成', key: '@dd:keep', style: 2 }] };
    await respondCard(api, frame, card);
  } catch { }
}

/** 应用下拉卡选中的项；选到「不修改」或读不到卡都只回执、不改动。 */
async function applyDropdown(hub, frame, taskId, cardEv) {
  const api = hub.api;
  const body = frame && frame.body;
  const chat = body && (body.chatid || (body.from && body.from.userid));
  const reply = (t) => { if (!chat) return Promise.resolve(); const p = api.client.sendMessage(chat, { msgtype: 'markdown', markdown: { content: t } }); return p && p.then ? p.then(() => {}, () => {}) : Promise.resolve(); };
  const entry = DROPDOWN_CARDS.get(taskId);
  if (!entry) {
    await reply('⚠️ 选项卡已过期，请重新发送命令。');
    try { settleMenuCard(taskId, CARD_RESOLVED); } catch { }
    return;
  }
  DROPDOWN_CARDS.delete(taskId);
  try {
    const chosen = readSmartSelection(cardEv || (body && body.event && body.event.template_card_event) || {});
    const sel = entry.options[chosen];
    if (!sel || sel.id === '0') { await handleKeepChoice(hub, frame, taskId); return; }
    const result = await entry.apply(sel, frame);
    // 卡即结果：把执行结果折进卡片 desc，不再单独发 markdown 文字（避免「卡+文字」重复）。
    // 卡片必须带至少一个按钮，否则企微回 40016 invalid button size。
    const text = typeof result === 'string' ? result : '';
    try {
      settleMenuCard(taskId, CARD_RESOLVED);
      const desc = String(text || (sel && sel.text) || '已完成').replace(/\s*\n\s*/g, ' ').slice(0, 60);
      const card = { card_type: 'button_interaction', main_title: { title: '✅ 已执行', desc }, task_id: taskId, button_list: [{ text: '已完成', key: '@dd:keep', style: 2 }] };
      await respondCard(api, frame, card);
    } catch { }
  } catch (e) {
    try { await reply('⚠️ 执行失败：' + String(e && e.message || e).slice(0, 200)); } catch { }
    try { settleMenuCard(taskId, CARD_RESOLVED); } catch { }
  }
}

/** 列出当前管理员 workspace 下的会话（/sessions 同规则，最多 limit 个），供会话类下拉卡用。 */
async function listSessionChoices(hub, message, limit = 30) {
  const api = hub.api;
  const out = [];
  const seen = new Set();
  const add = async (sid) => {
    if (!sid || seen.has(sid)) return;
    seen.add(sid);
    let title = '';
    try {
      const info = await api.directory.describe(sid);
      title = info && typeof info === 'object' ? (info.title || '') : (typeof info === 'string' ? info : '');
    } catch { }
    out.push({ id: sid, title: (title && !title.startsWith('wecom-bot-')) ? title : String(sid).slice(0, 12) });
  };
  try {
    const directory = api.directory;
    if (directory && typeof directory.groups === 'function') {
      let scopePath = '';
      try {
        const store = api.router && api.router.store;
        if (store && typeof store.adminWorkspace === 'function') scopePath = store.adminWorkspace(message.user) || '';
      } catch { }
      const groups = await directory.groups(scopePath ? { workspacePath: scopePath } : undefined);
      for (const g of groups || []) {
        for (const s of (g && g.sessions) || []) { if (out.length >= limit) break; await add(s && s.sessionId); }
        if (out.length >= limit) break;
      }
    }
  } catch { }
  if (!out.length) {
    try {
      const r = await api.ctx.sessionController.list({}, undefined);
      for (const it of ((r && r.items) || []).slice(0, limit)) await add(it && (it.sessionId || it.id));
    } catch { }
  }
  return out;
}

/** 无参固定选项命令 → 下拉卡。命中并已弹卡返回 true；带参数/无选项/非管理员返回 false 交回原命令。 */
async function maybeDropdown(hub, message, round) {
  const api = hub.api;
  const content = String((message && message.text) || '');
  const m = /^\/([A-Za-z]+)\s*$/.exec(content.trim()); // 只拦截「光秃秃一个命令名」
  if (!m) return false;
  const name = m[1].toLowerCase();
  const CAN_DROPDOWN = new Set(['model', 'variant', 'permission', 'plan', 'preset', 'subscribe', 'say', 'use', 'mode']);
  if (!CAN_DROPDOWN.has(name)) return false;
  try { if (!api.getPolicy().isAdmin(message.user)) return false; } catch { return false; }

  const a = buildCommandApi(hub, api);
  const sid = await a.currentTarget(message).then(t => t && t.sessionId).catch(() => '');
  let opts = null;

  if (name === 'model') {
    let catalog;
    try { catalog = await a.models(); } catch { return false; }
    const all = selectionsOf(catalog);
    if (!all.length) return false;
    const current = sid ? await a.currentSelection(sid).catch(() => undefined) : undefined;
    const options = all.map((s) => {
      const cur = current && s.provider === current.provider && s.model === current.model;
      return {
        text: (cur ? '✅ ' : '') + s.model + ' · ' + (s.providerName || s.provider)
          + (s.efforts && s.efforts.length ? ' [' + s.efforts.join('/') + ']' : ''),
        provider: s.provider, model: s.model, efforts: s.efforts || [], defaultEffort: s.defaultEffort,
      };
    });
    const currentIndex = current ? all.findIndex(s => s.provider === current.provider && s.model === current.model) : -1;
    // 模型目录动辄十几项，一次塞进一个 select_list 会触发企微 42037
    // （option_list Invalid Size）。走与 /menu 子菜单相同的分页智能卡，每页 ≤6 项。
    if (all.length > SMART_PAGE_SIZE) {
      const cardId = menuTaskId();
      // 2026-12-05：不再按「当前模型所在页」定位，每次 /model 都从第 1 页开始，
      // 否则一打开就是第 2/3 页，用户以为只显示第二页。翻页用「下一页」按钮。
      const page = 0;
      const built = smartModelCard(cardId, page, all, current);
      saveSmartOptions(cardId, all, built.page);
      issueMenuCard(cardId, message.chat, 'model-smart');
      await api.client.sendMessage(message.chat, { msgtype: 'template_card', template_card: built.card });
      // 智能卡由 @smart:* 键自行处理，这里已消费掉 /model，返回 true 阻止文字兜底。
      return true;
    }
    opts = {
      kind: 'model', title: '🧠 选择模型', desc: '下拉选模型后点「应用」，下一条消息生效',
      question: '模型', options,
      currentIndex: currentIndex >= 0 ? currentIndex : undefined,
      apply: async (sel) => {
        if (!sid) return '⚠️ 读不到当前会话，未能切换。';
        let effort = '';
        if (sel.efforts && sel.efforts.length) {
          effort = (sel.defaultEffort && sel.efforts.indexOf(sel.defaultEffort) >= 0) ? sel.defaultEffort : sel.efforts[0];
        }
        await a.selectModel(sid, { provider: sel.provider, model: sel.model, ...(effort ? { reasoningEffort: effort } : {}) });
        return '✅ 模型已切换：' + sel.provider + '/' + sel.model + (effort ? ' / ' + effort : '') + '\n下一条消息生效。';
      },
    };
  } else if (name === 'variant') {
    if (!sid) return false;
    let catalog;
    try { catalog = await a.models(); } catch { return false; }
    const all = selectionsOf(catalog);
    const current = await a.currentSelection(sid).catch(() => undefined);
    if (!current) return false;
    const me = all.find(s => s.provider === current.provider && s.model === current.model);
    const efforts = (me && me.efforts) || [];
    if (!efforts.length) return false;
    const options = efforts.map(e => ({ text: (e === current.reasoningEffort ? '✅ ' : '') + e, effort: e }));
    opts = {
      kind: 'variant', title: '🎚️ 思考强度', desc: '下拉选强度后点「应用」，下一条消息生效',
      question: '强度', options,
      currentIndex: efforts.indexOf(current.reasoningEffort) >= 0 ? efforts.indexOf(current.reasoningEffort) : undefined,
      apply: async (sel) => {
        await a.selectModel(sid, { provider: current.provider, model: current.model, reasoningEffort: sel.effort });
        return '✅ 思考强度已切换：' + sel.effort + '\n下一条消息生效。';
      },
    };
  } else if (name === 'permission') {
    const svc = a.getService('permissionPresets');
    if (!svc || typeof svc.set !== 'function') return false;
    let modes = [];
    try { modes = (svc.catalog().options || []).map(o => o.value); } catch { }
    if (!modes.length) return false;
    opts = {
      kind: 'permission', title: '🛡️ 执行权限', desc: '下拉选权限后点「应用」，下一次受限工具调用生效',
      question: '权限', options: modes.map(m => ({ text: m, mode: m })),
      apply: async (sel) => {
        const session = await a.liveSession(sid);
        if (!session) return '⚠️ 找不到会话运行状态，稍后重试。';
        await svc.set(session, sel.mode);
        return '✅ 执行权限已切换：' + sel.mode + '\n下一次受限工具调用生效。';
      },
    };
  } else if (name === 'plan') {
    opts = {
      kind: 'plan', title: '📋 Plan 模式', desc: '下拉选后点「应用」',
      question: '模式',
      options: [
        { text: '进入 plan 模式（只规划、不改文件）', on: true },
        { text: '退出 plan 模式（恢复正常执行）', on: false },
      ],
      apply: async (sel) => {
        const resolved = await a.resolveAgent(sid);
        if (!resolved || resolved.agent === undefined) return '⚠️ 找不到活动 Agent。';
        a.getService('planMode').set(resolved.agent, sel.on);
        return sel.on ? '📋 已进入 plan 模式，我只做规划、不改文件。' : '▶️ 已退出 plan 模式。';
      },
    };
  } else if (name === 'preset') {
    const p = await a.presets().catch(() => ({ items: [] }));
    if (!p.items || !p.items.length) return false;
    const group = a.currentGroup(message);
    const current = (group && group.preset) || p.defaultId || '';
    const options = p.items.map(it => ({
      text: (it.isDefault ? '🌟 ' : '') + it.label + (it.broken ? '（不可用）' : ''),
      presetId: it.id,
    }));
    options.push({ text: '清除预设（恢复默认）', presetId: '' });
    const currentIndex = options.findIndex(o => o.presetId === current);
    opts = {
      kind: 'preset', title: '🧩 Agent 预设', desc: '下拉选预设后点「应用」（新会话生效）',
      question: '预设', options,
      currentIndex: currentIndex >= 0 ? currentIndex : undefined,
      apply: async (sel) => {
        await a.setGroupPreset(message, sel.presetId);
        return '✅ Agent 预设已设为：' + (sel.presetId || '默认') + '\n新会话生效。';
      },
    };
  } else if (name === 'mode') {
    const cur = getQueueMode(message.chat);
    const modes = ['ask', 'enqueue', 'jump'];
    const options = modes.map(x => ({ text: (cur === x ? '✅ ' : '') + QUEUE_MODE_LABEL[x], mode: x }));
    opts = {
      kind: 'mode', title: '⚙️ 当前会话忙时模式', desc: '下拉选后点「应用」（本会话独立，重启后保留）',
      question: '模式', options,
      currentIndex: modes.indexOf(cur) >= 0 ? modes.indexOf(cur) : undefined,
      apply: async (sel) => {
        setQueueMode(message.chat, sel.mode);
        return '✅ 当前会话忙时模式：**' + QUEUE_MODE_LABEL[sel.mode] + '**';
      },
    };
  } else if (name === 'subscribe' || name === 'say' || name === 'use') {
    const choices = await listSessionChoices(hub, message);
    if (!choices.length) return false;
    if (name === 'say') {
      const fav = a.favorites(message.chat) || [];
      const favMap = new Map(fav.map(x => [x.id, x]));
      const options = fav.length
        ? fav.map((it) => ({ text: '💬 ' + (it.label || String(it.id).slice(0, 12)), sid: it.id }))
        : choices.map(c => ({ text: c.title + ' · ' + String(c.id).slice(0, 8), sid: c.id }));
      opts = {
        kind: 'say', title: '✉️ /say 目标会话', desc: '下拉选会话→点「应用」→再发一条消息即可投进去',
        question: '会话', options,
        apply: async (sel) => {
          hub.pendingSay = hub.pendingSay || {};
          hub.pendingSay[message.chat] = { sid: sel.sid, at: Date.now() };
          return '✅ 目标会话：**' + String(sel.text).replace(/^💬\s*/, '') + '**\n请直接发送要发给它的内容（60 秒内）。';
        },
      };
    } else if (name === 'use') {
      const options = choices.map(c => ({ text: c.title + ' · ' + String(c.id).slice(0, 8), sid: c.id }));
      opts = {
        kind: 'use', title: '🔀 切换到会话', desc: '下拉选会话后点「应用」，后续消息发到该会话',
        question: '会话', options,
        apply: async (sel) => {
          if (!api.selection || typeof api.selection.set !== 'function') return '⚠️ 当前版本不支持会话切换。';
          api.selection.set(message.chat, message.user, sel.sid);
          return '✅ 已切换到会话：' + String(sel.text).slice(0, 60);
        },
      };
    } else {
      // subscribe：已订阅的给「取消订阅」，其余给「订阅」
      const fav = a.favorites(message.chat) || [];
      const favIds = new Set(fav.map(x => x.id));
      const options = [];
      for (const it of fav) options.push({ text: '➖ 取消订阅 · ' + (it.label || String(it.id).slice(0, 12)), sid: it.id, remove: true });
      for (const c of choices) if (!favIds.has(c.id)) options.push({ text: '➕ 订阅 · ' + c.title + ' · ' + String(c.id).slice(0, 8), sid: c.id, label: c.title });
      if (!options.length) return false;
      opts = {
        kind: 'subscribe', title: '🔗 会话订阅', desc: '下拉选会话后点「应用」完成订阅/取消',
        question: '会话', options,
        apply: async (sel) => {
          if (sel.remove) { await a.favoriteRemove(message.chat, sel.sid); return '✅ 已取消订阅：' + String(sel.text).replace(/^➖\s*/, ''); }
          const r = await a.favoriteAdd(message.chat, sel.sid, sel.label || '');
          return r && r.ok ? '✅ 已订阅：' + (sel.label || String(sel.sid).slice(0, 12)) : '⚠️ 订阅失败（可能已达上限）。';
        },
      };
    }
  }

  if (!opts) return false;
  const ok = await sendDropdownCard(hub, message, opts);
  // 只有真实入站消息帧的 round（带 init）才能交给官方 tracker complete。
  // 菜单/卡片路径传进来的是 {id,chat} 桩 round（dispatchMenuTap:2309），没有 init；
  // 直接 complete 会在官方 rounds.js emit() 读 round.init.chatId 时抛 TypeError，
  // 异常冒泡到 dispatchMenuTap:2318 的 catch 被误判成「弹卡失败」→ 继续走
  // cmdModel 文字列表 → 用户同时收到「下拉卡 + 文本」（2026-11-19 实锤）。
  if (ok && round && round.init && api.rounds) {
    try { api.rounds.complete(round, 'command'); } catch { }
  }
  return ok;
}

// 子菜单卡片：点 /menu 里的「模型 / 强度」后继续推卡片，而不是回退成文字列表。
// which = 'model' | 'variant'；从 sessionController 拉目录渲染成按钮，点按即 selectModel。
// 模型目录项 >6 时用智能选项卡（原生 select_list + 分页），≤6 沿用按钮卡。
async function sendSubmenuCard(hub, frame, which, page) {
  const api = hub.api;
  const body = frame && frame.body;
  const chat = body && (body.chatid || (body.from && body.from.userid));
  if (!chat) return;
  try {
    const reply = (t) => { const p = api.client.sendMessage(chat, { msgtype: 'markdown', markdown: { content: t } }); return p && p.then ? p.then(() => {}, () => {}) : Promise.resolve(); };
    const a = buildCommandApi(hub, api);
    const sid = await a.currentTarget({ chat, chatType: 'single', user: (body && body.from && body.from.userid) || chat }).then(t => t && t.sessionId).catch(() => '');
    let catalog;
    try { catalog = await a.models(); } catch (e) { await reply('⚠️ 读取模型目录失败：' + String(e && e.message || e).slice(0, 200)); return; }
    const all = selectionsOf(catalog);
    if (!all.length) { await reply('⚠️ 模型目录为空'); return; }
    const current = sid ? await a.currentSelection(sid).catch(() => undefined) : undefined;

    if (which === 'model') {
      if (all.length > 6) {
        // 智能选项卡：原生 select_list 承载全部模型、分页展示，选项不再被硬截断。
        const cardId = menuTaskId();
        const built = smartModelCard(cardId, Number(page) || 0, all, current);
        saveSmartOptions(cardId, all, built.page);
        issueMenuCard(cardId, chat, 'submenu:model-smart');
        await api.client.sendMessage(chat, { msgtype: 'template_card', template_card: built.card });
      } else {
        // ≤6 项：沿用简单按钮卡；key 形如 @model:<index>，同时存快照供序号点击映射。
        const cardId = menuTaskId();
        const button_list = all.map((s, idx) => {
          const cur = current && s.provider === current.provider && s.model === current.model;
          return { text: (cur ? '✅' : '') + s.model, style: 1, key: '@model:' + idx };
        });
        saveSmartOptions(cardId, all, 0);
        const card = {
          card_type: 'button_interaction',
          main_title: { title: '🧠 选择模型', desc: '点按钮切换，下一条消息生效' },
          task_id: cardId,
          button_list,
        };
        issueMenuCard(cardId, chat, 'submenu:model');
        await api.client.sendMessage(chat, { msgtype: 'template_card', template_card: card });
      }
    } else if (which === 'variant') {
      const efforts = (current && current.model) ? (all.find(s => s.provider === current.provider && s.model === current.model) || {}).efforts : [];
      if (!efforts || !efforts.length) { await reply('当前模型没有可调强度，用 /model 换个模型。'); return; }
      const button_list = efforts.map(e => ({ text: e, style: 1, key: '@variant:' + e }));
      const cardId = menuTaskId();
      const card = {
        card_type: 'button_interaction',
        main_title: { title: '🎚️ 思考强度', desc: '点按钮切换推理强度' },
        task_id: cardId,
        button_list,
      };
      issueMenuCard(cardId, chat, 'submenu:variant');
      await api.client.sendMessage(chat, { msgtype: 'template_card', template_card: card });
    }
  } catch (e) {
    try { api.journal.write({ event: 'wecom.menu.submenu', level: 'warn', which, error: String(e && e.message || e) }); } catch { }
  }
}

// 「忙时模式」选择卡：当前会话在忙时是「每次询问 / 总是排队 / 总是插队」。
// 三个按钮 key 形如 @mode:ask / @mode:enqueue / @mode:jump，点击后写 per-chat 配置。
async function sendModeCard(hub, frame) {
  const api = hub.api;
  const body = frame && frame.body;
  // 兼容两种调用：/mode 文本命令传 message（有 .chat）；menu 卡片点击传 frame（有 .body）。
  const chat = (body && (body.chatid || (body.from && body.from.userid))) || (frame && frame.chat);
  if (!chat) return;
  try {
    const current = getQueueMode(chat);
    const mk = (mode) => ({ text: (current === mode ? '✅ ' : '') + QUEUE_MODE_LABEL[mode], style: current === mode ? 2 : 1, key: '@mode:' + mode });
    const cardId = menuTaskId();
    const card = {
      card_type: 'button_interaction',
      main_title: { title: '⚙️ 当前会话忙时模式', desc: '会话正忙时新消息如何处理（本会话独立，重启后保留）' },
      task_id: cardId,
      button_list: [mk('ask'), mk('enqueue'), mk('jump')],
    };
    issueMenuCard(cardId, chat, 'mode');
    await api.client.sendMessage(chat, { msgtype: 'template_card', template_card: card });
  } catch (e) {
    try { api.journal.write({ event: 'wecom.mode.card', level: 'warn', error: String(e && e.message || e) }); } catch { }
  }
}

// 处理 @mode:* 卡片点击：写 per-chat 模式并回执。
async function handleModeChoice(hub, frame, key) {
  const api = hub.api;
  const body = frame && frame.body;
  const chat = body && (body.chatid || (body.from && body.from.userid));
  const mode = String(key).slice('@mode:'.length);
  const reply = (t) => { if (!chat) return Promise.resolve(); const p = api.client.sendMessage(chat, { msgtype: 'markdown', markdown: { content: t } }); return p && p.then ? p.then(() => {}, () => {}) : Promise.resolve(); };
  if (!chat || !QUEUE_MODES.has(mode)) return;
  try {
    setQueueMode(chat, mode);
    const desc = mode === 'ask' ? '会话忙时每次弹卡让你选。'
      : mode === 'enqueue' ? '会话忙时新消息直接排队，不再弹卡。'
      : '会话忙时自动取消当前轮并发送新消息，不再弹卡。';
    await reply('✅ 当前会话忙时模式：**' + QUEUE_MODE_LABEL[mode] + '**\n' + desc);
  } catch (e) {
    await reply('⚠️ 设置失败：' + String(e && e.message || e).slice(0, 160));
  }
  // settle 卡片
  try {
    const cardEv = body && body.event && body.event.template_card_event;
    const taskId = (cardEv && cardEv.task_id) || (body && body.event && body.event.task_id) || ('mode_' + Date.now().toString(36));
    settleMenuCard(taskId, CARD_RESOLVED); // 幂等：业务完成后结算为终态
    const card = { card_type: 'button_interaction', main_title: { title: '✅ 已设置' }, task_id: taskId, button_list: [{ text: '已完成', key: '@dd:keep', style: 2 }] };
    await respondCard(api, frame, card);
  } catch { }
}

// 排队/插队卡片的点击处理：从 hub.queueChoice 取出待提交内容。
// @queue:jump = 先取消当前运行会话再发送（插队）；@queue:enqueue = 直接排队发送。
async function handleQueueChoice(hub, frame, key) {
  const api = hub.api;
  const body = frame && frame.body;
  const chat = body && (body.chatid || (body.from && body.from.userid));
  const pending = hub.queueChoice;
  const reply = (t) => { if (!chat) return Promise.resolve(); const p = api.client.sendMessage(chat, { msgtype: 'markdown', markdown: { content: t } }); return p && p.then ? p.then(() => {}, () => {}) : Promise.resolve(); };
  try {
    if (!pending) { await reply('⚠️ 没有待处理的提交（可能已超时，请重发消息）。'); return; }
    const a = buildCommandApi(hub, api);
    if (String(key).endsWith('jump')) {
      try { await a.cancelSession(pending.sid); } catch (e) { await reply('⚠️ 取消当前会话失败：' + String(e && e.message || e).slice(0, 120)); return; }
      await reply('⚡ 已插队：取消当前会话并发送新消息。');
    } else {
      await reply('⏬ 已排队：新消息将按顺序处理。');
    }
    await api.submitPrompt(pending.message, pending.round, pending.content);
    hub.queueChoice = null;
  } catch (e) {
    try { await reply('⚠️ 提交失败：' + String(e && e.message || e).slice(0, 200)); } catch { }
  }
  // settle 卡片（去掉按钮）
  try {
    const cardEv = body && body.event && body.event.template_card_event;
    const taskId = (cardEv && cardEv.task_id) || (body && body.event && body.event.task_id) || ('queue_' + Date.now().toString(36));
    settleMenuCard(taskId, CARD_RESOLVED); // 幂等：业务完成后结算为终态
    const card = { card_type: 'button_interaction', main_title: { title: '✅ 已处理' }, task_id: taskId, button_list: [{ text: '已完成', key: '@dd:keep', style: 2 }] };
    await respondCard(api, frame, card);
  } catch { }
}

// 把卡片点击转成一条「命令文本」再派发。
async function dispatchMenuTap(hub, frame, key) {
  const api = hub.api;
  const body = frame && frame.body;
  const chat = body && (body.chatid || (body.from && body.from.userid));
  if (!chat) return;
  const message = { chat, chatType: 'single', user: (body && body.from && body.from.userid) || chat, frame, text: key };
  const round = { id: 'menu_' + Date.now().toString(36), chat };
  const reply = (t) => { const p = api.client.sendMessage(chat, { msgtype: 'markdown', markdown: { content: t } }); return p && p.then ? p.then(() => {}, () => {}) : Promise.resolve(); };
  let handled = false;
  try {
    // 菜单按钮点的是「光秃秃命令名」时（如 /use /model /subscribe），与文字输入路径
    // (:3536) 完全一致：优先交给 maybeDropdown 弹通用下拉卡，命中即消费，不再走文字分发。
    // 被点的菜单卡在 listener 里已 claim+ack（重复点击已被拦），这里无需再 settle；
    // 新弹出的下拉卡（menu_dd_ 前缀）自带完整 apply/keep 链路。
    if (FEATURE.addonCommandsEnabled && /^\/[A-Za-z]+$/.test(String(key).trim())) {
      try {
        if (await maybeDropdown(hub, message, round)) return true;
      } catch { /* 弹卡失败：继续走下面的原命令分发 */ }
    }
    const a = buildCommandApi(hub, api);
    // 模型/强度子菜单的按钮：直接调 selectModel，不回退文字列表。
    if (key.startsWith('@model:')) {
      const idx = parseInt(String(key).slice('@model:'.length), 10);
      const sid = await a.currentTarget(message).then(t => t && t.sessionId).catch(() => '');
      const catalog = await a.models().catch(() => undefined);
      const all = catalog ? selectionsOf(catalog) : [];
      const sel = all[idx];
      if (!sel || !sid) { await reply('⚠️ 无法切换：没找到模型或会话。'); }
      else {
        await a.selectModel(sid, { provider: sel.provider, model: sel.model }).catch(e => { throw e; });
        await reply('✅ 模型已切换：' + sel.provider + '/' + sel.model + '\n下一条消息生效。');
      }
      handled = true;
    } else if (key.startsWith('@variant:')) {
      const eff = String(key).slice('@variant:'.length);
      const sid = await a.currentTarget(message).then(t => t && t.sessionId).catch(() => '');
      const cur = sid ? await a.currentSelection(sid).catch(() => undefined) : undefined;
      if (!cur || !sid) { await reply('⚠️ 无法切换：读不到当前模型或会话。'); }
      else {
        await a.selectModel(sid, { provider: cur.provider, model: cur.model, reasoningEffort: eff }).catch(e => { throw e; });
        await reply('✅ 思考强度已切换：' + eff + '\n下一条消息生效。');
      }
      handled = true;
    } else if (key.startsWith('@queue:')) {
      // @queue: 由 registerMenuCardListener 直接调 handleQueueChoice，通常不会走到这里；
      // 兜底：保险起见也在这里处理一次。
      handled = true;
      await handleQueueChoice(hub, frame, key);
    } else if (key.startsWith('@mode:')) {
      handled = true;
      await handleModeChoice(hub, frame, key);
    } else if (key === '@sub:mode') {
      handled = true;
      await sendModeCard(hub, frame);
    } else if (key.startsWith('/push')) {
      const p = key.slice(5).trim();
      if (!p) { await reply('用法：/push <文件绝对路径>'); }
      else { const r = await pushFileToChat(hub, chat, p); await reply(r.ok ? `✅ 已推送 ${r.filename}（${r.size} 字节）` : `⚠️ ${r.error}`); }
      handled = true;
    } else {
      // [菜单正则动态化] 命令名从 commands.cjs 的 OWNED/HELP_ALIASES 现场生成，
      // 与打字分发路径 (:2796) 共用同一份真源，改名/新增后菜单按钮不再卡在旧名单上。
      const cmdMod = getAddonCommands(api.journal);
      const names = cmdMod ? [...cmdMod.OWNED, ...cmdMod.HELP_ALIASES] : [];
      const ownedRe = names.length
        ? new RegExp('^/(' + names.map(n => String(n).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')$', 'i')
        : null;
      if (ownedRe && ownedRe.test(key)) {
        handled = await cmdMod.handleOwnedCommand(buildCommandApi(hub, api), message, round, key, reply);
      } else {
        await reply(`⚠️ 菜单暂不支持该命令：${key}\n发 /menu 可查看本外挂支持的命令。`);
      }
    }
  } catch (e) {
    try { await reply(`⚠️ 执行出错：${String(e && e.message || e)}`); } catch { }
  }
  // 把卡片 settle（去掉按钮），避免重复点击。
  try {
    const cardEv = body.event && body.event.template_card_event;
    const taskId = (cardEv && cardEv.task_id) || (body.event && body.event.task_id);
    if (taskId) {
      settleMenuCard(taskId, CARD_RESOLVED); // 幂等：业务完成后结算为终态
      const card = {
        card_type: 'button_interaction',
        main_title: { title: '✅ 已执行', desc: `命令 ${key}` },
        task_id: taskId,
        button_list: [{ text: '已完成', key: '@dd:keep', style: 2 }],
      };
      await respondCard(api, frame, card);
    }
    // 无 task_id 时不再用 menuTaskId() 造幽灵卡，直接跳过。
  } catch { }
}

// 过期/失忆卡片点击回执（2026-11-23）：卡片 task_id 在进程内存里找不到（App 重启
// 后 MENU_CARDS 丢失）或已过期时，点它本会被 claim 闸门静默吞掉，用户毫无反馈，
// 观感就是「addon 没生效」。这里发一条良性 markdown 提示 + journal。
// 仅对真正 stale 的状态生效；claimed（处理中双击）/resolved（已完成）属正常，
// 保持静默，避免重复打扰或与结算卡抢回执。
const STALE_CLAIM_STATUSES = new Set(['unknown', CARD_EXPIRED, CARD_STALE, CARD_SUPERSEDED]);
function notifyStaleCardClick(api, frame, taskId, status) {
  try {
    const body = frame && frame.body;
    const chat = body && (body.chatid || (body.from && body.from.userid));
    if (chat && api && api.client && typeof api.client.sendMessage === 'function') {
      const p = api.client.sendMessage(chat, {
        msgtype: 'markdown',
        markdown: { content: '⚠️ 这张卡已过期（可能因为 App 重启），请重新发送命令。' },
      });
      if (p && p.then) p.then(() => {}, () => {});
    }
  } catch { }
  try {
    if (api && api.journal && typeof api.journal.write === 'function') {
      api.journal.write({ event: 'wecom.card.stale', level: 'warn', taskId: String(taskId || ''), status: String(status || '') });
    }
  } catch { }
}

// 监听卡片点击；只认领 menu_ 前缀的卡片，执行对应命令后 settle。
// 以 client 对象为键去重（MENU_LISTENERS），bridge 多次重建也不会重复挂监听。
function registerMenuCardListener(hub) {
  const a = hub.api;
  if (MENU_LISTENERS.has(a.client)) return true; // 已为该 client 挂过，直接复用
  try {
    a.client.on('event.template_card_event', (frame) => {
      try {
        const body = frame && frame.body;
        const ev = body && body.event;
        const cardEv = ev && ev.template_card_event;
        if (!cardEv && !ev) return;
        // 2026-12-18 修：翻页/智能返回分支的 messageStub(chat) 此前引用了本作用域
        // 从未声明的 chat —— 'use strict' 下抛 ReferenceError，被外层空 catch 吞掉，
        // 表现为「点下一页/返回没反应」（日志里连 wecom.menu.page 都写不出来）。
        // 从本帧 body 取 chat，取法与 sendMenuCard 一致。
        const chat = body && (body.chatid || (body.from && body.from.userid));
        const taskId = (cardEv && cardEv.task_id) || ev.task_id;
        const key = (cardEv && cardEv.event_key) || ev.event_key;
        // 认领我方卡片：menu_（命令/子菜单/模式卡）、queue_（忙时排队卡）、qlist_（队列管理卡）三种前缀。
        const taskPrefix = String(taskId || '');
        if (!taskId || !(taskPrefix.startsWith('menu_') || taskPrefix.startsWith('queue_') || taskPrefix.startsWith('qlist_')) || !key) return;
        // 幂等闸门（同步、第一个 await 之前）：msgid 事件级去重 + 卡片 claim。
        // 非 ACTIVE（已领取/已结算/过期/未知）一律不执行业务，杜绝双击重复执行。
        if (menuEventSeen(body && body.msgid)) return;
        const claim = claimMenuCard(taskId);
        if (claim.status !== CARD_ACTIVE) {
          // 2026-11-23：真正 stale 的卡（重启失忆/过期/被替换）不能静默吞——
          // 用户点它没任何反馈就是「没生效」的观感。claimed/resolved 是正常态，
          // 保持静默，避免与结算卡抢 req_id 或重复打扰。
          if (STALE_CLAIM_STATUSES.has(claim.status)) notifyStaleCardClick(a, frame, taskId, claim.status);
          return;
        }
        // 实时取最新 hub/API（reconfigure 后 hub.api 已刷新），避免点到旧 client 的壳。
        const liveHub = INSTALLED.get(a.ctx) || hub;
        // 回执策略（2026-11-19 修）：一个事件帧的 req_id 只能回执一次，谁先用掉，
        // 后面那张卡就发不出去（SDK 报 846606 request already responded）。
        //  - 导航类（@sub:* 子菜单、@smart:prev/next/back）：不产生结算卡，这里先换成
        //    「⏳ 已收到」良性卡，给即时反馈并视觉禁用重复点击。
        //  - 消费类（@mnu:apply / @q:* / @dd:* / @mode:* / @queue:* / @smart:apply）：
        //    由各 handler 结束时发「✅ 已执行/已处理/已设置」结算卡，这里不能再抢 req_id。
        const kStr = String(key);
        // 2026-12-11 修：/m 菜单翻页（@mnu:prev/next）不再走 ackMenuCard——
        // 那会把原卡换成「⏳ 已收到/处理中」，用户没点应用却看到"已处理"。
        // 翻页改为在原卡上就地更新到下一页（见下方 @mnu: 分支），req_id 留给那张卡。
        // 仍走 ack 的导航键只剩 @sub:* 与 @smart:prev/next/back。
        const isNavKey = kStr.startsWith('@sub:')
          || kStr === '@smart:prev' || kStr === '@smart:next' || kStr === '@smart:back';
        if (isNavKey) void ackMenuCard(liveHub, frame, taskId, key);
        // 子菜单（@sub:model / @sub:variant）：点按后继续推卡片，不回文字。
        if (String(key).startsWith('@sub:')) {
          const which = String(key).slice('@sub:'.length);
          if (which === 'model' || which === 'variant') {
            void sendSubmenuCard(liveHub, frame, which).finally(() => { });
            return;
          }
          if (which === 'mode') {
            void sendModeCard(liveHub, frame).finally(() => { });
            return;
          }
        }
        if (String(key).startsWith('@queue:')) {
          void handleQueueChoice(liveHub, frame, key).finally(() => { });
          return;
        }
        if (String(key).startsWith('@mode:')) {
          void handleModeChoice(liveHub, frame, key).finally(() => { });
          return;
        }
        // 智能选项卡：翻页/返回/应用。选中项从 card event 的 selected_items 读。
        if (String(key).startsWith('@smart:')) {
          const act = String(key).slice('@smart:'.length);
          const sel = loadSmartOptions(taskId);
          if (act === 'back') { void sendMenuCard(liveHub, messageStub(chat), null).finally(() => { }); return; }
          if (act === 'prev' || act === 'next') {
            const nextPage = Math.max(0, (sel && sel.page || 0) + (act === 'next' ? 1 : -1));
            releaseMenuClaim(taskId); // 翻页不消费本卡
            void sendSubmenuCard(liveHub, frame, 'model', nextPage).finally(() => { });
            return;
          }
          if (act === 'apply') {
            // 从 selected_items 取选中序号，映射回存快照的模型实体。
            const chosen = readSmartSelection(cardEv || ev);
            void applySmartModel(liveHub, frame, taskId, sel, chosen).finally(() => { });
            return;
          }
        }
        // /menu 菜单卡（button_interaction + 翻页）：@mnu:prev/next=翻页不消费本卡，@mnu:apply=执行选中命令。
        if (String(key).startsWith('@mnu:')) {
          const act = String(key).slice('@mnu:'.length);
          const mentry = MENU_PAGE_CARDS.get(taskId);
          if (act === 'prev' || act === 'next') {
            const nextPage = Math.max(0, (mentry && mentry.page || 0) + (act === 'next' ? 1 : -1));
            // 2026-12-17 修：回退"就地 updateTemplateCard 翻页"。
            // 实测（日志 2026-12-17 04:46）该做法 SDK 返回成功、也不 fallback 发新卡
            // （即 updateTemplateCard 未抛错），但企业微信客户端卡面不刷新 —— 用户连点
            // 3 次 next 标题始终停在第 1 页，观感就是"按下一页没用"。
            // 改为发一张全新 task_id 的菜单卡：sendMessage 不占用点击事件的 req_id，
            // 不会与后续结算卡抢回执；旧卡 settle 掉，避免再点它重复翻页。
            settleMenuCard(taskId); // 旧卡立即失效，重复点击被 claim 静默吞
            void sendMenuCard(liveHub, messageStub(chat), null, nextPage).finally(() => { });
            try {
              a.journal.write({ event: 'wecom.menu.page', level: 'debug', taskId: String(taskId), from: (mentry && mentry.page) || 0, to: nextPage });
            } catch { }
            return;
          }
          if (act === 'apply') void applyMenuChoice(liveHub, frame, taskId, cardEv || ev).finally(() => { });
          return;
        }
        // 旧版 /menu 分组卡 @md:apply 兼容（历史消息里可能仍有旧卡）：已废弃，提示重发。
        if (String(key).startsWith('@md:')) {
          void applyMenuChoice(liveHub, frame, taskId, cardEv || ev).finally(() => { });
          return;
        }
        // /queue 队列管理卡：@q:apply=执行选中操作、@q:refresh=重列。
        if (String(key).startsWith('@q:')) {
          void handleQueueBoardAction(liveHub, frame, taskId, String(key), cardEv || ev).finally(() => { });
          return;
        }
        // 通用下拉卡：@dd:apply=应用选中项、@dd:keep=不修改。
        if (String(key).startsWith('@dd:')) {
          const act = String(key).slice('@dd:'.length);
          if (act === 'keep') void handleKeepChoice(liveHub, frame, taskId).finally(() => { });
          else void applyDropdown(liveHub, frame, taskId, cardEv || ev).finally(() => { });
          return;
        }
        // 不阻塞：异步执行，官方 onCardEvent 已因缺 apv_/qst_ 前缀提前 return。
        void dispatchMenuTap(liveHub, frame, key).finally(() => { });
      } catch { }
    });
    MENU_LISTENERS.add(a.client);
    return true;
  } catch (e) {
    try { a.journal.write({ event: 'wecom.menu.listener', level: 'warn', error: String(e && e.message || e) }); } catch { }
    return false;
  }
}

function createAddons(api) {
  // 让本地状态 JSON 损坏时的回退告警能写进 bot journal（只设一次）。
  if (api && api.journal && !globalThis.__wecomJournalWarn) {
    globalThis.__wecomJournalWarn = (file, err) => {
      try { api.journal.write({ event: 'wecom.state.unreadable', level: 'warn', file: String(file), error: String(err) }); } catch { }
    };
  }
  let hub = INSTALLED.get(api.ctx);
  if (!hub) {
    hub = {
      api, // 先赋值：registerHeartbeat / registerPushQueue 会立即读取 ctx / client
      liveTimers: new Map(),
      liveState: new Map(),
      liveStream: null,   // 当前进行中的单条流式消息（原地刷新，不产生新消息块）
      wholeDelivered: new Map(), // sid -> 本轮已由 whole 进度卡完整镜像收口的正文（去重 turn-complete 用）
      promptPending: null, // 「即将 submitPrompt」标记，让 reply() 接管那条 ack
      queueFrames: new Map(), // sid -> [{frame,content,at}] 排队消息的入站帧 FIFO，轮到时用其新开进度卡
      pendingQueueEdit: new Map(), // chat -> {sid,itemId,at} 等待「下一条文字」作为队列项新内容
      imageBatches: new Map(),
      newTitleIntent: {}, // /new <文字> 的待命名意图：chat|user -> { category, at }
      pushQueueOffset: 0,
      dead: false,           // 本 hub 所属 bridge 已 dispose：所有 timer/监听都必须停手
      ctxOffs: [],           // ctx.on(...) 返回的退订函数（dispose 时统一调用）
      pushQueueTimer: null,  // /push 队列 5s 轮询 timer（dispose 时清）
    };
    try { if (fs.existsSync(PUSH_QUEUE)) hub.pushQueueOffset = fs.statSync(PUSH_QUEUE).size; } catch { }
    INSTALLED.set(api.ctx, hub);
    // 外挂任何初始化异常都只降级该能力，绝不冒泡到 createBridge/reconfigure：
    // 19:04 的 isClosed TDZ 崩溃、19:37 的 webServer inject 失败，都是靠冒泡
    // 把整条企微链路打挂的。宿主优先，外挂可缺。
    for (const [part, fn] of [
      ['heartbeat', () => registerHeartbeat(hub)],
      ['pushQueue', () => registerPushQueue(hub)],
      ['pushRoute', () => { hub.pushRouteReady = registerPushRoute(hub); }],
      ['menuCard', () => { hub.menuCardListenerReady = registerMenuCardListener(hub); }],
    ]) {
      try { fn(); }
      catch (e) {
        try { api.journal.write({ event: 'wecom.addons.init', level: 'warn', part, error: String(e && e.message || e) }); } catch {}
      }
    }
  }
  hub.api = api; // 每次 reconfigure 刷新为最新的 client / rounds / settings
  // /use 会话选择持久化：包装官方 selection store（set/clear 落盘 + 启动恢复）。
  // 幂等（WeakSet 按 store 去重），失败只降级不影响官方路由。
  try { installSelectionPersist(api, api && api.journal); } catch (e) {
    try { api.journal && api.journal.write({ event: 'wecom.selection.persist', level: 'warn', error: String(e && e.message || e) }); } catch { }
  }
  return buildAddons(hub);
}

/* ------------------------------------------------------------------ *
 * 3) 单条流式消息原地刷新（会话存活/进度）
 *
 * 机制：replyStream 用同一 frame + 同一 streamId 可反复刷新一个消息块；
 * finish:false 保持打开，finish:true 收口。全程只有「一个消息块」。
 * 事件顺序：turn/start（若有）→ step/start·tool/call → turn/end。
 * 我们不再 notify 新消息，而是 refreshStream() 更新同一个块。
 * ------------------------------------------------------------------ */
/* ------------------------------------------------------------------ *
 * 实时回答正文镜像（写端 + 读端同处本模块）
 *
 * 之前把写端放在 index.js、用 globalThis[Symbol.for(...)] 跨模块传正文，
 * 6 轮修复（payload 解构 / global:true / 滚动块）都没在真实运行时生效。
 * 根因不在代码逻辑，而在跨模块/跨 ctx 的未验证边界。现在写端读端都在本文件：
 *   - 写端：用 registerHeartbeat 里已证实可用的 hub.api.ctx 监听
 *     agent/assistant-stream（{ global:true }，与官方 SessionAssistantStreamsListener
 *     同构），按 agent.session.id 累积 text-delta 到 LIVE_ANSWERS。
 *   - 读端：streamText() 直接读 LIVE_ANSWERS，同一闭包、同一进程、同一张表。
 *   - 兜底：万一事件在当前 ctx 收不到，refreshStream 定期从 sessionController.page
 *     直接捞当前回合的 assistant/message（这是会话存储里真实存在的正文）。
 *
 * 这样无论事件通不通，进度卡都能显示真实正文。diagnostic 事件写进 bot journal，
 * 便于确认写入链路（wecom.mirror.rx / .page / .listen.error）。
 * ------------------------------------------------------------------ */
const LIVE_ANSWERS = new Map(); // sid -> { answer, thinking, updatedAt, rxCount }
const LIVE_ANSWERS_MAX = 64;
function liveAnswerEntry(sid) {
  if (!sid) return null;
  const key = String(sid);
  let e = LIVE_ANSWERS.get(key);
  if (!e) {
    if (LIVE_ANSWERS.size >= LIVE_ANSWERS_MAX) {
      const oldest = LIVE_ANSWERS.keys().next().value;
      if (oldest !== undefined) LIVE_ANSWERS.delete(oldest);
    }
    e = { answer: '', thinking: '', updatedAt: Date.now(), rxCount: 0, turn: null };
    LIVE_ANSWERS.set(key, e);
  }
  return e;
}
function readLiveAnswer(sid) {
  try { const e = LIVE_ANSWERS.get(String(sid)); return e && typeof e.answer === 'string' ? e.answer : ''; }
  catch { return ''; }
}
/** 读思考缓冲（reasoning-delta）。思考模型在吐正文前会长时间只出 reasoning，
 *  进度卡据此镜像思考过程，不再干等「思考中…」。 */
function readLiveThinking(sid) {
  try { const e = LIVE_ANSWERS.get(String(sid)); return e && typeof e.thinking === 'string' ? e.thinking : ''; }
  catch { return ''; }
}
function clearLiveTextCjs(sid) {
  try { if (sid) LIVE_ANSWERS.delete(String(sid)); } catch { }
}
/** 写端：吃 agent/assistant-stream 的 frame，累积 text-delta 正文 / reasoning-delta。
 *  frame 结构（asar 铁证）：{type:'start'|'chunk'|'end', attemptId, ..., chunk}
 *  正文在 chunk.type==='text-delta' 的 chunk.text。首帧写一条 rx 诊断。 */
function acceptAssistantFrame(sid, frame, journal, hub) {
  try {
    if (!sid || !frame || typeof frame !== 'object') return;
    const turn = Number.isSafeInteger(frame.turn) ? frame.turn : null;
    if (frame.type === 'start') {
      // 一个回答(turn)内会有多个 step/attempt，每个都有自己的 start 帧（深度思考模型
      // 实测每 7~10 秒一个）。绝不能每个 start 都清空——否则已累积的思考/正文被反复
      // 清零，进度卡来回跳（用户说的「乱」）。只有 turn 号真的变了（新的一问一答）
      // 才算新回合、才清空。step 级 start 保持同一 turn，不动缓冲。
      // 注意：chunk 帧不带 turn，所以必须在 start 帧就建 entry 并记下 turn。
      const key0 = String(sid);
      const e0 = LIVE_ANSWERS.get(key0);
      if (e0 && turn !== null && e0.turn !== null && e0.turn !== turn) {
        LIVE_ANSWERS.delete(key0); // 真正的新回合（turn 号变了）
      }
      const e = liveAnswerEntry(sid); // 同 turn 的后续 step：保留已累积内容
      if (turn !== null) e.turn = turn;
      return;
    }
    if (frame.type === 'end' || frame.type !== 'chunk') return;
    const chunk = frame.chunk;
    if (!chunk || typeof chunk !== 'object') return;
    let field;
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') field = 'answer';
    else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') field = 'thinking';
    else return;
    const e = liveAnswerEntry(sid);
    if (e.turn === null && turn !== null) e.turn = turn;
    const prevLen = e[field].length;
    e[field] += chunk.text;
    const first = e.rxCount === 0;
    e.rxCount += 1;
    e.updatedAt = Date.now();
    if (first) {
      try { journal && journal.write({ event: 'wecom.mirror.rx', sid, pid: process.pid, frame: frame.type, chunk: chunk.type }); } catch { }
    }
    // 正文首次到达单独记一条（rx 只记首帧，多为 reasoning-delta），便于排查
    // 「思考一直在刷、正文没进卡」类问题（不刷屏：每回合一答只记一次）。
    if (field === 'answer' && prevLen === 0 && chunk.text) {
      try { journal && journal.write({ event: 'wecom.mirror.answer.first', sid, pid: process.pid }); } catch { }
    }
    // 自适应刷新：字数新增达标就提前刷一帧（兜底仍由心跳 timer 保证）。
    if (hub) maybeAdaptiveRefresh(hub, sid);
  } catch { }
}
/** 兜底写端：从 DSH 会话存储直接捞当前回合最新的 assistant/message 正文。
 *  流式 append 的 content 是累计全文（见 asar updateChunk：text = previous + delta），
 *  取 seq 最大的那条即可；只认 st.start 之后的事件，避免把上一轮答复当成本轮实时正文。 */
async function readLiveFromSession(hub, sid, st) {
  try {
    const sc = hub.api && hub.api.ctx && hub.api.ctx.sessionController;
    if (!sc || typeof sc.page !== 'function') return '';
    // page(request, signal) 两个参数都必需。asar 铁证：
    //   addressId(address) = address.kind === 'session' ? address.sessionId : address.childSessionId
    //   page(request, signal) -> historyController.events(request, signal) -> signal.throwIfAborted()
    // 所以：不带 address -> "reading 'kind'"；address 无 kind -> "failed to observe session 'undefined'"；
    //       不带 signal -> "reading 'throwIfAborted'"。三者都要给对。
    const ctl = new AbortController();
    const res = await sc.page({ address: { kind: 'session', sessionId: sid }, throughSeq: -1, maxMessages: 40 }, ctl.signal);
    const records = (res && res.records) || [];
    const since = st && Number.isFinite(st.start) ? st.start - 5000 : 0;
    let best = null, bestSeq = -1;
    for (const rec of records) {
      const e = rec && (rec.event || rec);
      if (!e || e.type !== 'assistant/message' || e.surfaceOp !== 'append') continue;
      const t = Number.isFinite(e.time) ? e.time : 0;
      if (t && t < since) continue;
      const data = e.data || {};
      const content = data.content;
      let text = '';
      if (typeof content === 'string') text = content;
      else if (Array.isArray(content)) {
        text = content.flatMap((b) => (b && (b.type === 'text' || b.kind === 'text') && typeof b.text === 'string') ? [b.text] : []).join('\n');
      }
      const seq = Number.isSafeInteger(e.seq) ? e.seq : 0;
      if (text && seq >= bestSeq) { bestSeq = seq; best = text; }
    }
    if (best) {
      const e = liveAnswerEntry(sid);
      if (e && best.length > e.answer.length) {
        e.answer = best;
        e.updatedAt = Date.now();
        try { hub.api.journal && hub.api.journal.write({ event: 'wecom.mirror.page', sid, pid: process.pid, chars: best.length }); } catch { }
      }
      return best;
    }
  } catch (e) {
    try { hub.api.journal && hub.api.journal.write({ event: 'wecom.mirror.page.error', sid, error: String(e && e.message || e) }); } catch { }
  }
  return '';
}

/** 进度卡镜像模式（设置页可配，FEATURE.mirrorMode 实时读取）。
 *  full/thinking/all/compact 镜像正文；off/task 不镜像正文。
 *  任务清单由独立的 FEATURE.todoMirrorEnabled 开关控制，可与任意正文模式叠加。 */
const MIRROR_MODES = {
  off: '关闭镜像：进度卡只显示「任务进行中」，不镜像正文/思考',
  task: '只镜像任务执行：步骤数 + 当前工具，不镜像正文',
  compact: '精简正文：只显示正文末尾一段，不滚动全文、不镜像思考（默认）',
  full: '滚动正文：只显示最新一块',
  whole: '隐式状态 + 正文（dsh-im 风格）：单卡原地更新正文流，执行中在 <think> 里显示一句状态（正在思考中…/正在使用X…/正在整理结果…），完成只留最终正文；超长自动分卡接续',
  thinking: '正文 + 思考：滚动正文，并附思考摘要',
  all: '全部：任务执行 + 正文 + 思考',
};

/** 会话指针 token：与官方 dsh-wecom-bot dist/host/bridge/format.js#sessionToken 一致
 *  （"session-" 前缀 + 其后 12 字符）。企微引用消息不回传消息 id，引用哪张卡
 *  只能靠卡正文里的 /use <token> 来定位会话——完成通知已有此指针，进度卡此前没有。 */
function sessionToken(sid) {
  const s = String(sid || '');
  return s.startsWith('session-') ? 'session-' + s.slice(8, 20) : s.slice(0, 12);
}

/** 工具流摘要：把 tool/call 的 arguments 压成一行可读标签（不展开长命令/补丁）。 */
function toolArgBrief(name, rawArgs) {
  let args = rawArgs;
  if (typeof args === 'string') {
    const s = args.trim();
    if (!s) return '';
    try { args = JSON.parse(s); } catch { args = { _raw: s }; }
  }
  if (!args || typeof args !== 'object') return '';
  const str = (k) => (typeof args[k] === 'string' ? args[k].trim() : '');
  const base = (p) => {
    const s = String(p || '').replace(/[\\/]+$/, '');
    const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    return i >= 0 ? s.slice(i + 1) : s;
  };
  let out = '';
  switch (name) {
    case 'pwsh': case 'wsl': case 'bash': case 'shell':
      out = str('description') || (str('command').split(/\r?\n/)[0] || ''); break;
    case 'read': case 'write': case 'edit': case 'delete':
      out = base(str('file_path') || str('path')); break;
    case 'grep': out = [str('pattern') ? `「${str('pattern')}」` : '', base(str('path'))].filter(Boolean).join(' '); break;
    case 'glob': out = str('pattern'); break;
    case 'apply_patch': {
      const m = str('input').match(/\*\*\* (?:Update|Add|Delete) File: (.+)/);
      out = m ? base(m[1]) : '补丁'; break;
    }
    case 'web_search': out = str('query'); break;
    case 'web_fetch': out = str('url'); break;
    case 'todo_write': out = '更新清单'; break;
    case 'job_output': case 'job_kill': out = str('job_id'); break;
    case 'compress': out = '整理上下文'; break;
    default:
      out = str('description') || str('command') || str('query') || str('file_path') || str('path') || str('url') || str('pattern') || str('prompt') || str('_raw') || '';
  }
  out = out.replace(/\s+/g, ' ').trim();
  return out.length > 48 ? out.slice(0, 48) + '…' : out;
}

function toolErrorBrief(msg, err) {
  let text = '';
  if (msg && Array.isArray(msg.content)) {
    text = msg.content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join(' ').trim();
  }
  if (!text && err) text = typeof err === 'string' ? err : (err.message || '');
  text = text.replace(/^Error:\s*/i, '').replace(/\s+/g, ' ').trim();
  return text.length > 36 ? text.slice(0, 36) + '…' : text;
}

/** dsh-im 风格隐式状态行（whole 模式）：不列工具流明细，只在 <think> 里给一句话。
 *  正在思考中…（还没调工具）→ 正在使用X…（有工具在跑）→ 正在整理结果…（工具跑完/出结果）。 */
function implicitStatusLine(st) {
  const tools = st && Array.isArray(st.tools) ? st.tools : [];
  const running = tools.filter((t) => t && t.state === 'running');
  if (running.length) {
    const last = running[running.length - 1];
    const name = last.name || (st && st.tool) || '工具';
    return `正在使用${name}…`;
  }
  if (tools.length) return '正在整理结果…';
  return '正在思考中…';
}

function streamText(st, sid, opts) {
  // 卡片里干净地显示进度/正文，按 mirrorMode 决定镜像哪些内容。完整全文始终由
  // 最终回复正常投递。opts 由调用方从 FEATURE 传入；缺省值保证脱离配置单独调用也合理。
  opts = opts || {};
  const mode = Object.prototype.hasOwnProperty.call(MIRROR_MODES, opts.mode) ? opts.mode : 'compact';
  const blockChars = Number.isFinite(opts.blockChars) ? opts.blockChars : 2400;
  const doneChars = Number.isFinite(opts.doneChars) ? opts.doneChars : 0;
  const thinkMax = Number.isFinite(opts.thinkMaxChars) ? opts.thinkMaxChars : 400;
  const thinkEnabled = opts.thinkEnabled !== false;
  const compactChars = Number.isFinite(opts.compactChars) ? opts.compactChars : 600;
  const todoMirror = opts.todoMirror !== false; // 任务清单镜像独立开关（默认开，可与任意正文模式叠加）
  const errText = typeof opts.errorText === 'string' ? opts.errorText : '';
  // 会话指针：运行时的 streamTextOpts 打开此开关，让进度卡正文尾部带上 /use <token>。
  // 企微引用消息只回传正文、不回传消息 id，引用进度卡定位会话只能靠这个指针；
  // 测试夹具不传该开关，保持原有精确断言不变。
  const quotePointer = opts.quotePointer === true;
  const withPointer = (t) => {
    if (!quotePointer || !sid) return t;
    const token = sessionToken(sid);
    if (!token) return t;
    const body = String(t == null ? '' : t);
    if (body.includes('/use ' + token)) return body; // 幂等：刷新不重复追加
    // 头尾各放一份：企微引用长正文时可能截断，头部指针保证一定被引用到，
    // 尾部指针供完整引用时自然阅读。extractSessionPointer 用正则全局匹配，两份都认。
    const hint = `/use ${token}`;
    return `> 📌 会话：${hint}\n\n${body}\n\n---\n\n> 引用本卡继续该会话：${hint}`;
  };

  // 错误/中断态优先：报错或 /interrupt 后卡片不再停在「思考中…」，干净收尾。
  const live = readLiveAnswer(sid).trim();
  const thinking = readLiveThinking(sid).trim();
  const mirrorsBody = mode === 'whole' || mode === 'full' || mode === 'thinking' || mode === 'all' || mode === 'compact';

  // 任务清单渲染（独立开关 todoMirror，执行中与完成态共用，作为叠加层附在正文之后）。
  const todosBlock = () => {
    if (!todoMirror) return '';
    const list = st.todos;
    if (!Array.isArray(list) || !list.length) return '';
    const lines = list.map((t) => {
      const mark = t.status === 'completed' ? '✅' : t.status === 'in_progress' ? '🔄' : '⬜';
      return `${mark} ${t.content}`;
    });
    return `📋 任务清单\n\n${lines.join('\n')}`;
  };

  // 错误/中断态优先：报错或 /interrupt 后卡片不再停在「思考中…」，干净收尾。
  // whole（dsh-im 风格）：中断时也保留已写出的正文，只把提示附在后面（不抹掉已镜像内容）。
  if (errText) {
    if (mode === 'whole') return live ? `${live}\n\n${errText}` : errText;
    return withPointer(errText);
  }

  // 完成态：镜像正文的模式按 doneChars 收尾，其余统一一行提示；
  // 任务清单是独立叠加层，不镜像正文全文，故完成态保留最终清单不与最终回复重复。
  if (st.done) {
    let main;
    if (mode === 'whole') {
      // dsh-im 风格：完成态只留最终正文（<think> 状态头被去掉、不加「—— 已完成」）；
      // 空正文用占位收口，随后由官方 turn-complete 通知补发全文（去重不会触发）。
      main = live || '✅ 已完成 · 完整回复见下';
      return main;
    } else if (!mirrorsBody || doneChars <= 0) main = '✅ 已完成 · 完整回复见下';
    else {
      const tail = [...live].slice(-doneChars).join('');
      main = tail ? `${tail}\n\n—— 已完成` : '✅ 已完成 · 完整回复见下';
    }
    const tb = todosBlock();
    return withPointer(tb ? `${main}\n\n---\n\n${tb}` : main);
  }

  // 滚动渲染：只显示当前（最后）一块，翻块时尽量收在句末，观感更像正常对话。
  const render = (text) => {
    const chars = [...text];
    const total = Math.max(1, Math.ceil(chars.length / blockChars));
    const blockNo = total; // 当前显示最后一块
    const startIdx = (blockNo - 1) * blockChars;
    let blockText = chars.slice(startIdx, startIdx + blockChars).join('');
    if (total > 1 && blockText.length >= blockChars) {
      const stop = Math.max(blockText.lastIndexOf('。'), blockText.lastIndexOf('！'),
        blockText.lastIndexOf('？'), blockText.lastIndexOf('\n'));
      if (stop > blockChars * 0.6) blockText = blockText.slice(0, stop + 1);
    }
    const status = total > 1 ? `\n\n> 生成中 · ${blockNo}/${total}` : '';
    return `${blockText}${status}`;
  };

  // 任务执行状态（步骤数 + 当前工具）。
  const taskStatus = () => {
    const parts = [];
    if (st.steps > 0) parts.push(`步骤 ${st.steps}`);
    if (st.tool) parts.push(`工具：${st.tool}`);
    return parts.length ? `⚙️ 执行中 · ${parts.join(' · ')}` : '⚙️ 执行中…';
  };

  // 思考摘要（深度思考正文出来前的降噪显示）。
  // whole（隐式状态 + 正文）完全不显示思考，不走这里；其余模式维持原有降噪逻辑。
  const thinkingBlock = () => {
    if (!thinking || !thinkEnabled) return '';
    const chars = [...thinking];
    if (mode !== 'whole' && chars.length > thinkMax) {
      return `💭 思考中\n\n${chars.slice(0, thinkMax).join('')}…\n\n> 已省略 ${chars.length - thinkMax} 字`;
    }
    return `💭 思考中\n\n${thinking}`;
  };

  let main;
  switch (mode) {
    case 'off':
      main = '任务进行中…';
      break;
    case 'task':
      main = taskStatus();
      break;
    case 'compact': {
      if (!live) main = '思考中…';
      else {
        const chars = [...live];
        main = chars.length <= compactChars ? chars.join('') : `…${chars.slice(-compactChars).join('')}`;
      }
      break;
    }
    case 'thinking': {
      if (live && thinking) main = `${render(live)}\n\n---\n\n${thinkingBlock()}`;
      else if (live) main = render(live);
      else if (thinking) main = thinkingBlock();
      else main = '思考中…';
      break;
    }
    case 'all': {
      const blocks = [taskStatus()];
      if (live) blocks.push(render(live));
      const tb = thinkingBlock();
      if (tb) blocks.push(tb);
      if (!live && !thinking) blocks[0] = '任务进行中…';
      main = blocks.join('\n\n---\n\n');
      break;
    }
    case 'whole': {
      // 隐式状态 + 正文：只镜像正文，不显示思考；没有正文时返回空串，
      // 由 whole 分页层的 <think> 状态行占位（思考过程不进卡片）。
      main = live || '';
      break;
    }
    case 'full':
    default: {
      if (live) main = render(live);
      else {
        const tb = thinkingBlock();
        main = tb || '思考中…';
      }
      break;
    }
  }
  if (mode === 'whole') return main; // whole：不套指针/清单，交给 whole pager 加 <think> 状态行
  // 任务清单作为独立叠加层附在正文之后（开关开且有清单时才出现）。
  const tb = todosBlock();
  return withPointer(tb ? `${main}\n\n---\n\n${tb}` : main);
}

/** 由 FEATURE + st.error 组装 streamText 的 opts（单一出处，保证卡片/回执一致）。 */
function streamTextOpts(st) {
  return {
    mode: FEATURE.mirrorMode,
    blockChars: FEATURE.progressBlockChars,
    doneChars: FEATURE.progressDoneChars,
    thinkMaxChars: FEATURE.progressThinkMaxChars,
    thinkEnabled: FEATURE.progressThinkingEnabled,
    compactChars: FEATURE.progressCompactChars,
    todoMirror: FEATURE.todoMirrorEnabled,
    quotePointer: true, // 进度卡正文尾部带 /use <token>，让引用进度卡可定位会话
    errorText: st && st.error ? '⚠️ 已中断 · 完整回复见下' : '',
  };
}

/** 自适应刷新：正文/思考累计新增足够字数就提前刷一次；兜底间隔由心跳 timer 负责。 */
function maybeAdaptiveRefresh(hub, sid) {
  try {
    if (!FEATURE.progressAdaptiveEnabled) return;
    const st = hub.liveState.get(sid);
    if (!st || st.done || st.error) return;
    // [in-flight 锁] 深度思考时 chunk 极密集，而 _lastPushAt 只在异步 refreshStream
    // 真正推送后才更新。没有这把锁，刷新未完成的几百毫秒内每个 chunk 都会再触发一次
    // → 实测 196ms 一帧的刷屏。同一时刻只允许一次自适应刷新在飞。
    if (st._refreshPending) return;
    const now = Date.now();
    if (now - (st._lastPushAt || 0) < 1500) return; // 距上次推送太近，避免抖刷
    // whole（隐式状态 + 正文）不显示思考：思考增量不参与自适应刷新判定，避免空刷。
    const cur = readLiveAnswer(sid).length + (FEATURE.mirrorMode === 'whole' ? 0 : readLiveThinking(sid).length);
    const since = cur - (st._lastPushLen || 0);
    const need = Math.max(50, Number(FEATURE.progressAdaptiveChars) || 200);
    if (since >= need) {
      st._refreshPending = true;
      void refreshStream(hub, sid).finally(() => { st._refreshPending = false; });
    }
  } catch { }
}

/* ------------------------------------------------------------------ *
 * 3b) 流式卡片监管器（照抄 dsh-im 的 stream-supervisor，适配官方 client）
 *
 * 企微 streaming card 从「第一帧」起 10 分钟后关闭，刷新不延长窗口
 * （errcode 846608 "stream message update expired (>10 minutes)"）。
 * 长轮次/静默轮次会熬过这张卡，后续帧与 final finish 全部被拒 → 进度丢失。
 * 监管器在到期前轮换卡片：finish 当前卡并附「继续见下一条」指针，再开一张
 * 同预览内容的新卡；静默期主动探测；连续被拒立即重建。
 *
 * 与 dsh-im 原版的差异（官方 bot client 能力较弱）：
 *  - 没有 replyStreamNonBlocking：progress 用 replyStream(..., false) 代替（await 版）。
 *  - 没有 generateReqId：newStreamId 用 `stream_${randomUUID()}`。
 *  - 没有 i18n t()：提示文案直接写中文。
 * ------------------------------------------------------------------ */
const STREAM_ROTATE_AFTER_MS = 8.5 * 60 * 1000; // 到期前轮换（企微硬上限 10 分钟）
const STREAM_SILENT_PROBE_MS = 2 * 60 * 1000;   // 静默多久主动探测一次
const STREAM_TICK_MS = 60 * 1000;
const STREAM_ORPHAN_WATCHDOG_MS = 10 * 60 * 1000; // [孤儿修复 B] 连续多久没有「外部 progress()」推进即自毁停刷
// 企微单条流式/回复的字节上限（SDK api.d.ts：reply 内容最长 20480 字节），
// 全镜像模式按这个预算分页：每页装尽量多的完整正文（按 UTF-8 边界切），
// 超出一页时自动开下一张卡接续，保证全文不省略、不丢段。
const STREAM_PAGE_MAX_BYTES = 19000;

/** 按字节预算把文本切成页（按码点切、不切坏字符/emoji），并给每页加「(第n/m页)」页码。
 *  第一页不额外加前缀以免破坏开头；后续页在页首标注接续。返回字符串数组。 */
function paginateMirrorText(text, maxBytes = STREAM_PAGE_MAX_BYTES) {
  const source = String(text == null ? '' : text);
  if (!source) return [''];
  const budget = Math.max(1000, Number(maxBytes) || STREAM_PAGE_MAX_BYTES);
  const pages = [];
  let cur = '', bytes = 0;
  for (const ch of source) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (cur && bytes + size > budget) { pages.push(cur); cur = ch; bytes = size; }
    else { cur += ch; bytes += size; }
  }
  if (cur) pages.push(cur);
  if (pages.length <= 1) return pages;
  return pages.map((p, i) => i === 0 ? `（1/${pages.length}）\n${p}` : `（续 ${i + 1}/${pages.length}）\n${p}`);
}

/** 从分页总文本里取出第 pageNo 页（1-based）；pageNo 越界时取最后一页。 */
function mirrorPageText(text, pageNo, maxBytes = STREAM_PAGE_MAX_BYTES) {
  const pages = paginateMirrorText(text, maxBytes);
  const idx = Math.max(1, Math.min(pages.length, Math.floor(Number(pageNo) || 1)));
  return { page: pages[idx - 1] || '', count: pages.length, pageNo: idx };
}

function createStreamSupervisor({ client, frame, chatId, generateStreamId, previewText = () => '', logger = console,
  rotateAfterMs = STREAM_ROTATE_AFTER_MS, silentProbeMs = STREAM_SILENT_PROBE_MS, tickMs = STREAM_TICK_MS,
  wholeMode = false, wholeStatus = () => '', sessionId = '' }) {
  if (!client || typeof client.replyStream !== 'function') throw new TypeError('createStreamSupervisor requires a client with replyStream');
  if (typeof generateStreamId !== 'function') throw new TypeError('createStreamSupervisor requires a generateStreamId function');
  let currentStreamId = null;
  let cardStartedAt = Date.now();
  let lastFrameAt = Date.now();
  let segmentNo = 1;
  let alive = true;
  let rejects = 0;
  let stopped = false;
  let delivering = false;
  let timer = null;
  // [孤儿修复 B] 只由外部 progress() 推进；后台轮换/静默探测不算进度，避免orphan自我续命
  let lastExternalProgressAt = Date.now();

  // 所有对企微的发送走一条串行队列；单次失败不阻塞后续操作。
  let chain = Promise.resolve();
  const enqueue = (op) => { const run = chain.then(op, op); chain = run.catch(() => undefined); return run; };

  // SDK 可能用原始 ack frame 拒绝（含 errcode/errmsg 而无 .message），统一包成 Error。
  const normalize = (error) => {
    if (error instanceof Error) return error;
    const errcode = error?.errcode ?? error?.body?.errcode ?? error?.header?.errcode;
    const wrapped = new Error(`${error?.errmsg ?? error?.body?.errmsg ?? 'wecom stream update rejected'} (errcode=${errcode ?? 'unknown'})`);
    if (errcode !== undefined) wrapped.errcode = Number(errcode);
    if (typeof error?.errmsg === 'string') wrapped.errmsg = error.errmsg;
    return wrapped;
  };

  const reply = (streamId, text, finish) => client.replyStream(frame, streamId, text, finish);
  // [孤儿卡片修复 C] 台账：frame.headers.req_id 是重启后补发 finish 帧的唯一凭据。
  const ledgerReqId = String((frame && frame.headers && frame.headers.req_id) || '');
  const ledgerOpen = (streamId, body) => {
    try { liveCardOpen(streamId, { reqId: ledgerReqId, chat: chatId, sid: sessionId, mode: wholeMode ? 'whole' : 'plain', startedAt: cardStartedAt, body }); } catch { }
  };

  // ---- 隐式状态 + 正文（whole，dsh-im 的 streamContent 风格）----
  // 单卡原地流式：非终态 = `<think>状态句…</think>\n正文`（正文还没出时只留 <think>状态）；
  // 终态/翻页收口 = 只留正文。状态句一句话（正在思考中…/正在使用X…/正在整理结果…），
  // 不列工具流明细、不显示思考正文、不挂会话标签与 /use 指针。超长仍按字节分页接续。
  const wholeState = { lastText: '', committed: 0, lastSent: '' };
  // kind: 'live' = 带 <think> 状态行；'done' = 只留正文（收口页/终态，与 dsh-im finish 一致）。
  // 收口页尾部带上本会话定位码：企微引用只回传正文、不带消息 id，
  // 不写定位码时，引用最终答复会沿用上一次遗留的选择，落到别的会话。
  // 只在 done 收口页写；执行中的进度帧仍保持 `<think>状态</think>\n正文` 的干净样式。
  const wholeQuoteLine = () => {
    if (!sessionId) return '';
    const token = sessionToken(sessionId);
    return token ? `> 引用（回复）这条消息，之后直接发消息即可继续这个会话（定位码 ${token}）。` : '';
  };
  const wholeCompose = (body, kind = 'live') => {
    if (!wholeMode) return body;
    const answer = String(body == null ? '' : body);
    if (kind === 'done') {
      const quote = wholeQuoteLine();
      if (!quote) return answer;
      return answer ? `${answer}\n\n${quote}` : quote;
    }
    const status = String(wholeStatus() || '').trim().replace(/<\/?think>/gi, '');
    if (!status) return answer;
    // 与 dsh-im 的 streamContent 完全一致：有正文时闭合标签，没正文时只留 `<think>状态`。
    return answer ? `<think>${status}</think>\n${answer}` : `<think>${status}`;
  };
  const wholeBodyBudget = () => {
    const liveDeco = Buffer.byteLength(wholeCompose('', 'live'), 'utf8');
    const finalDeco = Buffer.byteLength(`\n\n${wholeQuoteLine()}`, 'utf8');
    const deco = Math.max(liveDeco, finalDeco) + 64;
    return Math.max(1000, STREAM_PAGE_MAX_BYTES - deco);
  };
  const takePrefixByBytes = (chars, maxBytes) => {
    let count = 0, bytes = 0;
    for (const ch of chars) {
      const size = Buffer.byteLength(ch, 'utf8');
      if (count > 0 && bytes + size > maxBytes) break;
      bytes += size; count += 1;
    }
    return count;
  };
  const wholeApply = async (fullText, final) => {
    const text = String(fullText == null ? '' : fullText);
    const chars = [...text];
    // 内容源切换（例如思考 → 正文）：新文本不是旧文本的追加，先把旧卡按当前内容
    // 收口，再开一张新卡从新内容开头写，避免把两种来源的字符拼在一起。
    if (wholeState.lastText && !text.startsWith(wholeState.lastText)) {
      const prevChars = [...wholeState.lastText];
      const remaining = prevChars.slice(wholeState.committed).join('');
      const closingId = currentStreamId;
      if (remaining && alive && closingId) {
        await reply(closingId, wholeCompose(remaining, 'done'), true).catch(() => undefined);
      }
      if (closingId) liveCardClose(closingId);
      if (!stopped) {
        const nextId = generateStreamId();
        const placeholder = wholeCompose('继续执行中…', 'live');
        try {
          await reply(nextId, placeholder, false);
          currentStreamId = nextId;
          wholeState.lastSent = placeholder;
          cardStartedAt = Date.now();
          lastFrameAt = Date.now();
          rejects = 0;
          alive = true;
          ledgerOpen(nextId, '');
        } catch (error) {
          alive = false;
          logger.warn?.('[wecom-addons] 全镜像换卡失败，后续改用主动消息兜底:', normalize(error).message);
          return;
        }
      }
      wholeState.committed = 0;
      wholeState.lastText = '';
    }
    wholeState.lastText = text;
    let guard = 0;
    while (guard++ < 2000) {
      const remainingChars = chars.slice(wholeState.committed);
      const fit = takePrefixByBytes(remainingChars, wholeBodyBudget());
      if (fit >= remainingChars.length) {
        // 剩余为空且非终态：推一帧 <think>状态行（正文还没出来、或工具开跑/结束时
        // 状态句会变）；内容没变则跳过，不空转刷帧。
        if (!remainingChars.length && !final) {
          const content = wholeCompose('', 'live');
          if (!content || content === wholeState.lastSent) break;
          if (await sendCore(content)) { wholeState.lastSent = content; liveCardBody(currentStreamId, ''); }
          break;
        }
        const body = remainingChars.join('') || (final ? '✅ 已完成 · 完整回复见下' : '（已全部镜像）');
        const content = wholeCompose(body, final ? 'done' : 'live');
        if (final) {
          if (!alive || !currentStreamId) throw new Error('wecom stream unavailable');
          await reply(currentStreamId, content, true);
          wholeState.lastSent = content;
          liveCardClose(currentStreamId);
        } else if (content !== wholeState.lastSent) {
          if (await sendCore(content)) {
            wholeState.lastSent = content;
            liveCardBody(currentStreamId, remainingChars.length ? remainingChars.join('') : '');
          }
        }
        break;
      }
      // 当前卡装满一页：原样收口（保留已写出正文），再开下一张卡续写剩余部分。
      // 已收口的页只留正文（去掉 <think> 状态行，不带到收口页）。
      const chunk = remainingChars.slice(0, fit).join('');
      if (alive && currentStreamId) {
        const closingId = currentStreamId;
        try { await reply(closingId, wholeCompose(chunk, 'done'), true); }
        catch (error) {
          const normalized = normalize(error);
          logger.warn?.(`[wecom-addons] 全镜像分页收口失败: ${normalized.message}`);
          alive = false;
        }
        liveCardClose(closingId);
      }
      wholeState.committed += fit;
      if (!stopped) {
        const nextId = generateStreamId();
        const placeholder = wholeCompose('（续）', 'live');
        try {
          await reply(nextId, placeholder, false);
          currentStreamId = nextId;
          wholeState.lastSent = placeholder;
          cardStartedAt = Date.now();
          lastFrameAt = Date.now();
          rejects = 0;
          alive = true;
          ledgerOpen(nextId, '');
        } catch (error) {
          alive = false;
          logger.warn?.('[wecom-addons] 全镜像续页开卡失败，后续改用主动消息兜底:', normalize(error).message);
          break;
        }
      } else {
        break;
      }
    }
  };
  const wholeCurrentRemaining = () => {
    try { return [...wholeState.lastText].slice(wholeState.committed).join(''); }
    catch { return ''; }
  };
  const rotateWholeCore = async () => {
    if (delivering || stopped) return currentStreamId;
    const chars = [...wholeState.lastText];
    const remaining = chars.slice(wholeState.committed).join('');
    const closedSegment = segmentNo;
    segmentNo += 1;
    const closingId = currentStreamId;
    if (closingId) {
      await reply(closingId, wholeCompose(remaining || '（继续执行中）', 'done'), true).catch(() => undefined);
      liveCardClose(closingId);
    }
    wholeState.committed = chars.length;
    if (stopped) {
      alive = false;
      logger.warn?.('[wecom-addons] 流式卡片轮换在 shutdown 后被跳过');
      return currentStreamId;
    }
    const nextId = generateStreamId();
    const placeholder = wholeCompose('（续）\n继续执行中…', 'live');
    try {
      await reply(nextId, placeholder, false);
      currentStreamId = nextId;
      wholeState.lastSent = placeholder;
      cardStartedAt = Date.now();
      lastFrameAt = Date.now();
      rejects = 0;
      alive = true;
      ledgerOpen(nextId, '');
      logger.warn?.(`[wecom-addons] 全镜像卡片轮换到第 ${segmentNo} 段 (chat=${chatId})`);
    } catch (error) {
      alive = false;
      logger.warn?.('[wecom-addons] 全镜像卡片轮换失败，final 将改用主动消息:', normalize(error).message);
    }
    return currentStreamId;
  };

  // 串行队列内执行：先收口当前卡，再（未被 stop/finish 时）开一张同预览的新卡。
  const rotateCore = async (headText) => {
    const closedSegment = segmentNo;
    segmentNo += 1;
    const closingId = currentStreamId;
    if (closingId) {
      await reply(closingId, `▣ 第 ${closedSegment} 段 · 任务仍在进行，继续见下一条 ↓`, true).catch(() => undefined);
      liveCardClose(closingId);
    }
    if (stopped) {
      alive = false;
      logger.warn?.('[wecom-addons] 流式卡片轮换在 shutdown 后被跳过');
      return currentStreamId;
    }
    const nextId = generateStreamId();
    try {
      await reply(nextId, headText || '继续执行中…', false);
      currentStreamId = nextId;
      cardStartedAt = Date.now();
      lastFrameAt = Date.now();
      rejects = 0;
      alive = true;
      ledgerOpen(nextId, headText || '继续执行中…');
      logger.warn?.(`[wecom-addons] 流式卡片轮换到第 ${segmentNo} 段 (chat=${chatId})`);
    } catch (error) {
      alive = false; // 无活卡，final 需走 notify 兜底
      logger.warn?.('[wecom-addons] 流式卡片轮换失败，final 将改用主动消息:', normalize(error).message);
    }
    return currentStreamId;
  };

  const sendCore = async (preview) => {
    if (!alive || !currentStreamId) return false;
    try {
      await reply(currentStreamId, preview, false);
      rejects = 0;
      lastFrameAt = Date.now();
      return true;
    } catch (error) {
      const normalized = normalize(error);
      if (Number.isFinite(normalized.errcode) && normalized.errcode !== 0) {
        rejects += 1;
        logger.warn?.(`[wecom-addons] 流式更新被拒 (${rejects}x): ${normalized.message}`);
        if (rejects >= 2) { alive = false; await rotateCore(preview); }
      } else {
        logger.warn?.(`[wecom-addons] 流式更新失败: ${normalized.message}`);
      }
      return false;
    }
  };

  const backgroundAction = () => {
    if (delivering || stopped || !alive || !currentStreamId) return undefined;
    // [孤儿修复 B] 任务早已结束但收口漏掉时，stop 定时器并静默，不再刷「任务仍在进行」。
    // 用最后一张卡的收口消息收尾，然后彻底停止；绝不新建下一段。
    if (Date.now() - lastExternalProgressAt >= STREAM_ORPHAN_WATCHDOG_MS) {
      stopped = true;
      delivering = true;
      if (timer) clearInterval(timer);
      const closingId = currentStreamId;
      if (closingId) {
        const content = wholeMode ? (wholeCurrentRemaining() || '（任务已结束，进度卡停止刷新）') : '（任务已结束，进度卡停止刷新）';
        enqueue(() => reply(closingId, content, true).catch(() => undefined).finally(() => liveCardClose(closingId)));
      }
      logger.warn?.('[wecom-addons] 进度卡孤儿看门狗触发：连续10分钟无外部进度，已自毁停止轮换');
      return undefined;
    }
    if (Date.now() - cardStartedAt >= rotateAfterMs) {
      if (wholeMode) return enqueue(() => (delivering || stopped ? undefined : rotateWholeCore()));
      return enqueue(() => (delivering || stopped ? undefined : rotateCore(previewText())));
    }
    if (Date.now() - lastFrameAt >= silentProbeMs) {
      if (wholeMode) return enqueue(() => (delivering || stopped ? undefined : wholeApply(wholeState.lastText, false)));
      return enqueue(() => (delivering || stopped ? undefined : sendCore(previewText() || '仍在执行中…')));
    }
    return undefined;
  };

  if (tickMs > 0) {
    timer = setInterval(() => { Promise.resolve(backgroundAction()).catch(() => undefined); }, tickMs);
    timer.unref && timer.unref();
  }

  let abandoned = false;
  return {
    start(streamId) { currentStreamId = streamId; ledgerOpen(streamId, ''); },
    currentId: () => currentStreamId,
    isAlive: () => alive,
    progress(preview) {
      if (delivering || stopped || !alive || !currentStreamId) return Promise.resolve();
      // 非 whole 模式空 preview 仍不推；whole 模式允许空正文（由工具流/占位装饰层决定内容）。
      if (!wholeMode && !preview) return Promise.resolve();
      lastExternalProgressAt = Date.now(); // [孤儿修复 B] 外部有进度推进，重置自毁倒计时
      if (wholeMode) {
        // 全镜像：preview 是完整正文；按字节上限分页、一页一张卡接续，绝不省略。
        return enqueue(() => (delivering || stopped ? undefined : wholeApply(preview, false)));
      }
      if (Date.now() - cardStartedAt >= rotateAfterMs) return enqueue(() => (delivering || stopped ? undefined : rotateCore(preview)));
      return enqueue(() => (delivering || stopped ? undefined : sendCore(preview)));
    },
    finishStream(text) {
      delivering = true;
      if (timer) clearInterval(timer);
      if (wholeMode) {
        return enqueue(async () => {
          if (!alive || !currentStreamId) throw new Error('wecom stream unavailable');
          return wholeApply(text, true);
        });
      }
      return enqueue(async () => {
        if (!alive || !currentStreamId) throw new Error('wecom stream unavailable');
        const r = await reply(currentStreamId, text, true);
        liveCardClose(currentStreamId);
        return r;
      });
    },
    stop() { stopped = true; if (timer) clearInterval(timer); },
    /** 主动收口（覆盖旧卡 / 刷新异常 / dispose 时）：停刷并对当前卡发 finish:true，
     *  保留当前页正文并附一句说明，避免卡片永远停在「正在使用…」。幂等、失败只告警。 */
    abandon(note) {
      if (abandoned) return Promise.resolve();
      abandoned = true;
      stopped = true;
      delivering = true;
      if (timer) clearInterval(timer);
      return enqueue(async () => {
        const id = currentStreamId;
        if (!id) return;
        const tail = String(note || '进度卡已停止刷新').replace(/<\/?think>/gi, '');
        let content;
        if (wholeMode) {
          const chars = [...wholeCurrentRemaining()];
          const maxBody = Math.max(200, STREAM_PAGE_MAX_BYTES - Buffer.byteLength(tail, 'utf8') - 32);
          const n = takePrefixByBytes(chars, maxBody);
          const kept = n >= chars.length ? chars.join('') : `${chars.slice(0, n).join('')}…`;
          content = kept ? `${kept}\n\n—— ${tail}` : tail;
        } else {
          content = `▣ ${tail}`;
        }
        try { await reply(id, content, true); }
        catch (e) { logger.warn?.('[wecom-addons] 进度卡主动收口失败: ' + normalize(e).message); }
        finally { liveCardClose(id); }
      });
    },
    isDelivering: () => delivering,
    wholeRemaining: () => wholeCurrentRemaining(),
  };
}

async function refreshStream(hub, sid) {
  if (hub.dead) return;
  const a = hub.api;
  const st = hub.liveState.get(sid);
  const s = hub.liveStream;
  if (!a || isClosedSafe(a) || !st || !s || s.sid !== sid || !s.frame || !s.supervisor) return;
  if (s.supervisor.isDelivering()) return; // 已收口：忽略 heartbeat 的残留 tick
  // 兜底：事件桥若在当前 ctx 收不到，直接从会话存储捞当前回合的 assistant 正文。
  // 只在非终态、且事件桥仍未累积到正文时调用，避免对已收口轮次多读一次。
  // 事件桥只要累积到「正文」或「思考」任一项，就说明它在本 ctx 正常工作，
  // 不必再走 page 兜底（深度思考模型会先长时间只吐 reasoning，若只看正文会
  // 在这个阶段反复空捞 page 并在 journal 刷 throwIfAborted）。
  // 全镜像终态（turn/end 已到）再兜一次 page：防止事件桥漏掉末尾正文导致
  // 进度卡停在半截（readLiveFromSession 只在 best 更长时覆盖，安全）。
  const terminalWhole = (st.done || st.error) && FEATURE.mirrorMode === 'whole';
  if (!st.done && !readLiveAnswer(sid).trim() && !readLiveThinking(sid).trim()) {
    await readLiveFromSession(hub, sid, st);
  } else if (terminalWhole) {
    await readLiveFromSession(hub, sid, st);
  }
  let text = streamText(st, sid, streamTextOpts(st));
  const wholeMode = FEATURE.mirrorMode === 'whole';
  // 会话标签：/say 发到别的会话、或订阅多会话时，卡片标注目标会话便于分辨。
  // whole（dsh-im 风格）不挂标签与 /use 指针，只保留 <think> 状态行 + 正文。
  if (s.tag && !wholeMode) text = `${s.tag}\n\n${text}`;
  try {
    if (st.done || st.error) {
      await s.supervisor.finishStream(text); // 终态/错误态：内部停 timer、禁后续 probe/rotate
      clearProgressCadence(sid);
      // 全镜像：终态成功收口后记下本轮已由进度卡完整镜像的正文，
      // 供 turnCompleteChunks 去重（避免同一份全文又在 turn-complete 通知里再发一遍）。
      if (FEATURE.mirrorMode === 'whole' && st.done && !st.error) {
        try {
          const body = readLiveAnswer(sid).trim();
          if (body) hub.wholeDelivered.set(sid, { body, at: Date.now() });
        } catch { }
      }
      clearLiveTextCjs(sid);
      a.journal.write({ event: 'wecom.live_stream', sid, done: true, error: st.error || undefined });
    } else {
      // 进度帧节流 + 编号（照抄 dsh-im thinking-cadence）：被节流则本 tick 跳过。
      const cadence = progressCadence(sid, FEATURE.progressThrottleSeconds, FEATURE.progressFrameNumbering);
      if (!cadence) return;
      // 全镜像：帧前缀会打破「新正文以上一帧为前缀」的增量比对，故不加前缀。
      if (!wholeMode) text = `${cadence.prefix}${text}`;
      await s.supervisor.progress(text);
      // 记录本次实际推送，供自适应刷新判断是否「新增字数达标」。
      st._lastPushAt = Date.now();
      st._lastPushLen = readLiveAnswer(sid).length + (wholeMode ? 0 : readLiveThinking(sid).length);
      a.journal.write({ event: 'wecom.live_stream', sid, steps: st.steps, tool: st.tool, tools: Array.isArray(st.tools) ? st.tools.length : 0, frame: cadence.frame, done: false });
    }
  } catch (e) {
    // 无活卡 / finish 被拒：主动收口（能收就收，收不了只告警）并退回「一条汇总」notify。
    try { await s.supervisor.abandon('上一次刷新失败，进度卡已停止；完整回复见下方。'); } catch { }
    hub.liveStream = null;
    const t = hub.liveTimers.get(sid);
    if (t) clearInterval(t);
    hub.liveTimers.delete(sid);
    clearProgressCadence(sid);
    // 失败参考号日志（ref 可按号搜索）
    const failure = wecomSendError(e, 'replyStream');
    try {
      let chats = [];
      try { chats = [...new Set(a.router.forSession(sid).map(b => b.id))]; } catch { }
      if (chats.length) a.notify(chats, text, 'live-progress', sid);
      // [排队治理 D] 进度流收口/刷新失败：正文进 deferred outbox 退避补发，防排队轮正文彻底丢失。
      // enqueueDeferred 按 (chat, round, partIndex) 幂等，与 reply() 分片补发（partIndex=i+1）用 0 区分。
      for (const chat of chats) enqueueDeferred(a, { chat, round: (s && s.streamId) || sid, partIndex: 0, text, ref: failure.referenceId });
      logDeliveryFailure(a.journal, 'wecom', failure, { chat_id: chats[0] || null, parse_mode: 'markdown' });
      a.journal.write({ event: 'wecom.live_stream.fallback', sid, reason: 'stream-unavailable', ref: failure.referenceId, error: String(e && e.message || e) });
    } catch { /* 兜底失败也不新建更多消息 */ }
  }
}

/** [排队治理 C] 排队消息轮到时开进度卡：从 hub.queueFrames[sid] FIFO 取出提交时缓存的入站帧，
 *  用新 streamId + 该 frame 开一张 finish:false 的进度卡并挂 supervisor，写 hub.liveStream。
 *  队列为空（来自网页端/API 的 turn）则不开卡，结果仍走官方投递。 */
async function openQueuedProgressCard(hub, sid) {
  if (hub.dead) return;
  const a = hub.api;
  const qf = hub.queueFrames.get(sid);
  if (!qf || !qf.length) return; // 非排队轮，交给既有流程（本轮没有 ack 卡，不会开进度卡）
  const item = qf.shift();
  if (!qf.length) hub.queueFrames.delete(sid);
  const frame = item && item.frame;
  if (!frame || !a || isClosedSafe(a)) return;
  const streamId = `stream_${randomUUID()}`;
  try {
    // [孤儿卡片修复] hub.liveStream 是单槽位：开新卡前先把上一张活卡收口（finish:true），
    // 不能只 stop()，否则旧卡永远停在上一条进度。
    const prevLive = hub.liveStream;
    if (prevLive && prevLive.supervisor) {
      try { await prevLive.supervisor.abandon('新的消息开始执行，本进度卡停止刷新，见下方新卡片。'); } catch { }
      try { a.journal.write({ event: 'wecom.live_stream.supervisor', sid, message: '开新排队卡前收口旧 supervisor' }); } catch { }
    }
    const wholeMode0 = FEATURE.mirrorMode === 'whole';
    await a.client.replyStream(frame, streamId, wholeMode0 ? '<think>正在思考中…' : '思考中…', false);
    const streamLogger = {
      warn: (...xs) => { try { a.journal.write({ event: 'wecom.live_stream.supervisor', level: 'warn', message: xs.map(x => String(x && x.message || x)).join(' ') }); } catch { } },
    };
    const wholeMode = FEATURE.mirrorMode === 'whole';
    const supervisor = createStreamSupervisor({
      client: a.client,
      frame,
      chatId: frame.chatid || (frame.from && frame.from.userid),
      generateStreamId: () => `stream_${randomUUID()}`,
      previewText: () => {
        const st = hub.liveState.get(sid);
        if (!st) return '思考中…';
        return streamText(st, sid, streamTextOpts(st));
      },
      wholeMode,
      wholeStatus: () => {
        const st = hub.liveState.get(sid);
        return wholeMode && st ? implicitStatusLine(st) : '';
      },
      sessionId: sid,
      logger: streamLogger,
    });
    supervisor.start(streamId);
    hub.liveStream = { sid, streamId, frame, queued: false, supervisor, tag: '' };
    a.journal.write({ event: 'wecom.live_stream.open', sid, streamId, queued: false, fromQueue: true });
  } catch (e) {
    const failure = wecomSendError(e, 'replyStream');
    try { a.journal.write({ event: 'wecom.live_stream.open', level: 'warn', fromQueue: true, ref: failure.referenceId, error: String(e && e.message || e) }); } catch { }
  }
}

/** 新会话首句自动命名：turn/start 时若有暂存首句且当前标题仍是 wecom-bot- 默认，
 *  则按内容分配序号并 pin。独立于流式进度开关，避免功能耦合。 */
function maybeAutoNameSession(hub, sid) {
  if (!FEATURE.autoTitleEnabled) return; // 一键关：关掉后不改名、不暂存首句（默认开）
  const pending = hub.pendingFirstPrompt && hub.pendingFirstPrompt[sid];
  if (!pending) return;
  if (!hub.autoNamed) hub.autoNamed = {};
  if (hub.autoNamed[sid]) return;
  hub.autoNamed[sid] = true; // 同步占位：同一会话连续消息不重复进入
  delete hub.pendingFirstPrompt[sid];
  void (async () => {
    try {
      // 只给「新会话」命名：当前标题仍是 bot 默认前缀 wecom-bot- 才动；
      // 已有自定义标题（如手工命名的旧会话）保持不动。
      let cur = '';
      try {
        const info0 = await hub.api.directory.describe(sid);
        cur = info0 && typeof info0 === 'object' ? (info0.title || '') : (typeof info0 === 'string' ? info0 : '');
      } catch { }
      if (cur && !cur.startsWith('wecom-bot-')) {
        hub.api.journal.write({ event: 'wecom.session.auto_title.skip', sid, title: cur, reason: 'already-titled' });
        return;
      }
      // 确认是未命名新会话后才分配序号（避免给老会话白占号）。
      const info = nextAutoTitle(pending.text, new Date());
      const sessions = hub.api.ctx && hub.api.ctx.get && hub.api.ctx.get('sessions');
      const titles = hub.api.ctx && hub.api.ctx.get && hub.api.ctx.get('sessionTitle');
      const live = sessions && sessions.get && sessions.get(sid);
      if (live && titles && typeof titles.rename === 'function') {
        titles.rename(live, info.title);
        hub.api.journal.write({ event: 'wecom.session.auto_title', sid, title: info.title, type: info.type, seq: info.seq, outcome: 'renamed' });
      } else {
        // 拿不到 live session：退回 renameSession 兜底层（可能失败，记 journal，不阻断）。
        const r = buildCommandApi(hub, hub.api).renameSession;
        if (r) await r(sid, info.title);
        hub.api.journal.write({ event: 'wecom.session.auto_title', sid, title: info.title, type: info.type, seq: info.seq, outcome: 'fallback' });
      }
    } catch (e) {
      hub.api.journal.write({ event: 'wecom.session.auto_title', sid, level: 'warn', error: String(e && e.message || e) });
    }
  })();
}

function registerHeartbeat(hub) {
  const { ctx } = hub.api;
  const keepOff = (off) => {
    if (typeof off === 'function') hub.ctxOffs.push(off);
    else if (off && typeof off.dispose === 'function') hub.ctxOffs.push(() => off.dispose());
  };

  // [正文镜像·写端] 用与进度卡同一个 ctx 监听 agent/assistant-stream。
  // agent 由 scope-filtered dispatch 注入，必须 { global: true }；按 agent.session.id
  // 累积（与官方 SessionAssistantStreamsListener 同构）。写读同模块同闭包，
  // 不再依赖 index.js 的跨模块 globalThis 桥。
  try {
    if (ctx && typeof ctx.on === 'function') {
      keepOff(ctx.on('agent/assistant-stream', ({ agent, frame } = {}) => {
        if (hub.dead) return;
        acceptAssistantFrame(agent && agent.session && agent.session.id, frame, hub.api && hub.api.journal, hub);
      }, { global: true }));
      try { hub.api.journal && hub.api.journal.write({ event: 'wecom.mirror.listen', pid: process.pid, ok: true }); } catch { }
    }
  } catch (e) {
    try { hub.api.journal && hub.api.journal.write({ event: 'wecom.mirror.listen', pid: process.pid, ok: false, error: String(e && e.message || e) }); } catch { }
  }

  keepOff(ctx.on('session/event', (session, event) => {
    if (hub.dead) return;
    const sid = session && session.id;
    if (!sid || !event || !event.type) return;
    // 会话自动命名独立于流式进度开关：turn/start 时先尝试命名，再走进度逻辑。
    if (event.type === 'turn/start') {
      try { maybeAutoNameSession(hub, sid); } catch { }
    }
    if (!FEATURE.liveProgressEnabled) return;

    if (event.type === 'turn/start') {
      // [排队修复] 当前卡若是排队消息预留的卡（queued:true），这一轮就是它等的那一轮：
      // 解除标记，本轮 turn/end 才能正常 finish 收口（否则会被当成「再下一轮的卡」永不收口）。
      const _live0 = hub.liveStream;
      if (_live0 && _live0.sid === sid && _live0.queued) _live0.queued = false;
      // [排队治理 C] 该轮若来自排队消息：从 queueFrames 按 FIFO 取出入站帧，新开一张进度卡。
      // 提交时的静态回执不占 liveStream，故这里新卡不会覆盖任何在跑的卡。
      void openQueuedProgressCard(hub, sid);
      const prev = hub.liveTimers.get(sid);
      if (prev) { clearInterval(prev); hub.liveTimers.delete(sid); }
      hub.wholeDelivered.delete(sid); // 新一轮开始：清掉上一轮的全镜像去重记录
      const st = hub.liveState.get(sid) || { start: Date.now(), steps: 0, tool: '', tools: [] };
      if (!Array.isArray(st.tools)) st.tools = [];
      st.error = ''; // 新一轮开始，清掉上一轮的中断态
      hub.liveState.set(sid, st);
      const iv = Math.max(2, Math.min(60, Number(FEATURE.progressRefreshSeconds) || 10)) * 1000;
      const timer = setInterval(() => { void refreshStream(hub, sid); }, iv);
      timer.unref && timer.unref();
      hub.liveTimers.set(sid, timer);
      return;
    }

    // step/tool 事件可能在 turn/start 之前到达（本会话实际日志如此）；
    // 懒初始化 state + timer，保证「一个消息块」始终有状态可刷新。
    // [刷屏修复] turn/start 迟到时的兜底：这一轮早已结束（st.done / st.error）后，
    // 不能再用同一份 st 开新 timer/继续刷新旧卡，否则旧轮背景状态会无限刷。
    const ensure = () => {
      let st = hub.liveState.get(sid);
      if (!st) { st = { start: Date.now(), steps: 0, tool: '', tools: [], error: '' }; hub.liveState.set(sid, st); }
      if (!Array.isArray(st.tools)) st.tools = [];
      if (st.done || st.error) return st;
      if (!hub.liveTimers.has(sid)) {
        const iv = Math.max(2, Math.min(60, Number(FEATURE.progressRefreshSeconds) || 10)) * 1000;
        const timer = setInterval(() => { void refreshStream(hub, sid); }, iv);
        timer.unref && timer.unref();
        hub.liveTimers.set(sid, timer);
      }
      return st;
    };
    if (event.type === 'step/start') {
      const st = ensure();
      if (!st.done && !st.error) st.steps += 1;
      return;
    }
    if (event.type === 'tool/call') {
      const st = ensure();
      if (!st.done && !st.error) {
        const d = event.data || {};
        const name = d.name || d.toolName || event.toolName || event.name || '';
        st.tool = name;
        const callId = String(d.callId || event.callId || '');
        const entry = callId ? st.tools.find((t) => t.callId === callId) : null;
        if (entry) {
          entry.name = name || entry.name;
        } else {
          st.tools.push({
            callId,
            name: name || 'tool',
            brief: toolArgBrief(name, d.arguments != null ? d.arguments : (d.args != null ? d.args : d.input)),
            state: 'running',
            start: Number(event.time) || Date.now(),
            end: 0,
          });
          if (st.tools.length > 300) st.tools.splice(0, st.tools.length - 300);
        }
        // whole（隐式状态）：工具一开跑就刷新状态行（正在使用X…）；正在跑多个时取最后一个。
        if (FEATURE.mirrorMode === 'whole') void refreshStream(hub, sid);
      }
      return;
    }
    // 工具结果：按 callId 找回对应调用，标记完成/失败并记耗时（失败附一行原因）。
    if (event.type === 'tool/result') {
      const st = ensure();
      if (!st.done && !st.error) {
        const d = event.data || {};
        const msg = d.message || {};
        const callId = String(msg.toolCallId || (msg.source && msg.source.callId) || d.callId || '');
        let entry = callId ? st.tools.find((t) => t.callId === callId) : null;
        if (!entry) {
          for (let i = st.tools.length - 1; i >= 0; i--) {
            if (st.tools[i].state === 'running') { entry = st.tools[i]; break; }
          }
        }
        if (entry) {
          const failed = msg.isError === true || Boolean(d.error);
          entry.state = failed ? 'error' : 'done';
          entry.end = Number(event.time) || Date.now();
          if (failed) entry.error = toolErrorBrief(msg, d.error);
        }
        if (FEATURE.mirrorMode === 'whole') void refreshStream(hub, sid);
      }
      return;
    }
    // [任务清单镜像] todo_write 工具每次成功调用都会 append 一条 'todo/write'
    // 事件，data.todos 是「整份清单」（元素 {content,status}），每次整表替换、
    // 无需累加（PTC 子调用也统一产出该事件，故不解析 tool/call.arguments）。
    // 供进度卡任务清单镜像开关展示「清单 + 状态刷新」（可与任意正文模式叠加）。
    if (event.type === 'todo/write') {
      const list = event.data && Array.isArray(event.data.todos) ? event.data.todos : [];
      const st = ensure();
      st.todos = list.map((t) => ({
        content: String((t && t.content) || ''),
        status: String((t && t.status) || 'pending'),
      }));
      // 任务清单镜像开着时，状态一变就刷一帧（关掉则只更新数据，不额外打扰）。
      if (FEATURE.todoMirrorEnabled) void refreshStream(hub, sid);
      return;
    }
    if (event.type === 'turn/end') {
      const st = ensure();
      // 错误/中断态：reason.kind 为 cancelled/error/failed 时不再停在「思考中…」。
      const data = event.data || {};
      const reason = data.reason && typeof data.reason === 'object' ? data.reason.kind : data.reason;
      if (reason && reason !== 'completed') {
        st.error = String(reason);
        try { hub.api.journal && hub.api.journal.write({ event: 'wecom.live_stream.interrupted', sid, reason }); } catch { }
      } else {
        st.done = true;
      }
      // [排队修复] 当前这张卡若标着 queued:true，是排队消息预留给「下一轮」的，
      // 本轮（前一轮）的 turn/end 绝不碰它：不 finish、不清 state/timer、不置空 liveStream。
      // 否则排队轮真正开跑后无活卡可刷、无 state 可镜像（正文/流式进度全丢）。
      const _live = hub.liveStream;
      if (_live && _live.sid === sid && _live.queued) {
        try { hub.api.journal && hub.api.journal.write({ event: 'wecom.live_stream.turn_end_deferred', sid, reason: 'queued-card-belongs-to-next-turn' }); } catch { }
        return;
      }
      // 最后一次原地刷新（finish:true 收口），随后清 timer/state/stream
      void refreshStream(hub, sid).finally(() => {
        const t = hub.liveTimers.get(sid);
        if (t) clearInterval(t);
        hub.liveTimers.delete(sid);
        hub.liveState.delete(sid);
        // [排队修复] refresh 期间可能被排队消息覆盖成新卡（queued:true）：
        // 只置空「仍是本轮这张」的 stream，绝不误清下一轮的预留卡。
        const _cur = hub.liveStream;
        if (_cur && _cur.sid === sid && !_cur.queued && _cur === _live) hub.liveStream = null;
      });
    }
  }));
}

/* ------------------------------------------------------------------ *
 * 2) /push 队列
 * ------------------------------------------------------------------ */
async function pushFileToChat(hub, chat, filePath) {
  const a = hub.api;
  const p = String(filePath || '').trim();
  if (!p) return { ok: false, error: '缺少文件路径' };
  const norm = pathMod.resolve(p);
  const normLower = norm.toLowerCase();
  // 兼容默认 outbox + 环境变量追加的旧白名单，同时自动放行各 Workspace 的产物目录。
  const allowed = ALLOWED_DIRS.some((d) => {
    const dl = d.toLowerCase().replace(/[\\\/]+$/, '');
    return normLower === dl || normLower.startsWith(dl + pathMod.sep);
  }) || allowedDirs(a).some((d) => isPathWithinDir(norm, d));
  if (!allowed)
    return { ok: false, error: '出于安全仅允许推送白名单目录内的文件（工作区 01_产物/02_脚本/06_数据，默认 DSH_HOME/wecom-bot/outbox，可用 WECOM_ADDONS_ALLOWED_DIRS 追加）' };
  if (!fs.existsSync(norm)) return { ok: false, error: '文件不存在：' + norm };
  const buf = fs.readFileSync(norm);
  const filename = pathMod.basename(norm);
  const up = await a.client.uploadMedia(buf, { type: 'file', filename });
  const mediaId = up && up.media_id ? up.media_id : up;
  if (!mediaId) return { ok: false, error: 'uploadMedia 未返回 media_id' };
  const ack = await a.client.sendMessage(chat, { msgtype: 'file', file: { media_id: mediaId } });
  a.journal.write({ event: 'push.send.ack', chat, filename, mediaId, ack: JSON.stringify(ack).slice(0, 500) });
  return { ok: true, filename, size: buf.length };
}

function registerPushQueue(hub) {
  if (hub.pushQueueTimer) { clearInterval(hub.pushQueueTimer); hub.pushQueueTimer = null; }
  const timer = setInterval(async () => {
    if (hub.dead) return;
    const a = hub.api;
    if (!a || isClosedSafe(a) || !fs.existsSync(PUSH_QUEUE)) return;
    try {
      const stat = fs.statSync(PUSH_QUEUE);
      if (stat.size <= hub.pushQueueOffset) return;
      const text = fs.readFileSync(PUSH_QUEUE, 'utf8');
      const lines = text.split('\n');
      let bytePos = 0;
      for (const line of lines) {
        const lineLen = Buffer.byteLength(line, 'utf8') + 1;
        const isPending = bytePos >= hub.pushQueueOffset && line.trim() && !line.includes('"done"');
        bytePos += lineLen;
        if (!isPending) continue;
        let req;
        try { req = JSON.parse(line); } catch { continue; }
        if (!req || !req.path) continue;
        try {
          const chat = String(req.chat || PUSH_ADMIN_CHAT || '').trim();
          const r = chat ? await pushFileToChat(hub, chat, req.path) : { ok: false, error: 'push-queue 缺少 chat（可在队列行里写 chat，或设置 WECOM_ADDONS_ADMIN_CHAT）' };
          a.journal.write({ event: 'push.queue', ok: r.ok, path: req.path, error: r.error });
        } catch (e) {
          a.journal.write({ event: 'push.queue', ok: false, path: req.path, error: String(e && e.message || e) });
        }
      }
      hub.pushQueueOffset = stat.size;
    } catch (e) {
      a.journal.write({ event: 'push.queue', level: 'warn', error: String(e && e.message || e) });
    }
  }, 5000);
  timer.unref && timer.unref();
  hub.pushQueueTimer = timer;
}

/* ------------------------------------------------------------------ *
 * 4) 图片入站 + 聚合
 * ------------------------------------------------------------------ */
function collectImages(message) {
  const body = message.frame && message.frame.body;
  if (!body) return [];
  const one = (item) => {
    const img = item && item.image;
    if (img && typeof img.url === 'string')
      return { url: img.url, ...(typeof img.aeskey === 'string' ? { aeskey: img.aeskey } : {}) };
    return null;
  };
  const out = [];
  if (body.msgtype === 'image') { const x = one(body); if (x) out.push(x); }
  else if (body.msgtype === 'mixed' && Array.isArray(body.mixed && body.mixed.msg_item)) {
    for (const it of body.mixed.msg_item) if (it && it.msgtype === 'image') { const x = one(it); if (x) out.push(x); }
  }
  return out;
}

async function imagePartsFor(hub, message, round, images) {
  const a = hub.api;
  const parts = [];
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    let buf;
    try {
      const got = await a.client.downloadFile(img.url, img.aeskey);
      // SDK 可能返回裸 Buffer，也可能返回 { buffer }。裸 Buffer 自带 .buffer
      // （底层 ArrayBuffer），必须优先判 Buffer.isBuffer，否则会把 ArrayBuffer
      // 当图片数据、buf.length 为 undefined 而误判「图片为空」。
      buf = Buffer.isBuffer(got) ? got : (got && Buffer.isBuffer(got.buffer) ? got.buffer : (got && got.buffer) || got);
    } catch (error) {
      a.journal.write({ event: 'wecom.image.download', level: 'warn', roundId: round.id, error: String(error && error.message || error) });
      return { error: `${a.title('⚠️', '图片下载失败')}\n\n第 ${i + 1} 张图无法获取（可能已过期）。请重发或改用文字说明。` };
    }
    if (!buf || !buf.length || buf.length > MAX_IMAGE_BYTES)
      return { error: `${a.title('⚠️', '图片过大或为空')}\n\n第 ${i + 1} 张图超过 4MB，请压缩后重发。` };
    let mediaType = 'image/jpeg';
    if (buf[0] === 0x89 && buf[1] === 0x50) mediaType = 'image/png';
    else if (buf[0] === 0x52 && buf[1] === 0x49) mediaType = 'image/webp';
    else if (buf[0] === 0x47 && buf[1] === 0x49) mediaType = 'image/gif';
    parts.push({ type: 'image', mediaType, data: buf.toString('base64') });
  }
  return { parts };
}

/* ------------------------------------------------------------------ *
 * 4b) 文件入站：落盘 + 交给模型自有工具解析
 * ------------------------------------------------------------------ */
// 入站文件落盘目录：WECOM_ADDONS_INBOUND_DIR 覆盖优先；否则当前 Workspace 的 01_产物/inbox；
// 没有可用 Workspace 时回退旧目录 DSH_HOME/wecom-bot/inbox。
const INBOUND_DIR = process.env.WECOM_ADDONS_INBOUND_DIR
  ? pathMod.resolve(expandHomePath(process.env.WECOM_ADDONS_INBOUND_DIR))
  : '';
function inboundDir(api) {
  if (INBOUND_DIR) return INBOUND_DIR;
  const root = workspaceRoots(api)[0];
  return root ? pathMod.join(root, '01_产物', 'inbox') : pathMod.join(DSH_DATA_HOME, 'wecom-bot', 'inbox');
}
const MAX_INBOUND_BYTES = 100 * 1024 * 1024; // 100MB 上限，防止一次下载撑爆工作区

function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return String(n);
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}

// 把企微文件名收敛成安全的文件名（去掉路径分隔符与控制字符），保留中文/空格/常见符号。
function sanitizeInboundName(name, fallbackExt) {
  let base = String(name || '').trim();
  try { base = decodeURIComponent(base); } catch { }
  base = base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').slice(0, 120);
  if (!base || base === '.' || base === '..') base = 'inbound' + (fallbackExt || '');
  return base;
}

// 下载后的文件落盘到 <工作区>/01_产物/inbox/<时间戳>_<随机>_<原名>（或 env / 回退目录），返回 {path,name}。
// 该文件位于 DSH 工作区内，模型可用 read / office / read_image 等工具自行打开解析。
function saveInboundFile(buf, suggestedName, api) {
  try {
    if (!buf || !buf.length || buf.length > MAX_INBOUND_BYTES) return null;
    const dir = pathMod.resolve(inboundDir(api));
    fs.mkdirSync(dir, { recursive: true });
    const ext = pathMod.extname(String(suggestedName || '')) || '';
    const name = sanitizeInboundName(suggestedName, ext);
    const d = new Date();
    const ts = d.toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
    const file = `${ts}_${randomUUID().slice(0, 8)}_${name}`;
    const full = pathMod.join(dir, file);
    fs.writeFileSync(full, buf);
    return { path: full, name };
  } catch (e) {
    try { globalThis.__wecomJournalWarn && globalThis.__wecomJournalWarn('saveInboundFile', e && e.message || e); } catch { }
    return null;
  }
}

// 生成给模型的提交内容：带本地绝对路径 + 解析要求；用户附带的文字说明原样附加。
function buildFilePrompt(saved, caption) {
  let p = `用户从企业微信发来一个文件，已保存到本地：\n路径：${saved.path}\n文件名：${saved.name}\n`
    + `请用你自己的工具打开并读取该文件（PDF 用 office/PDF 解析，Word/Excel 用 office skill，图片用 read_image），`
    + `然后回答用户的问题或按要求处理。若用户没有附带问题，就简要说明文件是什么、内容摘要是什么。`;
  if (caption) p += `\n\n用户的附带说明：${caption}`;
  return p;
}

async function flushImageBatch(hub, chat, reason) {
  const a = hub.api;
  const b = hub.imageBatches.get(chat);
  if (!b || !b.parts.length) return;
  if (b.timer) clearTimeout(b.timer);
  hub.imageBatches.delete(chat);
  const anchor = b.anchor;
  const caption = (b.caption || '').trim();
  const content = [...b.parts, ...(caption ? [{ type: 'text', text: caption }] : [])];
  a.journal.write({ event: 'wecom.image.batch', roundId: anchor.round.id, reason, images: b.parts.length, hasCaption: Boolean(caption) });
  await a.applyQuotedSession(anchor.message, anchor.round);
  if (a.isStale(anchor.ticket)) return;
  if (FEATURE.liveProgressEnabled) {
    try { const t = await a.currentTarget(anchor.message); if (t && t.sessionId) hub.promptPending = { round: anchor.round, sid: t.sessionId }; } catch { }
  }
  await a.submitPrompt(anchor.message, anchor.round, content);
}

function armImageBatch(hub, chat) {
  const b = hub.imageBatches.get(chat);
  if (!b) return;
  if (b.timer) clearTimeout(b.timer);
  b.timer = setTimeout(() => { void flushImageBatch(hub, chat, 'timeout'); }, (Number(FEATURE.imageBatchWindowMinutes) || 1) * 60000);
  b.timer.unref && b.timer.unref();
}

/* ------------------------------------------------------------------ *
 * 5) /task
 * ------------------------------------------------------------------ */
async function handleTask(hub, message, round, content) {
  const a = hub.api;
  const taskDir = taskDirectory();
  const taskText = content.slice(5).trim();
  const LIST_RE = /^(list|ls|列表|清单|看看|查看|所有|全部)[\s,，:：]*(.*)$/i;
  const listMatch = taskText.match(LIST_RE);
  if (listMatch) {
    const extra = (listMatch[2] || '').trim();
    let dump = '';
    try {
      const names = fs.readdirSync(taskDir).filter(n => n.toLowerCase().endsWith('.md'));
      const parts = [];
      for (const n of names) {
        let raw;
        try { raw = fs.readFileSync(pathMod.join(taskDir, n), 'utf8'); } catch { continue; }
        const fmEnd = raw.indexOf('\n---', 3);
        const fm = fmEnd > 0 ? raw.slice(0, fmEnd) : raw.slice(0, 800);
        parts.push(`<<<FILE: ${n}>>>\n${fm}`.replace(/\r\n/g, '\n'));
      }
      dump = parts.join('\n\n');
    } catch (e) {
      await a.replyBase(message, round, `${a.title('⚠️', '读取任务目录失败')}\n\n${String(e && e.message || e).slice(0, 200)}`);
      a.rounds.complete(round, 'command');
      return true;
    }
    if (!dump) {
      await a.replyBase(message, round, `${a.title('📋', '任务列表为空')}\n\nTaskNotes\\Tasks 目录里还没有任务。`);
      a.rounds.complete(round, 'command');
      return true;
    }
    const now = new Date();
    const p2 = (x) => String(x).padStart(2, '0');
    const today = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`;
    const prefixedList = [
      `【Obsidian任务查询】现在是 ${today} ${p2(now.getHours())}:${p2(now.getMinutes())}（本地时间）。`,
      '下面是 Obsidian TaskNotes 任务库（TaskNotes/Tasks/）里每个任务笔记的 frontmatter 原文。',
      '',
      '请按下面的口径筛选并用简洁的中文列表回答，**不要写文件、不要修改任何内容**：',
      extra ? `筛选用户的补充条件：${extra}`
        : '用户未给补充条件，按默认口径：时间基准取 scheduled（没有则取 due）；范围是「今天起 3 天内」即 [今天, 今天+3天)，包含今天；默认排除 status=done 的任务。',
      '排序：按时间升序。',
      '每条一行：`时间 标题` + 必要的状态/优先级/项目。',
      '若无匹配任务，直接说「这三天没有任务」。',
      '如果用户补充条件里提到"已完成/全部/所有"，则不要排除 done。',
      '',
      '任务 frontmatter 原文如下：',
      dump,
    ].join('\n');
    await a.submitPrompt(message, round, prefixedList);
    return true;
  }
  if (!taskText) {
    await a.replyBase(message, round, [
      `${a.title('📝', '/task 用法')}`, '',
      '**新建任务**：`/task 明天下午3点前交月度复盘 高优先级 项目=投资系统`',
      '**查看列表**：`/task list`（默认今天起 3 天内）',
      '  · `/task list 本周全部`、`/task 列表 只未完成的`、`/task ls 摩羯项目`',
      '', '写入/查询都会解析自然语言后自动执行。',
    ].join('\n'));
    a.rounds.complete(round, 'command');
    return true;
  }
  const prefixed = [
    '【Obsidian任务写入】请解析下面的自然语言，按 TaskNotes 插件格式写入 Obsidian Vault 的 TaskNotes/Tasks/ 目录。',
    `Vault 绝对路径：${pathMod.resolve(taskDir, '..', '..')}`,
    '任务目录：' + taskDir,
    'frontmatter 字段与取值：',
    '  title：等于文件名（不含 .md），取任务主干',
    '  tags：固定 ["task"]',
    '  status：open / in-progress / done，默认 open',
    '  priority：none / low / normal / high，默认 normal（"高/紧急/high"→high，"低/low"→low）',
    '  scheduled：计划日，格式 YYYY-MM-DDTHH:MM 或 YYYY-MM-DD，默认今天；解析"明天/后天/周X/具体日期/点/时"等表达',
    '  due：截止日（仅当原文明确"截止/前/by/due"时才写），格式 YYYY-MM-DD',
    '  timeEstimate：占用时长（分钟）。原文出现起止时间时必须写，值为 (结束-开始) 的分钟数。',
    '  timeEntries：当原文给出明确的起止时间段时，写 [{startTime, endTime, description}]（ISO 带时区），逐段记录占用。',
    '  recurrence：原文有"每天/每周/重复周期"时，写 RRULE 字符串。',
    '  dateCreated / dateModified：都填当前本地时间 ISO（如 2026-11-09T15:30:00+08:00）',
    '文件名用标题命名；若已存在同名文件，追加 -HHMMSS 时间戳后缀避免覆盖。',
    '识别不到的字段不要臆造；项目用 +项目名 或 项目=xxx 提取为 projects 字段（YAML 数组），标签用 #标签 或 标签=xxx 追加到 tags。',
    '写完后用一行回执说明：写入的文件路径、识别到的 标题/计划日/截止日/优先级/项目/标签、占用时段与时长。',
    '', '自然语言内容如下：', taskText,
  ].join('\n');
  await a.submitPrompt(message, round, prefixed);
  return true;
}

/* ------------------------------------------------------------------ *
 * 5) 文字直接回答提问 / 审批（免验证码、免先点「自己回答」）
 * ------------------------------------------------------------------ */
async function handleQuestionText(hub, message, round, content) {
  const a = hub.api;
  const tgt = await a.currentTarget(message);
  if (!tgt.sessionId || !a.interactions.hasQuestion(tgt.sessionId)) return false;
  const state = [...a.interactions.questions.values()].find(s => s.active() && s.sessionId === tgt.sessionId);
  if (!state) return false;
  const firstUnanswered = state.questions.find(q => !(state.answers && state.answers.has(q.id))) || state.questions[0];
  const parsed = parseAnswer(firstUnanswered, content);
  if (!parsed.ok) return false;
  if (state.answers && state.answers.set) state.answers.set(firstUnanswered.id, parsed.item);
  const answered = state.questions.map(q => (state.answers && state.answers.get && state.answers.get(q.id)) || (q.id === firstUnanswered.id ? parsed.item : undefined)).filter(Boolean);
  a.journal.write({ event: 'wecom.question.answer', roundId: round.id, sessionId: state.sessionId, questionId: firstUnanswered.id, answer: parsed.item, via: 'text' });
  const result = await state.submit({ answers: answered });
  await a.replyBase(message, round, result === 'closed' ? a.title('⚠️', '提问已失效') : a.title('✅', '答案已提交给 DSH'));
  a.rounds.complete(round, 'answered');
  return true;
}

async function handleApprovalText(hub, message, round, content) {
  const a = hub.api;
  const APPROVE = /^(允许|同意|批准|通过|ok|okay|yes|y|是|好|行|可以|approve)$/i;
  const DENY = /^(拒绝|不同意|不批准|不通过|否|不行|不可以|no|n|deny|reject)$/i;
  const verdict = APPROVE.test(content) ? 'allowed-once' : DENY.test(content) ? 'rejected' : null;
  if (!verdict) return false;
  const ap = [...a.interactions.approvals.values()].find(s => s.active() && s.privateChats && s.privateChats.has(message.chat));
  if (!ap) return false;
  const permitted = await a.directory.permitted(ap.sessionId);
  if (!permitted || !a.getPolicy().isAdmin(message.user)) return false;
  const result = await ap.submit(verdict);
  a.journal.write({ event: 'dsh.approval.answer', roundId: round.id, sessionId: ap.sessionId, outcome: verdict, submission: result, via: 'text' });
  await a.replyBase(message, round, result === 'closed' ? '⚠️ 审批已失效'
    : (verdict === 'allowed-once' ? '✅ 已允许本次工具调用' : '🚫 已拒绝本次工具调用'));
  a.rounds.complete(round, 'approved-text');
  return true;
}

/* ------------------------------------------------------------------ *
 * 18 个自有命令的适配层（全部走 ctx，不改原始插件的 runtime.js）
 * ------------------------------------------------------------------ */
/**
 * commands.cjs 热替换（2026-11-17）：按 mtime 自动清 require.cache。
 *
 * 背景：commands.cjs 过去在模块加载时被 require 进进程缓存，改命令逻辑/帮助文案
 * 必须重启宿主才生效。这里改成「每次取用时按 mtime 判断，变了就替换」。
 *
 * 约定（务必遵守）：commands.cjs 必须保持**无模块级可变状态**（纯函数 + const 常量），
 * 批量缓冲等状态放在 hub 上；否则热替换会重置状态，产生随热更新次数漂移的 bug。
 *
 * 安全：只有新模块**解析成功**才替换 _cmds；解析失败保留旧模块并写一次告警（去重），
 * 不会像裸 delete+require 那样把正在工作的模块清空。
 *
 * 限制：只热替换 commands.cjs；addons.cjs 自身改动仍需重启宿主（自举只能一次）。
 *       命令名的菜单正则写死在本文件 :1535，新增命令名仍需改本文件 + 重启。
 */
const COMMANDS_PATH = pathMod.join(__dirname, 'commands.cjs');
let _cmds = null;
let _cmdsMtime = 0;
let _cmdsPath = '';
let _cmdsWarnKey = '';
function getAddonCommands(journal, file) {
  const target = file || COMMANDS_PATH;
  let st = null;
  try { st = fs.statSync(target); } catch { /* 文件暂不可读：沿用旧模块 */ }
  const mtime = st ? st.mtimeMs : _cmdsMtime;
  // 文件没变（同路径 + 同 mtime）直接返回缓存；路径变了也视为失效。
  if (_cmds && (!st || (mtime === _cmdsMtime && target === _cmdsPath))) return _cmds;
  try {
    const resolved = require.resolve(target);
    delete require.cache[resolved];
    const next = require(resolved);
    _cmds = next;
    _cmdsMtime = mtime;
    _cmdsPath = target;
    _cmdsWarnKey = '';
    return _cmds;
  } catch (e) {
    const key = String(mtime) + '|' + String(e && e.message || e);
    if (key !== _cmdsWarnKey) {
      _cmdsWarnKey = key;
      try { if (journal && journal.write) journal.write({ event: 'wecom.commands.hotreload', level: 'warn', error: String(e && e.message || e), retained: Boolean(_cmds) }); } catch { }
    }
    return _cmds; // 失败回退到旧模块（首次加载失败则为 null，与旧行为一致）
  }
}

function buildCommandApi(hub, api) {
  const ctx = api.ctx;
  const service = (name) => { try { return ctx.get ? ctx.get(name) : undefined; } catch { return undefined; } };
  return {
    journal: api.journal,
    rounds: api.rounds,
    directory: api.directory,
    router: api.router,
    currentTarget: api.currentTarget,
    getPolicy: api.getPolicy,
    getService: service,
    state: hub, // /cleanup 的预览缓冲等
    /** 会话切换串行锁：把同一会话的绑定/切换操作排队，防快速连点竞态。 */
    withBindingLock: (chat, operation) => withBindingLock(MENU_SNAPSHOT_STATE, String(chat), operation),

    /** 会话收藏夹：当前 chat 的多个已保存会话。 */
    favorites: (chat) => favoriteList(chat),
    favoriteAdd: (chat, id, label) => favoriteAdd(chat, id, label),
    favoriteRemove: (chat, token) => favoriteRemove(chat, token),
    favoriteActivate: (chat, token) => favoriteActivate(chat, token),
    /** /send 提交合并后的批次用 */
    submitPrompt: (message, round, content) => api.submitPrompt(message, round, content),

    /** /say：把一句话直接投进指定会话（mode:'queue'）。
     *  与官方 submitPrompt 的区别是：不绑定当前对话、不占用本轮的 round，
     *  被发会话跑完后由官方 onTurnEnd → recipients() 走订阅关系把结果发回来。 */
    async queuePrompt(sessionId, text) {
      const sc = ctx.sessionController;
      if (!sc || typeof sc.prompt !== 'function') throw new Error('当前 DSH 没有可用的 prompt 接口。');
      const controller = new AbortController();
      return await sc.prompt({
        sessionId,
        requestId: randomUUID(),
        mode: 'queue',
        content: [{ type: 'text', text: String(text) }],
      }, controller.signal);
    },

    /** /say：取会话标题，用于回执里标明发给了谁。 */
    async describeSession(sessionId) {
      try { return await api.directory.describe(sessionId); } catch { return undefined; }
    },

    /** /say：该对话是否已订阅目标会话（决定回执里要不要提示先 /subscribe）。 */
    isSubscribed(chat, sessionId) {
      try { return isSubscriberChat(chat, sessionId); } catch { return false; }
    },
    bindingKeyFor: (message) => `${message.chatType === 'group' ? 'group' : 'user'}:${message.chatType === 'group' ? message.chat : message.user}`,

    /** 模型目录：直接问 DSH，无需 models 服务。
     *  DSH 0.3.0-rc.1 起目录挂在 modelController.catalog()，
     *  旧的 sessionController.modelCatalog() 已删除（会报 "is not a function"）。 */
    async models() {
      const mc = service('modelController');
      if (mc && typeof mc.catalog === 'function') return await mc.catalog();
      const sc = ctx.sessionController;
      if (sc && typeof sc.modelCatalog === 'function') return await sc.modelCatalog();
      throw new Error('当前 DSH 版本未提供 modelController.catalog()');
    },

    /** 当前会话的模型选择 */
    async currentSelection(sessionId) {
      try {
        const agent = await ctx.sessionController.resolveAgent(sessionId);
        const s = agent && (agent.agent ? agent.agent.session : agent.session);
        const sel = s && s.modelSelection;
        if (sel) return { provider: sel.provider, model: sel.model, reasoningEffort: sel.reasoningEffort };
      } catch { }
      try {
        const def = ctx.get('agentDefaultModel');
        const cur = def && typeof def.currentSelection === 'function' ? def.currentSelection() : undefined;
        if (cur) return { provider: cur.provider, model: cur.model, reasoningEffort: cur.reasoningEffort };
      } catch { }
      return undefined;
    },

    async selectModel(sessionId, selection) {
      return await ctx.sessionController.selectModel({
        sessionId, provider: selection.provider, model: selection.model,
        ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      });
    },

    async resolveAgent(sessionId) {
      try { return await ctx.sessionController.resolveAgent(sessionId); }
      catch (e) { return { error: { message: String(e && e.message || e) } }; }
    },

    /** Agent Preset 目录（DSH 的 agentPresets 注册表）。没有注册表就返回空列表。 */
    async presets() {
      const registry = service('agentPresets');
      if (!registry || typeof registry.list !== 'function') return { items: [], defaultId: '' };
      const rows = await registry.list();
      const defaultId = await registry.resolve().then(r => r && r.id).catch(() => '');
      return {
        defaultId: defaultId || '',
        items: (rows || []).map(r => ({
          id: r.id,
          label: r.name || r.id,
          ...(r.description ? { description: r.description } : {}),
          isDefault: r.id === defaultId,
          ...(r.broken ? { broken: r.broken } : {}),
        })),
      };
    },

    /** 当前对话所属分组（模型/preset/工作区都落在分组上）。 */
    currentGroup(message) {
      try {
        const key = `${message.chatType === 'group' ? 'group' : 'user'}:${message.chatType === 'group' ? message.chat : message.user}`;
        const binding = api.router.store.get(key);
        return binding ? api.router.store.group(binding.groupId) : undefined;
      } catch { return undefined; }
    },

    /** 改分组的 Agent Preset。DSH 的 preset 只在新建会话时生效，
     *  已有会话要 /new 之后才会换 —— 与官方语义一致。 */
    async setGroupPreset(message, presetId) {
      const group = this.currentGroup(message);
      if (!group) throw new Error('当前对话还没有分组，先发一条普通消息。');
      if (!api.router.store || typeof api.router.store.updateGroup !== 'function')
        throw new Error('当前插件版本没有可用的分组更新接口。');
      return await api.router.store.updateGroup(group.id, { preset: presetId || '' });
    },

    /** 会话最近 N 条消息预览（默认 3，最多 5），走 sessionController.page。
     *  会话文件是 zstd 压缩的，不能直接读盘，必须经 DSH 接口。 */
    async history(sessionId, limit) {
      const n = Math.max(1, Math.min(5, limit || 3));
      const sc = ctx.sessionController;
      if (!sc || typeof sc.page !== 'function') throw new Error('当前 DSH 没有可用的历史读取接口。');
      const res = await sc.page({ address: { kind: 'session', sessionId }, throughSeq: -1, maxMessages: n * 6 });
      const records = (res && res.records) || [];
      return takeRecentMessages(records, n);
    },

    /** 历史答复找回：按关键词在当前会话已完成回合里定位唯一一条答复。
     *  取不到或命中多条都返回 null（唯一命中保护），交给调用方给友好提示。 */
    async recoverAnswer(sessionId, keyword, pages) {
      const sc = ctx.sessionController;
      if (!sc || typeof sc.page !== 'function') throw new Error('当前 DSH 没有可用的历史读取接口。');
      const maxPages = Math.max(1, Math.min(5, pages || 3));
      let beforeSeq, all = [];
      for (let i = 0; i < maxPages; i++) {
        const res = await sc.page({ address: { kind: 'session', sessionId }, throughSeq: -1, maxMessages: 100, ...(beforeSeq === undefined ? {} : { beforeSeq }) });
        const records = (res && res.records) || [];
        all = records.concat(all);
        const hit = recoverAssistantAnswer(all, { keyword });
        if (hit) return hit;
        if (!res || res.hasMore !== true) break;
        const seqs = records.map((r) => r && (r.event || r)).filter((e) => e && Number.isSafeInteger(e.seq)).map((e) => e.seq);
        const oldest = seqs.length ? Math.min(...seqs) : undefined;
        if (oldest === undefined || oldest === beforeSeq) break;
        beforeSeq = oldest;
      }
      return null;
    },

    /** 把补充指令插进正在运行的回合。mode:'steer' 是 DSH 原生模式，
     *  与官方 /steer 等价：只在 agent 处于 running 时可用。 */
    async steer(sessionId, text) {
      const sc = ctx.sessionController;
      if (!sc || typeof sc.prompt !== 'function') throw new Error('当前 DSH 没有可用的 prompt 接口。');
      // DSH 的 prompt(request, signal) 会读 signal.throwIfAborted()；signal 不能缺省。
      // 用一个不受外部影响的 AbortController 传进去（steer 不参与企微回合的生命周期取消）。
      const controller = new AbortController();
      return await sc.prompt({
        sessionId,
        requestId: randomUUID(),
        mode: 'steer',
        content: [{ type: 'text', text: String(text) }],
      }, controller.signal);
    },

    async liveSession(sessionId) {
      const sessions = service('sessions');
      const live = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined;
      if (live) return live;
      try {
        const r = await ctx.sessionController.resolveAgent(sessionId);
        const s = r && (r.agent ? r.agent.session : r.session);
        return s || (sessions && sessions.get && sessions.get(sessionId));
      } catch { return undefined; }
    },

    /** 归档会话（/cleanup del）：复刻官方 commandServices.archiveSession。
     *  底层 workspaceRegistry 与 bot 共用同一 cordis ctx，可直接 ctx.get 拿到，
     *  不必改注入层。归档成功后再清空指向该会话的绑定（归档失败则保留绑定，
     *  避免指向一个已不存在的会话）。 */
    async archiveSession(sessionId) {
      const registry = service('workspaceRegistry');
      if (!registry || typeof registry.archiveSession !== 'function')
        throw new Error('当前 DSH 没有挂载 Workspace 注册表，无法归档会话。');
      // stopActivity：归档仍活动的会话时先停任务，而不是被拒绝。
      await registry.archiveSession(sessionId, { stopActivity: true });
      const store = api.router && api.router.store;
      if (store && typeof store.forSession === 'function') {
        for (const binding of store.forSession(sessionId)) {
          const key = `${binding.kind}:${binding.id}`;
          try {
            if (typeof store.update === 'function') await store.update(key, { sessionId: '' });
            api.journal.write({ event: 'binding.session.reset', binding: key, sessionId, reason: 'archived-by-command' });
          } catch (e) {
            api.journal.write({ event: 'binding.session.reset', level: 'warn', binding: key, sessionId, error: String(e && e.message || e) });
          }
        }
      }
      api.journal.write({ event: 'dsh.session.archive', sessionId });
    },
    async cancelSession(sessionId) {
      const r = await ctx.sessionController.resolveAgent(sessionId);
      const s = r && (r.agent ? r.agent.session : r.session);
      if (s && typeof s.cancel === 'function') return s.cancel();
      // sessionController.cancel 收的是 { sessionId } 对象参数（官方 commands.js:388 同款），
      // 传裸串会让内部读 request.sessionId 得到 undefined → 找不到会话。
      return ctx.sessionController.cancel && ctx.sessionController.cancel({ sessionId });
    },
    async renameSession(sessionId, name) {
      // 官方路径：sessionTitle.rename 要的是「活的 Session 对象」，不是 sessionId 字符串；
      // 冷会话（store 里没有）无法 pin 标题，只能记 journal。取不到服务时再退回
      // sessionController.rename（若该版本提供）。
      const sessions = service('sessions');
      const titles = service('sessionTitle');
      const live = sessions && sessions.get && sessions.get(sessionId);
      if (live && titles && typeof titles.rename === 'function') {
        return titles.rename(live, name);
      }
      if (ctx.sessionController.rename) return await ctx.sessionController.rename({ sessionId, title: name });
      throw new Error('当前会话不在活动列表中，无法改名（冷会话暂无可用接口）');
    },
    /** /subscribe 数字序号：必须与官方 /sessions 显示的序号是同一套体系。
     *  旧实现用 sessionController.list() 的原始顺序（按活跃度动态漂移），
     *  且没按管理员 Workspace 过滤、没走 /sessions 的 limit 30 分组展开，
     *  导致 /sessions 里的「2」和 /subscribe 2 指向不同会话、订错会话。
     *  这里按 /sessions 同样的规则重建 listing：adminWorkspace 过滤 + 分组展开 + limit 30。 */
    async resolveSessionByIndex(message, index) {
      const fallback = async () => {
        const list = await ctx.sessionController.list({}, undefined);
        const items = (list && list.items) || [];
        const it = items[index - 1];
        return it ? it.sessionId || it.id : '';
      };
      try {
        const directory = api.directory;
        if (!directory || typeof directory.groups !== 'function') return await fallback();
        let scopePath = '';
        try {
          const store = api.router && api.router.store;
          if (store && typeof store.adminWorkspace === 'function')
            scopePath = store.adminWorkspace(message.user) || '';
        } catch { }
        const groups = await directory.groups(scopePath ? { workspacePath: scopePath } : undefined);
        const listing = [];
        for (const group of groups || []) {
          for (const session of (group && group.sessions) || []) {
            if (listing.length >= 30) break;
            if (session && session.sessionId) listing.push(session.sessionId);
          }
          if (listing.length >= 30) break;
        }
        return listing[index - 1] || '';
      } catch {
        return await fallback();
      }
    },
  };
}

/* ------------------------------------------------------------------ *
 * 对外钩子集合
 * ------------------------------------------------------------------ */
function buildAddons(hub) {
  const a = () => hub.api;
  return {
    /** 0) 通知范围闸门：由 tools/patches.cjs 第 8 处钩子在官方 recipients() 里调用。
     *  官方语义是「管理员接收通知范围内所有会话」，这里把「未绑定的会话」挡掉。
     *  返回 true = 允许把通知发给管理员（即该会话至少被一个对话绑定）。
     *  审批卡片不经过 recipients()，因此不受本开关影响。 */
    allowAdminNotify(sessionId) {
      if (hub.dead) return false;
      if (FEATURE.notifyUnboundSessions) return true;
      try {
        const api = a();
        if (!api || isClosedSafe(api)) return false;
        const bound = api.router.forSession(sessionId);
        return Boolean(bound && bound.length);
      } catch {
        // 查不到绑定关系时保守放行，避免通知被静默吞掉。
        return true;
      }
    },

    /** 桥停用时由 host/bridge/index.js 的 stop() 调用：把本 hub 的 timer / supervisor /
     *  ctx 监听全部清掉，避免 reconfigure 之后旧实例的 10s 刷新和 5s 轮询继续跑、
     *  继续往 journal 刷 wecom.live_stream（2026-12-15 的旧 runtime 泄漏）。 */
    dispose() {
      if (hub.dead) return;
      hub.dead = true;
      for (const t of hub.liveTimers.values()) { try { clearInterval(t); } catch { } }
      hub.liveTimers.clear();
      if (hub.pushQueueTimer) { try { clearInterval(hub.pushQueueTimer); } catch { } hub.pushQueueTimer = null; }
      for (const b of hub.imageBatches.values()) { if (b && b.timer) { try { clearTimeout(b.timer); } catch { } } }
      hub.imageBatches.clear();
      // [孤儿卡片修复] 停用前先对活卡发 finish:true（保留当前正文），能收就收；
      // 若此时 WS 已断/进程直接被杀，则靠 live-cards.json 台账在下次认证时补收口。
      try {
        const _live = hub.liveStream;
        if (_live && _live.supervisor) {
          void _live.supervisor.abandon('DSH 服务正在重启，本进度卡已关闭；最终结果稍后单独发送。').catch(() => undefined);
        }
      } catch { }
      hub.liveStream = null;
      hub.liveState.clear();
      hub.queueFrames.clear();
      hub.wholeDelivered.clear();
      for (const off of hub.ctxOffs.splice(0)) { try { off(); } catch { } }
      try { if (hub.api && hub.api.ctx) INSTALLED.delete(hub.api.ctx); } catch { }
    },

    /** 多会话订阅：反查订阅了 sessionId 的对话，供 recipients() 扩展通知对象。*/
    subscriberChats(sessionId) {
      try { return subscriberChats(sessionId); } catch { return []; }
    },
    /** 多会话订阅：outbox.allow 用——该对话是否显式订阅了该会话。*/
    isSubscriberChat(chat, sessionId) {
      try { return isSubscriberChat(chat, sessionId); } catch { return false; }
    },

    /** plan 审阅：把计划正文（question.detail）写成 .md 通过 /push 通道推给相关对话，
     *  并附一条简短说明。官方 bot 的 onQuestion 原本把 plan-review 踢回 DSH 页面、只发
     *  「👀 等待审阅」文字；这里主动把计划推到企微，配合后续的标准提问卡（批准/继续规划/
     *  自己回答）让用户在企微内就能审批。文件推送失败时降级为 markdown 全文保证可见。*/
    async pushPlanDocument(chats, questions, sessionTitle) {
      try {
        const api = a();
        if (!api || isClosedSafe(api)) return;
        const list = [...new Set(Array.isArray(chats) ? chats : (chats ? [chats] : []))].filter(Boolean);
        if (!list.length) return;
        const qs = Array.isArray(questions) ? questions : [questions];
        // dsh-plan-mode 把整篇计划放进 question.detail（可能是字符串或 {text}）。
        const parts = qs.map((q, i) => {
          const raw = q && (typeof q.detail === 'string' ? q.detail : (q.detail && (q.detail.text || q.detail.content)));
          if (!raw) return '';
          const text = typeof raw === 'string' ? raw : String(raw);
          return qs.length > 1 ? `## ${(q.header || q.question || ('第 ' + (i + 1) + ' 题'))}\n\n${text}` : text;
        }).filter(Boolean);
        const body = parts.join('\n\n---\n\n').trim();
        if (!body) return;
        const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
        const safe = String(sessionTitle || 'plan').replace(/[^\w\u4e00-\u9fa5-]/g, '_').slice(0, 40);
        const dirs = allowedDirs(hub.api);
        const dir = dirs.find((d) => pathMod.basename(d) === '01_产物') || dirs[0] || ALLOWED_DIRS[0];
        const file = pathMod.join(dir, `计划_${safe}_${stamp}.md`);
        let pushed = false;
        try {
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(file, `# 计划审阅 · ${sessionTitle || ''}\n\n${body}\n`, 'utf8');
          for (const chat of list) {
            const r = await pushFileToChat(hub, chat, file);
            if (r && r.ok) pushed = true;
          }
        } catch (e) {
          try { api.journal.write({ event: 'wecom.plan.file.error', error: String(e && e.message || e) }); } catch { }
        }
        try { api.journal.write({ event: 'wecom.plan.push', chats: list, pushed, chars: body.length, file }); } catch { }
        // 文件推送失败时降级：直接把计划全文发成 markdown，保证企微一定看得到。
        if (!pushed) {
          try { api.notify(list, `${api.title('📄', '计划审阅')} · ${sessionTitle || ''}\n\n${body.slice(0, 3000)}`, 'review'); } catch { }
        }
      } catch (e) {
        try { a() && a().journal && a().journal.write({ event: 'wecom.plan.push.error', error: String(e && e.message || e) }); } catch { }
      }
    },

    /** /new 之后自动订阅：官方 case 'new' 已 selection.set（自动 use 已生效），
     *  这里把 selection 里那个新会话 favoriteAdd 到本 chat，键与手动 /subscribe 一致
     *  （message.chat）。这样通知闸门/recipients 就把它当成订阅会话，完整回复不再被吞。
     *  只做订阅，不改 selection / 不碰路由，幂等（favoriteAdd 同 id 只更 label）。 */
    async autoSubscribeNewSession(message) {
      try {
        const api = a();
        if (!api || isClosedSafe(api) || !message || !message.chat) return;
        const chat = message.chat;
        const sid = api.selection && typeof api.selection.get === 'function'
          ? api.selection.get(chat, message.user) : '';
        if (!sid) return;
        let label = '';
        try {
          const info = await api.directory.describe(sid);
          label = info && typeof info === 'object' ? (info.title || '') : (typeof info === 'string' ? info : '');
        } catch { /* describe 不可用就先空着 label，后续 /subscribe 列表会实时取名 */ }
        const r = favoriteAdd(chat, sid, label);
        try {
          api.journal.write({ event: 'wecom.session.auto_subscribe', chatId: chat,
            userId: message.user, sessionId: sid,
            outcome: r && r.ok ? 'added' : ((r && r.reason) || 'failed') });
        } catch { }
      } catch { /* 自动订阅失败绝不影响 /new 本身 */ }
    },

    /** 0b) 启动通知：由 tools/patches.cjs 第 9 处钩子在 client 'authenticated' 里调用。
     *  只在「本次进程首次认证」时推一次，断线重连不重复；多实例不互相刷屏靠
     *  同一个 botId 本来就只能有一条连接来保证。 */
    notifyBoot() {
      const api = a();
      if (!api || isClosedSafe(api)) return;
      if (hub.bootNotified) return;
      hub.bootNotified = true;
      // [孤儿卡片修复] 上一个进程（HMR 重载 / 崩溃重启）遗留的流式卡，趁 10 分钟有效期内补收口。
      void recoverOrphanLiveCards(api).catch(() => undefined);
      if (!FEATURE.bootNotifyEnabled) return;
      let admins = [];
      try { admins = readAdminIds(); } catch { admins = []; }
      if (!admins.length) admins = [PUSH_ADMIN_CHAT];
      const text = [
        `${api.title('🔄', 'DSH 服务已重启完成')}`,
        '> DSH 刚刚重新启动。若你上一条消息没有收到回复（重启打断了那一轮），请重新发送即可继续。',
        '> 发送 /status 可以查看当前会话与连接状态。',
      ].join('\n');
      const chats = [...new Set(admins)].filter(Boolean);
      try {
        // 走官方 notify：自动进 outbox 队列（离线时排队、上线后补发），
        // 且不经过 recipients() 的会话绑定闸门（这不是会话通知）。
        api.notify(chats, text, 'boot');
        api.journal.write({ event: 'wecom.boot', chats, connectedAt: Date.now() });
      } catch (e) {
        api.journal.write({ event: 'wecom.boot', level: 'warn', error: String(e && e.message || e) });
      }
      // 重连/首次认证：恢复 deferred 待补发分片（定时器在重启后丢失）。
      resumeDeferred(api);
    },

    /** 1) 长回复分片 + 单条流式进度块。
     *  - 普通长回复：第一段走原 replyStream，其余主动推送（分片）。
     *  - 「即将提交 prompt」的那条 ack：改为 finish:false 的流式起点，
     *    记住 frame/streamId，后续心跳用同一 streamId 原地刷新，不产生新消息块。 */
    async reply(message, round, text, base) {
      const api = a();
      const pending = hub.promptPending;

      // 会话自动命名兜底（2026-11-23 修复）：ack 时 round.sessionId 已由官方
      // submitPrompt 设置（index.js:256，在 reply 之前），直接把本条消息原文暂存为
      // 「首句」，供 turn/start 的 maybeAutoNameSession 消费。
      // 关键：不依赖 promptPending / liveProgressEnabled —— 流式进度关闭时
      // promptPending 为 null，handlePlainText 里原 sid 暂存路径（:4514）失效，
      // 正是「流式没开 → 首句从未暂存 → 自动命名静默失效」的根因。
      // gate 在「已提交给 DSH」ack 上：route-failed / question-pending 这两条 reply
      // 不带该文案，且那时 round.sessionId 尚未设置，天然被跳过。
      if (FEATURE.autoTitleEnabled && round && round.sessionId && typeof text === 'string' && text.includes('已提交给 DSH')) {
        try {
          if (!hub.pendingFirstPrompt) hub.pendingFirstPrompt = {};
          if (!hub.autoNamed) hub.autoNamed = {};
          if (!hub.autoNamed[round.sessionId] && !hub.pendingFirstPrompt[round.sessionId]) {
            const first = String((message && message.text || '').trim()).slice(0, 200);
            if (first) hub.pendingFirstPrompt[round.sessionId] = { text: first, at: Date.now() };
          }
        } catch { /* 命名兜底失败不阻断回复 */ }
      }

      // 下次消息进来时轻量触发一次待补发分片（重启后定时器丢失，靠这里/重连恢复）。
      resumeDeferred(api);

      // 只接管「已提交给 DSH」这一条（promptPending 由 handlePlainText 标记）。
      if (FEATURE.liveProgressEnabled && pending && pending.round === round && text.includes('已提交给 DSH')) {
        hub.promptPending = null;
        // [排队治理 E / 2026-12-19] 修正上一版方向：不再用官方 state().queue 否决「已排队」。
        // 官方队列常为空（消息其实在 running 而非 queued，或刚提交还没进队列），否决会让
        // pending.queued=false → 既不发回执、也不把帧写进 queueFrames，导致 /queue 的账本回退
        // 无数据可读，两侧更矛盾。现在：回执/账本仍以 bot 的 sessionBusy 判据为准（保持队列可见），
        // /queue 端改为「官方队列为空时回退读 bot 账本」来消除矛盾；这里仅把官方深度记入 journal
        // 作诊断，不再改变 pending.queued。
        if (pending.queued) {
          try {
            const items = await readSessionQueue(api.ctx, pending.sid, api);
            try { api.journal.write({ event: 'wecom.queue.ackVerify', sid: pending.sid, queuedFlag: true, officialDepth: Array.isArray(items) ? items.length : -1 }); } catch { }
          } catch { /* readSessionQueue 内部已记 readError */ }
        }
        // [排队治理 C] 排队消息只发一条「静态回执」，不占 hub.liveStream、不停旧 supervisor。
        // 连排多条时每条回执互不覆盖；等它真正开跑时 turn/start 从 queueFrames 取帧新开进度卡。
        if (pending.queued) {
          const receipt = [
            `${api.title('⏳', '已排队，等待前一轮结束')} · ${text.split(' · ').slice(1).join(' · ') || ''}`.trim(),
            '> 当前会话还有一轮在跑，你这条已进入队列，前一轮结束后自动开始。',
            '> 发送 /queue 查看/删除/修改排队消息；/cancel 只停当前轮（不丢排队消息）。',
          ].join('\n');
          const qf = hub.queueFrames.get(pending.sid) || [];
          qf.push({ frame: message.frame, content: receipt, at: Date.now() });
          hub.queueFrames.set(pending.sid, qf);
          try {
            api.journal.write({ event: 'wecom.queue.receipt', sid: pending.sid, depth: qf.length });
          } catch { }
          try { await base(message, round, receipt); } catch { }
          return;
        }
        // [孤儿卡片修复] hub.liveStream 是单槽位：开新卡前先把上一张活卡收口（finish:true），
        // 保留旧卡当前正文并注明「新消息见下方」，不再把旧卡丢在原地当孤儿。
        const _prevLive = hub.liveStream;
        if (_prevLive && _prevLive.supervisor) {
          try { await _prevLive.supervisor.abandon('新的消息开始处理，本进度卡停止刷新，见下方新卡片。'); } catch { }
          try { api.journal.write({ event: 'wecom.live_stream.supervisor', level: 'warn', message: '[wecom-addons] 开新卡前收口旧 supervisor（防孤儿） sid=' + _prevLive.sid }); } catch { }
        }
        const streamId = `stream_${randomUUID()}`;
        // whole（dsh-im 风格）：起始卡就是 `<think>正在思考中…`（不闭合，与 dsh-im 首帧一致），
        // 之后工具开跑改「正在使用X…」、出正文后变 `<think>状态</think>\n正文`、完成只留正文。
        const content = FEATURE.mirrorMode === 'whole' ? '<think>正在思考中…' : '思考中…';
        try {
          await api.client.replyStream(message.frame, streamId, content, false);
          // 挂上流式监管器：卡片 10 分钟到期前自动轮换、静默探测、连续拒写重建。
          const streamLogger = {
            warn: (...xs) => { try { api.journal.write({ event: 'wecom.live_stream.supervisor', level: 'warn', message: xs.map(x => String(x && x.message || x)).join(' ') }); } catch { } },
          };
          const wholeMode = FEATURE.mirrorMode === 'whole';
          const supervisor = createStreamSupervisor({
            client: api.client,
            frame: message.frame,
            chatId: message.chat,
            generateStreamId: () => `stream_${randomUUID()}`,
            previewText: () => {
              const st = hub.liveState.get(pending.sid);
              if (!st) return content;
              const t = streamText(st, pending.sid, streamTextOpts(st));
              if (wholeMode) return t; // whole：返回裸正文，<think> 状态行由 wholeCompose 统一加
              const tag = hub.liveStream && hub.liveStream.sid === pending.sid && hub.liveStream.tag;
              return tag ? `${tag}\n\n${t}` : t;
            },
            wholeMode,
            wholeStatus: () => {
              const st = hub.liveState.get(pending.sid);
              return wholeMode && st ? implicitStatusLine(st) : '';
            },
            sessionId: pending.sid,
            logger: streamLogger,
          });
          supervisor.start(streamId);
          hub.liveStream = { sid: pending.sid, streamId, frame: message.frame, queued: Boolean(pending.queued), supervisor, tag: '' };
          api.journal.write({ event: 'wecom.live_stream.open', sid: pending.sid, streamId, queued: Boolean(pending.queued) });
          // 会话标签：异步取目标会话标题（/say 跨会话、多订阅时可分辨），热开关控制。
          if (FEATURE.progressSessionTagEnabled) {
            void (async () => {
              try {
                const live = hub.liveStream;
                if (!live || live.sid !== pending.sid) return; // 已被别的会话接管
                let title = '';
                try {
                  const info = await api.directory.describe(pending.sid);
                  // directory.describe() 返回对象 {title,workspace,...}，只取 title；
                  // 直接拼对象会得到「[object Object]」（进度卡开头的乱码来源）。
                  title = info && typeof info === 'object' ? (info.title || '') : (typeof info === 'string' ? info : '');
                } catch { }
                const tag = title ? `📌 ${title}` : (pending.queued ? '⏳ 已排队' : '');
                if (hub.liveStream === live) live.tag = tag;
              } catch { }
            })();
          }
        } catch (e) {
          // 开流式失败：退回普通 reply（不阻断会话），并记失败参考号
          const failure = wecomSendError(e, 'replyStream');
          logDeliveryFailure(api.journal, 'wecom', failure, { chat_id: message.chat, parse_mode: 'markdown' });
          api.journal.write({ event: 'wecom.live_stream.open', level: 'warn', ref: failure.referenceId, error: String(e && e.message || e) });
          await base(message, round, content);
        }
        return;
      }

      // 其余长回复：分片（可由 splitReplyEnabled 关闭 —— 关闭后走官方原始回复，不分片）
      if (!FEATURE.splitReplyEnabled) { await base(message, round, text); return; }
      const chunks = splitReply(text, api.MAX_REPLY_BYTES, FEATURE.structuredChunkEnabled);
      await base(message, round, chunks[0]);
      for (let i = 1; i < chunks.length; i++) {
        try {
          // 发送限流：超限等待到窗口腾出名额，避免企微 45009。
          await throttleSend(message.chat, FEATURE.sendLimitPerMinute);
          await api.client.sendMessage(message.chat, { msgtype: 'markdown', markdown: { content: chunks[i] } });
          api.journal.write({ event: 'wecom.reply.part', part: i + 1, total: chunks.length });
        } catch (e) {
          // 失败参考号日志：MF-XXXXXXXX，单行落 journal，可按号搜索定位。
          const failure = wecomSendError(e, 'sendMessage');
          const line = logDeliveryFailure(api.journal, 'wecom', failure, {
            chat_id: message.chat, parse_mode: 'markdown', failed_part: i + 1, parts: chunks.length,
          });
          if (line) api.journal.write({ event: 'wecom.reply.part', level: 'warn', part: i + 1, ref: failure.referenceId, error: String(e && e.message || e) });
          else api.journal.write({ event: 'wecom.reply.part', level: 'warn', part: i + 1, error: String(e && e.message || e) });
          // 超时结果补发：把失败分片正文缓存进 deferred outbox（结果不确定的由 processDeferred 拒绝重试）。
          enqueueDeferred(api, { chat: message.chat, round: round && round.id, partIndex: i + 1, text: chunks[i], ref: failure.referenceId });
        }
      }
    },

    /** 1b) 最终答复（通知路径）分片。
     *  官方最终答复走 onTurnEnd → turnCompleteNotice → notify → outbox.enqueue：
     *  turnCompleteNotice 把正文砍到 MAX_NOTICE_BYTES-700=2800 字节，outbox 再砍到 3500，
     *  且这条链路不经过 reply()，所以 reply() 的分片从未作用于模型最终答复。
     *  这里在 onTurnEnd 用完整 summary().assistantText（未截断）切分，返回一组
     *  「替换过 assistantText 的 summary」，由 dist 用官方 turnCompleteNotice 逐条渲染并 notify。
     *  这样每条都带官方抬头/元信息/引用提示，且不丢字、每条都低于 outbox 的 3500 上限。
     *  返回 null = 不接管（开关关闭 / 非 turn-complete / 短回复），交回官方路径。 */
    turnCompleteChunks(safe, info, kind) {
      if (!FEATURE.splitReplyEnabled) return null;
      if (kind !== 'turn-complete' || !safe || !safe.assistantText) return null;
      // 全镜像去重：本轮全文已由进度卡完整镜像收口 → turn-complete 通知不再重复发全文。
      // 返回 []（真值）让 bridge 走 if (__turnChunks) 分支、一条也不发；正文已在卡里完整可见。
      // 仅当已镜像正文与本轮 assistantText 一致（去空白/尾部完成标记后）才抑制，防丢正文。
      if (FEATURE.mirrorMode === 'whole') {
        const sid = safe.sessionId;
        let rec = sid ? hub.wholeDelivered.get(sid) : null;
        // 竞态兜底：turn/end 时 refreshStream 的终态收口可能还没落完，
        // 若本轮已有活卡且 live 正文与 assistantText 一致（正在收口/已收口），同样视为已镜像。
        if ((!rec || !rec.body) && sid) {
          const ls = hub.liveStream;
          if (ls && ls.sid === sid && ls.supervisor) {
            const live = readLiveAnswer(sid).trim();
            if (live) rec = { body: live, at: Date.now() };
          }
        }
        if (rec && rec.body) {
          const norm = (x) => String(x || '').replace(/\n*—— 已完成\s*$/, '').replace(/\s+/g, ' ').trim();
          const sa = norm(safe.assistantText);
          const sb = norm(rec.body);
          // 只认「已镜像正文与本轮 assistantText 完全一致」才抑制通知：
          // 若镜像只截到前半段（startsWith 为真但内容少了尾巴），抑制会丢正文，
          // 此时宁可保留官方通知补全，也不冒丢字风险。
          if (sa && sb && sa === sb) {
            if (sid) hub.wholeDelivered.delete(sid);
            try {
              const api = a();
              api.journal.write({ event: 'wecom.turn.dedup', sessionId: sid, chars: safe.assistantText.length });
            } catch { }
            return [];
          }
        }
      }
      // 2500 < notices.js 正文预算 2800，给 <→‹ 转义、「（n/n）」前缀留余量。
      const chunks = splitReply(safe.assistantText, 2500, FEATURE.structuredChunkEnabled);
      if (chunks.length <= 1) return null; // 短回复：官方一条即可，保持不变
      try {
        const api = a();
        api.journal.write({ event: 'wecom.turn.split', sessionId: safe.sessionId, parts: chunks.length, chars: safe.assistantText.length });
      } catch { }
      return chunks.map(c => ({ ...safe, assistantText: c }));
    },

    /** 4) 非文本消息：语音（企微服务端已转文字）、文件、图片接管，其余交回官方「只支持文本」提示。 */
    async handleImage(message, round) {
      // —— 语音输入 ——
      // 企业微信智能机器人在推送语音消息时，服务端已把语音转成文字：
      // SDK 的 VoiceContent 只有一个 content 字段（注释即「语音转换成文本的内容」）。
      // 所以这里不需要自己接 ASR，只要把转写文字当纯文字指令提交给 DSH 即可。
      // 语音消息走注入层 HOOK 5（所有非 text 消息都导到这里），天然可达。
      const vBody = message.frame && message.frame.body;
      if (vBody && vBody.msgtype === 'voice' && FEATURE.voiceEnabled) {
        const voiceText = typeof vBody.voice?.content === 'string' ? vBody.voice.content.trim() : '';
        if (!voiceText) return false; // 没有转写文字，交回官方「只支持文本」提示
        const api = a();
        api.journal.write({ event: 'wecom.voice.accepted', roundId: round.id, chars: voiceText.length });
        // 回执：让用户看到识别成了什么（转写有误时可据此重发文字）。
        try { await api.replyBase(message, round, `🎤 已转文字：${voiceText}`); } catch { }
        // 保留官方「引用定位会话」语义。
        try { await api.applyQuotedSession(message, round); } catch { }
        // 保留进度卡：让语音也享有实时正文镜像。
        if (FEATURE.liveProgressEnabled) {
          try { const t = await api.currentTarget(message); if (t && t.sessionId) hub.promptPending = { round, sid: t.sessionId }; } catch { }
        }
        await api.submitPrompt(message, round, voiceText);
        return true;
      }
      // —— 文件入站 ——
      // 企微文件消息 frame.body.file.{url,aeskey} 与图片同格式，复用 client.downloadFile
      // 下载并解密（网关 OUTBOUND 已放行 downloadFile）。落盘到 DSH_HOME/wecom-bot/inbox，
      // 再把「本地绝对路径 + 处理要求」作为文字提交给 DSH：模型有自己的 PDF/Office/图片
      // 解析工具（office skill / read_image），比在 bot 进程内解析更稳，也避免大文件
      // 直接塞进 prompt。这样用户从企微发来的文件终于能进入 DSH，而不是被官方
      // 「只支持文本消息」提示挡回。
      if (vBody && vBody.msgtype === 'file' && FEATURE.filesEnabled) {
        const f = vBody.file || {};
        if (typeof f.url !== 'string' || !f.url) return false; // 无下载链接，交回官方
        const api = a();
        let buf, suggested;
        try {
          const got = await api.client.downloadFile(f.url, f.aeskey);
          buf = Buffer.isBuffer(got) ? got : (got && Buffer.isBuffer(got.buffer) ? got.buffer : (got && got.buffer) || got);
          suggested = got && got.filename;
        } catch (error) {
          api.journal.write({ event: 'wecom.file.download', level: 'warn', roundId: round.id, error: String(error && error.message || error) });
          await api.replyBase(message, round, `${api.title('⚠️', '文件下载失败')}\n\n文件链接可能已过期（5 分钟有效），请重新发送。`);
          api.rounds.complete(round, 'unsupported');
          return true;
        }
        if (!buf || !buf.length) {
          await api.replyBase(message, round, `${api.title('⚠️', '文件为空')}\n\n下载到的文件内容为空，请重新发送。`);
          api.rounds.complete(round, 'unsupported');
          return true;
        }
        const saved = saveInboundFile(buf, suggested, api);
        if (!saved) {
          api.journal.write({ event: 'wecom.file.save', level: 'warn', roundId: round.id, error: 'path unresolved' });
          return false;
        }
        api.journal.write({ event: 'wecom.file.accepted', roundId: round.id, bytes: buf.length, path: saved.path });
        try { await api.replyBase(message, round, `📎 已收到文件：${saved.name}（${formatBytes(buf.length)}）\n\n正在交给 DSH 读取…`); } catch { }
        try { await api.applyQuotedSession(message, round); } catch { }
        if (FEATURE.liveProgressEnabled) {
          try { const t = await api.currentTarget(message); if (t && t.sessionId) hub.promptPending = { round, sid: t.sessionId }; } catch { }
        }
        const caption = (message.text || '').trim();
        const prompt = buildFilePrompt(saved, caption);
        await api.submitPrompt(message, round, prompt);
        return true;
      }
      if (!FEATURE.imagesEnabled) return false;
      const api = a();
      const images = collectImages(message);
      if (!images.length) return false;
      const { parts, error } = await imagePartsFor(hub, message, round, images);
      if (error) {
        await api.replyBase(message, round, error);
        api.rounds.complete(round, 'unsupported');
        return true;
      }
      if (!FEATURE.imageBatchEnabled) {
        const caption = (message.text || '').trim();
        const content = [...parts, ...(caption ? [{ type: 'text', text: caption }] : [])];
        api.journal.write({ event: 'wecom.image.accepted', roundId: round.id, count: parts.length });
        await api.applyQuotedSession(message, round);
        if (FEATURE.liveProgressEnabled) {
          try { const t = await api.currentTarget(message); if (t && t.sessionId) hub.promptPending = { round, sid: t.sessionId }; } catch { }
        }
        await api.submitPrompt(message, round, content);
        return true;
      }
      let b = hub.imageBatches.get(message.chat);
      if (!b) { b = { parts: [], caption: undefined, timer: null, anchor: null }; hub.imageBatches.set(message.chat, b); }
      if (b.parts.length + parts.length > IMAGE_BATCH_MAX) {
        await flushImageBatch(hub, message.chat, 'max-flush');
        b = { parts: [], caption: undefined, timer: null, anchor: null };
        hub.imageBatches.set(message.chat, b);
      }
      b.parts.push(...parts);
      b.anchor = { message, round, ticket: api.getGeneration() };
      const cap = (message.text || '').trim();
      if (cap) b.caption = cap;
      await api.replyBase(message, round, `📎 已收到图片（${b.parts.length} 张）· 继续发或发文字说明后一起处理`);
      armImageBatch(hub, message.chat);
      return true;
    },

    /** 5a) 命令/图片聚合钩子：在官方 parseCommand 之前调用。
     *  只接管 /task、/push 与「图片等待中的文字 caption」，其余一律交回官方。 */
    async handleCommandText(message, round, content) {
      const api = a();
      // 5a--0b) /new <文字>：用冒号后的文字当【分类】命名新会话（仍套 <分类>_YYYYMMDD_NN）。
      //   官方 /new 只建空白会话、标题固定，这里自建以按分类命名；权限与官方一致（仅管理员、仅单聊）。
      //   必须自己处理完并 return true：content 是按值传参，改写它影响不到 dist 的 parseCommand。
      {
        const m = /^\/new\s+([\s\S]+)$/i.exec((content || '').trim());
        if (m && FEATURE.autoTitleEnabled) {
          const isAdmin = (() => { try { return !!api.getPolicy().isAdmin(message.user); } catch { return false; } })();
          if (message.chatType === 'group' || !isAdmin) {
            await safeReply(api, message, round, message.chat,
              message.chatType === 'group' ? '⚠️ /new 请在单聊里使用。' : '⚠️ 仅管理员可以使用 /new 指定分类。');
            api.rounds.complete(round, 'command');
            return true;
          }
          const category = m[1].replace(/[\r\n]+/g, ' ').trim().slice(0, 30);
          if (!category) {
            await safeReply(api, message, round, message.chat, '⚠️ 用法：/new 工作（用文字给新会话分类命名）');
            api.rounds.complete(round, 'command');
            return true;
          }
          try {
            const ctx = api.ctx;
            const sc = ctx && ctx.sessionController;
            if (!sc || typeof sc.create !== 'function') throw new Error('当前 DSH 没有可用的建会话接口。');
            // 复刻官方 preferredWorkspace：用管理员自己的 Workspace（settings 里配的那个）。
            let wsPath = '';
            try {
              const store = api.router && api.router.store;
              if (store && typeof store.adminWorkspace === 'function') wsPath = store.adminWorkspace(message.user) || '';
            } catch { }
            const registry = ctx.get ? ctx.get('workspaceRegistry') : undefined;
            let createOpts = {};
            if (wsPath) {
              // DSH 0.4 起 workspace 实体不再带 path，路径在 environments.mainDirectory(defaultEnvironmentId)。
              // 只传 cwd 建的会话不会 attachSession 到 Workspace：catalog 里找不到 → permitted=false →
              // selection 被清空 → 消息回落旧 binding（历史坑：/new 出来的会话第一次发消息就变回旧会话）。
              // 所以必须解析出 workspaceId 再 create。
              const norm = (v) => String(v == null ? '' : v).trim().replace(/[/\\]+$/, '').replace(/\//g, '\\').toLowerCase();
              const target = norm(wsPath);
              let wid = '';
              try {
                const list = registry && typeof registry.list === 'function' ? registry.list() : [];
                const env = registry && registry.environments;
                for (const w of list || []) {
                  let p = w && typeof w.path === 'string' ? w.path : '';
                  if (!p && env && typeof env.mainDirectory === 'function' && w && w.defaultEnvironmentId != null) {
                    try { p = env.mainDirectory(w.defaultEnvironmentId) || ''; } catch { }
                  }
                  if (norm(p) === target) { wid = String(w.id || ''); break; }
                }
                if (!wid && registry && typeof registry.create === 'function') {
                  const made = await registry.create(String(wsPath));
                  wid = String(made && made.id ? made.id : (made || ''));
                }
              } catch { }
              if (wid) createOpts = { workspaceId: wid };
              else throw new Error('无法在 DSH 中登记 Workspace「' + String(wsPath) + '」，已取消新建，避免产生游离会话。');
            }
            const created = await sc.create(createOpts);
            // DSH 新版 sessionController.create 返回 {sessionId, agentPreset} 对象；旧版返回字符串 id。
            // 必须取 .sessionId，否则后续 rename/renameSession/selection.set 拿到的都是对象，
            // 导致 selection 存对象 → currentTarget 的 permitted 校验失败 → clear → 消息回落旧会话。
            const sid = typeof created === 'string' ? created : (created && created.sessionId);
            if (!sid || typeof sid !== 'string') throw new Error('新建会话未返回有效会话 ID。');
            const title = nextAutoTitle('', new Date(), category).title;
            try { await buildCommandApi(hub, api).renameSession(sid, title); }
            catch (e) { api.journal.write({ event: 'wecom.session.new_category.rename_warn', sessionId: sid, title, error: String(e && e.message || e) }); }
            if (!hub.autoNamed) hub.autoNamed = {};
            hub.autoNamed[sid] = true;
            if (hub.pendingFirstPrompt) delete hub.pendingFirstPrompt[sid];
            try { if (api.selection && typeof api.selection.set === 'function') api.selection.set(message.chat, message.user, sid); } catch { }
            const r = favoriteAdd(message.chat, sid, title);
            try {
              api.journal.write({ event: 'wecom.session.new_category', roundId: round && round.id, chatId: message.chat,
                userId: message.user, sessionId: sid, category, title,
                outcome: r && r.ok ? 'subscribed' : ((r && r.reason) || 'failed') });
            } catch { }
            await safeReply(api, message, round, message.chat,
              '✅ 已新建会话：**' + title + '**\n分类：' + category + '\n会话 ID：`' + sid + '`');
          } catch (e) {
            await safeReply(api, message, round, message.chat, '⚠️ 新建分类会话失败：' + String(e && e.message || e).slice(0, 200));
          }
          api.rounds.complete(round, 'command');
          return true;
        }
      }
      // 5a--1) /reload（别名 /build）：自证「当前进程加载的是哪一版 addons.cjs」。
      //   本文件被 bridge 用 createRequire 在启动时缓存，改完必须重载宿主才生效；
      //   重载前后各发一次 /reload，对比 ADDONS_BUILD 即可确认是否真的换了新代码。
      if (/^\/(?:reload|build)$/i.test((content || '').trim())) {
        const mode = FEATURE.queueBoardEnabled ? 'queueBoard:on' : 'queueBoard:off';
        await safeReply(api, message, round, message.chat,
          '🔧 wecom-addons 构建：**' + ADDONS_BUILD + '**\n'
          + '进程 PID ' + process.pid + ' · ' + mode + '\n'
          + '修复项：/queue 回执、卡片单点、卡+文字去重');
        api.rounds.complete(round, 'command');
        return true;
      }
      // 5a-0) /queue 排队队列管理：发双下拉卡列出/删除/改内容/转引导（FEATURE.queueBoardEnabled）。
      if (/^\/queue(?:\s|$)/i.test((content || '').trim())) {
        if (!FEATURE.queueBoardEnabled) return false; // 关闭后交回官方
        try {
          const t = await api.currentTarget(message);
          if (!t || !t.sessionId) { await safeReply(api, message, round, message.chat, '⚠️ 当前没有绑定会话，无法查看排队队列。'); }
          else await sendQueueBoard(hub, t.sessionId, message.chat, round, (content || '').trim().slice(6).trim(), message);
        } catch (e) {
          await safeReply(api, message, round, message.chat, '⚠️ 读取排队队列失败：' + String(e && e.message || e).slice(0, 160));
        }
        api.rounds.complete(round, 'command');
        return true;
      }
      // 6) /menu 静态可点击面板：FEATURE.menuEnabled 关闭时回退为「未知命令」交给官方处理。
      //    命中即消费（防击穿：无论如何不再漏给 parseCommand，避免卡片静默失败时仍回「未知命令」）。
      if (/^\/(?:menu|m)$/i.test((content || '').trim())) {
        if (!FEATURE.menuEnabled) return false;
        try {
          await sendMenuCard(hub, message, round);
        } catch (e) {
          await safeReply(api, message, round, message.chat, menuTextList());
          try { saveListSnapshot(MENU_SNAPSHOT_STATE, String(message.chat), menuEntries().map((en) => en.cmd)); } catch { }
          try { api.journal.write({ event: 'wecom.menu.send', level: 'warn', error: String(e && e.message || e) }); } catch { }
        }
        return true;
      }
      // 6b) 纯数字序号（菜单派发）：仅单 token 1..N 整数，防误吞正常数字输入。
      //     放在 /mode 等命令检测之前，保证「回复序号选中 /mode」也能正确进入。
      const picked = menuPickByNumber(content, message.chat);
      if (picked) {
        content = picked; // 改写后继续走下方命令分发
      }
      // 6a) /mode 忙时模式：带参数直接设置（ask/enqueue/jump 或中文）。
      //     无参 /mode 已改走下方通用下拉卡（带「不修改」项），这里只处理带参。
      if (/^\/mode\s+\S/i.test((content || '').trim())) {
        const arg = (content || '').trim().slice(5).trim().toLowerCase();
        const alias = { '每次询问': 'ask', '询问': 'ask', '排队': 'enqueue', '总是排队': 'enqueue', '插队': 'jump', '总是插队': 'jump' };
        const mode = QUEUE_MODES.has(arg) ? arg : (alias[arg] || '');
        if (!mode) {
          await safeReply(api, message, round, message.chat, '用法：/mode [ask|enqueue|jump]\nask=每次询问，enqueue=总是排队，jump=总是插队');
          api.rounds.complete(round, 'command');
          return true;
        }
        try {
          setQueueMode(message.chat, mode);
          await safeReply(api, message, round, message.chat, '✅ 当前会话忙时模式：**' + QUEUE_MODE_LABEL[mode] + '**');
        } catch (e) {
          await safeReply(api, message, round, message.chat, '⚠️ 设置失败：' + String(e && e.message || e).slice(0, 160));
        }
        api.rounds.complete(round, 'command');
        return true;
      }
      if (FEATURE.imageBatchEnabled && hub.imageBatches.has(message.chat)) {
        if (!content.startsWith('/')) {
          const b = hub.imageBatches.get(message.chat);
          if (b) { b.caption = content; b.anchor = { message, round, ticket: api.getGeneration() }; }
          await flushImageBatch(hub, message.chat, 'caption');
          return true; // 已消费这条文字，官方流程不再处理
        }
        await flushImageBatch(hub, message.chat, 'command-separator');
        return false; // 命令继续交回官方（图片已先 flush）
      }
      if (content.startsWith('/task')) {
        if (!FEATURE.taskEnabled) return false; // 关闭后交回官方（"未知命令"）
        if (FEATURE.liveProgressEnabled) {
          try { const t = await a().currentTarget(message); if (t && t.sessionId) hub.promptPending = { round, sid: t.sessionId }; } catch { }
        }
        return handleTask(hub, message, round, content);
      }
      if (content.startsWith('/push')) {
        if (!FEATURE.pushEnabled) return false; // 关闭后交回官方
        const p = content.slice(5).trim();
        if (!p) { await api.replyBase(message, round, '用法：/push <文件绝对路径>'); api.rounds.complete(round, 'command'); return true; }
        const r = await pushFileToChat(hub, message.chat, p);
        await api.replyBase(message, round, r.ok ? `✅ 已推送 ${r.filename}（${r.size} 字节）` : `⚠️ ${r.error}`);
        api.rounds.complete(round, 'command');
        return true;
      }
      // 4b) 无参固定选项命令 → 通用下拉卡（/model /variant /permission /plan /preset
      //     /subscribe /say /use /mode）。命中即弹卡消费；带参数/无选项交回原命令处理。
      if (FEATURE.addonCommandsEnabled) {
        try {
          if (await maybeDropdown(hub, message, round)) return true;
        } catch (e) {
          try { api.journal.write({ event: 'wecom.dropdown.hook', level: 'warn', error: String(e && e.message || e) }); } catch { }
        }
      }
      // 18 个自有命令 + 合并版 /help：/model /variant /permission /plan /usage
      // /overview /cleanup /title /interrupt /subscribe /say —— 全走 ctx 服务，零侵入官方 commands.js。
      const cmdMod = getAddonCommands(api.journal);
      if (cmdMod && FEATURE.addonCommandsEnabled) {
        const name = ((content.match(/^\/([A-Za-z]+)/) || [, ''])[1] || '').toLowerCase();
        if (cmdMod.OWNED.has(name) || cmdMod.HELP_ALIASES.has(name)) {
          const reply = t => api.replyBase(message, round, t);
          const handled = await cmdMod.handleOwnedCommand(buildCommandApi(hub, api), message, round, content, reply);
          if (handled) return true;
        }
      }
      return false;
    },

    /** 5b) 纯文本钩子：在官方 armed/command 分支之后、submitPrompt 之前调用。
     *  职责：
     *   1) 文字审批/文字答题（已按用户决定关闭，开关保留）
     *   2) 「引用即上下文」：企微引用会把被引用文本放在 quote.text.content，
     *      由官方 parseInbound 解析成 message.quotedText。这里把它拼进提交内容，
     *      让模型真正看到「你引用了哪段」。此时由本钩子自己 submitPrompt 并返回 true，
     *      跳过官方那次调用（否则内容会被提交两遍）。
     *   3) 未引用时只标记 promptPending，交回官方提交（保持原行为）。 */
    async handlePlainText(message, round, content) {
      if (FEATURE.textApprovalEnabled && await handleApprovalText(hub, message, round, content)) return true;
      if (FEATURE.textAnswerEnabled && await handleQuestionText(hub, message, round, content)) return true;

      // /queue 队列卡「改内容」两段式：下一条非命令文字作为队列项新内容。
      try {
        if (await consumeQueueEdit(hub, message, round, content)) return true;
      } catch { /* 队列改失败不阻断普通对话 */ }

      // /say 下拉卡选完目标会话后的后续输入：把这条文字投进目标会话。
      // 60 秒有效，只消费一次，避免污染之后的普通对话。
      try {
        const pendingSay = hub.pendingSay && hub.pendingSay[message.chat];
        if (pendingSay && Date.now() - pendingSay.at < 60 * 1000 && !String(content || '').startsWith('/')) {
          delete hub.pendingSay[message.chat];
          const aSay = buildCommandApi(hub, a());
          await aSay.queuePrompt(pendingSay.sid, String(content).trim());
          await a().replyBase(message, round, '✉️ 已发送给所选会话，它的回复会自动回到本对话。');
          if (a().rounds) a().rounds.complete(round, 'command');
          return true;
        }
        if (pendingSay && Date.now() - pendingSay.at >= 60 * 1000) delete hub.pendingSay[message.chat];
      } catch { /* /say 后续失败不阻断普通对话 */ }

      // 批量输入态：普通文字先收集起来，不提交给 DSH。
      // 注意：本函数后面有局部 const api（第 2904 行），此处只能用 a() 取实时 api。
      const cmdMod = getAddonCommands(a().journal);
      if (cmdMod && typeof cmdMod.absorbBatch === 'function') {
        try {
          const r = cmdMod.absorbBatch(buildCommandApi(hub, api), message, content);
          if (r && r.full) {
            await api.replyBase(message, round, api.title('⚠️', '批次已满', `最多 ${cmdMod.BATCH_MAX} 条。发送 /send 提交，/abort 放弃。`));
            api.rounds.complete(round, 'batch-full');
            return true;
          }
          if (r && r.buffered) {
            await api.replyBase(message, round, `📥 已收集第 ${r.count} 条（发 /send 提交，/abort 放弃）`);
            api.rounds.complete(round, 'batch-buffer');
            return true;
          }
        } catch { /* 批量逻辑异常不阻断正常对话 */ }
      }

      const quoted = typeof message.quotedText === 'string' ? message.quotedText.trim() : '';
      if (!quoted) {
        // 排队/插队：提交到正在跑的会话时，先看本会话的持久「忙时模式」：
        //   enqueue/jump = 记得的选择，直接处理不再弹卡；ask(默认) = 推卡片询问。
        if (FEATURE.queueChoiceEnabled && FEATURE.liveProgressEnabled) {
          try {
            const tgt = await a().currentTarget(message);
            if (tgt && tgt.sessionId) {
              let busy = false;
              try { busy = await sessionBusy(hub, tgt.sessionId); } catch { busy = false; }
              if (busy) {
                const mode = getQueueMode(message.chat);
                if (mode === 'enqueue') {
                  // 总是排队：直接提交，让官方排队；标记 promptPending 以在 ack 写「已排队」。
                  hub.promptPending = { round, sid: tgt.sessionId, queued: true };
                  return false; // 交回官方 submitPrompt（按队列顺序处理）
                }
                if (mode === 'jump') {
                  // 总是插队：取消当前轮再提交。
                  try { await buildCommandApi(hub, api).cancelSession(tgt.sessionId); }
                  catch (e) { await api.replyBase(message, round, '⚠️ 插队取消当前轮失败：' + String(e && e.message || e).slice(0, 120)); }
                  hub.promptPending = { round, sid: tgt.sessionId, queued: false };
                  return false;
                }
                // ask（默认）：推卡片让用户选。
                hub.queueChoice = { message, round, content, sid: tgt.sessionId };
                const cardId = 'queue_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
                const card = {
                  card_type: 'button_interaction',
                  main_title: { title: '⏳ 会话正在运行', desc: '这条消息怎么处理？' },
                  task_id: cardId,
                  button_list: [
                    { text: '⏬ 排队', style: 1, key: '@queue:enqueue' },
                    { text: '⚡ 插队（取消当前并发送）', style: 2, key: '@queue:jump' },
                  ],
                };
                issueMenuCard(cardId, message.chat, 'queue');
                await api.client.sendMessage(message.chat, { msgtype: 'template_card', template_card: card });
                api.rounds.complete(round, 'command');
                return true;
              }
            }
          } catch { /* 拿不到状态就退回普通提交，不阻断 */ }
        }
        if (FEATURE.liveProgressEnabled) {
          try {
            const tgt = await a().currentTarget(message);
            if (tgt && tgt.sessionId) {
              // 提交前问一次「这个会话是不是正在跑」：跑着就说明本条会进队列，
              // 让 reply() 在 ack 里明确写出「已排队」，而不是假装立刻开始。
              // 查不到状态就按「不忙」处理，不阻断消息。
              let busy = false;
              if (FEATURE.queueHintEnabled) {
                try { busy = await sessionBusy(hub, tgt.sessionId); } catch { busy = false; }
              }
              hub.promptPending = { round, sid: tgt.sessionId, queued: busy };
            }
          } catch { /* 拿不到 sessionId 就退回普通回复，不阻断 */ }
        }
        // 会话自动命名：暂存首句原文，turn/start 时若该会话尚无标题则按内容命名。
        // 只对「未被命名过」的会话暂存；已有 pinned 标题的会话不会被改。
        // autoTitleEnabled 关时完全不暂存（配合 maybeAutoNameSession 的开关）。
        if (FEATURE.autoTitleEnabled) {
          try {
            const sid = hub.promptPending && hub.promptPending.sid;
            if (sid && !(hub.autoNamed && hub.autoNamed[sid])) {
              if (!hub.pendingFirstPrompt) hub.pendingFirstPrompt = {};
              if (!hub.pendingFirstPrompt[sid]) hub.pendingFirstPrompt[sid] = { text: String(content || '').slice(0, 200), at: Date.now() };
            }
          } catch { /* 命名暂存失败不阻断正常对话 */ }
        }
        return false; // 交回官方 submitPrompt
      }

      // 引用消息也要有流式进度卡：提交前先设置 promptPending，与普通消息分支一致。
      // 之前引用分支在 quoteContextEnabled 关闭时直接 return false，跳过了这一步，
      // 导致 reply() 匹配不到 pending —— 引用消息只有一条静态「已提交」而无流式进度。
      // 放在开关判断之前，确保无论引用上下文开/关都能开卡；排队提示也与普通消息一致。
      if (FEATURE.liveProgressEnabled) {
        try {
          const tgtQ = await a().currentTarget(message);
          if (tgtQ && tgtQ.sessionId) {
            let busyQ = false;
            if (FEATURE.queueHintEnabled) {
              try { busyQ = await sessionBusy(hub, tgtQ.sessionId); } catch { busyQ = false; }
            }
            hub.promptPending = { round, sid: tgtQ.sessionId, queued: busyQ };
          }
        } catch { }
      }

      // 引用即上下文开关：关闭时退回官方（只提交用户原话，不拼引用上下文）。
      if (!FEATURE.quoteContextEnabled) return false;

      // 引用即上下文：拼成一段说明，再补上用户原话。
      // 成本控制（2026-11-09 用户要求）：引用最多 300 字，超长时保留
      // 首尾各 150 字、中间显式标注省略——既压 token，又让模型明确知道
      // 「这里被截断了、内容不完整」，避免把残段当成全文错误理解。
      const api = a();
      const QUOTE_LIMIT = 300;
      const HEAD = 150, TAIL = 150;
      let quotedForModel;
      let truncated = false;
      if (quoted.length <= QUOTE_LIMIT) {
        quotedForModel = quoted;
      } else {
        truncated = true;
        const omitted = quoted.length - HEAD - TAIL;
        quotedForModel = [
          quoted.slice(0, HEAD),
          `\n\n……【此处省略 ${omitted} 字，原文共 ${quoted.length} 字；以下仅为结尾部分，不代表全文】……\n\n`,
          quoted.slice(-TAIL),
        ].join('');
      }
      const composed = [
        '【引用上下文】我在你此前某条消息下引用了原文，请结合它理解我这句回应。',
        truncated
          ? '注意：引用较长，已做首尾截断，中间内容缺失；不要假设你看到了完整原文，需要细节时请让我补发。'
          : '以下是完整的引用原文：',
        '<<<引用开始>>>',
        quotedForModel,
        '<<<引用结束>>>',
        '',
        '【我的回应】',
        content,
      ].join('\n');

      try {
        // promptPending 已在上方统一设置（含 queued 标志），此处不再重复覆盖。
        await api.applyQuotedSession(message, round); // 保留官方「引用定位会话」语义
        api.journal.write({
          event: 'wecom.quote.context', roundId: round.id, chatId: message.chat,
          quotedChars: quoted.length, sentChars: quotedForModel.length, truncated,
        });
        await api.submitPrompt(message, round, composed);
        return true; // 已提交，官方不再重复提交
      } catch (e) {
        api.journal.write({ event: 'wecom.quote.context', level: 'warn', roundId: round.id, error: String(e && e.message || e) });
        return false; // 失败则退回官方原始流程（不带引用）
      }
    },
  };
}

module.exports = { createAddons, splitReply, menuEntriesFrom, MENU_COMMANDS,
  // 构建标记：/reload 命令与 index.js 状态端点共用，用于自证「进程里跑的是哪一版」。
  ADDONS_BUILD,
  // 仅供离线自测：镜像模式渲染 + 注入实时正文缓冲（不参与运行逻辑）。
  streamText, MIRROR_MODES,
  // 仅供离线自测：进度卡 supervisor（孤儿收口）与重启恢复台账（不参与运行逻辑）。
  createStreamSupervisor, recoverOrphanLiveCards, LIVE_CARDS_FILE,
  // 仅供离线自测：取回某 ctx 的 hub（INSTALLED WeakMap 内部状态），验证排队卡收口逻辑。
  _getHub: (ctx) => INSTALLED.get(ctx),
  _setLiveText: (sid, answer, thinking) => {
    const e = liveAnswerEntry(sid);
    if (e) { e.answer = answer || ''; e.thinking = thinking || ''; }
  },
  // 仅供离线自测：用临时文件验证 commands.cjs 按 mtime 热替换/失败回退，不参与运行逻辑。
  _getAddonCommands: getAddonCommands,
  _paths: { workspaceRoots, allowedDirs, taskDirectory, isPathWithinDir, CONFIG_CANDIDATE_PATHS },
  _readFeatureConfig: readFeatureConfig };
