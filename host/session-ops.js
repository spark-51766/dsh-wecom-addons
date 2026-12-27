function message(error) {
    return error instanceof Error ? error.message : String(error);
}
/** DSH's `ManualCompactionError` codes, in the Bot's own words. */
const COMPACTION_FAILURE = {
    busy: '会话正忙（有进行中的回合或压缩），请稍后重试。',
    cancelled: '上下文压缩已取消。',
    changed: '准备压缩的历史在压缩过程中发生了变化，请重试。',
    summary: '没能生成可用的摘要，请稍后重试。',
    commit: '压缩没有干净结束，请到 DSH 页面检查这个会话。',
    persistence: '压缩完成了，但会话保存失败。',
};
export function createSessionOperations(options) {
    const journal = options.journal ?? { write() { } };
    /**
     * The compaction service that governs one Agent.
     *
     * `compaction` belongs to the Agent's *preset*, inside an isolated group
     * (`isolate: { compaction: true }`), so asking this plugin's own host-level
     * context finds nothing — that is exactly the 「没有挂载上下文压缩服务」 a
     * member saw. `agentPresets.serviceFor` is the documented way to read a
     * service out of an agent's own composition; `agent.ctx.get` reaches the
     * same store, and the host level stays as the last fallback for compositions
     * that keep the row on the host plane (`dsh-sdk-minimal`) .
     */
    function compactionFor(agent) {
        const candidates = [];
        const presets = options.ctx.get?.('agentPresets');
        if (typeof presets?.serviceFor === 'function') {
            try {
                candidates.push(presets.serviceFor(agent, 'compaction'));
            }
            catch { /* a preset without the row answers nothing */ }
        }
        try {
            candidates.push(agent.ctx?.get?.('compaction'));
        }
        catch { /* never visible from this scope */ }
        try {
            candidates.push(options.ctx.get?.('compaction'));
        }
        catch { /* the host-plane row may be disabled */ }
        return candidates.find((candidate) => Boolean(candidate) && typeof candidate.compactNow === 'function');
    }
    function registry() {
        const found = options.ctx.get?.('workspaceRegistry');
        return found && typeof found.archiveSession === 'function'
            ? found
            : undefined;
    }
    async function agentFor(sessionId) {
        const agents = options.ctx.get?.('agents');
        const live = agents?.get?.(sessionId);
        if (live)
            return live;
        let resolved;
        try {
            resolved = await options.ctx.sessionController.resolveAgent(sessionId);
        }
        catch (error) {
            throw new Error(`无法恢复这个会话：${message(error)}`);
        }
        if ('error' in resolved) {
            const code = resolved.error.code ?? '';
            throw new Error(code.includes('not-found') ? '这个会话已经不存在了。' : `无法恢复这个会话：${resolved.error.message ?? code}`);
        }
        return resolved.agent;
    }
    return {
        async archive(sessionId) {
            const target = registry();
            if (!target)
                throw new Error('当前 DSH 没有挂载 Workspace 注册表，无法归档会话。');
            try {
                // Stopping activity is explicitly requested: archiving a Session that
                // is still running must cancel its work instead of being refused.
                await target.archiveSession(sessionId, { stopActivity: true });
            }
            catch (error) {
                throw new Error(`归档会话失败：${message(error)}`);
            }
            options.catalogs?.invalidate();
            journal.write({ event: 'dsh.session.archive', sessionId });
        },
        async compact(sessionId) {
            const agent = await agentFor(sessionId);
            if (!agent)
                throw new Error('无法恢复这个会话。');
            const compaction = compactionFor(agent);
            if (!compaction)
                throw new Error('这个会话所在的 preset 没有挂载上下文压缩服务，无法压缩它的上下文。');
            let result;
            try {
                result = await compaction.compactNow(agent, AbortSignal.timeout(120_000));
            }
            catch (error) {
                const code = typeof error?.code === 'string' ? error.code : '';
                throw new Error(COMPACTION_FAILURE[code] ?? `上下文压缩失败：${message(error)}`);
            }
            if (!result)
                return null;
            options.catalogs?.invalidate();
            journal.write({
                event: 'dsh.session.compact', sessionId,
                items: result.shadowedSeqs.length, tokens: result.shadowedTokenCount, summarySeq: result.summarySeq,
            });
            return { items: result.shadowedSeqs.length, tokens: result.shadowedTokenCount };
        },
        async create(request) {
            const workspace = await options.workspaces.resolve(request.workspace);
            const preset = request.preset?.trim();
            try {
                const created = await options.ctx.sessionController.create({
                    ...(workspace.id ? { workspaceId: workspace.id } : { cwd: workspace.path }),
                    ...(preset ? { agentPreset: preset } : {}),
                });
                options.catalogs?.invalidate();
                if (request.title)
                    options.titles?.name(created.sessionId, request.title);
                journal.write({
                    event: 'dsh.session.create', sessionId: created.sessionId,
                    workspace: workspace.path, workspaceId: workspace.id, preset: preset || null, source: 'wecom-admin',
                });
                return { sessionId: created.sessionId };
            }
            catch (error) {
                throw new Error(`无法在 Workspace「${workspace.title}」中创建会话：${message(error)}`);
            }
        },
    };
}
//# sourceMappingURL=session-ops.js.map