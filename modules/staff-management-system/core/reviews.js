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
    chunkFieldLines,
    checkStaffPermissions,
    formatFriendlyDiscordError,
    fetchMember,
    fetchChannel,
    fetchUser,
    prepareEmbedTemplate
} = require('./localHelpers');
const { checkAndRecordAntiRaid } = require('./antiRaid');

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

    const cleanComment = String(comment || '').trim();
    if (!cleanComment) return interaction.editReply({
        content: localize('staff-management-system', 'err-empty-field', { field: 'Comment' })
    });
    if (cleanComment.length > 1000) return interaction.editReply({
        content: localize('staff-management-system', 'err-field-too-long', { field: 'Comment', max: 1000 })
    });

    const targetMember = await fetchMember(interaction.guild, targetUser.id);
    if (!targetMember) return interaction.editReply({
        content: localize('staff-management-system', 'err-not-mem')
    });
    if (targetUser.bot || targetMember.user?.bot) return interaction.editReply({
        content: localize('staff-management-system', 'err-bot-target')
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
        comment: cleanComment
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
        '%comment%': cleanComment,
        '%staff-avatar%': targetUser.displayAvatarURL({dynamic: true}),
        '%reviewer-avatar%': interaction.user.displayAvatarURL({dynamic: true})
    };

    const channelId = getSafeChannelId(config.reviewLogChannel);
    const allowThanks = config.allowSayThanks !== false;

    const postReviewTask = async () => {
        if (!channelId) return;
        const channel = await fetchChannel(interaction.guild, channelId);
        if (!channel) return;

        const msgOpts = await embedTypeUntrusted(prepareEmbedTemplate(config.ratingMessage), placeholders, ['%comment%']);
        if (msgOpts?.content?.trim() === '') delete msgOpts.content;
        applyRatingColor(msgOpts, stars);

        // Attach Say thanks directly to the review message if threads are disabled
        if (allowThanks && !config.createReviewThread && reviewId !== '') {
            msgOpts.components = [...(msgOpts.components || []), buildSayThanksRow(reviewId)];
        }

        const sentMessage = await channel.send(msgOpts).catch(e => {
            client.logger?.error?.(localize('staff-management-system', 'log-rev-send-fail', { error: e.message }));
            return null;
        });
        if (!sentMessage) {
            await review?.destroy?.().catch(() => {});
            return interaction.editReply({ content: localize('staff-management-system', 'err-rev-log-send') });
        }

        const updates = { messageUrl: sentMessage.url };
        let threadCreated = false;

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
            }).catch(() => null);

            if (thread) {
                threadCreated = true;
                updates.threadId = thread.id;
                if (allowThanks && reviewId !== '' && typeof thread.send === 'function') {
                    const thanksMsg = await thread.send({
                        content: localize('staff-management-system', 'rev-thread-thanks-prompt', {
                            staff: targetUser.toString()
                        }),
                        components: [buildSayThanksRow(reviewId)]
                    }).catch(() => null);
                    if (thanksMsg?.id) updates.thanksMessageId = thanksMsg.id;
                }
            }
        }

        // Fallback: if thread creation was enabled but failed, attach Say thanks to the review message
        if (allowThanks && config.createReviewThread && !threadCreated && reviewId !== '' && typeof sentMessage.edit === 'function') {
            await sentMessage.edit({
                components: [...(sentMessage.components || []), buildSayThanksRow(reviewId)]
            }).catch(() => {});
        }

        await review.update(updates);
    };

    const dmTask = async () => {
        if (config.dmReviewedStaff === false || !config.reviewDmMessage) return;
        const targetProfile = await Profile?.findByPk?.(targetUser.id);
        if (targetProfile?.reviewDmsEnabled === false) return;

        const dmOpts = await embedTypeV2(prepareEmbedTemplate(config.reviewDmMessage), placeholders);
        if (!dmOpts) return;
        if (dmOpts.content?.trim() === '') delete dmOpts.content;
        applyRatingColor(dmOpts, stars);
        dmOpts.components = [buildReviewDmOptOutRow(targetUser.id)];
        await targetUser.send(dmOpts).catch(() => {});
    };

    await Promise.all([postReviewTask(), dmTask()]);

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

    const authorUser = await fetchUser(client, review.authorId);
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

    const template = prepareEmbedTemplate(config.sayThanksMessage);
    const templateUsesMsgParam = template && JSON.stringify(template).includes('%message%');

    const dmOpts = (template ? await embedTypeV2(template, placeholders) : null) || {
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

    const canEditSource = typeof interaction.deferUpdate === 'function' && Boolean(interaction.message);
    let claimedThanks = false;
    if (typeof Review.update === 'function') {
        const res = await Review.update(
            { thanksSent: true },
            { where: { id: review.id, thanksSent: false } }
        );
        const affected = Array.isArray(res) ? res[0] : res;
        if (affected === 0) {
            return interaction.reply({
                content: localize('staff-management-system', 'err-rev-thanks-sent'),
                flags: MessageFlags.Ephemeral
            });
        }
        claimedThanks = true;
    }

    if (canEditSource) await interaction.deferUpdate();

    try {
        await authorUser.send(dmOpts);
    } catch (e) {
        if (claimedThanks) {
            await Review.update({ thanksSent: false }, { where: { id: review.id } }).catch(() => {});
        }
        const errPayload = { content: formatFriendlyDiscordError(e), flags: MessageFlags.Ephemeral };
        return canEditSource ? interaction.followUp?.(errPayload) : interaction.reply(errPayload);
    }

    if (!claimedThanks) await review.update({ thanksSent: true });

    // Remove the button completely after use
    const isThreadPrompt = Boolean(review.threadId && interaction.message?.id === review.thanksMessageId);
    if (canEditSource) {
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

const deletingReviews = new Set();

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

    if (deletingReviews.has(reviewId)) {
        return interaction.editReply({
            content: localize('staff-management-system', 'err-rev-not-found')
        });
    }
    deletingReviews.add(reviewId);
    try {
        const Review = client.models['staff-management-system']['StaffReview'];
        const review = await Review.findByPk(reviewId);
        if (!review) {
            return interaction.editReply({
                content: localize('staff-management-system', 'err-rev-not-found')
            });
        }

        const arCheck = await checkAndRecordAntiRaid(client, {
            interaction,
            action: 'REVIEW_DELETE',
            targetId: review.targetId,
            summary: `Deleted review #${reviewId} for <@${review.targetId}>`
        });
        if (!arCheck.allowed) {
            return interaction.editReply({ content: arCheck.message });
        }

        // Best-effort cleanup of posted message & thread in parallel
        const cleanupTasks = [];
        if (review.threadId) {
            cleanupTasks.push((async () => {
                const thread = await fetchChannel(interaction.guild, review.threadId);
                if (thread && typeof thread.delete === 'function') {
                    await thread.delete(`Review #${review.id} deleted by ${interaction.user.tag}`).catch(() => {});
                }
            })());
        }
        const loc = parseMessageUrl(review.messageUrl);
        if (loc) {
            cleanupTasks.push((async () => {
                const channel = await fetchChannel(interaction.guild, loc.channelId);
                if (channel?.messages?.fetch) {
                    const msg = await channel.messages.fetch(loc.messageId).catch(() => null);
                    if (msg && typeof msg.delete === 'function') {
                        await msg.delete().catch(() => {});
                    }
                }
            })());
        }
        if (cleanupTasks.length > 0) await Promise.all(cleanupTasks);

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
    } finally {
        deletingReviews.delete(reviewId);
    }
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
    const config = getConfig(client, 'reviews') || {};
    if (!config.enableReviews) {
        return interaction.reply({ content: localize('staff-management-system', 'err-feat-disabled', { feature: 'Reviews' }), flags: MessageFlags.Ephemeral });
    }
    const generalConfig = getConfig(client, 'configuration');
    if (!checkStaffPermissions(interaction.member, generalConfig, 'supervisor')) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-gen-no-perm'),
            flags: MessageFlags.Ephemeral
        });
    }
    if (targetUserId === interaction.guild?.ownerId) {
        return interaction.reply({ content: localize('staff-management-system', 'err-rev-block-owner'), flags: MessageFlags.Ephemeral });
    }
    if (targetUserId === interaction.user.id) {
        return interaction.reply({ content: localize('staff-management-system', 'err-rev-self-block'), flags: MessageFlags.Ephemeral });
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
                .setMaxLength(1000)
                .setRequired(true)
        )
    );
    return interaction.showModal(modal);
}

