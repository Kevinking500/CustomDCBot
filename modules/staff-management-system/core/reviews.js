/**
 * Reviews logic for the Staff Management module
 * @module staff-management-system
 * @author itskevinnn
 */

const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    MessageFlags,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle
} = require('discord.js');
const { embedTypeUntrusted, embedTypeV2 } = require('../../../src/functions/helpers');
const { localize } = require('../../../src/functions/localize');
const {
    getConfig,
    getSafeChannelId,
    applyFooter,
    buildPaginationRow,
    checkStaffPermissions,
    formatFriendlyDiscordError
} = require('./localHelpers');

const RATING_COLORS = {
    1: 0xe74c3c, // Red
    2: 0xff6b9d, // Pink
    3: 0xf39c12, // Orange
    4: 0xa3e635, // Light green
    5: 0x2ecc71  // Green
};

function applyRatingColor(msgOpts, stars) {
    const color = RATING_COLORS[stars];
    if (!color || !msgOpts?.embeds?.length) return;
    const first = msgOpts.embeds[0];
    if (typeof first?.setColor === 'function') {
        first.setColor(color);
    } else if (first && typeof first === 'object') {
        msgOpts.embeds[0] = { ...first, color };
    }
}

function parseMessageUrl(url) {
    if (!url || typeof url !== 'string') return null;
    const match = url.match(/\/channels\/[^/]+\/(\d+)\/(\d+)/);
    if (!match) return null;
    return { channelId: match[1], messageId: match[2] };
}

function buildSayThanksRow(reviewId) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`staff-mgmt_rev-thanks_${reviewId}`)
            .setLabel(localize('staff-management-system', 'btn-rev-thanks'))
            .setEmoji('💌')
            .setStyle(ButtonStyle.Success)
    ).toJSON();
}

function buildReviewDmOptOutRow(userId) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`staff-mgmt_rev-dm-off_${userId}`)
            .setLabel(localize('staff-management-system', 'btn-rev-dm-off'))
            .setEmoji('🔕')
            .setStyle(ButtonStyle.Secondary)
    ).toJSON();
}

