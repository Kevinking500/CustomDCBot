/**
 * User panel and related subpages logic for the Staff Management module
 * @module staff-management-system
 * @author itskevinnn
 */

const {
    EmbedBuilder,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle
} = require('discord.js');
const { Op } = require('sequelize');
const schedule = require('node-schedule');
const { dateToDiscordTimestamp } = require('../../../src/functions/helpers');
const { localize } = require('../../../src/functions/localize');
const {
    getConfig,
    applyFooter,
    buildPaginationRow,
    formatDuration,
    formatStatusLabel,
    fetchMember
} = require('./localHelpers');

// ---------- User Panel ----------
function capPanelText(str, max = 500) {
    const s = String(str ?? '');
    return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

function clampPanelPage(page, count) {
    const totalPages = count > 3 ? 1 + Math.ceil((count - 3) / 5) : 1;
    const safePage = Math.max(1, Math.min(parseInt(page, 10) || 1, totalPages));
    const limit = safePage === 1 ? 3 : 5;
    const offset = safePage === 1 ? 0 : 3 + ((safePage - 2) * 5);
    return { safePage, totalPages, limit, offset };
}

function capPanelDesc(desc, max = 4090) {
    return desc.length > max ? `${desc.slice(0, max - 3)}...` : desc;
}

async function generatePanelSubpage(client, targetUser, type, page) {
    if (type === 'infractions') return await generatePanelInfractions(client, targetUser, page);
    if (type === 'promotions') return await generatePanelPromotions(client, targetUser, page);
    if (type === 'reviews') return await generatePanelReviews(client, targetUser, page);
    if (type === 'status') return await generatePanelStatus(client, targetUser, page);
    if (type === 'activity') return await generatePanelActivity(client, targetUser, page);
    return null;
}

// Overview page
async function generateUserPanel(client, targetUser) {
    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'panel-title', {
            username: targetUser.username
        }))
        .setDescription(localize('staff-management-system', 'panel-desc', {
            mention: targetUser.toString(),
            id: targetUser.id
        }))
        .setThumbnail(targetUser.displayAvatarURL({ dynamic: true }))
        .setColor('Blurple')
    );

    const menu = new StringSelectMenuBuilder()
        .setCustomId(`staff-mgmt_panel-menu_${targetUser.id}`)
        .setPlaceholder(localize('staff-management-system', 'panel-ph'))
        .addOptions(
            new StringSelectMenuOptionBuilder()
                .setLabel(localize('staff-management-system', 'opt-over'))
                .setValue('overview')
                .setEmoji('🏠'),
            new StringSelectMenuOptionBuilder()
                .setLabel(localize('staff-management-system', 'opt-act'))
                .setValue('activity')
                .setEmoji('📋'),
            new StringSelectMenuOptionBuilder()
                .setLabel(localize('staff-management-system', 'opt-inf'))
                .setValue('infractions')
                .setEmoji('⚠️'),
            new StringSelectMenuOptionBuilder()
                .setLabel(localize('staff-management-system', 'opt-prom'))
                .setValue('promotions')
                .setEmoji('🎉'),
            new StringSelectMenuOptionBuilder()
                .setLabel(localize('staff-management-system', 'opt-rev'))
                .setValue('reviews')
                .setEmoji('⭐'),
            new StringSelectMenuOptionBuilder()
                .setLabel(localize('staff-management-system', 'opt-shi'))
                .setValue('shifts')
                .setEmoji('⏱️'),
            new StringSelectMenuOptionBuilder()
                .setLabel(localize('staff-management-system', 'opt-sta'))
                .setValue('status')
                .setEmoji('🌙'),
            new StringSelectMenuOptionBuilder()
                .setLabel(localize('staff-management-system', 'opt-del'))
                .setValue('deletion')
                .setEmoji('🗑️')
        );

    const row = new ActionRowBuilder().addComponents(menu);
    return {
        embeds: [embed.toJSON()],
        components: [row.toJSON()]
    };
}

