/**
 * Promotions logic for the Staff Management module
 * @module staff-management-system
 * @author itskevinnn
 */

const {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    MessageFlags
} = require('discord.js');
const { embedTypeV2, embedTypeUntrusted, dateToDiscordTimestamp } = require('../../../src/functions/helpers');
const { localize } = require('../../../src/functions/localize');
const {
    getConfig,
    getSafeChannelId,
    applyFooter,
    checkStaffPermissions,
    buildPaginationRow,
    formatStatusLabel,
    fetchChannel,
    fetchMember,
    fetchUser,
    prepareEmbedTemplate
} = require('./localHelpers');
const { checkAndRecordAntiRaid } = require('./antiRaid');

// ---------- Approval helpers ----------
function canApprovePromotion(member, generalConfig, config) {
    if (!member) return false;
    const tier = config?.promotionApprovalTier || 'Management';
    if (tier === 'Administrator') return Boolean(member.permissions?.has?.('Administrator'));
    return checkStaffPermissions(member, generalConfig, tier === 'Supervisor' ? 'supervisor' : 'management');
}

function shouldRequireApproval(issuerMember, generalConfig, config) {
    if (!config?.requirePromotionApproval) return false;
    const exemptUsers = Array.isArray(config.promotionApprovalExemptUsers) ? config.promotionApprovalExemptUsers : [];
    if (exemptUsers.includes(issuerMember?.id)) return false;
    const exemptRoles = Array.isArray(config.promotionApprovalExemptRoles) ? config.promotionApprovalExemptRoles : [];
    if (exemptRoles.length > 0 && issuerMember?.roles?.cache?.some(r => exemptRoles.includes(r.id))) return false;
    return !canApprovePromotion(issuerMember, generalConfig, config);
}

// Refuses managed/@everyone roles and requires actor's highest role above newRole (server owner exempt)
function checkPromotionActorRole(guild, actorMember, newRole) {
    if (!newRole) return localize('staff-management-system', 'err-unknown-role');
    if (newRole.managed || (guild?.id && newRole.id === guild.id)) {
        return localize('staff-management-system', 'err-promo-managed-role');
    }
    const actorId = actorMember?.id || actorMember?.user?.id;
    const isOwner = Boolean(guild?.ownerId && actorId === guild.ownerId);
    if (!isOwner && (actorMember?.roles?.highest?.position ?? 0) <= newRole.position) {
        return localize('staff-management-system', 'err-promo-role-hier');
    }
    return null;
}