// ---------- Reviews ----------
async function submitReview(client, interaction, targetUser, stars, comment) {
    await interaction.deferReply({ephemeral: true});
    const config = getConfig(client, 'reviews');
    if (!config?.enableReviews) return interaction.editReply({
        content: localize('staff-management-system', 'err-feat-disabled', {
            feature: 'Reviews'
        })
    });

    const Profile = client.models['staff-management-system']['StaffProfile'];
    const authorProfile = await Profile?.findByPk?.(interaction.user.id);
    if (authorProfile?.isReviewBlocked) {
        return interaction.editReply({
            content: localize('staff-management-system', 'err-rev-blocked', {
                reason: authorProfile.reviewBlockReason || localize('staff-management-system', 'none-provided')
            })
        });
    }

    const targetMember = await interaction.guild.members.fetch(targetUser.id).catch(() => null);
    if (!targetMember) return interaction.editReply({
        content: localize('staff-management-system', 'err-not-mem')
    });
    if (!config.allowSelfRating && targetUser.id === interaction.user.id) return interaction.editReply({
        content: localize('staff-management-system', 'err-self-rate')
    });

    if (config.onlyAllowStaffReview !== false) {
        const generalConfig = getConfig(client, 'configuration') || {};
        const staffRoles = Array.isArray(generalConfig.staffRoles)
            ? generalConfig.staffRoles
            : (generalConfig.staffRoles ? [generalConfig.staffRoles] : []);

        const hasStaffRole = staffRoles.length > 0 && targetMember.roles.cache.some(role => staffRoles.includes(role.id));

        if (!hasStaffRole) {
            return interaction.editReply({
                content: localize('staff-management-system', 'err-staff-rate')
            });
        }
    }

    const Review = client.models['staff-management-system']['StaffReview'];
    const review = await Review.create({
        targetId: targetUser.id,
        authorId: interaction.user.id,
        stars,
        comment
    });
    const reviewId = review?.id ?? '';

    const placeholders = {
        '%id%': String(reviewId),
        '%staff-mention%': targetUser.toString(),
        '%staff-name%': targetUser.username || targetUser.id,
        '%reviewer-mention%': interaction.user.toString(),
        '%reviewer-name%': interaction.user.username || interaction.user.id,
        '%stars%': '⭐'.repeat(stars),
        '%rating%': stars.toString(),
        '%comment%': comment,
        '%staff-avatar%': targetUser.displayAvatarURL({dynamic: true}),
        '%reviewer-avatar%': interaction.user.displayAvatarURL({dynamic: true})
    };

    const channelId = getSafeChannelId(config.reviewLogChannel);
    const allowThanks = config.allowSayThanks !== false;
    let threadCreated = false;

    if (channelId) {
        const channel = interaction.guild.channels.cache.get(channelId);
        if (channel) {
            const template = config.ratingMessage;
            if (template && template.embeds && !template._schema) template._schema = 'v3';
            const msgOpts = await embedTypeUntrusted(template, placeholders, ['%comment%']);
            if (msgOpts?.content?.trim() === '') delete msgOpts.content;
            applyRatingColor(msgOpts, stars);

            // Attach Say thanks directly to the review message if threads are disabled
            if (allowThanks && !config.createReviewThread && reviewId !== '') {
                msgOpts.components = [...(msgOpts.components || []), buildSayThanksRow(reviewId)];
            }

            const sentMessage = await channel.send(msgOpts).catch(e => {
                client.logger?.error?.(localize('staff-management-system', 'log-warn-generic', {
                    context: 'sending review log message',
                    error: e.message
                }));
                return null;
            });

            if (sentMessage) {
                const updates = { messageUrl: sentMessage.url };

                if (config.createReviewThread && typeof sentMessage.startThread === 'function') {
                    const nameTemplate = (config.reviewThreadName || 'Review #%id% - %staff-name%');
                    const threadName = nameTemplate
                        .replaceAll('%id%', String(reviewId))
                        .replaceAll('%staff-name%', targetUser.username || targetUser.id)
                        .replaceAll('%reviewer-name%', interaction.user.username || interaction.user.id)
                        .replaceAll('%rating%', stars.toString())
                        .slice(0, 100);

                    const thread = await sentMessage.startThread({
                        name: threadName || `Review #${reviewId}`,
                        autoArchiveDuration: 1440
                    }).catch(e => {
                        client.logger?.warn?.(localize('staff-management-system', 'log-warn-generic', {
                            context: `creating review thread for review #${reviewId}`,
                            error: e.message
                        }));
                        return null;
                    });

                    if (thread) {
                        threadCreated = true;
                        updates.threadId = thread.id;
                        if (allowThanks && reviewId !== '' && typeof thread.send === 'function') {
                            const thanksMsg = await thread.send({
                                content: localize('staff-management-system', 'rev-thread-thanks-prompt', {
                                    staff: targetUser.toString()
                                }),
                                components: [buildSayThanksRow(reviewId)]
                            }).catch(e => {
                                client.logger?.warn?.(localize('staff-management-system', 'log-warn-generic', {
                                    context: `sending Say thanks button in thread for review #${reviewId}`,
                                    error: e.message
                                }));
                                return null;
                            });
                            if (thanksMsg?.id) updates.thanksMessageId = thanksMsg.id;
                        }
                    }
                }

                // Fallback: if thread creation was enabled but failed, attach Say thanks to the review message
                if (allowThanks && config.createReviewThread && !threadCreated && reviewId !== '' && typeof sentMessage.edit === 'function') {
                    await sentMessage.edit({
                        components: [...(sentMessage.components || []), buildSayThanksRow(reviewId)]
                    }).catch(e => client.logger?.warn?.(localize('staff-management-system', 'log-warn-generic', {
                        context: `attaching fallback Say thanks button for review #${reviewId}`,
                        error: e.message
                    })));
                }

                await review.update(updates);
            }
        }
    }

    // Optional DM notification to reviewed staff member
    if (config.dmReviewedStaff !== false && config.reviewDmMessage) {
        const targetProfile = await Profile?.findByPk?.(targetUser.id);
        if (targetProfile?.reviewDmsEnabled !== false) {
            const dmTemplate = config.reviewDmMessage;
            if (dmTemplate && dmTemplate.embeds && !dmTemplate._schema) dmTemplate._schema = 'v3';
            const dmOpts = await embedTypeV2(dmTemplate, placeholders);
            if (dmOpts) {
                if (dmOpts.content?.trim() === '') delete dmOpts.content;
                applyRatingColor(dmOpts, stars);
                dmOpts.components = [buildReviewDmOptOutRow(targetUser.id)];
                await targetUser.send(dmOpts).catch(e => client.logger?.warn?.(localize('staff-management-system', 'log-warn-generic', {
                    context: `sending review notification DM to ${targetUser.tag || targetUser.id}`,
                    error: e.message
                })));
            }
        }
    }

    await interaction.editReply({
        content: localize('staff-management-system', 'succ-review', {
            tag: targetUser.tag,
            stars
        })
    });
}

