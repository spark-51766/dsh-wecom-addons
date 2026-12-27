import { pathListed } from '../config.js';
export function createAccessPolicy(settings, options) {
    const adminUserIds = new Set(settings.adminUserIds);
    const adminWorkspaces = settings.adminWorkspaces;
    return {
        adminUserIds,
        adminWorkspaces,
        isAdmin: user => adminUserIds.has(user),
        adminWorkspaceAllowed: (path) => pathListed(adminWorkspaces, path),
        evaluate(parts) {
            const member = options.memberOf(parts);
            if (member)
                return { accepted: true, groupId: member };
            if (parts.chatType === 'single' && adminUserIds.has(parts.user))
                return { accepted: true };
            return { accepted: false, reason: 'unauthorized' };
        },
    };
}
//# sourceMappingURL=policy.js.map