async function finalizePromotion(client, guild, targetMember, newRole, issuerUser, record, channelOverride) {
    const config = getConfig(client, 'promotions');

    if (config.autoAddRole) {
        if (newRole.managed || (guild?.id && newRole.id === guild.id)) {
            return localize('staff-management-system', 'err-promo-managed-role');
        }
        if ((guild.members.me?.roles?.highest?.position ?? 0) <= newRole.position) {
            return localize('staff-management-system', 'err-role-hier');
        }
        try {
            await targetMember.roles.add(newRole);
        } catch (e) {
            return localize('staff-management-system', 'err-add-role', { e: e.message });
        }
    }

    const avatarOpts = { dynamic: true, format: 'png', size: 1024 };
    const placeholders = {
        '%user-mention%': targetMember.user.toString(),
        '%new-role-name%': newRole.name,
        '%new-role-mention%': newRole.toString(),
        '%promoter-mention%': issuerUser.toString(),
        '%promoter-name%': issuerUser.username,
        '%reason%': record.reason,
        '%user-avatar%': targetMember.user.displayAvatarURL(avatarOpts) || '',
        '%promoter-avatar%': issuerUser.displayAvatarURL(avatarOpts) || ''
    };

    const tasks = [];
    const targetChannelId = channelOverride ? channelOverride.id : getSafeChannelId(config.promotionsChannel);
    if (targetChannelId) {
        tasks.push((async () => {
            const channel = await fetchChannel(guild, targetChannelId);
            if (!channel?.send) return;
            const msgOpts = await embedTypeUntrusted(prepareEmbedTemplate(config.promotionMessage), placeholders, ['%reason%']);
            if (msgOpts?.content?.trim() === '') delete msgOpts.content;
            if (msgOpts?.embeds?.length > 0) {
                const parsedEmbed = EmbedBuilder.from(msgOpts.embeds[0]);
                applyFooter(client, parsedEmbed);
                msgOpts.embeds[0] = parsedEmbed.toJSON();
            }
            const sentMessage = await channel.send(msgOpts).catch(e => {
                client.logger.error(localize('staff-management-system', 'log-promo-msg-error', { e: e.message }));
                return null;
            });
            if (sentMessage) await record.update({ messageUrl: sentMessage.url }).catch(e => client.logger?.warn?.(localize('staff-management-system', 'log-msg-url-update-fail', { id: record.id, error: e.message })));
        })());
    }

    if (config.dmPromotedUser && config.promotionDmMessage) {
        tasks.push((async () => {
            const dmOpts = await embedTypeV2(prepareEmbedTemplate(config.promotionDmMessage), placeholders);
            if (dmOpts?.content?.trim() === '') delete dmOpts.content;
            if (!dmOpts) return;
            try {
                await targetMember.user.send(dmOpts);
            } catch (e) {
                client.logger.warn(localize('staff-management-system', 'log-promo-dm-fail', {
                    user: targetMember.user.tag,
                    error: e.message
                }));
            }
        })());
    }

    await Promise.all(tasks);
    return null;
}