async function handleReviewThanksButton(client, interaction, reviewIdRaw) {
    const reviewId = parseInt(reviewIdRaw, 10);
    if (!Number.isFinite(reviewId)) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-rev-not-found'),
            flags: MessageFlags.Ephemeral
        });
    }

    const Review = client.models['staff-management-system']['StaffReview'];
    const review = await Review.findByPk(reviewId);
    if (!review) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-rev-not-found'),
            flags: MessageFlags.Ephemeral
        });
    }

    if (interaction.user.id !== review.targetId) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-not-yours'),
            flags: MessageFlags.Ephemeral
        });
    }

    if (review.thanksSent) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-rev-thanks-sent'),
            flags: MessageFlags.Ephemeral
        });
    }

    const config = getConfig(client, 'reviews') || {};
    if (config.allowSayThanks === false) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-feat-disabled', { feature: 'Say thanks' }),
            flags: MessageFlags.Ephemeral
        });
    }

    const modal = new ModalBuilder()
        .setCustomId(`staff-mgmt_rev-thanks-submit_${review.id}`)
        .setTitle(localize('staff-management-system', 'mod-rev-thanks-title'));

    modal.addComponents(
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('message')
                .setLabel(localize('staff-management-system', 'mod-rev-thanks-msg'))
                .setStyle(TextInputStyle.Paragraph)
                .setPlaceholder(localize('staff-management-system', 'mod-rev-thanks-ph'))
                .setMaxLength(500)
                .setRequired(false)
        )
    );
    return interaction.showModal(modal);
}

