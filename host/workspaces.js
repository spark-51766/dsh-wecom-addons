import { mkdir, realpath, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { PLUGIN_WORKSPACE_DIRECTORY, PLUGIN_WORKSPACE_TITLE, } from '../shared/protocol.js';
import { normalizePath } from './config.js';
/**
 * The directory of a registered Workspace.
 *
 * DSH 0.4 no longer stores the path on the Workspace entity itself: the entity
 * points at its main environment (`defaultEnvironmentId`) and the path lives in
 * the environment registry (`environments.mainDirectory(id)`). Older builds
 * expose `path` directly. Both are accepted here so the addon keeps working on
 * either layout; an entity that yields neither reads as the empty path.
 */
export function workspacePathOf(workspace, registry) {
    if (typeof workspace?.path === 'string' && workspace.path.trim())
        return workspace.path;
    const environmentId = workspace?.defaultEnvironmentId;
    if (environmentId === undefined || environmentId === null)
        return '';
    try {
        const directory = registry?.environments?.mainDirectory?.(environmentId);
        return typeof directory === 'string' ? directory : '';
    }
    catch {
        return '';
    }
}
export function createWorkspaceService(options) {
    const cache = new Map();
    function registry() {
        const found = options.registry();
        return found && typeof found.create === 'function' ? found : undefined;
    }
    /** Registered entity whose canonical path matches, if any. */
    function registered(ref) {
        const target = normalizePath(ref.path);
        const found = registry();
        for (const workspace of found?.list() ?? []) {
            const path = workspacePathOf(workspace, found);
            if (normalizePath(path) === target) {
                return {
                    id: String(workspace.id), path, title: workspace.title,
                    pluginOwned: normalizePath(path) === normalizePath(options.defaultPath),
                    registered: true,
                };
            }
        }
        return undefined;
    }
    async function existingDirectory(path) {
        try {
            return (await stat(path)).isDirectory();
        }
        catch {
            return false;
        }
    }
    async function canonical(path) {
        try {
            return await realpath(path);
        }
        catch {
            return normalizePath(path);
        }
    }
    function owned(path) {
        const normalized = normalizePath(path);
        return Boolean(normalized) && normalized === normalizePath(options.defaultPath);
    }
    return {
        defaultPath: () => options.defaultPath,
        async resolve(path) {
            const configured = normalizePath(path);
            const pluginOwned = !configured;
            const target = configured || options.defaultPath;
            const cached = cache.get(target);
            if (cached)
                return cached;
            if (pluginOwned) {
                // The plugin owns this directory: it may not exist yet.
                try {
                    await mkdir(target, { recursive: true, mode: 0o700 });
                }
                catch (error) {
                    throw new Error(`默认 Workspace 目录创建失败：${error instanceof Error ? error.message : String(error)}`);
                }
            }
            else if (!(await existingDirectory(target))) {
                throw new Error(`Workspace 目录不存在或不是目录：${target}`);
            }
            const canonicalPath = await canonical(target);
            const already = registered({ path: canonicalPath });
            if (already) {
                const ref = { ...already, pluginOwned };
                cache.set(target, ref);
                return ref;
            }
            const found = registry();
            if (!found) {
                const ref = {
                    id: '', path: canonicalPath, title: pluginOwned ? PLUGIN_WORKSPACE_TITLE : basename(canonicalPath),
                    pluginOwned, registered: false,
                };
                cache.set(target, ref);
                return ref;
            }
            try {
                const workspace = await found.create(canonicalPath, pluginOwned ? PLUGIN_WORKSPACE_TITLE : undefined);
                const path = workspacePathOf(workspace, found) || canonicalPath;
                const ref = {
                    id: String(workspace.id), path, title: workspace.title,
                    pluginOwned, registered: true,
                };
                cache.set(target, ref);
                return ref;
            }
            catch (error) {
                throw new Error(`Workspace 注册失败（${canonicalPath}）：${error instanceof Error ? error.message : String(error)}`);
            }
        },
        async describe(path) {
            const configured = normalizePath(path);
            const target = configured || options.defaultPath;
            const cached = cache.get(target);
            if (cached)
                return cached;
            const already = registered({ path: target });
            if (already) {
                const ref = { ...already, pluginOwned: !configured || already.pluginOwned };
                cache.set(target, ref);
                return ref;
            }
            const canonicalPath = await canonical(target);
            if (canonicalPath !== target) {
                const byCanonical = registered({ path: canonicalPath });
                if (byCanonical) {
                    const ref = { ...byCanonical, pluginOwned: !configured || byCanonical.pluginOwned };
                    cache.set(target, ref);
                    return ref;
                }
            }
            if (!(await existingDirectory(canonicalPath))) {
                if (!configured) {
                    // The plugin's own directory is created lazily; describe it as-is.
                    return { id: '', path: canonicalPath, title: PLUGIN_WORKSPACE_TITLE, pluginOwned: true, registered: false };
                }
                throw new Error(`Workspace 目录不存在或不是目录：${target}`);
            }
            return {
                id: '', path: canonicalPath,
                title: configured && basename(canonicalPath) ? basename(canonicalPath) : PLUGIN_WORKSPACE_TITLE,
                pluginOwned: !configured, registered: false,
            };
        },
        list() {
            const found = registry();
            if (!found)
                return [];
            // Archived Sessions keep their Workspace assignment but can never
            // notify anybody, so the page counts and shows only live ones.
            const archived = new Set(found.archivedSessionIds ?? []);
            return found.list().map(workspace => {
                const active = workspace.sessionIds.filter(id => !archived.has(id));
                const path = workspacePathOf(workspace, found);
                return {
                    id: String(workspace.id),
                    path,
                    title: workspace.title,
                    pluginOwned: owned(path),
                    sessionCount: active.length,
                    archivedSessionCount: workspace.sessionIds.length - active.length,
                };
            });
        },
        invalidate() { cache.clear(); },
    };
}
/** Directory of the plugin's own Workspace below a plugin home directory. */
export function pluginWorkspacePath(pluginHome) {
    return join(pluginHome, PLUGIN_WORKSPACE_DIRECTORY);
}
//# sourceMappingURL=workspaces.js.map
