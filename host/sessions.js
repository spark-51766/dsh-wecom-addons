import { sessionTitleFor } from './session-title.js';
/** Provisioning must not resurrect or route a membership edited mid-flight. */
export class SessionBindingChangedError extends Error {
    constructor() {
        super('membership changed while resolving its Session');
        this.name = 'SessionBindingChangedError';
    }
}
/** The model configured on one group, or undefined when it follows DSH. */
export function desiredSelection(group) {
    const provider = group.provider.trim();
    const model = group.model.trim();
    if (!provider || !model)
        return undefined;
    const reasoningEffort = group.reasoningEffort.trim();
    return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
}
export function modelKey(selection) {
    return selection ? `${selection.provider}/${selection.model}${selection.reasoningEffort ? `#${selection.reasoningEffort}` : ''}` : '';
}
export function createSessionProvisioner(options) {
    const journal = options.journal ?? { write() { } };
    const log = options.log ?? { warn() { } };
    const now = options.now ?? Date.now;
    const applied = new Map();
    /** Last forced catalog rebuild per Session: a missing Session stays missing,
     * so re-reading the whole DSH list on every settings-page poll would be
     * wasted work. One rebuild per window is enough to notice a new Session. */
    const rebuilt = new Map();
    const REBUILD_INTERVAL_MS = options.rebuildIntervalMs ?? 30_000;
    async function freshCatalog(sessionId) {
        const last = rebuilt.get(sessionId) ?? 0;
        if (now() - last < REBUILD_INTERVAL_MS)
            return await options.catalogs.load();
        rebuilt.set(sessionId, now());
        return await options.catalogs.load({ force: true });
    }
    /** How usable a bound Session id currently is, per the DSH catalog. */
    async function classify(sessionId) {
        const reason = (catalog) => {
            const hidden = catalog.hiddenReason(sessionId);
            if (hidden === undefined)
                return 'bound';
            if (hidden === 'blank')
                return 'blank'; // created, never prompted: still ours
            if (hidden === 'archived')
                return 'archived';
            if (hidden === 'subagent')
                return 'unusable';
            return undefined; // missing: refresh once below
        };
        try {
            const first = reason(await options.catalogs.load());
            if (first)
                return first;
            const second = reason(await freshCatalog(sessionId));
            return second ?? 'missing';
        }
        catch {
            // The catalog is unavailable: trust the stored id and let the prompt decide.
            return 'bound';
        }
    }
    async function install(sessionId, selection, force) {
        const key = modelKey(selection);
        if (!force && applied.get(sessionId) === key)
            return undefined;
        const selected = await options.models.select(sessionId, selection);
        applied.set(sessionId, modelKey(selected));
        return selected;
    }
    // One journal line per distinct fallback, not one per message.
    const warned = new Map();
    /**
     * The selection to actually install: the operator's pick when DSH still
     * offers it, otherwise the deployment default. A group or member can keep a
     * provider, model or reasoning effort that a DSH upgrade or plugin change
     * retired; selecting it would make every turn fail with
     * `session/model-unavailable`, so a stale pick falls back to a model DSH can
     * really run instead of breaking the conversation.
     */
    async function settleSelection(sessionId, preferred) {
        if (!preferred)
            return undefined;
        let usable = preferred;
        try {
            await options.models.load();
            if (!options.models.available(preferred)) {
                const fallback = options.models.deploymentDefault();
                usable = fallback && options.models.available(fallback) ? fallback : undefined;
            }
        }
        catch (error) {
            log.warn(`WeCom could not read the DSH model catalog: ${error instanceof Error ? error.message : String(error)}`);
            return preferred;
        }
        if (usable && modelKey(usable) !== modelKey(preferred)) {
            const marker = `${modelKey(preferred)} -> ${modelKey(usable)}`;
            if (warned.get(sessionId) !== marker) {
                warned.set(sessionId, marker);
                journal.write({ event: 'binding.model.fallback', level: 'warn', sessionId, wanted: preferred, using: usable });
            }
        }
        else if (!usable) {
            const marker = `unavailable:${modelKey(preferred)}`;
            if (warned.get(sessionId) !== marker) {
                warned.set(sessionId, marker);
                journal.write({ event: 'binding.model.unavailable', level: 'warn', sessionId, selection: preferred });
            }
        }
        return usable;
    }
    return {
        desired: desiredSelection,
        async ensure(binding, group) {
            const key = options.bindingKey(binding);
            const assertCurrent = (expected) => {
                if (options.bindings.get(key) !== expected)
                    throw new SessionBindingChangedError();
            };
            assertCurrent(binding);
            if (binding.groupId !== group.id)
                throw new SessionBindingChangedError();
            const selection = desiredSelection(group);
            if (binding.sessionId) {
                const state = await classify(binding.sessionId);
                assertCurrent(binding);
                if (state === 'bound' || state === 'blank') {
                    // An explicit model change takes effect with the next message.
                    const wanted = binding.sessionSelection ?? selection;
                    const currentSelection = await settleSelection(binding.sessionId, wanted);
                    assertCurrent(binding);
                    let model;
                    if (currentSelection) {
                        try {
                            model = await install(binding.sessionId, currentSelection, false);
                        }
                        catch (error) {
                            const message = error instanceof Error ? error.message : String(error);
                            log.warn(`WeCom could not select the Session model: ${message}`);
                            journal.write({ event: 'binding.model.error', level: 'warn', sessionId: binding.sessionId, selection: currentSelection, error: message });
                        }
                    }
                    assertCurrent(binding);
                    return { sessionId: binding.sessionId, binding, created: false, ...(model ? { model } : {}) };
                }
                journal.write({
                    event: 'binding.session.replaced', level: 'warn',
                    binding: options.bindingKey(binding), sessionId: binding.sessionId, state,
                });
            }
            const workspace = await options.workspaces.resolve(group.workspace);
            assertCurrent(binding);
            const preset = group.preset.trim();
            const created = await options.sessionController.create({
                ...(workspace.id ? { workspaceId: workspace.id } : { cwd: workspace.path }),
                ...(preset ? { agentPreset: preset } : {}),
            });
            // Workspace access first: until it is set the Session has DSH's default
            // (write access), and nothing may be bound to it in that state.
            if (options.permissions?.catalog().available) {
                await options.permissions.apply(created.sessionId, group.permission);
                assertCurrent(binding);
            }
            else {
                journal.write({ event: 'dsh.session.permission', level: 'warn', sessionId: created.sessionId, mode: group.permission, outcome: 'unavailable' });
            }
            // The operator may have moved, removed or rebound this member while DSH
            // was creating the Session. The store checks this at the mutation itself,
            // after its own awaits; a pre-write get() check alone is not sufficient.
            const updated = await options.bindings.update(key, { sessionId: created.sessionId }, binding);
            if (!updated)
                throw new SessionBindingChangedError();
            assertCurrent(updated);
            // The Session is named after the principal that owns it — a userid for a
            // private chat, a chatid for a group — so the DSH sidebar says which WeCom
            // conversation it belongs to.
            options.titles?.name(created.sessionId, sessionTitleFor(binding.id));
            journal.write({
                event: 'binding.session.created', binding: options.bindingKey(binding),
                sessionId: created.sessionId, workspace: workspace.path, workspaceId: workspace.id,
                group: group.id, model: selection ?? null, preset: preset || null, permission: group.permission,
            });
            let model;
            if (selection) {
                const usable = await settleSelection(created.sessionId, selection);
                if (usable) {
                    try {
                        model = await install(created.sessionId, usable, true);
                    }
                    catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        log.warn(`WeCom could not select the Session model: ${message}`);
                        journal.write({ event: 'binding.model.error', level: 'warn', sessionId: created.sessionId, selection: usable, error: message });
                    }
                }
            }
            assertCurrent(updated);
            return { sessionId: created.sessionId, binding: updated, created: true, ...(model ? { model } : {}) };
        },
        async applyModel(sessionId, selection) {
            return await install(sessionId, selection, true) ?? selection;
        },
        async applyPermission(sessionId, mode) {
            if (!options.permissions)
                throw new Error('当前 DSH 没有权限模式服务，无法设置工作区权限。');
            await options.permissions.apply(sessionId, mode);
        },
        async describe(sessionId) {
            try {
                const catalog = await options.catalogs.load();
                const fresh = catalog.get(sessionId) || catalog.getBlank?.(sessionId) ? catalog : await freshCatalog(sessionId);
                const entry = fresh.get(sessionId) ?? fresh.getBlank?.(sessionId);
                if (entry) {
                    return {
                        title: entry.title,
                        state: fresh.hiddenReason(sessionId) === 'blank' ? 'blank' : 'bound',
                        workspace: entry.group.title,
                        workspacePath: entry.group.path ?? '',
                        running: entry.running,
                        ...(entry.model ? { model: entry.model } : {}),
                        ...(entry.preset ? { preset: entry.preset } : {}),
                        ...(entry.permission ? { permission: entry.permission } : {}),
                        ...(entry.context ? { context: entry.context } : {}),
                        ...(entry.turns !== undefined ? { turns: entry.turns } : {}),
                        ...(entry.steps !== undefined ? { steps: entry.steps } : {}),
                    };
                }
                const hidden = catalog.hiddenReason(sessionId);
                return {
                    title: catalog.titleOf(sessionId),
                    state: hidden === undefined ? 'missing' : hidden === 'subagent' ? 'unusable' : hidden,
                    workspace: '', workspacePath: '', running: false,
                };
            }
            catch {
                return { title: null, state: 'missing', workspace: '', workspacePath: '', running: false };
            }
        },
    };
}
//# sourceMappingURL=sessions.js.map
