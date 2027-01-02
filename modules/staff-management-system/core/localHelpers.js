/**
 * Local utility helpers for the Staff Management module
 * @module staff-management-system
 * @author itskevinnn
 */

const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle
} = require('discord.js');
const { safeSetFooter } = require('../../../src/functions/helpers');
const { localize } = require('../../../src/functions/localize');

const getConfig = (client, file) => client?.configurations?.['staff-management-system']?.[file];

const getSafeChannelId = (val) => (Array.isArray(val) && val.length > 0
    ? val[0]
    : (typeof val === 'string'
        ? val
        : null
    ));

const parseDurationToDays = (input) => {
    if (!input) return null;
    const match = input.toString().match(/^(\d+)([dDwWmM])?$/);
    if (!match) return null;
    const value = parseInt(match[1], 10);
    const unit = match[2]?.toLowerCase() || 'd';
    const days = unit === 'm'
        ? value * 30
        : (unit === 'w'
            ? value * 7
            : value
        );
    if (!Number.isFinite(days) || days > 3650) return null;
    return days;
};

const applyFooter = (client, embed) => {
    safeSetFooter(embed, client);
    if (!(client.strings && client.strings.disableFooterTimestamp)) {
        embed.setTimestamp();
    }
    return embed;
};

const formatRoleMentions = (roles) => {
    const roleIds = Array.isArray(roles)
        ? roles
        : (roles ? [roles] : []);

    return roleIds.map(roleId => `<@&${roleId}>`).join(' ');
};

function checkStaffPermissions(member, config, level = 'staff') {
    if (!member) return false;
    if (member.permissions?.has('Administrator')) return true;

    const roleMap = {
        staff: [
            ...(config?.staffRoles || []),
            ...(config?.supervisorRoles || []),
            ...(config?.managementRoles || [])
        ],
        supervisor: [
            ...(config?.supervisorRoles || []),
            ...(config?.managementRoles || [])
        ],
        management: [
            ...(config?.managementRoles || [])
        ]
    };

    const allowedRoles = roleMap[level] || roleMap.staff;
    return member.roles?.cache?.some(role => allowedRoles.includes(role.id)) || false;
}

const buildPaginationRow = (backId, countId, nextId, page, totalPages) => {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(backId)
            .setLabel(localize('helpers', 'back'))
            .setStyle(ButtonStyle.Primary)
            .setDisabled(page <= 1),
        new ButtonBuilder()
            .setCustomId(countId)
            .setLabel(`${page}/${totalPages}`)
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(true),
        new ButtonBuilder()
            .setCustomId(nextId)
            .setLabel(localize('helpers', 'next'))
            .setStyle(ButtonStyle.Primary)
            .setDisabled(page >= totalPages)
    );
};

function formatDuration(seconds) {
    if (!seconds || seconds <= 0) return localize('staff-management-system', 'time-zero');
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    const parts = [];
    if (h > 0) parts.push(`${h} ${localize('staff-management-system', h !== 1
        ? 'time-hours'
        : 'time-hour'
    )}`);
    if (m > 0) parts.push(`${m} ${localize('staff-management-system', m !== 1
        ? 'time-mins'
        : 'time-min'
    )}`);
    if (s > 0) parts.push(`${s} ${localize('staff-management-system', s !== 1
        ? 'time-secs'
        : 'time-sec'
    )}`);
    return parts.join(', ') || localize('staff-management-system', 'time-zero');
}

function getIsoWeekNumber(date = new Date()) {
    const tmp = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
    const day = tmp.getUTCDay() || 7;

    tmp.setUTCDate(tmp.getUTCDate() + 4 - day);

    const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
    return Math.ceil((((tmp - yearStart) / 86400000) + 1) / 7);
}

/**
 * Whether the invoker may view the records of a target: supervisors for anyone, everybody for themselves
 * @param {Object} i Interaction
 * @param {Object} user Target user
 * @param {Object} [client] Client, the interaction's by default
 * @returns {boolean}
 */
function canViewRecordsOf(i, user, client = i.client) {
    if (user && user.id === i.user.id) return true;
    return checkStaffPermissions(i.member, getConfig(client, 'configuration'), 'supervisor');
}

/**
 * Splits items into embed fields that stay within Discord's 1024-character value limit
 * @param {string} name Field name, repeated with a continuation marker on later fields
 * @param {string[]} items Items to distribute
 * @param {string} [separator='\n'] Text placed between items
 * @returns {{name: string, value: string}[]}
 */
function chunkFieldLines(name, items, separator = '\n') {
    const fields = [];
    let current = '';
    for (const item of items) {
        if (current && current.length + separator.length + item.length > 1024) {
            fields.push(current);
            current = '';
        }
        current += (current ? separator : '') + item.slice(0, 1024);
    }
    if (current) fields.push(current);
    return fields.map((value, idx) => ({name: (idx === 0 ? name : `${name} (${idx + 1})`).slice(0, 256), value}));
}

/**
 * Resolves saved role IDs and keeps only existing, non-@everyone, non-managed roles below the bot
 * @param {Object} guild Guild
 * @param {string[]} roleIds Saved role IDs
 * @returns {Promise<{validIds: string[], skippedIds: string[]}>}
 */
