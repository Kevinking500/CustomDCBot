/**
 * Anti-raid protection, quarantine, and forensic alert logic for the Staff Management module
 * @module staff-management-system
 */

const {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags
} = require('discord.js');
const { Op } = require('sequelize');
const { dateToDiscordTimestamp } = require('../../../src/functions/helpers');
const { localize } = require('../../../src/functions/localize');
const {
    getConfig,
    getSafeChannelId,
    applyFooter,
    checkStaffPermissions,
    chunkFieldLines
} = require('./localHelpers');

const ALL_ACTIONS = 'ALL_SENSITIVE_ACTIONS';

const ANTI_RAID_ACTIONS = [
    'PROMOTION',
    'INFRACTION',
    'SUSPENSION',
    'TERMINATION',
    'VOID_INFRACTION',
    'DATA_DELETION',
    'DUTY_ADMIN_ADJUST',
    'DUTY_SERVER_ACTION',
    'REVIEW_DELETE',
    'REVIEW_BLOCK',
    'PROFILE_WIPE',
    'ACTIVITY_CHECK_CONTROL',
    'STATUS_ADMIN_ACTION',
    ALL_ACTIONS
];

const ACTION_LABELS = {
    PROMOTION: 'Promotions',
    INFRACTION: 'Infractions',
    SUSPENSION: 'Suspensions',
    TERMINATION: 'Automated terminations',
    VOID_INFRACTION: 'Voiding infractions/suspensions',
    DATA_DELETION: 'User data deletions',
    DUTY_ADMIN_ADJUST: 'Duty admin adjustments',
    DUTY_SERVER_ACTION: 'Duty server-wide actions',
    REVIEW_DELETE: 'Deleting reviews',
    REVIEW_BLOCK: 'Blocking reviewers',
    PROFILE_WIPE: 'Wiping staff profiles',
    ACTIVITY_CHECK_CONTROL: 'Activity check control',
    STATUS_ADMIN_ACTION: 'LoA/RA admin actions',
    ALL_SENSITIVE_ACTIONS: 'All sensitive actions'
};

const META_PREFIX_QUARANTINE = 'ar_quarantine:';
const META_PREFIX_USER_LOCK = 'ar_user_lock:';
const META_PREFIX_SERVER_LOCK = 'ar_server_lock:';
const META_PREFIX_RESET_USER = 'ar_reset_user:';
const META_PREFIX_RESET_SERVER = 'ar_reset_server:';
const PRUNE_INTERVAL_MS = 5 * 60 * 1000;
const MAX_TIMELINE_EVENTS = 15;

// Per-guild async queue so concurrent bursts cannot race past rate-limit thresholds
const guildQueues = new Map();
let lastPruneAt = 0;

function runSerialized(guildId, fn) {
    const key = guildId || 'global';
    const prev = guildQueues.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    guildQueues.set(key, next.finally(() => {
        if (guildQueues.get(key) === next) guildQueues.delete(key);
    }));
    return next;
}

function getAntiRaidConfig(client) {
    return client?.configurations?.['staff-management-system']?.['anti-raid'] || {};
}

function getAntiRaidRules(client) {
    const rules = client?.configurations?.['staff-management-system']?.['anti-raid-rules'];
    return Array.isArray(rules) ? rules : [];
}

function getActionLabel(action) {
    return ACTION_LABELS[action] || action || 'Unknown action';
}

function isHierarchySafeguardEnabled(client) {
    const arCfg = getAntiRaidConfig(client);
    if (typeof arCfg.enableHierarchySafeguard === 'boolean') return arCfg.enableHierarchySafeguard;
    return true;
}

function isSelfVoidBlocked(client) {
    const arCfg = getAntiRaidConfig(client);
    return arCfg.blockSelfVoidInfraction !== false;
}

function isExemptUser(client, guild, userId) {
    if (!userId) return false;
    if (guild?.ownerId && guild.ownerId === userId) return true;
    const arCfg = getAntiRaidConfig(client);
    const exempt = Array.isArray(arCfg.exemptUsers) ? arCfg.exemptUsers : [];
    return exempt.includes(userId);
}