// Infractions page
async function generatePanelInfractions(client, targetUser, page = 1) {
    const Infraction = client.models['staff-management-system']['Infraction'];
    const allInfractions = await Infraction.findAll({
        where: {userId: targetUser.id}
    });
    const count = allInfractions.length;

    const { safePage, totalPages, limit, offset } = clampPanelPage(page, count);

    const typeCounts = {};
    allInfractions.forEach(inf => { typeCounts[inf.type] = (typeCounts[inf.type] || 0) + 1; });
    const typeStrings = Object.entries(typeCounts).map(([type, qty]) => `${capPanelText(type, 80)}: **${qty}**`).join('\n');

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'p-inf-title', { username: targetUser.username }))
        .setColor('Red')
        .setThumbnail(targetUser.displayAvatarURL({ dynamic: true }))
    );

    let desc = localize('staff-management-system', 'p-inf-desc', {
        count: count, types: capPanelText(typeStrings, 600) || localize('staff-management-system', 'info-none')
    });

    const rows = await Infraction.findAll({
        where: {userId: targetUser.id},
        order: [['createdAt', 'DESC']],
        limit,
        offset
    });

    if (rows.length === 0) {
        desc = desc + localize('staff-management-system', 'p-no-hist');
    } else {
        desc = desc + rows.map(r => {
            const statusIcon = r.active ? '🔴' : localize('staff-management-system', 'icon-voided');
            const expiry = r.expiresAt ? `\n**${localize('staff-management-system', 'label-exp')}:** ${dateToDiscordTimestamp(r.expiresAt, 'R')}` : '';
            return `**${statusIcon} ${localize('staff-management-system', 'label-case')} #${r.caseId} - ${capPanelText(r.type, 80)}**\n**${localize('staff-management-system', 'label-date')}:** ${dateToDiscordTimestamp(r.createdAt, 'f')}\n**${localize('staff-management-system', 'general-rsn')}:** ${capPanelText(r.reason, 450)}${expiry}`;
        }).join('\n\n');
    }

    embed.setDescription(capPanelDesc(desc));
    embed.addFields({ name: '\u200b', value: localize('staff-management-system', 'page-count', { page: safePage, total: totalPages }) });

    const menu = ActionRowBuilder.from((await generateUserPanel(client, targetUser)).components[0]);
    menu.components[0].options.find(opt => opt.data.value === 'infractions').data.default = true;

    const paginationRow = buildPaginationRow(
        `staff-mgmt_panel-inf_${targetUser.id}_${safePage - 1}`,
        'panel_inf_count',
        `staff-mgmt_panel-inf_${targetUser.id}_${safePage + 1}`,
        safePage,
        totalPages
    );

    return {
        embeds: [embed.toJSON()],
        components: [menu.toJSON(), paginationRow.toJSON()]
    };
}

// Promotions page
async function generatePanelPromotions(client, targetUser, page = 1) {
    const Promotion = client.models['staff-management-system']['Promotion'];
    const count = await Promotion.count({
        where: {userId: targetUser.id}
    });

    const { safePage, totalPages, limit, offset } = clampPanelPage(page, count);

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'p-prom-title', {
            username: targetUser.username
        }))
        .setColor('Gold')
        .setThumbnail(targetUser.displayAvatarURL({ dynamic: true }))
    );

    let desc = localize('staff-management-system', 'p-prom-desc', { count: count });
    const rows = await Promotion.findAll({
        where: {userId: targetUser.id},
        order: [['createdAt', 'DESC']],
        limit,
        offset
    });

    if (rows.length === 0) {
        desc = desc + localize('staff-management-system', 'p-no-hist');
    } else {
        desc = desc + rows.map(r => {
            const statusBadge = r.status && r.status !== 'APPROVED' ? ` **[${formatStatusLabel(r.status)}]**\n` : '';
            return `${statusBadge}**${localize('staff-management-system', 'label-role')}:** <@&${r.newRole}>\n**${localize('staff-management-system', 'label-prom-by')}:** <@${r.issuerId}>\n**${localize('staff-management-system', 'label-date')}:** ${dateToDiscordTimestamp(r.createdAt, 'R')}\n**${localize('staff-management-system', 'general-rsn')}:** ${capPanelText(r.reason, 450)}`;
        }).join('\n\n');
    }

    embed.setDescription(capPanelDesc(desc));
    embed.addFields({ name: '\u200b', value: localize('staff-management-system', 'page-count', { page: safePage, total: totalPages }) });

    const menu = ActionRowBuilder.from((await generateUserPanel(client, targetUser)).components[0]);
    menu.components[0].options.find(opt => opt.data.value === 'promotions').data.default = true;

    const paginationRow = buildPaginationRow(
        `staff-mgmt_panel-prom_${targetUser.id}_${safePage - 1}`,
        'panel_prom_count',
        `staff-mgmt_panel-prom_${targetUser.id}_${safePage + 1}`,
        safePage,
        totalPages
    );

    return {
        embeds: [embed.toJSON()],
        components: [menu.toJSON(), paginationRow.toJSON()]
    };
}

