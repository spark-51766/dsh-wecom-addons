export function createSelectionStore(maxEntries = 500) {
    const selected = new Map();
    const key = (chat, user) => `${chat}\0${user}`;
    function put(map, k, value) {
        map.delete(k);
        map.set(k, value);
        if (map.size > maxEntries)
            map.delete(map.keys().next().value);
    }
    return {
        get: (chat, user) => selected.get(key(chat, user)),
        set: (chat, user, sessionId) => put(selected, key(chat, user), sessionId),
        clear: (chat, user) => { selected.delete(key(chat, user)); },
        clearChat(chat) {
            for (const k of selected.keys())
                if (k.startsWith(`${chat}\0`))
                    selected.delete(k);
        },
    };
}
//# sourceMappingURL=selection.js.map