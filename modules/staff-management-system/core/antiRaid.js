/**
 * Anti-raid protection, quarantine, and forensic alerts for Staff Management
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
    chunkFieldLines,
    fetchChannel,
    getCachedAdminMembers,
    fetchFreshAdminMembers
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

const P_QUAR = 'ar_quarantine:';
const P_ULOCK = 'ar_user_lock:';
const P_SLOCK = 'ar_server_lock:';
const P_URST = 'ar_reset_user:';
const P_SRST = 'ar_reset_server:';
const PRUNE_INTERVAL_MS = 5 * 60 * 1000;
const MAX_TIMELINE_EVENTS = 15;

// Per-guild mutex so concurrent bursts cannot race past rule thresholds
const guildQueues = new Map();
let lastPruneAt = 0;

function runSerialized(guildId, fn) {
    const key = guildId || 'global';
    const next = (guildQueues.get(key) || Promise.resolve()).then(fn, fn);
    const tracked = next.finally(() => {
        if (guildQueues.get(key) === tracked) guildQueues.delete(key);
    });
    guildQueues.set(key, tracked);
    return tracked;
}

const getAntiRaidConfig = (client) => client?.configurations?.['staff-management-system']?.['anti-raid'] || {};
const getAntiRaidRules = (client) => {
    const rules = client?.configurations?.['staff-management-system']?.['anti-raid-rules'];
    return Array.isArray(rules) ? rules : [];
};
const getActionLabel = (action) => ACTION_LABELS[action] || action || 'Unknown action';
const isHierarchySafeguardEnabled = (client) => {
    const val = getAntiRaidConfig(client).enableHierarchySafeguard;
    return typeof val === 'boolean' ? val : true;
};
const isSelfVoidBlocked = (client) => getAntiRaidConfig(client).blockSelfVoidInfraction !== false;
const getDutyMeta = (client) => client?.models?.['staff-management-system']?.['DutyMeta'];
const getEventModel = (client) => client?.models?.['staff-management-system']?.['AntiRaidEvent'];
const encodeActionId = (action) => String(action || '').replace(/_/g, '-');
const decodeActionId = (token) => String(token || '').replace(/-/g, '_');

function isExemptUser(client, guild, userId) {
    if (!userId) return false;
    if (guild?.ownerId && guild.ownerId === userId) return true;
    const exempt = getAntiRaidConfig(client).exemptUsers;
    return Array.isArray(exempt) && exempt.includes(userId);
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

function isExpired(entry, nowMs = Date.now()) {
    if (!entry) return true;
    return entry.expiresAt !== null && entry.expiresAt !== undefined && Number(entry.expiresAt) <= nowMs;
}

function parseJsonSafe(raw) {
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
}

async function readMetaJson(client, key) {
    const DutyMeta = getDutyMeta(client);
    if (!DutyMeta?.findByPk) return null;
    const row = await DutyMeta.findByPk(key);
    return parseJsonSafe(row?.value);
}

// Parallel batch lookup for small key sets (avoids sequential SQLite round-trips)
async function readMetaJsonBatch(client, keys) {
    const unique = [...new Set(keys)];
    const values = await Promise.all(unique.map(k => readMetaJson(client, k)));
    return unique.map((key, idx) => ({ key, value: values[idx] }));
}

async function writeMetaJson(client, key, obj) {
    const DutyMeta = getDutyMeta(client);
    if (DutyMeta?.upsert) await DutyMeta.upsert({ key, value: JSON.stringify(obj) });
}

async function deleteMetaKey(client, key) {
    const DutyMeta = getDutyMeta(client);
    if (!DutyMeta) return;
    if (typeof DutyMeta.destroy === 'function') await DutyMeta.destroy({ where: { key } });
    else if (typeof DutyMeta.upsert === 'function') await DutyMeta.upsert({ key, value: null });
}

async function getActiveQuarantine(client, userId) {
    if (!userId) return null;
    const key = `${P_QUAR}${userId}`;
    const entry = await readMetaJson(client, key);
    if (!entry) return null;
    if (isExpired(entry)) {
        await deleteMetaKey(client, key).catch(() => {});
        return null;
    }
    return entry;
}

const setQuarantine = (client, userId, entry) => writeMetaJson(client, `${P_QUAR}${userId}`, entry);
const clearQuarantine = (client, userId) => deleteMetaKey(client, `${P_QUAR}${userId}`);

async function getActiveActionLock(client, userId, action) {
    const candidates = [
        { scope: 'SERVER', action, key: `${P_SLOCK}${action}` },
        { scope: 'SERVER', action: ALL_ACTIONS, key: `${P_SLOCK}${ALL_ACTIONS}` }
    ];
    if (userId) {
        candidates.push(
            { scope: 'USER', action, key: `${P_ULOCK}${userId}:${action}` },
            { scope: 'USER', action: ALL_ACTIONS, key: `${P_ULOCK}${userId}:${ALL_ACTIONS}` }
        );
    }

    const entries = await readMetaJsonBatch(client, candidates.map(c => c.key));
    const entryMap = new Map(entries.map(e => [e.key, e.value]));
    const nowMs = Date.now();
    let best = null;

    for (const c of candidates) {
        const entry = entryMap.get(c.key);
        if (!entry) continue;
        if (isExpired(entry, nowMs)) {
            await deleteMetaKey(client, c.key).catch(() => {});
            continue;
        }
        if (!best || (entry.expiresAt === null && best.data.expiresAt !== null) ||
            (best.data.expiresAt !== null && entry.expiresAt !== null && entry.expiresAt > best.data.expiresAt)) {
            best = { scope: c.scope, action: c.action, data: entry };
        }
    }
    return best;
}

function setActionLock(client, scope, userId, action, entry) {
    const key = scope === 'SERVER' ? `${P_SLOCK}${action}` : `${P_ULOCK}${userId}:${action}`;
    return writeMetaJson(client, key, entry);
}

async function getLatestEventId(client) {
    const EventModel = getEventModel(client);
    if (!EventModel) return null;
    if (typeof EventModel.max === 'function') {
        const maxId = await EventModel.max('id').catch(() => null);
        return Number.isFinite(Number(maxId)) ? Number(maxId) : 0;
    }
    if (typeof EventModel.findAll === 'function') {
        const rows = await EventModel.findAll({ where: { blocked: false } }).catch(() => []);
        if (!Array.isArray(rows) || rows.length === 0) return 0;
        return rows.reduce((max, r) => {
            const n = Number(r?.id);
            return Number.isFinite(n) && n > max ? n : max;
        }, 0);
    }
    return null;
}

// Saves a non-destructive reset watermark so unlocked counters restart fresh while keeping audit rows
async function recordCounterReset(client, scope, userId, action) {
    const entry = { resetAt: Date.now(), afterEventId: await getLatestEventId(client) };
    const norm = action === 'ALL' ? ALL_ACTIONS : action;
    const writes = [];
    if (scope === 'SERVER' || scope === 'BOTH') writes.push(writeMetaJson(client, `${P_SRST}${norm}`, entry));
    if ((scope === 'USER' || scope === 'BOTH') && userId) writes.push(writeMetaJson(client, `${P_URST}${userId}:${norm}`, entry));
    await Promise.all(writes);
}

async function getEffectiveReset(client, rule, actorId) {
    const keys = [`${P_SRST}${rule.action}`, `${P_SRST}${ALL_ACTIONS}`];
    if (rule.scope !== 'SERVER' && actorId) {
        keys.push(`${P_URST}${actorId}:${rule.action}`, `${P_URST}${actorId}:${ALL_ACTIONS}`);
    }
    const entries = await readMetaJsonBatch(client, keys);
    let best = null;
    for (const { value: entry } of entries) {
        if (!entry) continue;
        if (!best) { best = entry; continue; }
        const eId = Number.isFinite(Number(entry.afterEventId)) ? Number(entry.afterEventId) : null;
        const bId = Number.isFinite(Number(best.afterEventId)) ? Number(best.afterEventId) : null;
        if (eId !== null && bId !== null) {
            if (eId > bId || (eId === bId && (entry.resetAt || 0) > (best.resetAt || 0))) best = entry;
        } else if ((entry.resetAt || 0) > (best.resetAt || 0)) {
            best = entry;
        }
    }
    return best;
}

async function findMetaByPrefix(client, prefixes) {
    const DutyMeta = getDutyMeta(client);
    if (!DutyMeta?.findAll) return [];
    const where = prefixes.length === 1
        ? { key: { [Op.like]: `${prefixes[0]}%` } }
        : { [Op.or]: prefixes.map(p => ({ key: { [Op.like]: `${p}%` } })) };
    const rows = await DutyMeta.findAll({ where });
    return (Array.isArray(rows) ? rows : []).filter(r => prefixes.some(p => (r?.key || '').startsWith(p)));
}

async function clearActionLockUnlocked(client, scope, userId, action) {
    if (action === 'ALL') {
        const prefixes = [];
        if (scope !== 'USER') prefixes.push(P_SLOCK);
        if (scope !== 'SERVER') prefixes.push(userId ? `${P_ULOCK}${userId}:` : P_ULOCK);
        const rows = await findMetaByPrefix(client, prefixes);
        const toDelete = [];
        const resetUserIds = new Set();
        for (const row of rows) {
            const k = row.key || '';
            if (k.startsWith(P_ULOCK)) {
                const rest = k.slice(P_ULOCK.length);
                const sep = rest.indexOf(':');
                if (sep > 0) resetUserIds.add(rest.slice(0, sep));
            }
            toDelete.push(k);
        }
        const resets = [];
        if (scope !== 'USER') resets.push(recordCounterReset(client, 'SERVER', null, ALL_ACTIONS));
        if (scope !== 'SERVER') {
            if (userId) resetUserIds.add(userId);
            for (const uid of resetUserIds) resets.push(recordCounterReset(client, 'USER', uid, ALL_ACTIONS));
        }
        // Write reset watermarks before/with deleting lock keys so racing actions see the reset
        await Promise.all(resets);
        await Promise.all(toDelete.map(k => deleteMetaKey(client, k)));
        return toDelete.length;
    }

    await recordCounterReset(client, scope, userId, action);
    const deletes = [];
    if (scope === 'SERVER' || scope === 'BOTH') deletes.push(deleteMetaKey(client, `${P_SLOCK}${action}`));
    if ((scope === 'USER' || scope === 'BOTH') && userId) deletes.push(deleteMetaKey(client, `${P_ULOCK}${userId}:${action}`));
    await Promise.all(deletes);
    return 1;
}

function clearActionLock(client, scope, userId, action) {
    return runSerialized(client?.guildID, () => clearActionLockUnlocked(client, scope, userId, action));
}

const clearAllUserLocks = (client, userId) => clearActionLock(client, 'USER', userId, 'ALL');

async function listActiveStates(client) {
    const rows = await findMetaByPrefix(client, [P_QUAR, P_ULOCK, P_SLOCK]);
    const nowMs = Date.now();
    const quarantines = [];
    const userLocks = [];
    const serverLocks = [];
    const expiredKeys = [];

    for (const row of rows) {
        const key = row.key || '';
        const data = parseJsonSafe(row.value);
        if (!data || isExpired(data, nowMs)) {
            expiredKeys.push(key);
            continue;
        }
        if (key.startsWith(P_QUAR)) quarantines.push({ userId: key.slice(P_QUAR.length), data });
        else if (key.startsWith(P_SLOCK)) serverLocks.push({ action: key.slice(P_SLOCK.length), data });
        else {
            const rest = key.slice(P_ULOCK.length);
            const sep = rest.indexOf(':');
            if (sep > 0) userLocks.push({ userId: rest.slice(0, sep), action: rest.slice(sep + 1), data });
        }
    }
    if (expiredKeys.length > 0) {
        await Promise.all(expiredKeys.map(k => deleteMetaKey(client, k).catch(() => {})));
    }
    return { quarantines, userLocks, serverLocks };
}

async function hasActiveUserLock(client, userId) {
    if (!userId) return false;
    const rows = await findMetaByPrefix(client, [`${P_ULOCK}${userId}:`]);
    const nowMs = Date.now();
    for (const row of rows) {
        const entry = parseJsonSafe(row.value);
        if (!entry || isExpired(entry, nowMs)) {
            await deleteMetaKey(client, row.key).catch(() => {});
            continue;
        }
        return true;
    }
    return false;
}

async function canManageAntiRaid(client, guild, member) {
    if (!member) return false;
    if (guild?.ownerId && member.id === guild.ownerId) return true;
    const arCfg = getAntiRaidConfig(client);
    if (Array.isArray(arCfg.exemptUsers) && arCfg.exemptUsers.includes(member.id)) return true;
    if (await getActiveQuarantine(client, member.id)) return false;
    if (await hasActiveUserLock(client, member.id)) return false;

    const perm = arCfg.unquarantinePermission || 'Administrator';
    if (perm === 'OwnerOnly') return false;
    if (perm === 'Management') return checkStaffPermissions(member, getConfig(client, 'configuration') || {}, 'management');
    return Boolean(member.permissions?.has?.('Administrator'));
}

async function respondInteraction(interaction, content) {
    if (!interaction) return;
    if (typeof interaction.isAutocomplete === 'function' && interaction.isAutocomplete()) {
        return interaction.respond([]).catch(() => {});
    }
    if (interaction.deferred) return interaction.editReply({ content }).catch(() => {});
    if (interaction.replied) {
        return interaction.followUp?.({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
    }
    return interaction.reply?.({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
}

async function rejectIfQuarantined(client, interaction) {
    if (getAntiRaidConfig(client).enableAntiRaid === false) return false;
    const userId = interaction?.user?.id;
    if (!userId) return false;
    const guild = interaction.guild || client?.guilds?.cache?.get?.(client.guildID) || null;
    if (isExemptUser(client, guild, userId)) return false;
    if (!await getActiveQuarantine(client, userId)) return false;

    interaction._smsQuarantined = true;
    await respondInteraction(interaction, localize('staff-management-system', 'err-ar-quarantined'));
    return true;
}

async function pruneOldEvents(client, force = false) {
    const now = Date.now();
    if (!force && now - lastPruneAt < PRUNE_INTERVAL_MS) return;
    lastPruneAt = now;

    const EventModel = getEventModel(client);
    if (!EventModel?.destroy) return;
    const retentionHours = Math.max(1, Math.min(24 * 365, parseInt(getAntiRaidConfig(client).evidenceRetentionHours, 10) || 24));
    const maxRuleHours = getAntiRaidRules(client).reduce(
        (max, r) => Math.max(max, Math.ceil(Math.min(10080, Math.max(0, parseInt(r?.timeframeMinutes, 10) || 0)) / 60)), 0
    );
    const cutoff = new Date(now - Math.max(retentionHours, maxRuleHours + 1) * 3600 * 1000);
    await EventModel.destroy({ where: { createdAt: { [Op.lt]: cutoff } } })
        .catch(e => client.logger?.warn?.(localize('staff-management-system', 'log-ar-prune-fail', { error: e.message })));
}

async function recordEvent(client, { actorId, action, targetId = null, channelId = null, summary = '', blocked = false, createdAt = new Date() }) {
    const EventModel = getEventModel(client);
    if (!EventModel?.create) return null;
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
        client.logger?.warn?.(localize('staff-management-system', 'log-ar-record-fail', { error: e.message }));
        return null;
    }
}

// Filters a pre-fetched event list for a specific rule and reset watermark
function filterEventsForRule(rows, rule, actorId, sinceMs, reset) {
    const resetAfterId = reset && Number.isFinite(Number(reset.afterEventId)) ? Number(reset.afterEventId) : null;
    const resetAtMs = reset ? (Number(reset.resetAt) || 0) : 0;
    const actorStr = String(actorId);

    return rows.filter(ev => {
        if (ev.blocked) return false;
        const evTime = ev.createdAt ? new Date(ev.createdAt).getTime() : 0;
        if (evTime < sinceMs) return false;
        if (rule.scope !== 'SERVER' && String(ev.actorId) !== actorStr) return false;
        if (rule.action !== ALL_ACTIONS && ev.action !== rule.action) return false;
        if (reset) {
            const evId = Number(ev?.id);
            if (resetAfterId !== null && Number.isFinite(evId)) return evId > resetAfterId;
            return evTime > resetAtMs;
        }
        return true;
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
    // Emit individual per-lock buttons (up to 4) so resolving one alert never clears unrelated server locks
    const maxLockButtons = Math.max(1, 5 - row.components.length);
    for (const lt of lockTargets.slice(0, maxLockButtons)) {
        const labelBase = lt.scope === 'SERVER'
            ? `Unlock server ${getActionLabel(lt.action)}`
            : `Unlock ${getActionLabel(lt.action)}`;
        const label = lockTargets.length === 1
            ? localize('staff-management-system', 'btn-ar-unlock-action')
            : labelBase.slice(0, 80);
        row.addComponents(
            new ButtonBuilder()
                .setCustomId(`staff-mgmt_ar-unl_${encodeActionId(lt.action)}_${lt.scope}_${lt.actorId || '0'}`)
                .setLabel(label)
                .setStyle(ButtonStyle.Primary)
        );
    }
    return row.components.length > 0 ? [row.toJSON()] : [];
}

function formatTimelineLines(events) {
    return events.slice(-MAX_TIMELINE_EVENTS).map(ev => {
        const tsDate = ev.createdAt ? new Date(ev.createdAt) : new Date();
        const chan = ev.channelId ? `<#${ev.channelId}>` : localize('staff-management-system', 'ar-chan-unknown');
        const flag = ev.blocked ? ' **[BLOCKED]**' : '';
        return `\`${formatUtcSecond(tsDate)}\` (${dateToDiscordTimestamp(tsDate, 'T')}) | ${chan} |${flag} ${ev.summary || getActionLabel(ev.action)}`;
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
                value: triggeredRules.map(r => `• **${r.ruleName?.trim() || getActionLabel(r.action)}** - ${r.maxActions} in ${r.timeframeMinutes}m (${r.scope})`).join('\n').slice(0, 1024),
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
        const usedChars = (embed.data.title?.length || 0) + (embed.data.footer?.text?.length || 0) +
            (embed.data.fields || []).reduce((sum, f) => sum + (f.name?.length || 0) + (f.value?.length || 0), 0);
        let budget = Math.max(0, 5800 - usedChars);
        const timelineFields = chunkFieldLines(localize('staff-management-system', 'ar-field-timeline'), timelineLines, '\n').slice(0, 3);
        for (const tf of timelineFields) {
            const need = (tf.name?.length || 0) + (tf.value?.length || 0);
            if (budget <= 0 || need > budget) break;
            embed.addFields(tf);
            budget -= need;
        }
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
    const channel = await fetchChannel(guild, channelIdTarget);
    const sentMsg = channel?.send
        ? await channel.send(payload).catch(e => {
            client.logger?.error?.(localize('staff-management-system', 'log-ar-alert-send-fail', { error: e.message }));
            return null;
        })
        : null;
    const sentUrl = sentMsg?.url || null;

    // Phase 1: DM cached admins immediately; Phase 2: reconcile with a fresh guild fetch in background
    if (arCfg.dmAlertAdmins !== false && guild?.members) {
        const dmEmbed = EmbedBuilder.from(embed.toJSON());
        if (sentUrl) dmEmbed.setURL(sentUrl);
        const dmPayload = {
            content: localize('staff-management-system', 'dm-ar-alert', { guild: guild.name || 'Server' }),
            embeds: [dmEmbed.toJSON()],
            allowedMentions: { parse: [] }
        };

        const cachedAdmins = getCachedAdminMembers(guild).filter(m => m.user.id !== actorId);
        const cachedIds = new Set(cachedAdmins.map(a => a.user.id));
        const sentDms = new Map();

        if (cachedAdmins.length > 0) {
            await Promise.allSettled(cachedAdmins.map(async admin => {
                try {
                    const dmMsg = await admin.user.send(dmPayload);
                    if (dmMsg && typeof dmMsg.delete === 'function') sentDms.set(admin.user.id, dmMsg);
                } catch (e) {
                    client.logger?.warn?.(localize('staff-management-system', 'log-ar-dm-fail', {
                        user: admin.user.tag || admin.user.id,
                        error: e.message
                    }));
                }
            }));
        }

        if (typeof guild.members.fetch === 'function') {
            reconcileAdminDms(client, guild, { actorId, cachedIds, sentDms, dmPayload })
                .catch(e => client.logger?.warn?.(localize('staff-management-system', 'log-ar-reconcile-fail', { error: e.message })));
        }
    }

    return sentMsg?.id ? { channelId: sentMsg.channelId || channel?.id || channelIdTarget, messageId: sentMsg.id, url: sentUrl } : null;
}

// Re-checks Discord's live member list in background to DM missed admins and remove DMs sent to ex-admins
async function reconcileAdminDms(client, guild, { actorId, cachedIds, sentDms, dmPayload }) {
    const freshAdmins = await fetchFreshAdminMembers(guild, 0);
    if (!freshAdmins) return;

    const validAdmins = freshAdmins.filter(m => m.user.id !== actorId);
    const validIds = new Set(validAdmins.map(m => m.user.id));
    const missingAdmins = validAdmins.filter(m => !cachedIds.has(m.user.id));
    const revokedDms = Array.from(sentDms.entries()).filter(([uid]) => !validIds.has(uid));

    const tasks = [
        ...missingAdmins.map(admin =>
            admin.user.send(dmPayload).catch(e => client.logger?.warn?.(localize('staff-management-system', 'log-ar-dm-fail', {
                user: admin.user.tag || admin.user.id,
                error: e.message
            })))
        ),
        ...revokedDms.map(([, dmMsg]) => dmMsg.delete().catch(() => {}))
    ];

    if (tasks.length > 0) await Promise.allSettled(tasks);
}

/**
 * Checks quarantine, active locks, and rate-limit rules before executing a sensitive action.
 * Releases the guild mutex before sending Discord alerts so REST calls never block other commands.
 */