// Reviews page
async function generatePanelReviews(client, targetUser, page = 1) {
    const Review = client.models['staff-management-system']['StaffReview'];
    const allReviews = await Review.findAll({
        where: {targetId: targetUser.id}
    });
    const count = allReviews.length;

    const { safePage, totalPages, limit, offset } = clampPanelPage(page, count);

    const avg = count
        ? (allReviews.reduce((a, b) => a + b.stars, 0) / count).toFixed(1)
        : 0;

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'p-rev-title', {
            username: targetUser.username
        }))
        .setColor('Gold')
        .setThumbnail(targetUser.displayAvatarURL({ dynamic: true }))
    );

    let desc = localize('staff-management-system', 'p-rev-desc', { count: count, avg: avg });

    const rows = await Review.findAll({
        where: {targetId: targetUser.id},
        order: [['createdAt', 'DESC']],
        limit,
        offset
    });
    if (rows.length === 0) desc = desc + localize('staff-management-system', 'p-no-hist');
    else desc = desc + rows.map(r => `**${'⭐'.repeat(Math.max(1, Math.min(5, r.stars || 1)))}** ${localize('staff-management-system', 'label-by')} <@${r.authorId}>\n"${capPanelText(r.comment, 450)}"`).join('\n\n');

    embed.setDescription(capPanelDesc(desc));
    embed.addFields({
        name: '\u200b',
        value: localize('staff-management-system', 'page-count', {
            page: safePage, total: totalPages
        })
    });

    const menu = ActionRowBuilder.from((await generateUserPanel(client, targetUser)).components[0]);
    menu.components[0].options.find(opt => opt.data.value === 'reviews').data.default = true;

    const paginationRow = buildPaginationRow(
        `staff-mgmt_panel-rev_${targetUser.id}_${safePage - 1}`,
        'panel_rev_count',
        `staff-mgmt_panel-rev_${targetUser.id}_${safePage + 1}`,
        safePage,
        totalPages
    );

    return {
        embeds: [embed.toJSON()],
        components: [menu.toJSON(), paginationRow.toJSON()]
    };
}

