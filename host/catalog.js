import { basename } from 'node:path';
import { isPermissionMode, PERMISSION_MODES, } from '../shared/protocol.js';
import { workspacePathOf } from './workspaces.js';
export const UNGROUPED_TITLE = '未分组';
const DEFAULT_WORKSPACE_DIRECTORY = 'default-workspace';
export function workspaceDisplayTitle(title, path) {
    const trimmed = title?.trim();
    if (trimmed === DEFAULT_WORKSPACE_DIRECTORY)
        return '默认工作区';
    const directory = typeof path === 'string' ? path : '';
    return trimmed || (directory ? basename(directory) || directory : '') || UNGROUPED_TITLE;
}
export function sessionTitle(summary) {
    const title = summary?.projections?.values?.title;
    return typeof title === 'string' && title.trim() ? title.trim() : null;
}
/**
 * The model the Session runs now, from the `modelSelection` projection.
 *
 * A model chosen but not yet used is `pending` (older builds: `next`) and wins
 * over `lastUsed`: it is what the next request will run, and it is what the
 * DSH GUI shows right after a switch.
 */
export function sessionModel(summary) {
    const value = summary?.projections?.values?.modelSelection;
    const pick = (raw) => {
        if (!raw || typeof raw !== 'object')
            return undefined;
        const record = raw;
        const provider = typeof record.provider === 'string' ? record.provider.trim() : '';
        const model = typeof record.model === 'string' ? record.model.trim() : '';
        if (!provider || !model)
            return undefined;
        const reasoningEffort = typeof record.reasoningEffort === 'string' ? record.reasoningEffort.trim() : '';
        return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
    };
    return pick(value?.pending) ?? pick(value?.next) ?? pick(value?.lastUsed);
}
/** Agent preset the Session runs, from the `agentPreset` projection. */
export function sessionPreset(summary) {
    const value = summary?.projections?.values?.agentPreset;
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
/** Knob bundle of each DSH permission preset: the sandbox mode and approval policy it sets. */
const PERMISSION_BUNDLES = {
    'read-only': { sandbox: 'read-only', approval: 'ask' },
    'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
    'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
};
/**
 * The permission preset the Session runs under, from the `permissions`
 * projection: the wire view's `currentValue` when it is there, otherwise the
 * folded knobs (`preset`, `sandbox`, `approval`) matched the way DSH matches
 * them — the recorded preset while it still agrees with the knobs, else the
 * first preset whose bundle they equal, else `custom`.
 */
export function sessionPermission(summary) {
    const value = summary?.projections?.values?.permissions;
    if (!value || typeof value !== 'object')
        return undefined;
    const text = (raw) => typeof raw === 'string' ? raw.trim() : '';
    const current = text(value.currentValue);
    if (current)
        return current;
    const sandbox = text(value.sandbox);
    const approval = text(value.approval);
    const preset = text(value.preset);
    if (!sandbox && !approval)
        return preset || undefined;
    const matches = (mode) => PERMISSION_BUNDLES[mode].sandbox === sandbox
        && PERMISSION_BUNDLES[mode].approval === (approval || 'ask');
    if (isPermissionMode(preset) && matches(preset))
        return preset;
    if (preset === 'auto' && sandbox === 'danger-full-access')
        return 'auto';
    return PERMISSION_MODES.find(matches) ?? 'custom';
}
/** Context occupancy of the Session, from the `contextPressure` projection. */
export function sessionContext(summary) {
    const value = summary?.projections?.values?.contextPressure;
    if (!value || typeof value !== 'object')
        return undefined;
    const tokens = (raw) => typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : undefined;
    // `projectedTokens` follows the surface movement since the last request, so it
    // is what the *next* request will carry; it falls back to the last sample.
    const used = tokens(value.projectedTokens) ?? tokens(value.pressureTokens);
    if (used === undefined)
        return undefined;
    const window = tokens(value.contextWindow);
    return { used, ...(window ? { window } : {}) };
}
/**
 * How far the Session's log has come: its latest turn and its step count.
 *
 * `turnOutline` is one entry per turn (so its last entry is the latest turn the
 * log recorded — including a running one), while `sessionStats` counts entered
 * steps over the whole log. Neither is required: a Session whose events predate
 * these folds simply reports nothing.
 */
export function sessionProgress(summary) {
    const values = summary?.projections?.values;
    const outline = Array.isArray(values?.turnOutline) ? values.turnOutline : undefined;
    const last = outline && outline.length ? outline[outline.length - 1] : undefined;
    const stats = (values?.sessionStats ?? undefined);
    const count = (raw) => typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : undefined;
    const turns = count(last?.turn) ?? count(stats?.turns);
    const steps = count(stats?.steps);
    return { ...(turns !== undefined ? { turns } : {}), ...(steps !== undefined ? { steps } : {}) };
}
export function buildCatalog(items, registry, generatedAt = Date.now()) {
    const byId = new Map(items.map(item => [item.sessionId, item]));
    const archived = new Set(registry?.archivedSessionIds ?? []);
    const pinned = new Set(registry?.pinnedSessionIds ?? []);
    function hiddenReason(sessionId) {
        const summary = byId.get(sessionId);
        if (!summary)
            return archived.has(sessionId) ? 'archived' : 'missing';
        if (archived.has(sessionId))
            return 'archived';
        if (summary.origin === 'subagent')
            return 'subagent';
        if (summary.blank === true)
            return 'blank';
        return undefined;
    }
    const toSession = (summary) => {
        const model = sessionModel(summary);
        const preset = sessionPreset(summary);
        const permission = sessionPermission(summary);
        const context = sessionContext(summary);
        const progress = sessionProgress(summary);
        return {
            sessionId: summary.sessionId,
            title: sessionTitle(summary),
            running: summary.running === true,
            pinned: pinned.has(summary.sessionId),
            updatedAt: summary.updatedAt ?? 0,
            ...(model ? { model } : {}),
            ...(preset ? { preset } : {}),
            ...(permission ? { permission } : {}),
            ...(context ? { context } : {}),
            ...progress,
        };
    };
    const byDisplayOrder = (a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt;
    const visible = (summary) => hiddenReason(summary.sessionId) === undefined;
    const groups = [];
    // Blank Sessions stay out of the sidebar, but their Workspace must survive
    // filtering: an administrator's freshly created Session is usable only while
    // its Workspace remains in scope, just like a visible Session.
    const blankById = new Map();
    function rememberGroup(group, blanks) {
        if (group.sessions.length)
            groups.push(group);
        for (const blank of blanks)
            blankById.set(blank.sessionId, { ...blank, group });
    }
    if (registry) {
        const accounted = new Set();
        for (const workspace of registry.list()) {
            const members = [];
            const blanks = [];
            for (const id of workspace.sessionIds) {
                const summary = byId.get(id);
                if (!summary || accounted.has(id))
                    continue;
                accounted.add(id);
                if (visible(summary))
                    members.push(toSession(summary));
                else if (hiddenReason(id) === 'blank')
                    blanks.push(toSession(summary));
            }
            const path = workspacePathOf(workspace, registry);
            rememberGroup({
                key: String(workspace.id), kind: 'workspace',
                title: workspaceDisplayTitle(workspace.title, path), path,
                sessions: members.sort(byDisplayOrder),
            }, blanks);
        }
        const stray = items.filter(item => !accounted.has(item.sessionId) && visible(item)).map(toSession);
        const strayBlanks = items.filter(item => !accounted.has(item.sessionId) && hiddenReason(item.sessionId) === 'blank').map(toSession);
        rememberGroup({ key: 'ungrouped', kind: 'ungrouped', title: UNGROUPED_TITLE, sessions: stray.sort(byDisplayOrder) }, strayBlanks);
    }
    else {
        const directories = new Map();
        for (const item of items) {
            if (!visible(item) && hiddenReason(item.sessionId) !== 'blank')
                continue;
            const cwd = item.cwd ?? '';
            const list = directories.get(cwd) ?? [];
            list.push(toSession(item));
            directories.set(cwd, list);
        }
        for (const [cwd, sessions] of directories) {
            const members = sessions.filter(session => hiddenReason(session.sessionId) !== 'blank').sort(byDisplayOrder);
            const blanks = sessions.filter(session => hiddenReason(session.sessionId) === 'blank');
            rememberGroup(cwd
                ? { key: `dir:${cwd}`, kind: 'directory', title: basename(cwd) || cwd, path: cwd, sessions: members }
                : { key: 'ungrouped', kind: 'ungrouped', title: UNGROUPED_TITLE, sessions: members }, blanks);
        }
        groups.sort((a, b) => (a.kind === 'ungrouped' ? 1 : 0) - (b.kind === 'ungrouped' ? 1 : 0)
            || (b.sessions[0]?.updatedAt ?? 0) - (a.sessions[0]?.updatedAt ?? 0));
    }
    const entries = groups.flatMap(group => group.sessions.map(session => ({ ...session, group })));
    const entryById = new Map(entries.map(entry => [entry.sessionId, entry]));
    return {
        generatedAt,
        groups,
        entries,
        archivedCount: items.filter(item => archived.has(item.sessionId)).length,
        get: id => entryById.get(id),
        getBlank: id => blankById.get(id),
        hiddenReason,
        titleOf: id => sessionTitle(byId.get(id)),
    };
}
export function catalogView(catalog, selectedIds) {
    return {
        groups: catalog.groups,
        total: catalog.entries.length,
        archived: catalog.archivedCount,
        generatedAt: catalog.generatedAt,
        hiddenSelections: selectedIds.filter(id => !catalog.get(id)).map(id => ({
            sessionId: id, title: catalog.titleOf(id), reason: catalog.hiddenReason(id) ?? 'missing',
        })),
    };
}
export function createCatalogService(source, options = {}) {
    const ttl = options.ttlMs ?? 3000;
    const timeout = options.timeoutMs ?? 15000;
    const now = options.now ?? Date.now;
    let cached;
    let inflight;
    async function fetchCatalog() {
        const items = await source.list(AbortSignal.timeout(timeout));
        const catalog = buildCatalog(items, source.registry(), now());
        cached = { catalog, at: now() };
        return catalog;
    }
    return {
        load(loadOptions = {}) {
            if (!loadOptions.force && cached && now() - cached.at < ttl)
                return Promise.resolve(cached.catalog);
            inflight ??= fetchCatalog().finally(() => { inflight = undefined; });
            return inflight;
        },
        invalidate() { cached = undefined; },
    };
}
//# sourceMappingURL=catalog.js.map