async function checkAndRecordAntiRaid(client, opts) {
    const arCfg = getAntiRaidConfig(client);
    if (arCfg.enableAntiRaid === false) return { allowed: true };

    const { interaction = null, guild = null, actor = null, action, targetId = null, channelId = null, summary = '' } = opts || {};
    const actorUser = actor || interaction?.user;
    const actorId = actorUser?.id;
    if (!action || !actorId) return { allowed: true };

    const guildObj = guild || interaction?.guild || client?.guilds?.cache?.get?.(client.guildID) || null;
    const chanId = channelId || interaction?.channelId || interaction?.channel?.id || null;

    const evalResult = await runSerialized(guildObj?.id || client?.guildID, async () => {
        const now = new Date();
        const nowMs = now.getTime();
        const isExempt = isExemptUser(client, guildObj, actorId);

        if (!isExempt && await getActiveQuarantine(client, actorId)) {
            await recordEvent(client, { actorId, action, targetId, channelId: chanId, summary, blocked: true, createdAt: now });
            return { allowed: false, reason: 'QUARANTINED', quarantined: true, message: localize('staff-management-system', 'err-ar-quarantined') };
        }

        if (isExempt) {
            await recordEvent(client, { actorId, action, targetId, channelId: chanId, summary, blocked: false, createdAt: now });
            return { allowed: true, shouldPrune: true };
        }

        const activeLock = await getActiveActionLock(client, actorId, action);
        if (activeLock) {
            await recordEvent(client, { actorId, action, targetId, channelId: chanId, summary, blocked: true, createdAt: now });
            const key = activeLock.scope === 'SERVER' ? 'err-ar-server-locked' : 'err-ar-user-locked';
            return {
                allowed: false,
                reason: 'LOCKED',
                scope: activeLock.scope,
                message: localize('staff-management-system', key, { action: getActionLabel(activeLock.action) })
            };
        }

        const rules = getAntiRaidRules(client).filter(r => {
            if (!r || r.enabled === false || (r.action !== action && r.action !== ALL_ACTIONS)) return false;
            const ma = parseInt(r.maxActions, 10);
            const tf = parseInt(r.timeframeMinutes, 10);
            const bd = r.blockDurationMinutes === undefined ? 0 : parseInt(r.blockDurationMinutes, 10);
            const qd = r.quarantineDurationMinutes === undefined ? 0 : parseInt(r.quarantineDurationMinutes, 10);
            if (!Number.isFinite(ma) || ma <= 0 || !Number.isFinite(tf) || tf <= 0 || bd < 0 || qd < 0) {
                client.logger?.warn?.(localize('staff-management-system', 'err-ar-invalid-rule', {
                    name: r.ruleName?.trim() || getActionLabel(r.action),
                    reason: 'threshold/window must be > 0 and durations must be >= 0'
                }));
                return false;
            }
            return true;
        });
        const EventModel = getEventModel(client);
        const triggered = [];
        const evidenceMap = new Map();

        if (rules.length > 0 && EventModel?.findAll) {
            // Single DB query over the widest rule window, then filter per rule in memory
            const maxMins = rules.reduce((m, r) => Math.max(m, Math.min(10080, parseInt(r.timeframeMinutes, 10))), 1);
            const hasServerRule = rules.some(r => r.scope === 'SERVER');
            const hasAllRule = rules.some(r => r.action === ALL_ACTIONS);
            const where = { blocked: false, createdAt: { [Op.gte]: new Date(nowMs - maxMins * 60 * 1000) } };
            if (!hasServerRule) where.actorId = String(actorId);
            if (!hasAllRule) where.action = action;

            const [rows, resets] = await Promise.all([
                EventModel.findAll({ where, order: [['createdAt', 'ASC']] }),
                Promise.all(rules.map(r => getEffectiveReset(client, r, actorId)))
            ]);
            const eventRows = Array.isArray(rows) ? rows : [];

            for (let i = 0; i < rules.length; i++) {
                const rule = rules[i];
                const maxActions = parseInt(rule.maxActions, 10);
                const tfMins = Math.min(10080, parseInt(rule.timeframeMinutes, 10));
                const matching = filterEventsForRule(eventRows, rule, actorId, nowMs - tfMins * 60 * 1000, resets[i]);
                if (matching.length >= maxActions) {
                    triggered.push(rule);
                    for (const ev of matching) {
                        evidenceMap.set(ev.id || `${ev.actorId}:${ev.action}:${new Date(ev.createdAt).getTime()}`, ev);
                    }
                }
            }
        }

        if (triggered.length === 0) {
            await recordEvent(client, { actorId, action, targetId, channelId: chanId, summary, blocked: false, createdAt: now });
            return { allowed: true, shouldPrune: true };
        }

        const blockedEvent = await recordEvent(client, { actorId, action, targetId, channelId: chanId, summary, blocked: true, createdAt: now });
        const timelineEvents = [...evidenceMap.values()].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
        timelineEvents.push(blockedEvent || { actorId, action, targetId, channelId: chanId, summary, blocked: true, createdAt: now });

        let quarantined = false;
        let shouldSendAlert = false;
        let hasIndefiniteBlock = false;
        let primaryBlockDuration = 0;
        let quarantineExpiry;
        let quarantineMeta = null;
        const lockTargets = [];
        const seenLocks = new Set();
        const lockExpiries = new Map();
        const lockWrites = [];

        const isStricter = (cand, curr) => curr === undefined || (curr !== null && (cand === null || cand > curr));

        for (const rule of triggered) {
            if (rule.sendAlert !== false) shouldSendAlert = true;
            const ruleName = rule.ruleName?.trim() || getActionLabel(rule.action);
            const blockMins = Math.min(43200, Math.max(0, parseInt(rule.blockDurationMinutes, 10) || 0));
            const blockExpiresAt = blockMins > 0 ? nowMs + blockMins * 60 * 1000 : null;
            if (blockMins === 0) {
                hasIndefiniteBlock = true;
                primaryBlockDuration = 0;
            } else if (!hasIndefiniteBlock && blockMins > primaryBlockDuration) {
                primaryBlockDuration = blockMins;
            }

            const scopes = rule.scope === 'USER_AND_SERVER' ? ['USER', 'SERVER'] : [rule.scope === 'SERVER' ? 'SERVER' : 'USER'];
            for (const scope of scopes) {
                const lockId = `${scope}:${rule.action}`;
                if (isStricter(blockExpiresAt, lockExpiries.get(lockId))) {
                    lockExpiries.set(lockId, blockExpiresAt);
                    lockWrites.push({ scope, userId: scope === 'USER' ? actorId : null, action: rule.action, entry: { ruleName, action: rule.action, triggeredBy: actorId, triggeredAt: nowMs, expiresAt: blockExpiresAt } });
                }
                if (!seenLocks.has(lockId)) {
                    seenLocks.add(lockId);
                    lockTargets.push({ scope, action: rule.action, actorId: scope === 'USER' ? actorId : null });
                }
            }

            if (rule.triggerQuarantine) {
                quarantined = true;
                const qMins = Math.min(43200, Math.max(0, parseInt(rule.quarantineDurationMinutes, 10) || 0));
                const qExpiry = qMins > 0 ? nowMs + qMins * 60 * 1000 : null;
                if (isStricter(qExpiry, quarantineExpiry)) {
                    quarantineExpiry = qExpiry;
                    quarantineMeta = { ruleName, action: rule.action, triggeredAt: nowMs, expiresAt: qExpiry, reason: `${ruleName} (${rule.maxActions} in ${rule.timeframeMinutes}m)`, durationMins: qMins };
                }
            }
        }

        if (quarantined && arCfg.autoPauseServerOnQuarantine) {
            const pauseMins = hasIndefiniteBlock ? 0 : primaryBlockDuration;
            const pauseExpiresAt = pauseMins > 0 ? nowMs + pauseMins * 60 * 1000 : null;
            const lockId = `SERVER:${action}`;
            if (isStricter(pauseExpiresAt, lockExpiries.get(lockId))) {
                lockExpiries.set(lockId, pauseExpiresAt);
                lockWrites.push({ scope: 'SERVER', userId: null, action, entry: { ruleName: 'Auto-pause on quarantine', action, triggeredBy: actorId, triggeredAt: nowMs, expiresAt: pauseExpiresAt } });
            }
            if (!seenLocks.has(lockId)) {
                seenLocks.add(lockId);
                lockTargets.push({ scope: 'SERVER', action, actorId: null });
            }
        }

        // Persist final winning expiry per lockId in parallel
        const finalLocks = new Map(lockWrites.map(w => [`${w.scope}:${w.action}`, w]));
        const writes = [...finalLocks.values()].map(w => setActionLock(client, w.scope, w.userId, w.action, w.entry));
        if (quarantined && quarantineMeta) {
            writes.push(setQuarantine(client, actorId, {
                ruleName: quarantineMeta.ruleName,
                action: quarantineMeta.action,
                triggeredAt: quarantineMeta.triggeredAt,
                expiresAt: quarantineMeta.expiresAt,
                reason: quarantineMeta.reason
            }));
        }
        await Promise.all(writes);

        const actionsTaken = lockTargets.map(lt => {
            const exp = lockExpiries.get(`${lt.scope}:${lt.action}`);
            const mins = exp === null ? 0 : Math.max(1, Math.round((exp - nowMs) / 60000));
            return localize('staff-management-system', lt.scope === 'SERVER' ? 'ar-taken-server-lock' : 'ar-taken-user-lock', {
                action: getActionLabel(lt.action),
                duration: formatDurationMinutes(mins)
            });
        });
        if (quarantined && quarantineMeta) {
            actionsTaken.push(localize('staff-management-system', 'ar-taken-quarantine', {
                duration: formatDurationMinutes(quarantineMeta.durationMins)
            }));
        }

        return {
            allowed: false,
            reason: 'RULE_TRIGGERED',
            quarantined,
            message: quarantined
                ? localize('staff-management-system', 'err-ar-quarantined')
                : localize('staff-management-system', 'err-ar-blocked-triggered', { action: getActionLabel(action) }),
            alertData: shouldSendAlert
                ? { actorId, actorTag: actorUser?.tag || actorUser?.username || '', action, channelId: chanId, triggeredRules: triggered, timelineEvents, actionsTaken, quarantined, lockTargets, triggeredAt: now }
                : null
        };
    });

    if (evalResult.shouldPrune) {
        await pruneOldEvents(client);
        return { allowed: true };
    }
    if (evalResult.alertData) {
        client.logger?.warn?.(localize('staff-management-system', 'log-ar-triggered', {
            user: evalResult.alertData.actorTag || evalResult.alertData.actorId,
            action: getActionLabel(evalResult.alertData.action),
            quarantined: evalResult.quarantined ? 'yes' : 'no'
        }));
        const alertRef = await sendForensicAlert(client, guildObj, evalResult.alertData);
        if (alertRef?.channelId && alertRef?.messageId) {
            await attachAlertRefToEntries(client, {
                actorId: evalResult.alertData.actorId,
                quarantined: evalResult.quarantined,
                lockTargets: evalResult.alertData.lockTargets,
                channelId: alertRef.channelId,
                messageId: alertRef.messageId
            });
        }
        await pruneOldEvents(client, true);
    }

    return { allowed: evalResult.allowed, reason: evalResult.reason, scope: evalResult.scope, quarantined: evalResult.quarantined, message: evalResult.message };
}

