function usable(value) {
    const registry = value;
    return registry && typeof registry.list === 'function' ? registry : undefined;
}
export function createPresetService(options) {
    const ttl = options.ttlMs ?? 30_000;
    const now = options.now ?? Date.now;
    let cached;
    let inflight;
    async function fetchRoster() {
        const registry = usable(options.registry());
        // No preset registry: every Session follows whatever DSH composes by itself,
        // so a group's preset stays empty and the form offers no choice.
        if (!registry)
            return { presets: [], fetchedAt: now() };
        const rows = await registry.list();
        // `list()` carries no default flag; `resolve()` without an id answers the
        // preset a new Session would be composed with.
        const defaultId = await registry.resolve().then(row => row.id).catch(() => '');
        const presets = rows.map(row => ({
            id: row.id,
            ...(row.name ? { name: row.name } : {}),
            ...(row.description ? { description: row.description } : {}),
            isDefault: row.id === defaultId,
            ...(row.broken ? { broken: row.broken } : {}),
        }));
        return { presets, fetchedAt: now() };
    }
    return {
        snapshot: () => cached?.view,
        load(loadOptions = {}) {
            if (!loadOptions.refresh && cached && now() - cached.at < ttl)
                return Promise.resolve(cached.view);
            inflight ??= fetchRoster()
                .then(view => { cached = { view, at: now() }; return view; })
                .finally(() => { inflight = undefined; });
            return inflight;
        },
        known(id) {
            const view = cached?.view;
            // An unread roster cannot call a configured preset wrong, and a deployment
            // without the registry does not judge preset ids at all.
            if (!view || !view.presets.length)
                return true;
            return view.presets.some(preset => preset.id === id);
        },
    };
}
//# sourceMappingURL=presets.js.map