async function handleReviewThanksSubmit(client, interaction, reviewIdRaw) {
    const reviewId = parseInt(reviewIdRaw, 10);
    if (!Number.isFinite(reviewId)) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-rev-not-found'),
            flags: MessageFlags.Ephemeral
        });
    }

    const Review = client.models['staff-management-system']['StaffReview'];
    const review = await Review.findByPk(reviewId);
    if (!review) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-rev-not-found'),
            flags: MessageFlags.Ephemeral
        });
    }

    if (interaction.user.id !== review.targetId) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-not-yours'),
            flags: MessageFlags.Ephemeral
        });
    }

    if (review.thanksSent) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-rev-thanks-sent'),
            flags: MessageFlags.Ephemeral
        });
    }

    const config = getConfig(client, 'reviews') || {};
    if (config.allowSayThanks === false) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-feat-disabled', { feature: 'Say thanks' }),
            flags: MessageFlags.Ephemeral
        });
    }

    const authorUser = await client.users.fetch(review.authorId).catch(() => null);
    if (!authorUser) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-unknown-user'),
            flags: MessageFlags.Ephemeral
        });
    }

    const personalMessage = (interaction.fields?.getTextInputValue?.('message') || '').trim();
    const placeholders = {
        '%id%': String(review.id),
        '%staff-mention%': interaction.user.toString(),
        '%staff-name%': interaction.user.username || interaction.user.id,
        '%reviewer-mention%': authorUser.toString(),
        '%stars%': '⭐'.repeat(review.stars),
        '%rating%': String(review.stars),
        '%message%': personalMessage || localize('staff-management-system', 'info-na'),
        '%staff-avatar%': interaction.user.displayAvatarURL?.({ dynamic: true }) || ''
    };

    const template = config.sayThanksMessage;
    if (template && template.embeds && !template._schema) template._schema = 'v3';
    const templateUsesMsgParam = template && JSON.stringify(template).includes('%message%');

    const dmOpts = await embedTypeV2(template, placeholders) || {
        content: localize('staff-management-system', 'rev-thanks-fallback', {
            staff: interaction.user.toString(),
            id: review.id
        })
    };
    if (dmOpts.content?.trim() === '') delete dmOpts.content;

    if (personalMessage && !templateUsesMsgParam) {
        if (dmOpts.embeds?.length > 0) {
            const first = dmOpts.embeds[0];
            if (typeof first?.addFields === 'function') {
                first.addFields({
                    name: localize('staff-management-system', 'rev-thanks-msg-hdr'),
                    value: personalMessage
                });
            } else if (first && typeof first === 'object') {
                dmOpts.embeds[0] = {
                    ...first,
                    fields: [
                        ...(first.fields || []),
                        {
                            name: localize('staff-management-system', 'rev-thanks-msg-hdr'),
                            value: personalMessage
                        }
                    ]
                };
            }
        } else {
            dmOpts.content = `${dmOpts.content || ''}\n\n**${localize('staff-management-system', 'rev-thanks-msg-hdr')}:**\n${personalMessage}`.trim();
        }
    }

    try {
        await authorUser.send(dmOpts);
    } catch (e) {
        client.logger?.warn?.(localize('staff-management-system', 'log-warn-generic', {
            context: `sending Say thanks DM to ${authorUser.tag || authorUser.id}`,
            error: e.message
        }));
        return interaction.reply({
            content: formatFriendlyDiscordError(e),
            flags: MessageFlags.Ephemeral
        });
    }

    await review.update({ thanksSent: true });

    // Remove the button completely after use
    const isThreadPrompt = Boolean(review.threadId && interaction.message?.id === review.thanksMessageId);
    const canEditSource = typeof interaction.deferUpdate === 'function' && Boolean(interaction.message);
    if (canEditSource) {
        await interaction.deferUpdate();
        if (isThreadPrompt) {
            await interaction.editReply({
                content: localize('staff-management-system', 'rev-thread-thanks-done', {
                    staff: interaction.user.toString()
                }),
                components: []
            });
        } else {
            await interaction.editReply({ components: [] });
        }
        return interaction.followUp?.({
            content: localize('staff-management-system', 'succ-rev-thanks'),
            flags: MessageFlags.Ephemeral
        });
    }

    if (typeof interaction.update === 'function') {
        if (isThreadPrompt) {
            await interaction.update({
                content: localize('staff-management-system', 'rev-thread-thanks-done', {
                    staff: interaction.user.toString()
                }),
                components: []
            });
        } else {
            await interaction.update({ components: [] });
        }
        return interaction.followUp?.({
            content: localize('staff-management-system', 'succ-rev-thanks'),
            flags: MessageFlags.Ephemeral
        });
    }

    return interaction.reply({
        content: localize('staff-management-system', 'succ-rev-thanks'),
        flags: MessageFlags.Ephemeral
    });
}

async function handleReviewDmOffButton(client, interaction, userId) {
    if (interaction.user.id !== userId) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-not-yours'),
            flags: MessageFlags.Ephemeral
        });
    }

    const Profile = client.models['staff-management-system']['StaffProfile'];
    const [profile] = await Profile.findOrCreate({ where: { userId } });
    await profile.update({ reviewDmsEnabled: false });

    const disabledRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`staff-mgmt_rev-dm-off-done_${userId}`)
            .setLabel(localize('staff-management-system', 'btn-rev-dm-off'))
            .setEmoji('🔕')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(true)
    ).toJSON();

    if (typeof interaction.update === 'function') {
        await interaction.update({ components: [disabledRow] });
    }
    return interaction.followUp?.({
        content: localize('staff-management-system', 'succ-rev-dm-off'),
        flags: MessageFlags.Ephemeral
    });
}

