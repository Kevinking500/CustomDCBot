jest.mock('../../src/functions/localize', () => ({
    localize: jest.fn((section, key, params) => {
        if (!params) return `${section}.${key}`;
        return `${section}.${key}:${JSON.stringify(params)}`;
    })
}));

jest.mock('../../src/functions/helpers', () => ({
    dateToDiscordTimestamp: jest.fn((d, style) => `<t:${Math.floor(new Date(d).getTime() / 1000)}:${style}>`),
    safeSetFooter: jest.fn((embed) => embed),
    embedTypeV2: jest.fn(),
    embedTypeUntrusted: jest.fn()
}));

const {
    checkAndRecordAntiRaid,
    rejectIfQuarantined,
    canManageAntiRaid,
    isHierarchySafeguardEnabled,
    getActiveQuarantine,
    getActiveActionLock,
    handleAntiRaidQuarantine,
    handleAntiRaidUnquarantine,
    handleAntiRaidUnlock,
    handleAntiRaidStatus,
    handleAntiRaidAlertUnquarantineButton,
    handleAntiRaidAlertUnlockButton
} = require('../../modules/staff-management-system/core/antiRaid');
const { voidInfraction } = require('../../modules/staff-management-system/core/infractions');

function makeDb() {
    const meta = new Map();
    const events = [];
    let eventSeq = 1;

    const DutyMeta = {
        findByPk: jest.fn(async (key) => meta.has(key) ? { key, value: meta.get(key) } : null),
        upsert: jest.fn(async ({ key, value }) => { meta.set(key, value); }),
        destroy: jest.fn(async ({ where }) => { meta.delete(where.key); }),
        findAll: jest.fn(async () => [...meta.entries()].map(([key, value]) => ({ key, value })))
    };

    const AntiRaidEvent = {
        create: jest.fn(async (data) => {
            const row = {
                id: eventSeq++,
                ...data,
                createdAt: data.createdAt ? new Date(data.createdAt) : new Date()
            };
            events.push(row);
            return row;
        }),
        findAll: jest.fn(async ({ where = {} } = {}) => {
            return events.filter(ev => {
                if (where.blocked !== undefined && ev.blocked !== where.blocked) return false;
                if (where.actorId !== undefined && ev.actorId !== where.actorId) return false;
                if (where.action !== undefined && ev.action !== where.action) return false;
                if (where.createdAt) {
                    for (const sym of Object.getOwnPropertySymbols(where.createdAt)) {
                        const val = where.createdAt[sym];
                        if (sym.description === 'gte' && ev.createdAt < val) return false;
                    }
                }
                return true;
            }).sort((a, b) => a.createdAt - b.createdAt);
        }),
        destroy: jest.fn(async ({ where = {} } = {}) => {
            if (!where.createdAt) return 0;
            let removed = 0;
            for (let i = events.length - 1; i >= 0; i--) {
                for (const sym of Object.getOwnPropertySymbols(where.createdAt)) {
                    if (sym.description === 'lt' && events[i].createdAt < where.createdAt[sym]) {
                        events.splice(i, 1);
                        removed++;
                    }
                }
            }
            return removed;
        })
    };

    return { meta, events, DutyMeta, AntiRaidEvent };
}

function makeMember(id, { isAdmin = false, roles = [] } = {}) {
    const roleMap = new Map(roles.map(r => [r, { id: r }]));
    roleMap.some = (fn) => [...roleMap.values()].some(fn);
    return {
        id,
        user: {
            id,
            tag: `user-${id}`,
            username: `user-${id}`,
            bot: false,
            send: jest.fn(async () => {})
        },
        roles: { cache: roleMap },
        permissions: { has: jest.fn((p) => p === 'Administrator' && isAdmin) }
    };
}

