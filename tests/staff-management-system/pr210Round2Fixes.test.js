const schedule = require('node-schedule');
const duty = require('../../modules/staff-management-system/core/duty');
const staffStatus = require('../../modules/staff-management-system/core/staffStatus');
const promotions = require('../../modules/staff-management-system/core/promotions');
const infractions = require('../../modules/staff-management-system/core/infractions');
const panels = require('../../modules/staff-management-system/core/panels');
const activityChecks = require('../../modules/staff-management-system/core/activityChecks');
const antiRaid = require('../../modules/staff-management-system/core/antiRaid');
const reviews = require('../../modules/staff-management-system/core/reviews');
const guildMemberAdd = require('../../modules/staff-management-system/events/guildMemberAdd');
const { ENCRYPTED_FIELDS } = require('../../src/functions/secure-storage/fields');

afterEach(() => {
    for (const key of Object.keys(schedule.scheduledJobs)) {
        if (key.startsWith('staff-mgmt-') || key === 'automated-activity-check') {
            schedule.scheduledJobs[key].cancel();
        }
    }
    for (const timer of duty._test.boardDebounceTimers.values()) clearTimeout(timer);
    duty._test.boardDebounceTimers.clear();
});

function makeMember(id, roleIds = [], { isAdmin = false, highestPos = 5 } = {}) {
    const roleMap = new Map(roleIds.map(r => [r, { id: r, name: r, position: highestPos, managed: false }]));
    return {
        id,
        user: {
            id,
            tag: `${id}#0001`,
            username: id,
            bot: false,
            displayAvatarURL: () => 'https://example.com/a.png',
            toString: () => `<@${id}>`,
            send: jest.fn().mockResolvedValue()
        },
        roles: {
            cache: {
                some: (fn) => roleIds.some(rid => fn(roleMap.get(rid))),
                has: (rid) => roleMap.has(rid),
                get: (rid) => roleMap.get(rid),
                filter: (fn) => {
                    const out = [];
                    for (const r of roleMap.values()) if (fn(r)) out.push(r);
                    out.size = out.length;
                    return out;
                },
                map: (fn) => Array.from(roleMap.values()).map(fn)
            },
            highest: { position: highestPos },
            add: jest.fn().mockResolvedValue(),
            remove: jest.fn().mockResolvedValue()
        },
        permissions: { has: (perm) => isAdmin && perm === 'Administrator' }
    };
}

function makeDutyMeta(store = new Map()) {
    return {
        _store: store,
        findByPk: jest.fn(async (key) => store.has(key) ? { key, value: store.get(key) } : null),
        findAll: jest.fn(async () => Array.from(store.entries()).map(([key, value]) => ({ key, value }))),
        upsert: jest.fn(async ({ key, value }) => { store.set(key, value); }),
        destroy: jest.fn(async ({ where } = {}) => where?.key && store.delete(where.key) ? 1 : 0)
    };
}

