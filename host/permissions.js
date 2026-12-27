import { PERMISSION_MODES, } from '../shared/protocol.js';
function usable(value) {
    const service = value;
    return service && typeof service.set === 'function' && typeof service.catalog === 'function' ? service : undefined;
}
export function createPermissionService(options) {
    const journal = options.journal ?? { write() { } };
    const service = () => usable(options.ctx.get?.('permissionPresets'));
    const sessions = () => options.ctx.get?.('sessions');
    function catalog() {
        const presets = service();
        if (!presets)
            return { available: false, modes: [] };
        try {
            const offered = new Set(presets.catalog().options.map(option => option.value));
            return { available: true, modes: PERMISSION_MODES.filter(mode => offered.has(mode)) };
        }
        catch {
            return { available: false, modes: [] };
        }
    }
    async function liveSession(sessionId) {
        const live = sessions()?.get?.(sessionId);
        if (live)
            return live;
        // A cold Session has no live object until DSH resumes its Agent.
        const resolved = await options.sessionController.resolveAgent(sessionId);
        if ('error' in resolved)
            throw new Error(resolved.error.message || `无法读取会话（${resolved.error.code}）`);
        return sessions()?.get?.(sessionId) ?? resolved.agent.session;
    }
    return {
        catalog,
        async apply(sessionId, mode) {
            const presets = service();
            if (!presets)
                throw new Error('当前 DSH 没有权限模式服务，无法设置工作区权限。');
            if (!catalog().modes.includes(mode))
                throw new Error(`DSH 当前没有「${mode}」权限模式。`);
            const session = await liveSession(sessionId);
            if (!session)
                throw new Error('找不到这个会话的运行状态，请稍后重试。');
            try {
                presets.set(session, mode);
            }
            catch (error) {
                journal.write({ event: 'dsh.session.permission', level: 'warn', sessionId, mode, error });
                throw new Error(`无法设置工作区权限：${error instanceof Error ? error.message : String(error)}`);
            }
            journal.write({ event: 'dsh.session.permission', sessionId, mode });
        },
    };
}
//# sourceMappingURL=permissions.js.map