function makeSetup({ antiRaid = {}, rules = [], infractions = {}, members = [], alertSend = jest.fn(async () => ({ url: 'https://discord.com/channels/g1/c-ar/1' })) } = {}) {
    const db = makeDb();
    const memberMap = new Map(members.map(m => [m.id, m]));
    const guild = {
        id: 'g1',
        name: 'Test Guild',
        ownerId: 'owner-1',
        channels: {
            fetch: jest.fn(async (id) => id === 'c-ar' || id === 'c-log' ? { id, send: alertSend } : null)
        },
        members: {
            cache: memberMap,
            fetch: jest.fn(async (id) => id ? memberMap.get(id) || null : memberMap)
        }
    };
    const client = {
        guildID: 'g1',
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        guilds: { cache: new Map([['g1', guild]]) },
        configurations: {
            'staff-management-system': {
                configuration: {
                    staffRoles: ['r-staff'],
                    supervisorRoles: ['r-sup'],
                    managementRoles: ['r-mgmt-1', 'r-mgmt-2'],
                    generalLogChannel: 'c-log'
                },
                infractions: {
                    enableInfractions: true,
                    ...infractions
                },
                'anti-raid': {
                    enableAntiRaid: true,
                    enableHierarchySafeguard: true,
                    blockSelfVoidInfraction: true,
                    autoPauseServerOnQuarantine: false,
                    evidenceRetentionHours: 24,
                    alertChannel: 'c-ar',
                    pingHereOnAlert: true,
                    pingManagementOnAlert: true,
                    dmAlertAdmins: true,
                    unquarantinePermission: 'Administrator',
                    exemptUsers: [],
                    ...antiRaid
                },
                'anti-raid-rules': rules
            }
        },
        models: {
            'staff-management-system': {
                DutyMeta: db.DutyMeta,
                AntiRaidEvent: db.AntiRaidEvent
            }
        }
    };
    return { client, guild, db, alertSend };
}

