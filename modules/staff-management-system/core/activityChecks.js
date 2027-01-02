/**
 * Activity checks logic for the Staff Management module
 * @module staff-management-system
 * @author itskevinnn
 */

const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    MessageFlags
} = require('discord.js');
const { Op } = require('sequelize');
const schedule = require('node-schedule');
const { embedTypeV2, dateToDiscordTimestamp } = require('../../../src/functions/helpers');
const { localize } = require('../../../src/functions/localize');
const {
    getConfig,
    getSafeChannelId,
    applyFooter,
    formatRoleMentions,
    formatStatusLabel,
    checkStaffPermissions,
    getIsoWeekNumber,
    chunkFieldLines,
    buildMentionFields,
    fetchChannel,
    fetchUser
} = require('./localHelpers');
const { checkAndRecordAntiRaid } = require('./antiRaid');

const DEFAULT_REMINDER_TEMPLATE = {
    _schema: 'v3',
    content: '%staff-mention%',
    embeds: [
        {
            author: {
                name: 'Signed, %initiator% | Activity Check ID: %ac-id%'
            },
            title: '⏰ Activity Check Reminder',
            description: 'This is a reminder that Activity Check **#%ac-id%** ends at %end-time%. Please confirm your activity on the original message if you haven\'t already: %message-link%',
            fields: [
                {
                    name: 'Progress',
                    value: 'Responded: %responded-count% / %required-responses%\nNot yet responded: %pending-count%'
                }
            ],
            color: '#f1c40f'
        }
    ]
};

const RESPONDENTS_LIST_BUDGET = 3800;

function getAcJobName(kind, checkId) {
    return `staff-mgmt-ac-${kind}-${checkId}`;
}

function cancelActivityCheckJobs(checkId) {
    for (const kind of ['reminder', 'end']) {
        const job = schedule.scheduledJobs[getAcJobName(kind, checkId)];
        if (job) job.cancel();
    }
}

function buildAcMessageLink(guildId, channelId, messageId, msgUrl = null) {
    if (msgUrl) return msgUrl;
    if (guildId && channelId && messageId && messageId !== 'pending') {
        return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
    }
    return channelId ? `<#${channelId}>` : '';
}

function isDiscordMessageUrl(url) {
    return typeof url === 'string' && url.startsWith('https://discord.com/channels/');
}

function getInitiatorDisplay(activeCheck) {
    return (activeCheck.isAutomated || !activeCheck.initiatorId)
        ? localize('staff-management-system', 'label-system')
        : `<@${activeCheck.initiatorId}>`;
}

async function resolveInitiatorName(client, guild, activeCheck) {
    if (activeCheck.isAutomated || !activeCheck.initiatorId) {
        return localize('staff-management-system', 'label-system');
    }
    const cachedMember = guild?.members?.cache?.get?.(activeCheck.initiatorId);
    if (cachedMember?.user?.username) return cachedMember.user.username;
    const user = await fetchUser(client, activeCheck.initiatorId);
    if (user?.username) return user.username;
    return activeCheck.initiatorId;
}

function buildCheckActionRows(checkId, { includeRespond = true, showRespondents = false, respondedCount = null } = {}) {
    const buttons = [];
    if (includeRespond) {
        buttons.push(
            new ButtonBuilder()
                .setCustomId(`staff-mgmt_ac-respond_${checkId}`)
                .setLabel(localize('staff-management-system', 'ac-confirm-btn'))
                .setStyle(ButtonStyle.Success)
                .setEmoji('✅')
        );
    }
    if (showRespondents) {
        const baseLabel = localize('staff-management-system', 'ac-btn-view-respondents');
        buttons.push(
            new ButtonBuilder()
                .setCustomId(`staff-mgmt_ac-respondents_${checkId}`)
                .setLabel(respondedCount !== null ? `${baseLabel} (${respondedCount})` : baseLabel)
                .setStyle(ButtonStyle.Secondary)
                .setEmoji('👥')
        );
    }
    if (buttons.length === 0) return [];
    return [new ActionRowBuilder().addComponents(...buttons).toJSON()];
}

function isMemberException(member, profile, config) {
    const isLoa = profile?.activityStatus === 'LOA';
    const isRa = profile?.activityStatus === 'RA';

    if (config.exceptionsType === 'Only LoA' && isLoa) return true;
    if (config.exceptionsType === 'Only RA' && isRa) return true;
    if (config.exceptionsType === 'LoA and RA' && (isLoa || isRa)) return true;
    if (config.exceptionsType === 'Custom role(s)' && member.roles?.cache?.some(r => config.customExceptionRoles?.includes(r.id))) return true;
    return false;
}

function countRequiredResponses(guild, targetRoles) {
    if (!guild?.members?.cache || !Array.isArray(targetRoles) || targetRoles.length === 0) return 0;
    return guild.members.cache.filter(m => !m.user.bot && m.roles.cache.some(r => targetRoles.includes(r.id))).size;
}

async function evaluateCheckParticipants(client, guild, activeCheck) {
    const config = getConfig(client, 'activity-checks') || {};
    const targetRoles = JSON.parse(activeCheck.targetRoles || '[]');
    const ActivityCheckResponse = client.models['staff-management-system']['ActivityCheckResponse'];
    const StaffProfile = client.models['staff-management-system']['StaffProfile'];

    const responses = await ActivityCheckResponse.findAll({
        where: { activityCheckId: activeCheck.id },
        attributes: ['userId', 'createdAt'],
        order: [['createdAt', 'ASC']]
    });
    const respondedUserIds = new Set(responses.map(r => r.userId));
    const [responded, exceptions, failed] = [[], [], []];

    if (!guild?.members?.cache) {
        return { responses, responded, exceptions, failed, targetRoles, expectedCount: 0 };
    }

    const expectedMembers = guild.members.cache.filter(m => !m.user.bot && m.roles.cache.some(r => targetRoles.includes(r.id)));
    const expectedIds = [...expectedMembers.keys()];
    const profiles = expectedIds.length > 0
        ? await StaffProfile.findAll({ where: { userId: { [Op.in]: expectedIds } } })
        : [];
    const profileById = new Map(profiles.map(p => [p.userId, p]));

    expectedMembers.forEach(member => {
        if (respondedUserIds.has(member.id)) return responded.push(member);
        if (isMemberException(member, profileById.get(member.id), config)) return exceptions.push(member);
        failed.push(member);
    });

    return { responses, responded, exceptions, failed, targetRoles, expectedCount: expectedIds.length };
}

function formatBoundedMentionText(members, fallbackText, charBudget = 1800) {
    if (!members.length) return fallbackText;
    const mentions = members.map(m => `<@${m.id}>`);
    let text = '';
    let shown = 0;
    while (shown < mentions.length) {
        const addition = (text ? ' ' : '') + mentions[shown];
        if (text.length + addition.length > charBudget) break;
        text += addition;
        shown++;
    }
    if (shown < mentions.length) {
        text += ` ${localize('staff-management-system', 'ac-more', { count: mentions.length - shown })}`;
    }
    return text;
}

const startingActivityChecks = new Set();

