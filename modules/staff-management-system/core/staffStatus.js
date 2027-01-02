/**
 * Staff status tracking (LOA/RA) logic for the Staff Management module
 * @module staff-management-system
 * @author itskevinnn
 */

const {
    MessageFlags,
    EmbedBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle
} = require('discord.js');
const { Op } = require('sequelize');
const schedule = require('node-schedule');
const {
    formatDate,
    dateToDiscordTimestamp,
    embedTypeV2,
    embedTypeUntrusted
} = require('../../../src/functions/helpers');
const { localize } = require('../../../src/functions/localize');
const { protectMessage, unprotectMessage } = require('../../../src/functions/protectedMessages');
const { isFeatureDisabled } = require('./healthCheck');
const {
    getConfig,
    getSafeChannelId,
    parseDurationToDays,
    parseStartDateInput,
    formatStatusLabel,
    buildPaginationRow,
    applyFooter,
    checkStaffPermissions,
    canViewRecordsOf,
    fetchMember,
    fetchChannel,
    fetchUser,
    prepareEmbedTemplate
} = require('./localHelpers');
const { checkAndRecordAntiRaid } = require('./antiRaid');

const inFlightExtensions = new Set();
const creatingStatusUsers = new Set();

function capEmbedValue(text, max = 1024) {
    const str = String(text ?? '');
    return str.length > max ? `${str.slice(0, max - 3)}...` : str;
}

async function stripRoleFromSuspendedProfile(StaffProfile, userId, roleId) {
    if (!StaffProfile?.findByPk || !roleId) return;
    const profile = await StaffProfile.findByPk(userId);
    if (!profile?.isSuspended || !profile.suspendedRoles) return;
    try {
        const parsed = JSON.parse(profile.suspendedRoles);
        if (!Array.isArray(parsed) || !parsed.includes(roleId)) return;
        const filtered = parsed.filter(id => id !== roleId);
        await profile.update({ suspendedRoles: JSON.stringify(filtered) });
    } catch {
        // Leave suspendedRoles untouched if malformed
    }
}

async function syncAfterStatusEnded(client, req, member) {
    const statusCfg = getConfig(client, 'status') || {};
    const LoaRequest = client.models['staff-management-system']['LoaRequest'];
    const StaffProfile = client.models['staff-management-system']['StaffProfile'];
    const otherActive = LoaRequest?.findOne
        ? await LoaRequest.findOne({
            where: {
                userId: req.userId,
                status: { [Op.in]: ACTIVE_DB_STATUSES },
                endDate: { [Op.gt]: new Date() },
                ...(req.id !== undefined ? { id: { [Op.ne]: req.id } } : {})
            },
            order: [['createdAt', 'DESC']]
        })
        : null;

    await StaffProfile.update(
        { activityStatus: otherActive ? otherActive.type : 'ACTIVE' },
        { where: { userId: req.userId } }
    );

    const roleId = statusCfg[req.type === 'LOA' ? 'loaRole' : 'raRole'];
    const otherRoleId = otherActive ? statusCfg[otherActive.type === 'LOA' ? 'loaRole' : 'raRole'] : null;
    if (roleId && roleId !== otherRoleId) {
        const profile = StaffProfile?.findByPk ? await StaffProfile.findByPk(req.userId) : null;
        if (profile?.isSuspended) {
            await stripRoleFromSuspendedProfile(StaffProfile, req.userId, roleId);
        } else if (member) {
            await member.roles.remove(roleId).catch(() => {});
        }
    }
}

const ACTIVE_DB_STATUSES = ['ACTIVE', 'APPROVED'];
const OPEN_DB_STATUSES = ['PENDING', 'SCHEDULED', 'ACTIVE', 'APPROVED'];
const TERMINAL_DB_STATUSES = ['EXPIRED', 'ENDED_EARLY', 'CANCELLED', 'DENIED', 'ENDED'];
const STATUS_ICONS = {
    PENDING: '🕐',
    SCHEDULED: '🗓️',
    ACTIVE: '✅',
    APPROVED: '✅',
    EXPIRED: '⌛',
    ENDED_EARLY: '⏹️',
    ENDED: '⏹️',
    CANCELLED: '🚫',
    DENIED: '❌'
};

function formatNote(note) {
    return note && String(note).trim() ? String(note).trim() : localize('staff-management-system', 'label-na');
}

function getApproverText(req) {
    if (req.status === 'PENDING') return localize('staff-management-system', 'label-na');
    if (req.approverId) return `<@${req.approverId}>`;
    if (req.status === 'CANCELLED') return localize('staff-management-system', 'label-na');
    return localize('staff-management-system', 'label-auto');
}

function cancelStatusJobs(requestId) {
    for (const kind of ['start', 'reminder', 'expiry']) {
        const job = schedule.scheduledJobs[`staff-mgmt-status-${kind}-${requestId}`];
        if (job) job.cancel();
    }
}

// ---------- Status DM's and logging ----------
async function sendStatusDm(user, type, dmType, data = {}) {
    const label = type === 'LOA' ? 'LoA' : 'RA';
    const viewCmd = type === 'LOA' ? '`/staff-status loa view`' : '`/staff-status ra view`';
    const startFmt = data.startDate ? dateToDiscordTimestamp(new Date(data.startDate), 'F') : '';
    const endFmt = data.endDate ? dateToDiscordTimestamp(new Date(data.endDate), 'F') : '';

    const messages = {
        approved: {
            title: 'dm-appr-title',
            color: 'Green',
            desc: 'dm-appr-desc',
            params: { label, approver: data.approver, endFmt, viewCmd }
        },
        scheduled: {
            title: 'dm-sched-title',
            color: 'Blue',
            desc: 'dm-sched-desc',
            params: { label, approver: data.approver, startFmt, endFmt, viewCmd }
        },
        started: {
            title: 'dm-started-title',
            color: 'Green',
            desc: 'dm-started-desc',
            params: { label, endFmt, viewCmd }
        },
        denied: {
            title: 'dm-deny-title',
            color: 'Red',
            desc: 'dm-deny-desc',
            params: { label, denier: data.denier, reason: data.reason }
        },
        extended: {
            title: 'dm-ext-title',
            color: 'Yellow',
            desc: 'dm-ext-desc',
            params: { label, extender: data.extender, days: data.days, endFmt, reason: data.reason, viewCmd }
        },
        ext_denied: {
            title: 'dm-ext-deny-title',
            color: 'Red',
            desc: 'dm-ext-deny-desc',
            params: { label, denier: data.denier, reason: data.reason }
        },
        ended_early: {
            title: 'dm-early-title',
            color: 'Red',
            desc: 'dm-early-desc',
            params: { label, ender: data.ender, reason: data.reason }
        },
        ended: {
            title: 'dm-end-title',
            color: 'Black',
            desc: 'dm-end-desc',
            params: { label }
        }
    };

    const msg = messages[dmType];
    if (!msg) return;

    const embed = applyFooter(user.client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', msg.title, msg.params))
        .setDescription(localize('staff-management-system', msg.desc, msg.params))
        .setColor(msg.color)
    );

    try {
        await user.send({ embeds: [embed.toJSON()] });
    } catch (e) {
        user.client.logger.error(localize('staff-management-system', 'log-stat-dm-error', { e: e.message, u: user.tag }));
    }
}

async function sendExpiryReminderDm(client, request) {
    const statusConfig = getConfig(client, 'status');
    if (!statusConfig?.enableExpiryReminder || !statusConfig?.expiryReminderMessage) return;

    const user = await fetchUser(client, request.userId);
    if (!user) return;

    const label = request.type === 'LOA' ? 'LoA' : 'RA';
    const hours = statusConfig.reminderHoursBefore || 24;
    const placeholders = {
        '%user%': user.toString(),
        '%username%': user.username || request.userId,
        '%type%': label,
        '%hours%': String(hours),
        '%start-date%': dateToDiscordTimestamp(new Date(request.startDate), 'F'),
        '%end-date%': dateToDiscordTimestamp(new Date(request.endDate), 'F'),
        '%reason%': request.reason || localize('staff-management-system', 'none-provided'),
        '%note%': formatNote(request.note)
    };

    const msgOpts = await embedTypeUntrusted(prepareEmbedTemplate(statusConfig.expiryReminderMessage), placeholders, ['%reason%', '%note%']);
    if (!msgOpts) return;
    if (msgOpts.content?.trim() === '') delete msgOpts.content;

    try {
        await user.send(msgOpts);
    } catch (e) {
        client.logger.error(localize('staff-management-system', 'log-status-reminder-fail', { error: e.message }));
    }
}

function isStatusTypeEnabled(config, type) {
    if (!config?.enableStatusSystem) return false;
    return type === 'LOA' ? !!config.enableLoa : !!config.enableRa;
}

