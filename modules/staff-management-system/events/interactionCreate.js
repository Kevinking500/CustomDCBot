const {
    getConfig,
    checkStaffPermissions,
    applyFooter,
    canViewRecordsOf,
    formatFriendlyDiscordError,
    fetchUser,
    getConfirmModalStrings
} = require('../core/localHelpers');
const {
    generateReviewHistoryResponse,
    handleReviewThanksButton,
    handleReviewThanksSubmit,
    handleReviewDmOffButton,
    handleReviewBlockButton,
    handleReviewBlockSubmit,
    handleReviewUnblockButton
} = require('../core/reviews');
const { handleProfileSelect } = require('../core/profiles');
const {
    generatePromotionHistoryResponse,
    handlePromotionApproveButton,
    handlePromotionDenyButton,
    handlePromotionDenySubmit
} = require('../core/promotions');
const { generateInfractionHistoryResponse } = require('../core/infractions');
const {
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
    setDeletionCooldown,
    generatePanelSubpage
} = require('../core/panels');
const {
    handleStatusEnd,
    handleStatusEndSubmit,
    handleStatusExtend,
    handleStatusExtendSubmit,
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
} = require('../core/staffStatus');
const { dateToDiscordTimestamp } = require('../../../src/functions/helpers');
const { localize } = require('../../../src/functions/localize');
const { buttonHandlers: dutyHandlers } = require('../core/duty');
const {
    handleActivityCheckRespondButton,
    handleViewRespondentsButton,
    handleToggleReminderButton,
    handleAcAnalysisButton
} = require('../core/activityChecks');
const {
    rejectIfQuarantined,
    isSelfVoidBlocked,
    isExemptUser,
    checkAndRecordAntiRaid,
    handleAntiRaidAlertUnquarantineButton,
    handleAntiRaidAlertUnlockButton
} = require('../core/antiRaid');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType, EmbedBuilder, MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');

const activeDeletions = new Set();

/**
 * Rejects (ephemeral) when the invoker is neither a supervisor nor the record owner
 * @param {Object} client Client
 * @param {Object} interaction Interaction
 * @param {string} targetId User whose records are shown
 * @returns {Promise<boolean>} true when the interaction was rejected
 */
async function rejectUnlessMayView(client, interaction, targetId) {
    if (canViewRecordsOf(interaction, { id: targetId }, client)) return false;
    await interaction.reply({
        content: localize('staff-management-system', 'err-gen-no-perm'),
        flags: MessageFlags.Ephemeral
    });
    return true;
}

