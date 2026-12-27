// 可移植路径与配置位置自测（离线）：node tools/test-portability.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wecom-portability-'));
const dshHome = path.join(tmp, 'dsh-home');
process.env.DSH_HOME = dshHome;
delete process.env.WECOM_TASK_DIR;
delete process.env.WECOM_EXTRA_WORKSPACES;

const addons = require('../addons.cjs');
const { workspaceRoots, allowedDirs, taskDirectory, isPathWithinDir, CONFIG_CANDIDATE_PATHS } = addons._paths;

// 1) 配置：优先读 DSH_HOME/wecom-addons/addons.config.json，并能处理 BOM
const cfgFile = path.join(dshHome, 'wecom-addons', 'addons.config.json');
fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
fs.writeFileSync(cfgFile, '\uFEFF' + JSON.stringify({ imageBatchWindowMinutes: 15, mirrorMode: 'whole', customFlag: 'ok' }), 'utf8');
assert.equal(CONFIG_CANDIDATE_PATHS[0], cfgFile);
let cfg = addons._readFeatureConfig();
assert.equal(cfg.imageBatchWindowMinutes, 15);
assert.equal(cfg.mirrorMode, 'whole');
assert.equal(cfg.customFlag, 'ok');
assert.equal(cfg.imagesEnabled, true, '未写在文件里的键回退默认值');

// 2) 新路径缺失时回退插件目录里的旧 addons.config.json（兼容旧安装）
fs.rmSync(cfgFile);
cfg = addons._readFeatureConfig();
assert.equal(typeof cfg.imageBatchWindowMinutes, 'number');
assert.notEqual(cfg.customFlag, 'ok', '旧文件里没有 customFlag');

// 3) 工作区根：旧结构 workspace.path + DSH 0.4 结构 defaultEnvironmentId + 管理员 Workspace，去重
const fakeApi = {
  ctx: {
    get(name) {
      if (name !== 'workspaceRegistry') return undefined;
      return {
        list: () => [
          { id: 'a', path: 'D:\\ws-a' },
          { id: 'b', defaultEnvironmentId: 'env-1' },
          { id: 'c', path: 'D:\\ws-a' }, // 重复路径
        ],
        environments: { mainDirectory: (id) => (id === 'env-1' ? 'E:\\ws-b' : '') },
      };
    },
  },
  router: { store: { adminWorkspace: (user) => (user === 'u1' ? 'D:\\ws-admin' : '') } },
};
assert.deepEqual(workspaceRoots(fakeApi, 'u1'), ['D:\\ws-admin', 'D:\\ws-a', 'E:\\ws-b']);
assert.deepEqual(workspaceRoots(fakeApi, 'other'), ['D:\\ws-a', 'E:\\ws-b']);
const dirs = allowedDirs(fakeApi, 'u1');
assert.ok(dirs.includes(path.join('D:\\ws-admin', '01_产物')));
assert.ok(dirs.includes(path.join('E:\\ws-b', '06_数据')));
assert.equal(dirs.length, 9);

// 4) 白名单按目录边界判断：同前缀的兄弟目录不能混进来
assert.equal(isPathWithinDir(path.join('D:\\ws-a', '01_产物', 'x.txt'), path.join('D:\\ws-a', '01_产物')), true);
assert.equal(isPathWithinDir('D:\\ws-a\\01_产物2\\x.txt', 'D:\\ws-a\\01_产物'), false);
assert.equal(isPathWithinDir('D:\\ws-a\\other\\x.txt', 'D:\\ws-a\\01_产物'), false);

// 5) 任务目录：默认跟用户主目录走，可被 WECOM_TASK_DIR 覆盖
delete process.env.WECOM_TASK_DIR;
assert.equal(taskDirectory(), path.join(os.homedir(), 'Documents', 'Obsidian Vault', 'TaskNotes', 'Tasks'));
process.env.WECOM_TASK_DIR = '~/my-tasks';
assert.equal(taskDirectory(), path.join(os.homedir(), 'my-tasks'));
delete process.env.WECOM_TASK_DIR;

fs.rmSync(tmp, { recursive: true, force: true });
console.log('[wecom-addons] portability tests OK');
