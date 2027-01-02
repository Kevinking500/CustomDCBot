const { MessageFlags } = require('discord.js');
const { localize } = require('../../../src/functions/localize');
const { canViewRecordsOf } = require('../core/localHelpers');
const {
    issueInfraction,
    getInfractionHistory,
    issueSuspension,
    voidInfraction
} = require('../core/infractions');
const {
    promoteUser,
    getPromotionHistory
} = require('../core/promotions');
const {
    submitReview,
    getReviewHistory,
    deleteReview,
    handleReviewBlocklistCommand
} = require('../core/reviews');
const { generateUserPanel } = require('../core/panels');
const {
    handleProfileView,
    handleProfileAdminWipe
} = require('../core/profiles');
const {
    ANTI_RAID_ACTIONS,
    ACTION_LABELS,
    rejectIfQuarantined,
    handleAntiRaidStatus,
    handleAntiRaidQuarantine,
    handleAntiRaidUnquarantine,
    handleAntiRaidUnlock
} = require('../core/antiRaid');

module.exports.handleProfileView = handleProfileView;

module.exports.autoComplete = {
    'infraction': {
        'issue': {
            'type': async function (interaction) {
                if (await rejectIfQuarantined(interaction.client, interaction)) return;
                const config = interaction.client.configurations['staff-management-system']['infractions'] || {};
                const types = config.infractionTypes && config.infractionTypes.length > 0
                    ? config.infractionTypes
                    : ['Warning', 'Strike'];

                const focusedValue = interaction.options.getFocused() || '';
                const filtered = types.filter(choice => choice.toLowerCase().startsWith(focusedValue.toLowerCase()));
                await interaction.respond(filtered.slice(0, 25).map(choice => ({ name: choice, value: choice })));
            }
        }
    }
};

module.exports.beforeSubcommand = async function (interaction) {
    await rejectIfQuarantined(interaction.client, interaction);
};

