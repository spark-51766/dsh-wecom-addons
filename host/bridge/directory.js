export function createSessionDirectory(catalogs, options) {
    function operable(catalog) {
        return catalog.entries
            .filter(entry => options.allow(entry))
            .map(entry => ({
            sessionId: entry.sessionId, title: entry.title, workspace: entry.group.title,
            workspacePath: entry.group.path ?? '', groupKey: entry.group.key,
            running: entry.running, pinned: entry.pinned,
            ...(entry.model ? { model: entry.model } : {}),
        }));
    }
    async function lookup(sessionId) {
        const catalog = await catalogs.load();
        // A Session created after the cached read is "missing", not hidden: refresh once.
        return !catalog.get(sessionId) && catalog.hiddenReason(sessionId) === 'missing'
            ? catalogs.load({ force: true })
            : catalog;
    }
    return {
        async groups(filter) {
            const result = new Map();
            const scope = filter?.workspacePath;
            for (const session of operable(await catalogs.load({ force: true }))) {
                if (scope && session.workspacePath !== scope)
                    continue;
                const group = result.get(session.groupKey) ?? { title: session.workspace, sessions: [] };
                group.sessions.push(session);
                result.set(session.groupKey, group);
            }
            return [...result.values()];
        },
        async resolve(token) {
            const value = token.trim();
            if (!value)
                return { ok: false, reason: 'not-found' };
            let catalog;
            try {
                catalog = await catalogs.load({ force: true });
            }
            catch {
                return { ok: false, reason: 'unavailable' };
            }
            const sessions = operable(catalog);
            const exact = sessions.filter(session => session.sessionId === value);
            const candidates = exact.length || value.length < 6 ? exact : sessions.filter(session => session.sessionId.startsWith(value));
            if (candidates.length === 1)
                return { ok: true, session: candidates[0] };
            if (candidates.length > 1)
                return { ok: false, reason: 'ambiguous' };
            const entry = catalog.get(value);
            if (entry && !options.allow(entry))
                return { ok: false, reason: 'forbidden' };
            const hidden = catalog.hiddenReason(value);
            return { ok: false, reason: 'not-found', ...(hidden && hidden !== 'missing' ? { hidden } : {}) };
        },
        async permitted(sessionId) {
            try {
                const catalog = await lookup(sessionId);
                // A newly created Session is hidden until its first turn, not exempt
                // from scope checks. Its retained Workspace lets the same live policy
                // govern both visible and blank Sessions after a scope edit.
                const entry = catalog.get(sessionId) ?? catalog.getBlank(sessionId);
                return entry ? options.allow(entry) : false;
            }
            catch {
                return false;
            }
        },
        async describe(sessionId) {
            try {
                const catalog = await catalogs.load();
                const entry = catalog.get(sessionId) ?? catalog.getBlank(sessionId);
                if (!entry)
                    return { title: catalog.titleOf(sessionId) };
                return {
                    title: entry.title,
                    workspace: entry.group.title,
                    workspacePath: entry.group.path ?? '',
                    running: entry.running,
                    ...(entry.model ? { model: entry.model } : {}),
                    ...(entry.preset ? { preset: entry.preset } : {}),
                    ...(entry.context ? { context: entry.context } : {}),
                    ...(entry.turns !== undefined ? { turns: entry.turns } : {}),
                    ...(entry.steps !== undefined ? { steps: entry.steps } : {}),
                };
            }
            catch {
                return { title: null };
            }
        },
    };
}
//# sourceMappingURL=directory.js.map