function formatUtcSecond(date = new Date()) {
    const d = date instanceof Date ? date : new Date(date);
    return d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function formatDurationMinutes(minutes) {
    if (!minutes || minutes <= 0) return localize('staff-management-system', 'ar-indefinite');
    if (minutes % 1440 === 0) return `${minutes / 1440}d`;
    if (minutes % 60 === 0) return `${minutes / 60}h`;
    return `${minutes}m`;
}

function encodeActionId(action) {
    return String(action || '').replace(/_/g, '-');
}

function decodeActionId(token) {
    return String(token || '').replace(/-/g, '_');
}

async function readMetaJson(client, key) {
    const DutyMeta = client?.models?.['staff-management-system']?.['DutyMeta'];
    if (!DutyMeta || typeof DutyMeta.findByPk !== 'function') return null;
    const row = await DutyMeta.findByPk(key);
    if (!row?.value) return null;
    try {
        return JSON.parse(row.value);
    } catch (e) {
        return null;
    }
}

async function writeMetaJson(client, key, obj) {
    const DutyMeta = client?.models?.['staff-management-system']?.['DutyMeta'];
    if (!DutyMeta || typeof DutyMeta.upsert !== 'function') return;
    await DutyMeta.upsert({ key, value: JSON.stringify(obj) });
}

async function deleteMetaKey(client, key) {
    const DutyMeta = client?.models?.['staff-management-system']?.['DutyMeta'];
    if (!DutyMeta) return;
    if (typeof DutyMeta.destroy === 'function') {
        await DutyMeta.destroy({ where: { key } });
    } else if (typeof DutyMeta.upsert === 'function') {
        await DutyMeta.upsert({ key, value: null });
    }
}

function isExpired(entry, nowMs = Date.now()) {
    if (!entry) return true;
    if (entry.expiresAt === null || entry.expiresAt === undefined) return false;
    return Number(entry.expiresAt) <= nowMs;
}

async function getActiveQuarantine(client, userId) {
    if (!userId) return null;
    const key = `${META_PREFIX_QUARANTINE}${userId}`;
    const entry = await readMetaJson(client, key);
    if (!entry) return null;
    if (isExpired(entry)) {
        await deleteMetaKey(client, key).catch(() => {});
        return null;
    }
    return entry;
}

async function setQuarantine(client, userId, entry) {
    await writeMetaJson(client, `${META_PREFIX_QUARANTINE}${userId}`, entry);
}

async function clearQuarantine(client, userId) {
    await deleteMetaKey(client, `${META_PREFIX_QUARANTINE}${userId}`);
}

async function getActiveActionLock(client, userId, action) {
    const candidates = [
        { scope: 'SERVER', action, key: `${META_PREFIX_SERVER_LOCK}${action}` },
        { scope: 'SERVER', action: ALL_ACTIONS, key: `${META_PREFIX_SERVER_LOCK}${ALL_ACTIONS}` }
    ];
    if (userId) {
        candidates.push(
            { scope: 'USER', action, key: `${META_PREFIX_USER_LOCK}${userId}:${action}` },
            { scope: 'USER', action: ALL_ACTIONS, key: `${META_PREFIX_USER_LOCK}${userId}:${ALL_ACTIONS}` }
        );
    }

    let best = null;
    for (const c of candidates) {
        const entry = await readMetaJson(client, c.key);
        if (!entry) continue;
        if (isExpired(entry)) {
            await deleteMetaKey(client, c.key).catch(() => {});
            continue;
        }
        if (!best) {
            best = { scope: c.scope, action: c.action, data: entry };
            continue;
        }
        // Prefer indefinite or longer-lasting lock
        if (entry.expiresAt === null && best.data.expiresAt !== null) {
            best = { scope: c.scope, action: c.action, data: entry };
        } else if (best.data.expiresAt !== null && entry.expiresAt !== null && entry.expiresAt > best.data.expiresAt) {
            best = { scope: c.scope, action: c.action, data: entry };
        }
    }
    return best;
}

async function setActionLock(client, scope, userId, action, entry) {
    const key = scope === 'SERVER'
        ? `${META_PREFIX_SERVER_LOCK}${action}`
        : `${META_PREFIX_USER_LOCK}${userId}:${action}`;
    await writeMetaJson(client, key, entry);
}

async function getLatestEventId(client) {
    const EventModel = client?.models?.['staff-management-system']?.['AntiRaidEvent'];
    if (!EventModel) return null;
    if (typeof EventModel.max === 'function') {
        const maxId = await EventModel.max('id').catch(() => null);
        return Number.isFinite(Number(maxId)) ? Number(maxId) : 0;
    }
    if (typeof EventModel.findAll === 'function') {
        const rows = await EventModel.findAll({ where: { blocked: false } }).catch(() => []);
        if (!Array.isArray(rows) || rows.length === 0) return 0;
        let maxId = 0;
        for (const r of rows) {
            const num = Number(r?.id);
            if (Number.isFinite(num) && num > maxId) maxId = num;
        }
        return maxId;
    }
    return null;
}

async function recordCounterReset(client, scope, userId, action) {
    const resetAt = Date.now();
    const afterEventId = await getLatestEventId(client);
    const entry = { resetAt, afterEventId };
    const normalizedAction = action === 'ALL' ? ALL_ACTIONS : action;

    if (scope === 'SERVER' || scope === 'BOTH') {
        await writeMetaJson(client, `${META_PREFIX_RESET_SERVER}${normalizedAction}`, entry);
    }
    if ((scope === 'USER' || scope === 'BOTH') && userId) {
        await writeMetaJson(client, `${META_PREFIX_RESET_USER}${userId}:${normalizedAction}`, entry);
    }
}

async function getEffectiveReset(client, rule, actorId) {
    const keys = [
        `${META_PREFIX_RESET_SERVER}${rule.action}`,
        `${META_PREFIX_RESET_SERVER}${ALL_ACTIONS}`
    ];
    if (rule.scope !== 'SERVER' && actorId) {
        keys.push(
            `${META_PREFIX_RESET_USER}${actorId}:${rule.action}`,
            `${META_PREFIX_RESET_USER}${actorId}:${ALL_ACTIONS}`
        );
    }

    let best = null;
    for (const key of keys) {
        const entry = await readMetaJson(client, key);
        if (!entry) continue;
        if (!best) {
            best = entry;
            continue;
        }
        const entryId = Number.isFinite(Number(entry.afterEventId)) ? Number(entry.afterEventId) : null;
        const bestId = Number.isFinite(Number(best.afterEventId)) ? Number(best.afterEventId) : null;
        if (entryId !== null && bestId !== null) {
            if (entryId > bestId || (entryId === bestId && (entry.resetAt || 0) > (best.resetAt || 0))) {
                best = entry;
            }
        } else if ((entry.resetAt || 0) > (best.resetAt || 0)) {
            best = entry;
        }
    }
    return best;
}

async function clearActionLock(client, scope, userId, action) {
    if (action === 'ALL') {
        const DutyMeta = client?.models?.['staff-management-system']?.['DutyMeta'];
        if (!DutyMeta || typeof DutyMeta.findAll !== 'function') return 0;
        const rows = await DutyMeta.findAll();
        let cleared = 0;
        const resetUserIds = new Set();
        for (const row of rows) {
            const k = row.key || '';
            const matchesServer = scope !== 'USER' && k.startsWith(META_PREFIX_SERVER_LOCK);
            const matchesUser = scope !== 'SERVER' && (userId
                ? k.startsWith(`${META_PREFIX_USER_LOCK}${userId}:`)
                : k.startsWith(META_PREFIX_USER_LOCK));
            if (matchesServer || matchesUser) {
                if (k.startsWith(META_PREFIX_USER_LOCK)) {
                    const rest = k.slice(META_PREFIX_USER_LOCK.length);
                    const sep = rest.indexOf(':');
                    if (sep > 0) resetUserIds.add(rest.slice(0, sep));
                }
                await deleteMetaKey(client, k);
                cleared++;
            }
        }
        if (scope !== 'USER') {
            await recordCounterReset(client, 'SERVER', null, ALL_ACTIONS);
        }
        if (scope !== 'SERVER') {
            if (userId) resetUserIds.add(userId);
            for (const uid of resetUserIds) {
                await recordCounterReset(client, 'USER', uid, ALL_ACTIONS);
            }
        }
        return cleared;
    }

    if (scope === 'BOTH') {
        await deleteMetaKey(client, `${META_PREFIX_SERVER_LOCK}${action}`);
        if (userId) await deleteMetaKey(client, `${META_PREFIX_USER_LOCK}${userId}:${action}`);
        await recordCounterReset(client, 'BOTH', userId, action);
        return 1;
    }

    const key = scope === 'SERVER'
        ? `${META_PREFIX_SERVER_LOCK}${action}`
        : `${META_PREFIX_USER_LOCK}${userId}:${action}`;
    await deleteMetaKey(client, key);
    await recordCounterReset(client, scope, userId, action);
    return 1;
}

async function clearAllUserLocks(client, userId) {
    return clearActionLock(client, 'USER', userId, 'ALL');
}

async function listActiveStates(client) {
    const DutyMeta = client?.models?.['staff-management-system']?.['DutyMeta'];
    if (!DutyMeta || typeof DutyMeta.findAll !== 'function') {
        return { quarantines: [], userLocks: [], serverLocks: [] };
    }
    const rows = await DutyMeta.findAll();
    const quarantines = [];
    const userLocks = [];
    const serverLocks = [];

    for (const row of rows) {
        const key = row.key || '';
        if (
            !key.startsWith(META_PREFIX_QUARANTINE) &&
            !key.startsWith(META_PREFIX_USER_LOCK) &&
            !key.startsWith(META_PREFIX_SERVER_LOCK)
        ) {
            continue;
        }
        let data = null;
        try {
            data = row.value ? JSON.parse(row.value) : null;
        } catch (e) {
            data = null;
        }
        if (!data || isExpired(data)) {
            await deleteMetaKey(client, key).catch(() => {});
            continue;
        }
        if (key.startsWith(META_PREFIX_QUARANTINE)) {
            quarantines.push({ userId: key.slice(META_PREFIX_QUARANTINE.length), data });
        } else if (key.startsWith(META_PREFIX_SERVER_LOCK)) {
            serverLocks.push({ action: key.slice(META_PREFIX_SERVER_LOCK.length), data });
        } else if (key.startsWith(META_PREFIX_USER_LOCK)) {
            const rest = key.slice(META_PREFIX_USER_LOCK.length);
            const sep = rest.indexOf(':');
            if (sep > 0) {
                userLocks.push({
                    userId: rest.slice(0, sep),
                    action: rest.slice(sep + 1),
                    data
                });
            }
        }
    }

    return { quarantines, userLocks, serverLocks };
}

async function canManageAntiRaid(client, guild, member) {
    if (!member) return false;
    if (guild?.ownerId && member.id === guild.ownerId) return true;
    const arCfg = getAntiRaidConfig(client);
    const exempt = Array.isArray(arCfg.exemptUsers) ? arCfg.exemptUsers : [];
    if (exempt.includes(member.id)) return true;

    // Quarantined accounts cannot manage or lift their own quarantine
    const quarantined = await getActiveQuarantine(client, member.id);
    if (quarantined) return false;

    const requiredPerm = arCfg.unquarantinePermission || 'Administrator';
    if (requiredPerm === 'OwnerOnly') return false;
    if (requiredPerm === 'Management') {
        const generalConfig = getConfig(client, 'configuration') || {};
        return checkStaffPermissions(member, generalConfig, 'management');
    }
    return Boolean(member.permissions?.has?.('Administrator'));
}

async function respondInteraction(interaction, content) {
    if (!interaction) return;
    if (typeof interaction.isAutocomplete === 'function' && interaction.isAutocomplete()) {
        await interaction.respond([]).catch(() => {});
        return;
    }
    if (interaction.deferred) {
        await interaction.editReply({ content }).catch(() => {});
        return;
    }
    if (interaction.replied) {
        if (typeof interaction.followUp === 'function') {
            await interaction.followUp({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
        }
        return;
    }
    if (typeof interaction.reply === 'function') {
        await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
    }
}

async function rejectIfQuarantined(client, interaction) {
    const arCfg = getAntiRaidConfig(client);
    if (arCfg.enableAntiRaid === false) return false;

    const userId = interaction?.user?.id;
    if (!userId) return false;

    const guild = interaction.guild || client?.guilds?.cache?.get?.(client.guildID) || null;
    if (guild?.ownerId && userId === guild.ownerId) return false;

    const quarantine = await getActiveQuarantine(client, userId);
    if (!quarantine) return false;

    interaction._smsQuarantined = true;
    await respondInteraction(
        interaction,
        localize('staff-management-system', 'err-ar-quarantined')
    );
    return true;
}

async function pruneOldEvents(client, force = false) {
    const now = Date.now();
    if (!force && now - lastPruneAt < PRUNE_INTERVAL_MS) return;
    lastPruneAt = now;

    const EventModel = client?.models?.['staff-management-system']?.['AntiRaidEvent'];
    if (!EventModel || typeof EventModel.destroy !== 'function') return;

    const arCfg = getAntiRaidConfig(client);
    const retentionHours = Math.max(1, parseInt(arCfg.evidenceRetentionHours, 10) || 24);
    const rules = getAntiRaidRules(client);
    const maxRuleHours = rules.reduce((max, r) => Math.max(max, Math.ceil((parseInt(r?.timeframeMinutes, 10) || 0) / 60)), 0);
    const keepHours = Math.max(retentionHours, maxRuleHours + 1);
    const cutoff = new Date(now - keepHours * 60 * 60 * 1000);

    try {
        await EventModel.destroy({ where: { createdAt: { [Op.lt]: cutoff } } });
    } catch (e) {
        client.logger?.warn?.(localize('staff-management-system', 'log-warn-generic', {
            context: 'pruning old anti-raid events',
            error: e.message
        }));
    }
}

async function recordEvent(client, { actorId, action, targetId = null, channelId = null, summary = '', blocked = false, createdAt = new Date() }) {
    const EventModel = client?.models?.['staff-management-system']?.['AntiRaidEvent'];
    if (!EventModel || typeof EventModel.create !== 'function') return null;
    try {
        return await EventModel.create({
            actorId: String(actorId),
            action: String(action),
            targetId: targetId ? String(targetId) : null,
            channelId: channelId ? String(channelId) : null,
            summary: summary ? String(summary).slice(0, 500) : null,
            blocked: Boolean(blocked),
            createdAt
        });
    } catch (e) {
        client.logger?.warn?.(localize('staff-management-system', 'log-warn-generic', {
            context: 'recording anti-raid event',
            error: e.message
        }));
        return null;
    }
}

async function fetchMatchingEvents(client, { rule, actorId, sinceDate }) {
    const EventModel = client?.models?.['staff-management-system']?.['AntiRaidEvent'];
    if (!EventModel || typeof EventModel.findAll !== 'function') return [];

    const where = {
        blocked: false,
        createdAt: { [Op.gte]: sinceDate }
    };
    if (rule.scope !== 'SERVER') where.actorId = String(actorId);
    if (rule.action !== ALL_ACTIONS) where.action = rule.action;

    const rows = await EventModel.findAll({
        where,
        order: [['createdAt', 'ASC']]
    });
    if (!Array.isArray(rows) || rows.length === 0) return [];

    const reset = await getEffectiveReset(client, rule, actorId);
    if (!reset) return rows;

    const resetAfterId = Number.isFinite(Number(reset.afterEventId)) ? Number(reset.afterEventId) : null;
    const resetAtMs = Number(reset.resetAt) || 0;

    return rows.filter(ev => {
        const evId = Number(ev?.id);
        if (resetAfterId !== null && Number.isFinite(evId)) {
            return evId > resetAfterId;
        }
        const evTime = ev?.createdAt ? new Date(ev.createdAt).getTime() : 0;
        return evTime > resetAtMs;
    });
}

function buildAlertButtons({ actorId, quarantined, lockTargets }) {
    const row = new ActionRowBuilder();
    if (quarantined) {
        row.addComponents(
            new ButtonBuilder()
                .setCustomId(`staff-mgmt_ar-unq_${actorId}`)
                .setLabel(localize('staff-management-system', 'btn-ar-lift-quarantine'))
                .setStyle(ButtonStyle.Success)
        );
    }
    if (lockTargets.length === 1) {
        const lt = lockTargets[0];
        row.addComponents(
            new ButtonBuilder()
                .setCustomId(`staff-mgmt_ar-unl_${encodeActionId(lt.action)}_${lt.scope}_${lt.actorId || '0'}`)
                .setLabel(localize('staff-management-system', 'btn-ar-unlock-action'))
                .setStyle(ButtonStyle.Primary)
        );
    } else if (lockTargets.length > 1) {
        row.addComponents(
            new ButtonBuilder()
                .setCustomId(`staff-mgmt_ar-unl_ALL_BOTH_${actorId || '0'}`)
                .setLabel(localize('staff-management-system', 'btn-ar-unlock-all'))
                .setStyle(ButtonStyle.Primary)
        );
    }
    return row.components.length > 0 ? [row.toJSON()] : [];
}

function formatTimelineLines(events) {
    return events.slice(-MAX_TIMELINE_EVENTS).map(ev => {
        const tsDate = ev.createdAt ? new Date(ev.createdAt) : new Date();
        const utc = formatUtcSecond(tsDate);
        const rel = dateToDiscordTimestamp(tsDate, 'T');
        const chan = ev.channelId ? `<#${ev.channelId}>` : localize('staff-management-system', 'ar-chan-unknown');
        const flag = ev.blocked ? ' **[BLOCKED]**' : '';
        const detail = ev.summary || getActionLabel(ev.action);
        return `\`${utc}\` (${rel}) | ${chan} |${flag} ${detail}`;
    });
}

async function sendForensicAlert(client, guild, { actorId, actorTag, action, channelId, triggeredRules, timelineEvents, actionsTaken, quarantined, lockTargets, triggeredAt }) {
    const arCfg = getAntiRaidConfig(client);
    const generalConfig = getConfig(client, 'configuration') || {};

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', quarantined ? 'ar-alert-title-quarantine' : 'ar-alert-title-block'))
        .setColor('DarkRed')
        .addFields(
            {
                name: localize('staff-management-system', 'ar-field-user'),
                value: `<@${actorId}>\n${actorTag ? `\`${actorTag}\` ` : ''}(\`${actorId}\`)`,
                inline: true
            },
            {
                name: localize('staff-management-system', 'ar-field-trigger'),
                value: `**${getActionLabel(action)}**\n\`${formatUtcSecond(triggeredAt)}\` (${dateToDiscordTimestamp(triggeredAt, 'T')})\n${channelId ? `<#${channelId}>` : localize('staff-management-system', 'ar-chan-unknown')}`,
                inline: true
            },
            {
                name: localize('staff-management-system', 'ar-field-rules'),
                value: triggeredRules.map(r => {
                    const label = r.ruleName?.trim() || getActionLabel(r.action);
                    return `• **${label}** - ${r.maxActions} in ${r.timeframeMinutes}m (${r.scope})`;
                }).join('\n').slice(0, 1024),
                inline: false
            },
            {
                name: localize('staff-management-system', 'ar-field-taken'),
                value: actionsTaken.join('\n').slice(0, 1024) || localize('staff-management-system', 'info-none'),
                inline: false
            }
        )
    );

    const timelineLines = formatTimelineLines(timelineEvents);
    if (timelineLines.length > 0) {
        const fields = chunkFieldLines(
            localize('staff-management-system', 'ar-field-timeline'),
            timelineLines,
            '\n'
        );
        embed.addFields(fields.slice(0, 3));
    }

    const pingParts = [];
    if (arCfg.pingHereOnAlert !== false) pingParts.push('@here');
    const mgmtRoleIds = Array.isArray(generalConfig.managementRoles) ? generalConfig.managementRoles.filter(Boolean) : [];
    if (arCfg.pingManagementOnAlert !== false && mgmtRoleIds.length > 0) {
        pingParts.push(...mgmtRoleIds.map(id => `<@&${id}>`));
    }

    const payload = {
        content: pingParts.join(' ') || undefined,
        embeds: [embed.toJSON()],
        components: buildAlertButtons({ actorId, quarantined, lockTargets }),
        allowedMentions: {
            parse: arCfg.pingHereOnAlert !== false ? ['everyone'] : [],
            roles: arCfg.pingManagementOnAlert !== false ? mgmtRoleIds : []
        }
    };

    const channelIdTarget = getSafeChannelId(arCfg.alertChannel) || getSafeChannelId(generalConfig.generalLogChannel);
    let sentUrl = null;
    if (channelIdTarget && guild?.channels?.fetch) {
        const channel = await guild.channels.fetch(channelIdTarget).catch(() => null);
        if (channel?.send) {
            const sentMsg = await channel.send(payload).catch(e => {
                client.logger?.error?.(localize('staff-management-system', 'log-warn-generic', {
                    context: 'sending anti-raid alert embed',
                    error: e.message
                }));
                return null;
            });
            sentUrl = sentMsg?.url || null;
        }
    }

    // Tamper-resistant admin DMs (excludes the offending user)
    if (arCfg.dmAlertAdmins !== false && guild?.members) {
        let members = guild.members.cache;
        if (typeof guild.members.fetch === 'function') {
            const fetched = await guild.members.fetch().catch(() => null);
            if (fetched) members = fetched;
        }
        const iterable = members && typeof members.values === 'function'
            ? Array.from(members.values())
            : [];
        const admins = iterable.filter(m =>
            m?.user && !m.user.bot && m.user.id !== actorId && m.permissions?.has?.('Administrator')
        );
        const dmEmbed = EmbedBuilder.from(embed.toJSON());
        if (sentUrl) {
            dmEmbed.setURL(sentUrl);
        }
        for (const admin of admins) {
            await admin.user.send({
                content: localize('staff-management-system', 'dm-ar-alert', { guild: guild.name || 'Server' }),
                embeds: [dmEmbed.toJSON()],
                allowedMentions: { parse: [] }
            }).catch(e => {
                client.logger?.warn?.(localize('staff-management-system', 'log-warn-generic', {
                    context: `DMing admin ${admin.user.tag || admin.user.id} for anti-raid alert`,
                    error: e.message
                }));
            });
        }
    }

    return sentUrl;
}

/**
 * Checks quarantine, active locks, and rate-limit rules BEFORE executing a sensitive action.
 * Records the action in AntiRaidEvent if allowed (or as blocked if denied).
 */
async function checkAndRecordAntiRaid(client, opts) {
    const arCfg = getAntiRaidConfig(client);
    if (arCfg.enableAntiRaid === false) return { allowed: true };

    const {
        interaction = null,
        guild = null,
        actor = null,
        action,
        targetId = null,
        channelId = null,
        summary = ''
    } = opts || {};

    if (!action) return { allowed: true };
    const actorUser = actor || interaction?.user;
    const actorId = actorUser?.id;
    if (!actorId) return { allowed: true };

    const guildObj = guild || interaction?.guild || client?.guilds?.cache?.get?.(client.guildID) || null;
    const chanId = channelId || interaction?.channelId || interaction?.channel?.id || null;

    return runSerialized(guildObj?.id || client?.guildID, async () => {
        const now = new Date();
        const nowMs = now.getTime();

        // 1. Quarantine check (server owner always bypasses as break-glass)
        const isOwner = Boolean(guildObj?.ownerId && actorId === guildObj.ownerId);
        if (!isOwner) {
            const quarantine = await getActiveQuarantine(client, actorId);
            if (quarantine) {
                await recordEvent(client, { actorId, action, targetId, channelId: chanId, summary, blocked: true, createdAt: now });
                return {
                    allowed: false,
                    reason: 'QUARANTINED',
                    quarantined: true,
                    message: localize('staff-management-system', 'err-ar-quarantined')
                };
            }
        }

        // 2. Trusted exempt users bypass rule enforcement (still logged for audit visibility)
        if (isExemptUser(client, guildObj, actorId)) {
            await recordEvent(client, { actorId, action, targetId, channelId: chanId, summary, blocked: false, createdAt: now });
            await pruneOldEvents(client);
            return { allowed: true };
        }

        // 3. Already-active lock check (logs silently without re-pinging @here)
        const activeLock = await getActiveActionLock(client, actorId, action);
        if (activeLock) {
            await recordEvent(client, { actorId, action, targetId, channelId: chanId, summary, blocked: true, createdAt: now });
            const key = activeLock.scope === 'SERVER' ? 'err-ar-server-locked' : 'err-ar-user-locked';
            return {
                allowed: false,
                reason: 'LOCKED',
                scope: activeLock.scope,
                message: localize('staff-management-system', key, {
                    action: getActionLabel(activeLock.action)
                })
            };
        }

        // 4. Evaluate all enabled rules matching this action
        const rules = getAntiRaidRules(client).filter(r =>
            r && r.enabled !== false && (r.action === action || r.action === ALL_ACTIONS)
        );
        const triggered = [];
        const evidenceMap = new Map();

        for (const rule of rules) {
            const maxActions = Math.max(1, parseInt(rule.maxActions, 10) || 1);
            const timeframeMinutes = Math.max(1, parseInt(rule.timeframeMinutes, 10) || 1);
            const sinceDate = new Date(nowMs - timeframeMinutes * 60 * 1000);
            const matching = await fetchMatchingEvents(client, { rule, actorId, sinceDate });
            if (matching.length >= maxActions) {
                triggered.push(rule);
                for (const ev of matching) {
                    const idKey = ev.id || `${ev.actorId}:${ev.action}:${new Date(ev.createdAt).getTime()}`;
                    evidenceMap.set(idKey, ev);
                }
            }
        }

        if (triggered.length === 0) {
            await recordEvent(client, { actorId, action, targetId, channelId: chanId, summary, blocked: false, createdAt: now });
            await pruneOldEvents(client);
            return { allowed: true };
        }

        // 5. Rule(s) triggered: record blocked attempt, apply locks & quarantine, alert
        const blockedEvent = await recordEvent(client, { actorId, action, targetId, channelId: chanId, summary, blocked: true, createdAt: now });
        const timelineEvents = [...evidenceMap.values()].sort(
            (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
        );
        timelineEvents.push(blockedEvent || { actorId, action, targetId, channelId: chanId, summary, blocked: true, createdAt: now });

        let quarantined = false;
        let shouldSendAlert = false;
        let hasIndefiniteBlock = false;
        let primaryBlockDuration = 0;
        const lockTargets = [];
        const seenLocks = new Set();
        const lockExpiries = new Map();
        const quarantineTaken = [];

        const isStricterExpiry = (candidate, current) => {
            if (current === undefined) return true;
            if (current === null) return false; // indefinite already set
            if (candidate === null) return true; // indefinite always beats finite
            return candidate > current;
        };

        let quarantineExpiry = undefined;
        let quarantineRuleMeta = null;

        for (const rule of triggered) {
            if (rule.sendAlert !== false) shouldSendAlert = true;
            const ruleName = rule.ruleName?.trim() || getActionLabel(rule.action);
            const blockMins = Math.max(0, parseInt(rule.blockDurationMinutes, 10) || 0);
            const blockExpiresAt = blockMins > 0 ? nowMs + blockMins * 60 * 1000 : null;
            if (blockMins === 0) {
                hasIndefiniteBlock = true;
                primaryBlockDuration = 0;
            } else if (!hasIndefiniteBlock && blockMins > primaryBlockDuration) {
                primaryBlockDuration = blockMins;
            }

            const scopes = rule.scope === 'USER_AND_SERVER'
                ? ['USER', 'SERVER']
                : [rule.scope === 'SERVER' ? 'SERVER' : 'USER'];

            for (const scope of scopes) {
                const lockId = `${scope}:${rule.action}`;
                if (isStricterExpiry(blockExpiresAt, lockExpiries.get(lockId))) {
                    await setActionLock(client, scope, scope === 'USER' ? actorId : null, rule.action, {
                        ruleName,
                        action: rule.action,
                        triggeredBy: actorId,
                        triggeredAt: nowMs,
                        expiresAt: blockExpiresAt
                    });
                    lockExpiries.set(lockId, blockExpiresAt);
                }
                if (!seenLocks.has(lockId)) {
                    seenLocks.add(lockId);
                    lockTargets.push({ scope, action: rule.action, actorId: scope === 'USER' ? actorId : null });
                }
            }

            if (rule.triggerQuarantine) {
                quarantined = true;
                const qMins = Math.max(0, parseInt(rule.quarantineDurationMinutes, 10) || 0);
                const qExpiry = qMins > 0 ? nowMs + qMins * 60 * 1000 : null;
                if (isStricterExpiry(qExpiry, quarantineExpiry)) {
                    quarantineExpiry = qExpiry;
                    quarantineRuleMeta = {
                        ruleName,
                        action: rule.action,
                        triggeredAt: nowMs,
                        expiresAt: qExpiry,
                        reason: `${ruleName} (${rule.maxActions} in ${rule.timeframeMinutes}m)`,
                        durationMins: qMins
                    };
                }
            }
        }

        if (quarantined && quarantineRuleMeta) {
            await setQuarantine(client, actorId, {
                ruleName: quarantineRuleMeta.ruleName,
                action: quarantineRuleMeta.action,
                triggeredAt: quarantineRuleMeta.triggeredAt,
                expiresAt: quarantineRuleMeta.expiresAt,
                reason: quarantineRuleMeta.reason
            });
            quarantineTaken.push(localize('staff-management-system', 'ar-taken-quarantine', {
                duration: formatDurationMinutes(quarantineRuleMeta.durationMins)
            }));
        }

        if (quarantined && arCfg.autoPauseServerOnQuarantine) {
            const pauseMins = hasIndefiniteBlock ? 0 : primaryBlockDuration;
            const pauseExpiresAt = pauseMins > 0 ? nowMs + pauseMins * 60 * 1000 : null;
            const lockId = `SERVER:${action}`;
            if (isStricterExpiry(pauseExpiresAt, lockExpiries.get(lockId))) {
                await setActionLock(client, 'SERVER', null, action, {
                    ruleName: 'Auto-pause on quarantine',
                    action,
                    triggeredBy: actorId,
                    triggeredAt: nowMs,
                    expiresAt: pauseExpiresAt
                });
                lockExpiries.set(lockId, pauseExpiresAt);
            }
            if (!seenLocks.has(lockId)) {
                seenLocks.add(lockId);
                lockTargets.push({ scope: 'SERVER', action, actorId: null });
            }
        }

        const actionsTaken = [
            ...lockTargets.map(lt => {
                const exp = lockExpiries.get(`${lt.scope}:${lt.action}`);
                const mins = exp === null ? 0 : Math.max(1, Math.round((exp - nowMs) / 60000));
                return lt.scope === 'SERVER'
                    ? localize('staff-management-system', 'ar-taken-server-lock', {
                        action: getActionLabel(lt.action),
                        duration: formatDurationMinutes(mins)
                    })
                    : localize('staff-management-system', 'ar-taken-user-lock', {
                        action: getActionLabel(lt.action),
                        duration: formatDurationMinutes(mins)
                    });
            }),
            ...quarantineTaken
        ];

        client.logger?.warn?.(localize('staff-management-system', 'log-ar-triggered', {
            user: actorUser?.tag || actorId,
            action: getActionLabel(action),
            quarantined: quarantined ? 'yes' : 'no'
        }));

        if (shouldSendAlert) {
            await sendForensicAlert(client, guildObj, {
                actorId,
                actorTag: actorUser?.tag || actorUser?.username || '',
                action,
                channelId: chanId,
                triggeredRules: triggered,
                timelineEvents,
                actionsTaken,
                quarantined,
                lockTargets,
                triggeredAt: now
            });
        }

        await pruneOldEvents(client, true);

        const message = quarantined
            ? localize('staff-management-system', 'err-ar-quarantined')
            : localize('staff-management-system', 'err-ar-blocked-triggered', {
                action: getActionLabel(action)
            });

        return {
            allowed: false,
            reason: 'RULE_TRIGGERED',
            quarantined,
            message
        };
    });
}

// ---------- Management commands & alert buttons ----------
async function handleAntiRaidStatus(client, interaction) {
    const allowed = await canManageAntiRaid(client, interaction.guild, interaction.member);
    if (!allowed) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-gen-no-perm') });
    }

    const { quarantines, userLocks, serverLocks } = await listActiveStates(client);
    const rules = getAntiRaidRules(client);
    const enabledCount = rules.filter(r => r && r.enabled !== false).length;
    const arCfg = getAntiRaidConfig(client);

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'ar-status-title'))
        .setColor(quarantines.length > 0 || serverLocks.length > 0 ? 'Orange' : 'Green')
        .setDescription(localize('staff-management-system', 'ar-status-desc', {
            enabled: arCfg.enableAntiRaid !== false ? 'Enabled' : 'Disabled',
            rules: enabledCount,
            hierarchy: isHierarchySafeguardEnabled(client) ? 'Enabled' : 'Disabled'
        }))
        .addFields(
            {
                name: localize('staff-management-system', 'ar-status-quarantines'),
                value: quarantines.length > 0
                    ? quarantines.map(q => {
                        const exp = q.data.expiresAt ? dateToDiscordTimestamp(new Date(q.data.expiresAt), 'R') : localize('staff-management-system', 'ar-indefinite');
                        return `• <@${q.userId}> - ${q.data.reason || 'Manual quarantine'} (${exp})`;
                    }).join('\n').slice(0, 1024)
                    : localize('staff-management-system', 'info-none'),
                inline: false
            },
            {
                name: localize('staff-management-system', 'ar-status-server-locks'),
                value: serverLocks.length > 0
                    ? serverLocks.map(l => {
                        const exp = l.data.expiresAt ? dateToDiscordTimestamp(new Date(l.data.expiresAt), 'R') : localize('staff-management-system', 'ar-indefinite');
                        return `• **${getActionLabel(l.action)}** (${exp})`;
                    }).join('\n').slice(0, 1024)
                    : localize('staff-management-system', 'info-none'),
                inline: false
            },
            {
                name: localize('staff-management-system', 'ar-status-user-locks'),
                value: userLocks.length > 0
                    ? userLocks.map(l => {
                        const exp = l.data.expiresAt ? dateToDiscordTimestamp(new Date(l.data.expiresAt), 'R') : localize('staff-management-system', 'ar-indefinite');
                        return `• <@${l.userId}> - **${getActionLabel(l.action)}** (${exp})`;
                    }).join('\n').slice(0, 1024)
                    : localize('staff-management-system', 'info-none'),
                inline: false
            }
        )
    );

    return interaction.editReply({ embeds: [embed.toJSON()] });
}

