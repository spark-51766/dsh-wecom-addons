// tools/rebase.cjs — 官方 dsh-wecom-bot 升级后，把 host/ 自管副本对齐到新版
//
// 用法：
//   node tools/rebase.cjs                        # 默认 profile：desktop
//   node tools/rebase.cjs --from web             # 指定 profile
//   node tools/rebase.cjs --dry-run              # 只看计划，不写文件
//   node tools/rebase.cjs --from web --dry-run
//
// 架构（见 host/BASELINE.md）：host/ 是官方 dist/host/ 的整体 fork。只有
// host/bridge/index.js 被打过补丁，其余文件都是官方原样字节。所以「对齐新版」
// = 官方新版整文件覆盖 host/，再用 tools/patches.cjs 把补丁重打进 bridge/index.js。
//
// patches.cjs 是补丁的唯一权威（声明式锚点），本脚本不含任何硬编码补丁。
// 官方改坏了某处上下文导致锚点失配时：不写 host/bridge/index.js（保留上一份可用
// 副本），把失配详情落到 host/PENDING-PATCHES.md 等人补锚点变体。
//
// 退出码：0 = 已对齐 / 无需对齐；1 = 失败；2 = --dry-run 且有差异未写。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const HERE = __dirname;
const PLUGIN_DIR = path.resolve(HERE, '..');
const HOST_DIR = path.join(PLUGIN_DIR, 'host');
const BASELINE_MD = path.join(HOST_DIR, 'BASELINE.md');
const PENDING_MD = path.join(HOST_DIR, 'PENDING-PATCHES.md');
const PATCHED_REL = 'bridge/index.js';

const patches = require('./patches.cjs');
const checkBaseline = require('./check-baseline.cjs');

const GENERATED_BEGIN = '<!-- BASELINE:GENERATED:BEGIN -->';
const GENERATED_END = '<!-- BASELINE:GENERATED:END -->';

/** 旧注入版把 addons.cjs 写成了硬编码绝对路径；统一折回相对路径再参与匹配。 */
const ADDONS_REQUIRE_RE = /__wecomAddonsRequire\((['"])(?:[^'"\\]|\\.)*?addons\.cjs\1\)/;
const ADDONS_REQUIRE_CANON = "__wecomAddonsRequire('../../addons.cjs')";

/**
 * 从 profile 里的 dist 文件取出**未注入的官方原文**。
 * dist 可能已经是注入过的（本插件历史上改过官方 dist），所以我们不能直接拿它当 clean 源：
 *   1. 有标记 → 先 revert 掉 14 处补丁 + plan 重放，还原成官方原文
 *   2. 顺手把旧注入写死的绝对路径折回相对路径
 * revert 的可靠性由 patches.cjs 的「注入文本唯一」保证，双向 roundtrip 已验证逐字节可逆。
 * @returns {{ clean: string, how: 'already-clean' | 'reverted' }}
 */
function toClean(text) {
  const canonical = text.replace(ADDONS_REQUIRE_RE, () => ADDONS_REQUIRE_CANON);
  if (patches.countMarkers(canonical) === 0) return { clean: canonical, how: 'already-clean' };
  const reverted = patches.revert(canonical);
  if (!reverted.ok) {
    throw new Error(
      `官方 dist 已被注入过，但 revert 不完整（序号 ${reverted.missed.join(', ') || 'plan 重放残留'}）。`
      + ' 无法还原官方原文，请手工从 npm 包重新解出 dist/host/bridge/index.js。',
    );
  }
  return { clean: reverted.text, how: 'reverted' };
}

// ── 参数 ─────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const out = { profile: 'desktop', dryRun: false, force: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--from' || a === '--profile') out.profile = argv[++i];
    else if (a.startsWith('--from=')) out.profile = a.slice(7);
    else if (a.startsWith('--profile=')) out.profile = a.slice(10);
    else if (a === '--dry-run' || a === '-n') out.dryRun = true;
    else if (a === '--force') out.force = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`未知参数：${a}`);
  }
  return out;
}