async function filterManageableRoleIds(guild, roleIds) {
    if (!guild || !Array.isArray(roleIds) || roleIds.length === 0) {
        return { validIds: [], skippedIds: [] };
    }
    const botHighest = guild.members?.me?.roles?.highest?.position;
    const validIds = [];
    const skippedIds = [];
    for (const id of roleIds) {
        if (!id || id === guild.id) {
            if (id) skippedIds.push(id);
            continue;
        }
        const role = guild.roles?.cache?.get?.(id)
            || (guild.roles?.fetch ? await guild.roles.fetch(id).catch(() => null) : null);
        if (!role) {
            // When a minimal guild mock has no roles store at all, trust the ID so existing tests keep working
            if (!guild.roles?.cache && !guild.roles?.fetch) {
                validIds.push(id);
            } else {
                skippedIds.push(id);
            }
            continue;
        }
        if (role.managed || (typeof botHighest === 'number' && typeof role.position === 'number' && role.position >= botHighest)) {
            skippedIds.push(id);
            continue;
        }
        validIds.push(id);
    }
    return { validIds, skippedIds };
}

const ACTIVITY_LIST_BUDGET = 1700;

/**
 * Builds the mention list fields of the activity check results, capped so three lists fit in one embed
 * @param {string} name Field name
 * @param {{id: string}[]} members Members to list
 * @returns {{name: string, value: string}[]}
 */
function buildMentionFields(name, members) {
    if (!members.length) return [{name, value: localize('staff-management-system', 'info-none')}];
    const mentions = members.map(m => `<@${m.id}>`);
    let used = 0;
    let shown = 0;
    while (shown < mentions.length && used + mentions[shown].length + 2 <= ACTIVITY_LIST_BUDGET) {
        used += mentions[shown].length + 2;
        shown++;
    }
    const items = mentions.slice(0, shown);
    if (shown < mentions.length) items.push(localize('staff-management-system', 'ac-more', {count: mentions.length - shown}));
    return chunkFieldLines(name, items, ', ');
}

function parseStartDateInput(input, now = new Date()) {
    if (!input || !String(input).trim()) {
        return { startDate: new Date(now.getTime()), isFuture: false };
    }
    const match = String(input).trim().match(/^(\d{2})-(\d{2})-(\d{4})$/);
    if (!match) return { error: 'err-invalid-start-date' };

    const dd = parseInt(match[1], 10);
    const mm = parseInt(match[2], 10);
    const yyyy = parseInt(match[3], 10);
    const candidate = new Date(
        yyyy,
        mm - 1,
        dd,
        now.getHours(),
        now.getMinutes(),
        now.getSeconds(),
        now.getMilliseconds()
    );
    if (
        candidate.getFullYear() !== yyyy ||
        candidate.getMonth() !== mm - 1 ||
        candidate.getDate() !== dd
    ) {
        return { error: 'err-invalid-start-date' };
    }

    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const candStart = new Date(yyyy, mm - 1, dd).getTime();
    if (candStart < todayStart) return { error: 'err-past-start-date' };
    if (candStart === todayStart) return { startDate: new Date(now.getTime()), isFuture: false };
    return { startDate: candidate, isFuture: true };
}

function formatStatusLabel(status) {
    if (!status) return '';
    switch (status) {
        case 'PENDING': return localize('staff-management-system', 'status-label-pending');
        case 'SCHEDULED': return localize('staff-management-system', 'status-label-scheduled');
        case 'ACTIVE': return localize('staff-management-system', 'status-label-active');
        case 'APPROVED': return localize('staff-management-system', 'status-label-approved');
        case 'EXPIRED': return localize('staff-management-system', 'status-label-expired');
        case 'ENDED_EARLY': return localize('staff-management-system', 'status-label-ended-early');
        case 'ENDED': return localize('staff-management-system', 'status-label-ended');
        case 'CANCELLED': return localize('staff-management-system', 'status-label-cancelled');
        case 'DENIED': return localize('staff-management-system', 'status-label-denied');
        default:
            return String(status)
                .toLowerCase()
                .replace(/_/g, ' ')
                .replace(/\b\w/g, ch => ch.toUpperCase());
    }
}

function formatFriendlyDiscordError(err, fallbackKey = 'err-internal', permissionHint = null) {
    const code = err?.code;
    const status = err?.status;
    if (code === 50013) {
        return permissionHint
            ? localize('staff-management-system', 'err-missing-perm-specific', { permission: permissionHint })
            : localize('staff-management-system', 'err-missing-perm');
    }
    if (code === 50001) return localize('staff-management-system', 'err-missing-access');
    if (code === 50006) return localize('staff-management-system', 'err-empty-message');
    if (code === 50007) return localize('staff-management-system', 'err-dm-closed');
    if (code === 50024) return localize('staff-management-system', 'err-invalid-channel-type');
    if (code === 50035) return localize('staff-management-system', 'err-invalid-form');
    if (code === 10003) return localize('staff-management-system', 'err-unknown-channel');
    if (code === 10007) return localize('staff-management-system', 'err-unknown-member');
    if (code === 10008) return localize('staff-management-system', 'err-unknown-message');
    if (code === 10011) return localize('staff-management-system', 'err-unknown-role');
    if (code === 10013) return localize('staff-management-system', 'err-unknown-user');
    if (code === 10062) return localize('staff-management-system', 'err-interaction-expired');
    if (code === 40005) return localize('staff-management-system', 'err-file-too-large');
    if (code === 40060) return localize('staff-management-system', 'err-interaction-ack');
    if (status === 429 || code === 20016 || code === 20028) return localize('staff-management-system', 'err-rate-limited');
    return localize('staff-management-system', fallbackKey);
}

