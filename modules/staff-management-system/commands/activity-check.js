const { MessageFlags } = require('discord.js');
const { localize } = require('../../../src/functions/localize');
const {
    handleActivityCheckStart,
    handleActivityCheckView,
    handleActivityCheckEnd
} = require('../core/activityChecks');
const { rejectIfQuarantined } = require('../core/antiRaid');

module.exports.beforeSubcommand = async function (interaction) {
    if (await rejectIfQuarantined(interaction.client, interaction)) return;
    if (!interaction.replied && !interaction.deferred) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }
};

module.exports.subcommands = {
    'start': async function (interaction) {
        if (interaction._smsQuarantined) return;
        await handleActivityCheckStart(interaction.client, interaction);
    },
    'view': async function (interaction) {
        if (interaction._smsQuarantined) return;
        const acId = interaction.options.getInteger('activity-check-id');
        await handleActivityCheckView(interaction.client, interaction, acId);
    },
    'end': async function (interaction) {
        if (interaction._smsQuarantined) return;
        await handleActivityCheckEnd(interaction.client, interaction);
    }
};

module.exports.config = {
    name: 'activity-check',
    description: localize('staff-management-system', 'cmd-desc-ac'),
    usage: '/activity-check',
    type: 'slash',
    disabled: function (client) {
        return !client.configurations['staff-management-system']['activity-checks']?.enableActivityChecks;
    },
    options: [
        {
            type: 'SUB_COMMAND',
            name: 'start',
            description: localize('staff-management-system', 'cmd-desc-ac-start'),
            options: [
                {
                    type: 'CHANNEL',
                    name: 'channel',
                    description: localize('staff-management-system', 'cmd-desc-ac-start-channel'),
                    required: false,
                    channelTypes: [0, 5]
                }
            ]
        },
        {
            type: 'SUB_COMMAND',
            name: 'view',
            description: localize('staff-management-system', 'cmd-desc-ac-view'),
            options: [
                {
                    type: 'INTEGER',
                    name: 'activity-check-id',
                    description: localize('staff-management-system', 'cmd-desc-ac-view-id'),
                    required: false
                }
            ]
        },
        {
            type: 'SUB_COMMAND',
            name: 'end',
            description: localize('staff-management-system', 'cmd-desc-ac-end')
        }
    ]
};
