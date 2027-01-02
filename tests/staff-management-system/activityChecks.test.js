/*
 * Behavior tests for the activity-check engine in staff-management.js:
 *
 *   - startActivityCheck(): refuses when one is already ACTIVE, when no target
 *     roles resolve, and when no channel can be resolved; on success it posts the
 *     check message, persists an ActivityCheck row and (manual mode) confirms,
 *     and tags initiatorId/isAutomated correctly for automated vs manual runs
 *   - endActivityCheckProcess(): marks the check ENDED, partitions the expected
 *     members into responded / exceptions (per exceptionsType) / failed, and posts
 *     the result embed to the log channel
 *   - initActivityCheckAutomation(): no-ops when disabled, builds the right cron
 *     string for Weekly/Monthly, and cancels a pre-existing job before scheduling
 *
 * node-schedule + helpers are mocked; discord.js builders are real via the shim.
 */

jest.mock('../../src/functions/helpers', () => ({
    embedTypeV2: jest.fn().mockResolvedValue({
        content: 'rendered',
        embeds: []
    }),
    safeSetFooter: jest.fn((embed) => embed),
    dateToDiscordTimestamp: jest.fn(() => '<t:0:F>')
}));
jest.mock('node-schedule', () => ({
    scheduledJobs: {},
    scheduleJob: jest.fn((...args) => ({
        args,
        cancel: jest.fn()
    }))
}));

const schedule = require('node-schedule');
const mgmt = require('../../modules/staff-management-system/core/activityChecks');

function modelStub(methods = {}) {
    return {
        findOne: jest.fn().mockResolvedValue(null),
        findAll: jest.fn().mockResolvedValue([]),
        findByPk: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
            id: 1,
            update: jest.fn().mockResolvedValue()
        }),
        update: jest.fn().mockResolvedValue(),
        ...methods
    };
}

function makeClient(models = {}, configs = {}) {
    return {
        guildID: 'g1',
        strings: {footer: 'f'},
        logger: {
            error: jest.fn(),
            info: jest.fn(),
            warn: jest.fn()
        },
        guilds: {cache: {get: jest.fn().mockReturnValue(null)}},
        models: {
            'staff-management-system': {
                ActivityCheck: modelStub(),
                ActivityCheckResponse: modelStub(),
                StaffProfile: modelStub(),
                ...models
            }
        },
        configurations: {
            'staff-management-system': {
                'activity-checks': {
                    timeframe: 24,
                    checkMessage: 'check',
                    targetRoles: ['staff'], ...configs['activity-checks']
                },
                configuration: configs.configuration || {staffRoles: ['staff']}
            }
        }
    };
}

beforeEach(() => {
    schedule.scheduleJob.mockClear();
    schedule.scheduledJobs = {};
});

describe('startActivityCheck guards', () => {
    test('refuses to start when one is already ACTIVE', async () => {
        const client = makeClient({ActivityCheck: modelStub({findOne: jest.fn().mockResolvedValue({id: 1})})});
        const interaction = {
            editReply: jest.fn().mockResolvedValue(),
            options: {getChannel: () => null},
            guild: {channels: {cache: {get: () => null}}},
            channel: {id: 'c'}
        };
        await mgmt.startActivityCheck(client, interaction, false);
        expect(interaction.editReply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('err-ac-act')
        }));
    });

    test('refuses when no target roles can be resolved', async () => {
        const client = makeClient({}, {
            'activity-checks': {targetRoles: []},
            configuration: {staffRoles: []}
        });
        const interaction = {
            editReply: jest.fn().mockResolvedValue(),
            options: {getChannel: () => null},
            guild: {channels: {cache: {get: () => null}}},
            channel: null
        };
        await mgmt.startActivityCheck(client, interaction, false);
        expect(interaction.editReply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('err-ac-norole')
        }));
    });

    test('refuses when no channel can be resolved', async () => {
        const client = makeClient();
        const interaction = {
            editReply: jest.fn().mockResolvedValue(),
            options: {getChannel: () => null},
            guild: {channels: {cache: {get: () => null}}},
            channel: null
        };
        await mgmt.startActivityCheck(client, interaction, false);
        expect(interaction.editReply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('err-ac-invchan')
        }));
    });
});

