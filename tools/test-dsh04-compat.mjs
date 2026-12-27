/**
 * 离线回归：DSH 0.4 兼容（Workspace 实体不再带 path）与模型选择自愈
 * （已下线 provider / 被拒绝的 effort 自动回退到 DSH 默认模型）。
 * 运行：node tools/test-dsh04-compat.mjs
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const imp = (relative) => import(pathToFileURL(join(here, '..', relative)).href);

const { normalizePath } = await imp('host/config.js');
assert.equal(normalizePath(undefined), '');
assert.equal(normalizePath(null), '');
assert.equal(normalizePath(42), '');
assert.equal(normalizePath('  D:\\x\\  '), 'D:\\x');

const { workspacePathOf, createWorkspaceService } = await imp('host/workspaces.js');
const { buildCatalog } = await imp('host/catalog.js');

// ---------- DSH 0.4 形态：实体只有 defaultEnvironmentId，路径在环境注册表里 ----------
const dirs = new Map([
  ['env-1', 'C:\\work\\workspace'],
    ['env-2', 'C:\\proj\\demo'],
]);
const entities = [
    { id: 'ws-1', title: 'workspace', sessionIds: ['s1'], defaultEnvironmentId: 'env-1' },
    { id: 'ws-2', title: 'demo', sessionIds: ['s2', 's3'], defaultEnvironmentId: 'env-2' },
];
const registry = {
    environments: { mainDirectory: (id) => dirs.get(id) },
    list: () => entities,
    create: async (path, title) => {
        const entity = { id: 'ws-new', title: title ?? 'new', sessionIds: [], defaultEnvironmentId: 'env-new' };
        dirs.set('env-new', path);
        entities.push(entity);
        return entity;
    },
    archivedSessionIds: [],
};
assert.equal(workspacePathOf(entities[0], registry), 'C:\\work\\workspace');
assert.equal(workspacePathOf({ id: 'broken' }, registry), '');
assert.equal(workspacePathOf({ id: 'x', defaultEnvironmentId: 'missing' }, registry), '');
assert.equal(workspacePathOf({ id: 'x', defaultEnvironmentId: 'env-1' }, { environments: { mainDirectory() { throw new Error('boom'); } } }), '');

const svc = createWorkspaceService({ registry: () => registry, defaultPath: 'C:\\work\\workspace\\.wecom\\workspace' });
const listed = svc.list();
assert.equal(listed.length, 2);
assert.equal(listed[0].path, 'C:\\work\\workspace');
assert.equal(listed[0].pluginOwned, false);
assert.equal(listed[0].sessionCount, 1);
assert.equal(listed[0].archivedSessionCount, 0);
assert.equal(listed[1].path, 'C:\\proj\\demo');
const described = await svc.describe('C:\\work\\workspace');
assert.equal(described.id, 'ws-1');
assert.equal(described.path, 'C:\\work\\workspace');
assert.equal(described.registered, true);
const resolved = await svc.resolve('C:\\work\\workspace');
assert.equal(resolved.id, 'ws-1');
assert.equal(resolved.registered, true);
// 插件自己的目录还没注册：默认路径由插件负责，不应报错
const own = await svc.describe('');
assert.equal(own.pluginOwned, true);
assert.equal(own.registered, false);

// ---------- 旧 DSH 形态：实体自带 path，仍可用 ----------
const legacyRegistry = { create: async () => { throw new Error('not used'); }, list: () => [{ id: 'old-1', title: 'legacy', path: 'D:\\legacy\\ws', sessionIds: ['x'] }] };
const legacy = createWorkspaceService({ registry: () => legacyRegistry, defaultPath: 'D:\\legacy\\ws' });
const legacyList = legacy.list();
assert.equal(legacyList[0].path, 'D:\\legacy\\ws');
assert.equal(legacyList[0].pluginOwned, true);

// ---------- 目录分组：DSH 0.4 实体也能得到正确的 path / title ----------
const summaries = [
    { sessionId: 's1', cwd: 'C:\\work\\workspace', title: 'one', updatedAt: 3, running: false },
    { sessionId: 's2', cwd: 'C:\\proj\\demo', title: 'two', updatedAt: 2, running: false },
    { sessionId: 's3', cwd: 'C:\\proj\\demo', title: 'three', updatedAt: 1, running: false },
];
const catalog = buildCatalog(summaries, registry, 123);
const g1 = catalog.groups.find(group => group.key === 'ws-1');
assert.ok(g1, 'workspace group ws-1 should exist');
assert.equal(g1.path, 'C:\\work\\workspace');
assert.equal(g1.title, 'workspace');
assert.equal(g1.sessions.length, 1);
const g2 = catalog.groups.find(group => group.key === 'ws-2');
assert.equal(g2.path, 'C:\\proj\\demo');
assert.equal(g2.title, 'demo');
assert.equal(g2.sessions.length, 2);
assert.equal(catalog.entries.length, 3);
assert.equal(catalog.get('s1').group.path, 'C:\\work\\workspace');

// ---------- 模型目录：available / offersEffort ----------
const { createModelService } = await imp('host/models.js');
const { createSessionProvisioner } = await imp('host/sessions.js');
const { createStore, migrateProviderId } = await imp('host/store.js');

const fakeCatalog = {
    groups: [{
        id: 'workbuddy', name: 'WorkBuddy',
        models: [{
            id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash',
            reasoning: {
                efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
                defaultEffort: 'high',
            },
        }],
    }],
    failures: [],
    default: { provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
};
const selectCalls = [];
const defaults = {
    currentSelection: () => ({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }),
    saveSelection: async () => {},
};
const models = createModelService({
    sessionController: {
        selectModel: async (request) => {
            selectCalls.push(request);
            return { selected: { provider: request.provider, model: request.model, reasoningEffort: request.reasoningEffort ?? 'high' } };
        },
    },
    modelController: () => ({ catalog: async () => fakeCatalog }),
    defaults: () => defaults,
    log: { warn: (message) => console.log('[warn]', message) },
});
// 目录尚未读取时不误判
assert.equal(models.available({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }), true);
await models.load();
assert.equal(models.known({ provider: 'workbuddy', model: 'deepseek-v4.1-flash' }), true);
assert.equal(models.known({ provider: 'workbuddy-proxy', model: 'deepseek-v4.1-flash' }), false);
assert.equal(models.available({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }), true);
assert.equal(models.available({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'off' }), false);
assert.equal(models.available({ provider: 'workbuddy', model: 'deepseek-v4.1-flash' }), true);
assert.equal(models.available({ provider: 'workbuddy-proxy', model: 'deepseek-v4.1-flash' }), false);
assert.equal(models.offersEffort({ provider: 'workbuddy', model: 'deepseek-v4.1-flash' }, 'off'), false);
assert.equal(models.offersEffort({ provider: 'workbuddy', model: 'deepseek-v4.1-flash' }, 'max'), true);

// ---------- 会话供给：陈旧分组选择回退到 DSH 默认，而不是让每轮都失败 ----------
const journalEvents = [];
let binding = { kind: 'user', id: 'u1', groupId: 'default', sessionId: 'sess-1' };
const store = {
    get: () => binding,
    update: async (key, patch, expected) => {
        binding = { ...expected, ...patch };
        return binding;
    },
};
const provisioner = createSessionProvisioner({
    catalogs: { load: async () => ({ hiddenReason: () => undefined, get: () => ({}) }) },
    models,
    workspaces: { resolve: async () => ({ id: 'ws-1', path: 'C:\\work\\workspace' }) },
    sessionController: { create: async () => ({ sessionId: 'sess-new' }) },
    bindings: store,
    bindingKey: (item) => `${item.kind}:${item.id}`,
    titles: { name: () => {} },
    journal: { write: (event) => journalEvents.push(event) },
    log: { warn: (message) => console.log('[warn]', message) },
});
const staleGroup = {
    id: 'default', workspace: 'C:\\work\\workspace',
    provider: 'workbuddy-proxy', model: 'deepseek-v4.1-flash', reasoningEffort: 'off',
    preset: '', permission: 'workspace-write',
};
const first = await provisioner.ensure(binding, staleGroup);
assert.equal(first.sessionId, 'sess-1');
assert.equal(first.created, false);
assert.equal(selectCalls.length, 1);
assert.equal(selectCalls[0].provider, 'workbuddy');
assert.equal(selectCalls[0].model, 'deepseek-v4.1-flash');
assert.equal(selectCalls[0].reasoningEffort, 'high');
const fallbacks = journalEvents.filter(event => event.event === 'binding.model.fallback');
assert.equal(fallbacks.length, 1);
assert.equal(fallbacks[0].wanted.provider, 'workbuddy-proxy');
assert.equal(fallbacks[0].using.provider, 'workbuddy');
assert.equal(fallbacks[0].using.reasoningEffort, 'high');
// 同一会话再发消息：不重复 selectModel，也不重复写 fallback 日志
await provisioner.ensure(binding, staleGroup);
assert.equal(selectCalls.length, 1);
assert.equal(journalEvents.filter(event => event.event === 'binding.model.fallback').length, 1);

// 新建会话同样走自愈
binding = { kind: 'user', id: 'u2', groupId: 'default', sessionId: '' };
const second = await provisioner.ensure(binding, staleGroup);
assert.equal(second.created, true);
assert.equal(second.sessionId, 'sess-new');
assert.equal(selectCalls.length, 2);
assert.equal(selectCalls[1].sessionId, 'sess-new');
assert.equal(selectCalls[1].provider, 'workbuddy');
assert.equal(selectCalls[1].reasoningEffort, 'high');

// 配置本身合法：按原样安装，不触发回退
binding = { kind: 'user', id: 'u3', groupId: 'default', sessionId: 'sess-3' };
const goodGroup = { ...staleGroup, provider: 'workbuddy', reasoningEffort: 'max' };
const third = await provisioner.ensure(binding, goodGroup);
assert.equal(third.sessionId, 'sess-3');
assert.equal(selectCalls.length, 3);
assert.equal(selectCalls[2].provider, 'workbuddy');
assert.equal(selectCalls[2].reasoningEffort, 'max');
// 两个陈旧会话各记一条 fallback（sess-1 与 sess-new）；合法配置的 sess-3 不新增
assert.equal(journalEvents.filter(event => event.event === 'binding.model.fallback').length, 2);

// ---------- store：旧 provider id 读取即迁移，并随下一次持久化落盘 ----------
assert.equal(migrateProviderId('workbuddy-proxy'), 'workbuddy');
assert.equal(migrateProviderId('workbuddy-global'), 'workbuddy-global');
assert.equal(migrateProviderId(''), '');
const dir = await mkdtemp(join(tmpdir(), 'wecom-addons-test-'));
try {
    const file = join(dir, 'settings.json');
    await writeFile(file, JSON.stringify({
        version: '0.5',
        settings: {},
        groups: [{
            id: 'default', name: '默认分组', workspace: 'C:\\work\\workspace',
            provider: 'workbuddy-proxy', model: 'deepseek-v4.1-flash', reasoningEffort: 'off',
            preset: '', permission: 'danger-full-access', createdAt: 1, updatedAt: 2,
        }],
        bindings: [{
            kind: 'user', id: 'u1', groupId: 'default', sessionId: 's1',
            sessionSelection: { provider: 'workbuddy-proxy', model: 'deepseek-v4.1-flash', reasoningEffort: 'off' },
            createdAt: 1, updatedAt: 2,
        }],
        labels: {}, adminDefaults: {},
    }), 'utf8');
    const realStore = createStore({ directory: dir });
    await realStore.load();
    assert.equal(realStore.group('default').provider, 'workbuddy');
    assert.equal(realStore.get('user:u1').sessionSelection.provider, 'workbuddy');
    await realStore.updateGroup('default', { name: '默认分组2' });
    await realStore.flush();
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(saved.groups[0].provider, 'workbuddy');
    assert.equal(saved.groups[0].reasoningEffort, 'off');
    assert.equal(saved.bindings[0].sessionSelection.provider, 'workbuddy');
}
finally {
    await rm(dir, { recursive: true, force: true });
}

console.log('[wecom-addons] DSH 0.4 compat + model fallback tests OK');