describe('Anti-raid rules & enforcement', () => {
    test('USER scope blocks offending user after maxActions, sends forensic alert with @here & mgmt pings, avoids duplicate alerts', async () => {
        const attacker = makeMember('atk1', { isAdmin: true });
        const otherAdmin = makeMember('adm2', { isAdmin: true });
        const { client, guild, alertSend } = makeSetup({
            rules: [{
                enabled: true,
                ruleName: 'Mass promotion guard',
                action: 'PROMOTION',
                maxActions: 2,
                timeframeMinutes: 10,
                scope: 'USER',
                blockDurationMinutes: 60,
                triggerQuarantine: true,
                quarantineDurationMinutes: 0,
                sendAlert: true
            }],
            members: [attacker, otherAdmin]
        });

        // First 2 allowed
        expect((await checkAndRecordAntiRaid(client, { guild, actor: attacker.user, action: 'PROMOTION', channelId: 'c-1', summary: 'Promoted A' })).allowed).toBe(true);
        expect((await checkAndRecordAntiRaid(client, { guild, actor: attacker.user, action: 'PROMOTION', channelId: 'c-1', summary: 'Promoted B' })).allowed).toBe(true);

        // 3rd triggers lock + quarantine + alert
        const res = await checkAndRecordAntiRaid(client, { guild, actor: attacker.user, action: 'PROMOTION', channelId: 'c-2', summary: 'Promoted C' });
        expect(res.allowed).toBe(false);
        expect(res.reason).toBe('RULE_TRIGGERED');
        expect(res.quarantined).toBe(true);

        // Alert embed has @here + management roles + restricted allowedMentions + UTC timestamp + timeline
        expect(alertSend).toHaveBeenCalledTimes(1);
        const alertPayload = alertSend.mock.calls[0][0];
        expect(alertPayload.content).toContain('@here');
        expect(alertPayload.content).toContain('<@&r-mgmt-1>');
        expect(alertPayload.content).toContain('<@&r-mgmt-2>');
        expect(alertPayload.allowedMentions).toEqual({ parse: ['everyone'], roles: ['r-mgmt-1', 'r-mgmt-2'] });
        const embedJson = alertPayload.embeds[0];
        const timelineField = embedJson.fields.find(f => f.name.includes('ar-field-timeline'));
        expect(timelineField.value).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/);
        expect(timelineField.value).toContain('<#c-1>');
        expect(timelineField.value).toContain('[BLOCKED]');

        // Other admin DMed, attacker excluded
        expect(otherAdmin.user.send).toHaveBeenCalledTimes(1);
        expect(attacker.user.send).not.toHaveBeenCalled();

        // Quarantined user blocked from everything (even unharmful actions) without re-sending @here
        const anyInt = { guild, user: attacker.user, reply: jest.fn(async () => {}) };
        expect(await rejectIfQuarantined(client, anyInt)).toBe(true);
        expect(anyInt.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('err-ar-quarantined')
        }));
        expect((await checkAndRecordAntiRaid(client, { guild, actor: attacker.user, action: 'REVIEW_DELETE' })).allowed).toBe(false);
        expect(alertSend).toHaveBeenCalledTimes(1);

        // Quarantined Administrator cannot manage/unquarantine themselves; guild owner can
        expect(await canManageAntiRaid(client, guild, attacker)).toBe(false);
        const owner = makeMember('owner-1');
        expect(await canManageAntiRaid(client, guild, owner)).toBe(true);
    });

    test('SERVER scope counts actions across multiple users and locks whole server', async () => {
        const u1 = makeMember('u1');
        const u2 = makeMember('u2');
        const u3 = makeMember('u3');
        const { client, guild } = makeSetup({
            rules: [{
                enabled: true,
                action: 'TERMINATION',
                maxActions: 2,
                timeframeMinutes: 15,
                scope: 'SERVER',
                blockDurationMinutes: 30,
                triggerQuarantine: false,
                sendAlert: true
            }],
            members: [u1, u2, u3]
        });

        expect((await checkAndRecordAntiRaid(client, { guild, actor: u1.user, action: 'TERMINATION' })).allowed).toBe(true);
        expect((await checkAndRecordAntiRaid(client, { guild, actor: u2.user, action: 'TERMINATION' })).allowed).toBe(true);

        const blocked = await checkAndRecordAntiRaid(client, { guild, actor: u3.user, action: 'TERMINATION' });
        expect(blocked.allowed).toBe(false);
        expect(await getActiveActionLock(client, 'u1', 'TERMINATION')).toMatchObject({ scope: 'SERVER' });
        expect(await getActiveQuarantine(client, 'u3')).toBeNull();
    });

    test('ALL_SENSITIVE_ACTIONS catches mixed multi-vector raids', async () => {
        const atk = makeMember('atk');
        const { client, guild } = makeSetup({
            rules: [{
                enabled: true,
                action: 'ALL_SENSITIVE_ACTIONS',
                maxActions: 3,
                timeframeMinutes: 5,
                scope: 'USER',
                blockDurationMinutes: 60,
                triggerQuarantine: true,
                quarantineDurationMinutes: 120,
                sendAlert: true
            }],
            members: [atk]
        });

        expect((await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'INFRACTION' })).allowed).toBe(true);
        expect((await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'DATA_DELETION' })).allowed).toBe(true);
        expect((await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'PROMOTION' })).allowed).toBe(true);

        const blocked = await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'TERMINATION' });
        expect(blocked.allowed).toBe(false);
        expect(blocked.quarantined).toBe(true);
        const storedQ = await getActiveQuarantine(client, 'atk');
        expect(typeof storedQ.expiresAt).toBe('number');
        const diffMin = (storedQ.expiresAt - Date.now()) / 60000;
        expect(diffMin).toBeGreaterThan(119);
        expect(diffMin).toBeLessThanOrEqual(120.1);
        expect(blocked.message).toBe('staff-management-system.err-ar-quarantined');
    });

    test('USER_AND_SERVER and autoPauseServerOnQuarantine lock server while exemptUsers bypass', async () => {
        const atk = makeMember('atk');
        const exempt = makeMember('trusted');
        const { client, guild } = makeSetup({
            antiRaid: { exemptUsers: ['trusted'], autoPauseServerOnQuarantine: true },
            rules: [{
                enabled: true,
                action: 'DATA_DELETION',
                maxActions: 1,
                timeframeMinutes: 10,
                scope: 'USER',
                blockDurationMinutes: 45,
                triggerQuarantine: true,
                quarantineDurationMinutes: 0,
                sendAlert: true
            }],
            members: [atk, exempt]
        });

        // Exempt user bypasses freely
        expect((await checkAndRecordAntiRaid(client, { guild, actor: exempt.user, action: 'DATA_DELETION' })).allowed).toBe(true);
        expect((await checkAndRecordAntiRaid(client, { guild, actor: exempt.user, action: 'DATA_DELETION' })).allowed).toBe(true);

        // Non-exempt user hits limit -> quarantine + auto-pause server on DATA_DELETION
        expect((await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'DATA_DELETION' })).allowed).toBe(true);
        expect((await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'DATA_DELETION' })).allowed).toBe(false);
        expect(await getActiveActionLock(client, 'other', 'DATA_DELETION')).toMatchObject({ scope: 'SERVER' });
    });

    test('alert embed Lift quarantine button preserves sibling Unlock action button', async () => {
        const owner = makeMember('owner-1');
        const { client, guild, alertSend } = makeSetup({
            rules: [{
                enabled: true,
                action: 'DATA_DELETION',
                maxActions: 1,
                timeframeMinutes: 10,
                scope: 'USER_AND_SERVER',
                blockDurationMinutes: 60,
                triggerQuarantine: true,
                quarantineDurationMinutes: 0,
                sendAlert: true
            }],
            members: [makeMember('atk'), owner]
        });

        await checkAndRecordAntiRaid(client, { guild, actor: { id: 'atk', tag: 'atk' }, action: 'DATA_DELETION' });
        await checkAndRecordAntiRaid(client, { guild, actor: { id: 'atk', tag: 'atk' }, action: 'DATA_DELETION' });

        const alertPayload = alertSend.mock.calls[0][0];
        // Lift quarantine + per-lock unlock buttons (user + server)
        expect(alertPayload.components[0].components).toHaveLength(3);

        const unqBtn = {
            guild,
            member: owner,
            user: owner.user,
            customId: 'staff-mgmt_ar-unq_atk',
            message: { embeds: alertPayload.embeds, components: alertPayload.components },
            update: jest.fn(async () => {}),
            reply: jest.fn(async () => {})
        };
        await handleAntiRaidAlertUnquarantineButton(client, unqBtn, 'atk');
        expect(await getActiveQuarantine(client, 'atk')).toBeNull();
        // Unquarantine clears quarantine + user lock, leaving the server lock button
        expect(unqBtn.update.mock.calls[0][0].components[0].components).toHaveLength(1);

        const unlServerBtn = {
            guild,
            member: owner,
            user: owner.user,
            customId: 'staff-mgmt_ar-unl_DATA-DELETION_SERVER_0',
            message: { embeds: unqBtn.update.mock.calls[0][0].embeds, components: unqBtn.update.mock.calls[0][0].components },
            update: jest.fn(async () => {}),
            reply: jest.fn(async () => {})
        };
        await handleAntiRaidAlertUnlockButton(client, unlServerBtn, 'DATA-DELETION', 'SERVER', '0');
        expect(await getActiveActionLock(client, 'atk', 'DATA-DELETION')).toBeNull();
        expect(unlServerBtn.update.mock.calls[0][0].components).toEqual([]);
    });

    test('concurrent burst is serialized so requests cannot race past maxActions', async () => {
        const atk = makeMember('burst');
        const { client, guild } = makeSetup({
            rules: [{
                enabled: true,
                action: 'PROMOTION',
                maxActions: 2,
                timeframeMinutes: 10,
                scope: 'USER',
                blockDurationMinutes: 60,
                triggerQuarantine: false,
                sendAlert: false
            }],
            members: [atk]
        });

        const results = await Promise.all([
            checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'PROMOTION' }),
            checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'PROMOTION' }),
            checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'PROMOTION' }),
            checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'PROMOTION' })
        ]);
        expect(results.filter(r => r.allowed)).toHaveLength(2);
        expect(results.filter(r => !r.allowed)).toHaveLength(2);
    });
});