async function handleAntiRaidQuarantine(client, interaction, targetUser, reason, durationMinutes = 0) {
    const allowed = await canManageAntiRaid(client, interaction.guild, interaction.member);
    if (!allowed) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-gen-no-perm') });
    }
    if (!targetUser) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-gen-no-user') });
    }
    if (interaction.guild?.ownerId && targetUser.id === interaction.guild.ownerId) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-ar-cannot-quarantine-owner') });
    }

    const mins = Math.max(0, parseInt(durationMinutes, 10) || 0);
    const expiresAt = mins > 0 ? Date.now() + mins * 60 * 1000 : null;
    await setQuarantine(client, targetUser.id, {
        ruleName: 'Manual quarantine',
        action: 'MANUAL',
        triggeredAt: Date.now(),
        triggeredBy: interaction.user.id,
        expiresAt,
        reason: reason?.trim() || 'Manual quarantine'
    });

    client.logger?.info?.(localize('staff-management-system', 'log-ar-quarantined-manual', {
        admin: interaction.user.tag || interaction.user.id,
        target: targetUser.id,
        duration: formatDurationMinutes(mins)
    }));

    return interaction.editReply({
        content: localize('staff-management-system', 'succ-ar-quarantined', {
            user: targetUser.toString(),
            duration: formatDurationMinutes(mins)
        })
    });
}