async function deleteReview(client, interaction, reviewId, reason = null) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const config = getConfig(client, 'reviews') || {};
    if (!config.enableReviews) {
        return interaction.editReply({
            content: localize('staff-management-system', 'err-feat-disabled', { feature: 'Reviews' })
        });
    }
    if (config.allowReviewDeletion === false) {
        return interaction.editReply({
            content: localize('staff-management-system', 'err-rev-del-dis')
        });
    }

    const generalConfig = getConfig(client, 'configuration');
    if (!checkStaffPermissions(interaction.member, generalConfig, 'supervisor')) {
        return interaction.editReply({
            content: localize('staff-management-system', 'err-gen-no-perm')
        });
    }

    const Review = client.models['staff-management-system']['StaffReview'];
    const review = await Review.findByPk(reviewId);
    if (!review) {
        return interaction.editReply({
            content: localize('staff-management-system', 'err-rev-not-found')
        });
    }

    const { checkAndRecordAntiRaid } = require('./antiRaid');
    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'REVIEW_DELETE',
        targetId: review.targetId,
        summary: `Deleted review #${reviewId} for <@${review.targetId}>`
    });
    if (!arCheck.allowed) {
        return interaction.editReply({ content: arCheck.message });
    }

    // Best-effort cleanup of posted message & thread
    if (review.threadId) {
        const thread = await interaction.guild.channels.fetch(review.threadId).catch(() => null);
        if (thread && typeof thread.delete === 'function') {
            await thread.delete(`Review #${review.id} deleted by ${interaction.user.tag}`).catch(e => {
                client.logger?.warn?.(localize('staff-management-system', 'log-warn-generic', {
                    context: `deleting review thread #${review.id}`,
                    error: e.message
                }));
            });
        }
    }
    const loc = parseMessageUrl(review.messageUrl);
    if (loc) {
        const channel = await interaction.guild.channels.fetch(loc.channelId).catch(() => null);
        if (channel?.messages?.fetch) {
            const msg = await channel.messages.fetch(loc.messageId).catch(() => null);
            if (msg && typeof msg.delete === 'function') {
                await msg.delete().catch(e => {
                    client.logger?.warn?.(localize('staff-management-system', 'log-warn-generic', {
                        context: `deleting review message #${review.id}`,
                        error: e.message
                    }));
                });
            }
        }
    }

    await review.destroy();

    client.logger?.info?.(localize('staff-management-system', 'log-rev-deleted', {
        admin: interaction.user.tag || interaction.user.id,
        id: reviewId,
        target: review.targetId,
        reason: reason || localize('staff-management-system', 'none-provided')
    }));

    return interaction.editReply({
        content: localize('staff-management-system', 'succ-rev-deleted', {
            id: reviewId
        })
    });
}

async function buildReviewBlocklistPayload(client, targetUser) {
    const Profile = client.models['staff-management-system']['StaffProfile'];
    const profile = await Profile.findByPk(targetUser.id);
    const blocked = Boolean(profile?.isReviewBlocked);

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'rev-bl-title', { user: targetUser.username }))
        .setColor(blocked ? 'Red' : 'Green')
        .setThumbnail(targetUser.displayAvatarURL?.({ dynamic: true }) || null)
        .setDescription(blocked
            ? localize('staff-management-system', 'rev-bl-desc-blocked', {
                user: targetUser.toString(),
                reason: profile.reviewBlockReason || localize('staff-management-system', 'none-provided'),
                by: profile.reviewBlockedBy ? `<@${profile.reviewBlockedBy}>` : localize('staff-management-system', 'info-na')
            })
            : localize('staff-management-system', 'rev-bl-desc-clear', {
                user: targetUser.toString()
            })
        )
    );

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(blocked
                ? `staff-mgmt_rev-unblock_${targetUser.id}`
                : `staff-mgmt_rev-block_${targetUser.id}`)
            .setLabel(localize('staff-management-system', blocked ? 'btn-rev-unblock' : 'btn-rev-block'))
            .setStyle(blocked ? ButtonStyle.Success : ButtonStyle.Danger)
    );

    return {
        embeds: [embed.toJSON()],
        components: [row.toJSON()]
    };
}