// ---------- Activity Checks Lifecycle ----------
async function startActivityCheck(client, interactionOrChannel, isAutomated = false) {
    const guildKey = client.guildID || 'global';
    if (startingActivityChecks.has(guildKey)) {
        return !isAutomated && interactionOrChannel.editReply
            ? interactionOrChannel.editReply({ content: localize('staff-management-system', 'err-ac-act') })
            : null;
    }
    startingActivityChecks.add(guildKey);
    try {
        const config = getConfig(client, 'activity-checks') || {};
        const ActivityCheck = client.models['staff-management-system']['ActivityCheck'];

        if (await ActivityCheck.findOne({ where: { status: 'ACTIVE' } })) {
            return !isAutomated && interactionOrChannel.editReply
                ? interactionOrChannel.editReply({ content: localize('staff-management-system', 'err-ac-act') })
                : null;
        }

        const rolesToCheck = config.targetRoles?.length
            ? config.targetRoles
            : (getConfig(client, 'configuration')?.staffRoles || []);
        if (!rolesToCheck.length) {
            return !isAutomated && interactionOrChannel.editReply
                ? interactionOrChannel.editReply({ content: localize('staff-management-system', 'err-ac-norole') })
                : null;
        }

        const targetChannel = isAutomated
            ? interactionOrChannel
            : (interactionOrChannel.options.getChannel('channel')
                || interactionOrChannel.guild.channels.cache.get(getSafeChannelId(config.sendingChannel))
                || interactionOrChannel.channel);
        if (!targetChannel) {
            return !isAutomated && interactionOrChannel.editReply
                ? interactionOrChannel.editReply({ content: localize('staff-management-system', 'err-ac-invchan') })
                : null;
        }

        const durationHours = config.timeframe || 24;
        const endTime = new Date(Date.now() + durationHours * 60 * 60 * 1000);
        const generalConfig = getConfig(client, 'configuration') || {};
        const initiator = isAutomated
            ? localize('staff-management-system', 'label-system')
            : (interactionOrChannel.user.username || interactionOrChannel.user.tag || interactionOrChannel.user.id);

        const record = await ActivityCheck.create({
            messageId: 'pending',
            channelId: targetChannel.id,
            endTime,
            targetRoles: JSON.stringify(rolesToCheck),
            status: 'ACTIVE',
            initiatorId: isAutomated ? null : interactionOrChannel.user.id,
            isAutomated,
            reminderSent: false,
            reminderDisabled: false
        });

    const components = buildCheckActionRows(record.id, {
        includeRespond: true,
        showRespondents: Boolean(config.showViewRespondentsButton)
    });

    const guildForCount = (targetChannel.guild?.members?.cache ? targetChannel.guild : null)
        || (interactionOrChannel.guild?.members?.cache ? interactionOrChannel.guild : null)
        || client.guilds?.cache?.get?.(client.guildID);
    const requiredCount = countRequiredResponses(guildForCount, rolesToCheck);

    const msgOpts = await embedTypeV2(config.checkMessage, {
        '%ac-id%': String(record.id),
        '%end-time%': dateToDiscordTimestamp(endTime, 'F'),
        '%duration%': durationHours.toString(),
        '%required-responses%': String(requiredCount),
        '%staff-mention%': formatRoleMentions(generalConfig.staffRoles),
        '%supervisor-mention%': formatRoleMentions(generalConfig.supervisorRoles),
        '%management-mention%': formatRoleMentions(generalConfig.managementRoles),
        '%initiator%': initiator
    }, { components });

    if (msgOpts?.content?.trim() === '') delete msgOpts.content;

    try {
        const checkMessage = await targetChannel.send(msgOpts);
        if (typeof record.update === 'function') {
            await record.update({ messageId: checkMessage.id });
        } else if (typeof ActivityCheck.update === 'function') {
            await ActivityCheck.update({ messageId: checkMessage.id }, { where: { id: record.id } });
        }
        record.messageId = checkMessage.id;

        const guildId = targetChannel.guild?.id || interactionOrChannel.guild?.id || client.guildID;
        const messageLink = buildAcMessageLink(guildId, targetChannel.id, checkMessage.id, checkMessage.url);

        if (!isAutomated && interactionOrChannel.editReply) {
            await interactionOrChannel.editReply({
                content: localize('staff-management-system', 'succ-ac-start', {
                    id: record.id,
                    link: messageLink,
                    hours: durationHours
                })
            });
        }

        await scheduleActivityCheckJobs(client, record);
    } catch (e) {
        client.logger?.error?.(localize('staff-management-system', 'log-ac-start-fail', { error: e.message }));
        if (typeof record?.destroy === 'function') {
            await record.destroy().catch(err => client.logger?.error?.(localize('staff-management-system', 'log-ac-cleanup-fail', { error: err.message })));
        } else if (record?.id && typeof ActivityCheck.destroy === 'function') {
            await ActivityCheck.destroy({ where: { id: record.id } }).catch(err => client.logger?.error?.(localize('staff-management-system', 'log-ac-cleanup-fail', { error: err.message })));
        }
        if (!isAutomated && interactionOrChannel.editReply) {
            await interactionOrChannel.editReply({
                content: localize('staff-management-system', 'err-ac-perms', { channel: targetChannel.id })
            });
        }
    }
    } finally {
        startingActivityChecks.delete(guildKey);
    }
}

async function sendActivityCheckReminder(client, checkRecord) {
    const config = getConfig(client, 'activity-checks') || {};
    if (
        !config.enableReminder
        || !checkRecord
        || checkRecord.status !== 'ACTIVE'
        || checkRecord.reminderSent
        || checkRecord.reminderDisabled
    ) return;

    const guild = client.guilds.cache.get(client.guildID);
    if (!guild) return;

    const targetChannelId = getSafeChannelId(config.reminderChannel) || checkRecord.channelId;
    const targetChannel = await fetchChannel(guild, targetChannelId);
    if (!targetChannel) return;

    const ActivityCheck = client.models?.['staff-management-system']?.['ActivityCheck'];
    if (typeof ActivityCheck?.update === 'function' && checkRecord.id !== undefined) {
        const res = await ActivityCheck.update(
            { reminderSent: true },
            { where: { id: checkRecord.id, status: 'ACTIVE', reminderSent: false, reminderDisabled: false } }
        );
        const affected = Array.isArray(res) ? res[0] : res;
        if (affected === 0) return;
    } else if (typeof checkRecord.update === 'function') {
        await checkRecord.update({ reminderSent: true });
    }
    checkRecord.reminderSent = true;

    const generalConfig = getConfig(client, 'configuration') || {};
    const { responses, failed, expectedCount } = await evaluateCheckParticipants(client, guild, checkRecord);
    const hoursBefore = config.reminderHoursBefore || 6;
    const durationHours = config.timeframe || 24;
    const messageLink = buildAcMessageLink(guild.id, checkRecord.channelId, checkRecord.messageId);
    const template = config.reminderMessage || DEFAULT_REMINDER_TEMPLATE;
    const initiatorName = await resolveInitiatorName(client, guild, checkRecord);

    const msgOpts = await embedTypeV2(template, {
        '%ac-id%': String(checkRecord.id),
        '%end-time%': dateToDiscordTimestamp(new Date(checkRecord.endTime), 'F'),
        '%hours%': String(hoursBefore),
        '%duration%': String(durationHours),
        '%message-link%': messageLink,
        '%responded-count%': String(responses.length),
        '%required-responses%': String(expectedCount),
        '%pending-count%': String(failed.length),
        '%staff-mention%': formatRoleMentions(generalConfig.staffRoles),
        '%non-responded-mention%': formatBoundedMentionText(failed, localize('staff-management-system', 'info-none')),
        '%supervisor-mention%': formatRoleMentions(generalConfig.supervisorRoles),
        '%management-mention%': formatRoleMentions(generalConfig.managementRoles),
        '%initiator%': initiatorName
    });

    if (msgOpts?.content?.trim() === '') delete msgOpts.content;

    await targetChannel.send(msgOpts).catch((e) => {
        client.logger.error(localize('staff-management-system', 'log-ac-reminder-fail', {
            error: e.message
        }));
    });
}