// ---------- Promotions ----------
async function promoteUser(client, interaction, targetMember, newRole, reason) {
    await interaction.deferReply({ephemeral: true});
    if (!targetMember) return interaction.editReply({
        content: localize('staff-management-system', 'err-gen-no-user')
    });
    if (targetMember.user?.bot) return interaction.editReply({
        content: localize('staff-management-system', 'err-bot-target')
    });
    const config = getConfig(client, 'promotions');
    if (!config?.enablePromotions) return interaction.editReply({
        content: localize('staff-management-system', 'err-feat-disabled', {feature: 'Promotions'})
    });

    const generalConfig = getConfig(client, 'configuration');
    const canPromote = checkStaffPermissions(interaction.member, generalConfig, 'supervisor');
    if (!canPromote) return interaction.editReply({
        content: localize('staff-management-system', 'err-gen-no-perm')
    });

    if (targetMember.id === interaction.user.id) {
        return interaction.editReply({
            content: localize('staff-management-system', 'err-self-promo')
        });
    }

    const actorRoleError = checkPromotionActorRole(interaction.guild, interaction.member, newRole);
    if (actorRoleError) {
        return interaction.editReply({ content: actorRoleError });
    }

    const trimmedReason = reason && typeof reason === 'string' ? reason.trim() : '';
    if (trimmedReason.length > 1024) {
        return interaction.editReply({
            content: localize('staff-management-system', 'err-field-too-long', {
                field: localize('staff-management-system', 'general-rsn'),
                max: 1024
            })
        });
    }
    const finalReason = trimmedReason !== ''
        ? trimmedReason
        : localize('staff-management-system', 'none-provided');
    const channelOverride = interaction.options.getChannel('channel');
    if (channelOverride) {
        if (channelOverride.guildId && interaction.guild?.id && channelOverride.guildId !== interaction.guild.id) {
            return interaction.editReply({ content: localize('staff-management-system', 'err-promo-channel-perm') });
        }
        if (typeof channelOverride.permissionsFor === 'function') {
            const perms = channelOverride.permissionsFor(interaction.member);
            if (!perms || !perms.has?.('ViewChannel') || !perms.has?.('SendMessages') || !perms.has?.('EmbedLinks')) {
                return interaction.editReply({ content: localize('staff-management-system', 'err-promo-channel-perm') });
            }
        }
    }

    const Promotion = client.models['staff-management-system']['Promotion'];

    // Pending promotions only count toward anti-raid when approved
    if (shouldRequireApproval(interaction.member, generalConfig, config)) {
        const approvalChannelId = getSafeChannelId(config.promotionApprovalChannel)
            || getSafeChannelId(generalConfig?.generalLogChannel);
        const approvalChannel = approvalChannelId ? await fetchChannel(interaction.guild, approvalChannelId) : null;
        if (!approvalChannel?.send) {
            return interaction.editReply({ content: localize('staff-management-system', 'err-promo-log-send') });
        }

        const record = await Promotion.create({
            userId: targetMember.id,
            issuerId: interaction.user.id,
            newRole: newRole.id,
            reason: finalReason,
            status: 'PENDING'
        });

        const embed = applyFooter(client, new EmbedBuilder()
            .setTitle(localize('staff-management-system', 'prom-appr-title', { id: record.id }))
            .setDescription(localize('staff-management-system', 'prom-appr-desc', {
                user: targetMember.user.toString(),
                role: newRole.toString(),
                issuer: interaction.user.toString(),
                reason: finalReason
            }).slice(0, 4096))
            .setThumbnail(targetMember.user.displayAvatarURL({ dynamic: true }))
            .setColor('Gold')
        );

        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`staff-mgmt_prom-appr_${record.id}`)
                .setLabel(localize('staff-management-system', 'btn-prom-approve'))
                .setStyle(ButtonStyle.Success),
            new ButtonBuilder()
                .setCustomId(`staff-mgmt_prom-deny_${record.id}`)
                .setLabel(localize('staff-management-system', 'btn-prom-deny'))
                .setStyle(ButtonStyle.Danger)
        );

        const sentMsg = await approvalChannel.send({
            embeds: [embed.toJSON()],
            components: [row.toJSON()]
        }).catch(e => {
            client.logger?.error?.(localize('staff-management-system', 'log-promo-msg-error', {
                e: e.message
            }));
            return null;
        });

        if (!sentMsg) {
            await record.destroy?.().catch(() => {});
            return interaction.editReply({ content: localize('staff-management-system', 'err-promo-log-send') });
        }

        await record.update({
            approvalChannelId: approvalChannel.id,
            approvalMessageId: sentMsg.id
        });

        return interaction.editReply({
            content: localize('staff-management-system', 'succ-promo-pending', {
                id: record.id,
                user: targetMember.user.tag,
                role: newRole.name
            })
        });
    }

    if (config.autoAddRole && (interaction.guild.members.me?.roles?.highest?.position ?? 0) <= newRole.position) {
        return interaction.editReply({
            content: localize('staff-management-system', 'err-role-hier')
        });
    }

    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'PROMOTION',
        targetId: targetMember.id,
        summary: `Promoted <@${targetMember.id}> to <@&${newRole.id}>`
    });
    if (!arCheck.allowed) {
        return interaction.editReply({ content: arCheck.message });
    }

    const record = await Promotion.create({
        userId: targetMember.id,
        issuerId: interaction.user.id,
        newRole: newRole.id,
        reason: finalReason,
        status: 'APPROVED'
    });

    const finalizeError = await finalizePromotion(
        client,
        interaction.guild,
        targetMember,
        newRole,
        interaction.user,
        record,
        channelOverride
    );
    if (finalizeError) {
        await record.destroy?.().catch(() => {});
        return interaction.editReply({ content: finalizeError });
    }

    await interaction.editReply({
        content: localize('staff-management-system', 'succ-promo', {
            user: targetMember.user.tag,
            role: newRole.name
        })
    });
}

