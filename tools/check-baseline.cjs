// tools/check-baseline.cjs — 基线一致性自检
//
// 用途：比较 host/ 自管副本记录的官方基线版本，与机器上实际安装的
// dsh-wecom-bot 版本。输出 { baseline, installed, stale, profileDir, reason }。
//
// 两种用法：
//   1) 命令行：node tools/check-baseline.cjs [--profile web|desktop]
//   2) 被 index.js require：const check = require('./tools/check-baseline.cjs'); check({ profile })
//
// baseline 的来源是 host/BASELINE.md 里的那行表格（唯一权威），不另设 JSON 文件，
// 避免两处记录打架。
//
// 2026-12-14 语义修正（重要）：
//   自管宿主之后，addon 根本不跑官方 dsh-wecom-bot 的代码，所以「某个 profile 里装的
//   官方版本和我基线不一样」本身不是问题。真正需要报警的只有一种情况——**机器上装了比
//   基线更新的官方包**（说明官方发布了新版本，我们的 fork 该 rebase 了）。
//   旧实现是「取某个 profile 的版本，!= 就报 stale」，在本机（desktop 1.2.3 / web 1.2.2，
//   基线 1.2.3）会天天报假过期，且宿主进程里没有 DSH_PROFILE* 环境变量，兜底还会硬落到
//   profiles/web 上，把 1.2.2 当「官方最新版」显示出来。改为：默认扫**所有** profile，
//   取其中最高的官方版本作为 installed，只有 installed > baseline 才 stale。

const fs = require('node:fs');
const path = require('node:path');

const HERE = __dirname;
const HOST_DIR = path.resolve(HERE, '..', 'host');
const BASELINE_MD = path.join(HOST_DIR, 'BASELINE.md');

/** 从 host/BASELINE.md 的表格里读「基线官方版本」。 */
function readBaseline() {
  let text;
  try {
    text = fs.readFileSync(BASELINE_MD, 'utf8');
  } catch (e) {
    return { baseline: null, error: `无法读取 host/BASELINE.md：${e && e.message || e}` };
  }
  // 表格行形如：| 基线官方版本 | **1.2.2** |
  const m = text.match(/^\|\s*基线官方版本\s*\|\s*\**\s*v?([0-9][0-9A-Za-z.\-+]*)\s*\**\s*\|/m);
  if (!m) {
    return { baseline: null, error: 'host/BASELINE.md 里没找到「基线官方版本」表格行' };
  }
  return { baseline: m[1] };
}