async function scheduleActivityCheckJobs(client, checkRecord) {
    if (!checkRecord || checkRecord.status !== 'ACTIVE') return;
    cancelActivityCheckJobs(checkRecord.id);

    const ActivityCheck = client.models['staff-management-system']['ActivityCheck'];
    const now = new Date();
    const endTime = new Date(checkRecord.endTime);

    if (endTime <= now) {
        await endActivityCheckProcess(client, checkRecord);
        return;
    }

    schedule.scheduleJob(getAcJobName('end', checkRecord.id), endTime, async () => {
        try {
            const currentCheck = await ActivityCheck.findByPk(checkRecord.id);
            if (currentCheck && currentCheck.status === 'ACTIVE') {
                await endActivityCheckProcess(client, currentCheck);
            }
        } catch (e) {
            client.logger?.error?.(localize('staff-management-system', 'log-ac-restore-fail', { id: checkRecord.id, error: e.message }));
        }
    });

    const config = getConfig(client, 'activity-checks') || {};
    if (config.enableReminder && !checkRecord.reminderSent && !checkRecord.reminderDisabled) {
        const hoursBefore = config.reminderHoursBefore || 6;
        const reminderAt = new Date(endTime.getTime() - hoursBefore * 60 * 60 * 1000);
        const startedAt = checkRecord.createdAt
            ? new Date(checkRecord.createdAt)
            : new Date(endTime.getTime() - (config.timeframe || 24) * 60 * 60 * 1000);

        if (reminderAt > startedAt && reminderAt < endTime) {
            if (reminderAt <= now) {
                await sendActivityCheckReminder(client, checkRecord);
            } else {
                schedule.scheduleJob(getAcJobName('reminder', checkRecord.id), reminderAt, async () => {
                    try {
                        const currentCheck = await ActivityCheck.findByPk(checkRecord.id);
                        if (
                            currentCheck
                            && currentCheck.status === 'ACTIVE'
                            && !currentCheck.reminderSent
                            && !currentCheck.reminderDisabled
                        ) {
                            await sendActivityCheckReminder(client, currentCheck);
                        }
                    } catch (e) {
                        client.logger?.error?.(localize('staff-management-system', 'log-ac-restore-fail', { id: checkRecord.id, error: e.message }));
                    }
                });
            }
        }
    }
}

async function restoreActiveActivityChecks(client) {
    const ActivityCheck = client.models?.['staff-management-system']?.['ActivityCheck'];
    if (!ActivityCheck) return;
    const activeChecks = await ActivityCheck.findAll({ where: { status: 'ACTIVE' } });
    for (const check of activeChecks) {
        try {
            await scheduleActivityCheckJobs(client, check);
        } catch (e) {
            client.logger?.error?.(localize('staff-management-system', 'log-ac-restore-fail', {
                id: check?.id ?? 'unknown',
                error: e.message
            }));
        }
    }
}

async function endActivityCheckProcess(client, activeCheck) {
    cancelActivityCheckJobs(activeCheck.id);
    const ActivityCheck = client.models?.['staff-management-system']?.['ActivityCheck'];
    if (typeof ActivityCheck?.update === 'function' && activeCheck.id !== undefined) {
        const res = await ActivityCheck.update(
            { status: 'ENDED' },
            { where: { id: activeCheck.id, status: 'ACTIVE' } }
        );
        const affected = Array.isArray(res) ? res[0] : res;
        if (affected === 0) return;
        activeCheck.status = 'ENDED';
    } else {
        await activeCheck.update({ status: 'ENDED' });
    }
    const guild = client.guilds.cache.get(client.guildID);
    if (!guild) return;

    const config = getConfig(client, 'activity-checks') || {};
    const generalConfig = getConfig(client, 'configuration') || {};
    const logChannelId = getSafeChannelId(config.logChannel) || getSafeChannelId(generalConfig.generalLogChannel);
    const logChannel = logChannelId ? await fetchChannel(guild, logChannelId) : null;

    const { responses, responded, exceptions, failed, expectedCount } = await evaluateCheckParticipants(client, guild, activeCheck);
    const initiator = await resolveInitiatorName(client, guild, activeCheck);
    const respondedCount = Math.max(responded.length, responses.length);

    if (typeof activeCheck.update === 'function') {
        await activeCheck.update({
            expectedCount,
            respondedCount: responded.length,
            exemptedCount: exceptions.length
        });
    }
    activeCheck.expectedCount = expectedCount;
    activeCheck.respondedCount = responded.length;
    activeCheck.exemptedCount = exceptions.length;

    try {
        const msg = await guild.channels.cache.get(activeCheck.channelId)?.messages.fetch(activeCheck.messageId);
        if (msg) {
            const endedComponents = config.showViewRespondentsButton
                ? buildCheckActionRows(activeCheck.id, { includeRespond: false, showRespondents: true })
                : [];
            const endedMessage = await embedTypeV2(
                config.endCheckMessage,
                {
                    '%ac-id%': String(activeCheck.id),
                    '%end-time%': dateToDiscordTimestamp(new Date(), 'F'),
                    '%duration%': (config.timeframe || 24).toString(),
                    '%required-responses%': String(expectedCount),
                    '%staff-mention%': formatRoleMentions(generalConfig.staffRoles),
                    '%supervisor-mention%': formatRoleMentions(generalConfig.supervisorRoles),
                    '%management-mention%': formatRoleMentions(generalConfig.managementRoles),
                    '%initiator%': initiator,
                    '%responded-count%': respondedCount.toString()
                },
                { components: endedComponents }
            );

            if (endedMessage?.content?.trim() === '') {
                delete endedMessage.content;
            }

            await msg.edit(endedMessage);
        }
    } catch {
    }

    const messageLink = buildAcMessageLink(guild.id, activeCheck.channelId, activeCheck.messageId);
    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'ac-res-title', { id: activeCheck.id }))
        .setDescription(localize('staff-management-system', 'ac-res-desc', {
            responded: responded.length,
            expected: expectedCount
        }))
        .setColor('Blurple')
        .addFields(
            ...buildMentionFields(localize('staff-management-system', 'ac-f-res', { count: responded.length }), responded),
            ...buildMentionFields(localize('staff-management-system', 'ac-f-fail', { count: failed.length }), failed),
            ...buildMentionFields(localize('staff-management-system', 'ac-f-exc', { count: exceptions.length }), exceptions)
        )
    );

    const pingText = (config.pingResults && config.pingRoles?.length)
        ? config.pingRoles.map(rId => `<@&${rId}>`).join(' ')
        : null;
    const buttons = [
        new ButtonBuilder()
            .setCustomId(`staff-mgmt_ac-analysis_${activeCheck.id}`)
            .setLabel(localize('staff-management-system', 'ac-btn-analysis'))
            .setStyle(ButtonStyle.Primary)
            .setEmoji('📊')
    ];
    if (isDiscordMessageUrl(messageLink)) {
        buttons.push(
            new ButtonBuilder()
                .setLabel(localize('staff-management-system', 'ac-btn-jump-msg'))
                .setStyle(ButtonStyle.Link)
                .setURL(messageLink)
        );
    }
    const finalMessage = {
        embeds: [embed.toJSON()],
        components: [new ActionRowBuilder().addComponents(...buttons).toJSON()]
    };
    if (pingText) finalMessage.content = pingText;

    await logChannel.send(finalMessage).catch((e) => {
        client.logger.error(localize('staff-management-system', 'log-ac-send-fail', {
            error: e.message
        }));
    });
}