// ----- Approval button & modal handlers -----
async function handlePromotionApproveButton(client, interaction, recordId) {
    const config = getConfig(client, 'promotions');
    const generalConfig = getConfig(client, 'configuration');
    if (!canApprovePromotion(interaction.member, generalConfig, config)) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-gen-no-perm'),
            flags: MessageFlags.Ephemeral
        });
    }

    const Promotion = client.models['staff-management-system']['Promotion'];
    const record = await Promotion.findByPk(recordId);
    if (!record) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-promo-not-found'),
            flags: MessageFlags.Ephemeral
        });
    }
    if (record.status !== 'PENDING') {
        return interaction.reply({
            content: localize('staff-management-system', 'err-promo-already-handled'),
            flags: MessageFlags.Ephemeral
        });
    }
    if (interaction.user.id === record.userId) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-promo-self-approve'),
            flags: MessageFlags.Ephemeral
        });
    }

    await interaction.deferUpdate();

    const targetMember = await fetchMember(interaction.guild, record.userId);
    if (!targetMember) {
        return interaction.followUp({
            content: localize('staff-management-system', 'err-gen-no-user'),
            flags: MessageFlags.Ephemeral
        });
    }

    const newRole = interaction.guild.roles.cache.get(record.newRole)
        || await interaction.guild.roles.fetch(record.newRole).catch(() => null);
    if (!newRole) {
        return interaction.followUp({
            content: localize('staff-management-system', 'err-unknown-role'),
            flags: MessageFlags.Ephemeral
        });
    }

    const actorRoleError = checkPromotionActorRole(interaction.guild, interaction.member, newRole);
    if (actorRoleError) {
        return interaction.followUp({
            content: actorRoleError,
            flags: MessageFlags.Ephemeral
        });
    }

    if (config.autoAddRole && (interaction.guild.members.me?.roles?.highest?.position ?? 0) <= newRole.position) {
        return interaction.followUp({
            content: localize('staff-management-system', 'err-role-hier'),
            flags: MessageFlags.Ephemeral
        });
    }

    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'PROMOTION',
        targetId: record.userId,
        summary: `Approved promotion #${record.id} for <@${record.userId}> to <@&${newRole.id}>`
    });
    if (!arCheck.allowed) {
        return interaction.followUp({
            content: arCheck.message,
            flags: MessageFlags.Ephemeral
        });
    }

    let claimedAtomically = false;
    if (typeof Promotion.update === 'function') {
        const res = await Promotion.update(
            { status: 'APPROVED', approverId: interaction.user.id },
            { where: { id: record.id, status: 'PENDING' } }
        );
        const affected = Array.isArray(res) ? res[0] : res;
        if (affected === 0) {
            return interaction.followUp({
                content: localize('staff-management-system', 'err-promo-already-handled'),
                flags: MessageFlags.Ephemeral
            });
        }
        claimedAtomically = true;
        record.status = 'APPROVED';
        record.approverId = interaction.user.id;
    }

    const issuerUser = await fetchUser(client, record.issuerId) || {
        id: record.issuerId,
        username: record.issuerId,
        toString: () => `<@${record.issuerId}>`,
        displayAvatarURL: () => ''
    };

    const finalizeError = await finalizePromotion(
        client,
        interaction.guild,
        targetMember,
        newRole,
        issuerUser,
        record,
        null
    );
    if (finalizeError) {
        if (claimedAtomically) {
            await Promotion.update(
                { status: 'PENDING', approverId: null },
                { where: { id: record.id, status: 'APPROVED' } }
            ).catch(() => {});
            record.status = 'PENDING';
            record.approverId = null;
        }
        return interaction.followUp({
            content: finalizeError,
            flags: MessageFlags.Ephemeral
        });
    }

    if (!claimedAtomically) {
        await record.update({ status: 'APPROVED', approverId: interaction.user.id });
    }

    const embed = interaction.message?.embeds?.[0]
        ? EmbedBuilder.from(interaction.message.embeds[0])
        : applyFooter(client, new EmbedBuilder());
    embed
        .setTitle(localize('staff-management-system', 'prom-appr-approved-title', { id: record.id }))
        .setColor('Green')
        .addFields({
            name: localize('staff-management-system', 'prom-appr-approved-by'),
            value: `<@${interaction.user.id}>`,
            inline: true
        });

    await interaction.editReply({
        embeds: [embed.toJSON()],
        components: []
    });

    client.logger?.info?.(localize('staff-management-system', 'log-promo-approved', {
        approver: interaction.user.tag || interaction.user.id,
        id: record.id,
        target: targetMember.id,
        role: newRole.name
    }));

    await interaction.followUp({
        content: localize('staff-management-system', 'succ-promo-approved', {
            id: record.id,
            user: targetMember.user.tag,
            role: newRole.name
        }),
        flags: MessageFlags.Ephemeral
    }).catch(() => {});
}