async function handleReviewBlocklistCommand(client, interaction, targetUser) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const config = getConfig(client, 'reviews') || {};
    if (!config.enableReviews) {
        return interaction.editReply({
            content: localize('staff-management-system', 'err-feat-disabled', { feature: 'Reviews' })
        });
    }
    const generalConfig = getConfig(client, 'configuration');
    if (!checkStaffPermissions(interaction.member, generalConfig, 'supervisor')) {
        return interaction.editReply({
            content: localize('staff-management-system', 'err-gen-no-perm')
        });
    }

    const payload = await buildReviewBlocklistPayload(client, targetUser);
    return interaction.editReply(payload);
}

async function handleReviewBlockButton(client, interaction, targetUserId) {
    const generalConfig = getConfig(client, 'configuration');
    if (!checkStaffPermissions(interaction.member, generalConfig, 'supervisor')) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-gen-no-perm'),
            flags: MessageFlags.Ephemeral
        });
    }

    const modal = new ModalBuilder()
        .setCustomId(`staff-mgmt_rev-block-submit_${targetUserId}`)
        .setTitle(localize('staff-management-system', 'mod-rev-block-title'));

    modal.addComponents(
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('reason')
                .setLabel(localize('staff-management-system', 'mod-rev-block-reason'))
                .setStyle(TextInputStyle.Paragraph)
                .setRequired(true)
        )
    );
    return interaction.showModal(modal);
}

async function handleReviewBlockSubmit(client, interaction, targetUserId) {
    const generalConfig = getConfig(client, 'configuration');
    if (!checkStaffPermissions(interaction.member, generalConfig, 'supervisor')) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-gen-no-perm'),
            flags: MessageFlags.Ephemeral
        });
    }

    const reason = interaction.fields.getTextInputValue('reason').trim();
    if (!reason) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-rev-block-reason-req'),
            flags: MessageFlags.Ephemeral
        });
    }

    const { checkAndRecordAntiRaid } = require('./antiRaid');
    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'REVIEW_BLOCK',
        targetId: targetUserId,
        summary: `Blocked <@${targetUserId}> from submitting reviews`
    });
    if (!arCheck.allowed) {
        return interaction.reply({ content: arCheck.message, flags: MessageFlags.Ephemeral });
    }

    const Profile = client.models['staff-management-system']['StaffProfile'];
    const [profile] = await Profile.findOrCreate({ where: { userId: targetUserId } });
    await profile.update({
        isReviewBlocked: true,
        reviewBlockReason: reason,
        reviewBlockedBy: interaction.user.id
    });

    client.logger?.info?.(localize('staff-management-system', 'log-rev-blocked', {
        admin: interaction.user.tag || interaction.user.id,
        target: targetUserId,
        reason
    }));

    const canUpdate = typeof interaction.deferUpdate === 'function' && Boolean(interaction.message);
    if (canUpdate) await interaction.deferUpdate();

    const targetUser = await client.users.fetch(targetUserId).catch(() => null);
    if (!targetUser) {
        const msg = {
            content: localize('staff-management-system', 'succ-rev-blocked', { user: `<@${targetUserId}>` }),
            embeds: [],
            components: []
        };
        return canUpdate
            ? interaction.editReply(msg)
            : interaction.reply({ content: msg.content, flags: MessageFlags.Ephemeral });
    }

    const payload = await buildReviewBlocklistPayload(client, targetUser);
    const updated = {
        content: localize('staff-management-system', 'succ-rev-blocked', { user: targetUser.toString() }),
        ...payload
    };
    return canUpdate
        ? interaction.editReply(updated)
        : interaction.reply({ ...updated, flags: MessageFlags.Ephemeral });
}