async function handleAntiRaidUnquarantine(client, interaction, targetUser, clearLocks = true) {
    const allowed = await canManageAntiRaid(client, interaction.guild, interaction.member);
    if (!allowed) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-gen-no-perm') });
    }
    if (!targetUser) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-gen-no-user') });
    }

    await clearQuarantine(client, targetUser.id);
    if (clearLocks) {
        await clearAllUserLocks(client, targetUser.id);
    } else {
        await recordCounterReset(client, 'USER', targetUser.id, ALL_ACTIONS);
    }

    client.logger?.info?.(localize('staff-management-system', 'log-ar-unquarantined', {
        admin: interaction.user.tag || interaction.user.id,
        target: targetUser.id
    }));

    return interaction.editReply({
        content: localize('staff-management-system', 'succ-ar-unquarantined', {
            user: targetUser.toString()
        })
    });
}

async function handleAntiRaidUnlock(client, interaction, action, targetUser = null) {
    const allowed = await canManageAntiRaid(client, interaction.guild, interaction.member);
    if (!allowed) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-gen-no-perm') });
    }

    const scope = targetUser ? 'USER' : 'SERVER';
    await clearActionLock(client, scope, targetUser?.id || null, action);

    client.logger?.info?.(localize('staff-management-system', 'log-ar-unlocked', {
        admin: interaction.user.tag || interaction.user.id,
        scope,
        action: action === 'ALL' ? 'ALL' : getActionLabel(action),
        target: targetUser?.id || 'server'
    }));

    return interaction.editReply({
        content: localize('staff-management-system', 'succ-ar-unlocked', {
            action: action === 'ALL' ? 'all actions' : getActionLabel(action),
            scope: targetUser ? targetUser.toString() : 'the entire server'
        })
    });
}

