/**
 * Shift and duty tracking logic for the Staff Management module
 * @module staff-management-system
 * @author itskevinnn
 */

const {
    MessageFlags,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    AttachmentBuilder,
    ContainerBuilder,
    SectionBuilder,
    ThumbnailBuilder,
    SeparatorBuilder,
    SeparatorSpacingSize,
    TextDisplayBuilder
} = require('discord.js');
const { Op, fn, col, literal } = require('sequelize');
const schedule = require('node-schedule');
const { dateToDiscordTimestamp, embedTypeV2, parseEmbedColor } = require('../../../src/functions/helpers');
const { protectMessage, unprotectMessage } = require('../../../src/functions/protectedMessages');
const {
    getConfig,
    applyFooter,
    getSafeChannelId,
    formatDuration,
    buildPaginationRow,
    checkStaffPermissions,
    canViewRecordsOf,
    chunkFieldLines,
    fetchMember,
    fetchChannel,
    fetchUser,
    prepareEmbedTemplate,
    getConfirmModalStrings
} = require('./localHelpers');
const { localize } = require('../../../src/functions/localize');
const { isFeatureDisabled } = require('./healthCheck');
const { checkAndRecordAntiRaid } = require('./antiRaid');

const BOARD_DEBOUNCE_MS = 10000;
const WIPE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const BACKUP_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STORED_BACKUPS = 3;
const boardDebounceTimers = new Map();
const boardUpdateQueues = new Map();
const userDutyLocks = new Map();
const activeBackupOps = new Set();
const startingShiftUsers = new Set();

function subtractOneMonth(date) {
    const day = date.getDate();
    date.setDate(1);
    date.setMonth(date.getMonth() - 1);
    const lastDay = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
    date.setDate(Math.min(day, lastDay));
    return date;
}

function runWithUserLock(userId, fn) {
    const key = String(userId || 'global');
    const prev = userDutyLocks.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    userDutyLocks.set(key, run);
    run.finally(() => {
        if (userDutyLocks.get(key) === run) userDutyLocks.delete(key);
    });
    return run;
}

function isDutyWipeInProgress(client) {
    return activeBackupOps.has(client.guildID || 'global');
}

async function ensureDeferred(interaction) {
    if (!interaction.deferred && !interaction.replied && typeof interaction.deferReply === 'function') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }
}

function replyOrEdit(interaction, payload) {
    if (interaction.deferred || interaction.replied) return interaction.editReply(payload);
    return interaction.reply(payload);
}

function buildDutyTypeOptions(types) {
    const seen = new Set();
    const options = [];
    for (const raw of types) {
        const val = String(raw || '').trim();
        if (!val || seen.has(val)) continue;
        seen.add(val);
        options.push({ label: val.slice(0, 100), value: val.slice(0, 100) });
        if (options.length >= 25) break;
    }
    return options;
}

function getLookbackDate(config) {
    const lookback = config.leaderboardLookback || 'Weekly';
    if (lookback === 'All-time') return null;
    const date = new Date();
    if (lookback === 'Weekly') date.setDate(date.getDate() - 7);
    else if (lookback === 'Monthly') subtractOneMonth(date);
    return date;
}

function canUseDutyAdmin(client, member) {
    const generalConfig = getConfig(client, 'configuration');
    return checkStaffPermissions(member, generalConfig, 'supervisor');
}

function canUseServerPanel(client, member) {
    const generalConfig = getConfig(client, 'configuration');
    return checkStaffPermissions(member, generalConfig, 'management');
}

function checkDutyAdminPermission(client, interaction) {
    if (canUseDutyAdmin(client, interaction.member)) return null;

    const payload = {
        content: localize('staff-management-system', 'err-no-perm'),
        flags: MessageFlags.Ephemeral
    };

    if (interaction.deferred || interaction.replied) {
        return interaction.followUp(payload);
    }
    return interaction.reply(payload);
}

function checkServerPanelPermission(client, interaction) {
    if (canUseServerPanel(client, interaction.member)) return null;

    const payload = {
        content: localize('staff-management-system', 'err-no-perm'),
        flags: MessageFlags.Ephemeral
    };

    if (interaction.deferred || interaction.replied) {
        return interaction.followUp(payload);
    }
    return interaction.reply(payload);
}

function parseShiftBreaks(shift) {
    if (!shift?.breaks) return [];
    if (Array.isArray(shift.breaks)) return shift.breaks;
    try {
        const parsed = JSON.parse(shift.breaks);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function computeTotalBreakSeconds(breaks) {
    let totalMs = 0;
    for (const brk of breaks) {
        if (!brk?.start || !brk?.end) continue;
        const s = new Date(brk.start).getTime();
        const e = new Date(brk.end).getTime();
        if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
            totalMs += e - s;
        }
    }
    return Math.floor(totalMs / 1000);
}

function computeNetWorkedSeconds(shift, profile = null, now = new Date()) {
    if (!shift?.startTime) return 0;
    const startMs = new Date(shift.startTime).getTime();
    const endMs = shift.endTime ? new Date(shift.endTime).getTime() : now.getTime();
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0;

    let breakSeconds = parseInt(shift.totalBreakSeconds, 10) || 0;
    if (!shift.endTime && profile?.onBreak && profile?.breakStartTime) {
        const bs = new Date(profile.breakStartTime).getTime();
        if (Number.isFinite(bs) && now.getTime() > bs) {
            breakSeconds += Math.floor((now.getTime() - bs) / 1000);
        }
    }
    return Math.max(0, Math.floor((endMs - startMs) / 1000) - breakSeconds);
}

function getLastBreakEndMs(shift) {
    const breaks = parseShiftBreaks(shift);
    for (let i = breaks.length - 1; i >= 0; i--) {
        if (breaks[i]?.end) {
            const ms = new Date(breaks[i].end).getTime();
            if (Number.isFinite(ms)) return ms;
        }
    }
    return null;
}

async function applyBreakElapsedToShift(activeShift, breakStartTime, now = new Date()) {
    if (!activeShift || !breakStartTime) return;

    const breakStartedAt = new Date(breakStartTime);
    if (Number.isNaN(breakStartedAt.getTime()) || breakStartedAt > now) return;

    const elapsedBreakMs = now.getTime() - breakStartedAt.getTime();
    if (elapsedBreakMs <= 0) return;

    const breaks = parseShiftBreaks(activeShift);
    breaks.push({
        start: breakStartedAt.toISOString(),
        end: now.toISOString()
    });
    const totalBreakSeconds = computeTotalBreakSeconds(breaks);

    await activeShift.update({
        breaks: JSON.stringify(breaks),
        totalBreakSeconds
    });
    activeShift.breaks = JSON.stringify(breaks);
    activeShift.totalBreakSeconds = totalBreakSeconds;
}

function getShiftJobName(kind, shiftId) {
    return `staff-mgmt-shift-${kind}-${shiftId}`;
}

function getCheckinAnchorKey(shiftId) {
    return `checkin_anchor:${shiftId}`;
}

async function deleteDutyMeta(client, key, options = undefined) {
    const DutyMeta = client.models?.['staff-management-system']?.['DutyMeta'];
    if (!DutyMeta) return;
    if (typeof DutyMeta.destroy === 'function') await DutyMeta.destroy({ where: { key }, ...(options || {}) }).catch(() => {});
    else if (typeof DutyMeta.upsert === 'function') await DutyMeta.upsert({ key, value: null }, options).catch(() => {});
}

function cancelShiftTimers(shiftId) {
    for (const kind of ['checkin', 'autoend', 'brkwarn', 'brkend']) {
        const job = schedule.scheduledJobs[getShiftJobName(kind, shiftId)];
        if (job) job.cancel();
    }
}

function cancelBreakTimers(shiftId) {
    for (const kind of ['brkwarn', 'brkend']) {
        const job = schedule.scheduledJobs[getShiftJobName(kind, shiftId)];
        if (job) job.cancel();
    }
}

function getQuotaForMember(member, config) {
    if (!config.enableQuotas || !config.quotas || Object.keys(config.quotas).length === 0) return null;

    let bestQuota = null;
    let highestPosition = -1;

    for (const [roleId, hoursStr] of Object.entries(config.quotas)) {
        const hours = parseFloat(hoursStr);
        if (isNaN(hours)) continue;

        const role = member.guild.roles.cache.get(roleId);
        if (role && member.roles.cache.has(roleId) && role.position > highestPosition) {
            highestPosition = role.position;
            bestQuota = { roleId, hours };
        }
    }

    return bestQuota;
}

function scheduleLiveBoardUpdate(client, boardType) {
    if (!client?.models?.['staff-management-system']?.['StatusListMessage']) return;
    const key = `${client.guildID || 'default'}:${boardType}`;
    const existing = boardDebounceTimers.get(key);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(async () => {
        boardDebounceTimers.delete(key);
        try {
            if (boardType === 'DUTY_LEADERBOARD') await updateLiveLeaderboard(client);
            else if (boardType === 'DUTY_PANEL') await updateLiveDutyPanel(client);
        } catch (e) {
            client.logger?.error?.(localize('staff-management-system', 'log-duty-board-update-fail', {
                board: boardType,
                error: e.message
            }));
        }
    }, BOARD_DEBOUNCE_MS);
    if (typeof timer.unref === 'function') timer.unref();
    boardDebounceTimers.set(key, timer);
}

function formatEndReasonLabel(endReason) {
    switch (endReason) {
        case 'FORCE_END': return localize('staff-management-system', 'duty-end-reason-force');
        case 'AUTO_MAX_DURATION': return localize('staff-management-system', 'duty-end-reason-auto-max');
        case 'AUTO_MAX_BREAK': return localize('staff-management-system', 'duty-end-reason-auto-brk');
        default: return localize('staff-management-system', 'duty-end-reason-manual');
    }
}

function logRoleError(client, action, userId, err) {
    client.logger?.warn?.(localize('staff-management-system', 'log-duty-role-fail', {
        action,
        user: userId,
        error: err?.message || String(err)
    }));
}

async function sendShiftEndDm(client, member, shift) {
    if (!member || !shift) return;

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'duty-shift-report-title'))
        .setThumbnail(member.user.displayAvatarURL({dynamic: true}))
        .addFields(
            {
                name: localize('staff-management-system', 'duty-shift-information'),
                value:
                    `>>> **${localize('staff-management-system', 'label-shift-type')}:** ${shift.type || 'Staff'}\n` +
                    `**${localize('staff-management-system', 'general-start')}:** <t:${Math.floor(new Date(shift.startTime).getTime() / 1000)}:F>\n` +
                    `**${localize('staff-management-system', 'general-end')}:** <t:${Math.floor(new Date(shift.endTime).getTime() / 1000)}:F>\n` +
                    `**${localize('staff-management-system', 'label-breaks')}:** ${shift.breakCount || 0}`
            },
            {
                name: localize('staff-management-system', 'label-elapsed-time'),
                value: `> ${formatDuration(parseInt(shift.duration, 10) || 0)}`
            }
        )
    );

    const payload = { embeds: [embed.toJSON()] };
    if (shift.id) {
        payload.components = [
            new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId(`duty-mgmt_eos_${shift.id}`)
                    .setLabel(localize('staff-management-system', 'btn-eos-details'))
                    .setStyle(ButtonStyle.Secondary)
                    .setEmoji('📋')
            ).toJSON()
        ];
    }

    try {
        await member.user.send(payload);
    } catch (e) {
        client.logger.warn(localize('staff-management-system', 'log-duty-dm-fail', {
            user: member.user.tag,
            error: e.message
        }));
    }
}

async function logShiftChange(client, action, data) {
    const shiftsConfig = getConfig(client, 'shifts');
    if (!shiftsConfig?.logShiftChanges) return;
    const channelId =
        getSafeChannelId(shiftsConfig.logShiftChangesChannel) ||
        getSafeChannelId(getConfig(client, 'configuration')?.generalLogChannel);
    if (!channelId) return;

    const guild = client.guilds.cache.get(client.guildID);
    if (!guild) return;
    const channel = await fetchChannel(guild, channelId);
    if (!channel) return;

    const targetUserObj = data.targetUser || await fetchUser(client, data.userId);
    const mention = targetUserObj ? targetUserObj.toString() : `<@${data.userId}>`;
    const username = targetUserObj ? targetUserObj.username : data.userId;

    const embed = new EmbedBuilder()
        .setThumbnail(targetUserObj?.displayAvatarURL({dynamic: true}) || null);

    if (action === 'start') {
        embed
            .setTitle(localize('staff-management-system', 'log-duty-start-title', {username}))
            .setColor('Green')
            .setDescription(localize('staff-management-system', 'log-duty-start-desc', {mention}))
            .addFields({
                name: localize('staff-management-system', 'log-duty-info-hdr'),
                value:
                    `**${localize('staff-management-system', 'general-start')}:** <t:${Math.floor(new Date(data.startTime).getTime() / 1000)}:F>\n` +
                    `**${localize('staff-management-system', 'label-shift-type')}:** ${data.shiftType || 'Staff'}`
            });
    } else if (action === 'break') {
        embed
            .setTitle(localize('staff-management-system', 'log-duty-break-title', {username}))
            .setColor('Yellow')
            .setDescription(localize('staff-management-system', 'log-duty-break-desc', {mention}))
            .addFields({
                name: localize('staff-management-system', 'log-duty-info-hdr'),
                value:
                    `**${localize('staff-management-system', 'general-start')}:** <t:${Math.floor(new Date(data.startTime).getTime() / 1000)}:F>\n` +
                    `**${localize('staff-management-system', 'label-shift-type')}:** ${data.shiftType || 'Staff'}\n` +
                    `**${localize('staff-management-system', 'label-breaks')}:** ${data.breakCount || 0}\n` +
                    `**${localize('staff-management-system', 'label-elapsed-time')}:** ${formatDuration(data.elapsedSeconds || 0)}`
            });
    } else if (action === 'resume') {
        embed
            .setTitle(localize('staff-management-system', 'log-duty-resume-title', {username}))
            .setColor('Green')
            .setDescription(localize('staff-management-system', 'log-duty-resume-desc', {mention}))
            .addFields({
                name: localize('staff-management-system', 'log-duty-info-hdr'),
                value:
                    `**${localize('staff-management-system', 'general-start')}:** <t:${Math.floor(new Date(data.startTime).getTime() / 1000)}:F>\n` +
                    `**${localize('staff-management-system', 'label-shift-type')}:** ${data.shiftType || 'Staff'}\n` +
                    `**${localize('staff-management-system', 'label-breaks')}:** ${data.breakCount || 0}\n` +
                    `**${localize('staff-management-system', 'label-elapsed-time')}:** ${formatDuration(data.elapsedSeconds || 0)}`
            });
    } else if (action === 'end') {
        embed
            .setTitle(localize('staff-management-system', 'log-duty-end-title', {username}))
            .setColor('Red')
            .setDescription(localize('staff-management-system', 'log-duty-end-desc', {mention}))
            .addFields({
                name: localize('staff-management-system', 'log-duty-info-hdr'),
                value:
                    `**${localize('staff-management-system', 'general-start')}:** <t:${Math.floor(new Date(data.startTime).getTime() / 1000)}:F>\n` +
                    `**${localize('staff-management-system', 'general-end')}:** <t:${Math.floor(new Date(data.endTime).getTime() / 1000)}:F>\n` +
                    `**${localize('staff-management-system', 'label-shift-type')}:** ${data.shiftType || 'Staff'}\n` +
                    `**${localize('staff-management-system', 'label-breaks')}:** ${data.breakCount || 0}\n` +
                    `**${localize('staff-management-system', 'label-elapsed-time')}:** ${formatDuration(data.durationSeconds || 0)}` +
                    (data.executorId
                        ? `\n**${localize('staff-management-system', 'label-ended-by')}:** <@${data.executorId}>`
                        : '')
            });
    } else if (action === 'void') {
        embed
            .setTitle(localize('staff-management-system', 'log-duty-void-title', {username}))
            .setColor('DarkRed')
            .setDescription(localize('staff-management-system', 'log-duty-void-desc', {
                mention,
                executor: `<@${data.executorId}>`
            }))
            .addFields({
                name: localize('staff-management-system', 'log-duty-info-hdr'),
                value:
                    `**${localize('staff-management-system', 'general-start')}:** <t:${Math.floor(new Date(data.startTime).getTime() / 1000)}:F>\n` +
                    `**${localize('staff-management-system', 'label-shift-type')}:** ${data.shiftType || 'Staff'}\n` +
                    `**${localize('staff-management-system', 'label-breaks')}:** ${data.breakCount || 0}`
            });
    } else {
        return;
    }

    applyFooter(client, embed);

    try {
        await channel.send({embeds: [embed.toJSON()]});
    } catch (e) {
        client.logger.error(localize('staff-management-system', 'log-duty-log-fail', {
            action,
            error: e.message
        }));
    }
}

async function buildDutyManagePayload(client, userId, shiftType, endedShift = null) {
    const Profile = client.models['staff-management-system']['StaffProfile'];
    const Shift = client.models['staff-management-system']['StaffShift'];

    const [user, profile, completedShifts] = await Promise.all([
        fetchUser(client, userId),
        Profile.findByPk(userId),
        Shift.findAll({
            where: {
                userId,
                type: shiftType,
                endTime: {[Op.not]: null},
                duration: {[Op.not]: null}
            }
        })
    ]);

    const onDuty = profile?.onDuty || false;
    const onBreak = profile?.onBreak || false;

    let statusColor;
    if (onDuty && onBreak) {
        statusColor = 'Yellow';
    } else if (onDuty) {
        statusColor = 'Green';
    } else {
        statusColor = 'Red';
    }

    const totalShifts = completedShifts.length;
    const totalSeconds = completedShifts.reduce((sum, s) => sum + (parseInt(s.duration, 10) || 0), 0);
    const avgSeconds = totalShifts > 0
        ? Math.floor(totalSeconds / totalShifts)
        : 0;

    const activeShift = onDuty
        ? await Shift.findOne({
            where: {
                userId,
                endTime: null
            },
            order: [['startTime', 'DESC']]
        })
        : null;

    let titleKey = 'duty-panel-title';
    if (onDuty && onBreak) titleKey = 'duty-break-title';
    else if (onDuty) titleKey = 'duty-started-title';
    else if (endedShift) titleKey = 'duty-ended-title';

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', titleKey, {type: shiftType}))
        .setColor(statusColor)
        .setThumbnail(user?.displayAvatarURL({ dynamic: true }) || null)
    );

    const config = getConfig(client, 'shifts') || {};
    const breaksEnabled = config.enableBreaks !== false;

    if (onDuty && activeShift) {
        const elapsedSeconds = computeNetWorkedSeconds(activeShift, profile);
        let quotaLine = '';

        if (config.enableQuotas) {
            const guild = client.guilds?.cache?.get?.(client.guildID);
            const member = await fetchMember(guild, userId);
            const quota = member ? getQuotaForMember(member, config) : null;
            if (quota) {
                const timeframe = config.quotaTimeframe || 'Weekly';
                const cutoff = new Date();
                if (timeframe === 'Weekly') cutoff.setDate(cutoff.getDate() - 7);
                else subtractOneMonth(cutoff);

                const recentShifts = await Shift.findAll({
                    where: {
                        userId,
                        startTime: { [Op.gt]: cutoff },
                        endTime: { [Op.not]: null },
                        duration: { [Op.not]: null }
                    }
                });
                const completedSec = recentShifts.reduce((sum, s) => sum + (parseInt(s.duration, 10) || 0), 0);
                const totalWithActive = completedSec + elapsedSeconds;
                const remainingSec = (quota.hours * 3600) - totalWithActive;
                const timeframeLower = timeframe.toLowerCase();

                quotaLine = remainingSec > 0
                    ? `\n\n${localize('staff-management-system', 'duty-quota-remaining', {
                        remaining: formatDuration(remainingSec),
                        timeframe: timeframeLower
                    })}`
                    : `\n\n${localize('staff-management-system', 'duty-quota-reached', {
                        timeframe: timeframeLower
                    })}`;
            }
        }

        embed.addFields({
            name: localize('staff-management-system', 'duty-shift-overview'),
            value:
                `>>> **${localize('staff-management-system', 'label-started')}:** <t:${Math.floor(new Date(activeShift.startTime).getTime() / 1000)}:R>\n` +
                (breaksEnabled ? `**${localize('staff-management-system', 'label-breaks')}:** ${activeShift.breakCount || 0}\n` : '') +
                `**${localize('staff-management-system', 'label-elapsed-time')}:** ${formatDuration(elapsedSeconds)}` +
                quotaLine
        });
    } else if (endedShift) {
        embed.addFields({
            name: localize('staff-management-system', 'duty-shift-overview'),
            value:
                `>>> **${localize('staff-management-system', 'label-started')}:** <t:${Math.floor(new Date(endedShift.startTime).getTime() / 1000)}:R>\n` +
                `**${localize('staff-management-system', 'label-breaks')}:** ${endedShift.breakCount || 0}\n` +
                `**${localize('staff-management-system', 'label-ended')}:** <t:${Math.floor(new Date(endedShift.endTime).getTime() / 1000)}:R>`
        });
    } else {
        embed.addFields({
            name: localize('staff-management-system', 'duty-stats'),
            value: localize('staff-management-system', 'duty-stat-desc', {
                duration: formatDuration(totalSeconds),
                count: totalShifts,
                average: formatDuration(avgSeconds)
            })
        });
    }

    const buttons = [
        new ButtonBuilder()
            .setCustomId(`duty-mgmt_start_${userId}_${shiftType}`)
            .setLabel(localize('staff-management-system', 'btn-duty-on'))
            .setStyle(ButtonStyle.Success)
            .setDisabled(onDuty)
    ];
    if (breaksEnabled) {
        buttons.push(
            new ButtonBuilder()
                .setCustomId(`duty-mgmt_break_${userId}`)
                .setLabel(onBreak
                    ? localize('staff-management-system', 'btn-duty-res')
                    : localize('staff-management-system', 'btn-duty-brk')
                )
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(!onDuty)
        );
    }
    buttons.push(
        new ButtonBuilder()
            .setCustomId(`duty-mgmt_end_${userId}`)
            .setLabel(localize('staff-management-system', 'btn-duty-off'))
            .setStyle(ButtonStyle.Danger)
            .setDisabled(!onDuty)
    );
    if (!onDuty && endedShift?.id) {
        buttons.push(
            new ButtonBuilder()
                .setCustomId(`duty-mgmt_eos_${endedShift.id}`)
                .setLabel(localize('staff-management-system', 'btn-eos-details'))
                .setStyle(ButtonStyle.Secondary)
                .setEmoji('📋')
        );
    }

    const row = new ActionRowBuilder().addComponents(...buttons);

    return {
        embeds: [embed.toJSON()],
        components: [row.toJSON()]
    };
}