describe('startActivityCheck success', () => {
    test('manual run posts the check, persists a row and confirms', async () => {
        const create = jest.fn().mockResolvedValue({id: 5});
        const client = makeClient({ActivityCheck: modelStub({create})});
        const channel = {
            id: 'ac-chan',
            send: jest.fn().mockResolvedValue({id: 'check-msg'})
        };
        const interaction = {
            user: {
                id: 'mod',
                toString: () => '<@mod>'
            },
            editReply: jest.fn().mockResolvedValue(),
            options: {getChannel: () => channel},
            guild: {channels: {cache: {get: () => channel}}},
            channel
        };
        await mgmt.startActivityCheck(client, interaction, false);
        expect(channel.send).toHaveBeenCalledTimes(1);
        expect(create).toHaveBeenCalledWith(expect.objectContaining({
            channelId: 'ac-chan',
            status: 'ACTIVE',
            initiatorId: 'mod',
            isAutomated: false
        }));
        expect(interaction.editReply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('succ-ac-start')
        }));
    });

    test('automated run targets the passed channel with a null initiator', async () => {
        const create = jest.fn().mockResolvedValue({id: 6});
        const client = makeClient({ActivityCheck: modelStub({create})});
        const channel = {
            id: 'auto-chan',
            send: jest.fn().mockResolvedValue({id: 'check-msg'})
        };
        await mgmt.startActivityCheck(client, channel, true);
        expect(channel.send).toHaveBeenCalled();
        expect(create).toHaveBeenCalledWith(expect.objectContaining({
            channelId: 'auto-chan',
            initiatorId: null,
            isAutomated: true
        }));
    });
});

describe('endActivityCheckProcess', () => {
    function memberCollection(members) {
        return {
            filter(fn) {
                return memberCollection(members.filter(fn));
            },
            forEach(fn) {
                members.forEach(fn);
            },
            keys() {
                return members.map(m => m.id);
            },
            get size() {
                return members.length;
            }
        };
    }

    test('marks the check ENDED and posts a partitioned result embed', async () => {
        const activeCheck = {
            id: 9,
            channelId: 'ac-chan',
            messageId: 'check-msg',
            targetRoles: JSON.stringify(['staff']),
            isAutomated: false,
            initiatorId: 'mod',
            update: jest.fn().mockResolvedValue()
        };
        const logChannel = {send: jest.fn().mockResolvedValue()};
        const members = [
            {
                id: 'responded1',
                user: {bot: false},
                roles: {cache: {some: () => true}}
            },
            {
                id: 'failed1',
                user: {bot: false},
                roles: {cache: {some: () => true}}
            }
        ];
        const guild = {
            id: 'g1',
            channels: {cache: {get: jest.fn((id) => (id === 'ac-chan' ? {messages: {fetch: jest.fn().mockResolvedValue(null)}} : logChannel))}},
            members: {cache: memberCollection(members)}
        };
        const client = makeClient({
            ActivityCheckResponse: modelStub({findAll: jest.fn().mockResolvedValue([{userId: 'responded1'}])}),
            StaffProfile: modelStub({findAll: jest.fn().mockResolvedValue([])})
        }, {'activity-checks': {logChannel: 'log-chan'}});
        client.guilds.cache.get = jest.fn().mockReturnValue(guild);

        await mgmt.endActivityCheckProcess(client, activeCheck);
        expect(client.models['staff-management-system'].ActivityCheck.update).toHaveBeenCalledWith(
            {status: 'ENDED'},
            {where: {id: 9, status: 'ACTIVE'}}
        );
        expect(activeCheck.update).toHaveBeenCalledWith({
            expectedCount: 2,
            respondedCount: 1,
            exemptedCount: 0
        });
        expect(logChannel.send).toHaveBeenCalledTimes(1);
        const sent = logChannel.send.mock.calls[0][0];
        const embed = sent.embeds[0];
        expect(embed.description).toBe('staff-management-system.ac-res-desc(expected=2,responded=1)');
        expect(sent.components[0].components[0].custom_id).toBe('staff-mgmt_ac-analysis_9');
        expect(sent.components[0].components[1].url).toBe('https://discord.com/channels/g1/ac-chan/check-msg');
        // responded field lists responded1, failed field lists failed1
        const fieldValues = embed.fields.map(f => f.value).join(' ');
        expect(fieldValues).toContain('<@responded1>');
        expect(fieldValues).toContain('<@failed1>');
    });

    test('keeps every field within Discord limits for a very large roster', async () => {
        const activeCheck = {
            id: 10,
            channelId: 'ac-chan',
            messageId: 'check-msg',
            targetRoles: JSON.stringify(['staff']),
            isAutomated: false,
            initiatorId: 'mod',
            update: jest.fn().mockResolvedValue()
        };
        const logChannel = {send: jest.fn().mockResolvedValue()};
        const members = Array.from({length: 600}, (_, i) => ({
            id: `1000000000000000${String(i).padStart(3, '0')}`,
            user: {bot: false},
            roles: {cache: {some: () => true}}
        }));
        const guild = {
            channels: {cache: {get: jest.fn((id) => (id === 'ac-chan' ? {messages: {fetch: jest.fn().mockResolvedValue(null)}} : logChannel))}},
            members: {cache: memberCollection(members)}
        };
        const client = makeClient({
            ActivityCheckResponse: modelStub({findAll: jest.fn().mockResolvedValue(members.slice(0, 300).map(m => ({userId: m.id})))}),
            StaffProfile: modelStub({findAll: jest.fn().mockResolvedValue([])})
        }, {'activity-checks': {logChannel: 'log-chan'}});
        client.guilds.cache.get = jest.fn().mockReturnValue(guild);

        await mgmt.endActivityCheckProcess(client, activeCheck);
        const embed = logChannel.send.mock.calls[0][0].embeds[0];
        expect(embed.fields.length).toBeLessThanOrEqual(25);
        for (const field of embed.fields) {
            expect(field.value.length).toBeLessThanOrEqual(1024);
            expect(field.name.length).toBeLessThanOrEqual(256);
        }
        const total = embed.title.length + embed.fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
        expect(total).toBeLessThanOrEqual(6000);
        expect(embed.fields.map(f => f.value).join(' ')).toContain('ac-more');
    });

    test('bails (only flips status) when there is no guild', async () => {
        const activeCheck = {
            id: 1,
            update: jest.fn().mockResolvedValue(),
            targetRoles: '[]'
        };
        const client = makeClient();
        client.guilds.cache.get = jest.fn().mockReturnValue(null);
        await mgmt.endActivityCheckProcess(client, activeCheck);
        expect(client.models['staff-management-system'].ActivityCheck.update).toHaveBeenCalledWith(
            {status: 'ENDED'},
            {where: {id: 1, status: 'ACTIVE'}}
        );
    });
});

