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
    formatStatusLabel
} = require('./localHelpers');
const { checkAndRecordAntiRaid } = require('./antiRaid');

// ---------- Approval helpers ----------
function canApprovePromotion(member, generalConfig, config) {
    if (!member) return false;
    const tier = config?.promotionApprovalTier || 'Management';
    if (tier === 'Administrator') {
        return Boolean(member.permissions?.has?.('Administrator'));
    }
    const level = tier === 'Supervisor' ? 'supervisor' : 'management';
    return checkStaffPermissions(member, generalConfig, level);
}

function shouldRequireApproval(issuerMember, generalConfig, config) {
    if (!config?.requirePromotionApproval) return false;
    const exemptUsers = Array.isArray(config.promotionApprovalExemptUsers) ? config.promotionApprovalExemptUsers : [];
    if (exemptUsers.includes(issuerMember?.id)) return false;
    const exemptRoles = Array.isArray(config.promotionApprovalExemptRoles) ? config.promotionApprovalExemptRoles : [];
    if (exemptRoles.length > 0 && issuerMember?.roles?.cache?.some(r => exemptRoles.includes(r.id))) {
        return false;
    }
    if (canApprovePromotion(issuerMember, generalConfig, config)) return false;
    return true;
}

async function finalizePromotion(client, guild, targetMember, newRole, issuerUser, record, channelOverride) {
    const config = getConfig(client, 'promotions');

    if (config.autoAddRole) {
        if ((guild.members.me?.roles?.highest?.position ?? 0) <= newRole.position) {
            return localize('staff-management-system', 'err-role-hier');
        }
        try {
            await targetMember.roles.add(newRole);
        } catch (e) {
            return localize('staff-management-system', 'err-add-role', { e: e.message });
        }
    }

    const placeholders = {
        '%user-mention%': targetMember.user.toString(),
        '%new-role-name%': newRole.name,
        '%new-role-mention%': newRole.toString(),
        '%promoter-mention%': issuerUser.toString(),
        '%promoter-name%': issuerUser.username,
        '%reason%': record.reason,
        '%user-avatar%': targetMember.user.displayAvatarURL({
            dynamic: true,
            format: 'png',
            size: 1024
        }) || '',
        '%promoter-avatar%': issuerUser.displayAvatarURL({
            dynamic: true,
            format: 'png',
            size: 1024
        }) || ''
    };

    const targetChannelId = channelOverride
        ? channelOverride.id
        : getSafeChannelId(config.promotionsChannel);

    if (targetChannelId) {
        const channel = await guild.channels.fetch(targetChannelId).catch(() => null);
        if (channel) {
            let embedTemplate = config.promotionMessage;
            if (typeof embedTemplate === 'string') {
                try {
                    embedTemplate = JSON.parse(embedTemplate);
                } catch (e) {
                }
            } else if (typeof embedTemplate === 'object' && embedTemplate !== null) {
                embedTemplate = JSON.parse(JSON.stringify(embedTemplate));
            }

            if (embedTemplate && embedTemplate.embeds && !embedTemplate._schema) embedTemplate._schema = 'v3';
            const msgOpts = await embedTypeUntrusted(embedTemplate, placeholders, ['%reason%']);
            if (msgOpts?.content?.trim() === '') delete msgOpts.content;

            if (msgOpts?.embeds && msgOpts.embeds.length > 0) {
                const parsedEmbed = EmbedBuilder.from(msgOpts.embeds[0]);
                applyFooter(client, parsedEmbed);
                msgOpts.embeds[0] = parsedEmbed.toJSON();
            }

            const sentMessage = await channel
                .send(msgOpts)
                .catch(e => {
                    client.logger.error(localize('staff-management-system', 'log-promo-msg-error', {
                        e: e.message
                    }));
                    return null;
                });

            if (sentMessage) await record.update({ messageUrl: sentMessage.url });
        }
    }

    if (config.dmPromotedUser && config.promotionDmMessage) {
        const dmTemplate = config.promotionDmMessage;

        if (dmTemplate && dmTemplate.embeds && !dmTemplate._schema) dmTemplate._schema = 'v3';
        const dmOpts = await embedTypeV2(dmTemplate, placeholders);
        if (dmOpts?.content?.trim() === '') delete dmOpts.content;

        if (dmOpts) {
            try {
                await targetMember.user.send(dmOpts);
            } catch (e) {
                client.logger.warn(localize('staff-management-system', 'log-promo-dm-fail', {
                    user: targetMember.user.tag,
                    error: e.message
                }));
            }
        }
    }

    return null;
}