// Status page
async function generatePanelStatus(client, targetUser, page = 1) {
    const LoaRequest = client.models['staff-management-system']['LoaRequest'];
    const allStatuses = await LoaRequest.findAll({
        where: {userId: targetUser.id},
        order: [['createdAt', 'DESC']]
    });
    const count = allStatuses.length;

    const { safePage, totalPages, limit, offset } = clampPanelPage(page, count);

    const statusPriority = ['ACTIVE', 'SCHEDULED', 'PENDING', 'APPROVED'];
    const now = new Date();
    const activeStatus = statusPriority
        .map(st => allStatuses.find(s => s.status === st && new Date(s.endDate) > now))
        .find(Boolean) || null;
    let activeText = localize('staff-management-system', 'info-none');
    if (activeStatus) {
        activeText = `**${activeStatus.type}** (${formatStatusLabel(activeStatus.status)})\n${localize('staff-management-system', 'label-end')}: ${dateToDiscordTimestamp(activeStatus.endDate, 'R')}`;
    }

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'p-sta-title', {
            username: targetUser.username
        }))
        .setColor('Green')
        .setThumbnail(targetUser.displayAvatarURL({ dynamic: true }))
    );

    let desc = localize('staff-management-system', 'p-sta-desc', {
        count: count, active: activeText
    });

    const rows = await LoaRequest.findAll({
        where: {userId: targetUser.id},
        order: [['createdAt', 'DESC']],
        limit,
        offset
    });
    if (rows.length === 0) desc = desc + localize('staff-management-system', 'p-no-hist');
    else {
        const icons = {
            ACTIVE: '✅',
            SCHEDULED: '🗓️',
            APPROVED: '✅',
            DENIED: '❌',
            EXPIRED: '⌛',
            ENDED_EARLY: '⏹️',
            ENDED: '⏹️',
            CANCELLED: '🚫',
            PENDING: '🕐'
        };
        desc = desc + rows.map(r => {
            const noteText = r.note && String(r.note).trim() ? capPanelText(String(r.note).trim(), 250) : localize('staff-management-system', 'label-na');
            return `**${icons[r.status] || '❓'} ${r.type} - ${formatStatusLabel(r.status)}**\n` +
                `**${localize('staff-management-system', 'general-start')}:** ${dateToDiscordTimestamp(r.startDate, 'D')}\n` +
                `**${localize('staff-management-system', 'general-end')}:** ${dateToDiscordTimestamp(r.endDate, 'D')}\n` +
                `**${localize('staff-management-system', 'general-rsn')}:** ${capPanelText(r.reason, 300)}\n` +
                `**${localize('staff-management-system', 'label-note')}:** ${noteText}`;
        }).join('\n\n');
    }

    embed.setDescription(capPanelDesc(desc));
    embed.addFields({
        name: '\u200b',
        value: localize('staff-management-system', 'page-count', {
            page: safePage,
            total: totalPages
        })
    });

    const menu = ActionRowBuilder.from((await generateUserPanel(client, targetUser)).components[0]);
    menu.components[0].options.find(opt => opt.data.value === 'status').data.default = true;

    const paginationRow = buildPaginationRow(
        `staff-mgmt_panel-stat_${targetUser.id}_${safePage - 1}`,
        'panel_stat_count',
        `staff-mgmt_panel-stat_${targetUser.id}_${safePage + 1}`,
        safePage,
        totalPages
    );

    return {
        embeds: [embed.toJSON()],
        components: [menu.toJSON(), paginationRow.toJSON()]
    };
}

// Activity checks page
async function generatePanelActivity(client, targetUser, page = 1) {
    const ActivityCheck = client.models['staff-management-system']['ActivityCheck'];
    const ActivityCheckResponse = client.models['staff-management-system']['ActivityCheckResponse'];

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 90);

    const recentChecks = await ActivityCheck.findAll({
        where: {
            createdAt: { [Op.gte]: cutoff }
        },
        order: [['createdAt', 'DESC']]
    });

    if (recentChecks.length === 0) {
        const embed = applyFooter(client, new EmbedBuilder()
            .setTitle(localize('staff-management-system', 'p-act-title', {
                username: targetUser.username
            }))
            .setColor('Blue')
            .setThumbnail(targetUser.displayAvatarURL({ dynamic: true }))
            .setDescription(localize('staff-management-system', 'p-act-desc', { count: 0 }) + localize('staff-management-system', 'p-no-hist'))
        );

        const menu = ActionRowBuilder.from((await generateUserPanel(client, targetUser)).components[0]);
        menu.components[0].options.find(opt => opt.data.value === 'activity').data.default = true;

        return {
            embeds: [embed.toJSON()],
            components: [menu.toJSON()]
        };
    }

    const checkIds = recentChecks.map(check => check.id);
    const responses = await ActivityCheckResponse.findAll({
        where: {
            activityCheckId: { [Op.in]: checkIds },
            userId: targetUser.id
        },
        attributes: ['activityCheckId']
    });

    const respondedCheckIds = new Set(responses.map(response => response.activityCheckId));
    const historyRows = recentChecks.filter(check => respondedCheckIds.has(check.id));

    const count = historyRows.length;
    const { safePage, totalPages, limit, offset } = clampPanelPage(page, count);
    const paginatedRows = historyRows.slice(offset, offset + limit);

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'p-act-title', {
            username: targetUser.username
        }))
        .setColor('Blue')
        .setThumbnail(targetUser.displayAvatarURL({ dynamic: true }))
    );

    let desc = localize('staff-management-system', 'p-act-desc', { count });

    if (paginatedRows.length === 0) {
        desc = desc + localize('staff-management-system', 'p-no-hist');
    } else {
        desc = desc + paginatedRows.map(r => `**${localize('staff-management-system', 'label-chk')} ${dateToDiscordTimestamp(r.createdAt, 'D')}**\n` +
            `**${localize('staff-management-system', 'label-end')}:** ${dateToDiscordTimestamp(r.endTime, 'F')}\n` +
            `**${localize('staff-management-system', 'label-chan')}:** <#${r.channelId}>`
        ).join('\n\n');
    }

    embed.setDescription(capPanelDesc(desc));
    embed.addFields({
        name: '\u200b',
        value: localize('staff-management-system', 'page-count', { page: safePage, total: totalPages })
    });

    const menu = ActionRowBuilder.from((await generateUserPanel(client, targetUser)).components[0]);
    menu.components[0].options.find(opt => opt.data.value === 'activity').data.default = true;

    const paginationRow = buildPaginationRow(
        `staff-mgmt_panel-act_${targetUser.id}_${safePage - 1}`,
        'panel_act_count',
        `staff-mgmt_panel-act_${targetUser.id}_${safePage + 1}`,
        safePage,
        totalPages
    );

    return {
        embeds: [embed.toJSON()],
        components: [menu.toJSON(), paginationRow.toJSON()]
    };
}