async function handlePromotionDenyButton(client, interaction, recordId) {
    const config = getConfig(client, 'promotions');
    const generalConfig = getConfig(client, 'configuration');
    if (!canApprovePromotion(interaction.member, generalConfig, config)) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-gen-no-perm'),
            flags: MessageFlags.Ephemeral
        });
    }

    const Promotion = client.models['staff-management-system']['Promotion'];
    const record = await Promotion.findByPk(recordId);
    if (!record) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-promo-not-found'),
            flags: MessageFlags.Ephemeral
        });
    }
    if (record.status !== 'PENDING') {
        return interaction.reply({
            content: localize('staff-management-system', 'err-promo-already-handled'),
            flags: MessageFlags.Ephemeral
        });
    }

    const modal = new ModalBuilder()
        .setCustomId(`staff-mgmt_prom-deny-submit_${record.id}`)
        .setTitle(localize('staff-management-system', 'mod-prom-deny-title'));
    modal.addComponents(
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('reason')
                .setLabel(localize('staff-management-system', 'mod-prom-deny-reason'))
                .setStyle(TextInputStyle.Paragraph)
                .setMaxLength(1000)
                .setRequired(false)
        )
    );
    return interaction.showModal(modal);
}

async function handlePromotionDenySubmit(client, interaction, recordId) {
    const config = getConfig(client, 'promotions');
    const generalConfig = getConfig(client, 'configuration');
    if (!canApprovePromotion(interaction.member, generalConfig, config)) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-gen-no-perm'),
            flags: MessageFlags.Ephemeral
        });
    }

    const Promotion = client.models['staff-management-system']['Promotion'];
    const record = await Promotion.findByPk(recordId);
    if (!record) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-promo-not-found'),
            flags: MessageFlags.Ephemeral
        });
    }
    if (record.status !== 'PENDING') {
        return interaction.reply({
            content: localize('staff-management-system', 'err-promo-already-handled'),
            flags: MessageFlags.Ephemeral
        });
    }

    const denyReason = (interaction.fields.getTextInputValue('reason')?.trim() || '').slice(0, 1024);
    if (interaction.message && typeof interaction.deferUpdate === 'function') {
        await interaction.deferUpdate();
    }
    if (typeof Promotion.update === 'function') {
        const res = await Promotion.update(
            { status: 'DENIED', approverId: interaction.user.id },
            { where: { id: record.id, status: 'PENDING' } }
        );
        const affected = Array.isArray(res) ? res[0] : res;
        if (affected === 0) {
            return interaction.message && typeof interaction.deferUpdate === 'function'
                ? interaction.followUp({ content: localize('staff-management-system', 'err-promo-already-handled'), flags: MessageFlags.Ephemeral })
                : interaction.reply({ content: localize('staff-management-system', 'err-promo-already-handled'), flags: MessageFlags.Ephemeral });
        }
        record.status = 'DENIED';
        record.approverId = interaction.user.id;
    } else {
        await record.update({ status: 'DENIED', approverId: interaction.user.id });
    }

    client.logger?.info?.(localize('staff-management-system', 'log-promo-denied', {
        approver: interaction.user.tag || interaction.user.id,
        id: record.id,
        target: record.userId
    }));

    const embed = interaction.message?.embeds?.[0]
        ? EmbedBuilder.from(interaction.message.embeds[0])
        : applyFooter(client, new EmbedBuilder());
    embed
        .setTitle(localize('staff-management-system', 'prom-appr-denied-title', { id: record.id }))
        .setColor('Red')
        .addFields({
            name: localize('staff-management-system', 'prom-appr-denied-by'),
            value: `<@${interaction.user.id}>`,
            inline: true
        });
    if (denyReason) {
        embed.addFields({
            name: localize('staff-management-system', 'general-rsn'),
            value: denyReason,
            inline: false
        });
    }

    if (interaction.message && typeof interaction.deferUpdate === 'function') {
        await interaction.editReply({
            embeds: [embed.toJSON()],
            components: []
        });
        await interaction.followUp({
            content: localize('staff-management-system', 'succ-promo-denied', { id: record.id }),
            flags: MessageFlags.Ephemeral
        }).catch(() => {});
        return;
    }

    return interaction.reply({
        content: localize('staff-management-system', 'succ-promo-denied', { id: record.id }),
        flags: MessageFlags.Ephemeral
    });
}