async function buildDutyTimePayload(client, interaction, shiftType) {
    const config = getConfig(client, 'shifts');
    const Shift = client.models['staff-management-system']['StaffShift'];
    const user = interaction.user;

    const whereClause = {
        userId: user.id,
        endTime: {[Op.not]: null},
        duration: {[Op.not]: null}
    };
    if (shiftType !== 'All') whereClause.type = shiftType;

    const shifts = await Shift.findAll({ where: whereClause });

    const totalSeconds = shifts.reduce((sum, s) => sum + (parseInt(s.duration, 10) || 0), 0);
    const shiftCount = shifts.length;

    let breakdownText = '';
    if (shiftType === 'All' && shiftCount > 0) {
        const grouped = {};
        for (const s of shifts) {
            const t = s.type || 'Staff';
            grouped[t] = (grouped[t] || 0) + (parseInt(s.duration, 10) || 0);
        }
        breakdownText = `\n\n**${localize('staff-management-system', 'duty-breakdown')}:**\n` + Object.entries(grouped)
            .sort((a, b) => b[1] - a[1])
            .map(([t, sec]) => `• ${t}: ${formatDuration(sec)}`)
            .join('\n');
    }

    let quotaText = '';
    const member = await fetchMember(interaction.guild, user.id);
    if (member) {
        const quota = getQuotaForMember(member, config);
        if (quota) {
            const timeframe = config.quotaTimeframe || 'Weekly';
            const cutoff = new Date();
            if (timeframe === 'Weekly') cutoff.setDate(cutoff.getDate() - 7);
            else subtractOneMonth(cutoff);

            const recentWhere = {
                userId: user.id,
                startTime: {[Op.gt]: cutoff},
                endTime: {[Op.not]: null},
                duration: {[Op.not]: null}
            };
            if (shiftType !== 'All') recentWhere.type = shiftType;

            const recentShifts = await Shift.findAll({ where: recentWhere });
            const recentSeconds = recentShifts.reduce((sum, s) => sum + (parseInt(s.duration, 10) || 0), 0);
            const requiredSeconds = quota.hours * 3600;
            const metQuota = recentSeconds >= requiredSeconds;
            quotaText = localize('staff-management-system', 'duty-quota-str', {
                timeframe,
                duration: formatDuration(recentSeconds),
                hours: quota.hours,
                result: metQuota
                    ? localize('staff-management-system', 'quota-met')
                    : localize('staff-management-system', 'quota-fail')
            });
        }
    }

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'duty-time-title', { type: shiftType }))
        .setColor('Blue')
        .setThumbnail(user.displayAvatarURL({ dynamic: true }))
        .setDescription(localize('staff-management-system', 'duty-time-desc', {
            count: shiftCount,
            duration: formatDuration(totalSeconds)
        }) + breakdownText + quotaText)
    );

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`duty-mgmt_hist_${user.id}_1_${shiftType}`)
            .setLabel(localize('staff-management-system', 'btn-hist'))
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(shiftCount === 0)
    );

    return {
        embeds: [embed.toJSON()],
        components: [row.toJSON()]
    };
}

async function buildLeaderboardPayload(client, page = 1, shiftType) {
    const config = getConfig(client, 'shifts');
    const Shift = client.models['staff-management-system']['StaffShift'];
    const limit = 15;

    const whereClause = {
        endTime: {[Op.not]: null},
        duration: {[Op.not]: null}
    };
    if (shiftType !== 'All') whereClause.type = shiftType;

    const lookbackDate = getLookbackDate(config);
    if (lookbackDate) whereClause.startTime = { [Op.gt]: lookbackDate };

    const allResults = await Shift.findAll({
        attributes: [
            'userId',
            [fn('SUM', col('duration')), 'totalDuration'],
            [fn('COUNT', col('id')), 'shiftCount']
        ],
        where: whereClause,
        group: ['userId'],
        order: [[literal('totalDuration'), 'DESC']]
    });

    const total = allResults.length;
    if (total === 0) return {
        content: localize('staff-management-system', 'err-no-lb', {
            type: shiftType
        })
    };

    const totalPages = Math.ceil(total / limit) || 1;
    const safePage = Math.max(1, Math.min(parseInt(page, 10) || 1, totalPages));
    const offset = (safePage - 1) * limit;
    const paginated = allResults.slice(offset, offset + limit);

    const lines = [];
    for (let i = 0; i < paginated.length; i++) {
        const entry = paginated[i];
        const dur = formatDuration(parseInt(entry.dataValues.totalDuration, 10));
        lines.push(`${offset + i + 1}. **<@${entry.userId}>** • ${dur}`);
    }

    const lookbackLabel = config.leaderboardLookback || 'Weekly';
    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'duty-lb-title', {
            type: shiftType
        }).slice(0, 256))
        .setColor('Gold')
        .setDescription(localize('staff-management-system', 'duty-lb-desc', {
            lookback: lookbackLabel,
            lines: lines.join('\n')
        }))
    );

    embed.addFields({
        name: '\u200b',
        value: localize('staff-management-system', 'page-count', {
            page: safePage,
            total: totalPages
        })
    });

    const row = buildPaginationRow(
        `duty-mgmt_lb_${safePage - 1}_${shiftType}`,
        'duty_lb_count',
        `duty-mgmt_lb_${safePage + 1}_${shiftType}`,
        safePage,
        totalPages,
        'back',
        'next'
    );

    return {
        embeds: [embed.toJSON()],
        components: [row.toJSON()]
    };
}

async function buildShiftHistoryPayload(client, userId, page = 1, shiftType) {
    const Shift = client.models['staff-management-system']['StaffShift'];
    const limit = 10;

    const whereClause = {
        userId,
        endTime: {[Op.not]: null},
        duration: {[Op.not]: null}
    };
    if (shiftType !== 'All') whereClause.type = shiftType;

    const rawPage = Math.max(1, parseInt(page, 10) || 1);
    let offset = (rawPage - 1) * limit;
    let { count, rows } = await Shift.findAndCountAll({
        where: whereClause,
        order: [['startTime', 'DESC']],
        limit,
        offset
    });

    if (count === 0) return { content: localize('staff-management-system', 'info-no-sh-hi') };
    const totalPages = Math.ceil(count / limit) || 1;
    const safePage = Math.max(1, Math.min(rawPage, totalPages));
    if (safePage !== rawPage) {
        offset = (safePage - 1) * limit;
        rows = (await Shift.findAndCountAll({
            where: whereClause,
            order: [['startTime', 'DESC']],
            limit,
            offset
        })).rows;
    }

    const lines = rows.map((shift, i) => {
        const dur = formatDuration(shift.duration);
        const startTs = Math.floor(new Date(shift.startTime).getTime() / 1000);
        const endTs = Math.floor(new Date(shift.endTime).getTime() / 1000);
        const typeBadge = shiftType === 'All' ? ` \`[${shift.type || 'Staff'}]\`` : '';

        return `**${offset + i + 1}. ${dur}${typeBadge}:**\nStart: <t:${startTs}:F> | End: <t:${endTs}:F>`;
    });

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'duty-hi-title', {
            type: shiftType
        }).slice(0, 256))
        .setColor('Blue')
        .setDescription(lines.join('\n\n'))
    );

    embed.addFields({
        name: '\u200b',
        value: localize('staff-management-system', 'page-count', {
            page: safePage,
            total: totalPages
        })
    });

    const row = buildPaginationRow(
        `duty-mgmt_hist_${userId}_${safePage - 1}_${shiftType}`,
        'duty_hist_count',
        `duty-mgmt_hist_${userId}_${safePage + 1}_${shiftType}`,
        safePage,
        totalPages
    );

    return {
        embeds: [embed.toJSON()],
        components: [row.toJSON()]
    };
}

function buildV2NoticePayload(colorKey, title, body, actionRows = []) {
    const container = new ContainerBuilder()
        .setAccentColor(parseEmbedColor(colorKey));

    if (title) {
        container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`## ${title}`));
        container.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));
    }
    if (body) {
        container.addTextDisplayComponents(new TextDisplayBuilder().setContent(body));
    }
    if (actionRows.length > 0) {
        container.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));
        container.addActionRowComponents(...actionRows);
    }

    return {
        components: [container.toJSON()],
        flags: MessageFlags.IsComponentsV2
    };
}

async function buildDutyAdminPayload(client, targetMember, requestingMember, notice = null) {
    const Profile = client.models['staff-management-system']['StaffProfile'];
    const Shift = client.models['staff-management-system']['StaffShift'];

    const targetUser = targetMember.user;
    const profile = await Profile.findByPk(targetUser.id);

    const onDuty = profile?.onDuty || false;
    const onBreak = profile?.onBreak || false;

    let statusText, statusColor;
    if (onDuty && onBreak) {
        statusText = localize('staff-management-system', 'stat-brk');
        statusColor = 'YELLOW';
    } else if (onDuty) {
        statusText = localize('staff-management-system', 'stat-on');
        statusColor = 'GREEN';
    } else {
        statusText = localize('staff-management-system', 'stat-off');
        statusColor = 'RED';
    }

    const completedShifts = await Shift.findAll({
        where: {
            userId: targetUser.id,
            endTime: {[Op.not]: null},
            duration: {[Op.not]: null}
        }
    });
    const totalShifts = completedShifts.length;
    const totalSeconds = completedShifts.reduce((sum, s) => sum + (parseInt(s.duration, 10) || 0), 0);
    const avgSeconds = totalShifts > 0
        ? Math.floor(totalSeconds / totalShifts)
        : 0;

    const generalConfig = client.configurations['staff-management-system']['configuration'];
    const isManagement = requestingMember.roles.cache.some(r => (generalConfig.managementRoles || []).includes(r.id)) || requestingMember.permissions.has('Administrator');

    const titleText = localize('staff-management-system', 'duty-adm-title', {
        user: targetUser.username
    });
    const avatarUrl = targetUser.displayAvatarURL?.({ dynamic: true });

    const container = new ContainerBuilder()
        .setAccentColor(parseEmbedColor(statusColor));

    const headerSection = new SectionBuilder()
        .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(`# ${titleText}\n**${statusText}**`)
        );
    if (avatarUrl) {
        headerSection.setThumbnailAccessory(new ThumbnailBuilder().setURL(avatarUrl));
    }
    container.addSectionComponents(headerSection);

    if (notice) {
        container.addSeparatorComponents(new SeparatorBuilder().setDivider(false).setSpacing(SeparatorSpacingSize.Small));
        container.addTextDisplayComponents(new TextDisplayBuilder().setContent(notice));
    }

    container.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));
    container.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
            `### ${localize('staff-management-system', 'duty-stats')}\n` +
            localize('staff-management-system', 'duty-stat-desc', {
                duration: formatDuration(totalSeconds),
                count: totalShifts,
                average: formatDuration(avgSeconds)
            })
        )
    );

    const options = [];
    if (onDuty) {
        options.push(
            {
                label: localize('staff-management-system', 'btn-f-off'),
                description: localize('staff-management-system', 'adm-opt-forceend-desc'),
                value: 'forceend',
                emoji: '🔴'
            },
            {
                label: localize('staff-management-system', 'btn-v-act'),
                description: localize('staff-management-system', 'adm-opt-voidactive-desc'),
                value: 'voidactive',
                emoji: '🗑️'
            }
        );
    }
    options.push(
        {
            label: localize('staff-management-system', 'btn-add-t'),
            description: localize('staff-management-system', 'adm-opt-addtime-desc'),
            value: 'addtime',
            emoji: '➕'
        },
        {
            label: localize('staff-management-system', 'btn-rem-t'),
            description: localize('staff-management-system', 'adm-opt-removetime-desc'),
            value: 'removetime',
            emoji: '➖'
        }
    );
    if (isManagement) {
        options.push({
            label: localize('staff-management-system', 'btn-v-all'),
            description: localize('staff-management-system', 'adm-opt-voidall-desc'),
            value: 'voidall',
            emoji: '⚠️'
        });
    }

    const selectRow = new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
            .setCustomId(`duty-mgmt_admin-select_${targetUser.id}`)
            .setPlaceholder(localize('staff-management-system', 'adm-select-ph'))
            .addOptions(options)
    );

    container.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));
    container.addActionRowComponents(selectRow);

    return {
        components: [container.toJSON()],
        flags: MessageFlags.IsComponentsV2
    };
}

async function handleDutyAdminSelect(client, interaction) {
    const permCheck = checkDutyAdminPermission(client, interaction);
    if (permCheck) return permCheck;

    const targetUserId = interaction.customId.split('_')[2];
    const selected = interaction.values?.[0];
    const wrap = (action) => ({
        customId: `duty-mgmt_${action}_${targetUserId}`,
        fields: interaction.fields,
        guild: interaction.guild,
        channelId: interaction.channelId,
        channel: interaction.channel,
        member: interaction.member,
        user: interaction.user,
        get deferred() { return interaction.deferred; },
        get replied() { return interaction.replied; },
        showModal: (...args) => interaction.showModal(...args),
        deferUpdate: (...args) => interaction.deferUpdate(...args),
        deferReply: interaction.deferReply ? (...args) => interaction.deferReply(...args) : undefined,
        editReply: (...args) => interaction.editReply(...args),
        followUp: (...args) => interaction.followUp(...args),
        reply: (...args) => interaction.reply(...args)
    });

    if (selected === 'addtime') return handleDutyAdminAddTimeButton(client, wrap('admin-addtime'));
    if (selected === 'removetime') return handleDutyAdminRemoveTimeButton(client, wrap('admin-removetime'));
    if (selected === 'voidall') return handleDutyAdminVoidAll(client, wrap('admin-voidall'));

    if (selected === 'forceend') {
        await interaction.deferUpdate();
        return handleDutyAdminForceEnd(client, wrap('admin-forceend'));
    }
    if (selected === 'voidactive') {
        await interaction.deferUpdate();
        return handleDutyAdminVoidActive(client, wrap('admin-voidactive'));
    }
}

async function createShiftRecord(Shift, Profile, userId, startTime, shiftType) {
    const createFn = async (transaction) => {
        const opts = transaction ? { transaction } : undefined;
        const createdShift = await Shift.create({
            userId,
            startTime,
            type: shiftType,
            breaks: '[]',
            totalBreakSeconds: 0,
            autoEndCheckSent: false
        }, opts);
        await Profile.upsert({
            userId,
            onDuty: true,
            onBreak: false,
            breakStartTime: null,
            lastClockIn: startTime
        }, opts);
        return createdShift;
    };

    if (typeof Shift.sequelize?.transaction === 'function') {
        return Shift.sequelize.transaction(createFn);
    }

    const createdShift = await Shift.create({
        userId,
        startTime,
        type: shiftType,
        breaks: '[]',
        totalBreakSeconds: 0,
        autoEndCheckSent: false
    });
    try {
        await Profile.upsert({
            userId,
            onDuty: true,
            onBreak: false,
            breakStartTime: null,
            lastClockIn: startTime
        });
    } catch (e) {
        if (typeof createdShift?.destroy === 'function') await createdShift.destroy().catch(() => {});
        throw e;
    }
    return createdShift;
}

// ----- Button handlers -----
async function handleDutyStartButton(client, interaction) {
    const parts = interaction.customId.split('_');
    const userId = parts[2];
    const shiftType = parts.slice(3).join('_') || 'Staff';

    if (interaction.user.id !== userId) return interaction.editReply({
        content: localize('staff-management-system', 'err-not-yours'),
        flags: MessageFlags.Ephemeral
    });
    if (!checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'staff')) {
        return interaction.editReply({
            content: localize('staff-management-system', 'err-gen-no-perm'),
            flags: MessageFlags.Ephemeral
        });
    }

    const config = getConfig(client, 'shifts') || {};
    if (!config.enableShifts) {
        return interaction.followUp({
            content: localize('staff-management-system', 'err-sh-dis'),
            flags: MessageFlags.Ephemeral
        });
    }
    const dutyTypes = config.dutyTypes && config.dutyTypes.length > 0 ? config.dutyTypes : ['Staff'];
    if (!dutyTypes.includes(shiftType)) {
        return interaction.followUp({
            content: localize('staff-management-system', 'err-inv-type', { types: dutyTypes.join(', ') }),
            flags: MessageFlags.Ephemeral
        });
    }
    if (isDutyWipeInProgress(client)) {
        return interaction.followUp({
            content: localize('staff-management-system', 'err-duty-wipe-in-progress'),
            flags: MessageFlags.Ephemeral
        });
    }

    if (startingShiftUsers.has(userId)) {
        return interaction.followUp({
            content: localize('staff-management-system', 'err-alr-on'),
            flags: MessageFlags.Ephemeral
        });
    }
    startingShiftUsers.add(userId);

    const Profile = client.models['staff-management-system']['StaffProfile'];
    const Shift = client.models['staff-management-system']['StaffShift'];

    let shiftTypeStarted = false;
    let startTime = null;
    try {
        await runWithUserLock(userId, async () => {
            if (isDutyWipeInProgress(client)) {
                await interaction.followUp({
                    content: localize('staff-management-system', 'err-duty-wipe-in-progress'),
                    flags: MessageFlags.Ephemeral
                });
                return;
            }
            const profile = await Profile.findByPk(userId);
            if (profile?.onDuty) {
                await interaction.followUp({
                    content: localize('staff-management-system', 'err-alr-on'),
                    flags: MessageFlags.Ephemeral
                });
                return;
            }

            startTime = new Date();
            const createdShift = await createShiftRecord(Shift, Profile, userId, startTime, shiftType);
            shiftTypeStarted = true;

            if (config.onDutyRole) {
                const member = await fetchMember(interaction.guild, userId);
                if (member) await member.roles.add(config.onDutyRole).catch(e => logRoleError(client, 'add', userId, e));
            }

            if (createdShift?.id) {
                scheduleShiftTimers(client, { ...createdShift, id: createdShift.id, userId, startTime, type: shiftType, autoEndCheckSent: false });
            }
        });
    } finally {
        startingShiftUsers.delete(userId);
    }
    if (!shiftTypeStarted) return;

    await logShiftChange(client, 'start', {
        userId,
        targetUser: interaction.user,
        shiftType,
        startTime
    });

    scheduleLiveBoardUpdate(client, 'DUTY_PANEL');

    const payload = await buildDutyManagePayload(client, userId, shiftType);
    return interaction.editReply(payload);
}