// ---------- Alert message syncing ----------
async function attachAlertRefToEntries(client, { actorId, quarantined, lockTargets, channelId, messageId }) {
    const keys = new Set();
    if (quarantined && actorId) keys.add(`${P_QUAR}${actorId}`);
    for (const lt of lockTargets || []) {
        keys.add(lt.scope === 'SERVER' ? `${P_SLOCK}${lt.action}` : `${P_ULOCK}${lt.actorId || actorId}:${lt.action}`);
    }
    const entries = await readMetaJsonBatch(client, [...keys]);
    const newRef = { channelId, messageId };
    await Promise.all(entries.map(({ key, value: entry }) => {
        if (!entry) return null;
        const refMap = new Map();
        for (const r of (Array.isArray(entry.alertRefs) ? entry.alertRefs : [])) {
            if (r?.channelId && r?.messageId) refMap.set(`${r.channelId}:${r.messageId}`, r);
        }
        if (entry.alertChannelId && entry.alertMessageId) {
            refMap.set(`${entry.alertChannelId}:${entry.alertMessageId}`, { channelId: entry.alertChannelId, messageId: entry.alertMessageId });
        }
        refMap.set(`${channelId}:${messageId}`, newRef);
        return writeMetaJson(client, key, { ...entry, alertChannelId: channelId, alertMessageId: messageId, alertRefs: [...refMap.values()] });
    }));
}

