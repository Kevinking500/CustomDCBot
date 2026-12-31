/**
 * Lightweight critical startup health check for the Staff Management module.
 * Checks only database model/schema availability and critical Discord targets/permissions
 * for enabled persistent features. Disables only the affected sub-feature at runtime
 * without modifying saved configuration files.
 * @module staff-management-system
 */

const { PermissionsBitField } = require('discord.js');
const { getConfig, getSafeChannelId } = require('./localHelpers');
const { localize } = require('../../../src/functions/localize');

const REQUIRED_MODELS = [
    'StaffProfile',
    'StaffShift',
    'DutyMeta',
    'LoaRequest',
    'StatusListMessage',
    'ActivityCheck',
    'ActivityCheckResponse',
    'Infraction',
    'Promotion',
    'StaffReview',
    'AntiRaidEvent'
];

const BOARD_PERMS = [
    PermissionsBitField.Flags.ViewChannel,
    PermissionsBitField.Flags.SendMessages,
    PermissionsBitField.Flags.EmbedLinks,
    PermissionsBitField.Flags.ReadMessageHistory
];

const SEND_PERMS = [
    PermissionsBitField.Flags.ViewChannel,
    PermissionsBitField.Flags.SendMessages,
    PermissionsBitField.Flags.EmbedLinks
];

function formatMissingPerms(channel, me, requiredFlags) {
    if (!me || typeof channel?.permissionsFor !== 'function') return [];
    const perms = channel.permissionsFor(me);
    if (!perms || typeof perms.has !== 'function') return [];
    const names = {
        [PermissionsBitField.Flags.ViewChannel]: 'View Channel',
        [PermissionsBitField.Flags.SendMessages]: 'Send Messages',
        [PermissionsBitField.Flags.EmbedLinks]: 'Embed Links',
        [PermissionsBitField.Flags.ReadMessageHistory]: 'Read Message History',
        [PermissionsBitField.Flags.ManageRoles]: 'Manage Roles'
    };
    return requiredFlags.filter(flag => !perms.has(flag)).map(flag => names[flag] || String(flag));
}

async function checkChannelFeature(client, guild, me, channelId, requiredFlags) {
    if (!channelId) return null;
    const channel = await guild.channels.fetch(channelId).catch(() => null);
    if (!channel) return `configured channel (${channelId}) no longer exists`;
    const missing = formatMissingPerms(channel, me, requiredFlags);
    if (missing.length > 0) return `missing permission(s) in #${channel.name || channelId}: ${missing.join(', ')}`;
    return null;
}

async function checkRoleManageable(guild, me, roleId) {
    if (!roleId) return null;
    const role = guild.roles?.cache?.get?.(roleId) || await guild.roles?.fetch?.(roleId).catch(() => null);
    if (!role) return `configured role (${roleId}) no longer exists`;
    if (me?.permissions?.has && !me.permissions.has(PermissionsBitField.Flags.ManageRoles)) {
        return `missing Manage Roles permission for role "${role.name || roleId}"`;
    }
    const botHighest = me?.roles?.highest?.position;
    if (typeof botHighest === 'number' && typeof role.position === 'number' && role.position >= botHighest) {
        return `role "${role.name || roleId}" is equal to or above the bot's highest role`;
    }
    return null;
}

/**
 * Checks whether a sub-feature was disabled by the startup health check.
 * @param {Object} client Discord client
 * @param {string} feature Feature identifier
 * @returns {boolean}
 */
function isFeatureDisabled(client, feature) {
    return Boolean(client?.smsDisabledFeatures?.has?.(feature));
}

/**
 * Runs critical-only startup checks and populates `client.smsDisabledFeatures`.
 * @param {Object} client Discord client
 * @param {Object|null} guild Target guild
 * @returns {Promise<{disabled: string[], issues: Array<{feature: string, reason: string}>}>}
 */