async function logStatusChange(client, type, action, data) {
    const statusConfig = getConfig(client, 'status');
    if (!statusConfig?.logStatusChanges) return;

    const channelId = getSafeChannelId(statusConfig.statusChangeLogChannel)
        || getSafeChannelId(getConfig(client, 'configuration')?.generalLogChannel);
    if (!channelId) return;

    const guild = client.guilds.cache.get(client.guildID);
    const channel = await fetchChannel(guild, channelId);
    if (!channel) return;

    const label = type === 'LOA' ? 'LoA' : 'RA';
    const targetUserObj = data.targetUser || await fetchUser(client, data.userId);
    const mention = targetUserObj ? targetUserObj.toString() : `<@${data.userId}>`;
    const username = targetUserObj ? targetUserObj.username : data.userId;

    const embed = new EmbedBuilder().setThumbnail(targetUserObj?.displayAvatarURL({ dynamic: true }) || null);

    if (action === 'start') {
        embed.setTitle(localize('staff-management-system', 'log-start-title', { label, username }))
            .setColor('Green')
            .setDescription(localize('staff-management-system', 'log-start-desc', {
                label,
                mention,
                apprText: data.approverId ? ` ${localize('staff-management-system', 'label-appr-by')}: <@${data.approverId}>.` : ''
            }))
            .addFields({
                name: localize('staff-management-system', 'log-info-hdr', { label }),
                value: capEmbedValue(
                    `**${localize('staff-management-system', 'general-start')}:** ${dateToDiscordTimestamp(new Date(data.startDate), 'F')}\n` +
                    `**${localize('staff-management-system', 'general-end')}:** ${dateToDiscordTimestamp(new Date(data.endDate), 'F')}\n` +
                    `**${localize('staff-management-system', 'general-rsn')}:** ${data.reason || localize('staff-management-system', 'none-provided')}\n` +
                    `**${localize('staff-management-system', 'label-note')}:** ${formatNote(data.note)}`
                )
            });
    } else if (action === 'end') {
        embed.setTitle(localize('staff-management-system', 'log-end-title', { label, username }))
            .setColor('Red')
            .setDescription(localize('staff-management-system', 'log-end-desc', { label, mention }))
            .addFields({
                name: localize('staff-management-system', 'log-info-hdr', { label }),
                value: capEmbedValue(
                    `**${localize('staff-management-system', 'general-started')}:** ${dateToDiscordTimestamp(new Date(data.startDate), 'F')}\n` +
                    `**${localize('staff-management-system', 'general-ended')}:** ${dateToDiscordTimestamp(new Date(), 'F')}\n` +
                    `**${localize('staff-management-system', 'general-req-reason')}:** ${data.reqReason}\n` +
                    `**${localize('staff-management-system', 'label-note')}:** ${formatNote(data.note)}\n` +
                    `**${localize('staff-management-system', 'general-rsn')}:** ${data.reason || localize('staff-management-system', 'none-provided')}`
                )
            });
    } else if (action === 'adjusted') {
        embed.setTitle(localize('staff-management-system', 'log-adj-title', { label, username }))
            .setColor('Yellow')
            .setDescription(localize('staff-management-system', 'log-adj-desc', { label, mention, executor: data.executorId }))
            .addFields({ name: localize('staff-management-system', 'log-changes'), value: capEmbedValue(data.changesText) });
    }

    applyFooter(client, embed);
    try {
        await channel.send({ embeds: [embed.toJSON()] });
    } catch (e) {
        client.logger.error(localize('staff-management-system', 'log-status-adj-error', { e: e.message }));
    }
}

// ----- Status meta & live boards -----
const getStatusMeta = (type) => ({
    isLoa: type === 'LOA',
    label: type === 'LOA' ? 'LoA' : 'RA',
    enableKey: type === 'LOA' ? 'enableLoa' : 'enableRa',
    roleKey: type === 'LOA' ? 'loaRole' : 'raRole',
    maxDaysKey: type === 'LOA' ? 'loaMaxDays' : 'raMaxDays',
    color: type === 'LOA' ? 'Green' : 'Orange',
    activeText: localize('staff-management-system', type === 'LOA' ? 'status-active-loa' : 'status-active-ra'),
    histTitle: localize('staff-management-system', type === 'LOA' ? 'status-hist-loa' : 'status-hist-ra'),
    actionPrefix: type === 'LOA' ? 'loa' : 'ra'
});

function buildStatusBoardComponents(type) {
    const meta = getStatusMeta(type);
    return [new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`staff-mgmt_board-req_${meta.actionPrefix}`)
            .setLabel(localize('staff-management-system', 'btn-board-req', { label: meta.label }))
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId(`staff-mgmt_board-view_${meta.actionPrefix}`)
            .setLabel(localize('staff-management-system', 'btn-board-view', { label: meta.label }))
            .setStyle(ButtonStyle.Secondary)
    ).toJSON()];
}

async function updateStatusBoard(client, type) {
    const boardKey = type === 'LOA' ? 'loaBoard' : 'raBoard';
    if (isFeatureDisabled(client, boardKey) || isFeatureDisabled(client, 'db:LoaRequest') || isFeatureDisabled(client, 'db:StatusListMessage')) return;
    const statusConfig = getConfig(client, 'status');
    if (!isStatusTypeEnabled(statusConfig, type)) return;

    const StatusListMessage = client.models?.['staff-management-system']?.['StatusListMessage'];
    const LoaRequest = client.models?.['staff-management-system']?.['LoaRequest'];
    if (!StatusListMessage || !LoaRequest) return;

    const channelId = getSafeChannelId(type === 'LOA' ? statusConfig.loaBoardChannel : statusConfig.raBoardChannel);
    if (!channelId) return;

    const guild = client.guilds.cache.get(client.guildID);
    const channel = guild
        ? await fetchChannel(guild, channelId)
        : (client.channels?.cache?.get?.(channelId) || await client.channels?.fetch?.(channelId).catch(() => null));
    if (!channel) return;

    const meta = getStatusMeta(type);
    try {
        const [record] = await StatusListMessage.findOrCreate({
            where: { type },
            defaults: { type, channelId: channel.id }
        });

        if (record.channelId !== channel.id) {
            if (record.messageId) unprotectMessage(client, record.channelId, record.messageId);
            await record.update({ channelId: channel.id, messageId: null });
        }

        const existingMsg = record.messageId
            ? await channel.messages.fetch(record.messageId).catch(() => null)
            : null;
        if (existingMsg) protectMessage(client, channel.id, existingMsg.id);
        else if (record.messageId) unprotectMessage(client, channel.id, record.messageId);

        const now = new Date();
        const activeRows = await LoaRequest.findAll({
            where: {
                type,
                status: { [Op.in]: ACTIVE_DB_STATUSES },
                startDate: { [Op.lte]: now },
                endDate: { [Op.gt]: now }
            },
            order: [['endDate', 'ASC']]
        });

        const listLines = activeRows.map(r =>
            `• <@${r.userId}> - ${localize('staff-management-system', 'label-end')}: ${formatDate(r.endDate)}`
        );
        let listText = listLines.length ? listLines.join('\n') : localize('staff-management-system', 'info-none');
        if (listText.length > 3500) listText = `${listText.slice(0, 3490)}\n...`;

        const template = prepareEmbedTemplate(type === 'LOA' ? statusConfig.loaBoardMessage : statusConfig.raBoardMessage);
        const msgOpts = (await embedTypeV2(template, {
            '%list%': listText,
            '%count%': String(activeRows.length),
            '%type%': meta.label
        })) || { embeds: [] };

        if (msgOpts.content?.trim() === '') delete msgOpts.content;
        msgOpts.components = buildStatusBoardComponents(type);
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
    } catch (e) {
        client.logger.error(localize('staff-management-system', 'log-board-update-fail', { type, error: e.message }));
    }
}

async function updateAllStatusBoards(client) {
    await Promise.all([
        updateStatusBoard(client, 'LOA'),
        updateStatusBoard(client, 'RA')
    ]);
}

// ---------- Lifecycle transitions & scheduling ----------
async function activateStatusRequest(client, request, opts = {}) {
    const statusConfig = getConfig(client, 'status') || {};
    const roleId = statusConfig[request.type === 'LOA' ? 'loaRole' : 'raRole'];

    const StaffProfile = client.models['staff-management-system']['StaffProfile'];
    await Promise.all([
        request.status !== 'ACTIVE' ? request.update({ status: 'ACTIVE' }) : Promise.resolve(),
        StaffProfile?.upsert ? StaffProfile.upsert({ userId: request.userId, activityStatus: request.type }) : Promise.resolve()
    ]);

    const member = opts.member || await fetchMember(client.guilds.cache.get(client.guildID), request.userId);
    const profile = StaffProfile?.findByPk ? await StaffProfile.findByPk(request.userId) : null;
    if (member && roleId && !profile?.isSuspended) await member.roles.add(roleId).catch(() => {});

    scheduleStatusReminder(client, request);
    scheduleStatusExpiry(client, request);

    await Promise.all([
        logStatusChange(client, request.type, 'start', {
            userId: request.userId,
            targetUser: opts.user || member?.user,
            startDate: request.startDate,
            endDate: request.endDate,
            reason: request.reason,
            note: request.note,
            approverId: opts.approverId !== undefined ? opts.approverId : request.approverId
        }),
        updateStatusBoard(client, request.type)
    ]);
    return member;
}

async function expireStatusRequest(client, req) {
    cancelStatusJobs(req.id);
    const LoaRequest = client.models['staff-management-system']['LoaRequest'];
    if (typeof LoaRequest.update === 'function' && req.id !== undefined) {
        const res = await LoaRequest.update(
            { status: 'EXPIRED' },
            { where: { id: req.id, status: { [Op.in]: ['ACTIVE', 'APPROVED', 'SCHEDULED'] } } }
        );
        const affected = Array.isArray(res) ? res[0] : res;
        if (affected === 0) return;
        req.status = 'EXPIRED';
    } else {
        await req.update({ status: 'EXPIRED' });
    }
    const member = await fetchMember(client.guilds.cache.get(client.guildID), req.userId);
    await syncAfterStatusEnded(client, req, member);

    const sideTasks = [
        logStatusChange(client, req.type, 'end', {
            userId: req.userId,
            startDate: req.startDate,
            reason: localize('staff-management-system', 'status-expired-auto'),
            reqReason: req.reason,
            note: req.note
        }),
        updateStatusBoard(client, req.type)
    ];

    if (member) {
        sideTasks.push(sendStatusDm(member.user, req.type, 'ended'));
    }

    await Promise.all(sideTasks);
}

