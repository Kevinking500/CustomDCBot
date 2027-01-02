const schedule = require('node-schedule');
const duty = require('../../modules/staff-management-system/core/duty');
const staffStatus = require('../../modules/staff-management-system/core/staffStatus');
const promotions = require('../../modules/staff-management-system/core/promotions');
const infractions = require('../../modules/staff-management-system/core/infractions');
const panels = require('../../modules/staff-management-system/core/panels');
const activityChecks = require('../../modules/staff-management-system/core/activityChecks');
const antiRaid = require('../../modules/staff-management-system/core/antiRaid');
const reviews = require('../../modules/staff-management-system/core/reviews');
const interactionCreate = require('../../modules/staff-management-system/events/interactionCreate');
const botReady = require('../../modules/staff-management-system/events/botReady');
const guildMemberRemove = require('../../modules/staff-management-system/events/guildMemberRemove');
const acConfig = require('../../modules/staff-management-system/configs/activity-checks.json');
const revConfig = require('../../modules/staff-management-system/configs/reviews.json');

afterEach(() => {
    for (const key of Object.keys(schedule.scheduledJobs)) {
        if (key.startsWith('staff-mgmt-')) schedule.scheduledJobs[key].cancel();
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
        findOrCreate: jest.fn(async ({ where, defaults }) => {
            if (store.has(where.key)) return [{ key: where.key, value: store.get(where.key) }, false];
            store.set(where.key, defaults.value);
            return [{ key: where.key, value: defaults.value }, true];
        }),
        upsert: jest.fn(async ({ key, value }) => { store.set(key, value); }),
        destroy: jest.fn(async ({ where } = {}) => {
            if (where?.key && store.delete(where.key)) return 1;
            return 0;
        })
    };
}

describe('PR #210 Duty fixes', () => {
    test('rejects non-staff on start button, panel buttons, start select, and off-duty /duty manage', async () => {
        const nonStaff = makeMember('u1', []);
        const DutyMeta = makeDutyMeta();
        const client = {
            guildID: 'g1',
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'], supervisorRoles: ['sup'], managementRoles: ['mgmt'] },
                    shifts: { enableShifts: true, dutyTypes: ['Staff', 'Mod'] }
                }
            },
            models: {
                'staff-management-system': {
                    StaffProfile: { findByPk: jest.fn().mockResolvedValue(null), upsert: jest.fn() },
                    StaffShift: { create: jest.fn(), findOne: jest.fn().mockResolvedValue(null) },
                    DutyMeta
                }
            }
        };

        const btn = { customId: 'duty-mgmt_start_u1_Staff', user: nonStaff.user, member: nonStaff, editReply: jest.fn() };
        await duty.handleDutyStartButton(client, btn);
        expect(btn.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('err-gen-no-perm') }));

        const pOn = { customId: 'duty-mgmt_panel-on', user: nonStaff.user, member: nonStaff, editReply: jest.fn() };
        await duty.handlePanelOnDutyButton(client, pOn);
        expect(pOn.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('err-gen-no-perm') }));

        const pSel = { customId: 'duty-mgmt_panel-starttype', user: nonStaff.user, member: nonStaff, values: ['Staff'], editReply: jest.fn() };
        await duty.handlePanelStartTypeSelect(client, pSel);
        expect(pSel.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('err-gen-no-perm') }));

        const cmd = { client, user: nonStaff.user, member: nonStaff, options: { getString: () => 'Staff' }, editReply: jest.fn() };
        await duty.handleCommonDutyCommand(cmd, 'manage');
        expect(cmd.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('err-gen-no-perm') }));
        expect(client.models['staff-management-system'].StaffShift.create).not.toHaveBeenCalled();
    });

    test('check-in persists anchor in DutyMeta and restoreActiveDutyTimers uses it', async () => {
        const store = new Map();
        const DutyMeta = makeDutyMeta(store);
        const startOld = new Date(Date.now() - 3.9 * 3600000);
        const shift = {
            id: 77,
            userId: 'u1',
            type: 'Staff',
            startTime: startOld,
            endTime: null,
            autoEndCheckSent: true,
            update: jest.fn(async (p) => Object.assign(shift, p))
        };
        const client = {
            guildID: 'g1',
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            configurations: {
                'staff-management-system': {
                    shifts: { enableShifts: true, autoEndShiftHours: 4 }
                }
            },
            models: {
                'staff-management-system': {
                    StaffShift: {
                        findByPk: jest.fn().mockResolvedValue(shift),
                        findAll: jest.fn().mockResolvedValue([shift])
                    },
                    StaffProfile: { findAll: jest.fn().mockResolvedValue([]) },
                    DutyMeta
                }
            }
        };

        const i = {
            user: { id: 'u1' },
            update: jest.fn().mockResolvedValue(),
            reply: jest.fn().mockResolvedValue()
        };
        await duty.handleShiftCheckinButton(client, i, '77');
        expect(store.has('checkin_anchor:77')).toBe(true);

        // Simulate restart: cancel jobs and restore from DB
        for (const k of Object.keys(schedule.scheduledJobs)) schedule.scheduledJobs[k].cancel();
        await duty.restoreActiveDutyTimers(client);
        const job = schedule.scheduledJobs['staff-mgmt-shift-autoend-77'];
        expect(job).toBeDefined();
        expect(job.nextInvocation().getTime()).toBeGreaterThan(Date.now() + 3.5 * 3600000);
    });

    test('overdue auto-end ends shift at autoEndAt instead of now', async () => {
        const startTime = new Date(Date.now() - 10 * 3600000);
        const expectedAutoEnd = new Date(startTime.getTime() + 4 * 3600000);
        const shift = {
            id: 91,
            userId: 'u1',
            type: 'Staff',
            startTime,
            endTime: null,
            breaks: '[]',
            totalBreakSeconds: 0,
            breakCount: 0,
            update: jest.fn(async (p) => Object.assign(shift, p)),
            destroy: jest.fn()
        };
        const client = {
            guildID: 'g1',
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            guilds: { cache: new Map() },
            configurations: {
                'staff-management-system': {
                    shifts: { enableShifts: true, autoEndShiftHours: 4, logShiftChanges: false }
                }
            },
            models: {
                'staff-management-system': {
                    StaffShift: { findByPk: jest.fn().mockResolvedValue(shift) },
                    StaffProfile: {
                        findByPk: jest.fn().mockResolvedValue({ userId: 'u1', onDuty: true, onBreak: false }),
                        update: jest.fn().mockResolvedValue()
                    },
                    DutyMeta: makeDutyMeta()
                }
            }
        };

        duty.scheduleShiftTimers(client, shift);
        await new Promise(resolve => setImmediate(resolve));
        expect(shift.endTime.getTime()).toBe(expectedAutoEnd.getTime());
        expect(shift.duration).toBe(4 * 3600);
    });

    test('wipe archives previous valid backup, blocks concurrent wipe, and recover preserves original timestamps and prevents double restore', async () => {
        const admin = makeMember('adm', ['mgmt'], { isAdmin: true });
        const oldBackup = {
            createdAt: Date.now() - 3600000,
            expiresAt: Date.now() + 86400000,
            entries: [{ userId: 's0', totalSeconds: 100, byType: { Staff: 100 } }]
        };
        const store = new Map([['lastBackup', JSON.stringify(oldBackup)]]);
        const origStart = new Date('2025-01-01T10:00:00.000Z');
        const origEnd = new Date('2025-01-01T12:00:00.000Z');
        const shifts = [{
            id: 1,
            userId: 's1',
            type: 'Mod',
            startTime: origStart,
            endTime: origEnd,
            duration: 7200,
            breakCount: 1,
            totalBreakSeconds: 300,
            breaks: '[]',
            endReason: 'MANUAL'
        }];
        const DutyMeta = makeDutyMeta(store);
        const memberMap = new Map([['adm', admin]]);
        const guild = {
            id: 'g-wipe',
            name: 'Wipe Guild',
            members: { cache: memberMap, fetch: jest.fn().mockResolvedValue(memberMap) }
        };
        const client = {
            guildID: 'g-wipe',
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            guilds: { cache: new Map([['g-wipe', guild]]) },
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'], managementRoles: ['mgmt'] },
                    shifts: { enableShifts: true, dutyTypes: ['Staff', 'Mod'] }
                }
            },
            models: {
                'staff-management-system': {
                    StaffShift: {
                        findAll: jest.fn(async ({ where } = {}) => where?.endTime === null ? [] : shifts),
                        destroy: jest.fn(async () => { shifts.length = 0; }),
                        create: jest.fn(async (data) => { shifts.push(data); return data; })
                    },
                    StaffProfile: { update: jest.fn().mockResolvedValue(), count: jest.fn().mockResolvedValue(0) },
                    DutyMeta
                }
            }
        };

        const wipeInt = () => ({
            user: admin.user,
            member: admin,
            guild,
            fields: { getTextInputValue: () => 'staff-management-system.del-conf-phrase' },
            reply: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue()
        });

        const w1 = wipeInt();
        const w2 = wipeInt();
        await Promise.all([
            duty.handleServerWipeSubmit(client, w1),
            duty.handleServerWipeSubmit(client, w2)
        ]);
        expect(w2.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('err-srv-backup-in-progress')
        }));

        const archived = JSON.parse(store.get('backupArchive'));
        expect(archived).toHaveLength(1);
        expect(archived[0].entries[0].userId).toBe('s0');

        const r1 = { user: admin.user, member: admin, guild, editReply: jest.fn().mockResolvedValue() };
        const r2 = { user: admin.user, member: admin, guild, editReply: jest.fn().mockResolvedValue() };
        await Promise.all([
            duty.handleServerRecoverExecute(client, r1),
            duty.handleServerRecoverExecute(client, r2)
        ]);
        expect(shifts).toHaveLength(1);
        expect(new Date(shifts[0].startTime).toISOString()).toBe(origStart.toISOString());
        expect(new Date(shifts[0].endTime).toISOString()).toBe(origEnd.toISOString());
        expect(shifts[0].duration).toBe(7200);
        expect(shifts[0].type).toBe('Mod');
    });
});