// Shifts page
async function generatePanelShifts(client, targetUser) {
    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'p-shi-title', {
            username: targetUser.username
        }))
        .setColor('Purple')
        .setThumbnail(targetUser.displayAvatarURL({ dynamic: true }))
    );

    try {
        const Shift = client.models['staff-management-system']['StaffShift'];
        const config = getConfig(client, 'shifts') || {};
        const shifts = await Shift.findAll({
            where: {
                userId: targetUser.id,
                endTime: {[Op.not]: null},
                duration: {[Op.not]: null}
            }
        });

        const totalShifts = shifts.length;
        const totalSeconds = shifts.reduce((sum, s) => sum + (parseInt(s.duration, 10) || 0), 0);

        const breakdown = {};
        shifts.forEach(log => {
            const t = log.type || 'Staff';
            breakdown[t] = (breakdown[t] || 0) + (parseInt(log.duration, 10) || 0);
        });
        const breakdownStr = Object.entries(breakdown).sort((a, b) => b[1] - a[1]).map(([type, sec]) => `• ${type}: ${formatDuration(sec)}`).join('\n') || localize('staff-management-system', 'info-none');

        let quotaStr = localize('staff-management-system', 'no-quota-configured');
        const guild = client.guilds.cache.get(client.guildID);
        const member = await fetchMember(guild, targetUser.id);

        if (member && config.enableQuotas && config.quotas) {
            let bestQuota = null;
            let highestPosition = -1;
            for (const [roleId, hoursStr] of Object.entries(config.quotas)) {
                const hours = parseFloat(hoursStr);
                const role = guild.roles.cache.get(roleId);
                if (role && member.roles.cache.has(roleId) && role.position > highestPosition) {
                    highestPosition = role.position;
                    bestQuota = { hours };
                }
            }

            if (bestQuota) {
                const timeframe = config.quotaTimeframe || 'Weekly';
                const cutoff = new Date();
                if (timeframe === 'Weekly') {
                    cutoff.setDate(cutoff.getDate() - 7);
                } else {
                    const day = cutoff.getDate();
                    cutoff.setDate(1);
                    cutoff.setMonth(cutoff.getMonth() - 1);
                    const lastDay = new Date(cutoff.getFullYear(), cutoff.getMonth() + 1, 0).getDate();
                    cutoff.setDate(Math.min(day, lastDay));
                }

                const recentShifts = await Shift.findAll({
                    where: {
                        userId: targetUser.id,
                        startTime: {[Op.gt]: cutoff},
                        endTime: {[Op.not]: null},
                        duration: {[Op.not]: null}
                    }
                });
                const recentSeconds = recentShifts.reduce((sum, s) => sum + (parseInt(s.duration, 10) || 0), 0);
                const requiredSeconds = bestQuota.hours * 3600;
                const isMet = recentSeconds >= requiredSeconds;

                quotaStr = localize('staff-management-system', 'duty-quota-str', {
                    timeframe,
                    duration: formatDuration(recentSeconds),
                    hours: bestQuota.hours,
                    result: isMet
                        ? localize('staff-management-system', 'duty-quota-met')
                        : localize('staff-management-system', 'duty-quota-failed')
                });
            }
        }

        const allResults = await Shift.findAll({
            attributes: ['userId', [Shift.sequelize.fn('SUM', Shift.sequelize.col('duration')), 'totalDuration']],
            where: { endTime: { [Op.not]: null }, duration: { [Op.not]: null } },
            group: ['userId'],
            order: [[Shift.sequelize.literal('totalDuration'), 'DESC']]
        });

        const lbIndex = allResults.findIndex(p => p.userId === targetUser.id);
        const lbRank = lbIndex !== -1
            ? `${lbIndex + 1} / ${allResults.length}`
            : localize('staff-management-system', 'label-unranked');

        embed.setDescription(localize('staff-management-system', 'panel-shifts-desc', {
            totalShifts,
            totalSeconds: formatDuration(totalSeconds),
            lbRank,
            breakdownStr,
            quotaStr
        }));

    } catch (e) {
        client.logger.error(localize('staff-management-system', 'log-panel-error', { error: e.stack || e.message }));
        embed.setDescription(localize('staff-management-system', 'err-shift-data-unavailable', { error: e.message }));
    }

    const menu = ActionRowBuilder.from((await generateUserPanel(client, targetUser)).components[0]);
    menu.components[0].options.find(opt => opt.data.value === 'shifts').data.default = true;

    const historyBtnRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`duty-mgmt_hist_${targetUser.id}_1_All`)
            .setLabel(localize('staff-management-system', 'btn-view-history'))
            .setStyle(ButtonStyle.Secondary)
    );

    return {
        embeds: [embed.toJSON()],
        components: [menu.toJSON(), historyBtnRow.toJSON()]
    };
}

