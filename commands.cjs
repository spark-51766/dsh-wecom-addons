'use strict';
/**
 * commands.cjs — 企微外挂自有命令的重新实现（增量、零侵入原始插件）
 *
 * 设计（2026-11-09）：
 *  - 全部通过 `ctx.get()` / `ctx.sessionController` 拿服务，**不改 runtime.js**，
 *    也不改 commands.js（官方文件）；只在外挂的 handleCommandText 里抢先拦截。
 *  - 拦截不到的（官方已有 17 个命令）一律交回官方 runCommand，永不越权。
 *  - 每个命令独立 try/catch，单条失败不影响其它命令与正常对话。
 *
 * 依赖的服务（1.2.2 已在 ctx 上）：
 *   permissionPresets.set(session, mode) / .catalog()   ← /permission
 *   sessions.get(sessionId)                              ← live session
 *   modelController.catalog() / sessionController.selectModel()  ← /model
 *   sessionController.rename() / .compact() / .cancel()   ← /title /compact /interrupt
 *   planMode.set(agent, bool)                            ← /plan
 */
const fs = require('node:fs');
const os = require('node:os');
const pathMod = require('node:path');

/** 18 个命令名（命中即由本模块接管；未命中交回官方） */
const OWNED = new Set([
  'model', 'variant', 'permission', 'plan', 'usage',
  'overview', 'cleanup', 'title', 'interrupt', 'subscribe',
  'history', 'preset', 'batch', 'send', 'abort', 'steer', 'recall',
  'say',
]);

/** /help 也由本模块接管，用于输出「官方 + 新增」合并后的完整帮助。 */
const HELP_ALIASES = new Set(['help', 'h']);

/** 合并后的帮助正文。官方 17 个命令 + 外挂新增命令（/task、/push、/menu、/mode、合并版 /help 另由 addons.cjs 处理）。
 *  不修改 notices.js 的 HELP_TEXT，避免触碰原始插件。 */
const HELP_TEXT_FULL = [
  '**🤖 DeepSeek Harness · 企微 Bot**',
  '',
  '直接把消息发给我，就会进入你的专属 DSH 会话；本轮结束后我会把结果发回这里。',
  '',
  '**💬 常用命令**',
  '- **/status** — 当前会话的 Workspace、preset、模型、effort、上下文与运行状态',
  '- **/whoami** — 查看你的 userid、所属分组与管理员身份',
  '- **/compact** — 压缩当前会话的上下文（群聊里需要管理员）',
  '- **/delete** — 归档当前会话，清空它的记忆',
  '- **/cancel** — 停止你的会话正在运行的回合',
  '- **/answer** — 回答 DSH 的提问（也可直接点卡片按钮）',
  '- **/approve** / **/deny** — 允许 / 拒绝本次工具调用（管理员单聊）',
  '- **/menu**（别名 **/m**）— 弹出可点击的命令面板，回复序号或命令本身即可执行',
  '- **/help** — 显示这份说明',
  '',
  '**⚙️ 命令菜单与忙时模式（新增）**',
  '- **/menu** — 可点击命令面板；面板里能执行的命令与本帮助列出的新增命令一致',
  '- **/mode** — 设置「当前会话正忙时，新消息怎么处理」（按会话独立保存，重启后保留）：',
  '  · `ask` 每次弹卡询问（默认）· `enqueue` 总是排队 · `jump` 总是插队',
  '  · 也可直接发 `/mode 排队` / `/mode 插队` / `/mode 每次询问`，或点菜单里的「忙时模式」',
  '  · 会话忙时发消息会弹「⏬ 排队 / ⚡ 插队」卡片；设了 enqueue/jump 后不再弹卡，直接按记忆模式处理',
  '',
  '**🧠 模型与思考（新增）**',
  '- **/model** — 查看模型清单；`/model 序号` 或 `/model 模型ID` 切换',
  '  · 别名：`ds4` `ds4-pro` `hy4` `hy3` `glm` `kimi` `mimo` `bunny` `step` `auto`',
  '  · 可带强度：`/model hy4free high`',
  '- **/variant** — 切换思考强度：`off` / `low` / `medium` / `high`（也可写 `关` `低` `中` `高`）',
  '',
  '**🛡️ 执行模式（新增）**',
  '- **/permission** — 查看可选沙箱模式',
  '  · `read-only`（只读）· `workspace-write`（可改工作区）· `danger-full-access`（全权限）',
  '  · 别名：`ro` / `ww` / `dfa`',
  '- **/plan** — 进入 plan 模式（只规划不改文件）；`/plan off` 退出',
  '',
  '**📊 会话管理（新增）**',
  '- **/usage** — 本会话 token 用量、缓存命中率、上下文、耗时；`/usage all` 跨会话汇总',
  '- **/history [N]** — 看本会话最近 N 条（默认 3，最多 5）',
  '- **/recall 关键词** — 在本会话已完成的回答里按关键词找回唯一匹配的答复',
  '- **/preset** — 查看 / 切换 Agent Preset（下次 /new 生效）',
  '- **/steer 补充指令** — 任务跑到一半时插话，Agent 下一步就能读到',
  '- **/batch** — 批量输入：最多收集 10 条文字',
  '- **/send** — 把 /batch 收集的内容一次性提交给 DSH',
  '- **/abort** — 放弃 /batch 正在收集的内容',
  '- **/overview** — 会话看板：按花费排序，带闲置天数',
  '- **/cleanup** — 列出闲置 ≥30 天的会话；`/cleanup 7` 改阈值；`/cleanup del 序号|all` 归档',
  '- **/title** — 给当前会话改名：`/title 新标题`',
  '- **/interrupt** — 强制中断当前正在跑的轮次',
  '- **/subscribe** — 会话订阅：无参列出已订阅会话；用 `/session` 选中会话即自动订阅；`/subscribe add 会话ID前缀` 手动添加、`/subscribe rm 序号`（或 `del 序号` / `-序号`）删除、`/subscribe clear` 清空。订阅后本对话会同时收到这些会话的通知，引用某条通知即可回复对应会话。',
  '- **/say** — 直接给订阅的某个会话发消息，不用复制会话 ID：`/say 序号 内容`（序号即 /subscribe 列表里的编号）或 `/say 会话ID前缀 内容`。发完那一轮的回复会自动回到本对话；只发 `/say` 查看可选列表。',
  '',
  '**📎 图片与文件（新增）**',
  '- 直接发图片：可连发多张，再发文字说明，会合并成一次提交',
  '- **/push** — 把白名单目录内的文件推到聊天：`/push <文件绝对路径>`（默认 DSH_HOME/wecom-bot/outbox，可用 WECOM_ADDONS_ALLOWED_DIRS 追加目录）',
  '- **/queue** — 查看/管理排队消息：发 `/queue` 弹卡，列出该会话所有排队消息，选消息+选操作即可删除 / 改内容 / 转即时引导。',
  '- **/reload** — 自检：回显当前进程加载的外挂构建号与 PID（改完外挂代码、重载 DSH 后用它确认已生效）。',
  '- **/task** — 写 Obsidian 任务：`/task 明天下午3点交复盘 高优先级`',
  '  · 查任务：`/task list`（默认今天起 3 天内）',
  '',
  '**🧰 长回复与健壮性（设置页「健壮性增强」可配）**',
  '- 长回复按 Markdown 结构分片：代码块/表格保持完整，避免被切断；超长表格自动重复表头',
  '- 发送失败会带 `MF-xxxxxxxx` 参考号写日志（token 已脱敏），报障时带上它便于定位',
  '- 发送限流：每会话每分钟最多 N 条（默认 15，可在 1–30 调），超出的自动排队等待而非丢弃',
  '- 流式进度帧节流与编号：可设每 N 秒推一帧（默认 0=不节流），并可给进度帧加「[帧N]」序号',
  '',
  '**🔗 引用定位**',
  '引用（回复）我发出的某条通知，之后的消息就会继续那条通知所属的会话。',
  '',
  '**🔐 管理员命令**',
  '只有插件配置中列出的管理员可以使用，并且只能在单聊里发送。',
  '- **/new** — 在默认 Workspace 中新建一个会话并切换过去',
  '- **/workspaces** — 查看 DSH 的 Workspace 列表，并选择你的默认 Workspace',
  '- **/session** — 用卡片列出并切换会话；选中的会话会自动订阅',
  '- **/reset** — 放弃切换，回到自己的专属会话',
].join('\n');