async function handleReviewUnblockButton(client, interaction, targetUserId) {
    const generalConfig = getConfig(client, 'configuration');
    if (!checkStaffPermissions(interaction.member, generalConfig, 'supervisor')) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-gen-no-perm'),
            flags: MessageFlags.Ephemeral
        });
    }

    await interaction.deferUpdate();
    const Profile = client.models['staff-management-system']['StaffProfile'];
    const [profile] = await Profile.findOrCreate({ where: { userId: targetUserId } });
    await profile.update({
        isReviewBlocked: false,
        reviewBlockReason: null,
        reviewBlockedBy: null
    });

    client.logger?.info?.(localize('staff-management-system', 'log-rev-unblocked', {
        admin: interaction.user.tag || interaction.user.id,
        target: targetUserId
    }));

    const targetUser = await client.users.fetch(targetUserId).catch(() => null);
    if (!targetUser) {
        return interaction.editReply({
            content: localize('staff-management-system', 'succ-rev-unblocked', { user: `<@${targetUserId}>` }),
            embeds: [],
            components: []
        });
    }

    const payload = await buildReviewBlocklistPayload(client, targetUser);
    return interaction.editReply({
        content: localize('staff-management-system', 'succ-rev-unblocked', { user: targetUser.toString() }),
        ...payload
    });
}

async function generateReviewHistoryResponse(client, targetUser, page = 1) {
    if (!getConfig(client, 'reviews')?.enableReviews) return {
        content: localize('staff-management-system', 'err-feat-disabled', {
            feature: 'Reviews'
        }),
        flags: MessageFlags.Ephemeral
    };

    const limit = 8;
    const offset = (page - 1) * limit;
    const Review = client.models['staff-management-system']['StaffReview'];

    const {count, rows} = await Review.findAndCountAll({
        where: {targetId: targetUser.id},
        order: [['createdAt', 'DESC']],
        limit,
        offset
    });
    const allReviews = await Review.findAll({
        where: {targetId: targetUser.id},
        attributes: ['stars']
    });
    const avg = allReviews.length
        ? (allReviews.reduce((a, b) => a + b.stars, 0) / allReviews.length).toFixed(1)
        : 0;

    const embed = applyFooter(client, new EmbedBuilder()
        .setTitle(localize('staff-management-system', 'rev-title', { username: targetUser.username }))
        .setColor('Gold')
        .setDescription(localize('staff-management-system', 'rev-desc', { avg, count: allReviews.length }))
        .setThumbnail(targetUser.displayAvatarURL({ dynamic: true }))
    );

    embed.addFields({name: localize('staff-management-system', 'label-hist'),
        value: rows.length > 0
            ? rows.map(r => `**#${r.id} • ${'⭐'.repeat(r.stars)}** ${localize('staff-management-system', 'label-by')} <@${r.authorId}>${r.messageUrl
                ? ` • [Jump](${r.messageUrl})`
                : ''}\n"${r.comment}"`).join('\n\n')
            : localize('staff-management-system', 'p-no-hist') });

    const row = buildPaginationRow(
        `staff-mgmt_rev-page_${targetUser.id}_${page - 1}`,
        'page_count_disabled',
        `staff-mgmt_rev-page_${targetUser.id}_${page + 1}`,
        page,
        Math.ceil(count / limit) || 1
    );
    return {
        embeds: [embed.toJSON()],
        components: [row.toJSON()]
    };
}

async function getReviewHistory(client, interaction, targetUser) {
    await interaction.deferReply({ephemeral: true});
    const response = await generateReviewHistoryResponse(client, targetUser, 1);
    if (response.content && response.content.startsWith('❌')) return interaction.editReply(response);

    await interaction.editReply({
        ...response
    });
}

module.exports = {
    submitReview,
    deleteReview,
    generateReviewHistoryResponse,
    getReviewHistory,
    handleReviewThanksButton,
    handleReviewThanksSubmit,
    handleReviewDmOffButton,
    handleReviewBlocklistCommand,
    buildReviewBlocklistPayload,
    handleReviewBlockButton,
    handleReviewBlockSubmit,
    handleReviewUnblockButton,
    RATING_COLORS
};