// Deletion page
async function generatePanelDeletion(client, targetUser) {
    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'panel-deletion-title', { tag: targetUser.username }))
        .setDescription(localize('staff-management-system', 'panel-deletion-desc', { mention: targetUser.toString() }))
        .setColor('DarkRed')
        .setThumbnail(targetUser.displayAvatarURL({ dynamic: true }))
    );

    const menu = new StringSelectMenuBuilder()
        .setCustomId(`staff-mgmt_delete-menu_${targetUser.id}`)
        .setPlaceholder(localize('staff-management-system', 'panel-deletion-placeholder'))
        .addOptions(
            new StringSelectMenuOptionBuilder()
                .setLabel(localize('staff-management-system', 'panel-opt-back'))
                .setValue('back')
                .setEmoji('◀️'),
            new StringSelectMenuOptionBuilder()
                .setLabel(localize('staff-management-system', 'panel-opt-del-act'))
                .setValue('del_activity')
                .setEmoji('📋'),
            new StringSelectMenuOptionBuilder()
                .setLabel(localize('staff-management-system', 'panel-opt-del-inf'))
                .setValue('del_infractions')
                .setEmoji('⚠️'),
            new StringSelectMenuOptionBuilder()
                .setLabel(localize('staff-management-system', 'panel-opt-del-prom'))
                .setValue('del_promotions')
                .setEmoji('🎉'),
            new StringSelectMenuOptionBuilder()
                .setLabel(localize('staff-management-system', 'panel-opt-del-rev'))
                .setValue('del_reviews')
                .setEmoji('⭐'),
            new StringSelectMenuOptionBuilder()
                .setLabel(localize('staff-management-system', 'panel-opt-del-shifts'))
                .setValue('del_shifts')
                .setEmoji('⏱️'),
            new StringSelectMenuOptionBuilder()
                .setLabel(localize('staff-management-system', 'panel-opt-del-status'))
                .setValue('del_status')
                .setEmoji('🌙'),
            new StringSelectMenuOptionBuilder()
                .setLabel(localize('staff-management-system', 'panel-opt-del-all'))
                .setValue('del_all')
                .setEmoji('💥')
        );

    return {
        embeds: [embed.toJSON()],
        components: [new ActionRowBuilder().addComponents(menu).toJSON()]
    };
}