describe('PR #210 Staff status fixes', () => {
    function makeStatusClient(models = {}, statusConfig = {}) {
        return {
            guildID: 'g1',
            strings: { footer: 'f' },
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            guilds: { cache: { get: jest.fn().mockReturnValue(null) } },
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'], supervisorRoles: ['sup'], managementRoles: ['mgmt'] },
                    status: { enableStatusSystem: true, enableLoa: true, loaMaxDays: 30, ...statusConfig }
                }
            },
            models: {
                'staff-management-system': {
                    LoaRequest: {
                        findOne: jest.fn().mockResolvedValue(null),
                        findByPk: jest.fn().mockResolvedValue(null),
                        create: jest.fn(),
                        update: jest.fn().mockResolvedValue([0])
                    },
                    StaffProfile: { findByPk: jest.fn().mockResolvedValue(null) },
                    DutyMeta: makeDutyMeta(),
                    ...models
                }
            }
        };
    }

    test('rejects non-staff on handleStatusRequest and handleBoardRequestButton', async () => {
        const member = makeMember('u1', []);
        const client = makeStatusClient();
        const reqInt = { member, user: member.user, editReply: jest.fn() };
        await staffStatus.handleStatusRequest(client, reqInt, 'LOA', '3d', 'rest');
        expect(reqInt.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('err-gen-no-perm') }));

        const btnInt = { customId: 'staff-mgmt_board-req_loa', member, user: member.user, reply: jest.fn(), showModal: jest.fn() };
        await staffStatus.handleBoardRequestButton(client, btnInt);
        expect(btnInt.showModal).not.toHaveBeenCalled();
        expect(btnInt.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('err-gen-no-perm') }));
    });

    test('rejects >1024-char reason/note and sets maxLength on board modal', async () => {
        const member = makeMember('u1', ['staff']);
        const client = makeStatusClient();
        const iLong = { member, user: member.user, editReply: jest.fn() };
        await staffStatus.handleStatusRequest(client, iLong, 'LOA', '3d', 'x'.repeat(1025));
        expect(iLong.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('err-field-too-long') }));
        expect(client.models['staff-management-system'].LoaRequest.create).not.toHaveBeenCalled();

        const { ModalBuilder } = require('discord.js');
        const origSetTitle = ModalBuilder.prototype.setTitle;
        const titleSpy = jest.spyOn(ModalBuilder.prototype, 'setTitle').mockImplementation(function () {
            return origSetTitle.call(this, 'Request LoA');
        });
        const btnInt = { customId: 'staff-mgmt_board-req_loa', member, user: member.user, reply: jest.fn(), showModal: jest.fn() };
        try {
            await staffStatus.handleBoardRequestButton(client, btnInt);
        } finally {
            titleSpy.mockRestore();
        }
        const modalJson = btnInt.showModal.mock.calls[0][0].toJSON();
        const inputs = modalJson.components.map(row => row.components[0]);
        expect(inputs.find(inp => inp.custom_id === 'reason').max_length).toBe(1000);
        expect(inputs.find(inp => inp.custom_id === 'note').max_length).toBe(1000);
    });

    test('atomic status approve and extension double-click guards', async () => {
        const sup = makeMember('sup1', ['sup']);
        const req = {
            id: 10,
            userId: 'u1',
            type: 'LOA',
            status: 'PENDING',
            startDate: new Date(),
            endDate: new Date(Date.now() + 86400000),
            update: jest.fn()
        };
        const client = makeStatusClient({
            LoaRequest: {
                findByPk: jest.fn().mockResolvedValue(req),
                update: jest.fn().mockResolvedValue([0])
            }
        });

        const apprInt = {
            member: sup,
            user: sup.user,
            guild: null,
            message: { embeds: [{ title: 'Req', fields: [] }] },
            deferUpdate: jest.fn().mockResolvedValue(),
            editReply: jest.fn(),
            followUp: jest.fn(),
            reply: jest.fn()
        };
        await staffStatus.handleStatusApproveButton(client, apprInt, '10');
        expect(apprInt.followUp).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('err-req-hndl') }));

        const activeReq = { ...req, status: 'ACTIVE', endDate: new Date(Date.now() + 2 * 86400000), update: jest.fn().mockResolvedValue() };
        client.models['staff-management-system'].LoaRequest.findByPk.mockResolvedValue(activeReq);
        const extInt = {
            customId: 'staff-mgmt_ext-appr_10_2',
            member: sup,
            user: sup.user,
            guild: null,
            message: { id: 'ext-msg-1', embeds: [{ title: 'Ext', fields: [] }] },
            deferUpdate: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue(),
            followUp: jest.fn().mockResolvedValue(),
            reply: jest.fn().mockResolvedValue()
        };
        await staffStatus.handleExtensionApprove(client, extInt);
        await staffStatus.handleExtensionApprove(client, extInt);
        expect(activeReq.update).toHaveBeenCalledTimes(1);
        expect(extInt.followUp).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('err-ext-already-handled') }));
    });
});

