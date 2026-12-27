function sameSelection(left, right) {
    return left.provider === right.provider && left.model === right.model
        && (left.reasoningEffort ?? '') === (right.reasoningEffort ?? '');
}
function toView(catalog, fetchedAt) {
    const choices = [];
    for (const group of catalog.groups) {
        for (const model of group.models) {
            choices.push({
                provider: group.id, providerName: group.name,
                model: model.id, name: model.name || model.id,
                ...(model.reasoning
                    ? {
                        efforts: model.reasoning.efforts.map(effort => ({ id: effort.id, name: effort.name })),
                        ...(model.reasoning.defaultEffort === undefined ? {} : { defaultEffort: model.reasoning.defaultEffort }),
                    }
                    : {}),
            });
        }
    }
    return {
        choices,
        dshDefault: {
            provider: catalog.default.provider,
            model: catalog.default.model,
            ...(catalog.default.reasoningEffort === undefined ? {} : { reasoningEffort: String(catalog.default.reasoningEffort) }),
        },
        failures: catalog.failures.map(failure => ({ id: failure.id, name: failure.name, message: failure.message })),
        fetchedAt,
    };
}
export function createModelService(options) {
    const ttl = options.ttlMs ?? 30_000;
    const now = options.now ?? Date.now;
    const log = options.log ?? { warn() { } };
    let cached;
    let inflight;
    // DSH 0.3.0-rc.1 起模型目录移到了 `modelController.catalog()`；
    // 旧的 `sessionController.modelCatalog()` 已被删除，这里两者都认，避免随 DSH 升级再断一次。
    function catalogReader() {
        let controller;
        try {
            controller = typeof options.modelController === 'function' ? options.modelController() : options.modelController;
        }
        catch {
            controller = undefined;
        }
        if (controller && typeof controller.catalog === 'function')
            return () => controller.catalog();
        const legacy = options.sessionController;
        if (legacy && typeof legacy.modelCatalog === 'function')
            return () => legacy.modelCatalog();
        return undefined;
    }
    async function fetchCatalog() {
        const read = catalogReader();
        if (!read)
            throw new Error('当前 DSH 版本未提供 modelController.catalog()，无法读取模型目录');
        const catalog = await read();
        const view = toView(catalog, now());
        cached = { view, at: now() };
        return view;
    }
    function deploymentDefault() {
        const model = options.defaults?.();
        if (!model)
            return undefined;
        try {
            const current = model.currentSelection();
            return {
                provider: current.provider,
                model: current.model,
                ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: String(current.reasoningEffort) }),
            };
        }
        catch {
            return undefined;
        }
    }
    return {
        snapshot: () => cached?.view,
        load(loadOptions = {}) {
            if (!loadOptions.refresh && cached && now() - cached.at < ttl)
                return Promise.resolve(cached.view);
            inflight ??= fetchCatalog().finally(() => { inflight = undefined; });
            return inflight;
        },
        deploymentDefault,
        known(selection) {
            const view = cached?.view;
            if (!view)
                return true; // no catalog read yet: do not call a configured model wrong
            return view.choices.some(choice => choice.provider === selection.provider && choice.model === selection.model);
        },
        /** Whether the model offers this reasoning effort (unknown catalog = yes). */
        offersEffort(selection, effort) {
            const view = cached?.view;
            if (!view || !selection || !effort)
                return true;
            const choice = view.choices.find(item => item.provider === selection.provider && item.model === selection.model);
            if (!choice)
                return true;
            return Array.isArray(choice.efforts) && choice.efforts.some(item => item.id === effort);
        },
        /**
         * Whether DSH can actually select this model + reasoning effort. A choice
         * that exists but refuses the effort (e.g. a model that rejects `off`)
         * would make every turn fail with `session/model-unavailable`, so it does
         * not count as available.
         */
        available(selection) {
            if (!selection)
                return false;
            const view = cached?.view;
            if (!view)
                return true;
            const choice = view.choices.find(item => item.provider === selection.provider && item.model === selection.model);
            if (!choice)
                return false;
            if (!selection.reasoningEffort)
                return true;
            return Array.isArray(choice.efforts) && choice.efforts.some(item => item.id === selection.reasoningEffort);
        },
        async select(sessionId, selection) {
            const request = {
                sessionId,
                provider: selection.provider,
                model: selection.model,
                ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
            };
            const previous = deploymentDefault();
            const result = await options.sessionController.selectModel(request);
            const selected = {
                provider: result.selected.provider,
                model: result.selected.model,
                ...(result.selected.reasoningEffort === undefined ? {} : { reasoningEffort: String(result.selected.reasoningEffort) }),
            };
            // `selectModel` saves the deployment default in the background; put the
            // operator's own default back unless they picked exactly this model.
            if (previous && !sameSelection(previous, selected)) {
                const defaults = options.defaults?.();
                if (defaults) {
                    try {
                        await defaults.saveSelection(previous);
                    }
                    catch (error) {
                        log.warn(`WeCom could not restore the DSH default model: ${error instanceof Error ? error.message : String(error)}`);
                    }
                }
            }
            return selected;
        },
    };
}
//# sourceMappingURL=models.js.map
