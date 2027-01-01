/**
 * Infractions and suspensions logic for the Staff Management module
 * @module staff-management-system
 * @author itskevinnn
 */

const { EmbedBuilder, MessageFlags } = require('discord.js');
const { embedTypeV2, embedTypeUntrusted, dateToDiscordTimestamp } = require('../../../src/functions/helpers');
const { localize } = require('../../../src/functions/localize');
const {
    getConfig,
    getSafeChannelId,
    parseDurationToDays,
    applyFooter,
    checkStaffPermissions,
    buildPaginationRow,
    fetchMember,
    fetchChannel,
    prepareEmbedTemplate
} = require('./localHelpers');
const {
    isHierarchySafeguardEnabled,
    isSelfVoidBlocked,
    isExemptUser,
    checkAndRecordAntiRaid
} = require('./antiRaid');

// ---------- Helpers ----------
function checkHierarchySafeguard(config, issuerMember, targetMember) {
    if (config?.enableHierarchySafeguard === false) return true;
    if (issuerMember?.permissions?.has?.('Administrator')) return true;
    return (targetMember?.roles?.highest?.position ?? 0) < (issuerMember?.roles?.highest?.position ?? 0);
}

function getTerminationBasePosition(guild, generalConfig, config) {
    if (config?.terminationBaseRole) {
        const configuredRole = guild?.roles?.cache?.get(config.terminationBaseRole);
        if (configuredRole) return configuredRole.position;
    }
    const staffRoles = Array.isArray(generalConfig?.staffRoles) ? generalConfig.staffRoles : [];
    let lowestPos = null;
    for (const roleId of staffRoles) {
        const role = guild?.roles?.cache?.get(roleId);
        if (role && (lowestPos === null || role.position < lowestPos)) lowestPos = role.position;
    }
    return lowestPos;
}

function buildPlaceholders(targetMember, issuerUser, extra) {
    const avatarOpts = { dynamic: true, format: 'png', size: 1024 };
    return {
        '%user%': targetMember.user.toString(),
        '%user-avatar%': targetMember.user.displayAvatarURL(avatarOpts) || '',
        '%issuer-mention%': issuerUser.toString(),
        '%issuer-name%': issuerUser.username,
        '%issuer-avatar%': issuerUser.displayAvatarURL(avatarOpts) || '',
        ...extra
    };
}

async function sendCaseLogAndDm(client, guild, { config, record, channelTemplate, dmTemplate, placeholders, targetMember, dmFailKey, context }) {
    const tasks = [];
    const channelId = getSafeChannelId(config.infractionLogChannel);
    if (channelId) {
        tasks.push((async () => {
            const channel = await fetchChannel(guild, channelId);
            if (!channel?.send) return;
            const msgOpts = await embedTypeUntrusted(prepareEmbedTemplate(channelTemplate), placeholders, ['%reason%']);
            if (msgOpts?.content?.trim() === '') delete msgOpts.content;
            if (msgOpts?.embeds?.length > 0) {
                const parsedEmbed = EmbedBuilder.from(msgOpts.embeds[0]);
                applyFooter(client, parsedEmbed);
                msgOpts.embeds[0] = parsedEmbed.toJSON();
            }
            const sentMsg = await channel.send(msgOpts).catch(e => {
                client.logger?.error?.(localize('staff-management-system', 'log-inf-log-fail', {
                    context,
                    error: e.message
                }));
                return null;
            });
            if (sentMsg) await record.update({ messageUrl: sentMsg.url });
        })());
    }

    if (config.dmInfractedUser && dmTemplate) {
        tasks.push((async () => {
            const dmOpts = await embedTypeV2(prepareEmbedTemplate(dmTemplate), placeholders);
            if (dmOpts?.content?.trim() === '') delete dmOpts.content;
            if (!dmOpts) return;
            try {
                await targetMember.user.send(dmOpts);
            } catch (e) {
                client.logger.warn(localize('staff-management-system', dmFailKey, {
                    user: targetMember.user.tag,
                    error: e.message
                }));
            }
        })());
    }

    await Promise.all(tasks);
}