function initActivityCheckAutomation(client) {
    const config = getConfig(client, 'activity-checks');
    if (!config?.enableActivityChecks || !config?.automatedChecks) return;

    let cronString = config.automatedCheckInterval === 'Cronjob'
        ? String(config.automatedCheckCronjob || '').trim()
        : null;
    if (config.automatedCheckInterval === 'Cronjob' && !cronString) {
        client.logger?.error?.(localize('staff-management-system', 'log-ac-cron-invalid', { cron: String(config.automatedCheckCronjob || '') }));
        return;
    }
    if (!cronString) {
        const dayMap = {
            'Monday': 1,
            'Tuesday': 2,
            'Wednesday': 3,
            'Thursday': 4,
            'Friday': 5,
            'Saturday': 6,
            'Sunday': 7
        }[config.automatedCheckWeekDay] || 1;
        if (['Weekly', 'Biweekly', 'Monthly'].includes(config.automatedCheckInterval)) {
            cronString = `0 12 * * ${dayMap}`;
        }
    }
    if (!cronString) return;

    const jobName = 'automated-activity-check';
    const existingJob = schedule.scheduledJobs[jobName];
    if (existingJob) existingJob.cancel();
    const scheduled = schedule.scheduleJob(jobName, cronString, async () => {
        try {
            if (config.automatedCheckInterval === 'Biweekly') {
                const now = new Date();
                const utcDay = now.getUTCDay() || 7;
                const mondayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - utcDay + 1);
                if (Math.floor(mondayMs / (7 * 86400000)) % 2 !== 0) return;
            }
            if (config.automatedCheckInterval === 'Monthly') {
                const weekIdx = Math.min(4, Math.max(1, parseInt(config.automatedCheckMonthWeek, 10) || 1));
                const startDay = [1, 8, 15, 22][weekIdx - 1];
                const dayOfMonth = new Date().getDate();
                if (dayOfMonth < startDay || dayOfMonth > startDay + 6) return;
            }

            const channel = client.guilds.cache.get(client.guildID)?.channels.cache.get(getSafeChannelId(config.sendingChannel));
            if (channel) {
                client.logger.info(localize('staff-management-system', 'log-ac-auto-start'));
                await startActivityCheck(client, channel, true);
            }
        } catch (e) {
            client.logger?.error?.(localize('staff-management-system', 'log-ac-start-fail', { error: e.message }));
        }
    });
    if (!scheduled) {
        client.logger?.error?.(localize('staff-management-system', 'log-ac-cron-invalid', { cron: cronString }));
    }
}

function canManageChecks(client, member) {
    if (member.permissions.has('Administrator')) return true;
    const config = client.configurations['staff-management-system']['configuration'] || {};
    const supRoles = config.supervisorRoles || [];
    const mgmtRoles = config.managementRoles || [];
    return member.roles.cache.some(r => supRoles.includes(r.id) || mgmtRoles.includes(r.id));
}

// ---------- Command & Interaction Handlers ----------
async function handleActivityCheckStart(client, interaction) {
    if (!canManageChecks(client, interaction.member)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-no-perm') });
    }
    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'ACTIVITY_CHECK_CONTROL',
        summary: 'Started an activity check'
    });
    if (!arCheck.allowed) {
        return interaction.editReply({ content: arCheck.message });
    }
    return startActivityCheck(client, interaction, false);
}

async function handleActivityCheckView(client, interaction, acId = null) {
    if (!canManageChecks(client, interaction.member)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-no-perm') });
    }

    const ActivityCheck = client.models['staff-management-system']['ActivityCheck'];
    const config = getConfig(client, 'activity-checks') || {};
    const generalConfig = getConfig(client, 'configuration') || {};
    let targetCheck = null;

    if (acId !== null && acId !== undefined) {
        if (!Number.isInteger(acId) || acId <= 0) {
            return interaction.editReply({
                content: localize('staff-management-system', 'err-ac-not-found', { id: acId })
            });
        }
        targetCheck = await ActivityCheck.findByPk(acId);
        if (!targetCheck) {
            return interaction.editReply({
                content: localize('staff-management-system', 'err-ac-not-found', { id: acId })
            });
        }
    } else {
        targetCheck = await ActivityCheck.findOne({ where: { status: 'ACTIVE' } });
        if (!targetCheck) {
            const logChannelId = getSafeChannelId(config.logChannel) || getSafeChannelId(generalConfig.generalLogChannel);
            const channelPing = logChannelId
                ? `<#${logChannelId}>`
                : localize('staff-management-system', 'lbl-log-chan');
            return interaction.editReply({
                content: localize('staff-management-system', 'info-ac-none', { c: channelPing })
            });
        }
    }

    const guild = client.guilds.cache.get(client.guildID) || interaction.guild;
    const payload = await buildActivityCheckViewPayload(client, guild, targetCheck);
    return interaction.editReply(payload);
}

function canToggleCheckReminder(config, check, now = Date.now()) {
    if (!config.enableReminder) return false;
    if (!check || check.status !== 'ACTIVE') return false;
    if (check.reminderSent) return false;
    const hoursBefore = config.reminderHoursBefore || 6;
    const remainingMs = new Date(check.endTime).getTime() - now;
    return remainingMs >= hoursBefore * 60 * 60 * 1000;
}