async function handleDutyBreakButton(client, interaction) {
    const userId = interaction.customId.split('_')[2];
    if (interaction.user.id !== userId) return interaction.editReply({
        content: localize('staff-management-system', 'err-not-yours'),
        flags: MessageFlags.Ephemeral
    });

    const config = getConfig(client, 'shifts') || {};
    if (!config.enableShifts) {
        return interaction.followUp({
            content: localize('staff-management-system', 'err-sh-dis'),
            flags: MessageFlags.Ephemeral
        });
    }
    if (config.enableBreaks === false) {
        return interaction.followUp({
            content: localize('staff-management-system', 'err-breaks-dis'),
            flags: MessageFlags.Ephemeral
        });
    }
    if (isDutyWipeInProgress(client)) {
        return interaction.followUp({
            content: localize('staff-management-system', 'err-duty-wipe-in-progress'),
            flags: MessageFlags.Ephemeral
        });
    }

    return runWithUserLock(userId, async () => {
        if (isDutyWipeInProgress(client)) {
            return interaction.followUp({
                content: localize('staff-management-system', 'err-duty-wipe-in-progress'),
                flags: MessageFlags.Ephemeral
            });
        }
        const Profile = client.models['staff-management-system']['StaffProfile'];
        const Shift = client.models['staff-management-system']['StaffShift'];
        const profile = await Profile.findByPk(userId);

        if (!profile?.onDuty) return interaction.followUp({
            content: localize('staff-management-system', 'err-not-on'),
            flags: MessageFlags.Ephemeral
        });

        const activeShift = await Shift.findOne({
            where: { userId, endTime: null }
        });
        if (!activeShift) return interaction.followUp({
            content: localize('staff-management-system', 'err-not-on'),
            flags: MessageFlags.Ephemeral
        });

        const shiftType = activeShift.type || 'Staff';
        const now = new Date();
        const nowOnBreak = !profile.onBreak;

        if (nowOnBreak) {
            if (config.maxBreakCount > 0 && (activeShift.breakCount || 0) >= config.maxBreakCount) {
                return interaction.followUp({
                    content: localize('staff-management-system', 'err-brk-max-count', { max: config.maxBreakCount }),
                    flags: MessageFlags.Ephemeral
                });
            }
            const totalBreakSec = parseInt(activeShift.totalBreakSeconds, 10) || 0;
            if (config.maxTotalBreakDuration > 0 && totalBreakSec >= config.maxTotalBreakDuration * 60) {
                return interaction.followUp({
                    content: localize('staff-management-system', 'err-brk-max-total', { max: config.maxTotalBreakDuration }),
                    flags: MessageFlags.Ephemeral
                });
            }
            const workedSec = computeNetWorkedSeconds(activeShift, profile, now);
            if (config.minDutyTimeBeforeBreak > 0 && workedSec < config.minDutyTimeBeforeBreak * 60) {
                const waitMs = config.minDutyTimeBeforeBreak * 60 * 1000 - workedSec * 1000;
                return interaction.followUp({
                    content: localize('staff-management-system', 'err-brk-min-duty', {
                        min: config.minDutyTimeBeforeBreak,
                        at: dateToDiscordTimestamp(new Date(now.getTime() + waitMs), 'R')
                    }),
                    flags: MessageFlags.Ephemeral
                });
            }
            const lastEndMs = getLastBreakEndMs(activeShift);
            if (config.breakCooldown > 0 && lastEndMs && (now.getTime() - lastEndMs) < config.breakCooldown * 60 * 1000) {
                const allowedAt = new Date(lastEndMs + config.breakCooldown * 60 * 1000);
                return interaction.followUp({
                    content: localize('staff-management-system', 'err-brk-cooldown', {
                        at: dateToDiscordTimestamp(allowedAt, 'R')
                    }),
                    flags: MessageFlags.Ephemeral
                });
            }
        }

        if (nowOnBreak) {
            const breakCount = (activeShift.breakCount || 0) + 1;
            await activeShift.update({ breakCount });
            activeShift.breakCount = breakCount;
        } else {
            if (profile.breakStartTime) await applyBreakElapsedToShift(activeShift, profile.breakStartTime, now);
            cancelBreakTimers(activeShift.id);
        }

        const elapsedSeconds = computeNetWorkedSeconds(activeShift, { onBreak: false, breakStartTime: null }, now);
        const breakStartTime = nowOnBreak ? now : null;
        await Profile.update({
            onBreak: nowOnBreak,
            breakStartTime
        }, {
            where: nowOnBreak ? { userId, onDuty: true } : { userId, onDuty: true, onBreak: true }
        });

        if (nowOnBreak) {
            scheduleBreakTimers(client, activeShift, breakStartTime);
        }

        await logShiftChange(client, nowOnBreak ? 'break' : 'resume', {
            userId,
            targetUser: interaction.user,
            shiftType,
            startTime: activeShift.startTime,
            breakCount: activeShift.breakCount || 0,
            elapsedSeconds
        });

        scheduleLiveBoardUpdate(client, 'DUTY_PANEL');

        const payload = await buildDutyManagePayload(client, userId, shiftType);
        return interaction.editReply(payload);
    });
}

async function handleDutyEndButton(client, interaction) {
    const userId = interaction.customId.split('_')[2];
    if (interaction.user.id !== userId) return interaction.editReply({
        content: localize('staff-management-system', 'err-not-yours'),
        flags: MessageFlags.Ephemeral
    });
    if (isDutyWipeInProgress(client)) {
        return interaction.followUp({
            content: localize('staff-management-system', 'err-duty-wipe-in-progress'),
            flags: MessageFlags.Ephemeral
        });
    }

    return runWithUserLock(userId, async () => {
        if (isDutyWipeInProgress(client)) {
            return interaction.followUp({
                content: localize('staff-management-system', 'err-duty-wipe-in-progress'),
                flags: MessageFlags.Ephemeral
            });
        }
        const config = getConfig(client, 'shifts') || {};
        const Profile = client.models['staff-management-system']['StaffProfile'];
        const Shift = client.models['staff-management-system']['StaffShift'];

        const profile = await Profile.findByPk(userId);
        if (!profile?.onDuty) return interaction.followUp({
            content: localize('staff-management-system', 'err-not-on'),
            flags: MessageFlags.Ephemeral
        });

        const activeShifts = await Shift.findAll({ where: { userId, endTime: null } });
        const shiftType = activeShifts.length > 0 ? activeShifts[0].type : 'Staff';
        let discardedForMinimum = false;
        let endedShiftForDisplay = null;

        for (let i = 0; i < activeShifts.length; i++) {
            const activeShift = activeShifts[i];
            const freshProfile = i === 0 ? profile : await Profile.findByPk(userId);
            const res = await finalizeActiveShift(client, activeShift, freshProfile, {
                endReason: 'MANUAL',
                enforceMinDuration: true,
                guild: interaction.guild,
                targetUser: interaction.user
            });
            if (res.discarded) discardedForMinimum = true;
            else if (res.shift) endedShiftForDisplay = res.shift;
        }

        if (activeShifts.length === 0) {
            await Profile.update({ onDuty: false, onBreak: false, breakStartTime: null }, { where: { userId } });
        }

        const payload = await buildDutyManagePayload(client, userId, shiftType, endedShiftForDisplay);
        await interaction.editReply(payload);

        if (discardedForMinimum) {
            await interaction.followUp({
                content: localize('staff-management-system', 'err-shift-too-short', {
                    min: config.minShiftDuration
                }),
                flags: MessageFlags.Ephemeral
            });
        }
    });
}

async function handleDutyHistPageButton(client, interaction) {
    const parts = interaction.customId.split('_');
    const userId = parts[2];
    const page = Math.max(1, parseInt(parts[3], 10) || 1);
    const shiftType = parts.slice(4).join('_') || 'Staff';

    if (!canViewRecordsOf(interaction, { id: userId }, client)) return interaction.followUp({
        content: localize('staff-management-system', 'err-hist-oth'),
        flags: MessageFlags.Ephemeral
    });

    const payload = await buildShiftHistoryPayload(client, userId, page, shiftType);
    if (payload.content) return interaction.followUp({
        ...payload,
        flags: MessageFlags.Ephemeral
    });

    const isOnHistEmbed = interaction.message?.embeds?.[0]?.title?.startsWith(localize('staff-management-system', 'duty-hi-title', { type: '' }).replace(' - ', ''));
    if (isOnHistEmbed) {
        return interaction.editReply(payload);
    } else {
        return interaction.followUp({
            ...payload,
            flags: MessageFlags.Ephemeral
        });
    }
}

async function handleDutyLbPageButton(client, interaction) {
    const parts = interaction.customId.split('_');
    const page = Math.max(1, parseInt(parts[2], 10) || 1);
    const shiftType = parts.slice(3).join('_') || 'Staff';

    const payload = await buildLeaderboardPayload(client, page, shiftType);
    if (payload.content) return interaction.editReply({ ...payload, flags: MessageFlags.Ephemeral });
    return interaction.editReply(payload);
}

// ----- Admin handler -----
async function handleDutyAdminForceEnd(client, interaction) {
    const permCheck = checkDutyAdminPermission(client, interaction);
    if (permCheck) return permCheck;

    const targetUserId = interaction.customId.split('_')[2];
    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'DUTY_ADMIN_ADJUST',
        targetId: targetUserId,
        summary: `Force-ended active shift(s) for <@${targetUserId}>`
    });
    if (!arCheck.allowed) {
        return interaction.editReply(buildV2NoticePayload('RED', null, arCheck.message));
    }

    await runWithUserLock(targetUserId, async () => {
        const Profile = client.models['staff-management-system']['StaffProfile'];
        const Shift = client.models['staff-management-system']['StaffShift'];
        const [profile, activeShifts] = await Promise.all([
            Profile.findByPk(targetUserId),
            Shift.findAll({ where: { userId: targetUserId, endTime: null } })
        ]);
        for (let i = 0; i < activeShifts.length; i++) {
            const activeShift = activeShifts[i];
            const freshProfile = i === 0 ? profile : await Profile.findByPk(targetUserId);
            await finalizeActiveShift(client, activeShift, freshProfile, {
                endReason: 'FORCE_END',
                enforceMinDuration: false,
                guild: interaction.guild,
                executorId: interaction.user.id
            });
        }
        if (activeShifts.length === 0) {
            await Profile.update({ onDuty: false, onBreak: false, breakStartTime: null }, { where: { userId: targetUserId } });
        }
    });

    const targetMember = await fetchMember(interaction.guild, targetUserId);
    if (!targetMember) {
        return interaction.editReply(buildV2NoticePayload(
            'ORANGE',
            null,
            localize('staff-management-system', 'duty-admin-target-left')
        ));
    }

    const payload = await buildDutyAdminPayload(client, targetMember, interaction.member);
    return interaction.editReply(payload);
}

async function handleDutyAdminVoidActive(client, interaction) {
    const permCheck = checkDutyAdminPermission(client, interaction);
    if (permCheck) return permCheck;

    const targetUserId = interaction.customId.split('_')[2];
    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'DUTY_ADMIN_ADJUST',
        targetId: targetUserId,
        summary: `Voided active shift(s) for <@${targetUserId}>`
    });
    if (!arCheck.allowed) {
        return interaction.editReply(buildV2NoticePayload('RED', null, arCheck.message));
    }

    const config = getConfig(client, 'shifts');
    const Profile = client.models['staff-management-system']['StaffProfile'];
    const Shift = client.models['staff-management-system']['StaffShift'];

    const shiftForLog = await runWithUserLock(targetUserId, async () => {
        const activeShifts = await Shift.findAll({
            where: {
                userId: targetUserId,
                endTime: null
            },
            order: [['startTime', 'DESC']]
        });
        const firstShift = activeShifts.length > 0 ? activeShifts[0] : null;
        const cleanupTasks = [
            ...activeShifts.map(s => s.destroy()),
            Profile.update({ onDuty: false, onBreak: false, breakStartTime: null }, { where: { userId: targetUserId } })
        ];
        for (const activeShift of activeShifts) {
            if (activeShift.id) {
                cancelShiftTimers(activeShift.id);
                cleanupTasks.push(deleteDutyMeta(client, getCheckinAnchorKey(activeShift.id)));
            }
        }
        await Promise.all(cleanupTasks);
        return firstShift;
    });

    const targetMember = await fetchMember(interaction.guild, targetUserId);
    if (config.onDutyRole && targetMember) {
        await targetMember.roles.remove(config.onDutyRole).catch(e => logRoleError(client, 'remove', targetUserId, e));
    }

    client.logger?.info?.(localize('staff-management-system', 'log-void-active', {
        target: targetUserId,
        admin: interaction.user.tag || interaction.user.id
    }));

    if (shiftForLog) {
        await logShiftChange(client, 'void', {
            userId: targetUserId,
            shiftType: shiftForLog.type || 'Staff',
            startTime: shiftForLog.startTime,
            breakCount: shiftForLog.breakCount || 0,
            executorId: interaction.user.id
        });
    }

    scheduleLiveBoardUpdate(client, 'DUTY_PANEL');

    if (!targetMember) {
        return interaction.editReply(buildV2NoticePayload(
            'ORANGE',
            null,
            localize('staff-management-system', 'duty-admin-target-left')
        ));
    }

    const payload = await buildDutyAdminPayload(client, targetMember, interaction.member);
    return interaction.editReply(payload);
}

async function handleDutyAdminVoidAll(client, interaction) {
    const permCheck = checkServerPanelPermission(client, interaction);
    if (permCheck) return permCheck;

    const targetUserId = interaction.customId.split('_')[2];
    if (targetUserId === interaction.user.id) {
        return replyOrEdit(interaction, {
            content: localize('staff-management-system', 'err-self-action'),
            flags: MessageFlags.Ephemeral
        });
    }
    return interaction.showModal(buildPhraseModal(`duty-mgmt_admin-voidall-submit_${targetUserId}`, 'mod-v-all-title'));
}

async function handleDutyAdminVoidAllSubmit(client, interaction) {
    const permCheck = checkServerPanelPermission(client, interaction);
    if (permCheck) return permCheck;

    const targetUserId = interaction.customId.split('_')[2];
    if (targetUserId === interaction.user.id) {
        return replyOrEdit(interaction, {
            content: localize('staff-management-system', 'err-self-action'),
            flags: MessageFlags.Ephemeral
        });
    }
    if (!isValidConfirmPhrase(interaction.fields.getTextInputValue('confirm'))) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-conf-fail'),
            flags: MessageFlags.Ephemeral
        });
    }

    await ensureDeferred(interaction);

    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'DUTY_ADMIN_ADJUST',
        targetId: targetUserId,
        summary: `Voided all shifts for <@${targetUserId}>`
    });
    if (!arCheck.allowed) {
        return replyOrEdit(interaction, { content: arCheck.message, flags: MessageFlags.Ephemeral });
    }

    const config = getConfig(client, 'shifts');
    const Profile = client.models['staff-management-system']['StaffProfile'];
    const Shift = client.models['staff-management-system']['StaffShift'];

    await runWithUserLock(targetUserId, async () => {
        const activeShifts = await Shift.findAll({ where: { userId: targetUserId, endTime: null } });
        const tasks = [
            Shift.destroy({ where: { userId: targetUserId } }),
            Profile.update({ onDuty: false, onBreak: false, breakStartTime: null }, { where: { userId: targetUserId } })
        ];
        for (const s of activeShifts) {
            if (s.id) {
                cancelShiftTimers(s.id);
                tasks.push(deleteDutyMeta(client, getCheckinAnchorKey(s.id)));
            }
        }
        await Promise.all(tasks);
    });

    if (config.onDutyRole) {
        const member = await fetchMember(interaction.guild, targetUserId);
        if (member) await member.roles.remove(config.onDutyRole).catch(e => logRoleError(client, 'remove', targetUserId, e));
    }

    scheduleLiveBoardUpdate(client, 'DUTY_PANEL');
    scheduleLiveBoardUpdate(client, 'DUTY_LEADERBOARD');

    client.logger.info(localize('staff-management-system', 'log-void-all', {
        target: targetUserId,
        admin: interaction.user.tag || interaction.user.id
    }));

    return replyOrEdit(interaction, {
        content: localize('staff-management-system', 'succ-v-all', {user: targetUserId}),
        flags: MessageFlags.Ephemeral
    });
}

async function handleDutyAdminAddTimeButton(client, interaction) {
    const permCheck = checkDutyAdminPermission(client, interaction);
    if (permCheck) return permCheck;

    const targetUserId = interaction.customId.split('_')[2];
    if (targetUserId === interaction.user.id) {
        return replyOrEdit(interaction, {
            content: localize('staff-management-system', 'err-self-action'),
            flags: MessageFlags.Ephemeral
        });
    }
    const config = getConfig(client, 'shifts');
    const dutyTypes = config.dutyTypes && config.dutyTypes.length > 0
        ? config.dutyTypes
        : ['Staff'];

    const modal = new ModalBuilder()
        .setCustomId(`duty-mgmt_admin-addtime-submit_${targetUserId}`)
        .setTitle(localize('staff-management-system', 'mod-add-t'));
    modal.addComponents(
        new ActionRowBuilder()
            .addComponents(
                new TextInputBuilder()
                    .setCustomId('minutes')
                    .setLabel(localize('staff-management-system', 'mod-add-min'))
                    .setStyle(TextInputStyle.Short)
                    .setPlaceholder('e.g. 60')
                    .setRequired(true)
            ),
        new ActionRowBuilder()
            .addComponents(
                new TextInputBuilder()
                    .setCustomId('type')
                    .setLabel(localize('staff-management-system', 'mod-add-type'))
                    .setStyle(TextInputStyle.Short)
                    .setPlaceholder(localize('staff-management-system', 'ph-sel-type'))
                    .setValue(dutyTypes[0])
                    .setRequired(true)
            )
    );
    return interaction.showModal(modal);
}

async function handleDutyAdminAddTimeSubmit(client, interaction) {
    const permCheck = checkDutyAdminPermission(client, interaction);
    if (permCheck) return permCheck;

    const targetUserId = interaction.customId.split('_')[2];
    if (targetUserId === interaction.user.id) {
        return replyOrEdit(interaction, {
            content: localize('staff-management-system', 'err-self-action'),
            flags: MessageFlags.Ephemeral
        });
    }
    const minutesRaw = String(interaction.fields.getTextInputValue('minutes') || '').trim();
    const shiftType = String(interaction.fields.getTextInputValue('type') || '').trim();

    const maxMinutes = 10080;
    const minutes = /^\d+$/.test(minutesRaw) ? parseInt(minutesRaw, 10) : NaN;

    if (isNaN(minutes) || minutes <= 0 || minutes > maxMinutes) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-inv-min'),
            flags: MessageFlags.Ephemeral
        });
    }

    const config = getConfig(client, 'shifts');
    const dutyTypes = config.dutyTypes && config.dutyTypes.length > 0
        ? config.dutyTypes
        : ['Staff'];

    if (!dutyTypes.includes(shiftType)) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-inv-type', {
                types: dutyTypes.join(', ')
            }),
            flags: MessageFlags.Ephemeral
        });
    }

    await ensureDeferred(interaction);

    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'DUTY_ADMIN_ADJUST',
        targetId: targetUserId,
        summary: `Added ${minutes}m of ${shiftType} duty time to <@${targetUserId}>`
    });
    if (!arCheck.allowed) {
        return replyOrEdit(interaction, { content: arCheck.message, flags: MessageFlags.Ephemeral });
    }

    const Shift = client.models['staff-management-system']['StaffShift'];

    const durationSeconds = minutes * 60;
    const endTime = new Date();
    const startTime = new Date(endTime.getTime() - (durationSeconds * 1000));

    await Shift.create({
        userId: targetUserId,
        startTime: startTime,
        endTime: endTime,
        duration: durationSeconds,
        type: shiftType
    });

    scheduleLiveBoardUpdate(client, 'DUTY_LEADERBOARD');

    client.logger.info(localize('staff-management-system', 'log-add-time', {
        admin: interaction.user.tag,
        min: minutes,
        type: shiftType,
        target: targetUserId
    }));

    const targetMember = await fetchMember(interaction.guild, targetUserId);
    if (!targetMember) {
        return replyOrEdit(interaction, {
            content: localize('staff-management-system', 'duty-admin-target-left'),
            flags: MessageFlags.Ephemeral
        });
    }

    const payload = await buildDutyAdminPayload(client, targetMember, interaction.member);
    return replyOrEdit(interaction, {
        ...payload,
        flags: MessageFlags.Ephemeral | (payload.flags || 0)
    });
}

