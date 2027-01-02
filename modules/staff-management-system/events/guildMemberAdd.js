const { localize } = require('../../../src/functions/localize');
const { getConfig, filterManageableRoleIds } = require('../core/localHelpers');

module.exports.run = async (client, member) => {
    if (member.guild.id !== client.guildID) return;

    const StaffProfile = client.models?.['staff-management-system']?.['StaffProfile'];
    if (!StaffProfile?.findByPk) return;

    const config = getConfig(client, 'infractions') || {};
    const profile = await StaffProfile.findByPk(member.id);
    if (!profile) return;

    const tag = member.user?.tag || member.id;

    if (profile.isSuspended) {
        if (config.suspensionRole) {
            const { validIds: suspValid } = await filterManageableRoleIds(member.guild, [config.suspensionRole]);
            if (suspValid.length > 0) {
                try {
                    await member.roles.add(config.suspensionRole);
                    client.logger?.info?.(localize('staff-management-system', 'log-susp-rejoin-restored', {
                        action: 'suspension role',
                        user: tag
                    }));
                } catch (e) {
                    client.logger?.warn?.(localize('staff-management-system', 'log-susp-rejoin-role-fail', {
                        user: tag,
                        error: e.message
                    }));
                }
            }
        }
        return;
    }

    if (!profile.suspendedRoles) return;
    let rolesToRestore = [];
    try {
        const parsed = JSON.parse(profile.suspendedRoles);
        if (Array.isArray(parsed)) rolesToRestore = parsed;
    } catch (e) {
        client.logger?.warn?.(localize('staff-management-system', 'log-susp-roles-parse-fail', {
            user: member.id,
            error: e.message
        }));
        return;
    }
    if (rolesToRestore.length === 0) return;

    const { validIds, skippedIds } = await filterManageableRoleIds(member.guild, rolesToRestore);
    if (skippedIds.length > 0) {
        client.logger?.warn?.(localize('staff-management-system', 'log-susp-role-skip', {
            roles: skippedIds.join(', '),
            user: tag
        }));
    }
    try {
        if (validIds.length > 0) await member.roles.add(validIds);
        await profile.update({ suspendedRoles: null });
        if (validIds.length > 0) {
            client.logger?.info?.(localize('staff-management-system', 'log-susp-rejoin-restored', {
                action: 'pre-suspension roles',
                user: tag
            }));
        }
    } catch (e) {
        client.logger?.warn?.(localize('staff-management-system', 'log-susp-rejoin-role-fail', {
            user: tag,
            error: e.message
        }));
    }
};