// ---------- Infractions ----------
async function issueInfraction(client, interaction, targetMember, type, reason, expiryInput) {
    await interaction.deferReply({ ephemeral: true });
    const config = getConfig(client, 'infractions');
    if (!config?.enableInfractions) return interaction.editReply({
        content: localize('staff-management-system', 'err-feat-disabled', { feature: 'Infractions' })
    });

    const generalConfig = getConfig(client, 'configuration');
    if (!checkStaffPermissions(interaction.member, generalConfig, 'supervisor')) return interaction.editReply({
        content: localize('staff-management-system', 'err-gen-no-perm')
    });
    if (targetMember.id === interaction.user.id) return interaction.editReply({
        content: localize('staff-management-system', 'err-self-infract')
    });
    if (type.toLowerCase() === 'suspension') return interaction.editReply({
        content: localize('staff-management-system', 'err-use-susp')
    });
    if (!checkHierarchySafeguard({ enableHierarchySafeguard: isHierarchySafeguardEnabled(client) }, interaction.member, targetMember)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-inf-hierarchy') });
    }

    const isAutoTermination = Boolean(config.enableAutoTermination) && type.toLowerCase() === 'termination';
    let expiresAt = null;
    if (!isAutoTermination && expiryInput) {
        const days = parseDurationToDays(expiryInput);
        if (!days) return interaction.editReply({ content: localize('staff-management-system', 'err-inv-dur') });
        expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    }

    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: isAutoTermination ? 'TERMINATION' : 'INFRACTION',
        targetId: targetMember.id,
        summary: isAutoTermination
            ? `Automated termination issued to <@${targetMember.id}>`
            : `Issued ${type} to <@${targetMember.id}>`
    });
    if (!arCheck.allowed) return interaction.editReply({ content: arCheck.message });

    let removedRoleIds = [];
    if (isAutoTermination) {
        const basePosition = getTerminationBasePosition(interaction.guild, generalConfig, config);
        if (basePosition !== null) {
            const candidateRoles = targetMember.roles.cache
                .filter(r => r.position >= basePosition && r.id !== interaction.guild.id && !r.managed);
            const botHighestPos = interaction.guild.members?.me?.roles?.highest?.position;
            if (typeof botHighestPos === 'number') {
                const blockedRoles = candidateRoles.filter(r => r.position >= botHighestPos);
                const blockedArr = typeof blockedRoles.values === 'function' ? Array.from(blockedRoles.values()) : Object.values(blockedRoles);
                if (blockedArr.length > 0) {
                    return interaction.editReply({
                        content: localize('staff-management-system', 'err-term-role-hier', {
                            roles: blockedArr.map(r => r.name || `<@&${r.id}>`).join(', ')
                        })
                    });
                }
            }
            const rolesToRemove = candidateRoles.map(r => r.id);
            if (rolesToRemove.length > 0) {
                try {
                    await targetMember.roles.remove(rolesToRemove);
                    removedRoleIds = rolesToRemove;
                } catch (e) {
                    client.logger?.warn?.(localize('staff-management-system', 'log-term-roles-remove-fail', {
                        user: targetMember.user.tag,
                        error: e.message
                    }));
                    return interaction.editReply({
                        content: localize('staff-management-system', 'err-term-roles-remove', {
                            error: e.message
                        })
                    });
                }
            }
        }
    }

    const removedRoleCount = removedRoleIds.length;
    const record = await client.models['staff-management-system']['Infraction'].create({
        userId: targetMember.id,
        issuerId: interaction.user.id,
        type, reason, expiresAt,
        active: true
    });

    if (isAutoTermination) {
        if (removedRoleIds.length > 0) {
            const DutyMeta = client.models['staff-management-system']['DutyMeta'];
            if (DutyMeta?.upsert) {
                await DutyMeta.upsert({
                    key: `term_roles:${record.caseId}`,
                    value: JSON.stringify({
                        userId: targetMember.id,
                        roleIds: removedRoleIds,
                        removedAt: Date.now()
                    })
                }).catch(e => client.logger?.warn?.(localize('staff-management-system', 'log-term-roles-save-fail', {
                    caseId: record.caseId,
                    error: e.message
                })));
            }
        }
        client.logger?.info?.(localize('staff-management-system', 'log-auto-term', {
            issuer: interaction.user.tag || interaction.user.id,
            count: removedRoleCount,
            target: targetMember.id
        }));
    }

    const placeholders = buildPlaceholders(targetMember, interaction.user, {
        '%type%': type,
        '%reason%': reason,
        '%case-id%': record.caseId.toString(),
        '%end-date%': expiresAt ? dateToDiscordTimestamp(expiresAt, 'F') : localize('staff-management-system', 'label-never')
    });

    await sendCaseLogAndDm(client, interaction.guild, {
        config,
        record,
        channelTemplate: config.infractionMessage,
        dmTemplate: config.infractionDmMessage,
        placeholders,
        targetMember,
        dmFailKey: 'log-infract-dm-fail',
        context: 'infraction'
    });

    let replyContent = localize('staff-management-system', 'succ-infract', {
        type,
        caseId: record.caseId,
        user: targetMember.user.tag
    });
    if (isAutoTermination) {
        replyContent += '\n' + localize('staff-management-system', 'succ-term-roles', { count: removedRoleCount });
    }
    await interaction.editReply({ content: replyContent });
}