module.exports.subcommands = {
    'panel': async (i) => {
        if (i._smsQuarantined || await rejectIfQuarantined(i.client, i)) return;
        const user = i.options.getUser('user');
        if (!canViewRecordsOf(i, user)) return i.reply({
            content: localize('staff-management-system', 'err-gen-no-perm'),
            flags: MessageFlags.Ephemeral
        });
        const payload = await generateUserPanel(i.client, user);
        await i.reply({
            ...payload,
            flags: MessageFlags.Ephemeral
        });
    },
    'infraction': {
        'issue': async (i) => {
            if (i._smsQuarantined || await rejectIfQuarantined(i.client, i)) return;
            const user = i.options.getMember('user');
            const type = i.options.getString('type');
            const reason = i.options.getString('reason');
            const expiry = i.options.getString('expiry');
            await issueInfraction(i.client, i, user, type, reason, expiry);
        },
        'suspend': async (i) => {
            if (i._smsQuarantined || await rejectIfQuarantined(i.client, i)) return;
            const user = i.options.getMember('user');
            const duration = i.options.getString('duration');
            const reason = i.options.getString('reason');
            await issueSuspension(i.client, i, user, duration, reason);
        },
        'history': async (i) => {
            if (i._smsQuarantined || await rejectIfQuarantined(i.client, i)) return;
            const user = i.options.getUser('user');
            if (!canViewRecordsOf(i, user)) return i.reply({
                content: localize('staff-management-system', 'err-gen-no-perm'),
                flags: MessageFlags.Ephemeral
            });
            await getInfractionHistory(i.client, i, user);
        },
        'void': async (i) => {
            if (i._smsQuarantined || await rejectIfQuarantined(i.client, i)) return;
            const caseId = i.options.getString('reference');
            await voidInfraction(i.client, i, caseId);
        }
    },
    'promotion': {
        'promote': async (i) => {
            if (i._smsQuarantined || await rejectIfQuarantined(i.client, i)) return;
            const user = i.options.getMember('user');
            const role = i.options.getRole('rank');
            const reason = i.options.getString('reason');
            await promoteUser(i.client, i, user, role, reason);
        },
        'history': async (i) => {
            if (i._smsQuarantined || await rejectIfQuarantined(i.client, i)) return;
            const user = i.options.getUser('user');
            if (!canViewRecordsOf(i, user)) return i.reply({
                content: localize('staff-management-system', 'err-gen-no-perm'),
                flags: MessageFlags.Ephemeral
            });
            await getPromotionHistory(i.client, i, user);
        }
    },
    'profile': {
        'view': async (i) => {
            if (i._smsQuarantined || await rejectIfQuarantined(i.client, i)) return;
            await i.deferReply({
                flags: MessageFlags.Ephemeral
            });
            const user = i.options.getUser('user') || i.user;
            await handleProfileView(i.client, i, user);
        },
        'wipe': async (i) => {
            if (i._smsQuarantined || await rejectIfQuarantined(i.client, i)) return;
            await i.deferReply({
                flags: MessageFlags.Ephemeral
            });
            const user = i.options.getUser('user');
            await handleProfileAdminWipe(i.client, i, user);
        }
    },
    'review': {
        'submit': async (i) => {
            if (i._smsQuarantined || await rejectIfQuarantined(i.client, i)) return;
            const user = i.options.getUser('user');
            const stars = i.options.getInteger('stars');
            const comment = i.options.getString('comment');
            await submitReview(i.client, i, user, stars, comment);
        },
        'history': async (i) => {
            if (i._smsQuarantined || await rejectIfQuarantined(i.client, i)) return;
            const user = i.options.getUser('user') || i.user;
            if (!canViewRecordsOf(i, user)) return i.reply({
                content: localize('staff-management-system', 'err-gen-no-perm'),
                flags: MessageFlags.Ephemeral
            });
            await getReviewHistory(i.client, i, user);
        },
        'delete': async (i) => {
            if (i._smsQuarantined || await rejectIfQuarantined(i.client, i)) return;
            const reviewId = i.options.getInteger('id');
            const reason = i.options.getString('reason');
            await deleteReview(i.client, i, reviewId, reason);
        },
        'blocklist': async (i) => {
            if (i._smsQuarantined || await rejectIfQuarantined(i.client, i)) return;
            const user = i.options.getUser('user');
            await handleReviewBlocklistCommand(i.client, i, user);
        }
    },
    'anti-raid': {
        'status': async (i) => {
            if (i._smsQuarantined || await rejectIfQuarantined(i.client, i)) return;
            await i.deferReply({ flags: MessageFlags.Ephemeral });
            await handleAntiRaidStatus(i.client, i);
        },
        'quarantine': async (i) => {
            if (i._smsQuarantined || await rejectIfQuarantined(i.client, i)) return;
            await i.deferReply({ flags: MessageFlags.Ephemeral });
            const user = i.options.getUser('user');
            const reason = i.options.getString('reason');
            const duration = i.options.getInteger('duration') || 0;
            await handleAntiRaidQuarantine(i.client, i, user, reason, duration);
        },
        'unquarantine': async (i) => {
            if (i._smsQuarantined || await rejectIfQuarantined(i.client, i)) return;
            await i.deferReply({ flags: MessageFlags.Ephemeral });
            const user = i.options.getUser('user');
            const clearLocks = i.options.getBoolean('clear-locks');
            await handleAntiRaidUnquarantine(i.client, i, user, clearLocks !== false);
        },
        'unlock': async (i) => {
            if (i._smsQuarantined || await rejectIfQuarantined(i.client, i)) return;
            await i.deferReply({ flags: MessageFlags.Ephemeral });
            const action = i.options.getString('action');
            const user = i.options.getUser('user');
            await handleAntiRaidUnlock(i.client, i, action, user);
        }
    }
};

