/**
 * Wire contract shared by the Host plugin and the browser settings page.
 *
 * This module holds only constants and types, so both halves can import it:
 * the Host through NodeNext (`../shared/protocol.js`) and the browser bundle
 * through esbuild (`../shared/protocol.ts`).
 */
export const PACKAGE_NAME = 'dsh-wecom-bot';
/** Loader entry id from cordis.patch.yml; also the Config form namespace. */
export const CONFIG_NAMESPACE = 'wecom-bot';
export const DEFAULT_SECRET_REF = 'WECOM_BOT_SECRET';
/** Authenticated Connection Fetch route; the browser reads it document-relative. */
export const STATE_ROUTE = '/api/wecom-bot/state';
/** Authenticated Connection Fetch route that applies settings/group/member edits. */
export const STORE_ROUTE = '/api/wecom-bot/store';
/** Directory below the DSH home that holds this plugin's own data. */
export const PLUGIN_HOME_DIRECTORY = 'wecom-bot';
/** The plugin's own Workspace directory, below {@link PLUGIN_HOME_DIRECTORY}. */
export const PLUGIN_WORKSPACE_DIRECTORY = 'workspace';
/** Sidebar title of the plugin's own Workspace. */
export const PLUGIN_WORKSPACE_TITLE = '企业微信';
/**
 * Persisted plugin store version (`settings.json`). The layout is named after
 * the release line it belongs to (`0.5`) instead of counting every edit, so the
 * number in the file only moves when a new minor line changes the layout. A file
 * of any other version is set aside instead of migrated — the plugin has no
 * deployment on an earlier one, and a silent upgrader is exactly the kind of
 * code that cannot be tested after the fact.
 */
export const STORE_VERSION = '0.5';
/** The plugin's own document: settings, groups, memberships and notes. */
export const STORE_FILE = 'settings.json';
/** Upper bound on persisted members across all groups. */
export const MAX_BINDINGS = 500;
/** Upper bound on user groups. */
export const MAX_GROUPS = 20;
/** The built-in group that owns the plugin's default Workspace and model. */
export const DEFAULT_GROUP_ID = 'default';
export const DEFAULT_GROUP_NAME = '默认分组';
/** Longest accepted 备注 / group name, in characters. */
export const MAX_LABEL_CHARS = 60;
/** Bounds the page and the Host both enforce on the store's settings block. */
/** How long a tool approval stays answerable from WeCom: 1 minute – 24 hours, 30 minutes by default. */
export const MIN_APPROVAL_TIMEOUT_MS = 60_000;
export const MAX_APPROVAL_TIMEOUT_MS = 24 * 60 * 60_000;
export const DEFAULT_APPROVAL_TIMEOUT_MS = 30 * 60_000;
/** The same window for a question the Agent is blocked on. */
export const MIN_ANSWER_TIMEOUT_MS = 60_000;
export const MAX_ANSWER_TIMEOUT_MS = 24 * 60 * 60_000;
export const DEFAULT_ANSWER_TIMEOUT_MS = 30 * 60_000;
export const MIN_LOG_RETENTION_DAYS = 1;
export const MAX_LOG_RETENTION_DAYS = 365;
export const DEFAULT_LOG_RETENTION_DAYS = 14;
/**
 * How far a Session may reach into the Workspace — DSH's own permission
 * presets (the sandbox mode they bundle), under the names DSH's Session picker
 * shows: `read-only` 仅可查看, `workspace-write` 工作区内修改,
 * `danger-full-access` 完全权限 (Full access).
 */
export const PERMISSION_MODES = ['read-only', 'workspace-write', 'danger-full-access'];
/** What a group starts with: a remote chat must be granted writes, never inherit them. */
export const DEFAULT_PERMISSION_MODE = 'read-only';
/** The one mode that needs an explicit risk acknowledgement, as in DSH. */
export const FULL_ACCESS_MODE = 'danger-full-access';
export function isPermissionMode(value) {
    return typeof value === 'string' && PERMISSION_MODES.includes(value);
}
//# sourceMappingURL=protocol.js.map