async function buildActivityCheckViewPayload(client, guild, targetCheck) {
    const config = getConfig(client, 'activity-checks') || {};
    const { responses, responded, exceptions, failed, targetRoles, expectedCount } =
        await evaluateCheckParticipants(client, guild, targetCheck);

    const isActive = targetCheck.status === 'ACTIVE';
    const respondedCount = responses.length;
    const rateSuffix = expectedCount > 0
        ? ` / ${expectedCount} (${Math.round((responded.length / expectedCount) * 100)}%)`
        : '';

    const guildId = guild?.id || client.guildID;
    const messageLink = buildAcMessageLink(guildId, targetCheck.channelId, targetCheck.messageId);
    const rolesDisplay = targetRoles.length
        ? formatRoleMentions(targetRoles)
        : localize('staff-management-system', 'info-none');

    const nowMs = Date.now();
    const canToggleReminder = canToggleCheckReminder(config, targetCheck, nowMs);

    let reminderText = localize('staff-management-system', 'ac-reminder-off');
    if (config.enableReminder) {
        if (targetCheck.reminderSent) {
            reminderText = localize('staff-management-system', 'ac-reminder-sent');
        } else if (targetCheck.reminderDisabled) {
            reminderText = localize('staff-management-system', 'ac-reminder-disabled-check');
        } else if (isActive) {
            const reminderAt = new Date(new Date(targetCheck.endTime).getTime() - (config.reminderHoursBefore || 6) * 3600000);
            reminderText = reminderAt.getTime() > nowMs && reminderAt < new Date(targetCheck.endTime)
                ? `${dateToDiscordTimestamp(reminderAt, 'R')}`
                : localize('staff-management-system', 'ac-reminder-na');
        } else {
            reminderText = localize('staff-management-system', 'ac-reminder-na');
        }
    }

    const descLines = [
        `**${localize('staff-management-system', 'label-stat')}:** ${formatStatusLabel(targetCheck.status)}`,
        `**${localize('staff-management-system', 'ac-field-initiator')}:** ${getInitiatorDisplay(targetCheck)}`
    ];
    if (targetCheck.createdAt) {
        descLines.push(`**${localize('staff-management-system', 'general-started')}:** ${dateToDiscordTimestamp(new Date(targetCheck.createdAt), 'F')}`);
    }
    const endTs = new Date(targetCheck.endTime);
    const endLabel = localize('staff-management-system', isActive ? 'general-ends' : 'general-ended');
    descLines.push(`**${endLabel}:** ${dateToDiscordTimestamp(endTs, 'F')} (${dateToDiscordTimestamp(endTs, 'R')})`);
    descLines.push(`**${localize('staff-management-system', 'ac-field-target-roles')}:** ${rolesDisplay}`);
    descLines.push(`**${localize('staff-management-system', 'ac-field-reminder')}:** ${reminderText}`);

    const nonRespondedLabel = localize('staff-management-system', isActive ? 'ac-f-pending' : 'ac-f-fail', { count: failed.length });
    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'ac-view-title', {
            id: targetCheck.id,
            status: formatStatusLabel(targetCheck.status)
        }))
        .setColor(isActive ? 'Blue' : 'Blurple')
        .setDescription(descLines.join('\n'))
        .addFields(
            { name: localize('staff-management-system', 'ac-tot-res'), value: `**${respondedCount}**${rateSuffix}`, inline: true },
            { name: localize('staff-management-system', isActive ? 'ac-stat-pending' : 'ac-stat-missed'), value: `**${failed.length}**`, inline: true },
            { name: localize('staff-management-system', 'ac-stat-exc'), value: `**${exceptions.length}**`, inline: true },
            ...buildMentionFields(nonRespondedLabel, failed),
            ...buildMentionFields(localize('staff-management-system', 'ac-f-exc', { count: exceptions.length }), exceptions)
        )
    );

    const isReminderDisabled = Boolean(targetCheck.reminderDisabled);
    const actionButtons = [
        new ButtonBuilder()
            .setCustomId(`staff-mgmt_ac-respondents_${targetCheck.id}`)
            .setLabel(`${localize('staff-management-system', 'ac-btn-view-respondents')} (${respondedCount})`)
            .setStyle(ButtonStyle.Primary)
            .setEmoji('👥'),
        new ButtonBuilder()
            .setCustomId(`staff-mgmt_ac-toggle-rem_${targetCheck.id}`)
            .setLabel(localize('staff-management-system', isReminderDisabled ? 'ac-btn-enable-reminder' : 'ac-btn-disable-reminder'))
            .setStyle(isReminderDisabled ? ButtonStyle.Success : ButtonStyle.Secondary)
            .setEmoji(isReminderDisabled ? '🔔' : '🔕')
            .setDisabled(!canToggleReminder)
    ];
    if (isDiscordMessageUrl(messageLink)) {
        actionButtons.push(
            new ButtonBuilder()
                .setLabel(localize('staff-management-system', 'ac-btn-jump-msg'))
                .setStyle(ButtonStyle.Link)
                .setURL(messageLink)
        );
    }

    return {
        embeds: [embed.toJSON()],
        components: [new ActionRowBuilder().addComponents(...actionButtons).toJSON()],
        allowedMentions: { parse: [] }
    };
}

async function handleToggleReminderButton(client, interaction, acIdRaw) {
    if (!canManageChecks(client, interaction.member)) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-no-perm'),
            flags: MessageFlags.Ephemeral
        });
    }

    const acId = parseInt(acIdRaw, 10);
    const ActivityCheck = client.models['staff-management-system']['ActivityCheck'];
    const check = Number.isInteger(acId) && acId > 0 ? await ActivityCheck.findByPk(acId) : null;
    if (!check) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-ac-not-found', { id: acIdRaw }),
            flags: MessageFlags.Ephemeral
        });
    }

    const config = getConfig(client, 'activity-checks') || {};
    if (!canToggleCheckReminder(config, check)) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-ac-reminder-toggle'),
            flags: MessageFlags.Ephemeral
        });
    }

    const nextDisabled = !check.reminderDisabled;
    if (typeof check.update === 'function') {
        await check.update({ reminderDisabled: nextDisabled });
    }
    check.reminderDisabled = nextDisabled;

    if (nextDisabled) {
        const job = schedule.scheduledJobs[getAcJobName('reminder', check.id)];
        if (job) job.cancel();
    } else {
        await scheduleActivityCheckJobs(client, check);
    }

    if (typeof interaction.deferUpdate === 'function') await interaction.deferUpdate();
    const guild = client.guilds.cache.get(client.guildID) || interaction.guild;
    const payload = await buildActivityCheckViewPayload(client, guild, check);
    return typeof interaction.deferUpdate === 'function' ? interaction.editReply(payload) : interaction.update(payload);
}

async function handleActivityCheckEnd(client, interaction) {
    if (!canManageChecks(client, interaction.member)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-no-perm') });
    }

    const ActivityCheck = client.models['staff-management-system']['ActivityCheck'];
    const activeCheck = await ActivityCheck.findOne({ where: { status: 'ACTIVE' } });

    if (!activeCheck) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-ac-noact') });
    }

    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'ACTIVITY_CHECK_CONTROL',
        summary: `Manually ended activity check #${activeCheck.id}`
    });
    if (!arCheck.allowed) {
        return interaction.editReply({ content: arCheck.message });
    }

    await endActivityCheckProcess(client, activeCheck);
    const guildId = interaction.guild?.id || client.guildID;
    const messageLink = buildAcMessageLink(guildId, activeCheck.channelId, activeCheck.messageId);
    return interaction.editReply({
        content: localize('staff-management-system', 'succ-ac-end', {
            id: activeCheck.id,
            link: messageLink
        })
    });
}