function scheduleStatusStart(client, request) {
    const jobName = `staff-mgmt-status-start-${request.id}`;
    if (schedule.scheduledJobs[jobName]) schedule.scheduledJobs[jobName].cancel();

    schedule.scheduleJob(jobName, new Date(request.startDate), async () => {
        try {
            const req = await client.models['staff-management-system']['LoaRequest'].findByPk(request.id);
            if (!req || req.status !== 'SCHEDULED') return;
            if (new Date(req.endDate) <= new Date()) {
                await expireStatusRequest(client, req);
                return;
            }
            const member = await activateStatusRequest(client, req);
            if (member) {
                await sendStatusDm(member.user, req.type, 'started', { endDate: req.endDate });
            }
        } catch (e) {
            client.logger.error(localize('staff-management-system', 'log-status-start-fail', { error: e.message }));
        }
    });
}

function scheduleStatusReminder(client, request) {
    const jobName = `staff-mgmt-status-reminder-${request.id}`;
    if (schedule.scheduledJobs[jobName]) schedule.scheduledJobs[jobName].cancel();

    const statusConfig = getConfig(client, 'status');
    const hours = Number(statusConfig?.reminderHoursBefore || 0);
    if (!statusConfig?.enableExpiryReminder || hours <= 0 || request.reminderSent) return;
    if (!ACTIVE_DB_STATUSES.includes(request.status)) return;

    const endMs = new Date(request.endDate).getTime();
    if (endMs <= Date.now()) return;

    const remindAt = new Date(endMs - hours * 60 * 60 * 1000);
    const fire = async () => {
        const req = await client.models['staff-management-system']['LoaRequest'].findByPk(request.id);
        if (!req || !ACTIVE_DB_STATUSES.includes(req.status) || req.reminderSent) return;
        if (new Date(req.endDate) <= new Date()) return;
        await req.update({ reminderSent: true });
        await sendExpiryReminderDm(client, req);
    };

    if (remindAt.getTime() <= Date.now()) {
        fire().catch(e => client.logger.error(localize('staff-management-system', 'log-status-reminder-fail', { error: e.message })));
        return;
    }

    schedule.scheduleJob(jobName, remindAt, async () => {
        try {
            await fire();
        } catch (e) {
            client.logger.error(localize('staff-management-system', 'log-status-reminder-fail', { error: e.message }));
        }
    });
}

function scheduleStatusExpiry(client, request) {
    const jobName = `staff-mgmt-status-expiry-${request.id}`;
    if (schedule.scheduledJobs[jobName]) schedule.scheduledJobs[jobName].cancel();

    schedule.scheduleJob(jobName, new Date(request.endDate), async () => {
        try {
            const req = await client.models['staff-management-system']['LoaRequest'].findByPk(request.id);
            if (!req || !['ACTIVE', 'APPROVED', 'SCHEDULED'].includes(req.status) || new Date(req.endDate) > new Date()) return;
            await expireStatusRequest(client, req);
        } catch (e) {
            client.logger.error(localize('staff-management-system', 'log-status-expiry-fail', { error: e.message }));
        }
    });
}

// ---------- Request, view, list & manage ----------
async function handleStatusRequest(client, interaction, type, durationInput, reason, startDateInput = null, noteInput = null) {
    const config = getConfig(client, 'status');
    const isLoa = type === 'LOA';
    if (!isStatusTypeEnabled(config, type)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-status-disabled', { type }) });
    }
    if (!checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'staff')) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-gen-no-perm') });
    }

    const days = parseDurationToDays(durationInput?.trim());
    if (!days || isNaN(days) || days <= 0) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-invalid-duration') });
    }

    const maxDays = (isLoa ? config.loaMaxDays : config.raMaxDays) || (isLoa ? 60 : 30);
    if (days > maxDays) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-duration-max', { max: maxDays }) });
    }

    const cleanReason = String(reason || '').trim();
    if (!cleanReason) {
        return interaction.editReply({
            content: localize('staff-management-system', 'err-empty-field', {
                field: localize('staff-management-system', 'general-rsn')
            })
        });
    }
    if (cleanReason.length > 1024) {
        return interaction.editReply({
            content: localize('staff-management-system', 'err-field-too-long', {
                field: localize('staff-management-system', 'general-rsn'),
                max: 1024
            })
        });
    }
    const cleanNoteCheck = noteInput && String(noteInput).trim() ? String(noteInput).trim() : null;
    if (cleanNoteCheck && cleanNoteCheck.length > 1024) {
        return interaction.editReply({
            content: localize('staff-management-system', 'err-field-too-long', {
                field: localize('staff-management-system', 'label-note'),
                max: 1024
            })
        });
    }

    const parsedStart = parseStartDateInput(startDateInput);
    if (parsedStart.error) {
        return interaction.editReply({ content: localize('staff-management-system', parsedStart.error) });
    }

    const lockKey = `${interaction.user.id}:${type}`;
    if (creatingStatusUsers.has(lockKey)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-status-exists', { type }) });
    }
    creatingStatusUsers.add(lockKey);
    try {
        const LoaRequest = client.models['staff-management-system']['LoaRequest'];
        if (await LoaRequest.findOne({
            where: {
                userId: interaction.user.id,
                type,
                status: { [Op.in]: OPEN_DB_STATUSES },
                endDate: { [Op.gt]: new Date() }
            }
        })) {
            return interaction.editReply({ content: localize('staff-management-system', 'err-status-exists', { type }) });
        }

        const { startDate, isFuture } = parsedStart;
        const endDate = new Date(startDate.getTime() + days * 24 * 60 * 60 * 1000);
        const cleanNote = cleanNoteCheck;
        const needsApproval = isLoa ? config.requireLoaApproval !== false : config.requireRaApproval !== false;
        const initialStatus = needsApproval ? 'PENDING' : (isFuture ? 'SCHEDULED' : 'ACTIVE');

        const reqPayload = {
            userId: interaction.user.id,
            type,
            reason: cleanReason,
            note: cleanNote,
            startDate,
            endDate,
            status: initialStatus,
            reminderSent: false
        };
        const created = await LoaRequest.create(reqPayload);
        const req = created && created.userId ? created : { ...reqPayload, ...(created || {}) };

        if (needsApproval) {
            const logChannelId = getSafeChannelId(config.statusLogChannel);
            const channel = logChannelId ? await fetchChannel(interaction.guild, logChannelId) : null;
            if (!channel) {
                if (typeof created?.destroy === 'function') await created.destroy().catch(() => {});
                return interaction.editReply({
                    content: localize('staff-management-system', 'err-status-log-send')
                });
            }
            const embed = new EmbedBuilder()
                .setTitle(localize('staff-management-system', 'status-request-title', { type }))
                .setColor('Blue')
                .setAuthor({ name: `Request ID: ${req.id}` })
                .addFields(
                    { name: localize('staff-management-system', 'status-req-user'), value: interaction.user.toString(), inline: true },
                    { name: localize('staff-management-system', 'status-req-duration'), value: `${days} ${localize('staff-management-system', 'label-days')}`, inline: true },
                    { name: localize('staff-management-system', 'general-start'), value: formatDate(startDate), inline: true },
                    { name: localize('staff-management-system', 'general-end'), value: formatDate(endDate), inline: true },
                    { name: localize('staff-management-system', 'general-rsn'), value: cleanReason },
                    { name: localize('staff-management-system', 'label-note'), value: formatNote(cleanNote) }
                );

            applyFooter(client, embed);
            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`staff-mgmt_approve_${req.id}`).setLabel(localize('staff-management-system', 'btn-approve')).setStyle(ButtonStyle.Success),
                new ButtonBuilder().setCustomId(`staff-mgmt_deny_${req.id}`).setLabel(localize('staff-management-system', 'btn-deny')).setStyle(ButtonStyle.Danger)
            );
            const sentMsg = await channel.send({ embeds: [embed.toJSON()], components: [row.toJSON()] }).catch(() => null);
            if (!sentMsg) {
                if (typeof created?.destroy === 'function') await created.destroy().catch(() => {});
                return interaction.editReply({
                    content: localize('staff-management-system', 'err-status-log-send')
                });
            }
            if (typeof req.update === 'function') {
                await req.update({ logChannelId: channel.id, logMessageId: sentMsg.id }).catch(() => {});
            }
        }

        if (!needsApproval) {
            if (initialStatus === 'ACTIVE') {
                await activateStatusRequest(client, req, { member: interaction.member, user: interaction.user, approverId: null });
            } else {
                scheduleStatusStart(client, req);
                scheduleStatusExpiry(client, req);
            }
        }

        const stateText = needsApproval
            ? localize('staff-management-system', 'state-pending')
            : (isFuture
                ? localize('staff-management-system', 'state-scheduled', { date: dateToDiscordTimestamp(startDate, 'D') })
                : localize('staff-management-system', 'state-auto'));

        await interaction.editReply({
            content: localize('staff-management-system', 'success-status-request', { type, state: stateText })
        });
    } finally {
        creatingStatusUsers.delete(lockKey);
    }
}