describe('initActivityCheckAutomation', () => {
    test('does nothing when automation is disabled', () => {
        const client = makeClient({}, {
            'activity-checks': {
                enableActivityChecks: false,
                automatedChecks: false
            }
        });
        mgmt.initActivityCheckAutomation(client);
        expect(schedule.scheduleJob).not.toHaveBeenCalled();
    });

    test('schedules a weekly cron on the configured weekday', () => {
        const client = makeClient({}, {
            'activity-checks': {
                enableActivityChecks: true,
                automatedChecks: true,
                automatedCheckInterval: 'Weekly',
                automatedCheckWeekDay: 'Wednesday'
            }
        });
        mgmt.initActivityCheckAutomation(client);
        expect(schedule.scheduleJob).toHaveBeenCalledTimes(1);
        const [name, cron] = schedule.scheduleJob.mock.calls[0];
        expect(name).toBe('automated-activity-check');
        expect(cron).toBe('0 12 * * 3'); // Wednesday = 3
    });

    test('uses a literal cron string when interval is Cronjob', () => {
        const client = makeClient({}, {
            'activity-checks': {
                enableActivityChecks: true,
                automatedChecks: true,
                automatedCheckInterval: 'Cronjob',
                automatedCheckCronjob: '0 0 * * 0'
            }
        });
        mgmt.initActivityCheckAutomation(client);
        expect(schedule.scheduleJob.mock.calls[0][1]).toBe('0 0 * * 0');
    });

    test('cancels an existing job before scheduling a new one', () => {
        const cancel = jest.fn();
        schedule.scheduledJobs['automated-activity-check'] = {cancel};
        const client = makeClient({}, {
            'activity-checks': {
                enableActivityChecks: true,
                automatedChecks: true,
                automatedCheckInterval: 'Weekly',
                automatedCheckWeekDay: 'Monday'
            }
        });
        mgmt.initActivityCheckAutomation(client);
        expect(cancel).toHaveBeenCalled();
    });
});