// ---------- Promotions ----------
async function promoteUser(client, interaction, targetMember, newRole, reason) {
    await interaction.deferReply({ephemeral: true});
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

    const finalReason = reason && reason.trim() !== ''
        ? reason
        : localize('staff-management-system', 'none-provided');
    const channelOverride = interaction.options.getChannel('channel');

    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'PROMOTION',
        targetId: targetMember.id,
        summary: `Promoted <@${targetMember.id}> to <@&${newRole.id}>`
    });
    if (!arCheck.allowed) {
        return interaction.editReply({ content: arCheck.message });
    }

    const Promotion = client.models['staff-management-system']['Promotion'];

    if (shouldRequireApproval(interaction.member, generalConfig, config)) {
        const record = await Promotion.create({
            userId: targetMember.id,
            issuerId: interaction.user.id,
            newRole: newRole.id,
            reason: finalReason,
            status: 'PENDING'
        });

        const approvalChannelId = getSafeChannelId(config.promotionApprovalChannel)
            || getSafeChannelId(generalConfig?.generalLogChannel);

        if (approvalChannelId) {
            const approvalChannel = await interaction.guild.channels.fetch(approvalChannelId).catch(() => null);
            if (approvalChannel) {
                const embed = applyFooter(client, new EmbedBuilder()
                    .setTitle(localize('staff-management-system', 'prom-appr-title', { id: record.id }))
                    .setDescription(localize('staff-management-system', 'prom-appr-desc', {
                        user: targetMember.user.toString(),
                        role: newRole.toString(),
                        issuer: interaction.user.toString(),
                        reason: finalReason
                    }))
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

                if (sentMsg) {
                    await record.update({
                        approvalChannelId: approvalChannel.id,
                        approvalMessageId: sentMsg.id
                    });
                }
            }
        }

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

    const targetMember = await interaction.guild.members.fetch(record.userId).catch(() => null);
    if (!targetMember) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-gen-no-user'),
            flags: MessageFlags.Ephemeral
        });
    }

    const newRole = interaction.guild.roles.cache.get(record.newRole)
        || await interaction.guild.roles.fetch(record.newRole).catch(() => null);
    if (!newRole) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-unknown-role'),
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
        return interaction.reply({
            content: arCheck.message,
            flags: MessageFlags.Ephemeral
        });
    }

    await interaction.deferUpdate();

    const issuerUser = await client.users.fetch(record.issuerId).catch(() => ({
        id: record.issuerId,
        username: record.issuerId,
        toString: () => `<@${record.issuerId}>`,
        displayAvatarURL: () => ''
    }));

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
        return interaction.followUp({
            content: finalizeError,
            flags: MessageFlags.Ephemeral
        });
    }

    await record.update({ status: 'APPROVED', approverId: interaction.user.id });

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

    const denyReason = interaction.fields.getTextInputValue('reason')?.trim() || '';
    await record.update({ status: 'DENIED', approverId: interaction.user.id });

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
        await interaction.deferUpdate();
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
    const Promotion = client.models['staff-management-system']['Promotion'];
    const limit = 5;
    const offset = (page - 1) * limit;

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

    const desc = rows.map((r, i) => {
        const link = r.messageUrl ? ` • [Jump](${r.messageUrl})` : '';
        const statusBadge = r.status && r.status !== 'APPROVED' ? ` [${formatStatusLabel(r.status)}]` : '';
        return `**${offset + i + 1}. ${dateToDiscordTimestamp(r.createdAt, 'F')}${statusBadge}**\n**${localize('staff-management-system', 'label-role')}:** <@&${r.newRole}>\n**${localize('staff-management-system', 'label-prom-by')}:** <@${r.issuerId}>\n**${localize('staff-management-system', 'general-rsn')}:** ${r.reason}${link}`;
    }).join('\n\n');

    embed.setDescription(desc);
    embed.addFields({ name: '\u200b', value: localize('staff-management-system', 'page-count', { page, total: totalPages }) });

    const row = buildPaginationRow(
        `staff-mgmt_prom-hist_${targetUser.id}_${page - 1}`,
        'prom_hist_count',
        `staff-mgmt_prom-hist_${targetUser.id}_${page + 1}`,
        page,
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