function removeClickedButton(message, clickedCustomId) {
    const firstRow = message?.components?.[0];
    if (!firstRow) return [];
    const components = Array.isArray(firstRow.components)
        ? firstRow.components
        : (Array.isArray(firstRow.data?.components) ? firstRow.data.components : []);
    const remaining = components.filter(btn => {
        const cid = btn?.customId || btn?.data?.custom_id || btn?.custom_id;
        return cid && cid !== clickedCustomId;
    });
    if (remaining.length === 0) return [];
    return [new ActionRowBuilder().addComponents(remaining.map(b => ButtonBuilder.from(b.data || b))).toJSON()];
}

async function handleAntiRaidAlertUnquarantineButton(client, interaction, targetUserId) {
    const allowed = await canManageAntiRaid(client, interaction.guild, interaction.member);
    if (!allowed) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-gen-no-perm'),
            flags: MessageFlags.Ephemeral
        });
    }

    await clearQuarantine(client, targetUserId);
    await clearAllUserLocks(client, targetUserId);

    client.logger?.info?.(localize('staff-management-system', 'log-ar-unquarantined', {
        admin: interaction.user.tag || interaction.user.id,
        target: targetUserId
    }));

    const embed = interaction.message?.embeds?.[0]
        ? EmbedBuilder.from(interaction.message.embeds[0])
        : applyFooter(client, new EmbedBuilder());
    embed.setColor('Green').addFields({
        name: localize('staff-management-system', 'ar-field-resolved'),
        value: localize('staff-management-system', 'ar-resolved-unquarantined', {
            admin: `<@${interaction.user.id}>`,
            time: dateToDiscordTimestamp(new Date(), 'T')
        }),
        inline: false
    });

    const components = removeClickedButton(interaction.message, interaction.customId);
    await interaction.update({ embeds: [embed.toJSON()], components });
}