async function handleViewRespondentsButton(client, interaction, acIdRaw) {
    const config = getConfig(client, 'activity-checks') || {};
    if (config.showViewRespondentsButton === false) {
        return interaction.reply({ content: localize('staff-management-system', 'err-gen-no-perm'), flags: MessageFlags.Ephemeral });
    }
    if (!interaction.member || !checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'staff')) {
        return interaction.reply({ content: localize('staff-management-system', 'err-gen-no-perm'), flags: MessageFlags.Ephemeral });
    }
    if (typeof interaction.deferReply === 'function') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }
    const replyFn = typeof interaction.deferReply === 'function'
        ? (p) => interaction.editReply(p)
        : (p) => interaction.reply({ ...p, flags: MessageFlags.Ephemeral });
    const acId = parseInt(acIdRaw, 10);
    const ActivityCheck = client.models['staff-management-system']['ActivityCheck'];
    const ActivityCheckResponse = client.models['staff-management-system']['ActivityCheckResponse'];

    const check = Number.isInteger(acId) && acId > 0 ? await ActivityCheck.findByPk(acId) : null;
    if (!check) {
        return replyFn({
            content: localize('staff-management-system', 'err-ac-not-found', { id: acIdRaw })
        });
    }

    const responses = await ActivityCheckResponse.findAll({
        where: { activityCheckId: check.id },
        attributes: ['userId', 'createdAt'],
        order: [['createdAt', 'ASC']]
    });

    const guild = (interaction.guild?.members?.cache ? interaction.guild : null)
        || client.guilds?.cache?.get?.(client.guildID);
    let targetRoles = [];
    try {
        targetRoles = JSON.parse(check.targetRoles || '[]');
    } catch {}
    const requiredCount = countRequiredResponses(guild, targetRoles);
    const totalDisplay = requiredCount > 0
        ? `${responses.length} / ${requiredCount}`
        : `${responses.length}`;

    const guildId = interaction.guild?.id || client.guildID;
    const messageLink = buildAcMessageLink(guildId, check.channelId, check.messageId);
    const descParts = [
        `**${localize('staff-management-system', 'ac-tot-res')}:** ${totalDisplay}`
    ];
    if (isDiscordMessageUrl(messageLink)) {
        descParts.push(`**${localize('staff-management-system', 'ac-field-message')}:** [${localize('staff-management-system', 'ac-btn-jump-msg')}](${messageLink})`);
    }

    let fields;
    if (responses.length === 0) {
        fields = [{ name: localize('staff-management-system', 'ac-f-res', { count: 0 }), value: localize('staff-management-system', 'info-none') }];
    } else {
        const mentions = responses.map(r => `<@${r.userId}>`);
        let used = 0;
        let shown = 0;
        while (shown < mentions.length && used + mentions[shown].length + 2 <= RESPONDENTS_LIST_BUDGET) {
            used += mentions[shown].length + 2;
            shown++;
        }
        const items = mentions.slice(0, shown);
        if (shown < mentions.length) {
            items.push(localize('staff-management-system', 'ac-more', { count: mentions.length - shown }));
        }
        fields = chunkFieldLines(localize('staff-management-system', 'ac-f-res', { count: responses.length }), items, ', ');
    }

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'ac-respondents-title', { id: check.id }))
        .setColor(check.status === 'ACTIVE' ? 'Blue' : 'Blurple')
        .setDescription(descParts.join('\n'))
        .addFields(...fields)
    );

    return replyFn({
        embeds: [embed.toJSON()],
        allowedMentions: { parse: [] }
    });
}

async function handleActivityCheckRespondButton(client, interaction, acIdRaw = null) {
    const ActivityCheck = client.models['staff-management-system']['ActivityCheck'];
    const ActivityCheckResponse = client.models['staff-management-system']['ActivityCheckResponse'];

    const parsedId = acIdRaw ? parseInt(acIdRaw, 10) : null;
    const whereClause = Number.isInteger(parsedId) && parsedId > 0
        ? { id: parsedId, status: 'ACTIVE' }
        : { status: 'ACTIVE', messageId: interaction.message.id };

    const activeCheck = await ActivityCheck.findOne({ where: whereClause });
    if (!activeCheck) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-ac-alr-end'),
            flags: MessageFlags.Ephemeral
        });
    }

    const targetRoles = JSON.parse(activeCheck.targetRoles || '[]');
    const hasRole = targetRoles.length === 0 || interaction.member.roles.cache.some(r => targetRoles.includes(r.id));
    if (!hasRole) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-ac-not-req'),
            flags: MessageFlags.Ephemeral
        });
    }

    const existingResponse = await ActivityCheckResponse.findOne({
        where: {
            activityCheckId: activeCheck.id,
            userId: interaction.user.id
        }
    });
    if (existingResponse) {
        return interaction.reply({
            content: localize('staff-management-system', 'info-ac-alr-conf'),
            flags: MessageFlags.Ephemeral
        });
    }

    try {
        await ActivityCheckResponse.create({
            activityCheckId: activeCheck.id,
            userId: interaction.user.id
        });
    } catch (e) {
        if (e.name === 'SequelizeUniqueConstraintError') {
            return interaction.reply({
                content: localize('staff-management-system', 'info-ac-alr-conf'),
                flags: MessageFlags.Ephemeral
            });
        }
        throw e;
    }

    await interaction.reply({
        content: localize('staff-management-system', 'succ-ac-log'),
        flags: MessageFlags.Ephemeral
    });

    const config = getConfig(client, 'activity-checks') || {};
    if (config.autoEndWhenAllResponded) {
        const guild = client.guilds?.cache?.get(client.guildID) || interaction.guild;
        if (guild?.members?.cache) {
            const { expectedCount, failed } = await evaluateCheckParticipants(client, guild, activeCheck);
            if (expectedCount > 0 && failed.length === 0) {
                await endActivityCheckProcess(client, activeCheck);
            }
        }
    }
}

function hasSnapshotData(check) {
    return check
        && check.expectedCount !== null
        && check.expectedCount !== undefined
        && check.respondedCount !== null
        && check.respondedCount !== undefined;
}

function formatPct(responded, expected) {
    if (!expected || expected <= 0) return 0;
    return Math.round((responded / expected) * 100);
}

function computeMedianMs(durationsMs) {
    const valid = durationsMs.filter(d => Number.isFinite(d) && d >= 0).sort((a, b) => a - b);
    if (valid.length === 0) return null;
    const mid = Math.floor(valid.length / 2);
    return valid.length % 2 === 1 ? valid[mid] : Math.round((valid[mid - 1] + valid[mid]) / 2);
}