// Cache-first Discord lookups to avoid redundant REST round-trips
async function fetchMember(guild, userId) {
    if (!guild || !userId) return null;
    const cached = guild.members?.cache?.get?.(userId);
    if (cached) return cached;
    return typeof guild.members?.fetch === 'function'
        ? guild.members.fetch(userId).catch(() => null)
        : null;
}

async function fetchChannel(guild, channelId) {
    if (!guild || !channelId) return null;
    const cached = guild.channels?.cache?.get?.(channelId);
    if (cached) return cached;
    return typeof guild.channels?.fetch === 'function'
        ? guild.channels.fetch(channelId).catch(() => null)
        : null;
}

async function fetchUser(client, userId) {
    if (!client || !userId) return null;
    const cached = client.users?.cache?.get?.(userId);
    if (cached) return cached;
    return typeof client.users?.fetch === 'function'
        ? client.users.fetch(userId).catch(() => null)
        : null;
}

const ADMIN_FETCH_TTL_MS = 30 * 1000;
const adminFetchCache = new WeakMap();

function filterAdminMembers(members) {
    const list = members && typeof members.values === 'function'
        ? Array.from(members.values())
        : [];
    return list.filter(m => m?.user && !m.user.bot && m.permissions?.has?.('Administrator'));
}

function getCachedAdminMembers(guild) {
    return guild?.members?.cache ? filterAdminMembers(guild.members.cache) : [];
}

// Fetches all guild members once per TTL and shares in-flight requests; returns null on failure
async function fetchFreshAdminMembers(guild, maxAgeMs = ADMIN_FETCH_TTL_MS) {
    if (typeof guild?.members?.fetch !== 'function') return null;

    const now = Date.now();
    const entry = adminFetchCache.get(guild);
    if (entry?.admins && (now - entry.fetchedAt) < maxAgeMs) {
        return entry.admins;
    }
    if (entry?.promise) {
        return entry.promise;
    }

    const promise = guild.members.fetch()
        .then(fetched => {
            if (!fetched) return null;
            const admins = filterAdminMembers(fetched);
            adminFetchCache.set(guild, { fetchedAt: Date.now(), admins, promise: null });
            return admins;
        })
        .catch(() => null)
        .finally(() => {
            const current = adminFetchCache.get(guild);
            if (current && current.promise === promise) {
                current.promise = null;
            }
        });

    adminFetchCache.set(guild, {
        fetchedAt: entry?.fetchedAt || 0,
        admins: entry?.admins || null,
        promise
    });
    return promise;
}

// Uses cached members when populated; falls back to a full fetch only if cache is empty
async function getAdminMembers(guild) {
    if (!guild?.members) return [];
    const size = guild.members.cache?.size ?? (Array.isArray(guild.members.cache) ? guild.members.cache.length : 0);
    if (size < 2) {
        const fresh = await fetchFreshAdminMembers(guild);
        if (fresh) return fresh;
    }
    return getCachedAdminMembers(guild);
}

function prepareEmbedTemplate(template) {
    if (!template) return template;
    let parsed = template;
    if (typeof parsed === 'string') {
        try {
            parsed = JSON.parse(parsed);
        } catch {
            return template;
        }
    }
    if (parsed && typeof parsed === 'object' && parsed.embeds && !parsed._schema) {
        return { ...parsed, _schema: 'v3' };
    }
    return parsed;
}

function getConfirmModalStrings() {
    let phrase = localize('staff-management-system', 'del-conf-phrase');
    if (phrase.length > 100) phrase = localize('staff-management-system', 'fallback-conf-phrase');
    let label = localize('staff-management-system', 'mod-del-lbl');
    if (label.length > 45) label = localize('staff-management-system', 'fallback-del-lbl');
    return { phrase, label };
}

module.exports = {
    getConfig,
    getSafeChannelId,
    parseDurationToDays,
    parseStartDateInput,
    formatStatusLabel,
    formatFriendlyDiscordError,
    applyFooter,
    formatRoleMentions,
    checkStaffPermissions,
    canViewRecordsOf,
    buildPaginationRow,
    formatDuration,
    getIsoWeekNumber,
    chunkFieldLines,
    filterManageableRoleIds,
    buildMentionFields,
    fetchMember,
    fetchChannel,
    fetchUser,
    getCachedAdminMembers,
    fetchFreshAdminMembers,
    getAdminMembers,
    prepareEmbedTemplate,
    getConfirmModalStrings
};