function buildStatusViewPayload(client, viewerUser, targetUser, type, request, totalCount = 0) {
    const meta = getStatusMeta(type);
    const isOwner = viewerUser && viewerUser.id === targetUser.id;
    const colorMap = {
        ACTIVE: meta.color,
        APPROVED: meta.color,
        SCHEDULED: 'Blue',
        PENDING: 'Yellow'
    };
    const days = Math.max(1, Math.round((new Date(request.endDate).getTime() - new Date(request.startDate).getTime()) / (24 * 60 * 60 * 1000)));
    const icon = STATUS_ICONS[request.status] || '❓';
    const statusLabel = formatStatusLabel(request.status);

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'view-status-title', { label: meta.label, username: targetUser.username }))
        .setColor(colorMap[request.status] || 'Grey')
        .setThumbnail(targetUser.displayAvatarURL({ dynamic: true }))
        .setDescription(localize('staff-management-system', 'view-status-desc', {
            status: `${icon} ${statusLabel}`,
            label: meta.label,
            historyCount: totalCount
        }))
        .addFields(
            { name: localize('staff-management-system', 'label-stat'), value: statusLabel, inline: true },
            { name: localize('staff-management-system', 'label-duration'), value: `${days} ${localize('staff-management-system', 'label-days')}`, inline: true },
            { name: localize('staff-management-system', 'label-appr-by'), value: getApproverText(request), inline: true },
            { name: localize('staff-management-system', 'general-start'), value: formatDate(request.startDate), inline: true },
            { name: localize('staff-management-system', 'label-end'), value: formatDate(request.endDate), inline: true },
            { name: localize('staff-management-system', 'general-rsn'), value: request.reason || localize('staff-management-system', 'info-none') },
            { name: localize('staff-management-system', 'label-note'), value: formatNote(request.note) }
        )
    );

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`staff-mgmt_req-cancel_${request.id}`)
            .setLabel(localize('staff-management-system', 'btn-cancel-req'))
            .setStyle(ButtonStyle.Danger)
            .setDisabled(!isOwner || !['PENDING', 'SCHEDULED'].includes(request.status)),
        new ButtonBuilder()
            .setCustomId(`staff-mgmt_req-ext_${request.id}`)
            .setLabel(localize('staff-management-system', 'btn-req-extend'))
            .setStyle(ButtonStyle.Primary)
            .setDisabled(!isOwner || !['ACTIVE', 'APPROVED', 'SCHEDULED'].includes(request.status)),
        new ButtonBuilder()
            .setCustomId(`staff-mgmt_${meta.actionPrefix}-hist_${targetUser.id}_1`)
            .setLabel(localize('staff-management-system', 'btn-view-history'))
            .setEmoji('📜')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(totalCount === 0)
    );

    return { embeds: [embed.toJSON()], components: [row.toJSON()] };
}

async function handleStatusView(client, interaction, type, targetUser) {
    const user = targetUser || interaction.user;
    if (!canViewRecordsOf(interaction, user, client)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-gen-no-perm') });
    }
    const isSelf = !targetUser || user.id === interaction.user.id;
    const meta = getStatusMeta(type);
    const LoaRequest = client.models['staff-management-system']['LoaRequest'];
    const request = await LoaRequest.findOne({
        where: {
            userId: user.id,
            type,
            status: { [Op.in]: OPEN_DB_STATUSES },
            endDate: { [Op.gt]: new Date() }
        },
        order: [['createdAt', 'DESC']]
    });

    if (!request) {
        return interaction.editReply({
            content: isSelf
                ? localize('staff-management-system', 'no-active-status-self', { label: meta.label })
                : localize('staff-management-system', 'no-active-status', { user: user.username, label: meta.label })
        });
    }

    const totalCount = await LoaRequest.count({ where: { userId: user.id, type } });
    const payload = buildStatusViewPayload(client, interaction.user, user, type, request, totalCount);
    await interaction.editReply(payload);
}

async function handleStatusList(client, interaction, type, filter) {
    const config = getConfig(client, 'status');
    if (!isStatusTypeEnabled(config, type)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-status-disabled', { type }) });
    }
    if (!checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'staff')) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-gen-no-perm') });
    }
    const LoaRequest = client.models['staff-management-system']['LoaRequest'];
    const now = new Date();
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 60);

    const whereClause = { type };
    let title = `${type} List`;

    if (filter === 'active') {
        whereClause.status = { [Op.in]: ACTIVE_DB_STATUSES };
        whereClause.endDate = { [Op.gt]: now };
        title += localize('staff-management-system', 'filter-active');
    } else if (filter === 'scheduled') {
        whereClause.status = 'SCHEDULED';
        whereClause.endDate = { [Op.gt]: now };
        title += localize('staff-management-system', 'filter-scheduled');
    } else if (filter === 'expired') {
        whereClause.status = { [Op.in]: ['EXPIRED', 'ENDED_EARLY', 'ENDED', 'APPROVED', 'ACTIVE'] };
        whereClause.endDate = { [Op.between]: [cutoff, now] };
        title += localize('staff-management-system', 'filter-expired');
    } else {
        whereClause.status = { [Op.in]: [...OPEN_DB_STATUSES, ...TERMINAL_DB_STATUSES] };
        whereClause.endDate = { [Op.gte]: cutoff };
        title += localize('staff-management-system', 'filter-history');
    }

    const rows = await LoaRequest.findAll({ where: whereClause, order: [['endDate', 'DESC']], limit: 25 });
    if (rows.length === 0) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-no-recs') });
    }

    const lines = rows.map(r => {
        const icon = STATUS_ICONS[r.status] || '❓';
        const startLine = r.startDate ? `${localize('staff-management-system', 'general-start')}: ${formatDate(r.startDate)}\n` : '';
        return `**<@${r.userId}>** ${icon} (${formatStatusLabel(r.status)})\n` +
            startLine +
            `${localize('staff-management-system', 'label-end')}: ${formatDate(r.endDate)}`;
    });
    let description = '';
    for (const line of lines) {
        const next = description ? `${description}\n\n${line}` : line;
        if (next.length > 4090) {
            description = `${description}\n...`;
            break;
        }
        description = next;
    }

    const embed = new EmbedBuilder()
        .setTitle(title)
        .setColor('Blue')
        .setDescription(description || localize('staff-management-system', 'info-none'));

    applyFooter(client, embed);
    await interaction.editReply({ embeds: [embed.toJSON()] });
}

async function handleStatusManage(client, interaction, targetMember, type) {
    const config = getConfig(client, 'status');
    const meta = getStatusMeta(type);
    if (!isStatusTypeEnabled(config, type)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-status-disabled', { type }) });
    }

    if (!checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'supervisor')) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-gen-no-perm') });
    }

    const LoaRequest = client.models['staff-management-system']['LoaRequest'];
    const activeRequest = await LoaRequest.findOne({
        where: {
            userId: targetMember.user.id,
            type,
            status: { [Op.in]: OPEN_DB_STATUSES },
            endDate: { [Op.gt]: new Date() }
        },
        order: [['createdAt', 'DESC']]
    });
    const totalCount = await LoaRequest.count({ where: { userId: targetMember.user.id, type } });

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'manage-status-title', { label: meta.label, username: targetMember.user.username }))
        .setThumbnail(targetMember.user.displayAvatarURL({ dynamic: true }))
        .setColor(activeRequest ? meta.color : 'Grey')
        .setDescription(localize('staff-management-system', 'manage-stat-desc', {
            status: activeRequest ? meta.activeText : localize('staff-management-system', 'no-act-stat', { label: meta.label }),
            label: meta.label,
            count: Math.max(0, totalCount - (activeRequest ? 1 : 0))
        }))
    );

    embed.addFields({
        name: localize('staff-management-system', 'manage-active-details', { label: meta.label }),
        value: activeRequest
            ? capEmbedValue(
                `**${localize('staff-management-system', 'general-start')}:** ${formatDate(activeRequest.startDate)}\n` +
                `**${localize('staff-management-system', 'general-end')}:** ${formatDate(activeRequest.endDate)}\n` +
                `**${localize('staff-management-system', 'label-stat')}:** ${formatStatusLabel(activeRequest.status)}\n` +
                `**${localize('staff-management-system', 'label-appr-by')}:** ${getApproverText(activeRequest)}\n` +
                `**${localize('staff-management-system', 'general-rsn')}:** ${activeRequest.reason || localize('staff-management-system', 'info-none')}\n` +
                `**${localize('staff-management-system', 'label-note')}:** ${formatNote(activeRequest.note)}`
            )
            : localize('staff-management-system', 'manage-no-active-user', { label: meta.label })
    });

    const p = meta.actionPrefix;
    const rid = activeRequest?.id ?? 'none';
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`staff-mgmt_${p}-end_${rid}`)
            .setLabel(localize('staff-management-system', 'btn-end-early', { label: meta.label }))
            .setEmoji('🚫').setStyle(ButtonStyle.Danger)
            .setDisabled(!activeRequest),
        new ButtonBuilder()
            .setCustomId(`staff-mgmt_${p}-extend_${rid}`)
            .setLabel(localize('staff-management-system', 'btn-extend', { label: meta.label }))
            .setEmoji('⏳').setStyle(ButtonStyle.Primary)
            .setDisabled(!activeRequest),
        new ButtonBuilder()
            .setCustomId(`staff-mgmt_${p}-hist_${targetMember.user.id}_1`)
            .setLabel(localize('staff-management-system', 'btn-view-history'))
            .setEmoji('📜').setStyle(ButtonStyle.Secondary)
            .setDisabled(totalCount === 0)
    );
    await interaction.editReply({ embeds: [embed.toJSON()], components: [row.toJSON()] });
}

// ---------- Supervisor end / extend / history ----------
async function handleStatusEnd(interaction, type) {
    if (interaction.client && !checkStaffPermissions(interaction.member, getConfig(interaction.client, 'configuration'), 'supervisor')) {
        return interaction.reply({ content: localize('staff-management-system', 'err-gen-no-perm'), flags: MessageFlags.Ephemeral });
    }
    const meta = getStatusMeta(type);
    const requestId = interaction.customId.split('_')[2];
    if (requestId === 'none') {
        return interaction.reply({ content: localize('staff-management-system', 'err-no-active-end', { label: meta.label }), flags: MessageFlags.Ephemeral });
    }

    const modal = new ModalBuilder()
        .setCustomId(`staff-mgmt_${meta.actionPrefix}-end-submit_${requestId}`)
        .setTitle(localize('staff-management-system', 'modal-end-early-title', { label: meta.label }));
    modal.addComponents(new ActionRowBuilder().addComponents(
        new TextInputBuilder()
            .setCustomId('end_reason')
            .setLabel(localize('staff-management-system', 'modal-end-early-reason'))
            .setStyle(TextInputStyle.Paragraph)
            .setMaxLength(1000)
            .setRequired(true)
    ));
    return interaction.showModal(modal);
}