function formatCompactDuration(ms) {
    const totalSeconds = Math.max(0, Math.round(ms / 1000));
    const totalMinutes = Math.floor(totalSeconds / 60);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    const seconds = totalSeconds % 60;
    if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`;
    if (hours > 0) return `${hours}h`;
    if (minutes > 0) return `${minutes}m`;
    return `${seconds}s`;
}

function getCheckResponseDurations(check, responsesByCheckId) {
    if (!responsesByCheckId || !check?.createdAt) return [];
    const startMs = new Date(check.createdAt).getTime();
    if (!Number.isFinite(startMs)) return [];
    const rows = responsesByCheckId.get(check.id) || [];
    return rows
        .filter(r => r.createdAt)
        .map(r => new Date(r.createdAt).getTime() - startMs)
        .filter(d => Number.isFinite(d) && d >= 0);
}

function classifyTrend(rates) {
    if (rates.length < 3) return null;
    const min = Math.min(...rates);
    const max = Math.max(...rates);
    const range = max - min;
    const net = rates[rates.length - 1] - rates[0];
    let upCount = 0;
    let downCount = 0;
    for (let i = 1; i < rates.length; i++) {
        if (rates[i] > rates[i - 1]) upCount++;
        else if (rates[i] < rates[i - 1]) downCount++;
    }
    if (range <= 5) return localize('staff-management-system', 'ac-analysis-trend-stable');
    if (range >= 35 && Math.abs(net) < range * 0.6) return localize('staff-management-system', 'ac-analysis-trend-varied');
    if (upCount >= 2 && downCount >= 2 && Math.abs(net) < 20) return localize('staff-management-system', 'ac-analysis-trend-varied');
    if (net >= 5 && upCount >= downCount) return localize('staff-management-system', 'ac-analysis-trend-up');
    if (net <= -5 && downCount >= upCount) return localize('staff-management-system', 'ac-analysis-trend-down');
    return localize('staff-management-system', 'ac-analysis-trend-stable');
}

function buildAcAnalysis(check, endedChecksWithData, guildId, options = {}) {
    const { responsesByCheckId = null, nonExemptIdsByCheckId = null } = options;

    const eligible = (endedChecksWithData || [])
        .filter(c => hasSnapshotData(c))
        .sort((a, b) => new Date(a.endTime).getTime() - new Date(b.endTime).getTime() || a.id - b.id);

    const responded = check.respondedCount;
    const expected = check.expectedCount;
    const exempted = check.exemptedCount ?? 0;
    const pct = formatPct(responded, expected);

    const currentMedianMs = computeMedianMs(getCheckResponseDurations(check, responsesByCheckId));
    let quickSummary = localize('staff-management-system', 'ac-analysis-summary', {
        responded,
        expected,
        pct,
        exempted
    });
    if (currentMedianMs !== null) {
        quickSummary += `\n${localize('staff-management-system', 'ac-analysis-median-current', {
            time: formatCompactDuration(currentMedianMs)
        })}`;
    }

    const checkEndMs = new Date(check.endTime).getTime();
    const eligibleUpToCurrent = eligible.filter(c => {
        const t = new Date(c.endTime).getTime();
        return t < checkEndMs || (t === checkEndMs && c.id <= check.id);
    });
    const previousCandidates = eligibleUpToCurrent.filter(c => c.id !== check.id);
    const prevCheck = previousCandidates.length ? previousCandidates[previousCandidates.length - 1] : null;

    let prevComparison = null;
    if (prevCheck) {
        const prevPct = formatPct(prevCheck.respondedCount, prevCheck.expectedCount);
        const diffPct = pct - prevPct;
        const diffCount = responded - prevCheck.respondedCount;
        const prevUrl = buildAcMessageLink(guildId, prevCheck.channelId, prevCheck.messageId);
        const prevLink = isDiscordMessageUrl(prevUrl)
            ? `[${localize('staff-management-system', 'ac-analysis-prev-link')}](${prevUrl})`
            : `${localize('staff-management-system', 'ac-analysis-prev-link')} (#${prevCheck.id})`;

        if (diffPct === 0) {
            prevComparison = localize('staff-management-system', 'ac-analysis-prev-same', {
                link: prevLink,
                pct
            });
        } else {
            const countDiff = diffCount === 0
                ? localize('staff-management-system', 'ac-analysis-count-same')
                : localize('staff-management-system', diffCount > 0 ? 'ac-analysis-count-more' : 'ac-analysis-count-less', {
                    count: Math.abs(diffCount)
                });
            const signedPct = diffPct > 0 ? `+${diffPct}%` : `${diffPct}%`;
            const dir = localize('staff-management-system', diffPct > 0 ? 'ac-analysis-increase' : 'ac-analysis-decrease');
            prevComparison = localize('staff-management-system', 'ac-analysis-prev-diff', {
                countDiff,
                link: prevLink,
                signedPct,
                dir,
                prevPct,
                pct
            });
        }
    }

    const firstDataCheck = eligible.length ? eligible[0] : check;
    const firstEndMs = new Date(firstDataCheck.endTime).getTime();
    const windows = [30, 60, 180].map(days => {
        const windowMs = days * 86400000;
        if (checkEndMs - firstEndMs < windowMs) {
            const availableDate = dateToDiscordTimestamp(new Date(firstEndMs + windowMs), 'D');
            return {
                name: localize('staff-management-system', 'ac-analysis-window-title', { days }),
                value: localize('staff-management-system', 'ac-analysis-window-none', { date: availableDate })
            };
        }

        const windowChecks = eligible.filter(c => {
            if (c.id === check.id || !c.expectedCount || c.expectedCount <= 0) return false;
            const t = new Date(c.endTime).getTime();
            return t >= checkEndMs - windowMs && t <= checkEndMs;
        });

        if (windowChecks.length === 0) {
            return {
                name: localize('staff-management-system', 'ac-analysis-window-title', { days }),
                value: localize('staff-management-system', 'ac-analysis-window-empty')
            };
        }

        const avgPct = Math.round(
            windowChecks.reduce((sum, c) => sum + formatPct(c.respondedCount, c.expectedCount), 0) / windowChecks.length
        );
        const diff = pct - avgPct;
        const deltaText = diff === 0
            ? localize('staff-management-system', 'ac-analysis-delta-same')
            : localize('staff-management-system', diff > 0 ? 'ac-analysis-delta-higher' : 'ac-analysis-delta-lower', {
                signedPct: diff > 0 ? `+${diff}%` : `${diff}%`
            });

        let value = localize('staff-management-system', 'ac-analysis-window-val', {
            avgPct,
            count: windowChecks.length,
            pct,
            deltaText,
            days
        });

        if (responsesByCheckId && currentMedianMs !== null) {
            const windowDurations = windowChecks.flatMap(c => getCheckResponseDurations(c, responsesByCheckId));
            const windowMedianMs = computeMedianMs(windowDurations);
            if (windowMedianMs !== null && windowMedianMs > 0) {
                const medDiffPct = Math.round(((currentMedianMs - windowMedianMs) / windowMedianMs) * 100);
                const prevFmt = formatCompactDuration(windowMedianMs);
                const currFmt = formatCompactDuration(currentMedianMs);
                let medianLine;
                if (medDiffPct === 0) {
                    medianLine = localize('staff-management-system', 'ac-analysis-median-same', {
                        prev: prevFmt,
                        curr: currFmt
                    });
                } else if (medDiffPct > 0) {
                    medianLine = localize('staff-management-system', 'ac-analysis-median-slower', {
                        prev: prevFmt,
                        curr: currFmt,
                        pct: medDiffPct
                    });
                } else {
                    medianLine = localize('staff-management-system', 'ac-analysis-median-faster', {
                        prev: prevFmt,
                        curr: currFmt,
                        pct: Math.abs(medDiffPct)
                    });
                }
                value += `\n${medianLine}`;
            }
        }

        return {
            name: localize('staff-management-system', 'ac-analysis-window-title', { days }),
            value
        };
    });

    // Response rate trend line (last 3 to 10 checks with snapshot data)
    let trendLine = null;
    const trendChecks = eligibleUpToCurrent.filter(c => c.expectedCount > 0).slice(-10);
    if (trendChecks.length >= 3) {
        const rates = trendChecks.map(c => formatPct(c.respondedCount, c.expectedCount));
        trendLine = `${rates.map(r => `${r}%`).join(' > ')} (${classifyTrend(rates)})`;
    }

    // Top 3 repeat non-responders (3+ consecutive misses across recent checks)
    let repeatNonResponders = null;
    if (eligibleUpToCurrent.length >= 3 && responsesByCheckId && nonExemptIdsByCheckId) {
        const recentDesc = [...eligibleUpToCurrent].reverse();
        const candidateIds = new Set();
        for (const c of recentDesc.slice(0, 3)) {
            const ids = nonExemptIdsByCheckId.get(c.id);
            if (ids) ids.forEach(id => candidateIds.add(id));
        }
        const streaks = [];
        for (const userId of candidateIds) {
            let streak = 0;
            for (const c of recentDesc) {
                const required = nonExemptIdsByCheckId.get(c.id);
                if (!required || !required.has(userId)) break;
                const resRows = responsesByCheckId.get(c.id) || [];
                if (resRows.some(r => r.userId === userId)) break;
                streak++;
            }
            if (streak >= 3) streaks.push({ userId, streak });
        }
        streaks.sort((a, b) => b.streak - a.streak);
        const top3 = streaks.slice(0, 3);
        repeatNonResponders = top3.length > 0
            ? top3.map((entry, idx) => `${idx + 1}. <@${entry.userId}> (${localize('staff-management-system', 'ac-analysis-miss-streak', { count: entry.streak })})`).join('\n')
            : localize('staff-management-system', 'ac-analysis-repeat-none');
    }

    // All-time records across eligible checks with expectedCount > 0
    let allTimeRecords = null;
    const recordPool = eligible.filter(c => c.expectedCount > 0);
    if (recordPool.length > 0) {
        let best = recordPool[0];
        let lowest = recordPool[0];
        for (const c of recordPool) {
            const cPct = formatPct(c.respondedCount, c.expectedCount);
            if (cPct >= formatPct(best.respondedCount, best.expectedCount)) best = c;
            if (cPct <= formatPct(lowest.respondedCount, lowest.expectedCount)) lowest = c;
        }
        const formatRecordLink = (c) => {
            const url = buildAcMessageLink(guildId, c.channelId, c.messageId);
            return isDiscordMessageUrl(url)
                ? `[${localize('staff-management-system', 'ac-btn-jump-msg')}](${url})`
                : `#${c.id}`;
        };
        const avgPct = Math.round(
            recordPool.reduce((sum, c) => sum + formatPct(c.respondedCount, c.expectedCount), 0) / recordPool.length
        );
        allTimeRecords = localize('staff-management-system', 'ac-analysis-records', {
            bestPct: formatPct(best.respondedCount, best.expectedCount),
            bestId: best.id,
            bestLink: formatRecordLink(best),
            avgPct,
            lowPct: formatPct(lowest.respondedCount, lowest.expectedCount),
            lowId: lowest.id,
            lowLink: formatRecordLink(lowest)
        });
    }

    return {
        quickSummary,
        prevComparison,
        windows,
        trendLine,
        repeatNonResponders,
        allTimeRecords
    };
}