async function handleAntiRaidAlertUnlockButton(client, interaction, encodedAction, scope, targetUserId) {
    const allowed = await canManageAntiRaid(client, interaction.guild, interaction.member);
    if (!allowed) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-gen-no-perm'),
            flags: MessageFlags.Ephemeral
        });
    }

    const action = decodeActionId(encodedAction);
    const resolvedScope = scope === 'BOTH' ? 'BOTH' : (scope === 'SERVER' ? 'SERVER' : 'USER');
    await clearActionLock(client, resolvedScope, targetUserId && targetUserId !== '0' ? targetUserId : null, action);

    client.logger?.info?.(localize('staff-management-system', 'log-ar-unlocked', {
        admin: interaction.user.tag || interaction.user.id,
        scope: resolvedScope,
        action: action === 'ALL' ? 'ALL' : getActionLabel(action),
        target: targetUserId && targetUserId !== '0' ? targetUserId : 'server'
    }));

    const embed = interaction.message?.embeds?.[0]
        ? EmbedBuilder.from(interaction.message.embeds[0])
        : applyFooter(client, new EmbedBuilder());
    embed.addFields({
        name: localize('staff-management-system', 'ar-field-resolved'),
        value: localize('staff-management-system', 'ar-resolved-unlocked', {
            admin: `<@${interaction.user.id}>`,
            action: action === 'ALL' ? 'all actions' : getActionLabel(action),
            time: dateToDiscordTimestamp(new Date(), 'T')
        }),
        inline: false
    });

    const components = removeClickedButton(interaction.message, interaction.customId);
    await interaction.update({ embeds: [embed.toJSON()], components });
}

module.exports = {
    ANTI_RAID_ACTIONS,
    ACTION_LABELS,
    ALL_ACTIONS,
    getAntiRaidConfig,
    getAntiRaidRules,
    getActionLabel,
    isHierarchySafeguardEnabled,
    isSelfVoidBlocked,
    isExemptUser,
    canManageAntiRaid,
    formatUtcSecond,
    getActiveQuarantine,
    setQuarantine,
    clearQuarantine,
    getActiveActionLock,
    setActionLock,
    clearActionLock,
    clearAllUserLocks,
    listActiveStates,
    rejectIfQuarantined,
    checkAndRecordAntiRaid,
    handleAntiRaidStatus,
    handleAntiRaidQuarantine,
    handleAntiRaidUnquarantine,
    handleAntiRaidUnlock,
    handleAntiRaidAlertUnquarantineButton,
    handleAntiRaidAlertUnlockButton
};