// ---------- Suspensions ----------
async function issueSuspension(client, interaction, targetMember, durationInput, reason) {
    await interaction.deferReply({ ephemeral: true });
    const config = getConfig(client, 'infractions');
    if (!config?.enableInfractions) return interaction.editReply({
        content: localize('staff-management-system', 'err-feat-disabled', { feature: 'Infractions' })
    });
    if (!config?.enableSuspensions) return interaction.editReply({
        content: localize('staff-management-system', 'err-feat-disabled', { feature: 'Suspensions' })
    });

    const generalConfig = getConfig(client, 'configuration');
    if (!checkStaffPermissions(interaction.member, generalConfig, 'supervisor')) return interaction.editReply({
        content: localize('staff-management-system', 'err-gen-no-perm')
    });
    if (targetMember.id === interaction.user.id) return interaction.editReply({
        content: localize('staff-management-system', 'err-self-infract')
    });
    if (!checkHierarchySafeguard({ enableHierarchySafeguard: isHierarchySafeguardEnabled(client) }, interaction.member, targetMember)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-inf-hierarchy') });
    }

    const durationDays = parseDurationToDays(durationInput);
    if (!durationDays) return interaction.editReply({ content: localize('staff-management-system', 'err-inv-dur') });

    const StaffProfile = client.models['staff-management-system']['StaffProfile'];
    const existingProfile = StaffProfile?.findByPk ? await StaffProfile.findByPk(targetMember.id) : null;
    if (existingProfile?.isSuspended) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-susp-already') });
    }

    const expiresAt = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000);
    const durationString = `${durationDays} ${localize('staff-management-system', 'label-days')}`;

    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'SUSPENSION',
        targetId: targetMember.id,
        summary: `Suspended <@${targetMember.id}> for ${durationString}`
    });
    if (!arCheck.allowed) return interaction.editReply({ content: arCheck.message });

    let rolesToRemove = [];
    const hierarchyRole = interaction.guild.roles.cache.get(config.suspensionHierarchyRole);
    if (hierarchyRole) {
        rolesToRemove = targetMember.roles.cache
            .filter(r => r.position >= hierarchyRole.position && r.id !== interaction.guild.id && !r.managed)
            .map(r => r.id);
    }

    const roleTask = (async () => {
        if (rolesToRemove.length) {
            await targetMember.roles.remove(rolesToRemove)
                .catch(e => client.logger?.warn?.(localize('staff-management-system', 'log-susp-roles-remove-fail', {
                    user: targetMember.user.tag,
                    error: e.message
                })));
        }
        if (config.suspensionRole) {
            await targetMember.roles.add(config.suspensionRole)
                .catch(e => client.logger?.warn?.(localize('staff-management-system', 'log-susp-role-add-fail', {
                    user: targetMember.user.tag,
                    error: e.message
                })));
        }
    })();

    const [, , record] = await Promise.all([
        roleTask,
        client.models['staff-management-system']['StaffProfile'].upsert({
            userId: targetMember.id,
            isSuspended: true,
            suspendedRoles: JSON.stringify(rolesToRemove)
        }),
        client.models['staff-management-system']['Infraction'].create({
            userId: targetMember.id,
            issuerId: interaction.user.id,
            type: 'Suspension',
            reason, durationDays, expiresAt,
            active: true
        })
    ]);

    const placeholders = buildPlaceholders(targetMember, interaction.user, {
        '%duration%': durationString,
        '%reason%': reason,
        '%case-id%': record.caseId.toString(),
        '%end-date%': dateToDiscordTimestamp(expiresAt, 'F')
    });

    await sendCaseLogAndDm(client, interaction.guild, {
        config,
        record,
        channelTemplate: config.suspensionMessage,
        dmTemplate: config.suspensionDmMessage,
        placeholders,
        targetMember,
        dmFailKey: 'log-susp-dm-fail',
        context: 'suspension'
    });

    await interaction.editReply({
        content: localize('staff-management-system', 'succ-susp', {
            caseId: record.caseId,
            user: targetMember.user.tag,
            duration: durationString
        })
    });
}

async function resolveInfractionReference(client, reference) {
    const Infraction = client.models['staff-management-system']['Infraction'];
    const value = reference?.trim();
    if (!value) return null;
    if ((/^\d+$/).test(value)) return Infraction.findByPk(parseInt(value, 10));

    try {
        const parsed = new URL(value);
        if (!['discord.com', 'canary.discord.com', 'ptb.discord.com'].includes(parsed.hostname)) return null;
        const parts = parsed.pathname.split('/').filter(Boolean);
        if (parts.length !== 4 || parts[0] !== 'channels') return null;
        return Infraction.findOne({ where: { messageUrl: value } });
    } catch {
        return null;
    }
}