async function isUserSuspended(client, targetId) {
    const StaffProfile = client.models?.['staff-management-system']?.['StaffProfile'];
    if (!StaffProfile?.findByPk) return false;
    const profile = await StaffProfile.findByPk(targetId);
    return Boolean(profile?.isSuspended);
}

async function executeDataDeletion(client, targetId, dataType) {
    const models = client.models['staff-management-system'];
    const guild = client.guilds?.cache?.get?.(client.guildID) || null;
    const dutyMod = require('./duty');
    const statusMod = require('./staffStatus');

    const runDeletion = async () => {
        if (['del_infractions', 'del_all'].includes(dataType)) {
            if (await isUserSuspended(client, targetId)) {
                const err = new Error('Cannot delete infractions or all data while user is suspended');
                err.code = 'USER_SUSPENDED';
                throw err;
            }
            await models.Infraction.destroy({
                where: { userId: targetId }
            });
        }

        if (['del_promotions', 'del_all'].includes(dataType)) {
            await models.Promotion.destroy({
                where: { userId: targetId }
            });
        }

        if (['del_reviews', 'del_all'].includes(dataType)) {
            await models.StaffReview.destroy({
                where: { targetId }
            });
        }

        const profileUpdates = {};
        const rolesToRemove = [];
        let shouldUpdateDutyBoards = false;
        let shouldUpdateStatusBoards = false;

        if (['del_shifts', 'del_all'].includes(dataType)) {
            if (models.StaffShift) {
                if (typeof models.StaffShift.findAll === 'function') {
                    const openShifts = await models.StaffShift.findAll({
                        where: { userId: targetId, endTime: null }
                    }).catch(() => []);
                    for (const s of openShifts) {
                        if (!s?.id) continue;
                        if (typeof dutyMod.cancelShiftTimers === 'function') {
                            dutyMod.cancelShiftTimers(s.id);
                        } else {
                            for (const kind of ['checkin', 'autoend', 'brkwarn', 'brkend']) {
                                const job = schedule.scheduledJobs[`staff-mgmt-shift-${kind}-${s.id}`];
                                if (job) job.cancel();
                            }
                        }
                        if (typeof dutyMod.deleteDutyMeta === 'function') {
                            await dutyMod.deleteDutyMeta(client, `checkin_anchor:${s.id}`);
                        } else if (models.DutyMeta?.destroy) {
                            await models.DutyMeta.destroy({ where: { key: `checkin_anchor:${s.id}` } }).catch(() => {});
                        } else if (models.DutyMeta?.upsert) {
                            await models.DutyMeta.upsert({ key: `checkin_anchor:${s.id}`, value: null }).catch(() => {});
                        }
                    }
                }
                if (typeof models.StaffShift.destroy === 'function') {
                    await models.StaffShift.destroy({ where: { userId: targetId } });
                }
            }
            const shiftsCfg = getConfig(client, 'shifts') || {};
            if (shiftsCfg.onDutyRole) rolesToRemove.push(shiftsCfg.onDutyRole);
            profileUpdates.onDuty = false;
            profileUpdates.onBreak = false;
            profileUpdates.breakStartTime = null;
            profileUpdates.lastClockIn = null;
            shouldUpdateDutyBoards = true;
        }

        if (['del_status', 'del_all'].includes(dataType)) {
            if (models.LoaRequest) {
                if (typeof models.LoaRequest.findAll === 'function') {
                    const requests = await models.LoaRequest.findAll({
                        where: { userId: targetId }
                    }).catch(() => []);
                    for (const req of requests) {
                        if (req?.id && typeof statusMod.cancelStatusJobs === 'function') {
                            statusMod.cancelStatusJobs(req.id);
                        }
                    }
                }
                if (typeof models.LoaRequest.destroy === 'function') {
                    await models.LoaRequest.destroy({ where: { userId: targetId } });
                }
            }
            const statusCfg = getConfig(client, 'status') || {};
            if (statusCfg.loaRole) rolesToRemove.push(statusCfg.loaRole);
            if (statusCfg.raRole) rolesToRemove.push(statusCfg.raRole);
            profileUpdates.activityStatus = null;
            shouldUpdateStatusBoards = true;
        }

        if (dataType === 'del_all') {
            profileUpdates.customNickname = null;
            profileUpdates.customIntro = null;
            profileUpdates.isSuspended = false;
            profileUpdates.suspendedRoles = null;
            profileUpdates.isReviewBlocked = false;
            profileUpdates.reviewBlockReason = null;
            profileUpdates.reviewBlockedBy = null;
            profileUpdates.reviewDmsEnabled = true;
            profileUpdates.points = 0;
        }

        if (Object.keys(profileUpdates).length > 0) {
            const profile = await models.StaffProfile.findByPk(targetId);
            if (profile) await profile.update(profileUpdates);
        }

        if (['del_activity', 'del_all'].includes(dataType)) {
            await models.ActivityCheckResponse.destroy({
                where: { userId: targetId }
            });
        }

        if (guild && rolesToRemove.length > 0) {
            const member = await fetchMember(guild, targetId);
            if (member) {
                const uniqueRoles = [...new Set(rolesToRemove)].filter(id => member.roles?.cache?.has?.(id));
                for (const roleId of uniqueRoles) {
                    await member.roles.remove(roleId).catch(e => {
                        client.logger?.warn?.(localize('staff-management-system', 'log-duty-role-fail', {
                            action: 'remove',
                            user: targetId,
                            error: e?.message || String(e)
                        }));
                    });
                }
            }
        }

        if (shouldUpdateDutyBoards && typeof dutyMod.scheduleLiveBoardUpdate === 'function') {
            dutyMod.scheduleLiveBoardUpdate(client, 'DUTY_PANEL');
            dutyMod.scheduleLiveBoardUpdate(client, 'DUTY_LEADERBOARD');
        }
        if (shouldUpdateStatusBoards && typeof statusMod.updateAllStatusBoards === 'function') {
            await statusMod.updateAllStatusBoards(client).catch(() => {});
        }
    };

    if (typeof dutyMod.runWithUserLock === 'function' && ['del_shifts', 'del_all'].includes(dataType)) {
        return dutyMod.runWithUserLock(targetId, runDeletion);
    }
    return runDeletion();
}