describe('PR #210 Promotions, Infractions, Panels, ActivityChecks, AntiRaid, Reviews, Events & Defaults', () => {
    test('promotions block self-approval and atomic update race', async () => {
        const approver = makeMember('u1', ['mgmt'], { isAdmin: true, highestPos: 10 });
        const record = { id: 5, userId: 'u1', issuerId: 'u2', newRole: 'r1', status: 'PENDING' };
        const client = {
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            configurations: {
                'staff-management-system': {
                    configuration: { managementRoles: ['mgmt'] },
                    promotions: { enablePromotions: true, autoAddRole: false }
                }
            },
            models: {
                'staff-management-system': {
                    Promotion: { findByPk: jest.fn().mockResolvedValue(record), update: jest.fn().mockResolvedValue([0]) }
                }
            }
        };
        const i = { member: approver, user: approver.user, guild: null, reply: jest.fn(), deferUpdate: jest.fn(), followUp: jest.fn() };
        await promotions.handlePromotionApproveButton(client, i, 5);
        expect(i.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('err-promo-self-approve') }));

        const other = makeMember('admin', ['mgmt'], { isAdmin: true, highestPos: 10 });
        const roleObj = { id: 'r1', name: 'Role1', position: 2, managed: false };
        const guild = {
            id: 'g1',
            ownerId: 'admin',
            members: { cache: new Map([['u1', makeMember('u1', [])]]), fetch: jest.fn().mockResolvedValue(makeMember('u1', [])) },
            roles: { cache: new Map([['r1', roleObj]]), fetch: jest.fn().mockResolvedValue(roleObj) }
        };
        const i2 = { member: other, user: other.user, guild, reply: jest.fn(), deferUpdate: jest.fn(), followUp: jest.fn() };
        await promotions.handlePromotionApproveButton(client, i2, 5);
        expect(i2.followUp).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('err-promo-already-handled') }));
    });

    test('issueSuspension refuses already-suspended member and auto-termination checks bot hierarchy and saves removed roles', async () => {
        const sup = makeMember('sup', ['sup'], { highestPos: 20 });
        const target = makeMember('t1', ['staff'], { highestPos: 5 });
        const store = new Map();
        const DutyMeta = makeDutyMeta(store);
        const guild = {
            id: 'g1',
            roles: { cache: new Map([['staff', { id: 'staff', name: 'Staff', position: 5 }]]) },
            members: { me: { roles: { highest: { position: 3 } } } },
            channels: { cache: new Map() }
        };
        const client = {
            guildID: 'g1',
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'], supervisorRoles: ['sup'] },
                    infractions: { enableInfractions: true, enableSuspensions: true, enableAutoTermination: true }
                }
            },
            models: {
                'staff-management-system': {
                    StaffProfile: { findByPk: jest.fn().mockResolvedValue({ isSuspended: true }), upsert: jest.fn() },
                    Infraction: { create: jest.fn().mockResolvedValue({ caseId: 44 }) },
                    DutyMeta
                }
            }
        };

        const suspInt = { member: sup, user: sup.user, guild, deferReply: jest.fn(), editReply: jest.fn() };
        await infractions.issueSuspension(client, suspInt, target, '3d', 'test');
        expect(suspInt.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('err-susp-already') }));

        const termInt = { member: sup, user: sup.user, guild, deferReply: jest.fn(), editReply: jest.fn() };
        await infractions.issueInfraction(client, termInt, target, 'termination', 'bye');
        expect(termInt.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('err-term-role-hier') }));
        expect(client.models['staff-management-system'].Infraction.create).not.toHaveBeenCalled();

        guild.members.me.roles.highest.position = 10;
        await infractions.issueInfraction(client, termInt, target, 'termination', 'bye');
        expect(target.roles.remove).toHaveBeenCalledWith(['staff']);
        expect(JSON.parse(store.get('term_roles:44')).roleIds).toEqual(['staff']);
    });

    test('executeDataDeletion refuses deleting infractions/all while suspended and interactionCreate blocks self-deletion and defers panel buttons', async () => {
        const client = {
            guildID: 'g1',
            botReadyAt: Date.now(),
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'], managementRoles: ['mgmt'] },
                    shifts: { enableShifts: true, dutyTypes: ['Staff'] }
                }
            },
            models: {
                'staff-management-system': {
                    StaffProfile: { findByPk: jest.fn().mockResolvedValue({ isSuspended: true }) },
                    Infraction: { destroy: jest.fn() },
                    DutyMeta: makeDutyMeta()
                }
            }
        };
        await expect(panels.executeDataDeletion(client, 'u1', 'del_infractions')).rejects.toMatchObject({ code: 'USER_SUSPENDED' });

        const mgmt = makeMember('m1', ['mgmt']);
        const selfDelMenu = {
            customId: 'staff-mgmt_delete-menu_m1',
            values: ['del_infractions'],
            user: mgmt.user,
            member: mgmt,
            guild: { id: 'g1', ownerId: 'owner' },
            isButton: () => false,
            isModalSubmit: () => false,
            isStringSelectMenu: () => true,
            reply: jest.fn(),
            showModal: jest.fn()
        };
        await interactionCreate.run(client, selfDelMenu);
        expect(selfDelMenu.showModal).not.toHaveBeenCalled();
        expect(selfDelMenu.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('err-ar-self-del-inf') }));

        const panelBtn = {
            customId: 'duty-mgmt_panel-my',
            user: mgmt.user,
            member: mgmt,
            guild: { id: 'g1', ownerId: 'owner' },
            isButton: () => true,
            isModalSubmit: () => false,
            isStringSelectMenu: () => false,
            deferReply: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue()
        };
        client.models['staff-management-system'].StaffProfile.findByPk.mockResolvedValue(null);
        client.models['staff-management-system'].StaffShift = {
            findAll: jest.fn().mockResolvedValue([]),
            findOne: jest.fn().mockResolvedValue(null)
        };
        await interactionCreate.run(client, panelBtn);
        expect(panelBtn.deferReply).toHaveBeenCalledWith({ flags: expect.anything() });
        expect(panelBtn.editReply).toHaveBeenCalled();
    });

    test('endActivityCheckProcess bails when atomic update returns 0 rows', async () => {
        const client = {
            guildID: 'g1',
            guilds: { cache: { get: jest.fn() } },
            models: {
                'staff-management-system': {
                    ActivityCheck: { update: jest.fn().mockResolvedValue([0]) }
                }
            }
        };
        await activityChecks.endActivityCheckProcess(client, { id: 1, update: jest.fn() });
        expect(client.guilds.cache.get).not.toHaveBeenCalled();
    });

    test('antiRaid blocks action-locked non-exempt user from managing or self-unlocking', async () => {
        const lockedAdmin = makeMember('adm1', ['mgmt'], { isAdmin: true });
        const store = new Map([
            ['ar_user_lock:adm1:PROMOTION', JSON.stringify({ expiresAt: Date.now() + 60000 })]
        ]);
        const client = {
            guildID: 'g1',
            configurations: { 'staff-management-system': { 'anti-raid': { enableAntiRaid: true } } },
            models: { 'staff-management-system': { DutyMeta: makeDutyMeta(store) } }
        };
        expect(await antiRaid.canManageAntiRaid(client, { ownerId: 'owner' }, lockedAdmin)).toBe(false);
    });

    test('generateReviewHistoryResponse caps long comments within 1024 chars', async () => {
        const rows = Array.from({ length: 8 }, (_, idx) => ({
            id: idx + 1,
            stars: 5,
            authorId: 'a1',
            comment: 'c'.repeat(400)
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
        expect(res.embeds[0].fields[0].value.length).toBeLessThanOrEqual(1024);
    });

    test('botReady continues restoring remaining LoaRequests after one throws', async () => {
        const badReq = { id: 1, status: 'SCHEDULED', startDate: new Date(Date.now() + 86400000), endDate: new Date(Date.now() + 2 * 86400000) };
        const goodReq = { id: 2, status: 'ACTIVE', startDate: new Date(Date.now() - 1000), endDate: new Date(Date.now() + 2 * 86400000) };
        const origSchedule = schedule.scheduleJob;
        let calls = 0;
        schedule.scheduleJob = jest.fn(() => {
            calls++;
            if (calls === 1) throw new Error('boom');
            return { cancel: jest.fn() };
        });
        try {
            const client = {
                guildID: 'g1',
                logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn() },
                guilds: { cache: new Map() },
                configurations: { 'staff-management-system': {} },
                models: {
                    'staff-management-system': {
                        LoaRequest: { findAll: jest.fn().mockResolvedValue([badReq, goodReq]) }
                    }
                }
            };
            await botReady.run(client);
            expect(client.logger.error).toHaveBeenCalledWith(expect.stringContaining('log-loa-restore-fail'));
            expect(calls).toBeGreaterThanOrEqual(2);
        } finally {
            schedule.scheduleJob = origSchedule;
        }
    });

    test('guildMemberRemove subtracts totalBreakSeconds from shift duration', async () => {
        const openShift = {
            startTime: new Date(Date.now() - 3600000),
            totalBreakSeconds: 600,
            update: jest.fn().mockResolvedValue()
        };
        const client = {
            guildID: 'g1',
            logger: { error: jest.fn() },
            models: {
                'staff-management-system': {
                    StaffShift: { findAll: jest.fn().mockResolvedValue([openShift]) },
                    StaffProfile: {
                        findByPk: jest.fn().mockResolvedValue({ onBreak: false, breakStartTime: null }),
                        update: jest.fn().mockResolvedValue()
                    }
                }
            }
        };
        await guildMemberRemove.run(client, { id: 'u1', guild: { id: 'g1' } });
        const saved = openShift.update.mock.calls[0][0];
        expect(saved.duration).toBeGreaterThanOrEqual(2995);
        expect(saved.duration).toBeLessThanOrEqual(3005);
    });

    test('config defaults match PR #210 review comments', () => {
        expect(acConfig.content.find(f => f.name === 'autoEndWhenAllResponded').default).toBe(false);
        expect(revConfig.content.find(f => f.name === 'dmReviewedStaff').default).toBe(false);
        expect(revConfig.content.find(f => f.name === 'allowSayThanks').default).toBe(false);
    });
});