function addRefs(map, entry) {
    if (!entry) return;
    if (Array.isArray(entry.alertRefs)) {
        for (const r of entry.alertRefs) {
            if (r?.channelId && r?.messageId) map.set(`${r.channelId}:${r.messageId}`, { channelId: r.channelId, messageId: r.messageId });
        }
    }
    if (entry.alertChannelId && entry.alertMessageId) {
        map.set(`${entry.alertChannelId}:${entry.alertMessageId}`, { channelId: entry.alertChannelId, messageId: entry.alertMessageId });
    }
}

async function collectAlertRefsForQuarantine(client, userId, includeUserLocks) {
    const refs = new Map();
    addRefs(refs, await readMetaJson(client, `${P_QUAR}${userId}`));
    if (includeUserLocks) {
        const rows = await findMetaByPrefix(client, [`${P_ULOCK}${userId}:`]);
        for (const row of rows) addRefs(refs, parseJsonSafe(row.value));
    }
    return [...refs.values()];
}

async function collectAlertRefsForLock(client, scope, userId, action) {
    const refs = new Map();
    if (action === 'ALL') {
        const prefixes = [];
        if (scope !== 'USER') prefixes.push(P_SLOCK);
        if (scope !== 'SERVER') prefixes.push(userId ? `${P_ULOCK}${userId}:` : P_ULOCK);
        for (const row of await findMetaByPrefix(client, prefixes)) addRefs(refs, parseJsonSafe(row.value));
        return [...refs.values()];
    }
    const keys = [];
    if (scope === 'SERVER' || scope === 'BOTH') keys.push(`${P_SLOCK}${action}`);
    if ((scope === 'USER' || scope === 'BOTH') && userId) keys.push(`${P_ULOCK}${userId}:${action}`);
    for (const { value } of await readMetaJsonBatch(client, keys)) addRefs(refs, value);
    return [...refs.values()];
}