function yes(s) { return String(s == null ? '' : s).trim(); }
function bullet(label, value) { return `- **${label}**：${value}`; }
function code(s) { return '`' + s + '`'; }
function inline(s, n = 80) { const t = String(s == null ? '' : s); return t.length > n ? t.slice(0, n) + '…' : t; }
function title(emoji, summary, detail) { return `${emoji} **${summary}**${detail ? '\n\n' + detail : ''}`; }

/** DSH 数据目录 */
function homeDir() { return process.env.DSH_HOME || pathMod.join(os.homedir(), '.dsh'); }

/* ---------------- 通用小工具 ---------------- */

async function liveSessionId(a, message) {
  const t = await a.currentTarget(message);
  return t && t.sessionId ? t.sessionId : '';
}

function selectionsOf(catalog, current) {
  const out = [];
  for (const group of catalog.groups || []) {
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

function sameSel(x, y) { return x && y && x.provider === y.provider && x.model === y.model; }

/* ---------------- /model ---------------- */

const MODEL_ALIASES = {
  ds4: 'deepseek-v4.1-flash', ds: 'deepseek-v4.1-flash', deepseek: 'deepseek-v4.1-flash',
  'ds4.1f': 'deepseek-v4.1-flash', 'ds4.1': 'deepseek-v4.1-flash',
  'ds4-pro': 'deepseek-v4-pro',
  hy4: 'hy4free', hy3: 'hy3',
  glm: 'glm-5.3', 'glm-5.3-flash': 'glm-5.3-flash', 'glm-5.2': 'glm-5.2',
  kimi: 'kimi-k3.1-pro',
  'minimax-m3': 'minimax-m3.1-flash',
  mimo: 'mimo-v2.6-pro',
  bunny: 'space-bunny', step: 'step-5-preview', auto: 'auto',
};

async function cmdModel(a, message, command, reply) {
  const sid = await liveSessionId(a, message);
  if (!sid) { await reply(title('⚠️', '当前对话还没有绑定会话', '先发一条普通消息建立会话。')); return; }

  let catalog;
  try { catalog = await a.models(); }
  catch (e) { await reply(title('⚠️', '读取模型目录失败', inline(e && e.message || e, 300))); return; }

  const all = selectionsOf(catalog);
  if (!all.length) { await reply(title('⚠️', '模型目录为空')); return; }
  const current = await a.currentSelection(sid).catch(() => undefined);
  const token = (command.args[0] || '').trim();

  if (!token) {
    const lines = [title('🧠', '选择模型'), ''];
    all.forEach((c, i) => {
      const cur = current && sameSel(c, current);
      const eff = c.efforts.length ? ` (effort: ${c.efforts.join(' / ')})` : '';
      lines.push(`${i + 1}. ${cur ? '**' : ''}${inline(c.model, 60)}${cur ? ' ✅**' : ''} · ${inline(c.providerName, 30)}${eff}`);
    });
    lines.push('', bullet('当前', code(current ? `${current.provider}/${current.model}${current.reasoningEffort ? ' / ' + current.reasoningEffort : ''}` : '未知')));
    lines.push('', `发送 ${code('/model 序号')} 或 ${code('/model 模型ID')} 切换，例如 ${code('/model hy3')}。`);
    lines.push('可带强度：`/model hy4free high`。切换对当前会话立即生效。');
    await reply(lines.join('\n'));
    return;
  }

  const wanted = MODEL_ALIASES[token.toLowerCase()] || token;
  let choice;
  if (/^\d+$/.test(wanted)) choice = all[Number(wanted) - 1];
  else if (wanted.includes('/')) {
    const [p, m] = wanted.split('/');
    choice = all.find(c => c.provider === p && c.model === m);
  } else {
    const hits = all.filter(c => c.model === wanted);
    if (hits.length > 1) { await reply(title('⚠️', '模型名不唯一', `请用 ${code('/model provider/model')}：${hits.map(h => h.provider).join(' / ')}`)); return; }
    choice = hits[0];
  }
  if (!choice) { await reply(title('⚠️', '没有这个模型', `发送 ${code('/model')} 查看列表。`)); return; }

  const wantedEffort = (command.args[1] || '').trim();
  let effort = '';
  if (choice.efforts.length) {
    effort = wantedEffort && choice.efforts.includes(wantedEffort) ? wantedEffort
      : (choice.defaultEffort && choice.efforts.includes(choice.defaultEffort) ? choice.defaultEffort : choice.efforts[0]);
  } else if (wantedEffort) {
    await reply(title('⚠️', '该模型没有可调强度', `${inline(choice.model, 60)} 不支持 reasoning effort。`)); return;
  }

  try {
    await a.selectModel(sid, { provider: choice.provider, model: choice.model, ...(effort ? { reasoningEffort: effort } : {}) });
  } catch (e) {
    await reply(title('⚠️', '切换失败', inline(e && e.message || e, 300))); return;
  }
  await reply([
    title('✅', '模型已切换'),
    '', bullet('模型', code(`${choice.provider}/${choice.model}${effort ? ' / ' + effort : ''}`)),
    '', '下一条消息生效。',
  ].join('\n'));
}

/* ---------------- /variant（思考强度） ---------------- */

const EFFORT_ALIASES = {
  off: 'off', none: 'off', 关: 'off', 关闭: 'off', 不思考: 'off',
  low: 'low', 低: 'low', 小: 'low',
  medium: 'medium', mid: 'medium', 中: 'medium',
  high: 'high', 高: 'high', 大: 'high',
  xhigh: 'xhigh', max: 'max', 最高: 'max',
};

async function cmdVariant(a, message, command, reply) {
  const sid = await liveSessionId(a, message);
  if (!sid) { await reply(title('⚠️', '当前对话还没有绑定会话')); return; }
  let catalog;
  try { catalog = await a.models(); } catch (e) { await reply(title('⚠️', '读取模型目录失败', inline(e && e.message || e, 300))); return; }
  const all = selectionsOf(catalog);
  const current = await a.currentSelection(sid).catch(() => undefined);
  if (!current) { await reply(title('⚠️', '读不到当前模型', '先发一条普通消息。')); return; }
  const me = all.find(c => sameSel(c, current));
  const efforts = me ? me.efforts : [];
  const raw = (command.args[0] || '').trim();
  const token = EFFORT_ALIASES[raw.toLowerCase()] || raw.toLowerCase();

  if (!raw) {
    const lines = [title('🎚️', '思考强度'), ''];
    if (!efforts.length) lines.push('当前模型没有可调强度。');
    else {
      efforts.forEach(e => { lines.push(`${e === current.reasoningEffort ? '✅ ' : '   '}${code(e)}`); });
      lines.push('', bullet('当前', code(current.reasoningEffort || '默认')));
      lines.push('', `发送 ${code('/variant high')} 切换；${code('/variant off')} 关闭思考。`);
    }
    await reply(lines.join('\n'));
    return;
  }
  if (!efforts.length) { await reply(title('⚠️', '当前模型不支持强度调节', `用 ${code('/model')} 换个模型。`)); return; }
  if (!efforts.includes(token)) {
    await reply(title('⚠️', '不认识的强度', `可选：${efforts.join(' / ')}。例如 ${code('/variant high')}。`)); return;
  }
  try {
    await a.selectModel(sid, { provider: current.provider, model: current.model, reasoningEffort: token });
  } catch (e) { await reply(title('⚠️', '切换失败', inline(e && e.message || e, 300))); return; }
  await reply(title('✅', '思考强度已切换', `${code(token)} · 下一条消息生效。`));
}

/* ---------------- /permission（执行权限） ---------------- */

const MODE_ALIASES = {
  ro: 'read-only', 'read-only': 'read-only', readonly: 'read-only', 只读: 'read-only',
  ww: 'workspace-write', 'workspace-write': 'workspace-write', 工作区: 'workspace-write',
  dfa: 'danger-full-access', 'danger-full-access': 'danger-full-access', full: 'danger-full-access', 全权限: 'danger-full-access',
};

async function cmdPermission(a, message, command, reply) {
  const sid = await liveSessionId(a, message);
  if (!sid) { await reply(title('⚠️', '当前对话还没有绑定会话')); return; }
  const svc = a.getService('permissionPresets');
  if (!svc || typeof svc.set !== 'function') { await reply(title('⚠️', '当前部署没有权限模式服务')); return; }
  let modes = [];
  try { modes = (svc.catalog().options || []).map(o => o.value); } catch { }
  const raw = (command.args[0] || '').trim();
  const mode = MODE_ALIASES[raw.toLowerCase()] || raw.toLowerCase();

  if (!raw) {
    const lines = [title('🛡️', '执行权限'), ''];
    if (modes.length) modes.forEach(m => lines.push(`  ${code(m)}`));
    else lines.push('  读取不到可选模式。');
    lines.push('', `${code('/permission read-only')} 只读 · ${code('/permission workspace-write')} 可改工作区 · ${code('/permission danger-full-access')} 全权限`);
    await reply(lines.join('\n'));
    return;
  }
  if (modes.length && !modes.includes(mode)) {
    await reply(title('⚠️', '没有这个模式', `可选：${modes.join(' / ')}。`)); return;
  }
  try {
    const session = await a.liveSession(sid);
    if (!session) { await reply(title('⚠️', '找不到该会话的运行状态', '稍后重试。')); return; }
    await svc.set(session, mode);
  } catch (e) { await reply(title('⚠️', '切换失败', inline(e && e.message || e, 300))); return; }
  await reply(title('✅', '执行权限已切换', `${code(mode)} · 下一次受限工具调用生效。`));
}

/* ---------------- /plan ---------------- */

async function cmdPlan(a, message, command, reply) {
  const sid = await liveSessionId(a, message);
  if (!sid) { await reply(title('⚠️', '当前对话还没有绑定会话')); return; }
  const planMode = a.getService('planMode');
  if (!planMode || typeof planMode.set !== 'function') { await reply(title('⚠️', '当前部署没有 plan 模式服务')); return; }
  const off = (command.args[0] || '').toLowerCase() === 'off';
  const resolved = await a.resolveAgent(sid);
  if (!resolved || resolved.agent === undefined) { await reply(title('⚠️', '找不到活动 Agent', inline((resolved && resolved.error && resolved.error.message) || '', 200))); return; }
  try { planMode.set(resolved.agent, !off); }
  catch (e) { await reply(title('⚠️', '设置失败', inline(e && e.message || e, 300))); return; }
  await reply(off
    ? title('▶️', '已退出 plan 模式', '下一条消息按正常模式执行。')
    : title('📋', '已进入 plan 模式', '我只做规划、不改文件；确认后再执行。发送 `/plan off` 退出。'));
}

/* ---------------- 投影缓存（/usage /overview /cleanup 共用） ---------------- */

/** 投影文件 `record.rows`，任何一层缺失都返回空对象而不是抛错。 */
function projectionRows(json) {
  const rows = json && json.record && json.record.rows;
  return rows && typeof rows === 'object' ? rows : {};
}

/** 取一条投影的 `.val`；行可以不存在。 */
function projectionValue(rows, key) {
  const row = rows[key];
  return row && typeof row === 'object' ? row.val : undefined;
}

function readProjections() {
  const dir = pathMod.join(homeDir(), 'storages', 'session_projcache');
  const out = [];
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = pathMod.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!e.name.endsWith('.json')) continue;
      try {
        const j = JSON.parse(fs.readFileSync(p, 'utf8'));
        const rows = projectionRows(j);
        const usage = projectionValue(rows, 'tokenUsage');
        out.push({
          file: e.name, path: p, raw: j,
          // 兼容旧调用点：totals 仍是 tokenUsage.val.totals
          totals: usage && usage.totals,
          usage,
          stats: projectionValue(rows, 'sessionStats'),
          pressure: projectionValue(rows, 'contextPressure'),
          breakdown: projectionValue(rows, 'contextBreakdown'),
          cost: projectionValue(rows, 'costUsage'),
          model: projectionValue(rows, 'modelSelection'),
          title: projectionValue(rows, 'title'),
          workspace: projectionValue(rows, 'workingDirectory'),
          // 投影里没有 updatedAt；最近活动看 sessionListMetadata.lastPromptAt，
          // 退回 identity.createdAt（新建时间）。
          lastAt: (projectionValue(rows, 'sessionListMetadata') || {}).lastPromptAt
            || (j && j.record && j.record.identity && j.record.identity.createdAt)
            || undefined,
        });
      } catch { /* 损坏的记录跳过 */ }
    }
  };
  walk(dir);
  return out;
}