// ── 官方源定位 ───────────────────────────────────────────────────────────────
/** @returns {{ profileDir: string, distHost: string, version: string|null }} */
function locateOfficial(profile) {
  const profileDir = checkBaseline.resolveProfileDir(profile);
  if (!profileDir) throw new Error(`找不到 profile 目录（profile=${profile}）`);

  const pkgRoot = path.join(profileDir, 'node_modules', 'dsh-wecom-bot');
  let version = null;
  try { version = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8')).version || null; } catch { /* 下面统一报 */ }

  const distHost = path.join(pkgRoot, 'dist', 'host');
  if (!fs.existsSync(distHost)) throw new Error(`官方包缺 dist/host：${distHost}`);
  return { profileDir, distHost, version };
}

// ── 文本工具 ─────────────────────────────────────────────────────────────────
/** UTF-8 无 BOM + LF 行尾。host/bridge/index.js 的硬性要求，其余文件同样按此落盘。 */
function normalize(text) {
  let t = text;
  if (t.charCodeAt(0) === 0xfeff) t = t.slice(1);
  return t.includes('\r\n') ? t.replace(/\r\n/g, '\n') : t;
}

const readText = file => normalize(fs.readFileSync(file, 'utf8'));

/** 递归列 .js，返回相对路径（正斜杠归一，已排序）。 */
function listJs(root) {
  const out = [];
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile() && entry.name.endsWith('.js')) out.push(rel);
    }
  };
  walk(root, '');
  return out.sort();
}

// ── 组装目标文件集 ───────────────────────────────────────────────────────────
/**
 * @returns {{
 *   files: Map<string,string>,       // 相对 host/ 的路径 → 应写入的内容（不含失配的 bridge/index.js）
 *   patch: ReturnType<typeof patches.apply>,
 *   clean: string,                   // 官方新版 bridge/index.js 原文
 *   sources: { host: string, shared: string },
 * }}
 */
function buildTargets({ distHost }) {
  const hostDir = distHost;
  const sharedFile = path.resolve(distHost, '..', 'shared', 'protocol.js');
  if (!fs.existsSync(path.join(distHost, 'bridge'))) throw new Error(`官方 dist 缺 bridge/：${path.join(distHost, 'bridge')}`);
  if (!fs.existsSync(sharedFile)) throw new Error(`官方 dist 缺 shared/protocol.js：${sharedFile}`);

  const files = new Map();
  for (const rel of listJs(hostDir)) {
    if (rel === PATCHED_REL) continue; // 补丁文件单独处理
    files.set(rel, readText(path.join(hostDir, rel)));
  }
  files.set('shared/protocol.js', readText(sharedFile));

  const raw = readText(path.join(hostDir, PATCHED_REL));
  const { clean, how } = toClean(raw);
  const patch = patches.apply(clean);
  if (patch.ok) files.set(PATCHED_REL, patch.text); // 失配时干脆不放进来，避免半成品覆盖

  return { files, patch, clean, recovered: how, sources: { host: hostDir, shared: sharedFile } };
}

/** 目标 vs 现有 host/。 */
function diffAgainstHost(files) {
  const added = [];
  const changed = [];
  const same = [];
  for (const [rel, content] of files) {
    const abs = path.join(HOST_DIR, rel);
    if (!fs.existsSync(abs)) { added.push(rel); continue; }
    if (readText(abs) === content) same.push(rel);
    else changed.push(rel);
  }
  // 官方已删除、但 host/ 里还留着的 .js：不自动删（可能有人手工补过），只报告
  const extra = listJs(HOST_DIR).filter(rel => !files.has(rel));
  return { added, changed, extra, same };
}