// ----- Generates promotion history & embed -----
async function generatePromotionHistoryResponse(client, targetUser, page = 1) {
    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const Promotion = client.models['staff-management-system']['Promotion'];
    const limit = 5;
    const offset = (safePage - 1) * limit;

    const {count, rows} = await Promotion.findAndCountAll({
        where: {
            userId: targetUser.id
        },
        order: [['createdAt', 'DESC']],
        limit,
        offset
    });
    if (count === 0) return {
        content: localize('staff-management-system', 'info-no-promo', {username: targetUser.username}),
        flags: MessageFlags.Ephemeral
    };

    const totalPages = Math.ceil(count / limit) || 1;
    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'prom-hist-title', { username: targetUser.username }))
        .setThumbnail(targetUser.displayAvatarURL({ dynamic: true }))
        .setColor('Gold')
    );

    const lines = rows.map((r, i) => {
        const link = r.messageUrl ? ` • [Jump](${r.messageUrl})` : '';
        const statusBadge = r.status && r.status !== 'APPROVED' ? ` [${formatStatusLabel(r.status)}]` : '';
        const rawReason = String(r.reason || '');
        const shortReason = rawReason.length > 500 ? `${rawReason.slice(0, 497)}...` : rawReason;
        return `**${offset + i + 1}. ${dateToDiscordTimestamp(r.createdAt, 'F')}${statusBadge}**\n**${localize('staff-management-system', 'label-role')}:** <@&${r.newRole}>\n**${localize('staff-management-system', 'label-prom-by')}:** <@${r.issuerId}>\n**${localize('staff-management-system', 'general-rsn')}:** ${shortReason}${link}`;
    });
    let desc = '';
    for (const line of lines) {
        const next = desc ? `${desc}\n\n${line}` : line;
        if (next.length > 4090) { desc = `${desc}\n...`; break; }
        desc = next;
    }

    embed.setDescription(desc);
    embed.addFields({ name: '\u200b', value: localize('staff-management-system', 'page-count', { page: safePage, total: totalPages }) });

    const row = buildPaginationRow(
        `staff-mgmt_prom-hist_${targetUser.id}_${safePage - 1}`,
        'prom_hist_count',
        `staff-mgmt_prom-hist_${targetUser.id}_${safePage + 1}`,
        safePage,
        totalPages
    );

    return {
        embeds: [embed.toJSON()],
        components: [row.toJSON()]
    };
}

async function getPromotionHistory(client, interaction, targetUser) {
    await interaction.deferReply({ephemeral: true});
    const response = await generatePromotionHistoryResponse(client, targetUser, 1);
    if (response.content && response.content.startsWith('ℹ️')) return interaction.editReply(response);

    await interaction.editReply({
        ...response
    });
}

module.exports = {
    canApprovePromotion,
    shouldRequireApproval,
    finalizePromotion,
    promoteUser,
    handlePromotionApproveButton,
    handlePromotionDenyButton,
    handlePromotionDenySubmit,
    generatePromotionHistoryResponse,
    getPromotionHistory
};