// ----- Dropdown handler -----
async function handleDutyDropdown(client, interaction, action, selectedType) {
    const config = getConfig(client, 'shifts') || {};
    if (!config.enableShifts) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-sh-dis'), components: [] });
    }
    const dutyTypes = config.dutyTypes && config.dutyTypes.length > 0 ? config.dutyTypes : ['Staff'];
    const allowedTypes = (action === 'leaderboard' || action === 'time') ? ['All', ...dutyTypes] : dutyTypes;
    if (!allowedTypes.includes(selectedType)) {
        return interaction.editReply({
            content: localize('staff-management-system', 'err-inv-type', { types: allowedTypes.join(', ') }),
            components: []
        });
    }

    if (action === 'manage') {
        const Profile = client.models['staff-management-system']['StaffProfile'];
        const profile = await Profile.findByPk(interaction.user.id);
        if (!profile?.onDuty && !checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'staff')) {
            return interaction.editReply({ content: localize('staff-management-system', 'err-gen-no-perm'), components: [] });
        }
        const payload = await buildDutyManagePayload(client, interaction.user.id, selectedType);
        return interaction.editReply({ content: '', ...payload });
    }
    if (action === 'leaderboard') {
        const payload = await buildLeaderboardPayload(client, 1, selectedType);
        return interaction.editReply({ content: '', ...payload });
    }
    if (action === 'time') {
        const payload = await buildDutyTimePayload(client, interaction, selectedType);
        return interaction.editReply({ content: '', ...payload });
    }
}

async function handleCommonDutyCommand(i, action) {
    const config = getConfig(i.client, 'shifts');
    if (!config || !config.enableShifts) return i.editReply({ content: localize('staff-management-system', 'err-sh-dis') });

    const dutyTypes = config.dutyTypes && config.dutyTypes.length > 0 ? config.dutyTypes : ['Staff'];
    let shiftType = i.options.getString('type');

    const allowedTypes = (action === 'leaderboard' || action === 'time') ? ['All', ...dutyTypes] : dutyTypes;

    if (action === 'manage') {
        const Profile = i.client.models['staff-management-system']['StaffProfile'];
        const Shift = i.client.models['staff-management-system']['StaffShift'];
        const profile = await Profile.findByPk(i.user.id);
        if (!profile?.onDuty && !checkStaffPermissions(i.member, getConfig(i.client, 'configuration'), 'staff')) {
            return i.editReply({ content: localize('staff-management-system', 'err-gen-no-perm') });
        }
        if (profile?.onDuty) {
            const activeShift = await Shift.findOne({ where: { userId: i.user.id, endTime: null } });
            shiftType = activeShift?.type || dutyTypes[0];
        }
    }

    if (!shiftType) {
        if (dutyTypes.length === 1 && action === 'manage') {
            shiftType = dutyTypes[0];
        } else if (dutyTypes.length === 1 && (action === 'leaderboard' || action === 'time')) {
            shiftType = 'All';
        } else {
            const selectMenu = new StringSelectMenuBuilder()
                .setCustomId(`duty-mgmt_dropdown_${action}`)
                .setPlaceholder(localize('staff-management-system', 'ph-sel-type'));

            selectMenu.addOptions(buildDutyTypeOptions(allowedTypes));
            const row = new ActionRowBuilder().addComponents(selectMenu);
            return i.editReply({ content: localize('staff-management-system', 'msg-sel-type'), components: [row.toJSON()] });
        }
    } else if (!allowedTypes.includes(shiftType)) {
        return i.editReply({ content: localize('staff-management-system', 'err-inv-type', { types: allowedTypes.join(', ') }) });
    }

    if (action === 'manage') {
        const payload = await buildDutyManagePayload(i.client, i.user.id, shiftType);
        await i.editReply(payload);
    } else if (action === 'leaderboard') {
        const payload = await buildLeaderboardPayload(i.client, 1, shiftType);
        await i.editReply(payload);
    } else if (action === 'time') {
        const payload = await buildDutyTimePayload(i.client, i, shiftType);
        await i.editReply(payload);
    }
}


async function buildActiveShiftsPayload(client) {
    const config = getConfig(client, 'shifts');
    if (!config || !config.enableShifts) return { content: localize('staff-management-system', 'err-sh-dis') };

    const Shift = client.models['staff-management-system']['StaffShift'];
    const Profile = client.models['staff-management-system']['StaffProfile'];
    const activeShifts = await Shift.findAll({
        where: { endTime: null },
        order: [['startTime', 'ASC']]
    });

    if (activeShifts.length === 0) return { content: localize('staff-management-system', 'info-no-act-sh') };

    const profiles = await Profile.findAll({
        where: {
            userId: activeShifts.map(shift => shift.userId)
        }
    });
    const profileMap = new Map(profiles.map(profile => [profile.userId, profile]));

    const dutyTypes = config.dutyTypes && config.dutyTypes.length > 0
        ? config.dutyTypes
        : ['Staff'];

    const grouped = {};
    for (const shift of activeShifts) {
        const type = shift.type || dutyTypes[0];
        if (!grouped[type]) grouped[type] = [];
        grouped[type].push(shift);
    }

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'duty-act-title'))
        .setColor('Green')
        .setDescription(localize('staff-management-system', 'duty-act-desc', {
            count: activeShifts.length
        }))
    );

    let fieldCount = 0;
    let totalChars = (embed.data.title?.length || 0) + (embed.data.description?.length || 0);
    const pushBoundedFields = (fields) => {
        for (const f of fields) {
            if (fieldCount >= 24) return;
            const name = String(f.name || '\u200b').slice(0, 256);
            const value = String(f.value || '\u200b').slice(0, 1024);
            if (totalChars + name.length + value.length > 5500) return;
            embed.addFields({ ...f, name, value });
            fieldCount++;
            totalChars += name.length + value.length;
        }
    };

    let index = 1;
    for (const type of dutyTypes) {
        if (grouped[type]) {
            const lines = [];
            for (const shift of grouped[type]) {
                const profile = profileMap.get(shift.userId);
                const isOnBreak = profile?.onBreak && profile?.breakStartTime;
                const elapsed = computeNetWorkedSeconds(shift, profile);
                const breakSuffix = isOnBreak
                    ? ` (${localize('staff-management-system', 'stat-brk')})`
                    : '';

                lines.push(`${index}. **<@${shift.userId}>** • ${formatDuration(elapsed)}${breakSuffix}`);
                index++;
            }
            pushBoundedFields(chunkFieldLines(`${type} (${grouped[type].length})`, lines));
            delete grouped[type];
        }
    }
    for (const [type, shifts] of Object.entries(grouped)) {
        const lines = [];
        for (const shift of shifts) {
            const profile = profileMap.get(shift.userId);
            const isOnBreak = profile?.onBreak && profile?.breakStartTime;
            const elapsed = computeNetWorkedSeconds(shift, profile);
            const breakSuffix = isOnBreak
                ? ` (${localize('staff-management-system', 'stat-brk')})`
                : '';

            lines.push(`${index}. **<@${shift.userId}>** • ${formatDuration(elapsed)}${breakSuffix}`);
            index++;
        }

        pushBoundedFields(chunkFieldLines(`${type} (${shifts.length}) [Legacy]`, lines));
    }

    return {
        embeds: [embed.toJSON()]
    };
}

// ----- Shared shift finalization & timers -----
async function finalizeActiveShift(client, activeShift, profile = null, opts = {}) {
    const config = getConfig(client, 'shifts') || {};
    const Profile = client.models['staff-management-system']['StaffProfile'];
    const ShiftModel = client.models['staff-management-system']['StaffShift'];
    const endReason = opts.endReason || 'MANUAL';
    const enforceMinDuration = Boolean(opts.enforceMinDuration);
    const countTowardTime = opts.countTowardTime !== false;
    const now = opts.now || new Date();
    const guild = opts.guild || client.guilds?.cache?.get?.(client.guildID) || null;

    if (activeShift.endTime) {
        return { discarded: false, alreadyEnded: true, countTowardTime, shift: activeShift, durationSeconds: parseInt(activeShift.duration, 10) || 0 };
    }
    if (activeShift.id) cancelShiftTimers(activeShift.id);

    const activeProfile = profile || await Profile.findByPk(activeShift.userId);
    if (activeProfile?.onBreak && activeProfile?.breakStartTime) {
        await applyBreakElapsedToShift(activeShift, activeProfile.breakStartTime, now);
    }

    const durationSeconds = computeNetWorkedSeconds(
        activeShift,
        { onBreak: false, breakStartTime: null },
        now
    );

    const minShiftMinutes = Number(config.minShiftDuration) || 0;
    if (enforceMinDuration && minShiftMinutes > 0 && durationSeconds < minShiftMinutes * 60) {
        const cleanupTasks = [
            activeShift.destroy(),
            Profile.update(
                { onDuty: false, onBreak: false, breakStartTime: null },
                { where: { userId: activeShift.userId } }
            )
        ];
        if (activeShift.id) cleanupTasks.push(deleteDutyMeta(client, getCheckinAnchorKey(activeShift.id)));
        await Promise.all(cleanupTasks);
        if (config.onDutyRole && guild) {
            const member = await fetchMember(guild, activeShift.userId);
            if (member) await member.roles.remove(config.onDutyRole).catch(e => logRoleError(client, 'remove', activeShift.userId, e));
        }
        scheduleLiveBoardUpdate(client, 'DUTY_PANEL');
        return { discarded: true, countTowardTime: true, shift: null, durationSeconds };
    }

    if (!countTowardTime) {
        const voidTasks = [
            activeShift.destroy(),
            Profile.update(
                { onDuty: false, onBreak: false, breakStartTime: null },
                { where: { userId: activeShift.userId } }
            ),
            fetchMember(guild, activeShift.userId)
        ];
        if (activeShift.id) voidTasks.push(deleteDutyMeta(client, getCheckinAnchorKey(activeShift.id)));
        const [, , member] = await Promise.all(voidTasks);
        const sideTasks = [
            logShiftChange(client, 'void', {
                userId: activeShift.userId,
                targetUser: opts.targetUser || member?.user,
                shiftType: activeShift.type || 'Staff',
                startTime: activeShift.startTime,
                breakCount: activeShift.breakCount || 0,
                executorId: opts.executorId || client.user?.id || activeShift.userId
            })
        ];
        if (member) {
            if (config.onDutyRole) {
                sideTasks.push(member.roles.remove(config.onDutyRole).catch(e => logRoleError(client, 'remove', activeShift.userId, e)));
            }
            if (member.user) {
                sideTasks.push(member.user.send({
                    content: localize('staff-management-system', 'dm-auto-end-discarded', {
                        type: activeShift.type || 'Staff',
                        reason: formatEndReasonLabel(endReason)
                    })
                }).catch(e => client.logger?.warn?.(localize('staff-management-system', 'log-duty-dm-fail', {
                    user: member.user.tag || activeShift.userId,
                    error: e.message
                }))));
            }
        }
        await Promise.all(sideTasks);
        scheduleLiveBoardUpdate(client, 'DUTY_PANEL');
        return { discarded: true, countTowardTime: false, shift: null, durationSeconds };
    }

    let claimedShift = false;
    if (activeShift.id && typeof ShiftModel?.update === 'function') {
        const res = await ShiftModel.update(
            { endTime: now, duration: durationSeconds, endReason },
            { where: { id: activeShift.id, endTime: null } }
        );
        if (Array.isArray(res) && res[0] === 0) {
            return { discarded: false, alreadyEnded: true, countTowardTime: true, shift: null, durationSeconds };
        }
        claimedShift = true;
    }

    const endTasks = [
        claimedShift ? Promise.resolve() : activeShift.update({ endTime: now, duration: durationSeconds, endReason }),
        Profile.update(
            { onDuty: false, onBreak: false, breakStartTime: null },
            { where: { userId: activeShift.userId } }
        ),
        fetchMember(guild, activeShift.userId)
    ];
    if (activeShift.id) endTasks.push(deleteDutyMeta(client, getCheckinAnchorKey(activeShift.id)));
    const [, , member] = await Promise.all(endTasks);
    activeShift.endTime = now;
    activeShift.duration = durationSeconds;
    activeShift.endReason = endReason;

    const sideTasks = [
        logShiftChange(client, 'end', {
            userId: activeShift.userId,
            targetUser: opts.targetUser || member?.user,
            shiftType: activeShift.type || 'Staff',
            startTime: activeShift.startTime,
            endTime: now,
            breakCount: activeShift.breakCount || 0,
            durationSeconds,
            executorId: opts.executorId || null
        })
    ];
    if (member) {
        if (config.onDutyRole) {
            sideTasks.push(member.roles.remove(config.onDutyRole).catch(e => logRoleError(client, 'remove', activeShift.userId, e)));
        }
        if (!opts.skipDm) {
            sideTasks.push(sendShiftEndDm(client, member, activeShift));
        }
    }
    await Promise.all(sideTasks);

    scheduleLiveBoardUpdate(client, 'DUTY_PANEL');
    scheduleLiveBoardUpdate(client, 'DUTY_LEADERBOARD');

    return { discarded: false, countTowardTime: true, shift: activeShift, durationSeconds };
}

async function sendAutoEndCheckinDm(client, shift, autoEndAt) {
    if (!shift?.id) return;
    const liveConfig = getConfig(client, 'shifts') || {};
    if (!liveConfig.enableShifts || !(Number(liveConfig.autoEndShiftHours) > 0)) return;
    const Shift = client.models['staff-management-system']['StaffShift'];
    const fresh = await Shift.findByPk(shift.id);
    if (!fresh || fresh.endTime || fresh.autoEndCheckSent) return;

    const [, user] = await Promise.all([
        fresh.update({ autoEndCheckSent: true }),
        fetchUser(client, fresh.userId)
    ]);
    if (!user) return;

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'duty-checkin-title'))
        .setColor('Yellow')
        .setDescription(localize('staff-management-system', 'duty-checkin-desc', {
            type: fresh.type || 'Staff',
            at: dateToDiscordTimestamp(autoEndAt, 'R')
        }))
    );
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`duty-mgmt_checkin_${fresh.id}`)
            .setLabel(localize('staff-management-system', 'btn-still-on-duty'))
            .setStyle(ButtonStyle.Success)
            .setEmoji('✅')
    );

    await user.send({ embeds: [embed.toJSON()], components: [row.toJSON()] }).catch(e => {
        client.logger?.warn?.(localize('staff-management-system', 'log-duty-dm-fail', {
            user: user.tag || fresh.userId,
            error: e.message
        }));
    });
}

async function handleAutoEndShift(client, shiftId, autoEndAt = null) {
    const Shift = client.models['staff-management-system']['StaffShift'];
    const Profile = client.models['staff-management-system']['StaffProfile'];
    const config = getConfig(client, 'shifts') || {};
    if (!config.enableShifts || !(Number(config.autoEndShiftHours) > 0)) return;

    const shiftPeek = await Shift.findByPk(shiftId);
    if (!shiftPeek || shiftPeek.endTime) return;

    await runWithUserLock(shiftPeek.userId, async () => {
        const freshConfig = getConfig(client, 'shifts') || {};
        if (!freshConfig.enableShifts || !(Number(freshConfig.autoEndShiftHours) > 0)) return;
        const shift = await Shift.findByPk(shiftId);
        if (!shift || shift.endTime) return;

        const profile = await Profile.findByPk(shift.userId);
        const nowMs = Date.now();
        const targetEndMs = autoEndAt ? new Date(autoEndAt).getTime() : NaN;
        const endDate = Number.isFinite(targetEndMs) ? new Date(Math.min(targetEndMs, nowMs)) : new Date(nowMs);
        await finalizeActiveShift(client, shift, profile, {
            endReason: 'AUTO_MAX_DURATION',
            enforceMinDuration: false,
            countTowardTime: freshConfig.autoEndCountsTowardTime !== false,
            now: endDate
        });
    });
}

function scheduleShiftTimers(client, shift, anchorTime = null) {
    if (!shift?.id || shift.endTime) return null;
    cancelShiftTimers(shift.id);

    const config = getConfig(client, 'shifts') || {};
    const autoEndHours = Number(config.autoEndShiftHours) || 0;
    if (autoEndHours <= 0) return null;

    const anchorMs = new Date(anchorTime || shift.startTime).getTime();
    if (!Number.isFinite(anchorMs)) return null;

    const autoEndAt = new Date(anchorMs + autoEndHours * 60 * 60 * 1000);
    const nowMs = Date.now();

    if (autoEndAt.getTime() <= nowMs) {
        return handleAutoEndShift(client, shift.id, autoEndAt).catch(e => {
            client.logger?.error?.(localize('staff-management-system', 'log-duty-autoend-fail', { id: shift.id, error: e.message }));
        });
    }

    schedule.scheduleJob(getShiftJobName('autoend', shift.id), autoEndAt, async () => {
        try {
            await handleAutoEndShift(client, shift.id, autoEndAt);
        } catch (e) {
            client.logger?.error?.(localize('staff-management-system', 'log-duty-autoend-fail', { id: shift.id, error: e.message }));
        }
    });

    if (!shift.autoEndCheckSent) {
        const checkInAt = new Date(autoEndAt.getTime() - 15 * 60 * 1000);
        if (checkInAt.getTime() <= nowMs) {
            sendAutoEndCheckinDm(client, shift, autoEndAt).catch(e => {
                client.logger?.error?.(localize('staff-management-system', 'log-duty-checkin-fail', { id: shift.id, error: e.message }));
            });
        } else {
            schedule.scheduleJob(getShiftJobName('checkin', shift.id), checkInAt, async () => {
                try {
                    await sendAutoEndCheckinDm(client, shift, autoEndAt);
                } catch (e) {
                    client.logger?.error?.(localize('staff-management-system', 'log-duty-checkin-fail', { id: shift.id, error: e.message }));
                }
            });
        }
    }
    return null;
}

async function handleBreakLimitReached(client, shiftId) {
    const Shift = client.models['staff-management-system']['StaffShift'];
    const Profile = client.models['staff-management-system']['StaffProfile'];
    const config = getConfig(client, 'shifts') || {};
    if (!config.enableShifts || config.enableBreaks === false) return;

    const shiftPeek = await Shift.findByPk(shiftId);
    if (!shiftPeek || shiftPeek.endTime) return;

    await runWithUserLock(shiftPeek.userId, async () => {
        const freshConfig = getConfig(client, 'shifts') || {};
        if (!freshConfig.enableShifts || freshConfig.enableBreaks === false) return;

        const shift = await Shift.findByPk(shiftId);
        if (!shift || shift.endTime) return;
        const profile = await Profile.findByPk(shift.userId);
        if (!profile?.onDuty || !profile?.onBreak) return;

        if (freshConfig.maxBreakAction === 'Auto-end shift') {
            await finalizeActiveShift(client, shift, profile, {
                endReason: 'AUTO_MAX_BREAK',
                enforceMinDuration: false
            });
            return;
        }

        const now = new Date();
        const updRes = await Profile.update(
            { onBreak: false, breakStartTime: null },
            { where: { userId: shift.userId, onBreak: true, breakStartTime: profile.breakStartTime } }
        );
        if (Array.isArray(updRes) && updRes[0] === 0) return;

        if (profile.breakStartTime) {
            await applyBreakElapsedToShift(shift, profile.breakStartTime, now);
        }
        const user = await fetchUser(client, shift.userId);

        const elapsedSeconds = computeNetWorkedSeconds(shift, { onBreak: false, breakStartTime: null }, now);
        await Promise.all([
            user
                ? user.send({
                    content: localize('staff-management-system', 'dm-brk-auto-resume', {
                        type: shift.type || 'Staff'
                    })
                }).catch(e => client.logger?.warn?.(localize('staff-management-system', 'log-duty-dm-fail', {
                    user: user.tag || shift.userId,
                    error: e.message
                })))
                : Promise.resolve(),
            logShiftChange(client, 'resume', {
                userId: shift.userId,
                targetUser: user,
                shiftType: shift.type || 'Staff',
                startTime: shift.startTime,
                breakCount: shift.breakCount || 0,
                elapsedSeconds
            })
        ]);

        scheduleLiveBoardUpdate(client, 'DUTY_PANEL');
    });
}