describe('PR #210 round-2 fixes', () => {
    test('handleStatusList omits reasons and notes and caps description at 4096 chars', async () => {
        const rows = Array.from({ length: 25 }, (_, i) => ({
            userId: `u${i}`,
            status: 'ACTIVE',
            startDate: new Date(),
            endDate: new Date(Date.now() + 86400000),
            reason: 'SECRET_REASON',
            note: 'SECRET_NOTE'
        }));
        const client = {
            strings: { footer: 'f' },
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'] },
                    status: { enableStatusSystem: true, enableLoa: true }
                }
            },
            models: { 'staff-management-system': { LoaRequest: { findAll: jest.fn().mockResolvedValue(rows) } } }
        };
        const i = {
            member: { permissions: { has: () => false }, roles: { cache: { some: (fn) => fn({ id: 'staff' }) } } },
            editReply: jest.fn().mockResolvedValue()
        };
        await staffStatus.handleStatusList(client, i, 'LOA', 'active');
        const desc = i.editReply.mock.calls[0][0].embeds[0].description;
        expect(desc).not.toContain('SECRET_REASON');
        expect(desc).not.toContain('SECRET_NOTE');
        expect(desc.length).toBeLessThanOrEqual(4096);
    });

    test('expireStatusRequest preserves activityStatus when another active status exists', async () => {
        const profileUpdate = jest.fn().mockResolvedValue();
        const req = { id: 1, userId: 'u1', type: 'LOA', startDate: new Date(), endDate: new Date(), update: jest.fn().mockResolvedValue() };
        const client = {
            guildID: 'g1',
            guilds: { cache: { get: () => null } },
            configurations: { 'staff-management-system': { status: {} } },
            models: {
                'staff-management-system': {
                    LoaRequest: { findOne: jest.fn().mockResolvedValue({ id: 2, type: 'RA', status: 'ACTIVE' }) },
                    StaffProfile: { update: profileUpdate }
                }
            }
        };
        await staffStatus.expireStatusRequest(client, req);
        expect(profileUpdate).toHaveBeenCalledWith({ activityStatus: 'RA' }, { where: { userId: 'u1' } });
    });

    test('handleStatusRequest destroys orphaned PENDING row when log channel send fails', async () => {
        const destroy = jest.fn().mockResolvedValue();
        const member = makeMember('u1', ['staff']);
        const client = {
            guildID: 'g1',
            strings: { footer: 'f' },
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'] },
                    status: { enableStatusSystem: true, enableLoa: true, requireLoaApproval: true, loaMaxDays: 30, statusLogChannel: '' }
                }
            },
            models: {
                'staff-management-system': {
                    LoaRequest: {
                        findOne: jest.fn().mockResolvedValue(null),
                        create: jest.fn().mockResolvedValue({ id: 9, userId: 'u1', destroy })
                    }
                }
            }
        };
        const i = { member, user: member.user, guild: null, editReply: jest.fn() };
        await staffStatus.handleStatusRequest(client, i, 'LOA', '3d', 'trip');
        expect(destroy).toHaveBeenCalled();
        expect(i.editReply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('err-status-log-send')
        }));
    });

    test('handleUserExtendSubmit enforces maxDays total when approval is off', async () => {
        const start = new Date();
        const end = new Date(start.getTime() + 5 * 86400000);
        const req = { id: 12, userId: 'u1', type: 'LOA', status: 'ACTIVE', startDate: start, endDate: end, update: jest.fn() };
        const client = {
            configurations: {
                'staff-management-system': {
                    status: { enableStatusSystem: true, enableLoa: true, requireLoaApproval: false, loaMaxDays: 7 }
                }
            },
            models: { 'staff-management-system': { LoaRequest: { findByPk: jest.fn().mockResolvedValue(req) } } }
        };
        const i = {
            customId: 'staff-mgmt_req-ext-submit_12',
            user: { id: 'u1', tag: 'u1#1' },
            fields: { getTextInputValue: (k) => k === 'extend_days' ? '4' : 'need more time' },
            deferReply: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue()
        };
        await staffStatus.handleUserExtendSubmit(client, i);
        expect(req.update).not.toHaveBeenCalled();
        expect(i.editReply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('err-ext-total-max')
        }));
    });

    test('issueSuspension checks bot hierarchy and rolls back removed roles if adding suspensionRole fails', async () => {
        const sup = makeMember('sup', ['sup'], { highestPos: 20 });
        const target = makeMember('t1', ['staff'], { highestPos: 5 });
        const guild = {
            id: 'g1',
            roles: { cache: new Map([
                ['staff', { id: 'staff', name: 'Staff', position: 5 }],
                ['susp', { id: 'susp', name: 'Suspended', position: 2 }]
            ]) },
            members: { me: { roles: { highest: { position: 3 } } } }
        };
        const client = {
            guildID: 'g1',
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'], supervisorRoles: ['sup'] },
                    infractions: { enableInfractions: true, enableSuspensions: true, suspensionHierarchyRole: 'staff', suspensionRole: 'susp' }
                }
            },
            models: {
                'staff-management-system': {
                    StaffProfile: { findByPk: jest.fn().mockResolvedValue(null), upsert: jest.fn() },
                    Infraction: { create: jest.fn() }
                }
            }
        };
        const i = { member: sup, user: sup.user, guild, deferReply: jest.fn(), editReply: jest.fn() };
        await infractions.issueSuspension(client, i, target, '3d', 'test');
        expect(i.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('err-susp-role-hier') }));

        guild.members.me.roles.highest.position = 10;
        target.roles.add.mockRejectedValueOnce(new Error('add failed'));
        await infractions.issueSuspension(client, i, target, '3d', 'test');
        expect(target.roles.add).toHaveBeenCalledWith(['staff']);
        expect(i.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('err-susp-role-add') }));
        expect(client.models['staff-management-system'].Infraction.create).not.toHaveBeenCalled();
    });

    test('voidInfraction clears isSuspended but preserves saved roles when member left, and guildMemberAdd restores them', async () => {
        const profile = { userId: 't1', isSuspended: true, suspendedRoles: JSON.stringify(['staff']), update: jest.fn(async (p) => Object.assign(profile, p)) };
        const record = { caseId: 10, userId: 't1', type: 'Suspension', active: true, update: jest.fn(async (p) => Object.assign(record, p)) };
        const sup = makeMember('sup', ['sup']);
        const client = {
            guildID: 'g1',
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            configurations: {
                'staff-management-system': {
                    configuration: { supervisorRoles: ['sup'] },
                    infractions: { enableInfractions: true, suspensionRole: 'susp' }
                }
            },
            models: {
                'staff-management-system': {
                    Infraction: { findByPk: jest.fn().mockResolvedValue(record) },
                    StaffProfile: {
                        findOne: jest.fn().mockResolvedValue(profile),
                        findByPk: jest.fn().mockResolvedValue(profile)
                    }
                }
            }
        };
        const i = {
            member: sup,
            user: sup.user,
            guild: { id: 'g1', members: { fetch: jest.fn().mockResolvedValue(null), cache: new Map() } },
            deferReply: jest.fn(),
            editReply: jest.fn()
        };
        await infractions.voidInfraction(client, i, '10');
        expect(profile.isSuspended).toBe(false);
        expect(profile.suspendedRoles).toBe(JSON.stringify(['staff']));

        const returning = makeMember('t1', []);
        returning.guild = { id: 'g1' };
        await guildMemberAdd.run(client, returning);
        expect(returning.roles.add).toHaveBeenCalledWith(['staff']);
        expect(profile.suspendedRoles).toBeNull();

        profile.isSuspended = true;
        const stillSusp = makeMember('t1', []);
        stillSusp.guild = { id: 'g1' };
        await guildMemberAdd.run(client, stillSusp);
        expect(stillSusp.roles.add).toHaveBeenCalledWith('susp');
    });

    test('executeDataDeletion destroys StaffShift rows for del_shifts', async () => {
        const shiftDestroy = jest.fn().mockResolvedValue(2);
        const client = {
            models: {
                'staff-management-system': {
                    StaffProfile: { findByPk: jest.fn().mockResolvedValue({ update: jest.fn() }) },
                    StaffShift: { findAll: jest.fn().mockResolvedValue([]), destroy: shiftDestroy }
                }
            }
        };
        await panels.executeDataDeletion(client, 'u1', 'del_shifts');
        expect(shiftDestroy).toHaveBeenCalledWith({ where: { userId: 'u1' } });
    });

    test('generateReviewHistoryResponse keeps all 8 reviews across chunked fields', async () => {
        const rows = Array.from({ length: 8 }, (_, idx) => ({
            id: idx + 1,
            stars: 5,
            authorId: 'a1',
            comment: 'x'.repeat(170)
        }));
        const client = {
            strings: { footer: 'f' },
            configurations: { 'staff-management-system': { reviews: { enableReviews: true } } },
            models: {
                'staff-management-system': {
                    StaffReview: {
                        findAndCountAll: jest.fn().mockResolvedValue({ count: 8, rows }),
                        findAll: jest.fn().mockResolvedValue(rows)
                    }
                }
            }
        };
        const res = await reviews.generateReviewHistoryResponse(client, { id: 'u1', username: 'u1', displayAvatarURL: () => 'https://example.com/a.png' }, 1);
        const joined = res.embeds[0].fields.map(f => f.value).join('\n');
        for (let idx = 1; idx <= 8; idx++) {
            expect(joined).toContain(`#${idx} `);
        }
        expect(res.embeds[0].fields.length).toBeGreaterThan(1);
    });

    test('handleAcAnalysisButton rejects non-supervisors and monthly cron avoids OR syntax', async () => {
        const client = {
            logger: { info: jest.fn(), error: jest.fn() },
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'], supervisorRoles: ['sup'], managementRoles: ['mgmt'] },
                    'activity-checks': { enableActivityChecks: true, automatedChecks: true, automatedCheckInterval: 'Monthly', automatedCheckWeekDay: 'Monday', automatedCheckMonthWeek: 2 }
                }
            },
            models: { 'staff-management-system': { ActivityCheck: { findByPk: jest.fn() } } }
        };
        const staffOnly = makeMember('u1', ['staff']);
        const i = { member: staffOnly, reply: jest.fn() };
        await activityChecks.handleAcAnalysisButton(client, i, '1');
        expect(i.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('err-gen-no-perm') }));

        const origSchedule = schedule.scheduleJob;
        schedule.scheduleJob = jest.fn(() => ({ cancel: jest.fn() }));
        try {
            activityChecks.initActivityCheckAutomation(client);
            expect(schedule.scheduleJob.mock.calls[0][1]).toBe('0 12 * * 1');
        } finally {
            schedule.scheduleJob = origSchedule;
        }
    });

    test('antiRaid rejectIfQuarantined honors exemptUsers and promotion approve defers before anti-raid', async () => {
        const client = {
            guildID: 'g1',
            configurations: {
                'staff-management-system': {
                    configuration: { managementRoles: ['mgmt'] },
                    'anti-raid': { enableAntiRaid: true, exemptUsers: ['ex1'] },
                    promotions: { enablePromotions: true }
                }
            },
            models: {
                'staff-management-system': {
                    DutyMeta: makeDutyMeta(new Map([['ar_quarantine:ex1', JSON.stringify({ expiresAt: null })]]))
                }
            }
        };
        expect(await antiRaid.rejectIfQuarantined(client, { user: { id: 'ex1' }, guild: { ownerId: 'owner' } })).toBe(false);

        const order = [];
        const approver = makeMember('adm', ['mgmt'], { isAdmin: true, highestPos: 10 });
        const target = makeMember('u1', []);
        const roleObj = { id: 'r1', name: 'R1', position: 2, managed: false };
        client.models['staff-management-system'].Promotion = {
            findByPk: jest.fn().mockResolvedValue({ id: 1, userId: 'u1', issuerId: 'i1', newRole: 'r1', status: 'PENDING' }),
            update: jest.fn().mockResolvedValue([0])
        };
        client.models['staff-management-system'].AntiRaidEvent = {
            findAll: jest.fn(async () => { order.push('ar'); return []; }),
            create: jest.fn().mockResolvedValue({})
        };
        const i = {
            member: approver,
            user: approver.user,
            guild: {
                id: 'g1',
                ownerId: 'adm',
                members: { cache: new Map([['u1', target]]), fetch: jest.fn().mockResolvedValue(target) },
                roles: { cache: new Map([['r1', roleObj]]), fetch: jest.fn().mockResolvedValue(roleObj) }
            },
            deferUpdate: jest.fn(async () => { order.push('defer'); }),
            followUp: jest.fn(),
            reply: jest.fn()
        };
        await promotions.handlePromotionApproveButton(client, i, 1);
        expect(order[0]).toBe('defer');
    });

    test('duty wipe caps stored backups at 3, ends running shifts before backup, and recover uses transaction', async () => {
        const admin = makeMember('adm', ['mgmt'], { isAdmin: true });
        const now = Date.now();
        const mkBackup = (offset) => ({
            createdAt: now - offset,
            expiresAt: now + 86400000,
            entries: [{ userId: `u${offset}`, totalSeconds: 100, byType: { Staff: 100 } }]
        });
        const store = new Map([
            ['lastBackup', JSON.stringify(mkBackup(1000))],
            ['backupArchive', JSON.stringify([mkBackup(2000), mkBackup(3000)])]
        ]);
        const runningShift = {
            id: 50,
            userId: 's1',
            type: 'Staff',
            startTime: new Date(now - 600000),
            endTime: null,
            duration: null,
            breaks: '[]',
            totalBreakSeconds: 0,
            breakCount: 0,
            update: jest.fn(async (p) => Object.assign(runningShift, p)),
            destroy: jest.fn()
        };
        const shifts = [runningShift];
        const memberMap = new Map([['adm', admin]]);
        const guild = { id: 'g-r2', name: 'G', members: { cache: memberMap, fetch: jest.fn(async (id) => id ? (memberMap.get(id) || null) : memberMap) } };
        const txCalls = [];
        const Shift = {
            sequelize: { transaction: jest.fn(async (cb) => { txCalls.push('tx'); return cb({ id: 'tx1' }); }) },
            findAll: jest.fn(async ({ where } = {}) => where?.endTime === null ? shifts.filter(s => !s.endTime) : shifts),
            destroy: jest.fn(async () => { shifts.length = 0; }),
            create: jest.fn(async (data) => { shifts.push(data); return data; })
        };
        const client = {
            guildID: 'g-r2',
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            guilds: { cache: new Map([['g-r2', guild]]) },
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'], managementRoles: ['mgmt'] },
                    shifts: { enableShifts: true, dutyTypes: ['Staff'] }
                }
            },
            models: {
                'staff-management-system': {
                    StaffShift: Shift,
                    StaffProfile: {
                        findAll: jest.fn().mockResolvedValue([{ userId: 's1', onDuty: true, onBreak: false }]),
                        findByPk: jest.fn().mockResolvedValue({ userId: 's1', onDuty: true, onBreak: false }),
                        update: jest.fn().mockResolvedValue(),
                        count: jest.fn().mockResolvedValue(0)
                    },
                    DutyMeta: makeDutyMeta(store)
                }
            }
        };

        const wipeInt = {
            user: admin.user,
            member: admin,
            guild,
            fields: { getTextInputValue: () => 'staff-management-system.del-conf-phrase' },
            reply: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue()
        };
        await duty.handleServerWipeSubmit(client, wipeInt);
        const latest = JSON.parse(store.get('lastBackup'));
        const archive = JSON.parse(store.get('backupArchive'));
        expect(latest.shifts.length).toBe(1);
        expect(archive.length).toBe(2); // 1 latest + 2 archived = 3 max

        const confirmInt = { user: admin.user, member: admin, guild, editReply: jest.fn().mockResolvedValue() };
        await duty.handleServerRecoverConfirm(client, confirmInt);
        const json = JSON.stringify(confirmInt.editReply.mock.calls[0][0]);
        expect(json).toContain('duty-mgmt_srv-recover-select');

        const execInt = { customId: `duty-mgmt_srv-recover-confirm_${latest.createdAt}`, user: admin.user, member: admin, guild, editReply: jest.fn().mockResolvedValue() };
        await duty.handleServerRecoverExecute(client, execInt);
        // Both wipe and recover run inside Sequelize transactions
        expect(txCalls).toEqual(['tx', 'tx']);
    });

    test('encrypted fields registry includes note, reviewBlockReason, and DutyMeta.value', () => {
        const byModel = new Map(ENCRYPTED_FIELDS.filter(e => e.module === 'staff-management-system').map(e => [e.model, e.fields]));
        expect(byModel.get('LoaRequest').note).toBe('string');
        expect(byModel.get('StaffProfile').reviewBlockReason).toBe('string');
        expect(byModel.get('DutyMeta').value).toBe('string');
    });
});