function isAlertButtonRelevant(customId, activeStates) {
    if (!customId?.startsWith('staff-mgmt_ar-')) return true;
    const parts = customId.split('_');
    if (parts[1] === 'ar-unq') return activeStates.quarantines.some(q => q.userId === parts[2]);
    if (parts[1] === 'ar-unl') {
        const action = decodeActionId(parts[2]);
        const scope = parts[3] === 'BOTH' ? 'BOTH' : (parts[3] === 'SERVER' ? 'SERVER' : 'USER');
        const uid = parts[4] && parts[4] !== '0' ? parts[4] : null;
        const srv = scope !== 'USER' && activeStates.serverLocks.some(l => action === 'ALL' || l.action === action);
        const usr = scope !== 'SERVER' && activeStates.userLocks.some(l => (!uid || l.userId === uid) && (action === 'ALL' || l.action === action));
        return srv || usr;
    }
    return true;
}

async function computeRemainingAlertButtons(client, message, cachedStates = null) {
    const firstRow = message?.components?.[0];
    const components = Array.isArray(firstRow?.components) ? firstRow.components : (firstRow?.data?.components || []);
    if (components.length === 0) return [];
    const activeStates = cachedStates || await listActiveStates(client);
    const remaining = components.filter(btn => {
        const cid = btn?.customId || btn?.data?.custom_id || btn?.custom_id;
        return cid && isAlertButtonRelevant(cid, activeStates);
    });
    if (remaining.length === 0) return [];
    return [new ActionRowBuilder().addComponents(
        remaining.map(b => ButtonBuilder.from(typeof b.toJSON === 'function' ? b.toJSON() : (b.data || b)))
    ).toJSON()];
}

