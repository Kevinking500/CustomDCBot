/**
 * Lightweight critical startup health check for the Staff Management module.
 * Checks only database model/schema availability and critical Discord targets/permissions
 * for enabled persistent features. Disables only the affected sub-feature at runtime
 * without modifying saved configuration files.
 * @module staff-management-system
 */

const { PermissionsBitField } = require('discord.js');
const { getConfig, getSafeChannelId, fetchChannel } = require('./localHelpers');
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
    if (!me) return ['bot member unavailable'];
    if (typeof channel?.permissionsFor !== 'function') return [];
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
    const channel = await fetchChannel(guild, channelId);
    if (!channel) return `configured channel (${channelId}) no longer exists`;
    if ((typeof channel.isTextBased === 'function' && !channel.isTextBased()) || (typeof channel.isDMBased === 'function' && channel.isDMBased())) {
        return `configured channel #${channel.name || channelId} is not a sendable guild text channel`;
    }
    const missing = formatMissingPerms(channel, me, requiredFlags);
    if (missing.length > 0) return `missing permission(s) in #${channel.name || channelId}: ${missing.join(', ')}`;
    return null;
}

async function checkRoleManageable(guild, me, roleId) {
    if (!roleId) return null;
    const role = guild.roles?.cache?.get?.(roleId) || await guild.roles?.fetch?.(roleId).catch(() => null);
    if (!role) return `configured role (${roleId}) no longer exists`;
    if (role.managed) return `role "${role.name || roleId}" is managed by an integration and cannot be assigned or removed`;
    if (!me) return `could not verify bot permissions for role "${role.name || roleId}"`;
    if (me.permissions?.has && !me.permissions.has(PermissionsBitField.Flags.ManageRoles)) {
        return `missing Manage Roles permission for role "${role.name || roleId}"`;
    }
    const botHighest = me.roles?.highest?.position;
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

    // 1. Database models & lightweight schema probe (parallel)
    const models = client.models?.['staff-management-system'] || {};
    await Promise.all(REQUIRED_MODELS.map(async modelName => {
        const model = models[modelName];
        if (!model) {
            flagIssue(`db:${modelName}`, `model ${modelName} is not loaded`);
            return;
        }
        if (typeof model.findOne === 'function') {
            try {
                await model.findOne({ limit: 1 });
            } catch (e) {
                flagIssue(`db:${modelName}`, e.message);
            }
        }
    }));

    // 2. Critical guild channel & role checks for enabled persistent features (parallel)
    if (guild) {
        const me = guild.members?.me || await guild.members?.fetch?.(client.user?.id).catch(() => null);
        const shiftsCfg = getConfig(client, 'shifts') || {};
        const statusCfg = getConfig(client, 'status') || {};
        const acCfg = getConfig(client, 'activity-checks') || {};
        const infCfg = getConfig(client, 'infractions') || {};
        const promCfg = getConfig(client, 'promotions') || {};
        const revCfg = getConfig(client, 'reviews') || {};
        const arCfg = getConfig(client, 'anti-raid') || {};

        const tasks = [];
        const queueChannel = (feature, channelId, perms) => {
            if (!channelId) return;
            tasks.push(checkChannelFeature(client, guild, me, channelId, perms).then(err => {
                if (err) flagIssue(feature, err);
            }));
        };
        const queueRole = (feature, roleId) => {
            if (!roleId) return;
            tasks.push(checkRoleManageable(guild, me, roleId).then(err => {
                if (err) flagIssue(feature, err);
            }));
        };

        if (shiftsCfg.enableShifts) {
            queueChannel('dutyPanel', getSafeChannelId(shiftsCfg.dutyPanelChannel), BOARD_PERMS);
            if (shiftsCfg.enableLeaderboard) {
                queueChannel('liveLeaderboard', getSafeChannelId(shiftsCfg.leaderboardChannel), BOARD_PERMS);
            }
            if (shiftsCfg.logShiftChanges) {
                queueChannel('shiftLogChannel', getSafeChannelId(shiftsCfg.shiftLogChannel), SEND_PERMS);
            }
            queueRole('onDutyRole', shiftsCfg.onDutyRole);
        }

        if (statusCfg.enableStatusSystem) {
            queueChannel('statusLogChannel', getSafeChannelId(statusCfg.statusLogChannel), SEND_PERMS);
            if (statusCfg.enableLoa) {
                queueChannel('loaBoard', getSafeChannelId(statusCfg.loaBoardChannel), BOARD_PERMS);
                queueRole('loaRole', statusCfg.loaRole);
            }
            if (statusCfg.enableRa) {
                queueChannel('raBoard', getSafeChannelId(statusCfg.raBoardChannel), BOARD_PERMS);
                queueRole('raRole', statusCfg.raRole);
            }
        }

        if (acCfg.enableActivityChecks) {
            queueChannel('activityChecks', getSafeChannelId(acCfg.sendingChannel), SEND_PERMS);
        }

        if (infCfg.enableInfractions) {
            queueChannel('infractionLogChannel', getSafeChannelId(infCfg.infractionLogChannel), SEND_PERMS);
            if (infCfg.enableSuspensions) {
                queueRole('suspensionRole', infCfg.suspensionRole);
            }
        }

        if (promCfg.enablePromotions) {
            queueChannel('promotionLogChannel', getSafeChannelId(promCfg.promotionLogChannel), SEND_PERMS);
            if (promCfg.requireApproval) {
                queueChannel('promotionApprovalChannel', getSafeChannelId(promCfg.approvalChannel), SEND_PERMS);
            }
        }

        if (revCfg.enableReviews) {
            queueChannel('reviewLogChannel', getSafeChannelId(revCfg.reviewLogChannel), SEND_PERMS);
        }

        if (arCfg.enableAntiRaid !== false) {
            queueChannel('antiRaidAlerts', getSafeChannelId(arCfg.alertChannel), BOARD_PERMS);
        }

        await Promise.all(tasks);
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
