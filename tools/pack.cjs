#!/usr/bin/env node
/**
 * 打包自包含安装包：把运行时依赖（node_modules 里的全部包）一起装进 tgz。
 * 产出的 tgz 可放在任意位置，DSH 用 `pnpm add <tgz>`（插件页「添加插件」选本地包 /
 * 把路径传给 plugin_manager install_bundle）安装；解包后是 profile/node_modules 里的
 * 真实目录，运行时不依赖工作区路径，也不依赖独立拉取依赖包。
 *
 * 用法（在插件目录下）：
 *   node tools/pack.cjs            # 生成 dist/dsh-wecom-addons-<version>.tgz
 *   npm run pack:self
 *
 * 如果当前环境（如沙箱）拒绝了 npm 默认缓存目录，先设 npm_config_cache 到可写目录。
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const bundled = Array.isArray(pkg.bundledDependencies) ? pkg.bundledDependencies : [];
if (!bundled.length) {
  console.error('package.json 缺少 bundledDependencies —— 打出来的包不会带依赖，已中止。');
  process.exit(1);
}
const missing = bundled.filter((name) => !fs.existsSync(path.join(root, 'node_modules', name, 'package.json')));
if (missing.length) {
  console.error('node_modules 缺少 bundledDependencies 列出的包:\n  ' + missing.join('\n  '));
  console.error('请先在插件目录执行 npm install --omit=dev（或 npm ci）后重试。');
  process.exit(1);
}

const dist = path.join(root, 'dist');
fs.mkdirSync(dist, { recursive: true });
const expected = `${pkg.name.replace(/^@/, '').replace(/\//g, '-')}-${pkg.version}.tgz`;

const execDir = path.dirname(process.execPath);
const npmCli = [
  path.join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  path.join(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
].find((p) => fs.existsSync(p));

let result;
if (npmCli) {
  result = spawnSync(process.execPath, [npmCli, 'pack', '--pack-destination', dist], { cwd: root, stdio: 'inherit', env: process.env });
} else {
  result = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--pack-destination', dist], {
    cwd: root, stdio: 'inherit', env: process.env, shell: process.platform === 'win32',
  });
}
if (result.error) {
  console.error('无法执行 npm pack：' + (result.error.message || result.error));
  process.exit(1);
}
if (result.status !== 0) process.exit(result.status ?? 1);
const out = path.join(dist, expected);
if (!fs.existsSync(out)) {
  console.error('npm pack 结束但未找到期望的产物：' + out);
  process.exit(1);
}
console.log('已生成自包含安装包：' + out);