module.exports.run = async (client, interaction) => {
    if (!client.botReadyAt) return;
    if (!interaction.customId || (!interaction.customId.startsWith('staff-mgmt_') && !interaction.customId.startsWith('duty-mgmt_'))) return;

    // Anti-raid module-wide quarantine check (server owner bypasses as break-glass)
    if (await rejectIfQuarantined(client, interaction)) return;

    // DM-safe handlers (EOS detailed report, auto-end check-in, review DM opt-out)
    if (
        interaction.customId.startsWith('duty-mgmt_eos_') ||
        interaction.customId.startsWith('duty-mgmt_checkin_') ||
        interaction.customId.startsWith('staff-mgmt_rev-dm-off_')
    ) {
        if (interaction.guild && interaction.guild.id !== client.guildID) return;
        try {
            const dmParts = interaction.customId.split('_');
            if (dmParts[1] === 'eos') return await dutyHandlers.handleShiftEosReportButton(client, interaction, dmParts[2]);
            if (dmParts[1] === 'checkin') return await dutyHandlers.handleShiftCheckinButton(client, interaction, dmParts[2]);
            if (dmParts[1] === 'rev-dm-off') return await handleReviewDmOffButton(client, interaction, dmParts[2]);
        } catch (e) {
            client.logger.error(localize('staff-management-system', 'log-int-error', { error: e.stack }));
            if (!interaction.replied && !interaction.deferred) {
                try {
                    await interaction.reply({
                        content: formatFriendlyDiscordError(e),
                        flags: MessageFlags.Ephemeral
                    });
                } catch {}
            } else {
                try {
                    await interaction.followUp({
                        content: formatFriendlyDiscordError(e),
                        flags: MessageFlags.Ephemeral
                    });
                } catch {}
            }
        }
        return;
    }

    if (!interaction.guild || interaction.guild.id !== client.guildID) return;

    try {
        const parts = interaction.customId.split('_');
        const action = parts[1];

        // ----- USER context-menu submits (Issue Infraction / Promote User / Submit Review) -----
        if (action === 'ctx-infract' && interaction.isModalSubmit()) {
            return require('../context-actions').handleInfractionModal(client, interaction, parts[2]);
        }
        if (action === 'ctx-promote' && interaction.isRoleSelectMenu()) {
            return require('../context-actions').handlePromoteSelect(client, interaction, parts[2]);
        }
        if (action === 'ctx-review' && interaction.isModalSubmit()) {
            return require('../context-actions').handleReviewModal(client, interaction, parts[2]);
        }

        // ----- Duty manage handlers -----
        if (interaction.customId.startsWith('duty-mgmt_')) {
            const dutyAction = parts[1];

            if (interaction.isStringSelectMenu() && dutyAction === 'dropdown') {
                await interaction.deferUpdate();
                return await dutyHandlers.handleDutyDropdown(client, interaction, parts[2], interaction.values[0]);
            }
            if (interaction.isStringSelectMenu() && dutyAction === 'panel-starttype') {
                await interaction.deferUpdate();
                return await dutyHandlers.handlePanelStartTypeSelect(client, interaction);
            }
            if (interaction.isStringSelectMenu() && dutyAction === 'srv-transfer-select') {
                await interaction.deferUpdate();
                return await dutyHandlers.handleServerTransferSelect(client, interaction);
            }
            if (interaction.isStringSelectMenu() && dutyAction === 'srv-recover-select') {
                await interaction.deferUpdate();
                return await dutyHandlers.handleServerRecoverSelect(client, interaction);
            }
            if (interaction.isStringSelectMenu() && dutyAction === 'admin-select') {
                return await dutyHandlers.handleDutyAdminSelect(client, interaction);
            }
            if (interaction.isStringSelectMenu() && dutyAction === 'srv-select') {
                return await dutyHandlers.handleServerSelect(client, interaction);
            }

            if ([
                'start', 'break', 'end', 'hist', 'lb',
                'admin-forceend', 'admin-voidactive',
                'srv-cancel', 'srv-forceoff', 'srv-forceoff-confirm',
                'srv-transfer', 'srv-transfer-confirm',
                'srv-recover', 'srv-recover-confirm'
            ].includes(dutyAction)) {
                await interaction.deferUpdate();
            }
            if (['panel-on', 'panel-break', 'panel-off', 'panel-my'].includes(dutyAction)) {
                await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            }

            if (dutyAction === 'start')                   return await dutyHandlers.handleDutyStartButton(client, interaction);
            if (dutyAction === 'break')                   return await dutyHandlers.handleDutyBreakButton(client, interaction);
            if (dutyAction === 'end')                     return await dutyHandlers.handleDutyEndButton(client, interaction);
            if (dutyAction === 'hist')                    return await dutyHandlers.handleDutyHistPageButton(client, interaction);
            if (dutyAction === 'lb')                      return await dutyHandlers.handleDutyLbPageButton(client, interaction);
            if (dutyAction === 'admin-forceend')          return await dutyHandlers.handleDutyAdminForceEnd(client, interaction);
            if (dutyAction === 'admin-voidactive')        return await dutyHandlers.handleDutyAdminVoidActive(client, interaction);
            if (dutyAction === 'admin-voidall')           return await dutyHandlers.handleDutyAdminVoidAll(client, interaction);
            if (dutyAction === 'admin-voidall-submit')    return await dutyHandlers.handleDutyAdminVoidAllSubmit(client, interaction);
            if (dutyAction === 'admin-addtime')           return await dutyHandlers.handleDutyAdminAddTimeButton(client, interaction);
            if (dutyAction === 'admin-addtime-submit')    return await dutyHandlers.handleDutyAdminAddTimeSubmit(client, interaction);
            if (dutyAction === 'admin-removetime')        return await dutyHandlers.handleDutyAdminRemoveTimeButton(client, interaction);
            if (dutyAction === 'admin-removetime-submit') return await dutyHandlers.handleDutyAdminRemoveTimeSubmit(client, interaction);
            if (dutyAction === 'panel-on')                return await dutyHandlers.handlePanelOnDutyButton(client, interaction);
            if (dutyAction === 'panel-break')             return await dutyHandlers.handlePanelBreakButton(client, interaction);
            if (dutyAction === 'panel-off')               return await dutyHandlers.handlePanelOffDutyButton(client, interaction);
            if (dutyAction === 'panel-my')                return await dutyHandlers.handlePanelMyButton(client, interaction);
            if (dutyAction === 'srv-cancel')              return await dutyHandlers.handleServerCancel(client, interaction);
            if (dutyAction === 'srv-forceoff')            return await dutyHandlers.handleServerForceOffConfirm(client, interaction);
            if (dutyAction === 'srv-forceoff-confirm')    return await dutyHandlers.handleServerForceOffExecute(client, interaction);
            if (dutyAction === 'srv-transfer')            return await dutyHandlers.handleServerTransferStart(client, interaction);
            if (dutyAction === 'srv-transfer-confirm')    return await dutyHandlers.handleServerTransferExecute(client, interaction);
            if (dutyAction === 'srv-voidall')             return await dutyHandlers.handleServerVoidAllModal(client, interaction);
            if (dutyAction === 'srv-voidall-submit')      return await dutyHandlers.handleServerVoidAllSubmit(client, interaction);
            if (dutyAction === 'srv-wipe')                return await dutyHandlers.handleServerWipeModal(client, interaction);
            if (dutyAction === 'srv-wipe-submit')         return await dutyHandlers.handleServerWipeSubmit(client, interaction);
            if (dutyAction === 'srv-recover')             return await dutyHandlers.handleServerRecoverConfirm(client, interaction);
            if (dutyAction === 'srv-recover-select')      return await dutyHandlers.handleServerRecoverSelect(client, interaction);
            if (dutyAction === 'srv-recover-confirm')     return await dutyHandlers.handleServerRecoverExecute(client, interaction);
            return;
        }

        // ----- Review history pagination -----
        if (action === 'rev-page') {
            if (await rejectUnlessMayView(client, interaction, parts[2])) return;
            await interaction.deferUpdate();
            const targetUser = await fetchUser(client, parts[2]);
            if (!targetUser) return interaction.followUp({
                content: localize('staff-management-system', 'err-gen-no-user'),
                flags: MessageFlags.Ephemeral
            });

            const payload = await generateReviewHistoryResponse(client, targetUser, Math.max(1, parseInt(parts[3], 10) || 1));
            if (payload.content) return interaction.followUp({ ...payload, flags: MessageFlags.Ephemeral });
            return interaction.editReply(payload);
        }

        // ----- LOA/RA handlers -----
        const loaActions = ['loa-end', 'loa-end-submit', 'loa-extend', 'loa-extend-submit', 'loa-hist'];
        const raActions  = ['ra-end',  'ra-end-submit',  'ra-extend',  'ra-extend-submit',  'ra-hist'];

        if (loaActions.includes(action) || raActions.includes(action)) {
            const type = action.startsWith('loa-') ? 'LOA' : 'RA';
            const base = action.replace(/^(loa|ra)-/, '');

            if (base === 'end')           return handleStatusEnd(interaction, type);
            if (base === 'end-submit')    return handleStatusEndSubmit(client, interaction, type);
            if (base === 'extend')        return handleStatusExtend(interaction, type);
            if (base === 'extend-submit') return handleStatusExtendSubmit(client, interaction, type);
            if (base === 'hist') {
                if (await rejectUnlessMayView(client, interaction, parts[2])) return;
                return handleStatusHistPage(client, interaction, type);
            }
        }

        // ----- Promotion history pagination -----
        if (action === 'prom-hist') {
            if (await rejectUnlessMayView(client, interaction, parts[2])) return;
            await interaction.deferUpdate();
            const targetUser = await fetchUser(client, parts[2]);
            if (!targetUser) return interaction.followUp({
                content: localize('staff-management-system', 'err-gen-no-user'),
                flags: MessageFlags.Ephemeral
            });

            const payload = await generatePromotionHistoryResponse(client, targetUser, Math.max(1, parseInt(parts[3], 10) || 1));
            if (payload.content) return interaction.followUp({ ...payload, flags: MessageFlags.Ephemeral });
            return interaction.editReply(payload);
        }

        // ----- Infraction history pagination -----
        if (action === 'inf-hist') {
            if (await rejectUnlessMayView(client, interaction, parts[2])) return;
            await interaction.deferUpdate();
            const targetUser = await fetchUser(client, parts[2]);
            if (!targetUser) return interaction.followUp({
                content: localize('staff-management-system', 'err-gen-no-user'),
                flags: MessageFlags.Ephemeral
            });

            const payload = await generateInfractionHistoryResponse(client, targetUser, Math.max(1, parseInt(parts[3], 10) || 1));
            if (payload.content) return interaction.followUp({ ...payload, flags: MessageFlags.Ephemeral });
            return interaction.editReply(payload);
        }

        // ----- User panel dropdown -----
        if (interaction.customId.startsWith('staff-mgmt_panel-menu_')) {
            const targetId = interaction.customId.split('_')[2];
            if (await rejectUnlessMayView(client, interaction, targetId)) return;
            const selection = interaction.values[0];
            if (selection === 'deletion' && !checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'management')) {
                return interaction.reply({
                    content: localize('staff-management-system', 'del-no-perm'),
                    flags: MessageFlags.Ephemeral
                });
            }
            await interaction.deferUpdate();
            const targetUser = await fetchUser(client, targetId);
            if (!targetUser) return interaction.followUp({
                content: localize('staff-management-system', 'err-gen-no-user'),
                flags: MessageFlags.Ephemeral
            });

            let payload;
            if (selection === 'overview') payload = await generateUserPanel(client, targetUser);
            else if (selection === 'infractions') payload = await generatePanelInfractions(client, targetUser, 1);
            else if (selection === 'promotions') payload = await generatePanelPromotions(client, targetUser, 1);
            else if (selection === 'reviews') payload = await generatePanelReviews(client, targetUser, 1);
            else if (selection === 'status') payload = await generatePanelStatus(client, targetUser, 1);
            else if (selection === 'activity') payload = await generatePanelActivity(client, targetUser, 1);
            else if (selection === 'shifts') payload = await generatePanelShifts(client, targetUser);
            else if (selection === 'deletion') payload = await generatePanelDeletion(client, targetUser);

            if (!payload) {
                return interaction.followUp({
                    content: localize('staff-management-system', 'err-gen-no-perm'),
                    flags: MessageFlags.Ephemeral
                });
            }
            return interaction.editReply(payload);
        }

        // ----- User panel deletion dropdown -----
        if (interaction.customId.startsWith('staff-mgmt_delete-menu_')) {
            const targetId = interaction.customId.split('_')[2];
            const selection = interaction.values[0];

            if (selection === 'back') {
                if (await rejectUnlessMayView(client, interaction, targetId)) return;
                await interaction.deferUpdate();
                const targetUser = await fetchUser(client, targetId);
                if (!targetUser) return interaction.followUp({
                    content: localize('staff-management-system', 'err-gen-no-user'),
                    flags: MessageFlags.Ephemeral
                });

                const payload = await generateUserPanel(client, targetUser);
                return interaction.editReply(payload);
            }

            if (!checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'management')) {
                return interaction.reply({
                    content: localize('staff-management-system', 'del-no-perm'),
                    flags: MessageFlags.Ephemeral
                });
            }

            if (['del_infractions', 'del_all'].includes(selection)) {
                if (targetId === interaction.user.id && isSelfVoidBlocked(client) && !isExemptUser(client, interaction.guild, interaction.user.id)) {
                    return interaction.reply({
                        content: localize('staff-management-system', 'err-ar-self-del-inf'),
                        flags: MessageFlags.Ephemeral
                    });
                }
                if (await isUserSuspended(client, targetId)) {
                    return interaction.reply({
                        content: localize('staff-management-system', 'err-del-suspended'),
                        flags: MessageFlags.Ephemeral
                    });
                }
            }

            const activeCooldown = await getDeletionCooldown(client, targetId, selection);
            if (activeCooldown) {
                return interaction.reply({
                    content: localize('staff-management-system', 'err-del-cooldown', {
                        time: dateToDiscordTimestamp(activeCooldown, 'R')
                    }),
                    flags: MessageFlags.Ephemeral
                });
            }

            const { phrase: confirmPhrase, label: delModalLabel } = getConfirmModalStrings();
            const modal = new ModalBuilder()
                .setCustomId(`staff-mgmt_del-confirm_${targetId}_${selection}`)
                .setTitle(localize('staff-management-system', 'mod-del-title'));
            modal.addComponents(
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('confirm')
                        .setLabel(delModalLabel)
                        .setStyle(TextInputStyle.Paragraph)
                        .setPlaceholder(confirmPhrase)
                        .setRequired(true)
                )
            );
            return interaction.showModal(modal);
        }

        // ----- Data deletion modal submission -----
        if (interaction.isModalSubmit() && interaction.customId.startsWith('staff-mgmt_del-confirm_')) {
            await interaction.deferReply({flags: MessageFlags.Ephemeral});
            const configuration = getConfig(client, 'configuration');

            if (!checkStaffPermissions(interaction.member, configuration, 'management')) {
                return interaction.editReply({
                    content: localize('staff-management-system', 'del-no-perm')
                });
            }

            const targetId = parts[2];
            const selection = parts.slice(3).join('_');

            const { phrase: confirmPhrase } = getConfirmModalStrings();
            if (interaction.fields.getTextInputValue('confirm').trim() !== confirmPhrase) {
                return interaction.editReply({
                    content: localize('staff-management-system', 'err-conf-fail')
                });
            }

            if (['del_infractions', 'del_all'].includes(selection)) {
                if (targetId === interaction.user.id && isSelfVoidBlocked(client) && !isExemptUser(client, interaction.guild, interaction.user.id)) {
                    return interaction.editReply({
                        content: localize('staff-management-system', 'err-ar-self-del-inf')
                    });
                }
                if (await isUserSuspended(client, targetId)) {
                    return interaction.editReply({
                        content: localize('staff-management-system', 'err-del-suspended')
                    });
                }
            }

            const activeCooldown = await getDeletionCooldown(client, targetId, selection);
            if (activeCooldown) {
                return interaction.editReply({
                    content: localize('staff-management-system', 'err-del-cooldown', {
                        time: dateToDiscordTimestamp(activeCooldown, 'R')
                    })
                });
            }

            if (selection === 'del_all') {
                const embed = applyFooter(client, new EmbedBuilder()
                    .setTitle(localize('staff-management-system', 'del-all-title'))
                    .setDescription(localize('staff-management-system', 'del-all-desc'))
                    .setColor('DarkRed')
                );

                const row = new ActionRowBuilder()
                .addComponents(
                    new ButtonBuilder()
                    .setCustomId(`staff-mgmt_del-all-confirm_${targetId}`)
                    .setLabel(localize('staff-management-system', 'btn-conf-del'))
                    .setStyle(ButtonStyle.Danger),
                    new ButtonBuilder()
                    .setCustomId(`staff-mgmt_del-all-cancel_${targetId}`)
                    .setLabel(localize('staff-management-system', 'btn-cancel'))
                    .setStyle(ButtonStyle.Secondary)
                );

                await interaction.editReply({
                    embeds: [embed.toJSON()],
                    components: [row.toJSON()]
                });

                const reply = await interaction.fetchReply();
                const collector = reply.createMessageComponentCollector({
                    componentType: ComponentType.Button,
                    time: 30000,
                    max: 1,
                    filter: (btnInt) => btnInt.user.id === interaction.user.id
                });

                collector.on('collect', async (btnInt) => {
                    try {
                        if (btnInt._smsQuarantined || await rejectIfQuarantined(client, btnInt)) return;
                        const latestConfig = getConfig(client, 'configuration');
                        if (!checkStaffPermissions(btnInt.member, latestConfig, 'management')) {
                            return btnInt.reply({
                                content: localize('staff-management-system', 'del-no-perm'),
                                flags: MessageFlags.Ephemeral
                            });
                        }

                        if (btnInt.customId.includes('cancel')) {
                            await btnInt.update({
                                content: localize('staff-management-system', 'succ-del-canc'),
                                embeds: [],
                                components: []
                            });
                            return;
                        }

                        if (btnInt.customId.includes('confirm')) {
                            if (activeDeletions.has(targetId)) {
                                return btnInt.update({
                                    content: localize('staff-management-system', 'err-del-cooldown', {
                                        time: dateToDiscordTimestamp(new Date(Date.now() + 10000), 'R')
                                    }),
                                    embeds: [],
                                    components: []
                                });
                            }
                            activeDeletions.add(targetId);
                            try {
                                if (targetId === btnInt.user.id && isSelfVoidBlocked(client) && !isExemptUser(client, btnInt.guild, btnInt.user.id)) {
                                    return btnInt.update({
                                        content: localize('staff-management-system', 'err-ar-self-del-inf'),
                                        embeds: [],
                                        components: []
                                    });
                                }
                                if (await isUserSuspended(client, targetId)) {
                                    return btnInt.update({
                                        content: localize('staff-management-system', 'err-del-suspended'),
                                        embeds: [],
                                        components: []
                                    });
                                }
                                const btnCooldown = await getDeletionCooldown(client, targetId, 'del_all');
                                if (btnCooldown) {
                                    return btnInt.update({
                                        content: localize('staff-management-system', 'err-del-cooldown', {
                                            time: dateToDiscordTimestamp(btnCooldown, 'R')
                                        }),
                                        embeds: [],
                                        components: []
                                    });
                                }

                                const arCheck = await checkAndRecordAntiRaid(client, {
                                    interaction: btnInt,
                                    action: 'DATA_DELETION',
                                    targetId,
                                    summary: `Deleted all data (del_all) for <@${targetId}>`
                                });
                                if (!arCheck.allowed) {
                                    return btnInt.update({
                                        content: arCheck.message,
                                        embeds: [],
                                        components: []
                                    });
                                }

                                await executeDataDeletion(client, targetId, 'del_all');
                                await setDeletionCooldown(client, targetId, 'del_all');

                                client.logger.info(localize('staff-management-system', 'log-del-all', {
                                    target: targetId,
                                    admin: btnInt.user.id
                                }));

                                await btnInt.update({
                                    content: localize('staff-management-system', 'succ-del-all'),
                                    embeds: [],
                                    components: []
                                });
                            } finally {
                                activeDeletions.delete(targetId);
                            }
                        }
                    } catch (err) {
                        const content = err?.code === 'USER_SUSPENDED'
                            ? localize('staff-management-system', 'err-del-suspended')
                            : formatFriendlyDiscordError(err);
                        if (err?.code !== 'USER_SUSPENDED') {
                            client.logger?.error?.(localize('staff-management-system', 'log-int-error', { error: err.stack || err.message }));
                        }
                        if (!btnInt.replied && !btnInt.deferred) {
                            await btnInt.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
                        } else {
                            await btnInt.followUp({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
                        }
                    }
                });

                collector.on('end', async (_collected, reason) => {
                    if (reason === 'time') {
                        await interaction.editReply({
                            content: localize('staff-management-system', 'err-del-time'),
                            embeds: [],
                            components: []
                        }).catch(()=>{});
                    }
                });
                return;
            }

            if (activeDeletions.has(targetId)) {
                return interaction.editReply({
                    content: localize('staff-management-system', 'err-del-cooldown', {
                        time: dateToDiscordTimestamp(new Date(Date.now() + 10000), 'R')
                    })
                });
            }
            activeDeletions.add(targetId);
            try {
                const arCheck = await checkAndRecordAntiRaid(client, {
                    interaction,
                    action: 'DATA_DELETION',
                    targetId,
                    summary: `Deleted ${selection} data for <@${targetId}>`
                });
                if (!arCheck.allowed) {
                    return interaction.editReply({ content: arCheck.message });
                }

                await executeDataDeletion(client, targetId, selection);
                await setDeletionCooldown(client, targetId, selection);
                client.logger.info(localize('staff-management-system', 'log-del-type', {
                    type: selection,
                    target: targetId,
                    admin: interaction.user.id
                }));

                return interaction.editReply({
                    content: localize('staff-management-system', 'succ-del-tgt')
                });
            } catch (err) {
                if (err?.code === 'USER_SUSPENDED') {
                    return interaction.editReply({ content: localize('staff-management-system', 'err-del-suspended') });
                }
                throw err;
            } finally {
                activeDeletions.delete(targetId);
            }
        }

        // ----- User panel buttons -----
        if (interaction.customId.startsWith('staff-mgmt_panel-')) {
            const targetId = parts[2];
            const page = Math.max(1, parseInt(parts[3], 10) || 1);
            if (await rejectUnlessMayView(client, interaction, targetId)) return;
            await interaction.deferUpdate();

            const targetUser = await fetchUser(client, targetId);
            if (!targetUser) return interaction.followUp({
                content: localize('staff-management-system', 'err-gen-no-user'),
                flags: MessageFlags.Ephemeral
            });

            const typeMap = {
                'inf': 'infractions',
                'prom': 'promotions',
                'rev': 'reviews',
                'stat': 'status',
                'act': 'activity'
            };
            const fullType = typeMap[parts[1].split('-')[1]];

            if (fullType) {
                const payload = await generatePanelSubpage(client, targetUser, fullType, page);
                if (payload) return interaction.editReply(payload);
            }
        }

        // ----- Status buttons & modals -----
        if (action === 'approve') return handleStatusApproveButton(client, interaction, parts[2]);
        if (action === 'deny') return handleStatusDenyButton(client, interaction, parts[2]);
        if (interaction.isModalSubmit() && action === 'loa-deny') return handleStatusDenySubmit(client, interaction, parts[2]);

        if (action === 'req-cancel') return handleRequestCancel(client, interaction);
        if (action === 'req-ext') return handleUserExtendButton(client, interaction);
        if (interaction.isModalSubmit() && action === 'req-ext-submit') return handleUserExtendSubmit(client, interaction);

        if (action === 'ext-appr') return handleExtensionApprove(client, interaction);
        if (action === 'ext-deny') return handleExtensionDenyButton(client, interaction);
        if (interaction.isModalSubmit() && action === 'ext-deny-submit') return handleExtensionDenySubmit(client, interaction);

        if (action === 'board-req') return handleBoardRequestButton(client, interaction);
        if (interaction.isModalSubmit() && action === 'board-req-submit') return handleBoardRequestSubmit(client, interaction);
        if (action === 'board-view') return handleBoardViewButton(client, interaction);

        // ----- Profile edit submission & dropdown -----
        if (interaction.isStringSelectMenu() && action === 'prof-select') {
            return handleProfileSelect(client, interaction, parts[2]);
        }
        if (interaction.isModalSubmit() && action === 'profile-edit') {
            const profConfig = getConfig(client, 'profiles');
            if (!profConfig?.enableProfiles) {
                return interaction.reply({
                    content: localize('staff-management-system', 'err-prof-dis'),
                    flags: MessageFlags.Ephemeral
                });
            }
            if (profConfig.onlyAllowStaffProfile !== false && !checkStaffPermissions(interaction.member, getConfig(client, 'configuration'), 'staff')) {
                return interaction.reply({
                    content: localize('staff-management-system', 'err-prof-perm'),
                    flags: MessageFlags.Ephemeral
                });
            }

            const nickname = (interaction.fields.getTextInputValue('nickname') || '').trim();
            const intro = (interaction.fields.getTextInputValue('intro') || '').trim();
            if (nickname.length > 64) {
                return interaction.reply({
                    content: localize('staff-management-system', 'err-field-too-long', { field: 'Nickname', max: 64 }),
                    flags: MessageFlags.Ephemeral
                });
            }
            if (intro.length > 1000) {
                return interaction.reply({
                    content: localize('staff-management-system', 'err-field-too-long', { field: 'Intro', max: 1000 }),
                    flags: MessageFlags.Ephemeral
                });
            }

            const Profile = client.models['staff-management-system']['StaffProfile'];
            await Profile.upsert({
                userId: interaction.user.id,
                customNickname: nickname || null,
                customIntro: intro || null
            });
            return interaction.reply({
                content: localize('staff-management-system', 'succ-prof-upd'),
                flags: MessageFlags.Ephemeral
            });
        }

        // ----- Review actions (Say thanks & blocklist) -----
        if (action === 'rev-thanks') return handleReviewThanksButton(client, interaction, parts[2]);
        if (interaction.isModalSubmit() && action === 'rev-thanks-submit') return handleReviewThanksSubmit(client, interaction, parts[2]);
        if (action === 'rev-block') return handleReviewBlockButton(client, interaction, parts[2]);
        if (interaction.isModalSubmit() && action === 'rev-block-submit') return handleReviewBlockSubmit(client, interaction, parts[2]);
        if (action === 'rev-unblock') return handleReviewUnblockButton(client, interaction, parts[2]);

        // ----- Promotion approval actions -----
        if (action === 'prom-appr') return handlePromotionApproveButton(client, interaction, parts[2]);
        if (action === 'prom-deny') return handlePromotionDenyButton(client, interaction, parts[2]);
        if (interaction.isModalSubmit() && action === 'prom-deny-submit') return handlePromotionDenySubmit(client, interaction, parts[2]);

        // ----- Anti-raid alert buttons -----
        if (action === 'ar-unq') return handleAntiRaidAlertUnquarantineButton(client, interaction, parts[2]);
        if (action === 'ar-unl') return handleAntiRaidAlertUnlockButton(client, interaction, parts[2], parts[3], parts[4]);

        // ----- Activity checks buttons -----
        if (action === 'ac-respond') {
            return handleActivityCheckRespondButton(client, interaction, parts[2]);
        }
        if (action === 'ac-respondents') {
            return handleViewRespondentsButton(client, interaction, parts[2]);
        }
        if (action === 'ac-toggle-rem') {
            return handleToggleReminderButton(client, interaction, parts[2]);
        }
        if (action === 'ac-analysis') {
            return handleAcAnalysisButton(client, interaction, parts[2]);
        }

    } catch (e) {
        client.logger.error(localize('staff-management-system', 'log-int-error', { error: e.stack }));
        if (!interaction.replied && !interaction.deferred) {
            try {
                await interaction.reply({
                    content: formatFriendlyDiscordError(e),
                    flags: MessageFlags.Ephemeral
            }); } catch {}
        } else {
            try {
                await interaction.followUp({
                    content: formatFriendlyDiscordError(e),
                    flags: MessageFlags.Ephemeral
            }); } catch {}
        }
    }
};