module.exports.config = {
    name: 'staff-management',
    description: localize('staff-management-system', 'cmd-desc-smg'),
    usage: '/staff-management',
    type: 'slash',
    options: function (client) {
        const array = [];

        const infractionsConfig = client.configurations['staff-management-system']['infractions'] || {};
        const promotionsConfig = client.configurations['staff-management-system']['promotions'] || {};
        const profilesConfig = client.configurations['staff-management-system']['profiles'] || {};
        const reviewsConfig = client.configurations['staff-management-system']['reviews'] || {};

        array.push({
            type: 'SUB_COMMAND',
            name: 'panel',
            description: localize('staff-management-system', 'cmd-desc-panel'),
            options: [
                {
                    type: 'USER',
                    name: 'user',
                    description: localize('staff-management-system', 'cmd-desc-panel-user'),
                    required: true
                }
            ]
        });

        if (infractionsConfig.enableInfractions) {
            array.push({
                type: 'SUB_COMMAND_GROUP',
                name: 'infraction',
                description: localize('staff-management-system', 'cmd-desc-infractions'),
                options: [
                    {
                        type: 'SUB_COMMAND',
                        name: 'issue',
                        description: localize('staff-management-system', 'cmd-desc-issue'),
                        options: [
                            {
                                type: 'USER',
                                name: 'user',
                                description: localize('staff-management-system', 'cmd-desc-issue-user'),
                                required: true
                            },
                            {
                                type: 'STRING',
                                name: 'type',
                                description: localize('staff-management-system', 'cmd-desc-issue-type'),
                                required: true,
                                autocomplete: true
                            },
                            {
                                type: 'STRING',
                                name: 'reason',
                                description: localize('staff-management-system', 'cmd-desc-issue-reason'),
                                required: true,
                                maxLength: 1000
                            },
                            {
                                type: 'STRING',
                                name: 'expiry',
                                description: localize('staff-management-system', 'cmd-desc-issue-expiry'),
                                required: false
                            }
                        ]
                    },
                    ...(infractionsConfig.enableSuspensions ? [{
                        type: 'SUB_COMMAND',
                        name: 'suspend',
                        description: localize('staff-management-system', 'cmd-desc-suspend'),
                        options: [
                            {
                                type: 'USER',
                                name: 'user',
                                description: localize('staff-management-system', 'cmd-desc-suspend-user'),
                                required: true
                            },
                            {
                                type: 'STRING',
                                name: 'duration',
                                description: localize('staff-management-system', 'cmd-desc-suspend-duration'),
                                required: true
                            },
                            {
                                type: 'STRING',
                                name: 'reason',
                                description: localize('staff-management-system', 'cmd-desc-suspend-reason'),
                                required: true,
                                maxLength: 1000
                            }
                        ]
                    }] : []),
                    {
                        type: 'SUB_COMMAND',
                        name: 'history',
                        description: localize('staff-management-system', 'cmd-desc-history'),
                        options: [
                            {
                                type: 'USER',
                                name: 'user',
                                description: localize('staff-management-system', 'cmd-desc-history-user'),
                                required: true
                            }
                        ]
                    },
                    {
                        type: 'SUB_COMMAND',
                        name: 'void',
                        description: localize('staff-management-system', 'cmd-desc-void'),
                        options: [
                            {
                                type: 'STRING',
                                name: 'reference',
                                description: localize('staff-management-system', 'cmd-desc-void-case-ref'),
                                required: true
                            }
                        ]
                    }
                ]
            });
        }

        if (promotionsConfig.enablePromotions) {
            array.push({
                type: 'SUB_COMMAND_GROUP',
                name: 'promotion',
                description: localize('staff-management-system', 'cmd-desc-promotion'),
                options: [
                    {
                        type: 'SUB_COMMAND',
                        name: 'promote',
                        description: localize('staff-management-system', 'cmd-desc-promote'),
                        options: [
                            {
                                type: 'USER',
                                name: 'user',
                                description: localize('staff-management-system', 'cmd-desc-promote-user'),
                                required: true
                            },
                            {
                                type: 'ROLE',
                                name: 'rank',
                                description: localize('staff-management-system', 'cmd-desc-promote-rank'),
                                required: true
                            },
                            {
                                type: 'STRING',
                                name: 'reason',
                                description: localize('staff-management-system', 'cmd-desc-promote-reason'),
                                required: true,
                                maxLength: 1000
                            },
                            {
                                type: 'CHANNEL',
                                name: 'channel',
                                description: localize('staff-management-system', 'cmd-desc-promote-channel'),
                                required: false,
                                channelTypes: [0, 5]
                            }
                        ]
                    },
                    {
                        type: 'SUB_COMMAND',
                        name: 'history',
                        description: localize('staff-management-system', 'cmd-desc-prom-history'),
                        options: [
                            {
                                type: 'USER',
                                name: 'user',
                                description: localize('staff-management-system', 'cmd-desc-prom-history-user'),
                                required: true
                            }
                        ]
                    }
                ]
            });
        }

        if (profilesConfig.enableProfiles) {
            array.push({
                type: 'SUB_COMMAND_GROUP',
                name: 'profile',
                description: localize('staff-management-system', 'cmd-desc-profile'),
                options: [
                    {
                        type: 'SUB_COMMAND',
                        name: 'view',
                        description: localize('staff-management-system', 'cmd-desc-profile-view'),
                        options: [
                            {
                                type: 'USER',
                                name: 'user',
                                description: localize('staff-management-system', 'cmd-desc-profile-view-user'),
                                required: false
                            }
                        ]
                    },
                    {
                        type: 'SUB_COMMAND',
                        name: 'wipe',
                        description: localize('staff-management-system', 'cmd-desc-profile-wipe'),
                        options: [
                            {
                                type: 'USER',
                                name: 'user',
                                description: localize('staff-management-system', 'cmd-desc-profile-wipe-user'),
                                required: true
                            }
                        ]
                    }
                ]
            });
        }

        if (reviewsConfig.enableReviews) {
            const reviewOptions = [
                {
                    type: 'SUB_COMMAND',
                    name: 'submit',
                    description: localize('staff-management-system', 'cmd-desc-review-submit'),
                    options: [
                        {
                            type: 'USER',
                            name: 'user',
                            description: localize('staff-management-system', 'cmd-desc-review-submit-user'),
                            required: true
                        },
                        {
                            type: 'INTEGER',
                            name: 'stars',
                            description: localize('staff-management-system', 'cmd-desc-review-submit-stars'),
                            required: true,
                            choices: [
                                { name: '1 ⭐', value: 1 },
                                { name: '2 ⭐⭐', value: 2 },
                                { name: '3 ⭐⭐⭐', value: 3 },
                                { name: '4 ⭐⭐⭐⭐', value: 4 },
                                { name: '5 ⭐⭐⭐⭐⭐', value: 5 }
                            ]
                        },
                        {
                            type: 'STRING',
                            name: 'comment',
                            description: localize('staff-management-system', 'cmd-desc-review-submit-comment'),
                            required: true,
                            maxLength: 1000
                        }
                    ]
                },
                {
                    type: 'SUB_COMMAND',
                    name: 'history',
                    description: localize('staff-management-system', 'cmd-desc-review-history'),
                    options: [
                        {
                            type: 'USER',
                            name: 'user',
                            description: localize('staff-management-system', 'cmd-desc-review-history-user'),
                            required: false
                        }
                    ]
                },
                {
                    type: 'SUB_COMMAND',
                    name: 'blocklist',
                    description: localize('staff-management-system', 'cmd-desc-review-blocklist'),
                    options: [
                        {
                            type: 'USER',
                            name: 'user',
                            description: localize('staff-management-system', 'cmd-desc-review-blocklist-user'),
                            required: true
                        }
                    ]
                }
            ];

            if (reviewsConfig.allowReviewDeletion !== false) {
                reviewOptions.push({
                    type: 'SUB_COMMAND',
                    name: 'delete',
                    description: localize('staff-management-system', 'cmd-desc-review-delete'),
                    options: [
                        {
                            type: 'INTEGER',
                            name: 'id',
                            description: localize('staff-management-system', 'cmd-desc-review-delete-id'),
                            required: true
                        },
                        {
                            type: 'STRING',
                            name: 'reason',
                            description: localize('staff-management-system', 'cmd-desc-review-delete-reason'),
                            required: false,
                            maxLength: 1000
                        }
                    ]
                });
            }

            array.push({
                type: 'SUB_COMMAND_GROUP',
                name: 'review',
                description: localize('staff-management-system', 'cmd-desc-review'),
                options: reviewOptions
            });
        }

        const antiRaidChoices = [
            { name: 'All locks', value: 'ALL' },
            ...ANTI_RAID_ACTIONS.map(action => ({
                name: ACTION_LABELS[action] || action,
                value: action
            }))
        ];

        array.push({
            type: 'SUB_COMMAND_GROUP',
            name: 'anti-raid',
            description: localize('staff-management-system', 'cmd-desc-ar'),
            options: [
                {
                    type: 'SUB_COMMAND',
                    name: 'status',
                    description: localize('staff-management-system', 'cmd-desc-ar-status')
                },
                {
                    type: 'SUB_COMMAND',
                    name: 'quarantine',
                    description: localize('staff-management-system', 'cmd-desc-ar-quarantine'),
                    options: [
                        {
                            type: 'USER',
                            name: 'user',
                            description: localize('staff-management-system', 'cmd-desc-ar-user'),
                            required: true
                        },
                        {
                            type: 'STRING',
                            name: 'reason',
                            description: localize('staff-management-system', 'cmd-desc-ar-reason'),
                            required: false,
                            maxLength: 500
                        },
                        {
                            type: 'INTEGER',
                            name: 'duration',
                            description: localize('staff-management-system', 'cmd-desc-ar-duration'),
                            required: false,
                            minValue: 0
                        }
                    ]
                },
                {
                    type: 'SUB_COMMAND',
                    name: 'unquarantine',
                    description: localize('staff-management-system', 'cmd-desc-ar-unquarantine'),
                    options: [
                        {
                            type: 'USER',
                            name: 'user',
                            description: localize('staff-management-system', 'cmd-desc-ar-user'),
                            required: true
                        },
                        {
                            type: 'BOOLEAN',
                            name: 'clear-locks',
                            description: localize('staff-management-system', 'cmd-desc-ar-clear-locks'),
                            required: false
                        }
                    ]
                },
                {
                    type: 'SUB_COMMAND',
                    name: 'unlock',
                    description: localize('staff-management-system', 'cmd-desc-ar-unlock'),
                    options: [
                        {
                            type: 'STRING',
                            name: 'action',
                            description: localize('staff-management-system', 'cmd-desc-ar-action'),
                            required: true,
                            choices: antiRaidChoices
                        },
                        {
                            type: 'USER',
                            name: 'user',
                            description: localize('staff-management-system', 'cmd-desc-ar-unlock-user'),
                            required: false
                        }
                    ]
                }
            ]
        });

        return array;
    }
};