function scheduleBreakTimers(client, shift, breakStartTime) {
    if (!shift?.id || !breakStartTime) return;
    cancelBreakTimers(shift.id);

    const config = getConfig(client, 'shifts') || {};
    if (config.enableBreaks === false) return;

    const singleLimitMs = config.maxBreakDuration > 0
        ? config.maxBreakDuration * 60 * 1000
        : Infinity;
    const totalUsedMs = (parseInt(shift.totalBreakSeconds, 10) || 0) * 1000;
    const totalRemainingMs = config.maxTotalBreakDuration > 0
        ? Math.max(0, config.maxTotalBreakDuration * 60 * 1000 - totalUsedMs)
        : Infinity;

    const limitMs = Math.min(singleLimitMs, totalRemainingMs);
    if (!Number.isFinite(limitMs)) return;

    const endBreakAt = new Date(new Date(breakStartTime).getTime() + limitMs);
    const nowMs = Date.now();

    if (endBreakAt.getTime() <= nowMs) {
        handleBreakLimitReached(client, shift.id).catch(e => {
            client.logger?.error?.(localize('staff-management-system', 'log-duty-brk-limit-fail', { id: shift.id, error: e.message }));
        });
        return;
    }

    schedule.scheduleJob(getShiftJobName('brkend', shift.id), endBreakAt, async () => {
        try {
            await handleBreakLimitReached(client, shift.id);
        } catch (e) {
            client.logger?.error?.(localize('staff-management-system', 'log-duty-brk-limit-fail', { id: shift.id, error: e.message }));
        }
    });

    const warnMinutes = Number(config.breakWarningMinutes) || 0;
    if (warnMinutes > 0) {
        const warnAt = new Date(endBreakAt.getTime() - warnMinutes * 60 * 1000);
        if (warnAt.getTime() > nowMs && warnAt.getTime() < endBreakAt.getTime()) {
            schedule.scheduleJob(getShiftJobName('brkwarn', shift.id), warnAt, async () => {
                try {
                    const liveConfig = getConfig(client, 'shifts') || {};
                    if (!liveConfig.enableShifts || liveConfig.enableBreaks === false) return;
                    const Shift = client.models['staff-management-system']['StaffShift'];
                    const Profile = client.models['staff-management-system']['StaffProfile'];
                    const fresh = await Shift.findByPk(shift.id);
                    if (!fresh || fresh.endTime) return;
                    const prof = await Profile.findByPk(fresh.userId);
                    if (!prof?.onDuty || !prof?.onBreak) return;

                    const user = await fetchUser(client, fresh.userId);
                    if (!user) return;
                    const actionLabel = liveConfig.maxBreakAction === 'Auto-end shift'
                        ? localize('staff-management-system', 'duty-brk-act-end')
                        : localize('staff-management-system', 'duty-brk-act-resume');
                    await user.send({
                        content: localize('staff-management-system', 'dm-brk-warning', {
                            at: dateToDiscordTimestamp(endBreakAt, 'R'),
                            action: actionLabel
                        })
                    }).catch(e => client.logger?.warn?.(localize('staff-management-system', 'log-duty-dm-fail', {
                        user: user.tag || fresh.userId,
                        error: e.message
                    })));
                } catch (e) {
                    client.logger?.warn?.(localize('staff-management-system', 'log-duty-brk-warn-fail', { id: shift.id, error: e.message }));
                }
            });
        }
    }
}

async function restoreActiveDutyTimers(client) {
    const Shift = client.models?.['staff-management-system']?.['StaffShift'];
    const Profile = client.models?.['staff-management-system']?.['StaffProfile'];
    if (!Shift || !Profile) return;

    const activeShifts = await Shift.findAll({ where: { endTime: null } });
    if (activeShifts.length === 0) return;

    const [profiles, anchorRows] = await Promise.all([
        Profile.findAll({
            where: { userId: activeShifts.map(s => s.userId) }
        }),
        Promise.all(activeShifts.map(s => s.id ? getDutyMeta(client, getCheckinAnchorKey(s.id)) : Promise.resolve(null)))
    ]);
    const profileMap = new Map(profiles.map(p => [p.userId, p]));

    for (let i = 0; i < activeShifts.length; i++) {
        const shift = activeShifts[i];
        const rawAnchor = anchorRows[i];
        const anchorMs = rawAnchor ? parseInt(rawAnchor, 10) : NaN;
        const anchorTime = Number.isFinite(anchorMs) ? new Date(anchorMs) : null;
        const pendingEnd = scheduleShiftTimers(client, shift, anchorTime);
        if (pendingEnd) {
            await pendingEnd;
            const recheck = await Shift.findByPk(shift.id);
            if (!recheck || recheck.endTime) continue;
        }
        const profile = profileMap.get(shift.userId);
        if (profile?.onBreak && profile?.breakStartTime) {
            scheduleBreakTimers(client, shift, profile.breakStartTime);
        }
    }
}

// ----- DM-safe buttons: EOS Detailed Report & Auto-End Check-In -----
async function handleShiftCheckinButton(client, interaction, shiftIdRaw) {
    const shiftId = parseInt(shiftIdRaw, 10);
    if (!Number.isFinite(shiftId)) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-shift-not-found'),
            flags: MessageFlags.Ephemeral
        });
    }

    const Shift = client.models['staff-management-system']['StaffShift'];
    const peek = await Shift.findByPk(shiftId);
    if (!peek || peek.endTime) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-shift-already-ended'),
            flags: MessageFlags.Ephemeral
        });
    }

    if (interaction.user.id !== peek.userId) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-not-yours'),
            flags: MessageFlags.Ephemeral
        });
    }

    return runWithUserLock(peek.userId, async () => {
        const shift = await Shift.findByPk(shiftId);
        if (!shift || shift.endTime) {
            return interaction.reply({
                content: localize('staff-management-system', 'err-shift-already-ended'),
                flags: MessageFlags.Ephemeral
            });
        }

        const config = getConfig(client, 'shifts') || {};
        const autoEndHours = Number(config.autoEndShiftHours) || 0;
        if (autoEndHours <= 0) {
            return interaction.reply({
                content: localize('staff-management-system', 'info-auto-end-disabled'),
                flags: MessageFlags.Ephemeral
            });
        }

        const now = new Date();
        await Promise.all([
            shift.update({ autoEndCheckSent: false }),
            setDutyMeta(client, getCheckinAnchorKey(shift.id), now.getTime())
        ]);
        shift.autoEndCheckSent = false;
        scheduleShiftTimers(client, shift, now);

        const newAutoEnd = new Date(now.getTime() + autoEndHours * 60 * 60 * 1000);
        const embed = applyFooter(client, new EmbedBuilder()
            .setTitle(localize('staff-management-system', 'duty-checkin-confirmed-title'))
            .setColor('Green')
            .setDescription(localize('staff-management-system', 'duty-checkin-confirmed-desc', {
                type: shift.type || 'Staff',
                at: dateToDiscordTimestamp(newAutoEnd, 'R')
            }))
        );
        const disabledRow = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`duty-mgmt_checkin-done_${shift.id}`)
                .setLabel(localize('staff-management-system', 'btn-still-on-duty'))
                .setStyle(ButtonStyle.Success)
                .setEmoji('✅')
                .setDisabled(true)
        );

        if (typeof interaction.update === 'function') {
            return interaction.update({ embeds: [embed.toJSON()], components: [disabledRow.toJSON()] });
        }
        return interaction.reply({ embeds: [embed.toJSON()], flags: MessageFlags.Ephemeral });
    });
}

async function handleShiftEosReportButton(client, interaction, shiftIdRaw) {
    const shiftId = parseInt(shiftIdRaw, 10);
    if (!Number.isFinite(shiftId)) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-shift-not-found'),
            flags: MessageFlags.Ephemeral
        });
    }

    const Shift = client.models['staff-management-system']['StaffShift'];
    const shift = await Shift.findByPk(shiftId);
    if (!shift || !shift.endTime) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-shift-not-found'),
            flags: MessageFlags.Ephemeral
        });
    }

    const isOwner = interaction.user.id === shift.userId;
    if (!interaction.guild) {
        if (!isOwner) {
            return interaction.reply({
                content: localize('staff-management-system', 'err-not-yours'),
                flags: MessageFlags.Ephemeral
            });
        }
    } else if (!isOwner && !canUseDutyAdmin(client, interaction.member)) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-no-perm'),
            flags: MessageFlags.Ephemeral
        });
    }

    const startDate = new Date(shift.startTime);
    const endDate = new Date(shift.endTime);
    const wallSeconds = Math.max(0, Math.floor((endDate.getTime() - startDate.getTime()) / 1000));
    const breaks = parseShiftBreaks(shift);
    const totalBreakSec = parseInt(shift.totalBreakSeconds, 10) || computeTotalBreakSeconds(breaks);
    const netSeconds = parseInt(shift.duration, 10) || 0;

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'eos-detail-title', { id: shift.id }).slice(0, 256))
        .setColor('Blue')
        .addFields(
            {
                name: localize('staff-management-system', 'duty-shift-information'),
                value:
                    `**${localize('staff-management-system', 'label-shift-type')}:** ${shift.type || 'Staff'}\n` +
                    `**${localize('staff-management-system', 'eos-end-reason')}:** ${formatEndReasonLabel(shift.endReason)}\n` +
                    `**${localize('staff-management-system', 'general-start')}:** ${dateToDiscordTimestamp(startDate, 'F')}\n` +
                    `**${localize('staff-management-system', 'general-end')}:** ${dateToDiscordTimestamp(endDate, 'F')}`
            },
            {
                name: localize('staff-management-system', 'eos-durations'),
                value:
                    `**${localize('staff-management-system', 'eos-net-time')}:** ${formatDuration(netSeconds)}\n` +
                    `**${localize('staff-management-system', 'eos-break-time')}:** ${formatDuration(totalBreakSec)}\n` +
                    `**${localize('staff-management-system', 'eos-total-time')}:** ${formatDuration(wallSeconds)}`
            }
        )
    );

    const addBounded = (fields) => {
        const existing = embed.data.fields || [];
        let fieldCount = existing.length;
        let totalChars = (embed.data.title?.length || 0) + existing.reduce((s, f) => s + (f.name?.length || 0) + (f.value?.length || 0), 0);
        for (const f of fields) {
            if (fieldCount >= 24) return;
            const name = String(f.name || '\u200b').slice(0, 256);
            const value = String(f.value || '\u200b').slice(0, 1024);
            if (totalChars + name.length + value.length > 5500) return;
            embed.addFields({ ...f, name, value });
            fieldCount++;
            totalChars += name.length + value.length;
        }
    };

    if (breaks.length > 0) {
        const breakLines = breaks.map((brk, idx) => {
            const s = new Date(brk.start);
            const e = brk.end ? new Date(brk.end) : null;
            if (!e || Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) {
                return `**#${idx + 1}:** ${dateToDiscordTimestamp(s, 'T')}`;
            }
            const dur = Math.max(0, Math.floor((e.getTime() - s.getTime()) / 1000));
            return `**#${idx + 1}:** ${dateToDiscordTimestamp(s, 'T')} - ${dateToDiscordTimestamp(e, 'T')} (${formatDuration(dur)})`;
        });
        addBounded(chunkFieldLines(localize('staff-management-system', 'eos-breaks-hdr', { count: breaks.length }), breakLines));
    } else {
        addBounded([{
            name: localize('staff-management-system', 'eos-breaks-hdr', { count: shift.breakCount || 0 }),
            value: localize('staff-management-system', 'info-none')
        }]);
    }

    const config = getConfig(client, 'shifts') || {};
    if (config.enableQuotas) {
        const guild = interaction.guild || client.guilds?.cache?.get?.(client.guildID) || null;
        const member = await fetchMember(guild, shift.userId);
        const quota = member ? getQuotaForMember(member, config) : null;
        if (quota) {
            const timeframe = config.quotaTimeframe || 'Weekly';
            const cutoff = new Date(endDate.getTime());
            if (timeframe === 'Weekly') cutoff.setDate(cutoff.getDate() - 7);
            else subtractOneMonth(cutoff);

            const recentShifts = await Shift.findAll({
                where: {
                    userId: shift.userId,
                    startTime: { [Op.gt]: cutoff },
                    endTime: { [Op.not]: null, [Op.lte]: endDate },
                    duration: { [Op.not]: null }
                }
            });
            const afterSec = recentShifts.reduce((sum, s) => sum + (parseInt(s.duration, 10) || 0), 0);
            const beforeSec = Math.max(0, afterSec - netSeconds);
            const requiredSec = quota.hours * 3600;
            const beforePct = requiredSec > 0 ? Math.min(100, Math.round((beforeSec / requiredSec) * 100)) : 0;
            const afterPct = requiredSec > 0 ? Math.min(100, Math.round((afterSec / requiredSec) * 100)) : 0;
            const met = afterSec >= requiredSec;

            embed.addFields({
                name: localize('staff-management-system', 'eos-quota-hdr', { timeframe }),
                value: localize('staff-management-system', 'eos-quota-val', {
                    before: formatDuration(beforeSec),
                    after: formatDuration(afterSec),
                    target: `${quota.hours}h`,
                    beforePct,
                    afterPct,
                    status: met
                        ? localize('staff-management-system', 'quota-met')
                        : localize('staff-management-system', 'quota-fail')
                })
            });
        }
    }

    return interaction.reply({
        embeds: [embed.toJSON()],
        flags: MessageFlags.Ephemeral
    });
}

// ----- Admin Remove Time -----
async function handleDutyAdminRemoveTimeButton(client, interaction) {
    const permCheck = checkDutyAdminPermission(client, interaction);
    if (permCheck) return permCheck;

    const targetUserId = interaction.customId.split('_')[2];
    if (targetUserId === interaction.user.id) {
        return replyOrEdit(interaction, {
            content: localize('staff-management-system', 'err-self-action'),
            flags: MessageFlags.Ephemeral
        });
    }
    const config = getConfig(client, 'shifts');
    const dutyTypes = config.dutyTypes && config.dutyTypes.length > 0
        ? config.dutyTypes
        : ['Staff'];

    const modal = new ModalBuilder()
        .setCustomId(`duty-mgmt_admin-removetime-submit_${targetUserId}`)
        .setTitle(localize('staff-management-system', 'mod-rem-t'));
    modal.addComponents(
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('minutes')
                .setLabel(localize('staff-management-system', 'mod-rem-min'))
                .setStyle(TextInputStyle.Short)
                .setPlaceholder('e.g. 30')
                .setRequired(true)
        ),
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('type')
                .setLabel(localize('staff-management-system', 'mod-add-type'))
                .setStyle(TextInputStyle.Short)
                .setPlaceholder(localize('staff-management-system', 'ph-sel-type'))
                .setValue(dutyTypes[0])
                .setRequired(true)
        )
    );
    return interaction.showModal(modal);
}

async function handleDutyAdminRemoveTimeSubmit(client, interaction) {
    const permCheck = checkDutyAdminPermission(client, interaction);
    if (permCheck) return permCheck;

    const targetUserId = interaction.customId.split('_')[2];
    if (targetUserId === interaction.user.id) {
        return replyOrEdit(interaction, {
            content: localize('staff-management-system', 'err-self-action'),
            flags: MessageFlags.Ephemeral
        });
    }
    const minutesRaw = String(interaction.fields.getTextInputValue('minutes') || '').trim();
    const shiftType = String(interaction.fields.getTextInputValue('type') || '').trim();

    const maxMinutes = 10080;
    const minutes = /^\d+$/.test(minutesRaw) ? parseInt(minutesRaw, 10) : NaN;
    if (isNaN(minutes) || minutes <= 0 || minutes > maxMinutes) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-inv-min'),
            flags: MessageFlags.Ephemeral
        });
    }

    const config = getConfig(client, 'shifts');
    const dutyTypes = config.dutyTypes && config.dutyTypes.length > 0
        ? config.dutyTypes
        : ['Staff'];
    if (!dutyTypes.includes(shiftType)) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-inv-type', { types: dutyTypes.join(', ') }),
            flags: MessageFlags.Ephemeral
        });
    }

    await ensureDeferred(interaction);

    const Shift = client.models['staff-management-system']['StaffShift'];
    const result = await runWithUserLock(targetUserId, async () => {
        const shifts = await Shift.findAll({
            where: {
                userId: targetUserId,
                type: shiftType,
                endTime: { [Op.not]: null },
                duration: { [Op.not]: null }
            },
            order: [['endTime', 'DESC'], ['startTime', 'DESC']]
        });

        const totalAvailable = shifts.reduce((sum, s) => sum + Math.max(0, parseInt(s.duration, 10) || 0), 0);
        const toRemoveSec = minutes * 60;

        if (toRemoveSec > totalAvailable) {
            return {
                error: localize('staff-management-system', 'err-rem-exceeds', {
                    requested: formatDuration(toRemoveSec),
                    current: formatDuration(totalAvailable),
                    type: shiftType
                })
            };
        }

        const arCheck = await checkAndRecordAntiRaid(client, {
            interaction,
            action: 'DUTY_ADMIN_ADJUST',
            targetId: targetUserId,
            summary: `Removed ${minutes}m of ${shiftType} duty time from <@${targetUserId}>`
        });
        if (!arCheck.allowed) {
            return { error: arCheck.message };
        }

        const applyRemoval = async (transaction) => {
            const opts = transaction ? { transaction } : undefined;
            let remaining = toRemoveSec;
            for (const shift of shifts) {
                if (remaining <= 0) break;
                const dur = Math.max(0, parseInt(shift.duration, 10) || 0);
                if (dur <= remaining) {
                    remaining -= dur;
                    await (opts ? shift.destroy(opts) : shift.destroy());
                } else {
                    const newDur = dur - remaining;
                    remaining = 0;
                    await (opts ? shift.update({ duration: newDur }, opts) : shift.update({ duration: newDur }));
                }
            }
        };

        if (typeof Shift.sequelize?.transaction === 'function') {
            await Shift.sequelize.transaction(applyRemoval);
        } else {
            await applyRemoval(null);
        }
        return { ok: true };
    });

    if (result?.error) {
        return replyOrEdit(interaction, { content: result.error, flags: MessageFlags.Ephemeral });
    }

    scheduleLiveBoardUpdate(client, 'DUTY_LEADERBOARD');

    client.logger.info(localize('staff-management-system', 'log-rem-time', {
        admin: interaction.user.tag,
        min: minutes,
        type: shiftType,
        target: targetUserId
    }));

    const targetMember = await fetchMember(interaction.guild, targetUserId);
    if (!targetMember) {
        return replyOrEdit(interaction, {
            content: localize('staff-management-system', 'duty-admin-target-left'),
            flags: MessageFlags.Ephemeral
        });
    }

    const payload = await buildDutyAdminPayload(client, targetMember, interaction.member);
    return replyOrEdit(interaction, {
        ...payload,
        flags: MessageFlags.Ephemeral | (payload.flags || 0)
    });
}

// ----- Live Leaderboard & Live Duty Panel -----
function upsertProtectedBoardMessage(client, boardType, channelId, msgOpts) {
    const queueKey = `${client.guildID || 'default'}:${boardType}`;
    const prev = boardUpdateQueues.get(queueKey) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => upsertProtectedBoardMessageUnlocked(client, boardType, channelId, msgOpts));
    boardUpdateQueues.set(queueKey, run);
    run.finally(() => {
        if (boardUpdateQueues.get(queueKey) === run) boardUpdateQueues.delete(queueKey);
    });
    return run;
}

async function upsertProtectedBoardMessageUnlocked(client, boardType, channelId, msgOpts) {
    const StatusListMessage = client.models?.['staff-management-system']?.['StatusListMessage'];
    if (!StatusListMessage || !channelId) return;

    const guild = client.guilds?.cache?.get?.(client.guildID);
    const channel = guild
        ? await fetchChannel(guild, channelId)
        : (client.channels?.cache?.get?.(channelId) || await client.channels?.fetch?.(channelId).catch(() => null));
    if (!channel) return;

    const [record] = await StatusListMessage.findOrCreate({
        where: { type: boardType },
        defaults: { type: boardType, channelId: channel.id }
    });

    if (record.channelId !== channel.id) {
        if (record.messageId) unprotectMessage(client, record.channelId, record.messageId);
        await record.update({ channelId: channel.id, messageId: null });
    }

    let existingMsg = null;
    if (record.messageId) {
        try {
            existingMsg = await channel.messages.fetch(record.messageId);
        } catch (err) {
            if (err?.code !== 10008) throw err;
            existingMsg = null;
        }
    }
    if (existingMsg) protectMessage(client, channel.id, existingMsg.id);
    else if (record.messageId) unprotectMessage(client, channel.id, record.messageId);

    msgOpts.allowedMentions = { parse: [] };

    if (existingMsg) {
        try {
            await existingMsg.edit(msgOpts);
            return;
        } catch (err) {
            if (err?.code !== 10008) throw err;
            unprotectMessage(client, channel.id, existingMsg.id);
        }
    }
    const sent = await channel.send(msgOpts);
    await record.update({ messageId: sent.id, channelId: channel.id });
    protectMessage(client, channel.id, sent.id);
}