// ----- Infractions voiding -----
async function voidInfraction(client, interaction, reference) {
    await interaction.deferReply({ ephemeral: true });
    const config = getConfig(client, 'infractions');
    if (!config?.enableInfractions) return interaction.editReply({
        content: localize('staff-management-system', 'err-feat-disabled', { feature: 'Infractions' })
    });
    if (!checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'supervisor')) return interaction.editReply({
        content: localize('staff-management-system', 'err-gen-no-perm')
    });

    const record = await resolveInfractionReference(client, reference);
    if (!record) return interaction.editReply({
        content: localize('staff-management-system', 'err-no-case-ref', { reference })
    });
    if (!record.active) return interaction.editReply({
        content: localize('staff-management-system', 'err-case-inact', { caseId: record.caseId })
    });
    if (record.userId === interaction.user.id && isSelfVoidBlocked(client) && !isExemptUser(client, interaction.guild, interaction.user.id)) {
        return interaction.editReply({ content: localize('staff-management-system', 'err-ar-self-void') });
    }

    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'VOID_INFRACTION',
        targetId: record.userId,
        summary: `Voided case #${record.caseId} (${record.type}) for <@${record.userId}>`
    });
    if (!arCheck.allowed) return interaction.editReply({ content: arCheck.message });

    if (record.type.toLowerCase() === 'suspension') {
        const Profile = client.models['staff-management-system']['StaffProfile'];
        const [profile, member] = await Promise.all([
            Profile.findOne({ where: { userId: record.userId } }),
            fetchMember(interaction.guild, record.userId)
        ]);
        if (member && profile?.isSuspended) {
            try {
                const rolesToRestore = JSON.parse(profile.suspendedRoles || '[]');
                if (rolesToRestore.length > 0) await member.roles.add(rolesToRestore);
                if (config.suspensionRole) await member.roles.remove(config.suspensionRole);
                await profile.update({ isSuspended: false, suspendedRoles: JSON.stringify([]) });
            } catch {
                return interaction.editReply({
                    content: localize('staff-management-system', 'succ-void-fail', { caseId: record.caseId })
                });
            }
        }
    }
    await record.update({active: false});
    await interaction.editReply({
        content: localize('staff-management-system', 'succ-void', {caseId: record.caseId})
    });
}

// ----- Generates infractions history embed -----
async function generateInfractionHistoryResponse(client, targetUser, page = 1) {
    const limit = 5;
    const offset = (page - 1) * limit;
    const {count, rows} = await client.models['staff-management-system']['Infraction'].findAndCountAll({
        where: {userId: targetUser.id},
        order: [['createdAt', 'DESC']],
        limit, offset
    });

    if (count === 0) return {
        content: localize('staff-management-system', 'info-clean-rec', {
            username: targetUser.username
        }),
        flags: MessageFlags.Ephemeral
    };

    const totalPages = Math.ceil(count / limit) || 1;
    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'rec-title', { username: targetUser.username }))
        .setThumbnail(targetUser.displayAvatarURL({ dynamic: true }))
        .setColor('Red')
    );

    const desc = rows.map(r => {
        const link = r.messageUrl
            ? ` • [Jump](${r.messageUrl})`
            : '';
        const statusIcon = r.active
            ? '🔴'
            : localize('staff-management-system', 'icon-voided');
        const expiry = r.expiresAt
            ? `\n**${localize('staff-management-system', 'label-exp')}:** ${dateToDiscordTimestamp(r.expiresAt, 'R')}`
            : '';

        return `**${statusIcon} ${localize('staff-management-system', 'label-case')} #${r.caseId} - ${r.type}**\n**${localize('staff-management-system', 'label-date')}:** ${dateToDiscordTimestamp(r.createdAt, 'f')}\n**${localize('staff-management-system', 'label-iss')}:** <@${r.issuerId}>\n**${localize('staff-management-system', 'general-rsn')}:** ${r.reason}${expiry}${link}`;
    }).join('\n\n');

    embed.setDescription(desc);
    embed.addFields({name: '\u200b', value: localize('staff-management-system', 'page-count', {
        page,
        total: totalPages
    }) });

    const row = buildPaginationRow(
        `staff-mgmt_inf-hist_${targetUser.id}_${page - 1}`,
        'inf_hist_count',
        `staff-mgmt_inf-hist_${targetUser.id}_${page + 1}`,
        page,
        totalPages
    );

    return { embeds: [embed.toJSON()], components: [row.toJSON()] };
}

// ----- Gets infraction history -----
async function getInfractionHistory(client, interaction, targetUser) {
    await interaction.deferReply({ephemeral: true});
    const response = await generateInfractionHistoryResponse(client, targetUser, 1);
    if (response.content && response.content.startsWith('ℹ️')) return interaction.editReply(response);
    await interaction.editReply({
        ...response
    });
}

module.exports = {
    checkHierarchySafeguard,
    issueInfraction,
    issueSuspension,
    resolveInfractionReference,
    voidInfraction,
    generateInfractionHistoryResponse,
    getInfractionHistory
};