function appendResolvedLine(embed, line) {
    const fieldName = localize('staff-management-system', 'ar-field-resolved');
    const fields = embed.data.fields || [];
    const idx = fields.findIndex(f => f.name === fieldName);
    if (idx !== -1) {
        const merged = `${fields[idx].value}\n${line}`;
        fields[idx].value = merged.length > 1024 ? `${merged.slice(0, 1021)}...` : merged;
        return;
    }
    if (fields.length < 25) {
        embed.addFields({ name: fieldName, value: line.slice(0, 1024), inline: false });
    }
}

async function syncAlertMessages(client, guild, alertRefs, resolutionLine, excludeRef = null) {
    const guildObj = guild || client?.guilds?.cache?.get?.(client.guildID) || null;
    if (!guildObj || !Array.isArray(alertRefs) || alertRefs.length === 0) return;

    const uniqueRefs = [];
    const seen = new Set();
    for (const ref of alertRefs) {
        if (!ref?.channelId || !ref?.messageId) continue;
        const k = `${ref.channelId}:${ref.messageId}`;
        if (seen.has(k) || (excludeRef && excludeRef.channelId === ref.channelId && excludeRef.messageId === ref.messageId)) continue;
        seen.add(k);
        uniqueRefs.push(ref);
    }
    if (uniqueRefs.length === 0) return;

    const activeStates = await listActiveStates(client);
    await Promise.allSettled(uniqueRefs.map(async (ref) => {
        try {
            const channel = await fetchChannel(guildObj, ref.channelId);
            if (!channel) return;
            let msg = channel.messages?.cache?.get?.(ref.messageId) || null;
            if (!msg && channel.messages?.fetch) {
                msg = await channel.messages.fetch(ref.messageId).catch(e => {
                    if (e?.code !== 10008) {
                        client.logger?.warn?.(localize('staff-management-system', 'log-ar-sync-fail', {
                            messageId: ref.messageId,
                            error: e.message
                        }));
                    }
                    return null;
                });
            }
            if (!msg?.edit) return;
            const remaining = await computeRemainingAlertButtons(client, msg, activeStates);
            const embed = msg.embeds?.[0] ? EmbedBuilder.from(msg.embeds[0]) : applyFooter(client, new EmbedBuilder());
            if (remaining.length === 0) embed.setColor('Green');
            appendResolvedLine(embed, resolutionLine);
            await msg.edit({ embeds: [embed.toJSON()], components: remaining });
        } catch (e) {
            if (e?.code !== 10008) {
                client.logger?.warn?.(localize('staff-management-system', 'log-ar-sync-fail', {
                    messageId: ref.messageId,
                    error: e.message
                }));
            }
        }
    }));
}