describe('AC reworked features: ID param, message links, View Respondents button, reminders & view', () => {
    function memberCollection(members) {
        return {
            filter(fn) {
                return memberCollection(members.filter(fn));
            },
            forEach(fn) {
                members.forEach(fn);
            },
            keys() {
                return members.map(m => m.id);
            },
            get size() {
                return members.length;
            }
        };
    }

    test('startActivityCheck passes %ac-id%, includes View Respondents button when enabled, and replies with AC message link', async () => {
        const {embedTypeV2} = require('../../src/functions/helpers');
        embedTypeV2.mockClear();

        const recordUpdate = jest.fn().mockResolvedValue();
        const create = jest.fn().mockResolvedValue({id: 42, update: recordUpdate, createdAt: new Date()});
        const client = makeClient(
            {ActivityCheck: modelStub({create})},
            {
                'activity-checks': {
                    enableActivityChecks: true,
                    timeframe: 24,
                    showViewRespondentsButton: true,
                    checkMessage: 'check',
                    targetRoles: ['staff']
                }
            }
        );
        const channel = {
            id: 'ac-chan',
            guild: {id: 'g1'},
            send: jest.fn().mockResolvedValue({
                id: 'check-msg',
                url: 'https://discord.com/channels/g1/ac-chan/check-msg'
            })
        };
        const interaction = {
            user: {id: 'mod', username: 'modUser', toString: () => '<@mod>'},
            editReply: jest.fn().mockResolvedValue(),
            options: {getChannel: () => channel},
            guild: {
                id: 'g1',
                channels: {cache: {get: () => channel}},
                members: {
                    cache: memberCollection([
                        {id: 'u1', user: {bot: false}, roles: {cache: {some: () => true}}},
                        {id: 'u2', user: {bot: false}, roles: {cache: {some: () => true}}},
                        {id: 'bot1', user: {bot: true}, roles: {cache: {some: () => true}}}
                    ])
                }
            },
            channel
        };

        await mgmt.startActivityCheck(client, interaction, false);

        expect(embedTypeV2).toHaveBeenCalledWith(
            'check',
            expect.objectContaining({'%ac-id%': '42', '%initiator%': 'modUser', '%required-responses%': '2'}),
            expect.objectContaining({
                components: [expect.objectContaining({
                    components: expect.arrayContaining([
                        expect.objectContaining({custom_id: 'staff-mgmt_ac-respond_42'}),
                        expect.objectContaining({custom_id: 'staff-mgmt_ac-respondents_42'})
                    ])
                })]
            })
        );
        expect(recordUpdate).toHaveBeenCalledWith({messageId: 'check-msg'});
        expect(interaction.editReply).toHaveBeenCalledWith({
            content: 'staff-management-system.succ-ac-start(hours=24,id=42,link=https://discord.com/channels/g1/ac-chan/check-msg)'
        });
    });

    test('schedules reminder X hours before end and sendActivityCheckReminder pings reminderChannel', async () => {
        const {embedTypeV2} = require('../../src/functions/helpers');
        embedTypeV2.mockClear();

        const createdAt = new Date(Date.now());
        const endTime = new Date(createdAt.getTime() + 24 * 3600000);
        const recordUpdate = jest.fn().mockResolvedValue();
        const checkRecord = {
            id: 77,
            channelId: 'ac-chan',
            messageId: 'ac-msg',
            status: 'ACTIVE',
            targetRoles: JSON.stringify(['staff']),
            endTime,
            createdAt,
            reminderSent: false,
            isAutomated: false,
            initiatorId: 'mod',
            update: recordUpdate
        };

        const reminderChannel = {id: 'rem-chan', send: jest.fn().mockResolvedValue()};
        const members = [
            {id: 'u-res', user: {bot: false}, roles: {cache: {some: () => true}}},
            {id: 'u-pend', user: {bot: false}, roles: {cache: {some: () => true}}}
        ];
        const guild = {
            id: 'g1',
            channels: {cache: {get: jest.fn((id) => (id === 'rem-chan' ? reminderChannel : null))}},
            members: {cache: memberCollection(members)}
        };

        const client = makeClient({
            ActivityCheckResponse: modelStub({findAll: jest.fn().mockResolvedValue([{userId: 'u-res'}])}),
            StaffProfile: modelStub({findAll: jest.fn().mockResolvedValue([])})
        }, {
            'activity-checks': {
                enableReminder: true,
                reminderHoursBefore: 6,
                reminderChannel: 'rem-chan',
                reminderMessage: 'rem-tpl',
                timeframe: 24,
                targetRoles: ['staff']
            }
        });
        client.guilds.cache.get = jest.fn().mockReturnValue(guild);

        await mgmt.scheduleActivityCheckJobs(client, checkRecord);
        const jobNames = schedule.scheduleJob.mock.calls.map(c => c[0]);
        expect(jobNames).toEqual(expect.arrayContaining(['staff-mgmt-ac-end-77', 'staff-mgmt-ac-reminder-77']));

        await mgmt.sendActivityCheckReminder(client, checkRecord);
        expect(client.models['staff-management-system'].ActivityCheck.update).toHaveBeenCalledWith(
            {reminderSent: true},
            expect.objectContaining({where: expect.objectContaining({id: 77, status: 'ACTIVE', reminderSent: false})})
        );
        expect(reminderChannel.send).toHaveBeenCalledTimes(1);
        expect(embedTypeV2).toHaveBeenCalledWith(
            'rem-tpl',
            expect.objectContaining({
                '%ac-id%': '77',
                '%hours%': '6',
                '%responded-count%': '1',
                '%pending-count%': '1',
                '%non-responded-mention%': '<@u-pend>',
                '%message-link%': 'https://discord.com/channels/g1/ac-chan/ac-msg'
            })
        );
    });

    test('handleActivityCheckView supports viewing past ENDED checks by ID with stats, exceptions, and View Respondents button', async () => {
        const pastCheck = {
            id: 12,
            channelId: 'ac-chan',
            messageId: 'ac-msg',
            status: 'ENDED',
            targetRoles: JSON.stringify(['staff']),
            endTime: new Date(Date.now() - 3600000),
            createdAt: new Date(Date.now() - 90000000),
            initiatorId: 'mod',
            isAutomated: false,
            reminderSent: false
        };
        const members = [
            {id: 'u1', user: {bot: false}, roles: {cache: {some: () => true}}},
            {id: 'u2', user: {bot: false}, roles: {cache: {some: () => true}}},
            {id: 'u3', user: {bot: false}, roles: {cache: {some: () => true}}}
        ];
        const guild = {
            id: 'g1',
            members: {cache: memberCollection(members)}
        };
        const client = makeClient({
            ActivityCheck: modelStub({findByPk: jest.fn().mockResolvedValue(pastCheck)}),
            ActivityCheckResponse: modelStub({findAll: jest.fn().mockResolvedValue([{userId: 'u1'}])}),
            StaffProfile: modelStub({findAll: jest.fn().mockResolvedValue([{userId: 'u2', activityStatus: 'LOA'}])})
        }, {
            'activity-checks': {exceptionsType: 'LoA and RA', targetRoles: ['staff']}
        });
        client.guilds.cache.get = jest.fn().mockReturnValue(guild);

        const interaction = {
            member: {permissions: {has: () => true}, roles: {cache: {some: () => false}}},
            guild,
            editReply: jest.fn().mockResolvedValue()
        };

        await mgmt.handleActivityCheckView(client, interaction, 12);
        const payload = interaction.editReply.mock.calls[0][0];
        const embed = payload.embeds[0];
        expect(embed.title).toBe('staff-management-system.ac-view-title(id=12,status=staff-management-system.status-label-ended)');
        expect(embed.description).not.toContain('Activity Check ID:');
        expect(embed.description).not.toContain('https://discord.com/channels/g1/ac-chan/ac-msg');
        expect(embed.fields.find(f => f.name === 'staff-management-system.ac-tot-res').value).toContain('**1** / 3');
        expect(embed.fields.find(f => f.name === 'staff-management-system.ac-stat-missed').value).toBe('**1**');
        expect(embed.fields.find(f => f.name === 'staff-management-system.ac-stat-exc').value).toBe('**1**');
        const buttons = payload.components[0].components;
        expect(buttons[0].custom_id).toBe('staff-mgmt_ac-respondents_12');
        expect(buttons[1].custom_id).toBe('staff-mgmt_ac-toggle-rem_12');
        expect(buttons[1].disabled).toBe(true);
        expect(buttons[2].url).toBe('https://discord.com/channels/g1/ac-chan/ac-msg');
    });

    test('disables Toggle Reminder button when remaining time is shorter than reminder lead time', async () => {
        const soonCheck = {
            id: 13,
            channelId: 'ac-chan',
            messageId: 'ac-msg',
            status: 'ACTIVE',
            targetRoles: JSON.stringify(['staff']),
            endTime: new Date(Date.now() + 55 * 60 * 1000), // 55m left
            createdAt: new Date(Date.now() - 2 * 3600000),
            initiatorId: 'mod',
            isAutomated: false,
            reminderSent: false,
            reminderDisabled: false
        };
        const guild = {id: 'g1', members: {cache: memberCollection([])}};
        const client = makeClient({
            ActivityCheck: modelStub({findByPk: jest.fn().mockResolvedValue(soonCheck)}),
            ActivityCheckResponse: modelStub({findAll: jest.fn().mockResolvedValue([])}),
            StaffProfile: modelStub({findAll: jest.fn().mockResolvedValue([])})
        }, {
            'activity-checks': {enableReminder: true, reminderHoursBefore: 1, targetRoles: ['staff']}
        });
        client.guilds.cache.get = jest.fn().mockReturnValue(guild);
        const interaction = {
            member: {permissions: {has: () => true}, roles: {cache: {some: () => false}}},
            guild,
            editReply: jest.fn().mockResolvedValue()
        };

        await mgmt.handleActivityCheckView(client, interaction, 13);
        const toggleBtn = interaction.editReply.mock.calls[0][0].components[0].components[1];
        expect(toggleBtn.custom_id).toBe('staff-mgmt_ac-toggle-rem_13');
        expect(toggleBtn.disabled).toBe(true);
    });

    test('handleToggleReminderButton disables reminder and cancels scheduled job, then re-enables and reschedules', async () => {
        const cancelReminder = jest.fn();
        schedule.scheduledJobs['staff-mgmt-ac-reminder-14'] = {cancel: cancelReminder};
        const check = {
            id: 14,
            channelId: 'ac-chan',
            messageId: 'ac-msg',
            status: 'ACTIVE',
            targetRoles: JSON.stringify(['staff']),
            endTime: new Date(Date.now() + 10 * 3600000),
            createdAt: new Date(Date.now() - 3600000),
            initiatorId: 'mod',
            isAutomated: false,
            reminderSent: false,
            reminderDisabled: false,
            update: jest.fn().mockResolvedValue()
        };
        const guild = {id: 'g1', members: {cache: memberCollection([])}};
        const client = makeClient({
            ActivityCheck: modelStub({findByPk: jest.fn().mockResolvedValue(check)}),
            ActivityCheckResponse: modelStub({findAll: jest.fn().mockResolvedValue([])}),
            StaffProfile: modelStub({findAll: jest.fn().mockResolvedValue([])})
        }, {
            'activity-checks': {enableReminder: true, reminderHoursBefore: 2, targetRoles: ['staff']}
        });
        client.guilds.cache.get = jest.fn().mockReturnValue(guild);
        const interaction = {
            member: {permissions: {has: () => true}, roles: {cache: {some: () => false}}},
            guild,
            update: jest.fn().mockResolvedValue(),
            reply: jest.fn().mockResolvedValue()
        };

        // Disable
        await mgmt.handleToggleReminderButton(client, interaction, '14');
        expect(check.update).toHaveBeenCalledWith({reminderDisabled: true});
        expect(cancelReminder).toHaveBeenCalled();
        expect(interaction.update).toHaveBeenCalledTimes(1);

        // Re-enable
        schedule.scheduleJob.mockClear();
        await mgmt.handleToggleReminderButton(client, interaction, '14');
        expect(check.update).toHaveBeenCalledWith({reminderDisabled: false});
        expect(schedule.scheduleJob.mock.calls.map(c => c[0])).toContain('staff-mgmt-ac-reminder-14');
    });

    test('handleActivityCheckRespondButton auto-ends the check when all non-exempt staff have responded', async () => {
        const activeCheck = {
            id: 55,
            channelId: 'ac-chan',
            messageId: 'ac-msg',
            status: 'ACTIVE',
            targetRoles: JSON.stringify(['staff']),
            isAutomated: true,
            update: jest.fn().mockResolvedValue()
        };
        const members = [
            {id: 'u1', user: {bot: false}, roles: {cache: {some: () => true}}},
            {id: 'u2', user: {bot: false}, roles: {cache: {some: () => true}}}
        ];
        const guild = {
            id: 'g1',
            members: {cache: memberCollection(members)},
            channels: {cache: {get: jest.fn().mockReturnValue({send: jest.fn().mockResolvedValue(), messages: {fetch: jest.fn().mockResolvedValue(null)}})}}
        };
        const client = makeClient({
            ActivityCheck: modelStub({findOne: jest.fn().mockResolvedValue(activeCheck)}),
            ActivityCheckResponse: modelStub({
                findOne: jest.fn().mockResolvedValue(null),
                create: jest.fn().mockResolvedValue(),
                findAll: jest.fn().mockResolvedValue([{userId: 'u1'}, {userId: 'u2'}])
            }),
            StaffProfile: modelStub({findAll: jest.fn().mockResolvedValue([])})
        }, {
            'activity-checks': {autoEndWhenAllResponded: true, logChannel: 'log-chan', targetRoles: ['staff']}
        });
        client.guilds.cache.get = jest.fn().mockReturnValue(guild);
        const interaction = {
            user: {id: 'u2'},
            member: {roles: {cache: {some: () => true}}},
            message: {id: 'ac-msg'},
            guild,
            reply: jest.fn().mockResolvedValue()
        };

        await mgmt.handleActivityCheckRespondButton(client, interaction, '55');
        expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: 'staff-management-system.succ-ac-log'
        }));
        expect(client.models['staff-management-system'].ActivityCheck.update).toHaveBeenCalledWith(
            {status: 'ENDED'},
            {where: {id: 55, status: 'ACTIVE'}}
        );
    });

    test('handleActivityCheckView reports err-ac-not-found for nonexistent AC ID', async () => {
        const client = makeClient({
            ActivityCheck: modelStub({findByPk: jest.fn().mockResolvedValue(null)})
        });
        const interaction = {
            member: {permissions: {has: () => true}, roles: {cache: {some: () => false}}},
            editReply: jest.fn().mockResolvedValue()
        };
        await mgmt.handleActivityCheckView(client, interaction, 999);
        expect(interaction.editReply).toHaveBeenCalledWith({
            content: 'staff-management-system.err-ac-not-found(id=999)'
        });
    });

    test('handleActivityCheckEnd includes AC ID and message link in confirmation reply', async () => {
        const activeCheck = {
            id: 33,
            channelId: 'ac-chan',
            messageId: 'ac-msg',
            targetRoles: JSON.stringify(['staff']),
            status: 'ACTIVE',
            update: jest.fn().mockResolvedValue()
        };
        const client = makeClient({
            ActivityCheck: modelStub({findOne: jest.fn().mockResolvedValue(activeCheck)})
        });
        client.guilds.cache.get = jest.fn().mockReturnValue(null);
        const interaction = {
            member: {permissions: {has: () => true}, roles: {cache: {some: () => false}}},
            guild: {id: 'g1'},
            editReply: jest.fn().mockResolvedValue()
        };

        await mgmt.handleActivityCheckEnd(client, interaction);
        expect(interaction.editReply).toHaveBeenCalledWith({
            content: 'staff-management-system.succ-ac-end(id=33,link=https://discord.com/channels/g1/ac-chan/ac-msg)'
        });
    });

    test('restoreActiveActivityChecks expires overdue active checks on startup', async () => {
        const overdue = {
            id: 88,
            status: 'ACTIVE',
            endTime: new Date(Date.now() - 10000),
            targetRoles: '[]',
            update: jest.fn().mockResolvedValue()
        };
        const client = makeClient({
            ActivityCheck: modelStub({findAll: jest.fn().mockResolvedValue([overdue])})
        });
        await mgmt.restoreActiveActivityChecks(client);
        expect(client.models['staff-management-system'].ActivityCheck.update).toHaveBeenCalledWith(
            {status: 'ENDED'},
            {where: {id: 88, status: 'ACTIVE'}}
        );
    });
});