async function updateLiveLeaderboard(client) {
    if (isFeatureDisabled(client, 'liveLeaderboard') || isFeatureDisabled(client, 'db:StaffShift') || isFeatureDisabled(client, 'db:StatusListMessage')) return;
    const config = getConfig(client, 'shifts') || {};
    if (!config.enableShifts || !config.enableLeaderboard) return;
    const channelId = getSafeChannelId(config.leaderboardChannel);
    if (!channelId) return;

    const Shift = client.models?.['staff-management-system']?.['StaffShift'];
    if (!Shift) return;

    const whereClause = {
        endTime: { [Op.not]: null },
        duration: { [Op.not]: null }
    };
    const lookbackDate = getLookbackDate(config);
    if (lookbackDate) whereClause.startTime = { [Op.gt]: lookbackDate };

    const results = await Shift.findAll({
        attributes: [
            'userId',
            [fn('SUM', col('duration')), 'totalDuration'],
            [fn('COUNT', col('id')), 'shiftCount']
        ],
        where: whereClause,
        group: ['userId'],
        order: [[literal('totalDuration'), 'DESC']],
        limit: 15
    });

    const lookbackLabel = config.leaderboardLookback || 'Weekly';
    const lines = results.map((entry, idx) => {
        const totalSec = parseInt(entry.dataValues?.totalDuration ?? entry.totalDuration, 10) || 0;
        return `${idx + 1}. **<@${entry.userId}>** • ${formatDuration(totalSec)}`;
    });

    const listText = lines.length > 0
        ? lines.join('\n')
        : localize('staff-management-system', 'live-lb-empty');

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'live-lb-title'))
        .setColor('Gold')
        .setDescription(localize('staff-management-system', 'live-lb-desc', {
            lookback: lookbackLabel,
            lines: listText,
            updated: dateToDiscordTimestamp(new Date(), 'R')
        }))
    );

    await upsertProtectedBoardMessage(client, 'DUTY_LEADERBOARD', channelId, {
        embeds: [embed.toJSON()],
        components: []
    });
}

function buildDutyPanelButtons(config) {
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('duty-mgmt_panel-on')
            .setLabel(localize('staff-management-system', 'btn-duty-on'))
            .setStyle(ButtonStyle.Success)
    );
    if (config.enableBreaks !== false) {
        row.addComponents(
            new ButtonBuilder()
                .setCustomId('duty-mgmt_panel-break')
                .setLabel(localize('staff-management-system', 'btn-panel-brk'))
                .setStyle(ButtonStyle.Secondary)
        );
    }
    row.addComponents(
        new ButtonBuilder()
            .setCustomId('duty-mgmt_panel-off')
            .setLabel(localize('staff-management-system', 'btn-duty-off'))
            .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
            .setCustomId('duty-mgmt_panel-my')
            .setLabel(localize('staff-management-system', 'btn-panel-my'))
            .setStyle(ButtonStyle.Primary)
    );
    return [row.toJSON()];
}

function getNextFiveMinTimestamp(nowMs = Date.now()) {
    const interval = 5 * 60 * 1000;
    const next = Math.ceil((nowMs + 1000) / interval) * interval;
    return dateToDiscordTimestamp(new Date(next), 'R');
}

async function updateLiveDutyPanel(client) {
    if (isFeatureDisabled(client, 'dutyPanel') || isFeatureDisabled(client, 'db:StaffShift') || isFeatureDisabled(client, 'db:StatusListMessage')) return;
    const config = getConfig(client, 'shifts') || {};
    if (!config.enableShifts) return;
    const channelId = getSafeChannelId(config.dutyPanelChannel);
    if (!channelId) return;

    const Shift = client.models?.['staff-management-system']?.['StaffShift'];
    const Profile = client.models?.['staff-management-system']?.['StaffProfile'];
    if (!Shift || !Profile) return;

    const activeShifts = await Shift.findAll({
        where: { endTime: null },
        order: [['startTime', 'ASC']]
    });
    const profiles = activeShifts.length > 0
        ? await Profile.findAll({ where: { userId: activeShifts.map(s => s.userId) } })
        : [];
    const profileMap = new Map(profiles.map(p => [p.userId, p]));

    let totalOnBreak = 0;
    const dutyTypes = config.dutyTypes && config.dutyTypes.length > 0 ? config.dutyTypes : ['Staff'];
    const grouped = {};
    for (const shift of activeShifts) {
        const type = shift.type || dutyTypes[0];
        if (!grouped[type]) grouped[type] = [];
        grouped[type].push(shift);
        if (profileMap.get(shift.userId)?.onBreak) totalOnBreak++;
    }

    const sections = [];
    for (const type of [...dutyTypes, ...Object.keys(grouped).filter(t => !dutyTypes.includes(t))]) {
        const shifts = grouped[type] || [];
        if (shifts.length === 0) {
            if (dutyTypes.includes(type)) {
                sections.push(`**${type} (0)**\n${localize('staff-management-system', 'info-none')}`);
            }
            continue;
        }
        const lines = shifts.map(s => {
            const prof = profileMap.get(s.userId);
            const elapsed = computeNetWorkedSeconds(s, prof);
            const brk = prof?.onBreak ? ` (${localize('staff-management-system', 'stat-brk')})` : '';
            return `• <@${s.userId}> - ${formatDuration(elapsed)}${brk}`;
        });
        sections.push(`**${type} (${shifts.length})**\n${lines.join('\n')}`);
    }

    let activeList = sections.join('\n\n') || localize('staff-management-system', 'info-no-act-sh');
    if (activeList.length > 3200) activeList = `${activeList.slice(0, 3190)}\n...`;

    const dutyButtons = buildDutyPanelButtons(config);
    const template = prepareEmbedTemplate(config.dutyPanelMessage);
    const msgOpts = (await embedTypeV2(template, {
        '%active-list%': activeList,
        '%total-on-duty%': String(activeShifts.length),
        '%total-on-break%': String(totalOnBreak),
        '%next-update%': getNextFiveMinTimestamp()
    }, {}, dutyButtons)) || { embeds: [] };

    if (msgOpts.content?.trim() === '') delete msgOpts.content;
    if (template?._schema !== 'v4' || !Array.isArray(msgOpts.components) || msgOpts.components.length === 0) {
        msgOpts.components = dutyButtons;
    }

    await upsertProtectedBoardMessage(client, 'DUTY_PANEL', channelId, msgOpts);
}

const DUTY_PANEL_CRON_JOB = 'staff-mgmt-duty-panel-cron';

async function initDutyLiveBoards(client) {
    const [lbRes, panelRes] = await Promise.allSettled([
        updateLiveLeaderboard(client),
        updateLiveDutyPanel(client)
    ]);
    if (lbRes.status === 'rejected') {
        client.logger?.error?.(localize('staff-management-system', 'log-duty-lb-update-fail', { error: lbRes.reason?.message || lbRes.reason }));
    }
    if (panelRes.status === 'rejected') {
        client.logger?.error?.(localize('staff-management-system', 'log-duty-panel-update-fail', { error: panelRes.reason?.message || panelRes.reason }));
    }

    const existing = schedule.scheduledJobs[DUTY_PANEL_CRON_JOB];
    if (existing) existing.cancel();

    schedule.scheduleJob(DUTY_PANEL_CRON_JOB, '*/5 * * * *', async () => {
        if (!client.botReadyAt) return;
        try {
            await updateLiveDutyPanel(client);
        } catch (e) {
            client.logger?.error?.(localize('staff-management-system', 'log-duty-panel-cron-fail', { error: e.message }));
        }
    });
}

// ----- Public Live Duty Panel Button Handlers (all ephemeral) -----
async function startShiftForUser(client, interaction, shiftType) {
    if (!checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'staff')) {
        return { error: localize('staff-management-system', 'err-gen-no-perm') };
    }
    const config = getConfig(client, 'shifts') || {};
    if (!config.enableShifts) {
        return { error: localize('staff-management-system', 'err-sh-dis') };
    }
    const dutyTypes = config.dutyTypes && config.dutyTypes.length > 0 ? config.dutyTypes : ['Staff'];
    if (!dutyTypes.includes(shiftType)) {
        return { error: localize('staff-management-system', 'err-inv-type', { types: dutyTypes.join(', ') }) };
    }
    if (isDutyWipeInProgress(client)) {
        return { error: localize('staff-management-system', 'err-duty-wipe-in-progress') };
    }

    const userId = interaction.user.id;
    if (startingShiftUsers.has(userId)) {
        return { error: localize('staff-management-system', 'err-alr-on') };
    }
    startingShiftUsers.add(userId);

    const Profile = client.models['staff-management-system']['StaffProfile'];
    const Shift = client.models['staff-management-system']['StaffShift'];

    let startTime;
    let error = null;
    try {
        await runWithUserLock(userId, async () => {
            if (isDutyWipeInProgress(client)) {
                error = localize('staff-management-system', 'err-duty-wipe-in-progress');
                return;
            }
            const profile = await Profile.findByPk(userId);
            if (profile?.onDuty) {
                error = localize('staff-management-system', 'err-alr-on');
                return;
            }

            startTime = new Date();
            const createdShift = await createShiftRecord(Shift, Profile, userId, startTime, shiftType);

            if (config.onDutyRole && interaction.guild) {
                const member = await fetchMember(interaction.guild, userId);
                if (member) await member.roles.add(config.onDutyRole).catch(e => logRoleError(client, 'add', userId, e));
            }

            if (createdShift?.id) {
                scheduleShiftTimers(client, { ...createdShift, id: createdShift.id, userId, startTime, type: shiftType, autoEndCheckSent: false });
            }
        });
    } finally {
        startingShiftUsers.delete(userId);
    }
    if (error) return { error };

    await logShiftChange(client, 'start', {
        userId,
        targetUser: interaction.user,
        shiftType,
        startTime
    });
    scheduleLiveBoardUpdate(client, 'DUTY_PANEL');

    return { payload: await buildDutyManagePayload(client, userId, shiftType) };
}

async function handlePanelOnDutyButton(client, interaction) {
    const config = getConfig(client, 'shifts') || {};
    if (!config.enableShifts) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-sh-dis') });
    }
    if (!checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'staff')) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-gen-no-perm') });
    }

    const Profile = client.models['staff-management-system']['StaffProfile'];
    const profile = await Profile.findByPk(interaction.user.id);
    if (profile?.onDuty) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-alr-on') });
    }

    const dutyTypes = config.dutyTypes && config.dutyTypes.length > 0 ? config.dutyTypes : ['Staff'];
    if (dutyTypes.length === 1) {
        const res = await startShiftForUser(client, interaction, dutyTypes[0]);
        if (res.error) return interaction.editReply({ content: res.error });
        return interaction.editReply({ ...res.payload });
    }

    const select = new StringSelectMenuBuilder()
        .setCustomId('duty-mgmt_panel-starttype')
        .setPlaceholder(localize('staff-management-system', 'ph-sel-type'));
    select.addOptions(buildDutyTypeOptions(dutyTypes));

    return interaction.editReply({
        content: localize('staff-management-system', 'msg-sel-type'),
        components: [new ActionRowBuilder().addComponents(select).toJSON()]
    });
}

async function handlePanelStartTypeSelect(client, interaction) {
    if (!checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'staff')) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-gen-no-perm'), components: [] });
    }
    const shiftType = interaction.values?.[0] || 'Staff';
    const config = getConfig(client, 'shifts') || {};
    const dutyTypes = config.dutyTypes && config.dutyTypes.length > 0 ? config.dutyTypes : ['Staff'];
    if (!dutyTypes.includes(shiftType)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-inv-type', { types: dutyTypes.join(', ') }), components: [] });
    }

    const res = await startShiftForUser(client, interaction, shiftType);
    if (res.error) return interaction.editReply({ content: res.error, components: [] });
    return interaction.editReply({ content: '', ...res.payload });
}

async function handlePanelBreakButton(client, interaction) {
    const userId = interaction.user.id;
    const config = getConfig(client, 'shifts') || {};
    if (!config.enableShifts) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-sh-dis') });
    }
    if (config.enableBreaks === false) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-breaks-dis') });
    }
    if (isDutyWipeInProgress(client)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-duty-wipe-in-progress') });
    }

    return runWithUserLock(userId, async () => {
        if (isDutyWipeInProgress(client)) {
            return interaction.editReply({ content: localize('staff-management-system', 'err-duty-wipe-in-progress') });
        }
        const Profile = client.models['staff-management-system']['StaffProfile'];
        const Shift = client.models['staff-management-system']['StaffShift'];
        const profile = await Profile.findByPk(userId);
        if (!profile?.onDuty) {
            return interaction.editReply({ content: localize('staff-management-system', 'err-not-on') });
        }

        const activeShift = await Shift.findOne({ where: { userId, endTime: null } });
        if (!activeShift) {
            return interaction.editReply({ content: localize('staff-management-system', 'err-not-on') });
        }

        const shiftType = activeShift.type || 'Staff';
        const now = new Date();
        const nowOnBreak = !profile.onBreak;

        if (nowOnBreak) {
            if (config.maxBreakCount > 0 && (activeShift.breakCount || 0) >= config.maxBreakCount) {
                return interaction.editReply({
                    content: localize('staff-management-system', 'err-brk-max-count', { max: config.maxBreakCount })
                });
            }
            const totalBreakSec = parseInt(activeShift.totalBreakSeconds, 10) || 0;
            if (config.maxTotalBreakDuration > 0 && totalBreakSec >= config.maxTotalBreakDuration * 60) {
                return interaction.editReply({
                    content: localize('staff-management-system', 'err-brk-max-total', { max: config.maxTotalBreakDuration })
                });
            }
            const workedSec = computeNetWorkedSeconds(activeShift, profile, now);
            if (config.minDutyTimeBeforeBreak > 0 && workedSec < config.minDutyTimeBeforeBreak * 60) {
                const waitMs = config.minDutyTimeBeforeBreak * 60 * 1000 - workedSec * 1000;
                return interaction.editReply({
                    content: localize('staff-management-system', 'err-brk-min-duty', {
                        min: config.minDutyTimeBeforeBreak,
                        at: dateToDiscordTimestamp(new Date(now.getTime() + waitMs), 'R')
                    })
                });
            }
            const lastEndMs = getLastBreakEndMs(activeShift);
            if (config.breakCooldown > 0 && lastEndMs && (now.getTime() - lastEndMs) < config.breakCooldown * 60 * 1000) {
                const allowedAt = new Date(lastEndMs + config.breakCooldown * 60 * 1000);
                return interaction.editReply({
                    content: localize('staff-management-system', 'err-brk-cooldown', {
                        at: dateToDiscordTimestamp(allowedAt, 'R')
                    })
                });
            }
        }

        if (nowOnBreak) {
            const breakCount = (activeShift.breakCount || 0) + 1;
            await activeShift.update({ breakCount });
            activeShift.breakCount = breakCount;
        } else {
            if (profile.breakStartTime) await applyBreakElapsedToShift(activeShift, profile.breakStartTime, now);
            cancelBreakTimers(activeShift.id);
        }

        const elapsedSeconds = computeNetWorkedSeconds(activeShift, { onBreak: false, breakStartTime: null }, now);
        const breakStartTime = nowOnBreak ? now : null;
        await Profile.update(
            { onBreak: nowOnBreak, breakStartTime },
            { where: nowOnBreak ? { userId, onDuty: true } : { userId, onDuty: true, onBreak: true } }
        );

        if (nowOnBreak) {
            scheduleBreakTimers(client, activeShift, breakStartTime);
        }
        await logShiftChange(client, nowOnBreak ? 'break' : 'resume', {
            userId,
            targetUser: interaction.user,
            shiftType,
            startTime: activeShift.startTime,
            breakCount: activeShift.breakCount || 0,
            elapsedSeconds
        });
        scheduleLiveBoardUpdate(client, 'DUTY_PANEL');

        const payload = await buildDutyManagePayload(client, userId, shiftType);
        return interaction.editReply({ ...payload });
    });
}

async function handlePanelOffDutyButton(client, interaction) {
    const userId = interaction.user.id;
    if (isDutyWipeInProgress(client)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-duty-wipe-in-progress') });
    }

    return runWithUserLock(userId, async () => {
        if (isDutyWipeInProgress(client)) {
            return interaction.editReply({ content: localize('staff-management-system', 'err-duty-wipe-in-progress') });
        }
        const config = getConfig(client, 'shifts') || {};
        const Profile = client.models['staff-management-system']['StaffProfile'];
        const Shift = client.models['staff-management-system']['StaffShift'];

        const profile = await Profile.findByPk(userId);
        if (!profile?.onDuty) {
            return interaction.editReply({ content: localize('staff-management-system', 'err-not-on') });
        }

        const activeShifts = await Shift.findAll({ where: { userId, endTime: null } });
        const shiftType = activeShifts.length > 0 ? activeShifts[0].type : 'Staff';
        let discardedForMinimum = false;
        let endedShiftForDisplay = null;

        for (let i = 0; i < activeShifts.length; i++) {
            const activeShift = activeShifts[i];
            const freshProfile = i === 0 ? profile : await Profile.findByPk(userId);
            const res = await finalizeActiveShift(client, activeShift, freshProfile, {
                endReason: 'MANUAL',
                enforceMinDuration: true,
                guild: interaction.guild,
                targetUser: interaction.user
            });
            if (res.discarded) discardedForMinimum = true;
            else if (res.shift) endedShiftForDisplay = res.shift;
        }
        if (activeShifts.length === 0) {
            await Profile.update({ onDuty: false, onBreak: false, breakStartTime: null }, { where: { userId } });
        }

        const payload = await buildDutyManagePayload(client, userId, shiftType, endedShiftForDisplay);
        await interaction.editReply({ ...payload });

        if (discardedForMinimum) {
            await interaction.followUp({
                content: localize('staff-management-system', 'err-shift-too-short', { min: config.minShiftDuration }),
                flags: MessageFlags.Ephemeral
            });
        }
    });
}

async function handlePanelMyButton(client, interaction) {
    const config = getConfig(client, 'shifts') || {};
    const dutyTypes = config.dutyTypes && config.dutyTypes.length > 0 ? config.dutyTypes : ['Staff'];
    const Profile = client.models['staff-management-system']['StaffProfile'];
    const Shift = client.models['staff-management-system']['StaffShift'];

    const profile = await Profile.findByPk(interaction.user.id);
    let shiftType = dutyTypes[0];
    if (profile?.onDuty) {
        const active = await Shift.findOne({ where: { userId: interaction.user.id, endTime: null } });
        if (active?.type) shiftType = active.type;
    }

    const payload = await buildDutyManagePayload(client, interaction.user.id, shiftType);
    return interaction.editReply({ ...payload });
}

// ----- /duty server-panel -----
async function getDutyMeta(client, key) {
    const DutyMeta = client.models?.['staff-management-system']?.['DutyMeta'];
    if (!DutyMeta) return null;
    const row = await DutyMeta.findByPk(key);
    return row ? row.value : null;
}

async function setDutyMeta(client, key, value, options = undefined) {
    const DutyMeta = client.models?.['staff-management-system']?.['DutyMeta'];
    if (!DutyMeta) return;
    await DutyMeta.upsert({ key, value: value === null ? null : String(value) }, options);
}

async function getActiveWipeCooldown(client) {
    const raw = await getDutyMeta(client, 'lastServerWipeAt');
    if (!raw) return null;
    const lastMs = parseInt(raw, 10);
    if (!Number.isFinite(lastMs)) return null;
    const readyAtMs = lastMs + WIPE_COOLDOWN_MS;
    if (readyAtMs <= Date.now()) return null;
    return new Date(readyAtMs);
}

function parseValidBackup(obj, nowMs = Date.now()) {
    if (!obj || !Number.isFinite(obj.createdAt) || !Number.isFinite(obj.expiresAt) || obj.expiresAt <= nowMs) return null;
    if (!Array.isArray(obj.entries)) return null;
    return obj;
}

async function getAllValidBackups(client) {
    const nowMs = Date.now();
    const [rawLatest, rawArchive] = await Promise.all([
        getDutyMeta(client, 'lastBackup'),
        getDutyMeta(client, 'backupArchive')
    ]);

    const seen = new Set();
    const valid = [];
    let needsPrune = false;

    const pushIfValid = (item) => {
        const parsed = parseValidBackup(item, nowMs);
        if (!parsed) {
            if (item) needsPrune = true;
            return;
        }
        const key = String(parsed.createdAt ?? '');
        if (seen.has(key)) {
            needsPrune = true;
            return;
        }
        seen.add(key);
        valid.push(parsed);
    };

    if (rawLatest) {
        try { pushIfValid(JSON.parse(rawLatest)); } catch { needsPrune = true; }
    }
    if (rawArchive) {
        try {
            const parsedArchive = JSON.parse(rawArchive);
            if (Array.isArray(parsedArchive)) {
                for (const item of parsedArchive) pushIfValid(item);
            } else {
                needsPrune = true;
            }
        } catch {
            needsPrune = true;
        }
    }

    valid.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    if (valid.length > MAX_STORED_BACKUPS) {
        valid.length = MAX_STORED_BACKUPS;
        needsPrune = true;
    }

    if (needsPrune) {
        const writes = [];
        writes.push(setDutyMeta(client, 'lastBackup', valid[0] ? JSON.stringify(valid[0]) : null));
        writes.push(setDutyMeta(client, 'backupArchive', valid.length > 1 ? JSON.stringify(valid.slice(1)) : null));
        await Promise.all(writes);
    }

    return valid;
}