async function runStartupSelfCheck(client, guild) {
    const disabled = new Set();
    const issues = [];
    const flagIssue = (feature, reason) => {
        disabled.add(feature);
        issues.push({ feature, reason });
        client.logger?.error?.(localize('staff-management-system', 'log-health-issue', {
            feature,
            reason
        }));
    };

    // 1. Database models & lightweight schema probe
    const models = client.models?.['staff-management-system'] || {};
    for (const modelName of REQUIRED_MODELS) {
        const model = models[modelName];
        if (!model) {
            flagIssue(`db:${modelName}`, `model ${modelName} is not loaded`);
            continue;
        }
        if (typeof model.findOne === 'function') {
            try {
                await model.findOne({ limit: 1 });
            } catch (e) {
                flagIssue(`db:${modelName}`, e.message);
            }
        }
    }

    // 2. Critical guild channel & role checks for enabled persistent features
    if (guild) {
        const me = guild.members?.me || await guild.members?.fetch?.(client.user?.id).catch(() => null);
        const shiftsCfg = getConfig(client, 'shifts') || {};
        const statusCfg = getConfig(client, 'status') || {};
        const acCfg = getConfig(client, 'activity-checks') || {};
        const infCfg = getConfig(client, 'infractions') || {};

        if (shiftsCfg.enableShifts) {
            const panelErr = await checkChannelFeature(client, guild, me, getSafeChannelId(shiftsCfg.dutyPanelChannel), BOARD_PERMS);
            if (panelErr) flagIssue('dutyPanel', panelErr);

            if (shiftsCfg.enableLeaderboard) {
                const lbErr = await checkChannelFeature(client, guild, me, getSafeChannelId(shiftsCfg.leaderboardChannel), BOARD_PERMS);
                if (lbErr) flagIssue('liveLeaderboard', lbErr);
            }

            if (shiftsCfg.onDutyRole) {
                const roleErr = await checkRoleManageable(guild, me, shiftsCfg.onDutyRole);
                if (roleErr) flagIssue('onDutyRole', roleErr);
            }
        }

        if (statusCfg.enableStatusSystem) {
            if (statusCfg.enableLoa) {
                const loaBoardErr = await checkChannelFeature(client, guild, me, getSafeChannelId(statusCfg.loaBoardChannel), BOARD_PERMS);
                if (loaBoardErr) flagIssue('loaBoard', loaBoardErr);
                if (statusCfg.loaRole) {
                    const roleErr = await checkRoleManageable(guild, me, statusCfg.loaRole);
                    if (roleErr) flagIssue('loaRole', roleErr);
                }
            }
            if (statusCfg.enableRa) {
                const raBoardErr = await checkChannelFeature(client, guild, me, getSafeChannelId(statusCfg.raBoardChannel), BOARD_PERMS);
                if (raBoardErr) flagIssue('raBoard', raBoardErr);
                if (statusCfg.raRole) {
                    const roleErr = await checkRoleManageable(guild, me, statusCfg.raRole);
                    if (roleErr) flagIssue('raRole', roleErr);
                }
            }
        }

        if (acCfg.enableActivityChecks) {
            const acChanErr = await checkChannelFeature(client, guild, me, getSafeChannelId(acCfg.sendingChannel), SEND_PERMS);
            if (acChanErr) flagIssue('activityChecks', acChanErr);
        }

        if (infCfg.enableInfractions && infCfg.enableSuspensions && infCfg.suspensionRole) {
            const suspRoleErr = await checkRoleManageable(guild, me, infCfg.suspensionRole);
            if (suspRoleErr) flagIssue('suspensionRole', suspRoleErr);
        }

        const arCfg = getConfig(client, 'anti-raid') || {};
        if (arCfg.enableAntiRaid !== false && getSafeChannelId(arCfg.alertChannel)) {
            const arChanErr = await checkChannelFeature(client, guild, me, getSafeChannelId(arCfg.alertChannel), SEND_PERMS);
            if (arChanErr) flagIssue('antiRaidAlerts', arChanErr);
        }
    }

    client.smsDisabledFeatures = disabled;
    const disabledList = [...disabled];

    if (issues.length === 0) {
        client.logger?.info?.(localize('staff-management-system', 'log-health-ok'));
    } else {
        client.logger?.warn?.(localize('staff-management-system', 'log-health-summary', {
            count: issues.length,
            features: disabledList.join(', ')
        }));
    }

    return { disabled: disabledList, issues };
}

module.exports = {
    runStartupSelfCheck,
    isFeatureDisabled,
    REQUIRED_MODELS
};