async function handleReviewBlockSubmit(client, interaction, targetUserId) {
    const config = getConfig(client, 'reviews') || {};
    if (!config.enableReviews) {
        return interaction.reply({ content: localize('staff-management-system', 'err-feat-disabled', { feature: 'Reviews' }), flags: MessageFlags.Ephemeral });
    }
    const generalConfig = getConfig(client, 'configuration');
    if (!checkStaffPermissions(interaction.member, generalConfig, 'supervisor')) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-gen-no-perm'),
            flags: MessageFlags.Ephemeral
        });
    }
    if (targetUserId === interaction.guild?.ownerId) {
        return interaction.reply({ content: localize('staff-management-system', 'err-rev-block-owner'), flags: MessageFlags.Ephemeral });
    }
    if (targetUserId === interaction.user.id) {
        return interaction.reply({ content: localize('staff-management-system', 'err-rev-self-block'), flags: MessageFlags.Ephemeral });
    }

    const reason = interaction.fields.getTextInputValue('reason').trim();
    if (!reason) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-rev-block-reason-req'),
            flags: MessageFlags.Ephemeral
        });
    }
    if (reason.length > 1000) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-field-too-long', { field: localize('staff-management-system', 'general-rsn'), max: 1000 }),
            flags: MessageFlags.Ephemeral
        });
    }

    const canUpdate = typeof interaction.deferUpdate === 'function' && Boolean(interaction.message);
    if (canUpdate) await interaction.deferUpdate();

    const targetMember = interaction.guild ? await fetchMember(interaction.guild, targetUserId) : null;
    if (targetMember && !interaction.member?.permissions?.has?.('Administrator') && interaction.user.id !== interaction.guild?.ownerId) {
        const actorPos = interaction.member?.roles?.highest?.position;
        const targetPos = targetMember.roles?.highest?.position;
        if (typeof actorPos === 'number' && typeof targetPos === 'number' && targetPos >= actorPos) {
            const msg = { content: localize('staff-management-system', 'err-rev-block-hier'), flags: MessageFlags.Ephemeral };
            return canUpdate ? interaction.followUp(msg) : interaction.reply(msg);
        }
    }

    const arCheck = await checkAndRecordAntiRaid(client, {
        interaction,
        action: 'REVIEW_BLOCK',
        targetId: targetUserId,
        summary: `Blocked <@${targetUserId}> from submitting reviews`
    });
    if (!arCheck.allowed) {
        const msg = { content: arCheck.message, flags: MessageFlags.Ephemeral };
        return canUpdate ? interaction.followUp(msg) : interaction.reply(msg);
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

    const targetUser = await fetchUser(client, targetUserId);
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
    const config = getConfig(client, 'reviews') || {};
    if (!config.enableReviews) {
        return interaction.reply({ content: localize('staff-management-system', 'err-feat-disabled', { feature: 'Reviews' }), flags: MessageFlags.Ephemeral });
    }
    const generalConfig = getConfig(client, 'configuration');
    if (!checkStaffPermissions(interaction.member, generalConfig, 'supervisor')) {
        return interaction.reply({
            content: localize('staff-management-system', 'err-gen-no-perm'),
            flags: MessageFlags.Ephemeral
        });
    }
    if (targetUserId === interaction.user.id && interaction.user.id !== interaction.guild?.ownerId) {
        return interaction.reply({ content: localize('staff-management-system', 'err-rev-self-block'), flags: MessageFlags.Ephemeral });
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

    const targetUser = await fetchUser(client, targetUserId);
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

    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const limit = 8;
    const offset = (safePage - 1) * limit;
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

    if (rows.length > 0) {
        const items = rows.map(r => {
            const raw = String(r.comment || '');
            const comment = raw.length > 180 ? `${raw.slice(0, 177)}...` : raw;
            return `**#${r.id} • ${'⭐'.repeat(r.stars)}** ${localize('staff-management-system', 'label-by')} <@${r.authorId}>${r.messageUrl
                ? ` • [Jump](${r.messageUrl})`
                : ''}\n"${comment}"`;
        });
        embed.addFields(chunkFieldLines(localize('staff-management-system', 'label-hist'), items, '\n\n'));
    } else {
        embed.addFields({
            name: localize('staff-management-system', 'label-hist'),
            value: localize('staff-management-system', 'p-no-hist')
        });
    }

    const row = buildPaginationRow(
        `staff-mgmt_rev-page_${targetUser.id}_${safePage - 1}`,
        'page_count_disabled',
        `staff-mgmt_rev-page_${targetUser.id}_${safePage + 1}`,
        safePage,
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