async function getStoredBackupMeta(client) {
    const backups = await getAllValidBackups(client);
    return backups[0] || null;
}

async function writeBackupList(client, backups, options = undefined) {
    const capped = backups.slice(0, MAX_STORED_BACKUPS);
    await Promise.all([
        setDutyMeta(client, 'lastBackup', capped[0] ? JSON.stringify(capped[0]) : null, options),
        setDutyMeta(client, 'backupArchive', capped.length > 1 ? JSON.stringify(capped.slice(1)) : null, options)
    ]);
}

async function buildServerPanelPayload(client, notice = null) {
    const config = getConfig(client, 'shifts') || {};
    if (!config.enableShifts) {
        return buildV2NoticePayload('RED', null, localize('staff-management-system', 'err-sh-dis'));
    }

    const Shift = client.models['staff-management-system']['StaffShift'];
    const Profile = client.models['staff-management-system']['StaffProfile'];

    const [activeShifts, completedShifts, cooldownReadyAt, backups] = await Promise.all([
        Shift.findAll({ where: { endTime: null } }),
        Shift.findAll({ where: { endTime: { [Op.not]: null }, duration: { [Op.not]: null } } }),
        getActiveWipeCooldown(client),
        getAllValidBackups(client)
    ]);
    const backup = backups[0] || null;

    const onBreakCount = activeShifts.length > 0
        ? await Profile.count({ where: { userId: activeShifts.map(s => s.userId), onBreak: true } }).catch(() => 0)
        : 0;
    const totalSeconds = completedShifts.reduce((sum, s) => sum + (parseInt(s.duration, 10) || 0), 0);

    const cooldownText = cooldownReadyAt
        ? localize('staff-management-system', 'srv-wipe-cd-active', { at: dateToDiscordTimestamp(cooldownReadyAt, 'R') })
        : localize('staff-management-system', 'srv-wipe-cd-ready');

    const backupText = backup
        ? localize('staff-management-system', 'srv-backup-avail', {
            count: backup.entries.length,
            created: dateToDiscordTimestamp(new Date(backup.createdAt), 'f'),
            expires: dateToDiscordTimestamp(new Date(backup.expiresAt), 'R')
        }) + (backups.length > 1 ? localize('staff-management-system', 'srv-backup-count', { total: backups.length }) : '')
        : localize('staff-management-system', 'srv-backup-none');

    const container = new ContainerBuilder()
        .setAccentColor(parseEmbedColor('DARK_NAVY'))
        .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
                `# ${localize('staff-management-system', 'srv-panel-title')}\n` +
                localize('staff-management-system', 'srv-panel-desc')
            )
        );

    if (notice) {
        container.addSeparatorComponents(new SeparatorBuilder().setDivider(false).setSpacing(SeparatorSpacingSize.Small));
        container.addTextDisplayComponents(new TextDisplayBuilder().setContent(notice));
    }

    container.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));
    container.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
            `**${localize('staff-management-system', 'srv-active-lbl')}:** ${activeShifts.length} (${onBreakCount} ${localize('staff-management-system', 'stat-brk')})\n` +
            `**${localize('staff-management-system', 'srv-recorded-lbl')}:** ${completedShifts.length} (${formatDuration(totalSeconds)})\n` +
            `**${localize('staff-management-system', 'srv-wipe-cd-lbl')}:** ${cooldownText}\n` +
            `**${localize('staff-management-system', 'srv-backup-lbl')}:** ${backupText}`
        )
    );

    const options = [
        {
            label: localize('staff-management-system', 'btn-srv-forceoff'),
            description: localize('staff-management-system', 'srv-opt-forceoff-desc'),
            value: 'forceoff',
            emoji: '🔴'
        },
        {
            label: localize('staff-management-system', 'btn-srv-transfer'),
            description: localize('staff-management-system', 'srv-opt-transfer-desc'),
            value: 'transfer',
            emoji: '🔁'
        },
        {
            label: localize('staff-management-system', 'btn-srv-voidall'),
            description: localize('staff-management-system', 'srv-opt-voidall-desc'),
            value: 'voidall',
            emoji: '🗑️'
        }
    ];
    if (!cooldownReadyAt) {
        options.push({
            label: localize('staff-management-system', 'btn-srv-wipe'),
            description: localize('staff-management-system', 'srv-opt-wipe-desc'),
            value: 'wipe',
            emoji: '⚠️'
        });
    }
    if (backup) {
        options.push({
            label: localize('staff-management-system', 'btn-srv-recover'),
            description: localize('staff-management-system', 'srv-opt-recover-desc'),
            value: 'recover',
            emoji: '♻️'
        });
    }

    const selectRow = new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
            .setCustomId('duty-mgmt_srv-select')
            .setPlaceholder(localize('staff-management-system', 'srv-select-ph'))
            .addOptions(options)
    );

    container.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));
    container.addActionRowComponents(selectRow);

    return {
        components: [container.toJSON()],
        flags: MessageFlags.IsComponentsV2
    };
}

async function handleServerSelect(client, interaction) {
    const permCheck = checkServerPanelPermission(client, interaction);
    if (permCheck) return permCheck;

    const selected = interaction.values?.[0];
    if (selected === 'voidall') return handleServerVoidAllModal(client, interaction);
    if (selected === 'wipe') return handleServerWipeModal(client, interaction);

    if (selected === 'forceoff') {
        await interaction.deferUpdate();
        return handleServerForceOffConfirm(client, interaction);
    }
    if (selected === 'transfer') {
        await interaction.deferUpdate();
        return handleServerTransferStart(client, interaction);
    }
    if (selected === 'recover') {
        await interaction.deferUpdate();
        return handleServerRecoverConfirm(client, interaction);
    }
}

function buildQuickConfirmRow(confirmId) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(confirmId)
            .setLabel(localize('staff-management-system', 'btn-srv-confirm'))
            .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
            .setCustomId('duty-mgmt_srv-cancel')
            .setLabel(localize('staff-management-system', 'btn-cancel'))
            .setStyle(ButtonStyle.Secondary)
    );
}

async function handleServerCancel(client, interaction) {
    const permCheck = checkServerPanelPermission(client, interaction);
    if (permCheck) return permCheck;

    const payload = await buildServerPanelPayload(client);
    return interaction.editReply(payload);
}

async function handleServerForceOffConfirm(client, interaction) {
    const permCheck = checkServerPanelPermission(client, interaction);
    if (permCheck) return permCheck;

    return interaction.editReply(buildV2NoticePayload(
        'ORANGE',
        localize('staff-management-system', 'srv-forceoff-conf-title'),
        localize('staff-management-system', 'srv-forceoff-conf-desc'),
        [buildQuickConfirmRow('duty-mgmt_srv-forceoff-confirm')]
    ));
}

async function handleServerForceOffExecute(client, interaction) {
    const permCheck = checkServerPanelPermission(client, interaction);
    if (permCheck) return permCheck;

    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'DUTY_SERVER_ACTION',
        summary: 'Forced all staff off duty'
    });
    if (!arCheck.allowed) {
        return interaction.editReply(buildV2NoticePayload('RED', null, arCheck.message));
    }

    const Shift = client.models['staff-management-system']['StaffShift'];
    const Profile = client.models['staff-management-system']['StaffProfile'];
    const activeShifts = await Shift.findAll({ where: { endTime: null } });

    const profiles = activeShifts.length > 0
        ? await Profile.findAll({ where: { userId: activeShifts.map(s => s.userId) } })
        : [];
    const profileMap = new Map(profiles.map(p => [p.userId, p]));

    const byUser = new Map();
    for (const shift of activeShifts) {
        if (!byUser.has(shift.userId)) byUser.set(shift.userId, []);
        byUser.get(shift.userId).push(shift);
    }

    const failedUserIds = new Set();
    let endedCount = 0;
    let failedCount = 0;

    await Promise.allSettled(Array.from(byUser.entries()).map(([uid, shifts]) =>
        runWithUserLock(uid, async () => {
            for (let i = 0; i < shifts.length; i++) {
                const shift = shifts[i];
                try {
                    const freshProfile = i === 0 ? profileMap.get(uid) : await Profile.findByPk(uid);
                    await finalizeActiveShift(client, shift, freshProfile, {
                        endReason: 'FORCE_END',
                        enforceMinDuration: false,
                        guild: interaction.guild,
                        executorId: interaction.user.id
                    });
                    endedCount++;
                } catch (err) {
                    failedCount++;
                    failedUserIds.add(uid);
                    client.logger?.error?.(localize('staff-management-system', 'log-srv-forceoff-shift-fail', {
                        id: shift?.id ?? 'unknown',
                        error: err?.message || String(err)
                    }));
                }
            }
        })
    ));

    const clearWhere = failedUserIds.size > 0
        ? { onDuty: true, userId: { [Op.notIn]: [...failedUserIds] } }
        : { onDuty: true };
    await Profile.update({ onDuty: false, onBreak: false, breakStartTime: null }, { where: clearWhere });

    client.logger?.info?.(localize('staff-management-system', 'log-srv-forceoff', {
        admin: interaction.user.tag || interaction.user.id,
        count: endedCount
    }));

    const notice = failedCount > 0
        ? localize('staff-management-system', 'succ-srv-forceoff-partial', { ended: endedCount, failed: failedCount })
        : localize('staff-management-system', 'succ-srv-forceoff', { count: endedCount });
    const payload = await buildServerPanelPayload(client, notice);
    return interaction.editReply(payload);
}

async function handleServerTransferStart(client, interaction) {
    const permCheck = checkServerPanelPermission(client, interaction);
    if (permCheck) return permCheck;

    const config = getConfig(client, 'shifts') || {};
    const dutyTypes = config.dutyTypes && config.dutyTypes.length > 0 ? config.dutyTypes : ['Staff'];

    const select = new StringSelectMenuBuilder()
        .setCustomId('duty-mgmt_srv-transfer-select')
        .setPlaceholder(localize('staff-management-system', 'ph-sel-type'));
    const seen = new Set();
    const transferOpts = [];
    for (let idx = 0; idx < dutyTypes.length && transferOpts.length < 25; idx++) {
        const label = String(dutyTypes[idx] || '').trim().slice(0, 100);
        if (!label || seen.has(label)) continue;
        seen.add(label);
        transferOpts.push({ label, value: String(idx) });
    }
    select.addOptions(transferOpts);

    const cancelRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('duty-mgmt_srv-cancel')
            .setLabel(localize('staff-management-system', 'btn-cancel'))
            .setStyle(ButtonStyle.Secondary)
    );

    return interaction.editReply(buildV2NoticePayload(
        'BLUE',
        localize('staff-management-system', 'srv-transfer-title'),
        localize('staff-management-system', 'srv-transfer-desc'),
        [new ActionRowBuilder().addComponents(select), cancelRow]
    ));
}

async function handleServerTransferSelect(client, interaction) {
    const permCheck = checkServerPanelPermission(client, interaction);
    if (permCheck) return permCheck;

    const config = getConfig(client, 'shifts') || {};
    const dutyTypes = config.dutyTypes && config.dutyTypes.length > 0 ? config.dutyTypes : ['Staff'];
    const idx = parseInt(interaction.values?.[0], 10);
    const targetType = dutyTypes[idx];
    if (!targetType) {
        const payload = await buildServerPanelPayload(
            client,
            localize('staff-management-system', 'err-inv-type', { types: dutyTypes.join(', ') })
        );
        return interaction.editReply(payload);
    }

    return interaction.editReply(buildV2NoticePayload(
        'ORANGE',
        localize('staff-management-system', 'srv-transfer-conf-title'),
        localize('staff-management-system', 'srv-transfer-conf-desc', { type: targetType }),
        [buildQuickConfirmRow(`duty-mgmt_srv-transfer-confirm_${idx}`)]
    ));
}

async function handleServerTransferExecute(client, interaction) {
    const permCheck = checkServerPanelPermission(client, interaction);
    if (permCheck) return permCheck;

    const config = getConfig(client, 'shifts') || {};
    const dutyTypes = config.dutyTypes && config.dutyTypes.length > 0 ? config.dutyTypes : ['Staff'];
    const idx = parseInt(interaction.customId.split('_')[2], 10);
    const targetType = dutyTypes[idx];
    if (!targetType) {
        const payload = await buildServerPanelPayload(
            client,
            localize('staff-management-system', 'err-inv-type', { types: dutyTypes.join(', ') })
        );
        return interaction.editReply(payload);
    }

    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'DUTY_SERVER_ACTION',
        summary: `Transferred all active shifts to ${targetType}`
    });
    if (!arCheck.allowed) {
        return interaction.editReply(buildV2NoticePayload('RED', null, arCheck.message));
    }

    const Shift = client.models['staff-management-system']['StaffShift'];
    const activeShifts = await Shift.findAll({
        where: { endTime: null },
        order: [['startTime', 'DESC']]
    });

    const byUser = new Map();
    for (const shift of activeShifts) {
        if (!byUser.has(shift.userId)) byUser.set(shift.userId, []);
        byUser.get(shift.userId).push(shift);
    }

    let transferredCount = 0;
    for (const [uid, shifts] of byUser.entries()) {
        await runWithUserLock(uid, async () => {
            const alreadyOnTarget = shifts.find(s => s.type === targetType);
            if (alreadyOnTarget) {
                for (const other of shifts) {
                    if (other.id !== alreadyOnTarget.id) {
                        if (other.id) {
                            cancelShiftTimers(other.id);
                            await deleteDutyMeta(client, getCheckinAnchorKey(other.id));
                        }
                        await other.destroy();
                    }
                }
                return;
            }
            const [primary, ...extras] = shifts;
            await primary.update({ type: targetType });
            for (const extra of extras) {
                if (extra.id) {
                    cancelShiftTimers(extra.id);
                    await deleteDutyMeta(client, getCheckinAnchorKey(extra.id));
                }
                await extra.destroy();
            }
            transferredCount++;
        });
    }

    scheduleLiveBoardUpdate(client, 'DUTY_PANEL');

    client.logger?.info?.(localize('staff-management-system', 'log-srv-transfer', {
        admin: interaction.user.tag || interaction.user.id,
        count: transferredCount,
        type: targetType
    }));

    const payload = await buildServerPanelPayload(
        client,
        localize('staff-management-system', 'succ-srv-transfer', { count: transferredCount, type: targetType })
    );
    return interaction.editReply(payload);
}

function buildPhraseModal(customId, titleKey) {
    const { phrase: confirmPhrase, label } = getConfirmModalStrings();

    const modal = new ModalBuilder()
        .setCustomId(customId)
        .setTitle(localize('staff-management-system', titleKey));
    modal.addComponents(
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('confirm')
                .setLabel(label)
                .setStyle(TextInputStyle.Paragraph)
                .setPlaceholder(confirmPhrase)
                .setRequired(true)
        )
    );
    return modal;
}

function isValidConfirmPhrase(input) {
    return String(input || '').trim() === getConfirmModalStrings().phrase;
}

async function handleServerVoidAllModal(client, interaction) {
    const permCheck = checkServerPanelPermission(client, interaction);
    if (permCheck) return permCheck;

    return interaction.showModal(buildPhraseModal('duty-mgmt_srv-voidall-submit', 'mod-srv-voidall-title'));
}

async function handleServerVoidAllSubmit(client, interaction) {
    const permCheck = checkServerPanelPermission(client, interaction);
    if (permCheck) return permCheck;

    if (!isValidConfirmPhrase(interaction.fields.getTextInputValue('confirm'))) {
        return interaction.reply({ content: localize('staff-management-system', 'err-conf-fail'), flags: MessageFlags.Ephemeral });
    }

    await ensureDeferred(interaction);

    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'DUTY_SERVER_ACTION',
        summary: 'Voided all active shifts server-wide'
    });
    if (!arCheck.allowed) {
        return replyOrEdit(interaction, { content: arCheck.message, flags: MessageFlags.Ephemeral });
    }

    const config = getConfig(client, 'shifts') || {};
    const Shift = client.models['staff-management-system']['StaffShift'];
    const Profile = client.models['staff-management-system']['StaffProfile'];

    const activeShifts = await Shift.findAll({ where: { endTime: null } });
    const affectedUserIds = [...new Set(activeShifts.map(s => s.userId))];

    const cleanupTasks = [
        Shift.destroy({ where: { endTime: null } }),
        Profile.update({ onDuty: false, onBreak: false, breakStartTime: null }, { where: { onDuty: true } })
    ];
    for (const s of activeShifts) {
        if (s.id) {
            cancelShiftTimers(s.id);
            cleanupTasks.push(deleteDutyMeta(client, getCheckinAnchorKey(s.id)));
        }
    }
    await Promise.all(cleanupTasks);

    if (config.onDutyRole && interaction.guild && affectedUserIds.length > 0) {
        await Promise.allSettled(affectedUserIds.map(async uid => {
            const member = await fetchMember(interaction.guild, uid);
            if (member) await member.roles.remove(config.onDutyRole).catch(e => logRoleError(client, 'remove', uid, e));
        }));
    }

    scheduleLiveBoardUpdate(client, 'DUTY_PANEL');

    client.logger?.info?.(localize('staff-management-system', 'log-srv-voidall', {
        admin: interaction.user.tag || interaction.user.id,
        count: activeShifts.length
    }));

    return replyOrEdit(interaction, {
        content: localize('staff-management-system', 'succ-srv-voidall', { count: activeShifts.length }),
        flags: MessageFlags.Ephemeral
    });
}

async function handleServerWipeModal(client, interaction) {
    const permCheck = checkServerPanelPermission(client, interaction);
    if (permCheck) return permCheck;

    const cooldownReadyAt = await getActiveWipeCooldown(client);
    if (cooldownReadyAt) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-srv-wipe-cd', { at: dateToDiscordTimestamp(cooldownReadyAt, 'R') }),
            flags: MessageFlags.Ephemeral
        });
    }

    return interaction.showModal(buildPhraseModal('duty-mgmt_srv-wipe-submit', 'mod-srv-wipe-title'));
}

async function buildDutyBackupData(client, guild) {
    const generalConfig = getConfig(client, 'configuration') || {};
    const Shift = client.models['staff-management-system']['StaffShift'];

    const staffRoleIds = new Set([
        ...(generalConfig.staffRoles || []),
        ...(generalConfig.supervisorRoles || []),
        ...(generalConfig.managementRoles || [])
    ]);

    let membersCollection = guild?.members?.cache || new Map();
    if (guild?.members?.fetch) {
        try {
            const fetched = await guild.members.fetch();
            if (fetched) membersCollection = fetched;
        } catch (e) {
            client.logger?.warn?.(localize('staff-management-system', 'log-wipe-members-fetch-fail', {
                error: e?.message || String(e)
            }));
        }
    }

    const allShifts = await Shift.findAll();
    const userTotals = new Map();
    const userByType = new Map();
    const shifts = [];

    for (const shift of allShifts) {
        const uid = shift.userId;
        if (!userTotals.has(uid)) {
            userTotals.set(uid, 0);
            userByType.set(uid, {});
        }
        if (shift.endTime && shift.duration !== null && shift.duration !== undefined) {
            const sec = Math.max(0, parseInt(shift.duration, 10) || 0);
            userTotals.set(uid, userTotals.get(uid) + sec);
            const t = shift.type || 'Staff';
            const typeMap = userByType.get(uid);
            typeMap[t] = (typeMap[t] || 0) + sec;
            shifts.push({
                userId: uid,
                type: t,
                startTime: shift.startTime ? new Date(shift.startTime).toISOString() : null,
                endTime: new Date(shift.endTime).toISOString(),
                duration: sec,
                breakCount: parseInt(shift.breakCount, 10) || 0,
                totalBreakSeconds: parseInt(shift.totalBreakSeconds, 10) || 0,
                breaks: typeof shift.breaks === 'string' ? shift.breaks : '[]',
                endReason: shift.endReason || null
            });
        }
    }

    const memberMap = new Map();
    const iterableMembers = typeof membersCollection.values === 'function'
        ? Array.from(membersCollection.values())
        : Object.values(membersCollection);

    for (const member of iterableMembers) {
        if (!member?.user || member.user.bot) continue;
        memberMap.set(member.user.id, member);
        const hasStaffRole = member.roles?.cache?.some?.(r => staffRoleIds.has(r.id));
        if (hasStaffRole && !userTotals.has(member.user.id)) {
            userTotals.set(member.user.id, 0);
            userByType.set(member.user.id, {});
        }
    }

    const entries = [];
    for (const [userId, totalSeconds] of userTotals.entries()) {
        const member = memberMap.get(userId);
        const tag = member?.user?.tag || member?.user?.username || `Unknown (${userId})`;
        entries.push({
            userId,
            tag,
            totalSeconds,
            byType: userByType.get(userId) || {}
        });
    }
    entries.sort((a, b) => b.totalSeconds - a.totalSeconds || a.tag.localeCompare(b.tag));

    const dateStr = new Date().toISOString().slice(0, 10);
    const lines = [
        `Duty Time Backup - ${guild?.name || client.guildID || 'Server'} (${new Date().toISOString()})`,
        `Total staff entries: ${entries.length}`,
        '------------------------------------------------------------'
    ];
    for (const entry of entries) {
        const breakdown = Object.entries(entry.byType)
            .filter(([, sec]) => sec > 0)
            .map(([t, sec]) => `${t}: ${formatDuration(sec)}`)
            .join(', ');
        lines.push(`${entry.tag} (${entry.userId}) - ${formatDuration(entry.totalSeconds)}${breakdown ? ` [${breakdown}]` : ''}`);
    }

    return {
        entries,
        shifts,
        fileName: `duty-backup-${dateStr}.txt`,
        buffer: Buffer.from(lines.join('\n'), 'utf-8'),
        iterableMembers
    };
}