// ---------- Management commands & alert buttons ----------
async function handleAntiRaidStatus(client, interaction) {
    if (!await canManageAntiRaid(client, interaction.guild, interaction.member)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-gen-no-perm') });
    }
    const { quarantines, userLocks, serverLocks } = await listActiveStates(client);
    const fmtExp = (data) => data.expiresAt ? dateToDiscordTimestamp(new Date(data.expiresAt), 'R') : localize('staff-management-system', 'ar-indefinite');
    const none = localize('staff-management-system', 'info-none');
    const arCfg = getAntiRaidConfig(client);

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'ar-status-title'))
        .setColor(quarantines.length > 0 || serverLocks.length > 0 ? 'Orange' : 'Green')
        .setDescription(localize('staff-management-system', 'ar-status-desc', {
            enabled: arCfg.enableAntiRaid !== false ? 'Enabled' : 'Disabled',
            rules: getAntiRaidRules(client).filter(r => r && r.enabled !== false).length,
            hierarchy: isHierarchySafeguardEnabled(client) ? 'Enabled' : 'Disabled'
        }))
        .addFields(
            { name: localize('staff-management-system', 'ar-status-quarantines'), value: quarantines.length ? quarantines.map(q => `• <@${q.userId}> - ${q.data.reason || 'Manual quarantine'} (${fmtExp(q.data)})`).join('\n').slice(0, 1024) : none },
            { name: localize('staff-management-system', 'ar-status-server-locks'), value: serverLocks.length ? serverLocks.map(l => `• **${getActionLabel(l.action)}** (${fmtExp(l.data)})`).join('\n').slice(0, 1024) : none },
            { name: localize('staff-management-system', 'ar-status-user-locks'), value: userLocks.length ? userLocks.map(l => `• <@${l.userId}> - **${getActionLabel(l.action)}** (${fmtExp(l.data)})`).join('\n').slice(0, 1024) : none }
        )
    );
    return interaction.editReply({ embeds: [embed.toJSON()] });
}

async function handleAntiRaidQuarantine(client, interaction, targetUser, reason, durationMinutes = 0) {
    if (!await canManageAntiRaid(client, interaction.guild, interaction.member)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-gen-no-perm') });
    }
    if (!targetUser) return interaction.editReply({ content: localize('staff-management-system', 'err-gen-no-user') });
    if (interaction.guild?.ownerId && targetUser.id === interaction.guild.ownerId) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-ar-cannot-quarantine-owner') });
    }
    if (isExemptUser(client, interaction.guild, targetUser.id)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-ar-cannot-quarantine-owner') });
    }
    const rawMins = durationMinutes === null || durationMinutes === undefined ? 0 : Number(durationMinutes);
    if (!Number.isFinite(rawMins) || rawMins < 0) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-ar-bad-duration') });
    }
    const mins = Math.min(43200, Math.floor(rawMins));
    await setQuarantine(client, targetUser.id, {
        ruleName: 'Manual quarantine',
        action: 'MANUAL',
        triggeredAt: Date.now(),
        triggeredBy: interaction.user.id,
        expiresAt: mins > 0 ? Date.now() + mins * 60 * 1000 : null,
        reason: reason?.trim() || 'Manual quarantine'
    });
    client.logger?.info?.(localize('staff-management-system', 'log-ar-quarantined-manual', {
        admin: interaction.user.tag || interaction.user.id,
        target: targetUser.id,
        duration: formatDurationMinutes(mins)
    }));
    return interaction.editReply({ content: localize('staff-management-system', 'succ-ar-quarantined', { user: targetUser.toString(), duration: formatDurationMinutes(mins) }) });
}