const DELETION_COOLDOWN_INDIVIDUAL_MS = 24 * 60 * 60 * 1000;
const DELETION_COOLDOWN_ALL_MS = 168 * 60 * 60 * 1000;

async function getDeletionCooldown(client, targetId, dataType) {
    const DutyMeta = client.models['staff-management-system']?.['DutyMeta'];
    if (!DutyMeta) return null;

    const now = Date.now();
    const keys = [`del_cd:${targetId}:del_all`];
    if (dataType && dataType !== 'del_all') {
        keys.push(`del_cd:${targetId}:${dataType}`);
    }

    let latestExpiry = null;
    for (const key of keys) {
        const row = await DutyMeta.findByPk(key);
        if (!row?.value) continue;
        const expiryMs = parseInt(row.value, 10);
        if (Number.isFinite(expiryMs) && expiryMs > now) {
            if (latestExpiry === null || expiryMs > latestExpiry) {
                latestExpiry = expiryMs;
            }
        }
    }

    return latestExpiry !== null ? new Date(latestExpiry) : null;
}

async function setDeletionCooldown(client, targetId, dataType) {
    const DutyMeta = client.models['staff-management-system']?.['DutyMeta'];
    if (!DutyMeta) return null;

    const durationMs = dataType === 'del_all'
        ? DELETION_COOLDOWN_ALL_MS
        : DELETION_COOLDOWN_INDIVIDUAL_MS;
    const expiryMs = Date.now() + durationMs;

    await DutyMeta.upsert({
        key: `del_cd:${targetId}:${dataType}`,
        value: String(expiryMs)
    });

    return new Date(expiryMs);
}

module.exports = {
    generatePanelSubpage,
    generateUserPanel,
    generatePanelInfractions,
    generatePanelPromotions,
    generatePanelReviews,
    generatePanelStatus,
    generatePanelActivity,
    generatePanelShifts,
    generatePanelDeletion,
    executeDataDeletion,
    isUserSuspended,
    getDeletionCooldown,
    setDeletionCooldown
};