async function handleStatusEndSubmit(client, interaction, type) {
    if (!checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'supervisor')) {
        return interaction.reply({ content: localize('staff-management-system', 'err-gen-no-perm'), flags: MessageFlags.Ephemeral });
    }
    const reason = String(interaction.fields.getTextInputValue('end_reason') || '').trim();
    if (!reason) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-empty-field', { field: localize('staff-management-system', 'general-rsn') }),
            flags: MessageFlags.Ephemeral
        });
    }
    if (reason.length > 1024) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-field-too-long', { field: localize('staff-management-system', 'general-rsn'), max: 1024 }),
            flags: MessageFlags.Ephemeral
        });
    }
    await interaction.deferUpdate();

    const meta = getStatusMeta(type);
    const LoaRequest = client.models['staff-management-system']['LoaRequest'];
    const request = await LoaRequest.findByPk(interaction.customId.split('_')[2]);
    if (!request || TERMINAL_DB_STATUSES.includes(request.status)) {
        return interaction.followUp({ content: localize('staff-management-system', 'err-stat-inact', { label: meta.label }), flags: MessageFlags.Ephemeral });
    }

    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'STATUS_ADMIN_ACTION',
        targetId: request.userId,
        summary: `Ended ${type} request #${request.id} early for <@${request.userId}>`
    });
    if (!arCheck.allowed) {
        return interaction.followUp({ content: arCheck.message, flags: MessageFlags.Ephemeral });
    }

    cancelStatusJobs(request.id);
    if (typeof LoaRequest.update === 'function') {
        const res = await LoaRequest.update(
            { status: 'ENDED_EARLY', endDate: new Date() },
            { where: { id: request.id, status: { [Op.in]: OPEN_DB_STATUSES } } }
        );
        const affected = Array.isArray(res) ? res[0] : res;
        if (affected === 0) {
            return interaction.followUp({ content: localize('staff-management-system', 'err-stat-inact', { label: meta.label }), flags: MessageFlags.Ephemeral });
        }
    } else {
        await request.update({ status: 'ENDED_EARLY', endDate: new Date() });
    }
    const member = await fetchMember(interaction.guild, request.userId);
    await syncAfterStatusEnded(client, request, member);

    const sideTasks = [
        logStatusChange(client, type, 'end', {
            userId: request.userId,
            startDate: request.startDate,
            reason,
            reqReason: request.reason,
            note: request.note
        }),
        updateStatusBoard(client, type)
    ];
    if (member) {
        sideTasks.push(sendStatusDm(member.user, type, 'ended_early', { ender: interaction.user.tag, reason }));
    }
    await Promise.all(sideTasks);

    const updatedEmbed = EmbedBuilder.from(interaction.message.embeds[0])
        .setColor('Grey')
        .setDescription(localize('staff-management-system', 'status-ended-embed-desc', { label: meta.label, user: interaction.user.tag, reason }).slice(0, 4096))
        .spliceFields(0, 1, {
            name: localize('staff-management-system', 'manage-active-details', { label: meta.label }),
            value: localize('staff-management-system', 'manage-no-active-user', { label: meta.label })
        });

    const p = meta.actionPrefix;
    const disabledRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`${p}-end-done`).setLabel(localize('staff-management-system', 'btn-end-early', { label: meta.label })).setEmoji('🚫').setStyle(ButtonStyle.Danger).setDisabled(true),
        new ButtonBuilder().setCustomId(`${p}-extend-done`).setLabel(localize('staff-management-system', 'btn-extend', { label: meta.label })).setEmoji('⏳').setStyle(ButtonStyle.Primary).setDisabled(true),
        new ButtonBuilder().setCustomId(`staff-mgmt_${p}-hist_${request.userId}_1`).setLabel(localize('staff-management-system', 'btn-view-history')).setEmoji('📜').setStyle(ButtonStyle.Secondary)
    );
    return interaction.editReply({ embeds: [updatedEmbed.toJSON()], components: [disabledRow.toJSON()] });
}

async function handleStatusExtend(interaction, type) {
    if (interaction.client && !checkStaffPermissions(interaction.member, getConfig(interaction.client, 'configuration'), 'supervisor')) {
        return interaction.reply({ content: localize('staff-management-system', 'err-gen-no-perm'), flags: MessageFlags.Ephemeral });
    }
    const meta = getStatusMeta(type);
    const requestId = interaction.customId.split('_')[2];
    if (requestId === 'none') {
        return interaction.reply({ content: localize('staff-management-system', 'err-no-active-extend', { label: meta.label }), flags: MessageFlags.Ephemeral });
    }

    const modal = new ModalBuilder()
        .setCustomId(`staff-mgmt_${meta.actionPrefix}-extend-submit_${requestId}`)
        .setTitle(localize('staff-management-system', 'modal-extend-title', { label: meta.label }));
    modal.addComponents(
        new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('extend_days').setLabel(localize('staff-management-system', 'modal-extend-days')).setStyle(TextInputStyle.Short).setPlaceholder('7').setRequired(true)
        ),
        new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('extend_reason').setLabel(localize('staff-management-system', 'modal-extend-reason')).setStyle(TextInputStyle.Paragraph).setMaxLength(1000).setRequired(true)
        )
    );
    return interaction.showModal(modal);
}

async function applyExtension(client, request, days, reason, executor) {
    const meta = getStatusMeta(request.type);
    const oldEndDate = new Date(request.endDate);
    const newEndDate = new Date(oldEndDate.getTime() + days * 24 * 60 * 60 * 1000);
    await request.update({ endDate: newEndDate, reminderSent: false });
    request.endDate = newEndDate;
    request.reminderSent = false;

    scheduleStatusReminder(client, request);
    scheduleStatusExpiry(client, request);

    const member = await fetchMember(client.guilds.cache.get(client.guildID), request.userId);
    await Promise.all([
        updateStatusBoard(client, request.type),
        member
            ? sendStatusDm(member.user, request.type, 'extended', {
                extender: executor.tag,
                days,
                endDate: newEndDate,
                reason
            })
            : Promise.resolve(),
        logStatusChange(client, request.type, 'adjusted', {
            userId: request.userId,
            executorId: executor.id,
            changesText: localize('staff-management-system', 'status-adjusted-log', {
                label: meta.label,
                newEnd: dateToDiscordTimestamp(newEndDate, 'F'),
                oldEnd: dateToDiscordTimestamp(oldEndDate, 'F'),
                reason
            })
        })
    ]);
    return newEndDate;
}

async function handleStatusExtendSubmit(client, interaction, type) {
    if (!checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'supervisor')) {
        return interaction.reply({ content: localize('staff-management-system', 'err-gen-no-perm'), flags: MessageFlags.Ephemeral });
    }
    await interaction.deferUpdate();

    const meta = getStatusMeta(type);
    const request = await client.models['staff-management-system']['LoaRequest'].findByPk(interaction.customId.split('_')[2]);
    if (!request || TERMINAL_DB_STATUSES.includes(request.status)) {
        return interaction.followUp({ content: localize('staff-management-system', 'err-stat-inact', { label: meta.label }), flags: MessageFlags.Ephemeral });
    }
    if (request.userId === interaction.user.id) {
        return interaction.followUp({ content: localize('staff-management-system', 'err-self-action'), flags: MessageFlags.Ephemeral });
    }

    const days = parseInt(interaction.fields.getTextInputValue('extend_days'), 10);
    const reason = String(interaction.fields.getTextInputValue('extend_reason') || '').trim();
    if (!reason) {
        return interaction.followUp({ content: localize('staff-management-system', 'err-empty-field', { field: localize('staff-management-system', 'general-rsn') }), flags: MessageFlags.Ephemeral });
    }
    if (isNaN(days) || days <= 0 || days > 180) {
        return interaction.followUp({ content: localize('staff-management-system', 'err-inv-dur'), flags: MessageFlags.Ephemeral });
    }

    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'STATUS_ADMIN_ACTION',
        targetId: request.userId,
        summary: `Extended ${type} request #${request.id} for <@${request.userId}>`
    });
    if (!arCheck.allowed) {
        return interaction.followUp({ content: arCheck.message, flags: MessageFlags.Ephemeral });
    }

    const newEndDate = await applyExtension(client, request, days, reason, interaction.user);
    const updatedEmbed = EmbedBuilder.from(interaction.message.embeds[0]).spliceFields(0, 1, {
        name: localize('staff-management-system', 'manage-active-details', { label: meta.label }),
        value: capEmbedValue(localize('staff-management-system', 'mod-stat-ext', {
            s: formatDate(request.startDate),
            e: formatDate(newEndDate),
            d: days,
            t: formatStatusLabel(request.status),
            a: getApproverText(request),
            r: request.reason || localize('staff-management-system', 'info-none')
        }))
    });
    return interaction.editReply({
        embeds: [updatedEmbed.toJSON()],
        components: interaction.message.components.map(c => c.toJSON())
    });
}