describe('AC Detailed Analysis (buildAcAnalysis & handleAcAnalysisButton)', () => {
    const day = 86400000;
    const baseTime = new Date('2026-06-01T12:00:00Z').getTime();

    test('skips legacy null-snapshot checks when finding previous check and first data check for 30/60/180-day windows', () => {
        const legacy = {
            id: 1,
            endTime: new Date(baseTime - 100 * day),
            expectedCount: null,
            respondedCount: null,
            exemptedCount: null
        };
        const firstWithData = {
            id: 2,
            channelId: 'c1',
            messageId: 'm2',
            endTime: new Date(baseTime),
            expectedCount: 10,
            respondedCount: 8,
            exemptedCount: 1
        };

        const analysis = mgmt.buildAcAnalysis(firstWithData, [legacy, firstWithData], 'g1');
        expect(analysis.quickSummary).toBe('staff-management-system.ac-analysis-summary(exempted=1,expected=10,pct=80,responded=8)');
        expect(analysis.prevComparison).toBeNull();
        expect(analysis.windows).toHaveLength(3);
        expect(analysis.windows.every(w => w.value.includes('ac-analysis-window-none'))).toBe(true);
    });

    test('computes previous check comparison for increase, decrease, and exact same ratio', () => {
        const prev = {
            id: 10,
            channelId: 'c1',
            messageId: 'm10',
            endTime: new Date(baseTime),
            expectedCount: 10,
            respondedCount: 7,
            exemptedCount: 0
        };
        const higher = {
            id: 11,
            endTime: new Date(baseTime + 7 * day),
            expectedCount: 10,
            respondedCount: 8,
            exemptedCount: 0
        };
        const same = {
            id: 12,
            endTime: new Date(baseTime + 7 * day),
            expectedCount: 20,
            respondedCount: 14,
            exemptedCount: 0
        };
        const lower = {
            id: 13,
            endTime: new Date(baseTime + 7 * day),
            expectedCount: 10,
            respondedCount: 6,
            exemptedCount: 0
        };

        const resHigher = mgmt.buildAcAnalysis(higher, [prev, higher], 'g1');
        expect(resHigher.prevComparison).toContain('signedPct=+10%');
        expect(resHigher.prevComparison).toContain('ac-analysis-increase');
        expect(resHigher.prevComparison).toContain('https://discord.com/channels/g1/c1/m10');

        const resSame = mgmt.buildAcAnalysis(same, [prev, same], 'g1');
        expect(resSame.prevComparison).toContain('ac-analysis-prev-same');
        expect(resSame.prevComparison).toContain('pct=70');

        const resLower = mgmt.buildAcAnalysis(lower, [prev, lower], 'g1');
        expect(resLower.prevComparison).toContain('signedPct=-10%');
        expect(resLower.prevComparison).toContain('ac-analysis-decrease');
    });

    test('populates 30-day average when >= 30 days of snapshot data exist while keeping 60/180-day unavailable', () => {
        const c1 = {id: 1, endTime: new Date(baseTime), expectedCount: 10, respondedCount: 6, exemptedCount: 0};
        const c2 = {id: 2, endTime: new Date(baseTime + 20 * day), expectedCount: 10, respondedCount: 8, exemptedCount: 0};
        const current = {id: 3, endTime: new Date(baseTime + 35 * day), expectedCount: 10, respondedCount: 9, exemptedCount: 0};

        const analysis = mgmt.buildAcAnalysis(current, [c1, c2, current], 'g1');
        // c2 (80%) is within 30d; c1 (60%) is 35d ago
        expect(analysis.windows[0].value).toContain('avgPct=80');
        expect(analysis.windows[0].value).toContain('count=1');
        expect(analysis.windows[0].value).toContain('signedPct=+10%');
        expect(analysis.windows[1].value).toContain('ac-analysis-window-none');
        expect(analysis.windows[2].value).toContain('ac-analysis-window-none');
    });

    test('handleAcAnalysisButton replies ephemerally with analysis embed and refuses legacy checks', async () => {
        const legacyClient = makeClient({
            ActivityCheck: modelStub({
                findByPk: jest.fn().mockResolvedValue({id: 1, status: 'ENDED', expectedCount: null, respondedCount: null})
            })
        });
        const supMember = {permissions: {has: () => true}, roles: {cache: {some: () => false}}};
        const i1 = {guild: {id: 'g1'}, member: supMember, reply: jest.fn().mockResolvedValue()};
        await mgmt.handleAcAnalysisButton(legacyClient, i1, '1');
        expect(i1.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: 'staff-management-system.err-ac-analysis-na'
        }));

        const check = {id: 2, status: 'ENDED', endTime: new Date(baseTime), expectedCount: 5, respondedCount: 5, exemptedCount: 1};
        const client = makeClient({
            ActivityCheck: modelStub({
                findByPk: jest.fn().mockResolvedValue(check),
                findAll: jest.fn().mockResolvedValue([check])
            })
        });
        const i2 = {guild: {id: 'g1'}, member: supMember, reply: jest.fn().mockResolvedValue()};
        await mgmt.handleAcAnalysisButton(client, i2, '2');
        const embed = i2.reply.mock.calls[0][0].embeds[0];
        expect(embed.title).toBe('staff-management-system.ac-analysis-title(id=2)');
        expect(embed.fields.map(f => f.name)).toContain('staff-management-system.ac-analysis-summary-title');
    });

    test('computes per-check and 30-day median response time comparison rounded to whole percentages', () => {
        const min = 60000;
        const c0 = {id: 0, createdAt: new Date(baseTime - day), endTime: new Date(baseTime), expectedCount: 10, respondedCount: 7, exemptedCount: 0};
        const c1Start = new Date(baseTime + 19 * day);
        const c1 = {id: 1, createdAt: c1Start, endTime: new Date(baseTime + 20 * day), expectedCount: 10, respondedCount: 8, exemptedCount: 0};
        const currStart = new Date(baseTime + 35 * day);
        const curr = {id: 2, createdAt: currStart, endTime: new Date(baseTime + 36 * day), expectedCount: 10, respondedCount: 9, exemptedCount: 0};

        const responsesByCheckId = new Map([
            [1, [{userId: 'u1', createdAt: new Date(c1Start.getTime() + 60 * min)}]], // 1h
            [2, [{userId: 'u1', createdAt: new Date(currStart.getTime() + 90 * min)}]] // 1h 30m (50% slower)
        ]);
        const analysis = mgmt.buildAcAnalysis(curr, [c0, c1, curr], 'g1', {responsesByCheckId});
        expect(analysis.quickSummary).toContain('time=1h 30m');
        expect(analysis.windows[0].value).toContain('ac-analysis-median-slower(curr=1h 30m,pct=50,prev=1h)');
    });

    test('computes trend line, top 3 repeat non-responders (3+ streak only), and all-time records', () => {
        const c1 = {id: 1, channelId: 'c', messageId: 'm1', endTime: new Date(baseTime), expectedCount: 10, respondedCount: 5, exemptedCount: 0};
        const c2 = {id: 2, channelId: 'c', messageId: 'm2', endTime: new Date(baseTime + 7 * day), expectedCount: 10, respondedCount: 6, exemptedCount: 0};
        const c3 = {id: 3, channelId: 'c', messageId: 'm3', endTime: new Date(baseTime + 14 * day), expectedCount: 10, respondedCount: 8, exemptedCount: 0};
        const c4 = {id: 4, channelId: 'c', messageId: 'm4', endTime: new Date(baseTime + 21 * day), expectedCount: 10, respondedCount: 9, exemptedCount: 0};

        // u_miss3 missed c2, c3, c4 (streak 3)
        // u_miss4 missed all 4 (streak 4)
        // u_excused missed c2, c3 but responded on c4 (streak 0 -> excused)
        const responsesByCheckId = new Map([
            [1, [{userId: 'u_miss3'}, {userId: 'u_excused'}]],
            [2, []],
            [3, []],
            [4, [{userId: 'u_excused'}]]
        ]);
        const allReq = new Set(['u_miss3', 'u_miss4', 'u_excused']);
        const nonExemptIdsByCheckId = new Map([
            [1, allReq],
            [2, allReq],
            [3, allReq],
            [4, allReq]
        ]);

        const analysis = mgmt.buildAcAnalysis(c4, [c1, c2, c3, c4], 'g1', {
            responsesByCheckId,
            nonExemptIdsByCheckId
        });

        expect(analysis.trendLine).toBe('50% > 60% > 80% > 90% (staff-management-system.ac-analysis-trend-up)');
        expect(analysis.repeatNonResponders).toContain('<@u_miss4>');
        expect(analysis.repeatNonResponders).toContain('count=4');
        expect(analysis.repeatNonResponders).toContain('<@u_miss3>');
        expect(analysis.repeatNonResponders).toContain('count=3');
        expect(analysis.repeatNonResponders).not.toContain('<@u_excused>');
        expect(analysis.allTimeRecords).toContain('bestPct=90');
        expect(analysis.allTimeRecords).toContain('bestId=4');
        expect(analysis.allTimeRecords).toContain('avgPct=70');
        expect(analysis.allTimeRecords).toContain('lowPct=50');
        expect(analysis.allTimeRecords).toContain('lowId=1');
    });
});