/** 比较两个点分数字版本：a>b 返回 >0，相等返回 0，a<b 返回 <0。非数字段退化为字符串比较。 */
function compareVersions(a, b) {
  const norm = (v) => String(v || '').replace(/^v/i, '').split(/[.\-+]/);
  const pa = norm(a);
  const pb = norm(b);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i += 1) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = Number(x);
    const ny = Number(y);
    const bothNum = Number.isFinite(nx) && Number.isFinite(ny);
    if (bothNum) {
      if (nx !== ny) return nx - ny;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

function dshHome() {
  return process.env.DSH_HOME
    || path.join(process.env.USERPROFILE || require('node:os').homedir(), '.dsh');
}

/** 读某个 profile 里官方 dsh-wecom-bot 的版本；未安装返回 null。 */
function readInstalled(profileDir) {
  if (!profileDir) return null;
  const pkg = path.join(profileDir, 'node_modules', 'dsh-wecom-bot', 'package.json');
  try {
    return JSON.parse(fs.readFileSync(pkg, 'utf8')).version || null;
  } catch {
    return null;
  }
}

/** 扫 profiles/ 下所有装了官方 dsh-wecom-bot 的目录 → [{ profile, dir, version, mtime }]。 */
function scanProfiles(home = dshHome()) {
  const root = path.join(home, 'profiles');
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const d of entries) {
    if (!d.isDirectory()) continue;
    const dir = path.join(root, d.name);
    const pkg = path.join(dir, 'node_modules', 'dsh-wecom-bot', 'package.json');
    let mtime = 0;
    let version = null;
    try {
      mtime = fs.statSync(pkg).mtimeMs;
      version = JSON.parse(fs.readFileSync(pkg, 'utf8')).version || null;
    } catch {
      continue; // 这个 profile 没装官方包
    }
    out.push({ profile: d.name, dir, version, mtime });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/**
 * 解析单个 profile 目录（给 rebase.cjs 用：它需要一个明确的「从哪拷官方 dist」）。
 * 顺序：显式参数 > DSH_PROFILE_DIR > DSH_HOME/profiles/<DSH_PROFILE> > 装了官方包且最新的那个。
 */
function resolveProfileDir(profile) {
  const home = dshHome();
  const candidates = [];
  if (profile) {
    if (path.isAbsolute(profile)) candidates.push(profile);
    else candidates.push(path.join(home, 'profiles', profile));
  }
  if (process.env.DSH_PROFILE_DIR) candidates.push(process.env.DSH_PROFILE_DIR);
  if (process.env.DSH_PROFILE) candidates.push(path.join(home, 'profiles', process.env.DSH_PROFILE));
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch { /* next */ }
  }
  // 兜底**不硬编码 profiles/web**：扫 profiles/ 取真正装了官方包、且 dsh-wecom-bot 最新
  // 的那个（官方一升级，被升级的 profile 必然最新，正好是要对齐的来源）。
  const scanned = scanProfiles(home);
  if (scanned.length) return scanned[0].dir;
  return null;
}

/**
 * @param {{ profile?: string }} [options] profile 只用于**显式指定**单个 profile（CLI 场景）；
 *   不传时扫全部 profile —— 宿主进程里没人给得出「我是哪个 profile」。
 * @returns {{ baseline: string|null, installed: string|null, stale: boolean, profileDir: string|null,
 *            profiles: Array<{profile: string, version: string|null, dir: string}>, reason: string }}
 */
function checkBaseline(options = {}) {
  const { baseline, error } = readBaseline();
  const all = scanProfiles();

  let picked;
  if (options.profile) {
    // 显式指定：只看这一个（找不到就回落到 resolveProfileDir 的老行为）
    const dir = resolveProfileDir(options.profile);
    picked = all.filter((p) => dir && path.resolve(p.dir) === path.resolve(dir));
    if (!picked.length && dir) {
      picked = [{ profile: options.profile, dir, version: readInstalled(dir), mtime: 0 }];
    }
  } else {
    picked = all;
  }

  // installed = 这些 profile 里最高的官方版本（版本读不出来的忽略）
  let installed = null;
  let installedDir = null;
  for (const p of picked) {
    if (!p.version) continue;
    if (installed === null || compareVersions(p.version, installed) > 0) {
      installed = p.version;
      installedDir = p.dir;
    }
  }
  if (installed === null && picked.length) {
    // 都读不出版本号，至少把目录回带，方便排障
    installedDir = picked[0].dir;
  }

  let stale = false;
  let reason = '';
  if (error) {
    reason = error;
  } else if (!picked.length) {
    reason = '未找到任何装了官方 dsh-wecom-bot 的 profile（自管 host/ 不依赖它，属正常）';
  } else if (!installed) {
    reason = '读到 profile 目录但解析不出版本号，无法判断基线';
  } else if (compareVersions(installed, baseline) > 0) {
    stale = true;
    reason = `官方 bot 已升级至 ${installed}，addon 基线为 ${baseline}；增强功能仍跑在旧版桥上，运行 node tools/rebase.cjs 对齐`;
  } else if (compareVersions(installed, baseline) < 0) {
    reason = `机器上最新的官方包是 ${installed}，低于基线 ${baseline}（旧版本，不影响自管宿主，无需处理）`;
  } else {
    reason = `基线一致（${baseline}）`;
  }

  return {
    baseline: baseline ?? null,
    installed,
    stale,
    profileDir: installedDir,
    profiles: picked.map((p) => ({ profile: p.profile, version: p.version, dir: p.dir })),
    reason,
  };
}

module.exports = checkBaseline;
module.exports.checkBaseline = checkBaseline;
module.exports.readBaseline = readBaseline;
module.exports.resolveProfileDir = resolveProfileDir;
module.exports.scanProfiles = scanProfiles;
module.exports.compareVersions = compareVersions;

if (require.main === module) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--profile');
  const profile = i >= 0 ? argv[i + 1] : undefined;
  const result = checkBaseline({ profile });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exitCode = result.stale ? 2 : 0;
}