async function generateStatusHistoryResponse(client, targetUser, page = 1, type) {
    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const meta = getStatusMeta(type);
    const limit = 5;
    const offset = (safePage - 1) * limit;

    const { count, rows } = await client.models['staff-management-system']['LoaRequest'].findAndCountAll({
        where: { userId: targetUser.id, type },
        order: [['createdAt', 'DESC']],
        limit,
        offset
    });
    if (count === 0) {
        return { content: localize('staff-management-system', 'info-no-status-history', { label: meta.label }), flags: MessageFlags.Ephemeral };
    }

    const totalPages = Math.ceil(count / limit) || 1;
    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(`${meta.histTitle} - ${targetUser.username}`)
        .setThumbnail(targetUser.displayAvatarURL({ dynamic: true }))
        .setColor(meta.color)
        .setDescription(localize('staff-management-system', 'status-history-desc', { count: rows.length, total: count, label: meta.label }))
    );

    rows.forEach((req, index) => embed.addFields({
        name: `${STATUS_ICONS[req.status] ?? '❓'} ${meta.label} #${offset + index + 1} - ${formatStatusLabel(req.status)}`,
        value: capEmbedValue(
            `**${localize('staff-management-system', 'general-start')}:** ${formatDate(req.startDate)}\n` +
            `**${localize('staff-management-system', 'general-end')}:** ${formatDate(req.endDate)}\n` +
            `**${localize('staff-management-system', 'label-appr-by')}:** ${getApproverText(req)}\n` +
            `**${localize('staff-management-system', 'general-rsn')}:** ${req.reason || localize('staff-management-system', 'info-none')}\n` +
            `**${localize('staff-management-system', 'label-note')}:** ${formatNote(req.note)}`
        )
    }));
    embed.addFields({ name: '\u200b', value: localize('staff-management-system', 'page-count', { page: safePage, total: totalPages }) });

    const row = buildPaginationRow(
        `staff-mgmt_${meta.actionPrefix}-hist_${targetUser.id}_${safePage - 1}`,
        `${meta.actionPrefix}_hist_page_count`,
        `staff-mgmt_${meta.actionPrefix}-hist_${targetUser.id}_${safePage + 1}`,
        safePage,
        totalPages
    );
    return { embeds: [embed.toJSON()], components: [row.toJSON()] };
}

async function handleStatusHistPage(client, interaction, type) {
    const parts = interaction.customId.split('_');
    const targetUser = await fetchUser(client, parts[2]);
    if (!targetUser) {
        return interaction.reply({ content: localize('staff-management-system', 'err-gen-no-user'), flags: MessageFlags.Ephemeral });
    }

    const payload = await generateStatusHistoryResponse(client, targetUser, parseInt(parts[3], 10), type);
    if (payload.content) return interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
    return interaction.message?.embeds?.[0]?.title?.startsWith(getStatusMeta(type).histTitle)
        ? interaction.update(payload)
        : interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
}

// ---------- Request approval / denial, user actions & live board interactions ----------
async function handleStatusApproveButton(client, interaction, requestId) {
    const LoaRequest = client.models['staff-management-system']['LoaRequest'];
    const configuration = getConfig(client, 'configuration');
    if (!checkStaffPermissions(interaction.member, configuration, 'supervisor')) {
        return interaction.reply({ content: localize('staff-management-system', 'err-gen-no-perm'), flags: MessageFlags.Ephemeral });
    }
    await interaction.deferUpdate();

    const request = await LoaRequest.findByPk(requestId);
    if (!request) return interaction.followUp({ content: localize('staff-management-system', 'err-no-req'), flags: MessageFlags.Ephemeral });
    if (request.status !== 'PENDING') {
        return interaction.followUp({ content: localize('staff-management-system', 'err-req-hndl', { status: formatStatusLabel(request.status) }), flags: MessageFlags.Ephemeral });
    }
    if (request.userId === interaction.user.id) {
        return interaction.followUp({ content: localize('staff-management-system', 'err-self-action'), flags: MessageFlags.Ephemeral });
    }

    const now = new Date();
    if (new Date(request.endDate) <= now) {
        if (typeof LoaRequest.update === 'function') {
            await LoaRequest.update({ status: 'EXPIRED' }, { where: { id: request.id, status: 'PENDING' } });
        } else {
            await request.update({ status: 'EXPIRED' });
        }
        return interaction.followUp({ content: localize('staff-management-system', 'err-req-expired'), flags: MessageFlags.Ephemeral });
    }

    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'STATUS_ADMIN_ACTION',
        targetId: request.userId,
        summary: `Approved ${request.type} request #${request.id} for <@${request.userId}>`
    });
    if (!arCheck.allowed) {
        return interaction.followUp({ content: arCheck.message, flags: MessageFlags.Ephemeral });
    }

    const isFuture = new Date(request.startDate) > now;
    const nextStatus = isFuture ? 'SCHEDULED' : 'ACTIVE';
    if (typeof LoaRequest.update === 'function') {
        const res = await LoaRequest.update(
            { status: nextStatus, approverId: interaction.user.id },
            { where: { id: request.id, status: 'PENDING' } }
        );
        const affected = Array.isArray(res) ? res[0] : res;
        if (affected === 0) {
            return interaction.followUp({
                content: localize('staff-management-system', 'err-req-hndl', { status: formatStatusLabel(nextStatus) }),
                flags: MessageFlags.Ephemeral
            });
        }
    } else {
        await request.update({ status: nextStatus, approverId: interaction.user.id });
    }
    request.status = nextStatus;
    request.approverId = interaction.user.id;

    if (isFuture) {
        scheduleStatusStart(client, request);
        scheduleStatusExpiry(client, request);

        const member = await fetchMember(interaction.guild, request.userId);
        if (member) {
            await sendStatusDm(member.user, request.type, 'scheduled', {
                approver: interaction.user.tag,
                startDate: request.startDate,
                endDate: request.endDate
            });
        }
    } else {
        const member = await activateStatusRequest(client, request, { approverId: interaction.user.id });
        if (member) {
            await sendStatusDm(member.user, request.type, 'approved', {
                approver: interaction.user.tag,
                endDate: request.endDate
            });
        }
    }

    const embed = EmbedBuilder.from(interaction.message.embeds[0])
        .setColor(isFuture ? 'Blue' : 'Green')
        .addFields({
            name: localize('staff-management-system', 'general-stat'),
            value: localize('staff-management-system', isFuture ? 'status-sched-by' : 'req-appr-by', { user: interaction.user.tag })
        });
    return interaction.editReply({ embeds: [embed.toJSON()], components: [] });
}

async function handleStatusDenyButton(client, interaction, requestId) {
    const LoaRequest = client.models['staff-management-system']['LoaRequest'];
    if (!checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'supervisor')) {
        return interaction.reply({ content: localize('staff-management-system', 'err-gen-no-perm'), flags: MessageFlags.Ephemeral });
    }
    const request = await LoaRequest.findByPk(requestId);
    if (!request) return interaction.reply({ content: localize('staff-management-system', 'err-no-req'), flags: MessageFlags.Ephemeral });
    if (request.status !== 'PENDING') {
        return interaction.reply({ content: localize('staff-management-system', 'err-req-hndl', { status: formatStatusLabel(request.status) }), flags: MessageFlags.Ephemeral });
    }
    if (request.userId === interaction.user.id) {
        return interaction.reply({ content: localize('staff-management-system', 'err-self-action'), flags: MessageFlags.Ephemeral });
    }

    const modal = new ModalBuilder().setCustomId(`staff-mgmt_loa-deny_${requestId}`).setTitle(localize('staff-management-system', 'mod-deny-req'));
    modal.addComponents(new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('reason').setLabel(localize('staff-management-system', 'general-rsn')).setStyle(TextInputStyle.Paragraph).setMaxLength(1000).setRequired(true)
    ));
    return interaction.showModal(modal);
}

async function handleStatusDenySubmit(client, interaction, requestId) {
    if (!checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'supervisor')) {
        return interaction.reply({ content: localize('staff-management-system', 'err-gen-no-perm'), flags: MessageFlags.Ephemeral });
    }

    const reason = String(interaction.fields.getTextInputValue('reason') || '').trim();
    if (!reason) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-empty-field', { field: localize('staff-management-system', 'general-rsn') }),
            flags: MessageFlags.Ephemeral
        });
    }
    if (reason.length > 1024) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-field-too-long', {
                field: localize('staff-management-system', 'general-rsn'),
                max: 1024
            }),
            flags: MessageFlags.Ephemeral
        });
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const LoaRequest = client.models['staff-management-system']['LoaRequest'];
    const request = await LoaRequest.findByPk(requestId);
    if (!request) return interaction.editReply({ content: localize('staff-management-system', 'err-no-req') });
    if (request.status !== 'PENDING') {
        return interaction.editReply({ content: localize('staff-management-system', 'err-req-hndl', { status: formatStatusLabel(request.status) }) });
    }
    if (request.userId === interaction.user.id) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-self-action') });
    }

    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'STATUS_ADMIN_ACTION',
        targetId: request.userId,
        summary: `Denied ${request.type} request #${request.id} for <@${request.userId}>`
    });
    if (!arCheck.allowed) {
        return interaction.editReply({ content: arCheck.message });
    }

    if (typeof LoaRequest.update === 'function') {
        const res = await LoaRequest.update(
            { status: 'DENIED', approverId: interaction.user.id, rejectionReason: reason },
            { where: { id: request.id, status: 'PENDING' } }
        );
        const affected = Array.isArray(res) ? res[0] : res;
        if (affected === 0) {
            return interaction.editReply({
                content: localize('staff-management-system', 'err-req-hndl', { status: formatStatusLabel('DENIED') })
            });
        }
    } else {
        await request.update({ status: 'DENIED', approverId: interaction.user.id, rejectionReason: reason });
    }
    const member = await fetchMember(interaction.guild, request.userId);
    if (member) await sendStatusDm(member.user, request.type, 'denied', { denier: interaction.user.tag, reason });

    const embed = EmbedBuilder.from(interaction.message.embeds[0])
        .setColor('Red')
        .addFields(
            { name: localize('staff-management-system', 'general-stat'), value: localize('staff-management-system', 'req-deny-by', { user: interaction.user.tag }) },
            { name: localize('staff-management-system', 'general-rsn'), value: reason }
        );
    await interaction.message.edit({ embeds: [embed.toJSON()], components: [] }).catch(() => {});

    return interaction.editReply({ content: localize('staff-management-system', 'req-deny-by', { user: interaction.user.tag }) });
}