async function handleAntiRaidUnquarantine(client, interaction, targetUser, clearLocks = true) {
    if (!await canManageAntiRaid(client, interaction.guild, interaction.member)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-gen-no-perm') });
    }
    if (!targetUser) return interaction.editReply({ content: localize('staff-management-system', 'err-gen-no-user') });

    const alertRefs = await collectAlertRefsForQuarantine(client, targetUser.id, clearLocks);
    await runSerialized(interaction.guild?.id || client?.guildID, async () => {
        await recordCounterReset(client, 'USER', targetUser.id, ALL_ACTIONS);
        await clearQuarantine(client, targetUser.id);
        if (clearLocks) await clearActionLockUnlocked(client, 'USER', targetUser.id, 'ALL');
    });

    await syncAlertMessages(client, interaction.guild, alertRefs, localize('staff-management-system', 'ar-resolved-unquarantined', {
        admin: `<@${interaction.user.id}>`,
        time: dateToDiscordTimestamp(new Date(), 'T')
    }));
    client.logger?.info?.(localize('staff-management-system', 'log-ar-unquarantined', { admin: interaction.user.tag || interaction.user.id, target: targetUser.id }));
    return interaction.editReply({ content: localize('staff-management-system', 'succ-ar-unquarantined', { user: targetUser.toString() }) });
}

async function didActorTriggerServerLock(client, actorId, action) {
    if (!actorId) return false;
    const keys = action === 'ALL'
        ? (await findMetaByPrefix(client, [P_SLOCK])).map(r => r.key)
        : [`${P_SLOCK}${action}`];
    if (keys.length === 0) return false;
    const entries = await readMetaJsonBatch(client, keys);
    const nowMs = Date.now();
    return entries.some(({ value }) => value && !isExpired(value, nowMs) && value.triggeredBy === actorId);
}

async function handleAntiRaidUnlock(client, interaction, action, targetUser = null) {
    if (!await canManageAntiRaid(client, interaction.guild, interaction.member)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-gen-no-perm') });
    }
    if (targetUser?.id === interaction.user.id && !isExemptUser(client, interaction.guild, interaction.user.id)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-ar-self-unlock') });
    }
    const scope = targetUser ? 'USER' : 'SERVER';
    if (scope === 'SERVER' && !isExemptUser(client, interaction.guild, interaction.user.id) && await didActorTriggerServerLock(client, interaction.user.id, action)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-ar-self-server-unlock') });
    }
    const alertRefs = await collectAlertRefsForLock(client, scope, targetUser?.id || null, action);
    await clearActionLock(client, scope, targetUser?.id || null, action);

    await syncAlertMessages(client, interaction.guild, alertRefs, localize('staff-management-system', 'ar-resolved-unlocked', {
        admin: `<@${interaction.user.id}>`,
        action: action === 'ALL' ? 'all actions' : getActionLabel(action),
        time: dateToDiscordTimestamp(new Date(), 'T')
    }));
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

async function resolveAlertButton(client, interaction, { alertRefs, resolutionLine }) {
    const components = await computeRemainingAlertButtons(client, interaction.message);
    const embed = interaction.message?.embeds?.[0] ? EmbedBuilder.from(interaction.message.embeds[0]) : applyFooter(client, new EmbedBuilder());
    if (components.length === 0) embed.setColor('Green');
    appendResolvedLine(embed, resolutionLine);

    await interaction.update({ embeds: [embed.toJSON()], components });
    await syncAlertMessages(client, interaction.guild, alertRefs, resolutionLine, {
        channelId: interaction.channelId || interaction.message?.channelId,
        messageId: interaction.message?.id
    });
}

async function handleAntiRaidAlertUnquarantineButton(client, interaction, targetUserId) {
    if (!await canManageAntiRaid(client, interaction.guild, interaction.member)) {
        return interaction.reply({ content: localize('staff-management-system', 'err-gen-no-perm'), flags: MessageFlags.Ephemeral });
    }
    const alertRefs = await collectAlertRefsForQuarantine(client, targetUserId, true);
    await runSerialized(interaction.guild?.id || client?.guildID, async () => {
        await recordCounterReset(client, 'USER', targetUserId, ALL_ACTIONS);
        await clearQuarantine(client, targetUserId);
        await clearActionLockUnlocked(client, 'USER', targetUserId, 'ALL');
    });
    client.logger?.info?.(localize('staff-management-system', 'log-ar-unquarantined', { admin: interaction.user.tag || interaction.user.id, target: targetUserId }));
    return resolveAlertButton(client, interaction, {
        alertRefs,
        resolutionLine: localize('staff-management-system', 'ar-resolved-unquarantined', { admin: `<@${interaction.user.id}>`, time: dateToDiscordTimestamp(new Date(), 'T') })
    });
}

async function handleAntiRaidAlertUnlockButton(client, interaction, encodedAction, scope, targetUserId) {
    if (!await canManageAntiRaid(client, interaction.guild, interaction.member)) {
        return interaction.reply({ content: localize('staff-management-system', 'err-gen-no-perm'), flags: MessageFlags.Ephemeral });
    }
    const action = decodeActionId(encodedAction);
    const resolvedScope = scope === 'BOTH' ? 'BOTH' : (scope === 'SERVER' ? 'SERVER' : 'USER');
    const resolvedTargetId = targetUserId && targetUserId !== '0' ? targetUserId : null;
    if (resolvedTargetId === interaction.user.id && resolvedScope !== 'SERVER' && !isExemptUser(client, interaction.guild, interaction.user.id)) {
        return interaction.reply({ content: localize('staff-management-system', 'err-ar-self-unlock'), flags: MessageFlags.Ephemeral });
    }
    if (resolvedScope !== 'USER' && !isExemptUser(client, interaction.guild, interaction.user.id) && await didActorTriggerServerLock(client, interaction.user.id, action)) {
        return interaction.reply({ content: localize('staff-management-system', 'err-ar-self-server-unlock'), flags: MessageFlags.Ephemeral });
    }
    const alertRefs = await collectAlertRefsForLock(client, resolvedScope, resolvedTargetId, action);
    await clearActionLock(client, resolvedScope, resolvedTargetId, action);
    client.logger?.info?.(localize('staff-management-system', 'log-ar-unlocked', {
        admin: interaction.user.tag || interaction.user.id,
        scope: resolvedScope,
        action: action === 'ALL' ? 'ALL' : getActionLabel(action),
        target: resolvedTargetId || 'server'
    }));
    return resolveAlertButton(client, interaction, {
        alertRefs,
        resolutionLine: localize('staff-management-system', 'ar-resolved-unlocked', {
            admin: `<@${interaction.user.id}>`,
            action: action === 'ALL' ? 'all actions' : getActionLabel(action),
            time: dateToDiscordTimestamp(new Date(), 'T')
        })
    });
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