async function handleServerWipeSubmit(client, interaction) {
    const permCheck = checkServerPanelPermission(client, interaction);
    if (permCheck) return permCheck;

    if (!isValidConfirmPhrase(interaction.fields.getTextInputValue('confirm'))) {
        return interaction.reply({ content: localize('staff-management-system', 'err-conf-fail'), flags: MessageFlags.Ephemeral });
    }

    const opKey = client.guildID || 'global';
    if (activeBackupOps.has(opKey)) {
        return interaction.reply({ content: localize('staff-management-system', 'err-srv-backup-in-progress'), flags: MessageFlags.Ephemeral });
    }
    activeBackupOps.add(opKey);
    let claimedCooldown = false;
    let prevWipeAt = null;

    try {
        await ensureDeferred(interaction);

        const cooldownReadyAt = await getActiveWipeCooldown(client);
        if (cooldownReadyAt) {
            return replyOrEdit(interaction, {
                content: localize('staff-management-system', 'err-srv-wipe-cd', { at: dateToDiscordTimestamp(cooldownReadyAt, 'R') }),
                flags: MessageFlags.Ephemeral
            });
        }

        const arCheck = await checkAndRecordAntiRaid(client, {
            interaction,
            action: 'DUTY_SERVER_ACTION',
            summary: 'Wiped all server duty time'
        });
        if (!arCheck.allowed) {
            return replyOrEdit(interaction, { content: arCheck.message, flags: MessageFlags.Ephemeral });
        }

        // Claim the wipe cooldown before building the backup so concurrent wipes cannot race through
        prevWipeAt = await getDutyMeta(client, 'lastServerWipeAt');
        const claimMs = Date.now();
        await setDutyMeta(client, 'lastServerWipeAt', claimMs);
        claimedCooldown = true;

        await replyOrEdit(interaction, {
            content: localize('staff-management-system', 'srv-wipe-making-backup'),
            flags: MessageFlags.Ephemeral
        });

        const config = getConfig(client, 'shifts') || {};
        const Shift = client.models['staff-management-system']['StaffShift'];
        const Profile = client.models['staff-management-system']['StaffProfile'];
        const guild = interaction.guild;

        // End all running shifts first so their elapsed duty time is saved in the backup
        const runningShifts = await Shift.findAll({ where: { endTime: null } });
        if (runningShifts.length > 0) {
            const runningProfiles = await Profile.findAll({ where: { userId: runningShifts.map(s => s.userId) } });
            const runningProfileMap = new Map(runningProfiles.map(p => [p.userId, p]));
            const endResults = await Promise.allSettled(runningShifts.map(shift => runWithUserLock(shift.userId, () =>
                finalizeActiveShift(
                    client,
                    shift,
                    runningProfileMap.get(shift.userId),
                    {
                        endReason: 'FORCE_END',
                        enforceMinDuration: false,
                        guild,
                        executorId: interaction.user.id
                    }
                )
            )));
            const failedEnds = endResults.filter(r => r.status === 'rejected');
            if (failedEnds.length > 0) {
                for (let i = 0; i < endResults.length; i++) {
                    if (endResults[i].status === 'rejected') {
                        client.logger?.error?.(localize('staff-management-system', 'log-srv-forceoff-shift-fail', {
                            id: runningShifts[i]?.id ?? 'unknown',
                            error: endResults[i].reason?.message || String(endResults[i].reason)
                        }));
                    }
                }
                await setDutyMeta(client, 'lastServerWipeAt', prevWipeAt ?? null);
                claimedCooldown = false;
                return interaction.editReply({
                    content: localize('staff-management-system', 'err-srv-wipe-forceoff-fail', { count: failedEnds.length })
                });
            }
        }

        const backupData = await buildDutyBackupData(client, guild);
        const { entries, shifts, fileName, buffer, iterableMembers } = backupData;

        // Keep up to MAX_STORED_BACKUPS (3) unexpired backups newest-first with strictly monotonic createdAt
        const existingBackups = await getAllValidBackups(client);
        const nowMs = Math.max(Date.now(), (existingBackups[0]?.createdAt || 0) + 1);
        const newBackup = {
            createdAt: nowMs,
            expiresAt: nowMs + BACKUP_TTL_MS,
            wipedBy: interaction.user.id,
            entries,
            shifts
        };

        const activeShifts = await Shift.findAll({ where: { endTime: null } });
        const onDutyUserIds = [...new Set(activeShifts.map(s => s.userId))];

        const commitWipe = async (transaction) => {
            const opts = transaction ? { transaction } : undefined;
            await writeBackupList(client, [newBackup, ...existingBackups], opts);
            await Shift.destroy({ where: {}, ...(opts || {}) });
            await Profile.update(
                { onDuty: false, onBreak: false, breakStartTime: null },
                { where: { onDuty: true }, ...(opts || {}) }
            );
            for (const s of activeShifts) {
                if (s.id) await deleteDutyMeta(client, getCheckinAnchorKey(s.id), opts);
            }
        };

        if (typeof Shift.sequelize?.transaction === 'function') {
            await Shift.sequelize.transaction(commitWipe);
        } else {
            await commitWipe(null);
        }
        claimedCooldown = false;

        for (const s of activeShifts) {
            if (s.id) cancelShiftTimers(s.id);
        }

        const admins = iterableMembers.filter(m =>
            m?.user && !m.user.bot && m.permissions?.has?.('Administrator')
        );

        const dmText = localize('staff-management-system', 'dm-srv-wipe-admin', {
            executor: `<@${interaction.user.id}>`,
            guild: guild?.name || 'Server',
            count: entries.length
        });
        const dmResults = await Promise.allSettled(admins.map(async adminMember => {
            try {
                const adminAttachment = new AttachmentBuilder(buffer, { name: fileName });
                await adminMember.user.send({ content: dmText, files: [adminAttachment] });
                return true;
            } catch (e) {
                client.logger?.warn?.(localize('staff-management-system', 'log-duty-dm-fail', {
                    user: adminMember.user.tag || adminMember.user.id,
                    error: e.message
                }));
                return false;
            }
        }));
        const dmCount = dmResults.filter(r => r.status === 'fulfilled' && r.value).length;

        if (config.onDutyRole && guild && onDutyUserIds.length > 0) {
            await Promise.allSettled(onDutyUserIds.map(async uid => {
                const member = await fetchMember(guild, uid);
                if (member) await member.roles.remove(config.onDutyRole).catch(e => logRoleError(client, 'remove', uid, e));
            }));
        }

        scheduleLiveBoardUpdate(client, 'DUTY_PANEL');
        scheduleLiveBoardUpdate(client, 'DUTY_LEADERBOARD');

        client.logger?.info?.(localize('staff-management-system', 'log-srv-wipe', {
            admin: interaction.user.tag || interaction.user.id,
            staffCount: entries.length,
            dmCount
        }));

        try {
            const replyAttachment = new AttachmentBuilder(buffer, { name: fileName });
            return await interaction.editReply({
                content: localize('staff-management-system', 'succ-srv-wipe', {
                    count: entries.length,
                    admins: dmCount
                }),
                files: [replyAttachment]
            });
        } catch (err) {
            if (err?.code !== 40005) throw err;
            client.logger?.warn?.(localize('staff-management-system', 'log-wipe-file-too-large', {
                error: err.message
            }));
            return interaction.editReply({
                content: localize('staff-management-system', 'succ-srv-wipe-no-file', {
                    count: entries.length,
                    admins: dmCount
                })
            });
        }
    } catch (e) {
        if (claimedCooldown) {
            await setDutyMeta(client, 'lastServerWipeAt', prevWipeAt ?? null).catch(() => {});
        }
        throw e;
    } finally {
        activeBackupOps.delete(opKey);
    }
}

async function handleServerRecoverConfirm(client, interaction) {
    const permCheck = checkServerPanelPermission(client, interaction);
    if (permCheck) return permCheck;

    const backups = await getAllValidBackups(client);
    if (backups.length === 0) {
        const payload = await buildServerPanelPayload(client, localize('staff-management-system', 'err-srv-no-backup'));
        return interaction.editReply(payload);
    }

    if (backups.length === 1) {
        const backup = backups[0];
        return interaction.editReply(buildV2NoticePayload(
            'GREEN',
            localize('staff-management-system', 'srv-recover-conf-title'),
            localize('staff-management-system', 'srv-recover-conf-desc', {
                count: backup.entries.length,
                created: dateToDiscordTimestamp(new Date(backup.createdAt), 'f')
            }),
            [buildQuickConfirmRow(`duty-mgmt_srv-recover-confirm_${backup.createdAt}`)]
        ));
    }

    const select = new StringSelectMenuBuilder()
        .setCustomId('duty-mgmt_srv-recover-select')
        .setPlaceholder(localize('staff-management-system', 'ph-srv-recover'));
    backups.forEach((b, idx) => {
        const dateLabel = new Date(b.createdAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
        select.addOptions({
            label: `#${idx + 1}: ${dateLabel} (${b.entries.length} staff)`.slice(0, 100),
            description: `Expires ${new Date(b.expiresAt).toISOString().slice(0, 10)}`.slice(0, 100),
            value: String(b.createdAt)
        });
    });

    const cancelRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('duty-mgmt_srv-cancel')
            .setLabel(localize('staff-management-system', 'btn-cancel'))
            .setStyle(ButtonStyle.Secondary)
    );

    return interaction.editReply(buildV2NoticePayload(
        'BLUE',
        localize('staff-management-system', 'srv-recover-sel-title'),
        localize('staff-management-system', 'srv-recover-sel-desc'),
        [new ActionRowBuilder().addComponents(select), cancelRow]
    ));
}

async function handleServerRecoverSelect(client, interaction) {
    const permCheck = checkServerPanelPermission(client, interaction);
    if (permCheck) return permCheck;

    const selectedTs = interaction.values?.[0];
    const backups = await getAllValidBackups(client);
    const backup = backups.find(b => String(b.createdAt) === String(selectedTs));
    if (!backup) {
        const payload = await buildServerPanelPayload(client, localize('staff-management-system', 'err-srv-no-backup'));
        return interaction.editReply(payload);
    }

    return interaction.editReply(buildV2NoticePayload(
        'GREEN',
        localize('staff-management-system', 'srv-recover-conf-title'),
        localize('staff-management-system', 'srv-recover-conf-desc', {
            count: backup.entries.length,
            created: dateToDiscordTimestamp(new Date(backup.createdAt), 'f')
        }),
        [buildQuickConfirmRow(`duty-mgmt_srv-recover-confirm_${backup.createdAt}`)]
    ));
}

async function handleServerRecoverExecute(client, interaction) {
    const permCheck = checkServerPanelPermission(client, interaction);
    if (permCheck) return permCheck;

    const opKey = client.guildID || 'global';
    if (activeBackupOps.has(opKey)) {
        return interaction.editReply(buildV2NoticePayload('RED', null, localize('staff-management-system', 'err-srv-backup-in-progress')));
    }
    activeBackupOps.add(opKey);

    try {
        const backups = await getAllValidBackups(client);
        const requestedTs = interaction.customId?.split('_')[2];
        const backup = requestedTs
            ? backups.find(b => String(b.createdAt) === String(requestedTs))
            : backups[0];
        if (!backup) {
            const payload = await buildServerPanelPayload(client, localize('staff-management-system', 'err-srv-no-backup'));
            return interaction.editReply(payload);
        }

        const arCheck = await checkAndRecordAntiRaid(client, {
            interaction,
            action: 'DUTY_SERVER_ACTION',
            summary: 'Restored server duty time backup'
        });
        if (!arCheck.allowed) {
            return interaction.editReply(buildV2NoticePayload('RED', null, arCheck.message));
        }

        const remainingBackups = backups.filter(b => b !== backup);
        const Shift = client.models['staff-management-system']['StaffShift'];
        const config = getConfig(client, 'shifts') || {};
        const defaultType = (config.dutyTypes && config.dutyTypes[0]) || 'Staff';
        const restoredUserIds = new Set();

        const rowsToInsert = [];
        if (Array.isArray(backup.shifts) && backup.shifts.length > 0) {
            for (const s of backup.shifts) {
                if (!s?.userId || s.duration === null || s.duration === undefined || s.duration < 0) continue;
                const endDate = s.endTime ? new Date(s.endTime) : new Date(backup.createdAt || Date.now());
                const startDate = s.startTime ? new Date(s.startTime) : new Date(endDate.getTime() - s.duration * 1000);
                rowsToInsert.push({
                    userId: s.userId,
                    startTime: startDate,
                    endTime: endDate,
                    duration: s.duration,
                    type: s.type || defaultType,
                    breakCount: s.breakCount || 0,
                    totalBreakSeconds: s.totalBreakSeconds || 0,
                    breaks: typeof s.breaks === 'string' ? s.breaks : '[]',
                    endReason: s.endReason || 'BACKUP_RESTORE'
                });
                restoredUserIds.add(s.userId);
            }
        } else {
            // Legacy backups lack per-shift dates; anchor to backup creation time instead of now
            const restoreEnd = backup.createdAt ? new Date(backup.createdAt) : new Date();
            for (const entry of backup.entries) {
                if (!entry?.userId || !entry.totalSeconds || entry.totalSeconds <= 0) continue;
                const typeEntries = Object.entries(entry.byType || {}).filter(([, sec]) => sec > 0);
                if (typeEntries.length > 0) {
                    for (const [type, sec] of typeEntries) {
                        rowsToInsert.push({
                            userId: entry.userId,
                            startTime: new Date(restoreEnd.getTime() - sec * 1000),
                            endTime: restoreEnd,
                            duration: sec,
                            type,
                            endReason: 'BACKUP_RESTORE'
                        });
                    }
                } else {
                    rowsToInsert.push({
                        userId: entry.userId,
                        startTime: new Date(restoreEnd.getTime() - entry.totalSeconds * 1000),
                        endTime: restoreEnd,
                        duration: entry.totalSeconds,
                        type: defaultType,
                        endReason: 'BACKUP_RESTORE'
                    });
                }
                restoredUserIds.add(entry.userId);
            }
        }

        const insertAll = async (transaction) => {
            const opts = transaction ? { transaction } : undefined;
            if (typeof Shift.bulkCreate === 'function') {
                if (rowsToInsert.length > 0) await Shift.bulkCreate(rowsToInsert, opts);
            } else {
                for (const row of rowsToInsert) await Shift.create(row, opts);
            }
        };

        if (typeof Shift.sequelize?.transaction === 'function') {
            await Shift.sequelize.transaction(async (transaction) => {
                await writeBackupList(client, remainingBackups, { transaction });
                await insertAll(transaction);
            });
        } else {
            await writeBackupList(client, remainingBackups);
            try {
                await insertAll(null);
            } catch (e) {
                await writeBackupList(client, backups);
                throw e;
            }
        }

        const restoredUsers = restoredUserIds.size;
        scheduleLiveBoardUpdate(client, 'DUTY_LEADERBOARD');

        client.logger?.info?.(localize('staff-management-system', 'log-srv-recover', {
            admin: interaction.user.tag || interaction.user.id,
            count: restoredUsers
        }));

        const payload = await buildServerPanelPayload(
            client,
            localize('staff-management-system', 'succ-srv-recover', { count: restoredUsers })
        );
        return interaction.editReply(payload);
    } finally {
        activeBackupOps.delete(opKey);
    }
}


const buttonHandlers = {
    handleDutyStartButton,
    handleDutyAdminSelect,
    handleDutyAdminAddTimeButton,
    handleDutyAdminRemoveTimeButton,
    handleDutyAdminRemoveTimeSubmit,
    handleDutyBreakButton,
    handleDutyEndButton,
    handleDutyDropdown,
    handleDutyHistPageButton,
    handleDutyLbPageButton,
    handleDutyAdminForceEnd,
    handleDutyAdminVoidActive,
    handleDutyAdminVoidAll,
    handleDutyAdminVoidAllSubmit,
    handleDutyAdminAddTimeSubmit,
    handleShiftEosReportButton,
    handleShiftCheckinButton,
    handlePanelOnDutyButton,
    handlePanelStartTypeSelect,
    handlePanelBreakButton,
    handlePanelOffDutyButton,
    handlePanelMyButton,
    handleServerSelect,
    handleServerCancel,
    handleServerForceOffConfirm,
    handleServerForceOffExecute,
    handleServerTransferStart,
    handleServerTransferSelect,
    handleServerTransferExecute,
    handleServerVoidAllModal,
    handleServerVoidAllSubmit,
    handleServerWipeModal,
    handleServerWipeSubmit,
    handleServerRecoverConfirm,
    handleServerRecoverSelect,
    handleServerRecoverExecute
};

const _test = {
    getLookbackDate,
    canUseDutyAdmin,
    canUseServerPanel,
    applyBreakElapsedToShift,
    parseShiftBreaks,
    computeTotalBreakSeconds,
    computeNetWorkedSeconds,
    getQuotaForMember,
    buildDutyBackupData,
    boardDebounceTimers
};

module.exports = {
    getLookbackDate,
    canUseDutyAdmin,
    canUseServerPanel,
    checkDutyAdminPermission,
    checkServerPanelPermission,
    applyBreakElapsedToShift,
    parseShiftBreaks,
    computeTotalBreakSeconds,
    computeNetWorkedSeconds,
    getQuotaForMember,
    finalizeActiveShift,
    runWithUserLock,
    cancelShiftTimers,
    deleteDutyMeta,
    scheduleShiftTimers,
    scheduleBreakTimers,
    restoreActiveDutyTimers,
    sendShiftEndDm,
    logShiftChange,
    buildDutyManagePayload,
    buildDutyTimePayload,
    buildLeaderboardPayload,
    buildShiftHistoryPayload,
    buildActiveShiftsPayload,
    buildDutyAdminPayload,
    buildServerPanelPayload,
    updateLiveLeaderboard,
    updateLiveDutyPanel,
    initDutyLiveBoards,
    scheduleLiveBoardUpdate,
    handleDutyStartButton,
    handleDutyBreakButton,
    handleDutyEndButton,
    handleDutyHistPageButton,
    handleDutyLbPageButton,
    handleDutyAdminSelect,
    handleDutyAdminForceEnd,
    handleDutyAdminVoidActive,
    handleDutyAdminVoidAll,
    handleDutyAdminVoidAllSubmit,
    handleDutyAdminAddTimeButton,
    handleDutyAdminAddTimeSubmit,
    handleDutyAdminRemoveTimeButton,
    handleDutyAdminRemoveTimeSubmit,
    handleShiftEosReportButton,
    handleShiftCheckinButton,
    handlePanelOnDutyButton,
    handlePanelStartTypeSelect,
    handlePanelBreakButton,
    handlePanelOffDutyButton,
    handlePanelMyButton,
    handleServerSelect,
    handleServerCancel,
    handleServerForceOffConfirm,
    handleServerForceOffExecute,
    handleServerTransferStart,
    handleServerTransferSelect,
    handleServerTransferExecute,
    handleServerVoidAllModal,
    handleServerVoidAllSubmit,
    handleServerWipeModal,
    handleServerWipeSubmit,
    handleServerRecoverConfirm,
    handleServerRecoverSelect,
    handleServerRecoverExecute,
    handleDutyDropdown,
    handleCommonDutyCommand,
    buttonHandlers,
    _test
};
