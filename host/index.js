import { createJournal, pluginHome } from './journal.js';
import { storeRoute, stateRoute } from './routes.js';
import { createRuntime } from './runtime.js';
import { join } from 'node:path';
export { Config } from './config.js';
export const inject = ['credentials', 'sessionController', 'connection'];
export function apply(ctx, config) {
    const log = ctx.logger?.('wecom-bot') ?? console;
    ctx.effect(async () => {
        let runtime;
        // The journal's own settings live in the plugin store, like everything the
        // operator edits, so they are read through the runtime once it exists — and
        // they change live: no restart, no reconnect.
        const journal = createJournal({
            directory: join(pluginHome(), 'logs'),
            enabled: () => runtime?.journalSettings().enabled ?? true,
            retentionDays: () => runtime?.journalSettings().retentionDays ?? 14,
            secrets: () => runtime?.secrets() ?? [],
            onError: () => log.warn('WeCom journal write failed'),
        });
        runtime = createRuntime({ ctx, config, log, journal });
        const removeState = ctx.connection.fetch.register(stateRoute(runtime));
        const removeStore = ctx.connection.fetch.register(storeRoute(runtime));
        try {
            await runtime.start();
        }
        catch (error) {
            log.error('WeCom setup failed (details in the plugin journal)');
            journal.write({ event: 'bridge.error', level: 'error', stage: 'start', error });
        }
        // After `start`: the store is loaded by then, so a deployment that turned the
        // journal off does not get one line written before that is known.
        journal.write({ event: 'plugin.start', pid: process.pid, node: process.version });
        return async () => {
            await runtime?.stop();
            await removeState();
            await removeStore();
            journal.write({ event: 'plugin.stop' });
            await journal.close();
        };
    });
}
//# sourceMappingURL=index.js.map