async function handleAcAnalysisButton(client, interaction, acIdRaw) {
    if (!interaction.member || !canManageChecks(client, interaction.member)) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-gen-no-perm'),
            flags: MessageFlags.Ephemeral
        });
    }
    const deferred = typeof interaction.deferReply === 'function';
    if (deferred) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const replyFn = deferred
        ? (p) => interaction.editReply(p)
        : (p) => interaction.reply({ ...p, flags: MessageFlags.Ephemeral });

    const acId = parseInt(acIdRaw, 10);
    const ActivityCheck = client.models['staff-management-system']['ActivityCheck'];
    const ActivityCheckResponse = client.models['staff-management-system']['ActivityCheckResponse'];
    const StaffProfile = client.models['staff-management-system']['StaffProfile'];
    const check = Number.isInteger(acId) && acId > 0 ? await ActivityCheck.findByPk(acId) : null;

    if (!check) {
        return replyFn({
            content: localize('staff-management-system', 'err-ac-not-found', { id: acIdRaw })
        });
    }
    if (!hasSnapshotData(check)) {
        return replyFn({
            content: localize('staff-management-system', 'err-ac-analysis-na')
        });
    }

    const endedChecks = await ActivityCheck.findAll({
        where: {
            status: 'ENDED',
            expectedCount: { [Op.not]: null },
            respondedCount: { [Op.not]: null }
        },
        order: [['endTime', 'ASC'], ['id', 'ASC']]
    });

    const allIds = [...new Set([check.id, ...endedChecks.map(c => c.id)])];
    const responsesByCheckId = new Map();
    if (ActivityCheckResponse?.findAll && allIds.length > 0) {
        const allResponses = await ActivityCheckResponse.findAll({
            where: { activityCheckId: { [Op.in]: allIds } },
            attributes: ['activityCheckId', 'userId', 'createdAt']
        });
        for (const r of allResponses) {
            if (!responsesByCheckId.has(r.activityCheckId)) responsesByCheckId.set(r.activityCheckId, []);
            responsesByCheckId.get(r.activityCheckId).push(r);
        }
    }

    const guild = (interaction.guild?.members?.cache ? interaction.guild : null)
        || client.guilds?.cache?.get?.(client.guildID);
    const nonExemptIdsByCheckId = new Map();
    if (guild?.members?.cache && endedChecks.length >= 3) {
        const config = getConfig(client, 'activity-checks') || {};
        const allMemberIds = [...guild.members.cache.keys()];
        const profiles = (StaffProfile?.findAll && allMemberIds.length > 0)
            ? await StaffProfile.findAll({ where: { userId: { [Op.in]: allMemberIds } } })
            : [];
        const profileById = new Map(profiles.map(p => [p.userId, p]));

        for (const c of endedChecks) {
            let targetRoles = [];
            try {
                targetRoles = JSON.parse(c.targetRoles || '[]');
            } catch {}
            const eligibleMembers = guild.members.cache.filter(
                m => !m.user.bot && m.roles.cache.some(r => targetRoles.includes(r.id))
            );
            const nonExempt = new Set();
            eligibleMembers.forEach(m => {
                if (!isMemberException(m, profileById.get(m.id), config)) {
                    nonExempt.add(m.id);
                }
            });
            nonExemptIdsByCheckId.set(c.id, nonExempt);
        }
    }

    const guildId = interaction.guild?.id || client.guildID;
    const analysis = buildAcAnalysis(check, endedChecks, guildId, {
        responsesByCheckId,
        nonExemptIdsByCheckId: nonExemptIdsByCheckId.size > 0 ? nonExemptIdsByCheckId : null
    });

    const fields = [
        { name: localize('staff-management-system', 'ac-analysis-summary-title'), value: analysis.quickSummary }
    ];
    if (analysis.prevComparison) {
        fields.push({ name: localize('staff-management-system', 'ac-analysis-prev-title'), value: analysis.prevComparison });
    }
    if (analysis.trendLine) {
        fields.push({ name: localize('staff-management-system', 'ac-analysis-trend-title'), value: analysis.trendLine });
    }
    if (analysis.repeatNonResponders) {
        fields.push({ name: localize('staff-management-system', 'ac-analysis-repeat-title'), value: analysis.repeatNonResponders });
    }
    fields.push(...analysis.windows);
    if (analysis.allTimeRecords) {
        fields.push({ name: localize('staff-management-system', 'ac-analysis-records-title'), value: analysis.allTimeRecords });
    }

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'ac-analysis-title', { id: check.id }))
        .setColor('Blurple')
        .addFields(...fields)
    );

    return replyFn({
        embeds: [embed.toJSON()],
        allowedMentions: { parse: [] }
    });
}

module.exports = {
    canManageChecks,
    canToggleCheckReminder,
    buildAcMessageLink,
    cancelActivityCheckJobs,
    evaluateCheckParticipants,
    buildAcAnalysis,
    startActivityCheck,
    sendActivityCheckReminder,
    scheduleActivityCheckJobs,
    restoreActiveActivityChecks,
    endActivityCheckProcess,
    initActivityCheckAutomation,
    handleActivityCheckStart,
    handleActivityCheckView,
    handleToggleReminderButton,
    handleActivityCheckEnd,
    handleViewRespondentsButton,
    handleAcAnalysisButton,
    handleActivityCheckRespondButton,
    getIsoWeekNumber
};