async function handleRequestCancel(client, interaction) {
    const requestId = interaction.customId.split('_')[2];
    const LoaRequest = client.models['staff-management-system']['LoaRequest'];
    const canDefer = typeof interaction.deferUpdate === 'function';
    if (canDefer) await interaction.deferUpdate();
    const respondErr = (content) => canDefer
        ? interaction.followUp({ content, flags: MessageFlags.Ephemeral })
        : interaction.reply({ content, flags: MessageFlags.Ephemeral });

    const request = await LoaRequest.findByPk(requestId);
    if (!request) return respondErr(localize('staff-management-system', 'err-no-req'));
    if (request.userId !== interaction.user.id) {
        return respondErr(localize('staff-management-system', 'err-not-owner-req'));
    }
    if (!['PENDING', 'SCHEDULED'].includes(request.status)) {
        return respondErr(localize('staff-management-system', 'err-req-cannot-cancel'));
    }

    if (typeof LoaRequest.update === 'function') {
        const res = await LoaRequest.update(
            { status: 'CANCELLED' },
            { where: { id: request.id, status: { [Op.in]: ['PENDING', 'SCHEDULED'] } } }
        );
        const affected = Array.isArray(res) ? res[0] : res;
        if (affected === 0) {
            return respondErr(localize('staff-management-system', 'err-req-cannot-cancel'));
        }
    } else {
        await request.update({ status: 'CANCELLED' });
    }
    cancelStatusJobs(request.id);
    request.status = 'CANCELLED';

    if (request.logMessageId) {
        const logChanId = request.logChannelId || getSafeChannelId(getConfig(client, 'status')?.statusLogChannel);
        const guild = client.guilds.cache.get(client.guildID);
        const logChan = await fetchChannel(guild, logChanId);
        const logMsg = logChan ? await logChan.messages.fetch(request.logMessageId).catch(() => null) : null;
        if (logMsg && logMsg.embeds?.[0]) {
            const cancelledEmbed = EmbedBuilder.from(logMsg.embeds[0])
                .setColor('Red')
                .addFields({
                    name: localize('staff-management-system', 'general-stat'),
                    value: localize('staff-management-system', 'req-cancelled-by', { user: interaction.user.tag })
                });
            await logMsg.edit({ embeds: [cancelledEmbed.toJSON()], components: [] }).catch(() => {});
        }
    }

    await updateStatusBoard(client, request.type);

    const totalCount = await LoaRequest.count({ where: { userId: request.userId, type: request.type } });
    const payload = buildStatusViewPayload(client, interaction.user, interaction.user, request.type, request, totalCount);
    const out = {
        content: localize('staff-management-system', 'succ-req-cancelled', { label: getStatusMeta(request.type).label }),
        ...payload
    };
    return canDefer ? interaction.editReply(out) : interaction.update(out);
}

async function handleUserExtendButton(client, interaction) {
    const requestId = interaction.customId.split('_')[2];
    const request = await client.models['staff-management-system']['LoaRequest'].findByPk(requestId);
    if (!request) return interaction.reply({ content: localize('staff-management-system', 'err-no-req'), flags: MessageFlags.Ephemeral });
    if (request.userId !== interaction.user.id) {
        return interaction.reply({ content: localize('staff-management-system', 'err-not-owner-req'), flags: MessageFlags.Ephemeral });
    }
    if (!['ACTIVE', 'APPROVED', 'SCHEDULED'].includes(request.status) || new Date(request.endDate) <= new Date()) {
        return interaction.reply({ content: localize('staff-management-system', 'err-stat-inact', { label: getStatusMeta(request.type).label }), flags: MessageFlags.Ephemeral });
    }

    const statusConfig = getConfig(client, 'status');
    const meta = getStatusMeta(request.type);
    const maxDays = statusConfig[meta.maxDaysKey] || (meta.isLoa ? 60 : 30);

    const modal = new ModalBuilder()
        .setCustomId(`staff-mgmt_req-ext-submit_${request.id}`)
        .setTitle(localize('staff-management-system', 'modal-req-ext-title', { label: meta.label }));
    modal.addComponents(
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('extend_days')
                .setLabel(localize('staff-management-system', 'modal-req-ext-days', { max: maxDays }))
                .setStyle(TextInputStyle.Short)
                .setPlaceholder('7')
                .setRequired(true)
        ),
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('extend_reason')
                .setLabel(localize('staff-management-system', 'modal-extend-reason'))
                .setStyle(TextInputStyle.Paragraph)
                .setMaxLength(1000)
                .setRequired(true)
        )
    );
    return interaction.showModal(modal);
}

async function handleUserExtendSubmit(client, interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const requestId = interaction.customId.split('_')[2];
    const request = await client.models['staff-management-system']['LoaRequest'].findByPk(requestId);
    if (!request) return interaction.editReply({ content: localize('staff-management-system', 'err-no-req') });
    if (request.userId !== interaction.user.id) return interaction.editReply({ content: localize('staff-management-system', 'err-not-owner-req') });

    const meta = getStatusMeta(request.type);
    if (!['ACTIVE', 'APPROVED', 'SCHEDULED'].includes(request.status) || new Date(request.endDate) <= new Date()) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-stat-inact', { label: meta.label }) });
    }

    const statusConfig = getConfig(client, 'status');
    const maxDays = statusConfig[meta.maxDaysKey] || (meta.isLoa ? 60 : 30);
    const days = parseInt(interaction.fields.getTextInputValue('extend_days'), 10);
    const reason = String(interaction.fields.getTextInputValue('extend_reason') || '').trim();
    if (!reason) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-empty-field', { field: localize('staff-management-system', 'general-rsn') }) });
    }
    if (isNaN(days) || days <= 0 || days > maxDays) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-ext-max-days', { max: maxDays }) });
    }
    if (reason.length > 1024) {
        return interaction.editReply({
            content: localize('staff-management-system', 'err-field-too-long', {
                field: localize('staff-management-system', 'general-rsn'),
                max: 1024
            })
        });
    }

    const needsApproval = meta.isLoa ? statusConfig.requireLoaApproval !== false : statusConfig.requireRaApproval !== false;
    const newEndDate = new Date(new Date(request.endDate).getTime() + days * 24 * 60 * 60 * 1000);

    if (!needsApproval) {
        const totalMs = newEndDate.getTime() - new Date(request.startDate).getTime();
        if (Number.isFinite(totalMs) && totalMs > maxDays * 24 * 60 * 60 * 1000) {
            return interaction.editReply({
                content: localize('staff-management-system', 'err-ext-total-max', {
                    label: meta.label,
                    max: maxDays
                })
            });
        }
        await applyExtension(client, request, days, reason, interaction.user);
        return interaction.editReply({
            content: localize('staff-management-system', 'succ-ext-applied', {
                label: meta.label,
                days,
                endFmt: dateToDiscordTimestamp(newEndDate, 'F')
            })
        });
    }

    const logChannelId = getSafeChannelId(statusConfig.statusLogChannel);
    const channel = logChannelId ? await fetchChannel(interaction.guild, logChannelId) : null;
    if (!channel) {
        return interaction.editReply({
            content: localize('staff-management-system', 'err-status-log-send')
        });
    }

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'ext-request-title', { label: meta.label }))
        .setColor('Blue')
        .setAuthor({ name: `Request ID: ${request.id}` })
        .addFields(
            { name: localize('staff-management-system', 'status-req-user'), value: interaction.user.toString(), inline: true },
            { name: localize('staff-management-system', 'ext-req-days'), value: `+${days} ${localize('staff-management-system', 'label-days')}`, inline: true },
            { name: localize('staff-management-system', 'ext-req-cur-end'), value: formatDate(request.endDate), inline: true },
            { name: localize('staff-management-system', 'ext-req-new-end'), value: formatDate(newEndDate), inline: true },
            { name: localize('staff-management-system', 'general-rsn'), value: reason }
        )
    );
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`staff-mgmt_ext-appr_${request.id}_${days}`).setLabel(localize('staff-management-system', 'btn-approve')).setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`staff-mgmt_ext-deny_${request.id}`).setLabel(localize('staff-management-system', 'btn-deny')).setStyle(ButtonStyle.Danger)
    );
    const sentExt = await channel.send({ embeds: [embed.toJSON()], components: [row.toJSON()] }).catch(() => null);
    if (!sentExt) {
        return interaction.editReply({
            content: localize('staff-management-system', 'err-status-log-send')
        });
    }

    return interaction.editReply({
        content: localize('staff-management-system', 'succ-ext-submitted', { label: meta.label, days })
    });
}

async function claimExtensionMessage(client, messageId, status, adminId) {
    if (!messageId) return { claimed: true, key: null };
    const key = `ext_handled:${messageId}`;
    if (inFlightExtensions.has(key)) return { claimed: false, key };
    inFlightExtensions.add(key);

    try {
        const DutyMeta = client.models?.['staff-management-system']?.['DutyMeta'];
        if (DutyMeta?.findByPk) {
            const existing = await DutyMeta.findByPk(key);
            if (existing?.value) {
                inFlightExtensions.delete(key);
                return { claimed: false, key };
            }
        }
        const payload = JSON.stringify({ status, adminId, handledAt: Date.now() });
        if (DutyMeta?.findOrCreate) {
            const [, created] = await DutyMeta.findOrCreate({
                where: { key },
                defaults: { key, value: payload }
            });
            if (!created) {
                inFlightExtensions.delete(key);
                return { claimed: false, key };
            }
        } else if (DutyMeta?.upsert) {
            await DutyMeta.upsert({ key, value: payload });
        }
        return { claimed: true, key };
    } catch (e) {
        inFlightExtensions.delete(key);
        if (e?.name === 'SequelizeUniqueConstraintError') return { claimed: false, key };
        throw e;
    }
}

async function releaseExtensionClaim(client, key) {
    if (!key) return;
    inFlightExtensions.delete(key);
    const DutyMeta = client.models?.['staff-management-system']?.['DutyMeta'];
    if (!DutyMeta) return;
    if (typeof DutyMeta.destroy === 'function') await DutyMeta.destroy({ where: { key } }).catch(() => {});
    else if (typeof DutyMeta.upsert === 'function') await DutyMeta.upsert({ key, value: null }).catch(() => {});
}