// ── 语法校验 ─────────────────────────────────────────────────────────────────
function syntaxCheck(rel, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wecom-rebase-'));
  const file = path.join(dir, 'check.mjs'); // .mjs 让 node --check 按 ESM 解析
  const errFile = path.join(dir, 'stderr.txt');
  let fd;
  try {
    fs.writeFileSync(file, content, 'utf8');
    // 注意：不能用 stdio:'pipe' —— 沙箱里子进程拿不到命名管道，spawnSync 直接 EPERM。
    // 改成把 stderr 重定向到临时文件（'ignore' 会丢掉报错原文，无法定位语法错误）。
    fd = fs.openSync(errFile, 'w');
    execFileSync(process.execPath, ['--check', file], { stdio: ['ignore', 'ignore', fd] });
    return { ok: true };
  } catch (error) {
    let detail = '';
    try { detail = fs.readFileSync(errFile, 'utf8').trim(); } catch { /* 落盘失败就用下面的兜底 */ }
    if (!detail) detail = String((error && error.message) || error);
    return { ok: false, message: `${rel}: ${detail}` };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ── BASELINE.md 生成区 ───────────────────────────────────────────────────────
/** 当前基线表格 —— 全部由实测数据算出，不手写。 */
function generatedBlock({ version, sources, files }) {
  const { root, bridge } = countLayout();
  const patched = files.get(PATCHED_REL) || '';
  const markerLines = [];
  patched.split('\n').forEach((line, i) => { if (line.includes(patches.MARKER)) markerLines.push(i + 1); });
  const planLines = [];
  patched.split('\n').forEach((line, i) => {
    if (line.includes("delegated: 'review-wecom'") || line.includes('pushPlanDocument(chats')) planLines.push(i + 1);
  });

  const rows = [
    `| 基线官方版本 | **${version || '未知'}** |`,
    `| 基线来源 | \`${sources.host}\` |`,
    `| 对齐日期 | ${new Date().toISOString().slice(0, 10)} |`,
    `| 文件数 | ${root + bridge + 1} 个 \`.js\`（${root} 个 host 根模块 + ${bridge} 个 \`bridge/\` 模块 + 1 个 \`shared/protocol.js\`） |`,
    `| 补丁标记 | \`${PATCHED_REL}\` 内 ${markerLines.length} 处（期望 ${patches.EXPECTED_MARKERS}） |`,
    `| plan 重放 | ${patches.planApplied(patched) ? '已生效' : '未生效'}，落在第 ${planLines.join('、') || '?'} 行 |`,
  ];

  const lines = [
    GENERATED_BEGIN,
    '<!-- 本区块由 node tools/rebase.cjs 自动生成，手改会被下次 rebase 覆盖。 -->',
    '',
    '| 项 | 值 |',
    '|---|---|',
    ...rows,
    '',
    '`/* @wecom-addons-hook */` 标记行号：',
    '',
    markerLines.join(', ') || '（无）',
    '',
    GENERATED_END,
  ];
  return lines.join('\n');
}

/** 数 host/ 的模块布局（现有副本，不是目标）。 */
function countLayout() {
  const all = listJs(HOST_DIR);
  const bridge = all.filter(rel => rel.startsWith('bridge/')).length;
  const root = all.filter(rel => !rel.includes('/')).length;
  return { root, bridge, all };
}

function writeBaselineMd(fields) {
  const block = generatedBlock(fields);
  const current = fs.existsSync(BASELINE_MD) ? readText(BASELINE_MD) : '';
  if (!current) throw new Error(`缺 ${BASELINE_MD}，请先建好文件骨架（含 ${GENERATED_BEGIN} 标记）`);

  const begin = current.indexOf(GENERATED_BEGIN);
  const end = current.indexOf(GENERATED_END);
  let next;
  if (begin >= 0 && end > begin) {
    next = current.slice(0, begin) + block + current.slice(end + GENERATED_END.length);
  } else {
    throw new Error(`${BASELINE_MD} 里找不到 ${GENERATED_BEGIN} / ${GENERATED_END} 标记对`);
  }
  fs.writeFileSync(BASELINE_MD, next, 'utf8');
}

// ── 失配报告 ─────────────────────────────────────────────────────────────────
function writePending({ patch, clean, profile, version }) {
  const missedSet = new Set(patch.missed);
  const lines = [
    '# PENDING-PATCHES（补丁失配，需手工补锚点变体）',
    '',
    `- 生成时间：${new Date().toISOString()}`,
    `- 来源 profile：\`${profile}\`（官方版本 ${version || '未知'}）`,
    `- 补丁命中：${patch.applied.length}/${patches.PATCHES.length}`,
    `- 失配序号：${patch.missed.length ? patch.missed.join(', ') : '（无）'}`,
    `- plan 重放：${patch.planApplied ? '已生效' : '未生效'}`,
    '',
    '`host/bridge/index.js` **未被改写**，仍跑上一份可用副本。其余文件已同步到官方新版。',
    '',
    '## 怎么修',
    '',
    `1. 打开 \`tools/patches.cjs\`，找到下面列出的序号（1-based，对应 \`PATCHES\` 数组）。`,
    `2. 从官方新版 \`bridge/index.js\`（本文末附了原文）里找到对应那段源码，作为**新变体**加进该项的变体数组：`,
    '   `[[锚点新, 注入新], [锚点旧, 注入旧]]` —— 最新的放最前面。',
    '3. 锚点与注入文本必须**成对**：注入文本要贴合该版本上下文（例如新版没有 `replyCards` 参数，注入里就不能出现它）。',
    '4. 重跑 `node tools/rebase.cjs`。',
    '',
    '## 失配项',
    '',
  ];

  for (const n of patch.missed) {
    const entry = patches.PATCHES[n - 1];
    const variants = Array.isArray(entry && entry[0]) ? entry : [entry];
    lines.push(`### 第 ${n} 项`, '', '已知锚点（每个都必须在新版里找不到才算真失配）：', '');
    for (const pair of variants) {
      lines.push('```js', String((pair && pair[0]) || '（空）'), '```', '');
    }
  }

  if (!patch.planApplied) {
    lines.push('### plan 重放', '', '`PLAN_ANCHOR` 未命中 —— 官方 onQuestion 的 plan-review 分支已改写。', '', '```js', patches.PLAN_ANCHOR, '```', '');
  }

  lines.push(
    '## 官方新版 `bridge/index.js` 原文',
    '',
    '```js',
    clean,
    '```',
    '',
  );

  fs.writeFileSync(PENDING_MD, lines.join('\n'), 'utf8');
  return PENDING_MD;
}

// ── 主流程 ───────────────────────────────────────────────────────────────────
function main() {
  const log = msg => process.stdout.write(`${msg}\n`);
  const err = msg => process.stderr.write(`${msg}\n`);

  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (error) { err(error.message); return 1; }
  if (args.help) {
    log('用法：node tools/rebase.cjs [--from <profile>] [--dry-run] [--force]');
    log('  --from <profile>  官方包所在 profile，默认 desktop');
    log('  --dry-run, -n     只打印计划，不写任何文件');
    log('  --force           补丁失配时也写入其余文件（bridge/index.js 仍不动）');
    return 0;
  }

  let official;
  try { official = locateOfficial(args.profile); } catch (error) { err(`定位官方源失败：${error.message}`); return 1; }
  log(`官方源  profile=${args.profile}  version=${official.version || '未知'}`);
  log(`        ${official.distHost}`);

  const before = checkBaseline({ profile: args.profile });
  if (!before.stale && !args.force && !args.dryRun) {
    log(`\n已对齐（基线 ${before.baseline} = 已安装 ${before.installed}），无需 rebase。`);
    log('要强制重打补丁请加 --force。');
    return 0;
  }

  let built;
  try { built = buildTargets(official); } catch (error) { err(`组装目标文件失败：${error.message}`); return 1; }
  const { files, patch, clean, recovered, sources } = built;
  if (recovered === 'reverted') log('注意    官方 dist 已是被注入过的版本，已 revert 还原出官方原文再重打补丁');

  log(`补丁    命中 ${patch.applied.length}/${patches.PATCHES.length}，标记 ${patches.countMarkers(patch.text || '')}/${patches.EXPECTED_MARKERS}，plan 重放 ${patch.planApplied ? '已生效' : '未生效'}`);

  if (!patch.ok) {
    err(`\n补丁失配：序号 ${patch.missed.join(', ') || '（plan 重放未生效）'}`);
    const pending = writePending({ patch, clean, profile: args.profile, version: official.version });
    err(`失配详情已写入 ${pending}`);
    if (!args.force) {
      err('补上锚点变体后重跑。确认要用半成品继续请加 --force（bridge/index.js 仍不会被改写）。');
      return 1;
    }
    err('--force：继续同步其余文件，bridge/index.js 保持现有副本。');
  }

  const diff = diffAgainstHost(files);
  log(`\n对比 host/  新增 ${diff.added.length}  修改 ${diff.changed.length}  未变 ${diff.same.length}`);
  diff.added.forEach(rel => log(`  + ${rel}`));
  diff.changed.forEach(rel => log(`  ~ ${rel}`));
  if (diff.extra.length) {
    log(`  官方新版已无 ${diff.extra.length} 个文件（保留不删，请人工确认）:`);
    diff.extra.forEach(rel => log(`  ? ${rel}`));
  }

  const toWrite = [...diff.added, ...diff.changed];
  if (!toWrite.length) log('\n文件内容已与官方新版一致。');

  if (args.dryRun) {
    log('\n--dry-run：未写入任何文件。');
    return toWrite.length || diff.extra.length ? 2 : 0;
  }

  // 先全量语法校验，任何一个是坏的都不写盘
  const failures = [];
  for (const rel of toWrite) {
    const result = syntaxCheck(rel, files.get(rel));
    if (!result.ok) failures.push(result.message);
  }
  if (failures.length) {
    err(`\n语法校验失败，未写入任何文件：\n${failures.join('\n')}`);
    return 1;
  }
  log(`\n语法校验  ${toWrite.length} 个文件全部通过`);

  for (const rel of toWrite) {
    const abs = path.join(HOST_DIR, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, files.get(rel), 'utf8');
  }

  try {
    writeBaselineMd({ version: official.version, sources, files });
  } catch (error) {
    err(`\n文件已写入，但 BASELINE.md 更新失败：${error.message}`);
    return 1;
  }

  if (patch.ok && fs.existsSync(PENDING_MD)) {
    fs.rmSync(PENDING_MD, { force: true });
    log('已清理旧的 host/PENDING-PATCHES.md');
  }

  log(`\n完成  写入 ${toWrite.length} 个文件  BASELINE.md → ${official.version || '未知'}`);
  const after = checkBaseline({ profile: args.profile });
  log(`复查  ${after.reason}`);
  if (after.stale) { err('复查仍 stale，说明基线号没更新成功。'); return 1; }
  return 0;
}

process.exitCode = main();