function fmtNum(n) { return typeof n === 'number' ? n.toLocaleString('en-US') : '—'; }
function fmtPct(a, b) { return (typeof a === 'number' && typeof b === 'number' && b > 0) ? `${((a / b) * 100).toFixed(1)}%` : ''; }
function fmtMoney(v) { return typeof v === 'number' ? `¥${v.toFixed(4)}` : ''; }
function fmtMs(ms) {
  if (typeof ms !== 'number' || ms <= 0) return '';
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total} 秒`;
  const m = Math.floor(total / 60), s = total % 60;
  if (m < 60) return s ? `${m} 分 ${s} 秒` : `${m} 分`;
  const h = Math.floor(m / 60), rm = m % 60;
  return rm ? `${h} 小时 ${rm} 分` : `${h} 小时`;
}
/** 一次会话的 token 总量：投影里没有 totalTokens，必须自己加。 */
function totalTokensOf(totals) {
  if (!totals) return undefined;
  const parts = [totals.uncachedInputTokens, totals.inputTokens, totals.outputTokens, totals.cacheReadTokens, totals.cacheWriteTokens]
    .filter(n => typeof n === 'number');
  return parts.length ? parts.reduce((x, y) => x + y, 0) : undefined;
}
/** 输入侧口径因 DSH 版本而异：新投影用 uncachedInputTokens，旧记录可能写 inputTokens。 */
function inputTokensOf(totals) {
  if (!totals) return undefined;
  return typeof totals.inputTokens === 'number' ? totals.inputTokens : totals.uncachedInputTokens;
}

async function cmdUsage(a, message, command, reply) {
  const wantAll = /^(all|全部|汇总)$/i.test((command.args[0] || '').trim());
  const rows = readProjections();
  if (!rows.length) { await reply(title('📊', '没有用量记录', '投影缓存目录为空。')); return; }

  const sid = wantAll ? '' : await liveSessionId(a, message);
  const rec = wantAll ? undefined : (sid
    ? rows.find(r => r.file.includes(sid) || r.path.includes(sid))
    : undefined);
  if (!wantAll && !rec) {
    await reply(title('📊', '没有用量记录', sid ? '本会话还没有可读的 token 统计。' : '当前对话还没有绑定会话。'));
    return;
  }

  const lines = [];
  let totals, stats, pressure, breakdown, cost, model, title1, workspace, last;

  if (wantAll) {
    // 跨会话汇总：把 token 与花费相加，其余（上下文/耗时）不跨会话叠加。
    totals = {};
    cost = { totals: {} };
    let counted = 0;
    for (const r of rows) {
      const t = r.totals;
      if (!t) continue;
      counted += 1;
      for (const k of ['uncachedInputTokens', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
        if (typeof t[k] === 'number') totals[k] = (totals[k] || 0) + t[k];
      }
      const c = r.cost && r.cost.totals && r.cost.totals.cost;
      if (typeof c === 'number') cost.totals.cost = (cost.totals.cost || 0) + c;
    }
    if (!counted) { await reply(title('📊', '没有用量记录')); return; }
    lines.push(title('📊', `全部会话用量 · ${counted} 个会话`), '');
  } else {
    totals = rec.totals;
    stats = rec.stats;
    pressure = rec.pressure;
    breakdown = rec.breakdown;
    cost = rec.cost;
    model = rec.model;
    title1 = rec.title;
    workspace = rec.workspace;
    last = rec.usage && rec.usage.last;
    lines.push(title('📊', '本会话用量'), '');
  }

  if (!totals || (!inputTokensOf(totals) && !totals.outputTokens && !totals.cacheReadTokens)) {
    await reply(title('📊', '还没有可读的用量', '本会话尚未产生 token 记账。'));
    return;
  }

  if (!wantAll) {
    if (title1) lines.push(bullet('会话', inline(title1, 40)));
    if (workspace) lines.push(bullet('工作区', inline(String(workspace).replace(/\\\\/g, '\\'), 80)));
    const sel = model && (model.pending || model.lastUsed);
    if (sel) lines.push(bullet('模型', code(`${sel.provider}/${sel.model}${sel.reasoningEffort ? ' / ' + sel.reasoningEffort : ''}`)));
  }

  const inp = inputTokensOf(totals);
  const out = totals.outputTokens;
  const cr = totals.cacheReadTokens;
  const cw = totals.cacheWriteTokens;
  const sum = totalTokensOf(totals);
  const hitBase = (typeof cr === 'number' ? cr : 0) + (typeof inp === 'number' ? inp : 0);

  if (typeof inp === 'number') lines.push(bullet('输入', `${fmtNum(inp)}${typeof cr === 'number' ? '（未命中缓存）' : ''}`));
  if (typeof cr === 'number') lines.push(bullet('缓存读', fmtNum(cr)));
  if (typeof cw === 'number' && cw > 0) lines.push(bullet('缓存写', fmtNum(cw)));
  if (typeof out === 'number') lines.push(bullet('输出', fmtNum(out)));
  if (typeof sum === 'number') lines.push(bullet('合计', fmtNum(sum)));
  const hit = fmtPct(typeof cr === 'number' ? cr : 0, hitBase);
  if (hit) lines.push(bullet('缓存命中率', hit));
  const money = cost && cost.totals && fmtMoney(cost.totals.cost);
  if (money) lines.push(bullet(wantAll ? '累计花费' : '花费', money));

  if (!wantAll) {
    if (pressure && typeof pressure.surfaceTokens === 'number' && typeof pressure.contextWindow === 'number') {
      lines.push(bullet('上下文', `${fmtNum(pressure.surfaceTokens)} / ${fmtNum(pressure.contextWindow)}（${fmtPct(pressure.surfaceTokens, pressure.contextWindow) || '—'}）`));
    }
    const parts = breakdown && breakdown.breakdown;
    if (parts) {
      const seg = [];
      if (typeof parts.systemTokens === 'number') seg.push(`系统 ${fmtNum(parts.systemTokens)}`);
      if (typeof parts.toolsTokens === 'number') seg.push(`工具 ${fmtNum(parts.toolsTokens)}`);
      if (typeof parts.messageTokens === 'number') seg.push(`消息 ${fmtNum(parts.messageTokens)}`);
      if (seg.length) lines.push(`  · ${seg.join(' · ')}`);
    }
    if (stats) {
      const timing = [];
      if (stats.llmMs) timing.push(`LLM ${fmtMs(stats.llmMs)}`);
      if (stats.toolMs) timing.push(`工具 ${fmtMs(stats.toolMs)}`);
      if (stats.ttftSteps && stats.ttftMs) timing.push(`首字均值 ${fmtMs(Math.round(stats.ttftMs / stats.ttftSteps))}`);
      if (timing.length) lines.push(bullet('耗时', timing.join(' · ')));
      if (typeof stats.turns === 'number' || typeof stats.steps === 'number') {
        lines.push(bullet('轮次', `${stats.turns ?? 0} 轮 · ${stats.steps ?? 0} 步`));
      }
    }
    if (last && last.buckets) {
      const b = last.buckets;
      const seg = [];
      const li = inputTokensOf(b);
      if (typeof li === 'number') seg.push(`入 ${fmtNum(li)}`);
      if (typeof b.cacheReadTokens === 'number') seg.push(`缓存读 ${fmtNum(b.cacheReadTokens)}`);
      if (typeof b.outputTokens === 'number') seg.push(`出 ${fmtNum(b.outputTokens)}`);
      if (seg.length) lines.push(bullet(`最近一步（第 ${last.turn} 轮 · 第 ${last.step} 步）`, seg.join(' · ')));
    }
    if (cost && cost.byProviderModel) {
      const keys = Object.keys(cost.byProviderModel);
      if (keys.length > 1) {
        lines.push('', '**按模型**');
        for (const k of keys.slice(0, 6)) {
          const v = cost.byProviderModel[k] || {};
          lines.push(`${code(inline(k, 44))} · ${fmtNum(totalTokensOf(v))} tokens${fmtMoney(v.cost) ? ' · ' + fmtMoney(v.cost) : ''}`);
        }
      }
    }
  }

  lines.push('', `跨会话汇总：${code('/usage all')}`);
  await reply(lines.join('\n'));
}

async function cmdOverview(a, message, command, reply) {
  const rows = readProjections();
  if (!rows.length) { await reply(title('📋', '没有会话记录')); return; }
  const now = Date.now();
  const items = rows.map(r => {
    const at = r.lastAt || 0;
    const days = at ? Math.floor((now - at) / 86400000) : null;
    const t = r.totals || {};
    return {
      id: r.file.replace(/^session-/, '').replace(/\.json$/, ''),
      days,
      total: totalTokensOf(t),
      cost: r.cost && r.cost.totals && r.cost.totals.cost,
      title: r.title,
    };
  }).filter(r => typeof r.total === 'number')
    .sort((x, y) => (y.total || 0) - (x.total || 0)).slice(0, 20);
  if (!items.length) { await reply(title('📋', '没有会话记录', '投影里还没有任何 token 记账。')); return; }
  const lines = [title('📋', '会话看板（按 token 排序，前 20）'), ''];
  items.forEach(r => {
    const money = fmtMoney(r.cost);
    const label = r.title ? inline(r.title, 18) : inline(r.id, 16);
    const idle = r.days === null ? '未知' : (r.days === 0 ? '今天' : `${r.days} 天前`);
    lines.push(`${code(label)} · ${idle} · ${fmtNum(r.total)} tokens${money ? ' · ' + money : ''}`);
  });
  lines.push('', `${code('/session')} 用卡片切换会话（选中后自动订阅）`);
  await reply(lines.join('\n'));
}

async function cmdCleanup(a, message, command, reply) {
  const arg0 = (command.args[0] || '').toLowerCase();
  const rows = readProjections();
  if (!rows.length) { await reply(title('ℹ️', '没有可清理的会话')); return; }

  // 内存预览缓冲（按 chat 存最近一次 /cleanup 的候选）
  const buf = a.state.cleanupBuf || (a.state.cleanupBuf = new Map());

  if (arg0 === 'del') {
    const list = buf.get(message.chat) || [];
    if (!list.length) { await reply(title('ℹ️', '没有待清理列表', `先发 ${code('/cleanup')} 生成预览。`)); return; }
    const which = (command.args[1] || '').toLowerCase();
    let targets;
    if (which === 'all') targets = list;
    else if (/^\d+$/.test(which)) targets = [list[Number(which) - 1]].filter(Boolean);
    else { await reply(title('⚠️', '序号无效', `预览共 ${list.length} 个，发 ${code('/cleanup del 序号')} 或 ${code('/cleanup del all')}。`)); return; }
    let ok = 0, fail = 0;
    for (const t of targets) {
      try { await a.archiveSession(sidOf(t.id)); ok++; } catch { fail++; }
    }
    buf.delete(message.chat);
    await reply(title('🗑️', '清理完成', `成功 ${ok} 个${fail ? `，失败 ${fail} 个` : ''}（DSH 归档，不硬删）。`));
    return;
  }

  const days = /^\d+$/.test(arg0) ? Number(arg0) : 30;
  const now = Date.now();
  const candidates = rows.map(r => {
    // 投影缓存没有 updatedAt；最近活动统一取 readProjections 已算好的 lastAt
    // （sessionListMetadata.lastPromptAt → identity.createdAt），兼容 ISO 字符串与时间戳。
    const raw = r.lastAt;
    const at = raw ? ((typeof raw === 'number' ? raw : Date.parse(raw)) || 0) : 0;
    return { id: r.file.replace(/^session-/, '').replace(/\.json$/, ''), at, days: at ? Math.floor((now - at) / 86400000) : 0 };
  }).filter(r => r.days >= days).sort((x, y) => y.days - x.days);

  if (!candidates.length) { await reply(title('ℹ️', '没有待清理列表', `没有闲置超过 ${days} 天的会话。`)); return; }
  buf.set(message.chat, candidates);
  const lines = [title('🧹', `闲置 ≥ ${days} 天的会话（${candidates.length} 个）`), ''];
  candidates.slice(0, 20).forEach((c, i) => lines.push(`${i + 1}. ${code(inline(c.id, 16))} · 闲置 ${c.days} 天`));
  if (candidates.length > 20) lines.push(`… 其余 ${candidates.length - 20} 个`);
  lines.push('', `删除：${code('/cleanup del 序号')} 或 ${code('/cleanup del all')}（DSH 归档，可恢复）`);
  await reply(lines.join('\n'));
}

function sidOf(id) { return String(id).startsWith('session-') ? String(id) : `session-${id}`; }

/* ---------------- /title /interrupt /subscribe ---------------- */

async function cmdTitle(a, message, command, reply) {
  const sid = await liveSessionId(a, message);
  if (!sid) { await reply(title('⚠️', '当前对话还没有绑定会话')); return; }
  const name = yes(command.rest);
  if (!name) { await reply(title('✏️', '用法', `发送 ${code('/title 新标题')} 给当前会话改名。`)); return; }
  try { await a.renameSession(sid, name); }
  catch (e) { await reply(title('⚠️', '改名失败', inline(e && e.message || e, 300))); return; }
  await reply(title('✅', '已改名', code(inline(name, 80))));
}

async function cmdInterrupt(a, message, command, reply) {
  const sid = await liveSessionId(a, message);
  if (!sid) { await reply(title('⚠️', '当前对话还没有绑定会话')); return; }
  const resolved = await a.resolveAgent(sid);
  if (!resolved || !resolved.agent) { await reply(title('⚠️', '没有正在运行的轮次')); return; }
  try { await a.cancelSession(sid); }
  catch (e) { await reply(title('⚠️', '中断失败', inline(e && e.message || e, 300))); return; }
  await reply(title('⏹️', '已中断', '当前轮次已取消。'));
}

async function cmdSubscribe(a, message, command, reply) {
  const chat = message.chat;
  // command.rest 是 /subscribe 后的完整参数串（args 是按空白切开的数组）。
  // 这里用 rest 解析多词参数，避免 /subscribe rm 2 只取到 args[0]='rm'。
  const raw = (command.rest || (command.args || []).join(' ') || '').trim();
  const parts = raw ? raw.split(/\s+/) : [];
  const sub = (parts[0] || '').toLowerCase();   // 子命令：add/rm/del/clear/list …
  const rest = parts.slice(1).join(' ').trim(); // 子命令之后的参数（序号 / ID前缀）
  const hasFav = typeof a.favorites === 'function' && typeof a.favoriteAdd === 'function';

  // 无参 / list：列出本对话订阅的所有会话（这是「多会话订阅」主视图）。
  if (!sub || sub === 'list') {
    if (!hasFav) { await reply(title('⚠️', '当前版本不支持会话订阅')); return; }
    const list = a.favorites(chat) || [];
    // 用 currentTarget 取真正的「当前操作会话」：它优先返回 /use 选中的会话，
    // 只有 selection 无效时才回落绑定会话。直接读 router.store 只会拿到旧绑定。
    let cur = '', curSwitched = false;
    try {
      const t = await a.currentTarget(message);
      cur = t && t.sessionId || '';
      curSwitched = Boolean(t && t.switched);
    } catch {
      try { const b = a.router.store.get(a.bindingKeyFor(message)); cur = b && b.sessionId || ''; } catch {}
    }
    const lines = [title('🔗', '会话订阅', `本对话会同时收到 ${list.length} 个会话的通知`)] ;
    if (cur) {
      // 当前操作会话也显示会话名：实时取当前标题，取不到就只列 ID。
      let curName = '';
      try {
        if (a.directory && typeof a.directory.describe === 'function') {
          const info = await a.directory.describe(cur);
          const t = info && typeof info === 'object' ? (info.title || '') : (typeof info === 'string' ? info : '');
          if (t && !t.startsWith('wecom-bot-')) curName = t;
        }
      } catch { /* describe 不可用就只列 ID */ }
      lines.push('', bullet('当前操作会话', (curName ? inline(curName, 40) + ' · ' : '') + code(inline(cur, 40)) + (curSwitched ? '（由 /use 切换）' : '')));
    }
    if (list.length) {
      lines.push('', '**已订阅（引用某条通知即可回复对应会话）：**');
      for (let i = 0; i < list.length; i++) {
        const it = list[i];
        // 显示会话名：优先实时取当前标题（自动命名后能立刻反映），失败回落到订阅时存的 label。
        let name = it.label || '';
        try {
          if (a.directory && typeof a.directory.describe === 'function') {
            const info = await a.directory.describe(it.id);
            const t = info && typeof info === 'object' ? (info.title || '') : (typeof info === 'string' ? info : '');
            if (t) name = t;
          }
        } catch { /* describe 不可用就用订阅时存的 label */ }
        lines.push(`${i + 1}. ${name ? inline(name, 40) + ' · ' : ''}${code(inline(it.id, 30))}`);
      }
    } else {
      lines.push('', '还没有订阅任何会话。');
    }
    lines.push('',
      `添加：用 ${code('/session')} 选中会话即自动订阅；或 ${code('/subscribe add 会话ID前缀')} 手动添加`,
      `删除：${code('/subscribe rm 序号')} 或 ${code('/subscribe del 序号')} 或 ${code('/subscribe -序号')}`,
      `清空：${code('/subscribe clear')}`);
    await reply(lines.join('\n'));
    return;
  }

  const runBind = async () => {
    // 清空订阅：clear / off / none / all
    if (['clear', 'off', 'none', 'all'].includes(sub)) {
      const list = a.favorites(chat) || [];
      if (!list.length) { await reply(title('✅', '订阅已是空的', '本对话没有需要清空的会话。')); return; }
      for (const it of [...list]) { try { await a.favoriteRemove(chat, it.id); } catch {} }
      await reply(title('✅', '已清空订阅', `已移除 ${list.length} 个会话，本对话不再接收它们的通知。`));
      return;
    }
    // 删除：/subscribe rm N、/subscribe del N、/subscribe -N（按订阅列表里的序号）
    const rmIdx = ['rm', 'del', 'remove', '-'].includes(sub) ? rest : (sub.startsWith('-') ? sub.slice(1) : '');
    if (rmIdx !== '' && /^\d+$/.test(rmIdx)) {
      const list = a.favorites(chat) || [];
      const idx = Number(rmIdx) - 1;
      if (idx < 0 || idx >= list.length) { await reply(title('⚠️', '序号超出范围', `当前订阅 ${list.length} 个，发送 ${code('/subscribe')} 查看。`)); return; }
      const targetId = list[idx].id; // 先存：favoriteRemove 可能改动同一数组引用
      const r = await a.favoriteRemove(chat, targetId);
      if (!r || !r.ok) { await reply(title('⚠️', '删除失败')); return; }
      await reply(title('✅', '已取消订阅', `${code(inline(targetId, 40))}`));
      return;
    }

    // 添加：/subscribe add <会话ID前缀>，或兼容旧习惯直接 /subscribe <ID前缀>
    // （序号走 resolveSessionByIndex 兜底；官方 /sessions 已退役，用 /session 卡片
    // 选中会自动订阅，一般无需手动添加）。
    let target = sub === 'add' ? rest : raw;
    if (!target) { await reply(title('⚠️', '缺少参数', `用法：${code('/subscribe add 会话ID前缀')}`)); return; }
    let label = '';
    if (/^\d+$/.test(target)) {
      try { target = await a.resolveSessionByIndex(message, Number(target)); } catch { target = ''; }
      if (!target) { await reply(title('⚠️', '找不到该会话', '用 /session 卡片选中会话会自动订阅；这里请填会话ID前缀。')); return; }
    }
    try {
      const res = await a.directory.resolve(target);
      if (!res || !res.ok) { await reply(title('⚠️', '找不到该会话', inline((res && res.reason) || target, 120))); return; }
      target = res.session.sessionId;
      label = res.session.title || '';
    } catch { /* resolve 不可用就用原值 */ }
    if (!/^[A-Za-z0-9_-]{4,}$/.test(target)) { await reply(title('⚠️', '会话标识无效', inline(target, 80))); return; }
    const r = await a.favoriteAdd(chat, target, label);
    if (!r || !r.ok) {
      await reply(title('⚠️', r && r.reason === 'full' ? '订阅已达上限' : '订阅失败',
        r && r.reason === 'full' ? '每个对话最多订阅 30 个会话。' : '请稍后重试。'));
      return;
    }
    const dup = (r.list || []).filter(x => x && x.id === target).length === 1;
    await reply(title('✅', dup ? '已订阅' : '已在订阅列表中',
      `${label ? inline(label, 40) + ' · ' : ''}${code(inline(target, 40))}\n> 该会话的通知会发到本对话；引用对应通知即可回复它。`));
  };
  if (typeof a.withBindingLock === 'function') {
    await a.withBindingLock(chat, runBind);
  } else {
    await runBind();
  }
}

/* ---------------- /say 按订阅序号直接向某会话发消息 ---------------- */

/** 把 /subscribe 订阅列表里的「序号 / ID前缀 / 标题」解析成订阅项。
 *  返回 { item } 命中、{ reason } 失败原因。 */
function pickFavorite(a, chat, token) {
  const list = (typeof a.favorites === 'function' ? a.favorites(chat) : []) || [];
  const t = String(token || '').trim();
  if (!list.length) return { reason: 'empty' };
  if (/^\d+$/.test(t)) {
    const idx = Number(t) - 1;
    if (idx < 0 || idx >= list.length) return { reason: 'range', total: list.length };
    return { item: list[idx] };
  }
  const low = t.toLowerCase();
  const byLabel = list.find(x => x && String(x.label || '').toLowerCase() === low);
  if (byLabel) return { item: byLabel };
  const prefix = list.filter(x => x && x.id && x.id.toLowerCase().startsWith(low));
  if (prefix.length === 1) return { item: prefix[0] };
  if (prefix.length > 1) return { reason: 'ambiguous', count: prefix.length };
  return { reason: 'miss' };
}

/** 订阅列表的编号视图（/say 无参时展示，供用户挑序号）。 */
async function favoriteLines(a, chat) {
  const list = (typeof a.favorites === 'function' ? a.favorites(chat) : []) || [];
  if (!list.length) return ['还没有订阅任何会话。用 /session 卡片选中会话即自动订阅。'];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    let name = it.label || '';
    try {
      if (a.directory && typeof a.directory.describe === 'function') {
        const info = await a.directory.describe(it.id);
        const t = info && typeof info === 'object' ? (info.title || '') : (typeof info === 'string' ? info : '');
        if (t) name = t;
      }
    } catch { /* describe 不可用就用订阅时存的 label */ }
    out.push(`${i + 1}. ${name ? inline(name, 36) + ' · ' : ''}${code(inline(it.id, 30))}`);
  }
  return out;
}

async function cmdSay(a, message, command, reply) {
  if (message.chatType !== 'single') { await reply(title('⚠️', '/say 只能在单聊里使用')); return; }
  const chat = message.chat;
  const rest = String(command.rest || '').trim();
  const usage = [
    title('✉️', '/say 向订阅的会话发消息'),
    '',
    `用法：${code('/say 序号 内容')} 或 ${code('/say 会话ID前缀 内容')}`,
    '> 序号来自 /subscribe 的订阅列表；消息发过去后，那一轮的回复会自动回到本对话。',
    '',
    '**可选的会话：**',
    ...(await favoriteLines(a, chat)),
  ].join('\n');
  if (!rest) { await reply(usage); return; }

  // 第一段是目标，其余全部算正文（正文里可以有空格）。
  const m = /^(\S+)\s+([\s\S]+)$/.exec(rest);
  if (!m) {
    await reply([
      title('⚠️', '缺少消息内容'),
      '',
      `用法：${code('/say 序号 内容')}`,
      '> 只发 /say 可以查看订阅列表。',
    ].join('\n'));
    return;
  }
  const token = m[1];
  const text = m[2].trim();
  if (!text) { await reply(title('⚠️', '消息内容是空的', `用法：${code('/say 序号 内容')}`)); return; }

  let sessionId = '';
  let label = '';
  const picked = pickFavorite(a, chat, token);
  if (picked.item) {
    sessionId = picked.item.id;
    label = picked.item.label || '';
  } else {
    const reasons = {
      empty: '本对话还没有订阅任何会话。用 /session 卡片选中会话即自动订阅。',
      range: `序号超出范围：当前订阅 ${picked.total} 个。发 ${code('/subscribe')} 查看列表。`,
      ambiguous: `有 ${picked.count} 个会话以该前缀开头，请改用序号。`,
    };
    if (reasons[picked.reason]) { await reply(title('⚠️', '找不到该会话', reasons[picked.reason])); return; }
    // 不在订阅列表里：允许直接给会话ID前缀（≥6 字符），发完提醒用户订阅。
    if (token.length < 6 || !/^[A-Za-z0-9_-]+$/.test(token)) {
      await reply(title('⚠️', '找不到该会话', `发 ${code('/subscribe')} 查看已订阅的序号。`));
      return;
    }
    let res;
    try { res = await a.directory.resolve(token); } catch { res = undefined; }
    if (!res || !res.ok || !res.session) {
      await reply(title('⚠️', '找不到该会话', inline((res && res.reason) || token, 120)));
      return;
    }
    sessionId = res.session.sessionId;
    label = res.session.title || '';
  }

  let title0 = label;
  try {
    const info = await a.describeSession(sessionId);
    if (info && info.title) title0 = info.title;
  } catch { /* 描述取不到不影响发送 */ }

  try {
    await a.queuePrompt(sessionId, text);
  } catch (e) {
    const msg = String(e && e.message || e);
    await reply(title('⚠️', '发送失败',
      /not found|no such|unknown session/i.test(msg)
        ? `该会话可能已被归档：${code(inline(sessionId, 40))}`
        : inline(msg, 300)));
    return;
  }

  const subscribed = typeof a.isSubscribed === 'function' ? a.isSubscribed(chat, sessionId) : true;
  await reply([
    title('📨', '已发送给该会话', `${title0 ? inline(title0, 40) + ' · ' : ''}${code(inline(sessionId, 40))}`),
    '',
    inline(text.replace(/\s+/g, ' '), 160),
    '',
    subscribed
      ? '> 那一轮跑完，回答会自动回到本对话。'
      : `> 该会话还没被本对话订阅，回复可能收不到。发 ${code('/subscribe ' + sessionId.slice(0, 13))} 订阅它。`,
  ].join('\n'));
}

/* ---------------- /history 最近 N 条 ---------------- */

async function cmdHistory(a, message, command, reply) {
  const sid = await liveSessionId(a, message);
  if (!sid) { await reply(title('⚠️', '当前对话还没有绑定会话')); return; }
  const raw = (command.args[0] || '').trim();
  const limit = /^\d+$/.test(raw) ? Number(raw) : 3;
  let items;
  try { items = await a.history(sid, limit); }
  catch (e) { await reply(title('⚠️', '读取历史失败', inline(e && e.message || e, 300))); return; }
  if (!items || !items.length) { await reply(title('📜', '没有可预览的历史', '本会话还没有完成的问答。')); return; }
  const lines = [title('📜', `最近 ${items.length} 条`), ''];
  for (const it of items) {
    const who = it.role === 'user' ? '🙋 你' : '🤖 我';
    const body = String(it.text || '').replace(/\s+/g, ' ').trim();
    lines.push(`**${who}**：${inline(body, 220)}`);
    lines.push('');
  }
  lines.pop();
  await reply(lines.join('\n'));
}

/* ---------------- /recall 历史答复找回 ---------------- */

async function cmdRecall(a, message, command, reply) {
  const sid = await liveSessionId(a, message);
  if (!sid) { await reply(title('⚠️', '当前对话还没有绑定会话')); return; }
  const keyword = String(command.args[0] || '').trim();
  if (!keyword) {
    await reply(title('🔎', '历史答复找回', '用法：/recall 关键词 —— 在本会话已完成回合里找回唯一匹配的答复。'));
    return;
  }
  if (typeof a.recoverAnswer !== 'function') {
    await reply(title('⚠️', '当前 DSH 不支持历史答复找回'));
    return;
  }
  let text;
  try { text = await a.recoverAnswer(sid, keyword, 3); }
  catch (e) { await reply(title('⚠️', '找回失败', inline(e && e.message || e, 300))); return; }
  if (!text) {
    await reply(title('🔎', '没有唯一匹配', `“${inline(keyword, 40)}” 没找到唯一完成的答复（0 条或多条）。换个更独特的词试试。`));
    return;
  }
  await reply(title('✅', '找到历史答复', inline(String(text).replace(/\s+/g, ' ').trim(), 400)));
}

/* ---------------- /preset Agent Preset ---------------- */

async function cmdPreset(a, message, command, reply) {
  let catalog;
  try { catalog = await a.presets(); }
  catch (e) { await reply(title('⚠️', '读取 Preset 失败', inline(e && e.message || e, 300))); return; }
  const items = (catalog && catalog.items) || [];
  if (!items.length) { await reply(title('🛠', '没有可用的 Agent Preset', '当前 DSH 没有挂载 agentPresets 注册表。')); return; }

  const group = a.currentGroup ? a.currentGroup(message) : undefined;
  const current = (group && group.preset) || '';
  const token = (command.args[0] || '').trim();

  if (!token) {
    const lines = [title('🛠', 'Agent Preset'), ''];
    items.forEach((it, i) => {
      const mark = it.id === current ? ' ✅' : (it.isDefault ? ' （Host 默认）' : '');
      lines.push(`${i + 1}. ${code(inline(it.id, 40))} · ${inline(it.label, 40)}${mark}${it.broken ? ' ⚠️不可用' : ''}`);
    });
    lines.push('', bullet('当前分组', current ? code(current) : '跟随 Host 默认'));
    lines.push('', `切换：${code('/preset 序号')} 或 ${code('/preset ID')}；跟随默认：${code('/preset --default')}`);
    lines.push(`> Preset 只在新建会话时生效；改完先发 ${code('/new')} 再发消息。`);
    await reply(lines.join('\n'));
    return;
  }

  if (token === '--default' || token === 'default') {
    try { await a.setGroupPreset(message, ''); }
    catch (e) { await reply(title('⚠️', '设置失败', inline(e && e.message || e, 300))); return; }
    await reply(title('✅', '已恢复跟随 Host 默认', `下次 ${code('/new')} 之后生效。`));
    return;
  }

  let picked;
  if (/^\d+$/.test(token)) picked = items[Number(token) - 1];
  else if (token.startsWith('id:')) picked = items.find(it => it.id === token.slice(3));
  else picked = items.find(it => it.id === token) || items.find(it => it.label === token);

  if (!picked) { await reply(title('⚠️', '没有这个 Preset', `发送 ${code('/preset')} 查看序号。`)); return; }
  if (picked.broken) { await reply(title('⚠️', '这个 Preset 当前不可用', code(picked.id))); return; }

  try { await a.setGroupPreset(message, picked.id); }
  catch (e) { await reply(title('⚠️', '设置失败', inline(e && e.message || e, 300))); return; }
  await reply([
    title('✅', 'Preset 已切换'),
    '',
    bullet('Preset', `${code(picked.id)} · ${inline(picked.label, 40)}`),
    '',
    `只在新建会话时生效：先发 ${code('/new')}，再发消息。`,
  ].join('\n'));
}

/* ---------------- /batch 批量输入 ---------------- */

const BATCH_MAX = 10;

/** 每个 chat 一份缓冲。放 a.state（即 hub），插件重建不丢。 */
function batchBuf(a) {
  if (!a.state.batchInput) a.state.batchInput = new Map();
  return a.state.batchInput;
}

async function cmdBatch(a, message, command, reply) {
  if (message.chatType !== 'single') { await reply(title('⚠️', '批量输入只能在单聊里使用')); return; }
  const buf = batchBuf(a);
  const cur = buf.get(message.chat);
  if (cur && cur.items && cur.items.length) {
    await reply(title('📥', '已经在批量输入中', `已收集 ${cur.items.length} 条。${code('/send')} 提交，${code('/abort')} 放弃。`));
    return;
  }
  buf.set(message.chat, { items: [], startedAt: Date.now() });
  await reply([
    title('📥', '开始批量输入'),
    '',
    `接下来的文字会先收集起来（最多 ${BATCH_MAX} 条），不会立刻提交。`,
    `- ${code('/send')} — 按原顺序一次性提交`,
    `- ${code('/abort')} — 放弃已收集的内容`,
  ].join('\n'));
}

/** 批量输入态的纯文字吸入。返回 true 表示已接管这条消息。 */
function absorbBatch(a, message, content) {
  const buf = batchBuf(a);
  const cur = buf.get(message.chat);
  if (!cur) return false;
  const text = String(content || '').trim();
  if (!text) return false;
  if (cur.items.length >= BATCH_MAX) {
    return { full: true, count: cur.items.length };
  }
  cur.items.push(text);
  return { buffered: true, count: cur.items.length };
}

async function cmdSend(a, message, command, reply) {
  if (message.chatType !== 'single') { await reply(title('⚠️', '批量输入只能在单聊里使用')); return; }
  const buf = batchBuf(a);
  const cur = buf.get(message.chat);
  if (!cur || !cur.items.length) { await reply(title('⚠️', '没有待提交的内容', `先发 ${code('/batch')} 开始收集。`)); return; }
  const items = cur.items.slice();
  buf.delete(message.chat);
  const merged = items.join('\n\n');
  // 不要在这里 complete：官方 submitPrompt 内部会 awaitTurn，本轮完成/失败由
  // onTurnEnd / prompt-failed 收口；提前 complete 会把这些通知吞掉（round.done 幂等）。
  await a.submitPrompt(message, command.round, merged);
  await reply(title('📤', `已提交 ${items.length} 条`, inline(merged.replace(/\s+/g, ' '), 200)));
}

async function cmdCancelBatch(a, message, command, reply) {
  const buf = batchBuf(a);
  const cur = buf.get(message.chat);
  if (!cur || !cur.items.length) { await reply(title('ℹ️', '没有正在进行的批量输入')); return; }
  buf.delete(message.chat);
  await reply(title('🗑', `已放弃 ${cur.items.length} 条`));
}

/* ---------------- /steer 任务中插话 ---------------- */

async function cmdSteer(a, message, command, reply) {
  const sid = await liveSessionId(a, message);
  if (!sid) { await reply(title('⚠️', '当前对话还没有绑定会话')); return; }
  const text = String(command.rest || '').trim();
  if (!text) {
    await reply([
      title('💬', '用法'),
      '',
      `发送 ${code('/steer 补充指令')}，把这句话插进**正在运行**的那一轮。`,
      '> 只在当前回合运行中可用；回合结束后请直接发普通消息。',
    ].join('\n'));
    return;
  }
  try {
    await a.steer(sid, text);
  } catch (e) {
    const msg = String(e && e.message || e);
    const unavailable = /steer-unavailable|no longer accepts|not running/i.test(msg);
    await reply(title('⚠️', unavailable ? '当前没有正在运行的回合' : '插话失败',
      unavailable ? `先发一条消息让回合跑起来，再发 ${code('/steer ...')}。` : inline(msg, 300)));
    return;
  }
  await reply(title('✅', '补充指令已插入当前回合', inline(text.replace(/\s+/g, ' '), 160)));
}

/* ---------------- 分发 ---------------- */

const HANDLERS = {
  model: cmdModel, variant: cmdVariant, permission: cmdPermission, plan: cmdPlan,
  usage: cmdUsage, overview: cmdOverview, cleanup: cmdCleanup,
  title: cmdTitle, interrupt: cmdInterrupt, subscribe: cmdSubscribe,
  history: cmdHistory, preset: cmdPreset, steer: cmdSteer,
  batch: cmdBatch, send: cmdSend, abort: cmdCancelBatch, recall: cmdRecall,
  say: cmdSay,
};

/** 解析 `/name rest` */
function parseOwned(content) {
  const m = /^\/([A-Za-z]+)(?:\s+([\s\S]*))?$/.exec(String(content).trim());
  if (!m) return undefined;
  const name = m[1].toLowerCase();
  if (!OWNED.has(name)) return undefined;
  const rest = (m[2] || '').trim();
  return { name, rest, args: rest ? rest.split(/\s+/) : [] };
}

/**
 * 处理 18 个自有命令 + 合并版 /help。命中并处理返回 true；否则 false（交回官方）。
 */
async function handleOwnedCommand(a, message, round, content, reply) {
  // 菜单点击（dispatchMenuTap）传入的是桩 round（只有 {id, chat}，没有 init）。
  // 官方 rounds.complete → emit() 会读 round.init.chatId，桩 round 会抛
  // "Cannot read properties of undefined (reading 'chatId')"。统一在此收口：
  // 只有真实 round（带 init）才交给官方完成，桩 round 直接跳过。
  const completeCommand = () => {
    if (round && round.init && a.rounds) a.rounds.complete(round, 'command');
  };
  const trimmed = String(content || '').trim();
  const helpMatch = /^\/(help|h)$/i.exec(trimmed);
  if (helpMatch) {
    // 合并版帮助：官方 HELP_TEXT 不含新增的 18 个命令，这里输出完整版。
    try { await reply(HELP_TEXT_FULL); }
    catch (e) { a.journal.write({ event: 'wecom.command.error', name: 'help', error: String(e && e.message || e) }); }
    completeCommand();
    return true;
  }

  const command = parseOwned(trimmed);
  if (!command) return false;
  const handler = HANDLERS[command.name];
  if (!handler) return false;
  try {
    if (!a.getPolicy().isAdmin(message.user)) {
      await reply(title('⚠️', '需要管理员权限'));
      completeCommand();
      return true;
    }
    await handler(a, message, { ...command, round }, reply);
  } catch (e) {
    a.journal.write({ event: 'wecom.command.error', name: command.name, error: String(e && e.message || e) });
    try { await reply(title('⚠️', `/${command.name} 执行出错`, inline(e && e.message || e, 300))); } catch { }
  }
  // 若该 round 已被 submitPrompt 接管（awaitTurn 写入了 requestId），完成/失败由
  // onTurnEnd 收口；此处再 complete 会把本轮通知吞掉（round.done 幂等）。纯命令没有
  // requestId，仍在这里统一收口。
  if (!round.requestId) completeCommand();
  return true;
}

module.exports = {
  handleOwnedCommand, absorbBatch, BATCH_MAX,
  OWNED, HELP_ALIASES, HELP_TEXT_FULL,
};