async function handleExtensionApprove(client, interaction) {
    if (!checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'supervisor')) {
        return interaction.reply({ content: localize('staff-management-system', 'err-gen-no-perm'), flags: MessageFlags.Ephemeral });
    }
    await interaction.deferUpdate();
    const parts = interaction.customId.split('_');
    const requestId = parts[2];
    const days = parseInt(parts[3], 10);
    const statusConfig = getConfig(client, 'status') || {};
    const LoaRequest = client.models['staff-management-system']['LoaRequest'];
    const request = await LoaRequest.findByPk(requestId);
    if (!request) return interaction.followUp({ content: localize('staff-management-system', 'err-no-req'), flags: MessageFlags.Ephemeral });
    if (request.userId === interaction.user.id) {
        return interaction.followUp({ content: localize('staff-management-system', 'err-self-action'), flags: MessageFlags.Ephemeral });
    }
    const meta = getStatusMeta(request.type);
    const maxDays = statusConfig[meta.maxDaysKey] || (meta.isLoa ? 60 : 30);
    if (!Number.isInteger(days) || days <= 0 || days > Math.max(maxDays, 180)) {
        return interaction.followUp({ content: localize('staff-management-system', 'err-ext-invalid'), flags: MessageFlags.Ephemeral });
    }
    if (TERMINAL_DB_STATUSES.includes(request.status) || new Date(request.endDate) <= new Date()) {
        return interaction.followUp({ content: localize('staff-management-system', 'err-stat-inact', { label: meta.label }), flags: MessageFlags.Ephemeral });
    }

    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'STATUS_ADMIN_ACTION',
        targetId: request.userId,
        summary: `Approved extension (+${days}d) for ${request.type} request #${request.id}`
    });
    if (!arCheck.allowed) {
        return interaction.followUp({ content: arCheck.message, flags: MessageFlags.Ephemeral });
    }

    const claim = await claimExtensionMessage(client, interaction.message?.id, 'APPROVED', interaction.user.id);
    if (!claim.claimed) {
        return interaction.followUp({ content: localize('staff-management-system', 'err-ext-already-handled'), flags: MessageFlags.Ephemeral });
    }

    const freshRequest = await LoaRequest.findByPk(requestId);
    if (!freshRequest || TERMINAL_DB_STATUSES.includes(freshRequest.status) || new Date(freshRequest.endDate) <= new Date()) {
        await releaseExtensionClaim(client, claim.key);
        return interaction.followUp({ content: localize('staff-management-system', 'err-stat-inact', { label: meta.label }), flags: MessageFlags.Ephemeral });
    }

    const reasonLabel = localize('staff-management-system', 'general-rsn');
    const reasonField = interaction.message.embeds?.[0]?.fields?.find(f => f.name === reasonLabel);
    const reason = reasonField?.value || localize('staff-management-system', 'none-provided');

    try {
        await applyExtension(client, freshRequest, days, reason, interaction.user);
    } catch (e) {
        await releaseExtensionClaim(client, claim.key);
        throw e;
    } finally {
        if (claim.key) inFlightExtensions.delete(claim.key);
    }
    const embed = EmbedBuilder.from(interaction.message.embeds[0])
        .setColor('Green')
        .addFields({ name: localize('staff-management-system', 'general-stat'), value: localize('staff-management-system', 'ext-appr-by', { user: interaction.user.tag }) });
    return interaction.editReply({ embeds: [embed.toJSON()], components: [] });
}

async function handleExtensionDenyButton(client, interaction) {
    if (!checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'supervisor')) {
        return interaction.reply({ content: localize('staff-management-system', 'err-gen-no-perm'), flags: MessageFlags.Ephemeral });
    }
    const requestId = interaction.customId.split('_')[2];
    const modal = new ModalBuilder().setCustomId(`staff-mgmt_ext-deny-submit_${requestId}`).setTitle(localize('staff-management-system', 'mod-deny-ext'));
    modal.addComponents(new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('reason').setLabel(localize('staff-management-system', 'general-rsn')).setStyle(TextInputStyle.Paragraph).setMaxLength(1000).setRequired(true)
    ));
    return interaction.showModal(modal);
}

async function handleExtensionDenySubmit(client, interaction) {
    if (!checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'supervisor')) {
        return interaction.reply({ content: localize('staff-management-system', 'err-gen-no-perm'), flags: MessageFlags.Ephemeral });
    }
    const reason = String(interaction.fields.getTextInputValue('reason') || '').trim();
    if (!reason) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-empty-field', { field: localize('staff-management-system', 'general-rsn') }),
            flags: MessageFlags.Ephemeral
        });
    }
    if (reason.length > 1024) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-field-too-long', {
                field: localize('staff-management-system', 'general-rsn'),
                max: 1024
            }),
            flags: MessageFlags.Ephemeral
        });
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const requestId = interaction.customId.split('_')[2];
    const request = await client.models['staff-management-system']['LoaRequest'].findByPk(requestId);
    if (!request) return interaction.editReply({ content: localize('staff-management-system', 'err-no-req') });
    if (request.userId === interaction.user.id) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-self-action') });
    }

    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'STATUS_ADMIN_ACTION',
        targetId: request.userId,
        summary: `Denied extension for ${request.type} request #${request.id}`
    });
    if (!arCheck.allowed) {
        return interaction.editReply({ content: arCheck.message });
    }

    const claim = await claimExtensionMessage(client, interaction.message?.id, 'DENIED', interaction.user.id);
    if (!claim.claimed) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-ext-already-handled') });
    }
    if (claim.key) inFlightExtensions.delete(claim.key);

    const member = await fetchMember(interaction.guild, request.userId);
    if (member) await sendStatusDm(member.user, request.type, 'ext_denied', { denier: interaction.user.tag, reason });

    const embed = EmbedBuilder.from(interaction.message.embeds[0])
        .setColor('Red')
        .addFields(
            { name: localize('staff-management-system', 'general-stat'), value: localize('staff-management-system', 'ext-deny-by', { user: interaction.user.tag }) },
            { name: localize('staff-management-system', 'general-rsn'), value: reason }
        );
    await interaction.message.edit({ embeds: [embed.toJSON()], components: [] }).catch(() => {});
    return interaction.editReply({ content: localize('staff-management-system', 'ext-deny-by', { user: interaction.user.tag }) });
}

async function handleBoardRequestButton(client, interaction) {
    const type = interaction.customId.split('_')[2] === 'loa' ? 'LOA' : 'RA';
    const config = getConfig(client, 'status');
    if (!isStatusTypeEnabled(config, type)) {
        return interaction.reply({ content: localize('staff-management-system', 'err-status-disabled', { type }), flags: MessageFlags.Ephemeral });
    }
    if (!checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'staff')) {
        return interaction.reply({ content: localize('staff-management-system', 'err-gen-no-perm'), flags: MessageFlags.Ephemeral });
    }

    const meta = getStatusMeta(type);
    const modal = new ModalBuilder()
        .setCustomId(`staff-mgmt_board-req-submit_${meta.actionPrefix}`)
        .setTitle(localize('staff-management-system', 'modal-board-req-title', { label: meta.label }));
    modal.addComponents(
        new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('duration').setLabel(localize('staff-management-system', 'modal-board-duration')).setStyle(TextInputStyle.Short).setPlaceholder('7d').setRequired(true)
        ),
        new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('reason').setLabel(localize('staff-management-system', 'modal-board-reason')).setStyle(TextInputStyle.Paragraph).setMaxLength(1000).setRequired(true)
        ),
        new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('start_date').setLabel(localize('staff-management-system', 'modal-board-start')).setStyle(TextInputStyle.Short).setPlaceholder('DD-MM-YYYY').setRequired(false)
        ),
        new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('note').setLabel(localize('staff-management-system', 'modal-board-note')).setStyle(TextInputStyle.Paragraph).setMaxLength(1000).setRequired(false)
        )
    );
    return interaction.showModal(modal);
}

async function handleBoardRequestSubmit(client, interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const type = interaction.customId.split('_')[2] === 'loa' ? 'LOA' : 'RA';
    const duration = interaction.fields.getTextInputValue('duration');
    const reason = interaction.fields.getTextInputValue('reason');
    const startDate = interaction.fields.getTextInputValue('start_date');
    const note = interaction.fields.getTextInputValue('note');
    return handleStatusRequest(client, interaction, type, duration, reason, startDate, note);
}

async function handleBoardViewButton(client, interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const type = interaction.customId.split('_')[2] === 'loa' ? 'LOA' : 'RA';
    return handleStatusView(client, interaction, type, interaction.user);
}

module.exports = {
    ACTIVE_DB_STATUSES,
    OPEN_DB_STATUSES,
    TERMINAL_DB_STATUSES,
    sendStatusDm,
    sendExpiryReminderDm,
    isStatusTypeEnabled,
    logStatusChange,
    getStatusMeta,
    cancelStatusJobs,
    updateStatusBoard,
    updateAllStatusBoards,
    activateStatusRequest,
    expireStatusRequest,
    scheduleStatusStart,
    scheduleStatusReminder,
    scheduleStatusExpiry,
    handleStatusRequest,
    handleStatusView,
    handleStatusList,
    handleStatusManage,
    handleStatusEnd,
    handleStatusEndSubmit,
    handleStatusExtend,
    handleStatusExtendSubmit,
    generateStatusHistoryResponse,
    handleStatusHistPage,
    handleStatusApproveButton,
    handleStatusDenyButton,
    handleStatusDenySubmit,
    handleRequestCancel,
    handleUserExtendButton,
    handleUserExtendSubmit,
    handleExtensionApprove,
    handleExtensionDenyButton,
    handleExtensionDenySubmit,
    handleBoardRequestButton,
    handleBoardRequestSubmit,
    handleBoardViewButton
};