describe('Hierarchy fallback, self-void guard, and manual commands', () => {
    test('isHierarchySafeguardEnabled reads anti-raid config and defaults to true', () => {
        const { client } = makeSetup({ antiRaid: { enableHierarchySafeguard: false }, infractions: { enableHierarchySafeguard: true } });
        expect(isHierarchySafeguardEnabled(client)).toBe(false);

        delete client.configurations['staff-management-system']['anti-raid'].enableHierarchySafeguard;
        client.configurations['staff-management-system']['infractions'].enableHierarchySafeguard = false;
        expect(isHierarchySafeguardEnabled(client)).toBe(true);
    });

    test('voidInfraction blocks self-voiding when blockSelfVoidInfraction is enabled', async () => {
        const sup = makeMember('sup1', { roles: ['r-sup'] });
        const { client, guild } = makeSetup({ antiRaid: { blockSelfVoidInfraction: true }, members: [sup] });
        const record = { caseId: 7, userId: 'sup1', type: 'Warning', active: true, update: jest.fn() };
        client.models['staff-management-system'].Infraction = {
            findByPk: jest.fn(async () => record)
        };
        const interaction = {
            guild,
            member: sup,
            user: sup.user,
            deferReply: jest.fn(async () => {}),
            editReply: jest.fn(async () => {})
        };
        await voidInfraction(client, interaction, '7');
        expect(interaction.editReply).toHaveBeenCalledWith({
            content: 'staff-management-system.err-ar-self-void'
        });
        expect(record.update).not.toHaveBeenCalled();
    });

    test('manual quarantine/unquarantine/unlock/status work and refuse owner quarantine', async () => {
        const owner = makeMember('owner-1');
        const target = makeMember('u9');
        const { client, guild } = makeSetup({ members: [owner, target] });
        const baseInt = { guild, member: owner, user: owner.user, editReply: jest.fn(async () => {}) };

        await handleAntiRaidQuarantine(client, baseInt, owner.user, 'test', 0);
        expect(baseInt.editReply).toHaveBeenLastCalledWith({
            content: 'staff-management-system.err-ar-cannot-quarantine-owner'
        });

        await handleAntiRaidQuarantine(client, baseInt, target.user, 'suspicious', 30);
        expect(await getActiveQuarantine(client, 'u9')).not.toBeNull();

        await handleAntiRaidStatus(client, baseInt);
        expect(baseInt.editReply.mock.calls.at(-1)[0].embeds[0].fields[0].value).toContain('<@u9>');

        await handleAntiRaidUnquarantine(client, baseInt, target.user, true);
        expect(await getActiveQuarantine(client, 'u9')).toBeNull();

        await handleAntiRaidUnlock(client, baseInt, 'ALL', null);
        expect(baseInt.editReply.mock.calls.at(-1)[0].content).toContain('succ-ar-unlocked');
    });

    test('unlocking an action resets its rolling counter without deleting forensic event rows', async () => {
        const atk = makeMember('u-rst');
        const owner = makeMember('owner-1');
        const { client, guild, db } = makeSetup({
            rules: [{
                enabled: true,
                action: 'PROMOTION',
                maxActions: 2,
                timeframeMinutes: 5,
                scope: 'USER',
                blockDurationMinutes: 10,
                triggerQuarantine: true,
                quarantineDurationMinutes: 0,
                sendAlert: false
            }],
            members: [atk, owner]
        });

        // 2 allowed, 3rd triggers lock + quarantine
        expect((await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'PROMOTION' })).allowed).toBe(true);
        expect((await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'PROMOTION' })).allowed).toBe(true);
        expect((await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'PROMOTION' })).allowed).toBe(false);
        const eventCountBeforeUnlock = db.events.length;
        expect(eventCountBeforeUnlock).toBe(3);

        // Lift quarantine & unlock via alert button / command
        const baseInt = { guild, member: owner, user: owner.user, editReply: jest.fn(async () => {}) };
        await handleAntiRaidUnquarantine(client, baseInt, atk.user, true);

        // Forensic events must stay intact!
        expect(db.events.length).toBe(eventCountBeforeUnlock);

        // User now gets a fresh allowance of 2 promotions, and 3rd triggers again
        expect((await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'PROMOTION' })).allowed).toBe(true);
        expect((await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'PROMOTION' })).allowed).toBe(true);
        expect((await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'PROMOTION' })).allowed).toBe(false);
    });

    test('unlocking a server lock resets the server counter for all users', async () => {
        const u1 = makeMember('u1');
        const u2 = makeMember('u2');
        const owner = makeMember('owner-1');
        const { client, guild } = makeSetup({
            rules: [{
                enabled: true,
                action: 'INFRACTION',
                maxActions: 2,
                timeframeMinutes: 10,
                scope: 'SERVER',
                blockDurationMinutes: 30,
                triggerQuarantine: false,
                sendAlert: false
            }],
            members: [u1, u2, owner]
        });

        expect((await checkAndRecordAntiRaid(client, { guild, actor: u1.user, action: 'INFRACTION' })).allowed).toBe(true);
        expect((await checkAndRecordAntiRaid(client, { guild, actor: u2.user, action: 'INFRACTION' })).allowed).toBe(true);
        expect((await checkAndRecordAntiRaid(client, { guild, actor: u1.user, action: 'INFRACTION' })).allowed).toBe(false);

        const baseInt = { guild, member: owner, user: owner.user, editReply: jest.fn(async () => {}) };
        await handleAntiRaidUnlock(client, baseInt, 'INFRACTION', null);

        expect((await checkAndRecordAntiRaid(client, { guild, actor: u1.user, action: 'INFRACTION' })).allowed).toBe(true);
        expect((await checkAndRecordAntiRaid(client, { guild, actor: u2.user, action: 'INFRACTION' })).allowed).toBe(true);
        expect((await checkAndRecordAntiRaid(client, { guild, actor: u1.user, action: 'INFRACTION' })).allowed).toBe(false);
    });

    test('indefinite blockDurationMinutes (0) takes priority over finite durations and is not downgraded', async () => {
        const atk = makeMember('u-indef');
        const { client, guild } = makeSetup({
            antiRaid: { autoPauseServerOnQuarantine: true },
            rules: [
                {
                    enabled: true,
                    ruleName: 'Indefinite server lock',
                    action: 'TERMINATION',
                    maxActions: 1,
                    timeframeMinutes: 10,
                    scope: 'USER_AND_SERVER',
                    blockDurationMinutes: 0,
                    triggerQuarantine: false,
                    sendAlert: false
                },
                {
                    enabled: true,
                    ruleName: 'Finite quarantine rule',
                    action: 'TERMINATION',
                    maxActions: 1,
                    timeframeMinutes: 10,
                    scope: 'USER',
                    blockDurationMinutes: 10,
                    triggerQuarantine: true,
                    quarantineDurationMinutes: 30,
                    sendAlert: false
                }
            ],
            members: [atk]
        });

        expect((await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'TERMINATION' })).allowed).toBe(true);
        const res = await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'TERMINATION' });
        expect(res.allowed).toBe(false);
        expect(res.quarantined).toBe(true);

        const serverLock = await getActiveActionLock(client, 'other-user', 'TERMINATION');
        expect(serverLock.scope).toBe('SERVER');
        expect(serverLock.data.expiresAt).toBeNull();

        const userLock = await getActiveActionLock(client, 'u-indef', 'TERMINATION');
        expect(userLock.data.expiresAt).toBeNull();
    });

    test('unquarantine command updates alert embed and removes resolved buttons (full & partial)', async () => {
        const owner = makeMember('owner-1');
        const atk = makeMember('u-sync');
        let storedMsg = null;
        const alertSend = jest.fn(async (payload) => {
            storedMsg = {
                id: 'msg-sync-1',
                channelId: 'c-ar',
                url: 'https://discord.com/channels/g1/c-ar/msg-sync-1',
                embeds: payload.embeds,
                components: payload.components,
                edit: jest.fn(async (patch) => {
                    storedMsg.embeds = patch.embeds;
                    storedMsg.components = patch.components;
                    return storedMsg;
                })
            };
            return storedMsg;
        });

        const { client, guild } = makeSetup({
            rules: [{
                enabled: true,
                action: 'PROMOTION',
                maxActions: 1,
                timeframeMinutes: 10,
                scope: 'USER_AND_SERVER',
                blockDurationMinutes: 60,
                triggerQuarantine: true,
                quarantineDurationMinutes: 0,
                sendAlert: true
            }],
            members: [owner, atk],
            alertSend
        });
        // Add messages.fetch to alert channel mock
        guild.channels.fetch = jest.fn(async (id) => id === 'c-ar'
            ? {
                id: 'c-ar',
                send: alertSend,
                messages: { fetch: jest.fn(async (mid) => mid === 'msg-sync-1' ? storedMsg : null) }
            }
            : null);

        await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'PROMOTION' });
        await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'PROMOTION' });
        expect(storedMsg.components[0].components).toHaveLength(3);

        // Partial resolution: unquarantine + clear user locks; SERVER lock stays active
        const cmdInt = { guild, member: owner, user: owner.user, editReply: jest.fn(async () => {}) };
        await handleAntiRaidUnquarantine(client, cmdInt, atk.user, true);
        expect(storedMsg.edit).toHaveBeenCalledTimes(1);
        expect(storedMsg.components[0].components).toHaveLength(1);
        expect(storedMsg.components[0].components[0].custom_id).toContain('ar-unl');
        expect(storedMsg.embeds[0].fields.some(f => f.name.includes('ar-field-resolved'))).toBe(true);

        // Full resolution: unlock server lock -> last button removed & embed turned Green
        await handleAntiRaidUnlock(client, cmdInt, 'PROMOTION', null);
        expect(storedMsg.edit).toHaveBeenCalledTimes(2);
        expect(storedMsg.components).toEqual([]);
        expect(storedMsg.embeds[0].color).toBe(0x2ECC71);
    });

    test('unquarantine command with clear-locks fully resolves USER-only alert embed', async () => {
        const owner = makeMember('owner-1');
        const atk = makeMember('u-sync2');
        let storedMsg = null;
        const alertSend = jest.fn(async (payload) => {
            storedMsg = {
                id: 'msg-sync-2',
                channelId: 'c-ar',
                url: 'https://discord.com/channels/g1/c-ar/msg-sync-2',
                embeds: payload.embeds,
                components: payload.components,
                edit: jest.fn(async (patch) => {
                    storedMsg.embeds = patch.embeds;
                    storedMsg.components = patch.components;
                    return storedMsg;
                })
            };
            return storedMsg;
        });

        const { client, guild } = makeSetup({
            rules: [{
                enabled: true,
                action: 'DATA_DELETION',
                maxActions: 1,
                timeframeMinutes: 10,
                scope: 'USER',
                blockDurationMinutes: 60,
                triggerQuarantine: true,
                quarantineDurationMinutes: 0,
                sendAlert: true
            }],
            members: [owner, atk],
            alertSend
        });
        guild.channels.fetch = jest.fn(async (id) => id === 'c-ar'
            ? {
                id: 'c-ar',
                send: alertSend,
                messages: { fetch: jest.fn(async (mid) => mid === 'msg-sync-2' ? storedMsg : null) }
            }
            : null);

        await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'DATA_DELETION' });
        await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'DATA_DELETION' });
        expect(storedMsg.components[0].components).toHaveLength(2);

        const cmdInt = { guild, member: owner, user: owner.user, editReply: jest.fn(async () => {}) };
        await handleAntiRaidUnquarantine(client, cmdInt, atk.user, true);
        expect(storedMsg.edit).toHaveBeenCalledTimes(1);
        expect(storedMsg.components).toEqual([]);
        expect(storedMsg.embeds[0].fields.some(f => f.value.includes('ar-resolved-unquarantined'))).toBe(true);
    });

    test('two-phase admin DMs send to newly found admins and delete DMs for demoted admins', async () => {
        const atk = makeMember('atk', { isAdmin: true });
        const keptAdmin = makeMember('kept', { isAdmin: true });
        const demotedCached = makeMember('ex-admin', { isAdmin: true });
        const missedAdmin = makeMember('new-admin', { isAdmin: true });

        const keptDelete = jest.fn(async () => {});
        const exDelete = jest.fn(async () => {});
        keptAdmin.user.send = jest.fn(async () => ({ delete: keptDelete }));
        demotedCached.user.send = jest.fn(async () => ({ delete: exDelete }));

        const { client, guild } = makeSetup({
            rules: [{
                enabled: true,
                action: 'TERMINATION',
                maxActions: 1,
                timeframeMinutes: 10,
                scope: 'USER',
                blockDurationMinutes: 60,
                triggerQuarantine: true,
                quarantineDurationMinutes: 0,
                sendAlert: true
            }],
            members: [atk, keptAdmin, demotedCached]
        });

        let resolveFresh;
        guild.members.fetch = jest.fn(() => new Promise(res => { resolveFresh = res; }));

        await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'TERMINATION' });
        await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'TERMINATION' });

        // Phase 1 finished immediately using cache without waiting for guild.members.fetch()
        expect(keptAdmin.user.send).toHaveBeenCalledTimes(1);
        expect(demotedCached.user.send).toHaveBeenCalledTimes(1);
        expect(missedAdmin.user.send).not.toHaveBeenCalled();
        expect(atk.user.send).not.toHaveBeenCalled();

        // Phase 2 resolves: ex-admin lost Administrator, new-admin appeared
        const demotedFresh = makeMember('ex-admin', { isAdmin: false });
        resolveFresh(new Map([
            ['atk', atk],
            ['kept', keptAdmin],
            ['ex-admin', demotedFresh],
            ['new-admin', missedAdmin]
        ]));
        await new Promise(resolve => setImmediate(resolve));
        await new Promise(resolve => setImmediate(resolve));

        expect(missedAdmin.user.send).toHaveBeenCalledTimes(1);
        expect(exDelete).toHaveBeenCalledTimes(1);
        expect(keptDelete).not.toHaveBeenCalled();
        expect(atk.user.send).not.toHaveBeenCalled();
    });

    test('failed fresh member fetch does not delete already-sent admin DMs', async () => {
        const atk = makeMember('atk', { isAdmin: true });
        const cachedAdmin = makeMember('admin-1', { isAdmin: true });
        const deleteSpy = jest.fn(async () => {});
        cachedAdmin.user.send = jest.fn(async () => ({ delete: deleteSpy }));

        const { client, guild } = makeSetup({
            rules: [{
                enabled: true,
                action: 'TERMINATION',
                maxActions: 1,
                timeframeMinutes: 10,
                scope: 'USER',
                blockDurationMinutes: 60,
                triggerQuarantine: true,
                quarantineDurationMinutes: 0,
                sendAlert: true
            }],
            members: [atk, cachedAdmin]
        });
        guild.members.fetch = jest.fn(async () => { throw new Error('gateway timeout'); });

        await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'TERMINATION' });
        await checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'TERMINATION' });
        await new Promise(resolve => setImmediate(resolve));
        await new Promise(resolve => setImmediate(resolve));

        expect(cachedAdmin.user.send).toHaveBeenCalledTimes(1);
        expect(deleteSpy).not.toHaveBeenCalled();
    });
});
