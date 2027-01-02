/*
 * Regression tests for the deep security & edge-case audit fixes across
 * staff-management-system.
 */

const { Op } = require('sequelize');
const infractions = require('../../modules/staff-management-system/core/infractions');
const promotions = require('../../modules/staff-management-system/core/promotions');
const antiRaid = require('../../modules/staff-management-system/core/antiRaid');
const duty = require('../../modules/staff-management-system/core/duty');
const panels = require('../../modules/staff-management-system/core/panels');
const staffStatus = require('../../modules/staff-management-system/core/staffStatus');
const activityChecks = require('../../modules/staff-management-system/core/activityChecks');
const reviews = require('../../modules/staff-management-system/core/reviews');
const healthCheck = require('../../modules/staff-management-system/core/healthCheck');
const interactionCreate = require('../../modules/staff-management-system/events/interactionCreate');
const { filterManageableRoleIds } = require('../../modules/staff-management-system/core/localHelpers');

function makeRoleMap(entries) {
    const map = new Map(entries.map(r => [r.id, r]));
    return {
        get: (id) => map.get(id),
        has: (id) => map.has(id),
        some: (fn) => Array.from(map.values()).some(fn),
        filter: (fn) => {
            const kept = Array.from(map.values()).filter(fn);
            return {
                map: (m) => kept.map(m),
                filter: (f2) => makeRoleMap(kept).filter(f2),
                values: () => kept.values(),
                length: kept.length
            };
        },
        values: () => map.values(),
        get size() { return map.size; }
    };
}

function makeMember(id, { roles = [], isAdmin = false, highestPos = 10, bot = false, guild = null } = {}) {
    const roleMap = makeRoleMap(roles);
    return {
        id,
        guild,
        user: {
            id,
            username: id,
            tag: id,
            bot,
            toString: () => `<@${id}>`,
            displayAvatarURL: () => 'https://example.com/a.png',
            send: jest.fn().mockResolvedValue()
        },
        permissions: { has: (p) => isAdmin && p === 'Administrator' },
        roles: {
            cache: roleMap,
            highest: { position: highestPos },
            add: jest.fn().mockResolvedValue(),
            remove: jest.fn().mockResolvedValue()
        }
    };
}

function makeMetaStore() {
    const store = new Map();
    return {
        store,
        model: {
            findByPk: jest.fn(async (key) => (store.has(key) ? { key, value: store.get(key) } : null)),
            findAll: jest.fn(async (opts = {}) => {
                const like = opts?.where?.key?.[Op.like];
                const prefix = typeof like === 'string' ? like.replace(/%$/, '') : null;
                const rows = [];
                for (const [key, value] of store.entries()) {
                    if (!prefix || key.startsWith(prefix)) rows.push({ key, value });
                }
                return rows;
            }),
            upsert: jest.fn(async ({ key, value }) => {
                store.set(key, value);
                return [{ key, value }, true];
            }),
            destroy: jest.fn(async ({ where }) => {
                if (where?.key && typeof where.key === 'string') {
                    return store.delete(where.key) ? 1 : 0;
                }
                return 0;
            })
        }
    };
}

describe('Audit fixes: infractions, suspensions, auto-termination & role filtering', () => {
    test('filterManageableRoleIds skips deleted, managed, and above-bot roles', async () => {
        const guild = {
            id: 'g1',
            members: { me: { roles: { highest: { position: 20 } } } },
            roles: {
                cache: makeRoleMap([
                    { id: 'r-ok', position: 10, managed: false },
                    { id: 'r-managed', position: 10, managed: true },
                    { id: 'r-high', position: 25, managed: false }
                ])
            }
        };
        const res = await filterManageableRoleIds(guild, ['r-ok', 'r-managed', 'r-high', 'r-deleted']);
        expect(res.validIds).toEqual(['r-ok']);
        expect(res.skippedIds).toEqual(['r-managed', 'r-high', 'r-deleted']);
    });

    test('rejects bots on infractions, suspensions, and promotions', async () => {
        const botMember = makeMember('bot1', { bot: true });
        const sup = makeMember('sup1', { roles: [{ id: 'sup', position: 15 }], highestPos: 15 });
        const client = {
            guildID: 'g1',
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'], supervisorRoles: ['sup'], managementRoles: ['mgmt'] },
                    infractions: { enableInfractions: true, enableSuspensions: true },
                    promotions: { enablePromotions: true }
                }
            },
            models: { 'staff-management-system': {} }
        };
        const makeInt = () => ({
            guild: { id: 'g1', ownerId: 'owner1' },
            member: sup,
            user: sup.user,
            deferReply: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue()
        });

        const i1 = makeInt();
        await infractions.issueInfraction(client, i1, botMember, 'Warning', 'test');
        expect(i1.editReply).toHaveBeenCalledWith({ content: 'staff-management-system.err-bot-target' });

        const i2 = makeInt();
        await infractions.issueSuspension(client, i2, botMember, '7d', 'test');
        expect(i2.editReply).toHaveBeenCalledWith({ content: 'staff-management-system.err-bot-target' });

        const i3 = makeInt();
        await promotions.promoteUser(client, i3, botMember, { id: 'r1', position: 5, managed: false }, 'test');
        expect(i3.editReply).toHaveBeenCalledWith({ content: 'staff-management-system.err-bot-target' });
    });

    test('guild owner may self-infract and owner suspension/auto-termination do not alter roles or suspension state', async () => {
        const staffRole = { id: 'staff', position: 5, managed: false };
        const owner = makeMember('owner1', { roles: [staffRole], isAdmin: true, highestPos: 50 });
        const guild = {
            id: 'g1',
            ownerId: 'owner1',
            members: { me: { roles: { highest: { position: 40 } } }, fetch: jest.fn().mockResolvedValue(owner) },
            roles: { cache: makeRoleMap([staffRole]) },
            channels: { cache: new Map(), fetch: jest.fn().mockResolvedValue(null) }
        };
        const profileUpsert = jest.fn().mockResolvedValue();
        const profileUpdate = jest.fn().mockResolvedValue();
        const infCreate = jest.fn().mockResolvedValue({ caseId: 1, update: jest.fn().mockResolvedValue() });
        const client = {
            guildID: 'g1',
            strings: { footer: 'f' },
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'], supervisorRoles: ['sup'], managementRoles: ['mgmt'] },
                    infractions: { enableInfractions: true, enableSuspensions: true, enableAutoTermination: true, suspensionRole: 'susp' },
                    'anti-raid': { enableAntiRaid: false }
                }
            },
            models: {
                'staff-management-system': {
                    Infraction: { create: infCreate, update: jest.fn().mockResolvedValue([0]) },
                    StaffProfile: { findByPk: jest.fn().mockResolvedValue(null), upsert: profileUpsert, update: profileUpdate },
                    DutyMeta: makeMetaStore().model
                }
            }
        };

        const suspInt = {
            guild,
            member: owner,
            user: owner.user,
            deferReply: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue()
        };
        await infractions.issueSuspension(client, suspInt, owner, '3d', 'self test');
        expect(infCreate).toHaveBeenCalledTimes(1);
        expect(owner.roles.remove).not.toHaveBeenCalled();
        expect(owner.roles.add).not.toHaveBeenCalled();
        expect(profileUpsert).not.toHaveBeenCalled();

        const termInt = {
            guild,
            member: owner,
            user: owner.user,
            deferReply: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue()
        };
        await infractions.issueInfraction(client, termInt, owner, 'Termination', 'self term test');
        expect(infCreate).toHaveBeenCalledTimes(2);
        expect(owner.roles.remove).not.toHaveBeenCalled();
    });

    test('auto-terminating a suspended member merges suspendedRoles into term_roles and clears suspension', async () => {
        const staffRole = { id: 'staff', position: 5, managed: false };
        const sup = makeMember('sup1', { roles: [{ id: 'sup', position: 30 }], highestPos: 30 });
        const target = makeMember('t1', { roles: [staffRole], highestPos: 5 });
        const guild = {
            id: 'g1',
            ownerId: 'owner1',
            members: { me: { roles: { highest: { position: 40 } } }, fetch: jest.fn().mockResolvedValue(target) },
            roles: { cache: makeRoleMap([staffRole]) },
            channels: { cache: new Map(), fetch: jest.fn().mockResolvedValue(null) }
        };
        const meta = makeMetaStore();
        const profileUpdate = jest.fn().mockResolvedValue();
        const infUpdate = jest.fn().mockResolvedValue([1]);
        const client = {
            guildID: 'g1',
            strings: { footer: 'f' },
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'], supervisorRoles: ['sup'], managementRoles: ['mgmt'] },
                    infractions: { enableInfractions: true, enableAutoTermination: true, terminationBaseRole: 'staff' },
                    'anti-raid': { enableAntiRaid: false }
                }
            },
            models: {
                'staff-management-system': {
                    Infraction: {
                        create: jest.fn().mockResolvedValue({ caseId: 42, update: jest.fn().mockResolvedValue() }),
                        update: infUpdate
                    },
                    StaffProfile: {
                        findByPk: jest.fn().mockResolvedValue({ userId: 't1', isSuspended: true, suspendedRoles: JSON.stringify(['prior-role']) }),
                        update: profileUpdate
                    },
                    DutyMeta: meta.model
                }
            }
        };
        const i = {
            guild,
            member: sup,
            user: sup.user,
            deferReply: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue()
        };
        await infractions.issueInfraction(client, i, target, 'Termination', 'escalated');
        const saved = JSON.parse(meta.store.get('term_roles:42'));
        expect(saved.roleIds).toEqual(expect.arrayContaining(['staff', 'prior-role']));
        expect(profileUpdate).toHaveBeenCalledWith({ isSuspended: false, suspendedRoles: null }, { where: { userId: 't1' } });
        expect(infUpdate).toHaveBeenCalledWith({ active: false }, { where: { userId: 't1', type: 'Suspension', active: true } });
    });
});

describe('Audit fixes: panels, data deletion & interaction gating', () => {
    test('del_all deletes LoaRequest, StaffShift, removes duty/status roles, and clears review block & points', async () => {
        const member = makeMember('u1', {
            roles: [
                { id: 'on-duty', position: 5 },
                { id: 'loa-role', position: 5 },
                { id: 'ra-role', position: 5 }
            ]
        });
        const guild = {
            id: 'g1',
            members: { cache: new Map([['u1', member]]), fetch: jest.fn().mockResolvedValue(member) }
        };
        const profileUpdate = jest.fn().mockResolvedValue();
        const loaDestroy = jest.fn().mockResolvedValue(1);
        const shiftDestroy = jest.fn().mockResolvedValue(1);
        const client = {
            guildID: 'g1',
            guilds: { cache: { get: () => guild } },
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            configurations: {
                'staff-management-system': {
                    shifts: { onDutyRole: 'on-duty' },
                    status: { loaRole: 'loa-role', raRole: 'ra-role' }
                }
            },
            models: {
                'staff-management-system': {
                    Infraction: { destroy: jest.fn().mockResolvedValue(1) },
                    Promotion: { destroy: jest.fn().mockResolvedValue(1) },
                    StaffReview: { destroy: jest.fn().mockResolvedValue(1) },
                    StaffShift: { findAll: jest.fn().mockResolvedValue([]), destroy: shiftDestroy },
                    LoaRequest: { findAll: jest.fn().mockResolvedValue([]), destroy: loaDestroy },
                    ActivityCheckResponse: { destroy: jest.fn().mockResolvedValue(1) },
                    StaffProfile: {
                        findByPk: jest.fn().mockResolvedValue({ isSuspended: false, update: profileUpdate })
                    }
                }
            }
        };

        await panels.executeDataDeletion(client, 'u1', 'del_all');
        expect(shiftDestroy).toHaveBeenCalledWith({ where: { userId: 'u1' } });
        expect(loaDestroy).toHaveBeenCalledWith({ where: { userId: 'u1' } });
        expect(profileUpdate).toHaveBeenCalledWith(expect.objectContaining({
            onDuty: false,
            onBreak: false,
            activityStatus: null,
            isReviewBlocked: false,
            reviewBlockReason: null,
            reviewBlockedBy: null,
            reviewDmsEnabled: true,
            points: 0
        }));
        expect(member.roles.remove).toHaveBeenCalledWith('on-duty');
        expect(member.roles.remove).toHaveBeenCalledWith('loa-role');
        expect(member.roles.remove).toHaveBeenCalledWith('ra-role');
    });

    test('interactionCreate gates panel-menu deletion and delete-menu actions with management perm', async () => {
        const sup = makeMember('sup1', { roles: [{ id: 'sup', position: 10 }] });
        const client = {
            botReadyAt: Date.now(),
            guildID: 'g1',
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'], supervisorRoles: ['sup'], managementRoles: ['mgmt'] },
                    'anti-raid': { enableAntiRaid: false }
                }
            },
            models: { 'staff-management-system': { DutyMeta: makeMetaStore().model } }
        };

        const panelMenuInt = {
            customId: 'staff-mgmt_panel-menu_t1',
            guild: { id: 'g1' },
            user: sup.user,
            member: sup,
            values: ['deletion'],
            isStringSelectMenu: () => true,
            isModalSubmit: () => false,
            isRoleSelectMenu: () => false,
            reply: jest.fn().mockResolvedValue(),
            deferUpdate: jest.fn().mockResolvedValue()
        };
        await interactionCreate.run(client, panelMenuInt);
        expect(panelMenuInt.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: 'staff-management-system.del-no-perm'
        }));

        const deleteMenuInt = {
            customId: 'staff-mgmt_delete-menu_t1',
            guild: { id: 'g1' },
            user: sup.user,
            member: sup,
            values: ['del_shifts'],
            isStringSelectMenu: () => true,
            isModalSubmit: () => false,
            isRoleSelectMenu: () => false,
            reply: jest.fn().mockResolvedValue(),
            showModal: jest.fn().mockResolvedValue()
        };
        await interactionCreate.run(client, deleteMenuInt);
        expect(deleteMenuInt.showModal).not.toHaveBeenCalled();
        expect(deleteMenuInt.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: 'staff-management-system.del-no-perm'
        }));
    });
});

describe('Audit fixes: duty subsystem & anti-raid', () => {
    test('duty admin blocks self-targeting on addtime/removetime/voidall and requires management for voidall', async () => {
        const sup = makeMember('sup1', { roles: [{ id: 'sup', position: 15 }] });
        const mgmt = makeMember('m1', { roles: [{ id: 'mgmt', position: 25 }] });
        const client = {
            guildID: 'g1',
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'], supervisorRoles: ['sup'], managementRoles: ['mgmt'] },
                    shifts: { enableShifts: true, dutyTypes: ['Staff'] }
                }
            },
            models: { 'staff-management-system': {} }
        };

        const makeInt = (id, member) => ({
            customId: id,
            member,
            user: member.user,
            guild: { id: 'g1' },
            reply: jest.fn().mockResolvedValue(),
            showModal: jest.fn().mockResolvedValue()
        });

        // Self-target blocked on addtime & removetime & voidall
        for (const action of ['admin-addtime', 'admin-removetime', 'admin-voidall']) {
            const i = makeInt(`duty-mgmt_${action}_m1`, mgmt);
            if (action === 'admin-addtime') await duty.handleDutyAdminAddTimeButton(client, i);
            if (action === 'admin-removetime') await duty.handleDutyAdminRemoveTimeButton(client, i);
            if (action === 'admin-voidall') await duty.handleDutyAdminVoidAll(client, i);
            expect(i.reply).toHaveBeenCalledWith(expect.objectContaining({ content: 'staff-management-system.err-self-action' }));
        }

        // Supervisor denied voidall even for another user
        const supVoid = makeInt('duty-mgmt_admin-voidall_other', sup);
        await duty.handleDutyAdminVoidAll(client, supVoid);
        expect(supVoid.showModal).not.toHaveBeenCalled();
        expect(supVoid.reply).toHaveBeenCalledWith(expect.objectContaining({ content: 'staff-management-system.err-no-perm' }));
    });

    test('duty admin addtime rejects non-integer strings and removetime checks available time before anti-raid', async () => {
        const mgmt = makeMember('m1', { roles: [{ id: 'mgmt', position: 25 }] });
        const meta = makeMetaStore();
        const client = {
            guildID: 'g1',
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'], supervisorRoles: ['sup'], managementRoles: ['mgmt'] },
                    shifts: { enableShifts: true, dutyTypes: ['Staff'] },
                    'anti-raid': { enableAntiRaid: true },
                    'anti-raid-rules': [{ enabled: true, action: 'DUTY_ADMIN_ADJUST', maxActions: 1, timeframeMinutes: 10, scope: 'USER', blockDurationMinutes: 60 }]
                }
            },
            models: {
                'staff-management-system': {
                    StaffShift: { findAll: jest.fn().mockResolvedValue([{ duration: 600 }]) },
                    DutyMeta: meta.model,
                    AntiRaidEvent: { create: jest.fn().mockResolvedValue({}) }
                }
            }
        };

        const badAdd = {
            customId: 'duty-mgmt_admin-addtime-submit_other',
            member: mgmt,
            user: mgmt.user,
            guild: { id: 'g1' },
            fields: { getTextInputValue: (k) => (k === 'minutes' ? '30m' : 'Staff') },
            reply: jest.fn().mockResolvedValue()
        };
        await duty.handleDutyAdminAddTimeSubmit(client, badAdd);
        expect(badAdd.reply).toHaveBeenCalledWith(expect.objectContaining({ content: 'staff-management-system.err-inv-min' }));

        const excessRem = {
            customId: 'duty-mgmt_admin-removetime-submit_other',
            member: mgmt,
            user: mgmt.user,
            guild: { id: 'g1' },
            fields: { getTextInputValue: (k) => (k === 'minutes' ? '60' : 'Staff') },
            deferReply: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue(),
            reply: jest.fn().mockResolvedValue()
        };
        await duty.handleDutyAdminRemoveTimeSubmit(client, excessRem);
        expect(client.models['staff-management-system'].AntiRaidEvent.create).not.toHaveBeenCalled();
    });

    test('pending promotion creation does not record anti-raid PROMOTION event', async () => {
        const sup = makeMember('sup1', { roles: [{ id: 'sup', position: 15 }], highestPos: 15 });
        const target = makeMember('t1', { roles: [{ id: 'staff', position: 5 }], highestPos: 5 });
        const newRole = { id: 'r-new', name: 'Mod', position: 10, managed: false, toString: () => '<@&r-new>' };
        const arCreate = jest.fn().mockResolvedValue({});
        const client = {
            guildID: 'g1',
            strings: { footer: 'f' },
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'], supervisorRoles: ['sup'], managementRoles: ['mgmt'] },
                    promotions: { enablePromotions: true, requirePromotionApproval: true, promotionApprovalChannel: 'appr-chan' },
                    'anti-raid': { enableAntiRaid: true },
                    'anti-raid-rules': [{ enabled: true, action: 'PROMOTION', maxActions: 1, timeframeMinutes: 10, scope: 'USER', blockDurationMinutes: 60 }]
                }
            },
            models: {
                'staff-management-system': {
                    Promotion: { create: jest.fn().mockResolvedValue({ id: 9, update: jest.fn().mockResolvedValue(), destroy: jest.fn().mockResolvedValue() }) },
                    DutyMeta: makeMetaStore().model,
                    AntiRaidEvent: { create: arCreate }
                }
            }
        };
        const i = {
            guild: {
                id: 'g1',
                ownerId: 'owner1',
                members: { me: { roles: { highest: { position: 50 } } } },
                channels: {
                    cache: new Map([['appr-chan', { id: 'appr-chan', isTextBased: () => true, send: jest.fn().mockResolvedValue({ id: 'm1' }) }]]),
                    fetch: jest.fn().mockResolvedValue({ id: 'appr-chan', isTextBased: () => true, send: jest.fn().mockResolvedValue({ id: 'm1' }) })
                }
            },
            member: sup,
            user: sup.user,
            options: { getChannel: () => null },
            deferReply: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue()
        };
        await promotions.promoteUser(client, i, target, newRole, 'good job');
        expect(arCreate).not.toHaveBeenCalled();
    });

    test('anti-raid uses Op.like prefix query and blocks actor from unlocking their own SERVER lock', async () => {
        const meta = makeMetaStore();
        const atk = makeMember('atk1', { isAdmin: true });
        const events = [];
        const client = {
            guildID: 'g1',
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
            configurations: {
                'staff-management-system': {
                    configuration: { managementRoles: ['mgmt'] },
                    'anti-raid': { enableAntiRaid: true, exemptUsers: [] },
                    'anti-raid-rules': [{ enabled: true, action: 'PROMOTION', maxActions: 1, timeframeMinutes: 10, scope: 'SERVER', blockDurationMinutes: 60 }]
                }
            },
            models: {
                'staff-management-system': {
                    DutyMeta: meta.model,
                    AntiRaidEvent: {
                        create: jest.fn(async (data) => {
                            const row = { id: events.length + 1, ...data };
                            events.push(row);
                            return row;
                        }),
                        count: jest.fn(async () => events.length),
                        findAll: jest.fn(async () => events)
                    }
                }
            }
        };
        const guild = { id: 'g1', ownerId: 'owner1', channels: { cache: new Map(), fetch: jest.fn().mockResolvedValue(null) } };

        await antiRaid.checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'PROMOTION' });
        await antiRaid.checkAndRecordAntiRaid(client, { guild, actor: atk.user, action: 'PROMOTION' });
        expect(meta.store.has('ar_server_lock:PROMOTION')).toBe(true);

        await antiRaid.listActiveStates(client);
        expect(meta.model.findAll).toHaveBeenCalledWith({
            where: {
                [Op.or]: expect.arrayContaining([
                    { key: { [Op.like]: 'ar_quarantine:%' } },
                    { key: { [Op.like]: 'ar_user_lock:%' } },
                    { key: { [Op.like]: 'ar_server_lock:%' } }
                ])
            }
        });

        const selfUnlock = {
            guild,
            member: atk,
            user: atk.user,
            reply: jest.fn().mockResolvedValue(),
            update: jest.fn().mockResolvedValue()
        };
        await antiRaid.handleAntiRaidAlertUnlockButton(client, selfUnlock, 'PROMOTION', 'SERVER', '0');
        expect(selfUnlock.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: 'staff-management-system.err-ar-self-server-unlock'
        }));
    });
});

describe('Audit fixes: status, reviews, activityChecks & healthCheck', () => {
    test('handleStatusRequest rejects blank reason before creating a DB row', async () => {
        const create = jest.fn();
        const client = {
            guildID: 'g1',
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'] },
                    status: { enableStatusSystem: true, enableLoa: true, loaMaxDays: 30 }
                }
            },
            models: { 'staff-management-system': { LoaRequest: { findOne: jest.fn().mockResolvedValue(null), create } } }
        };
        const i = {
            member: makeMember('u1', { roles: [{ id: 'staff', position: 5 }] }),
            user: { id: 'u1', tag: 'u1' },
            editReply: jest.fn().mockResolvedValue()
        };
        await staffStatus.handleStatusRequest(client, i, 'LOA', '3d', '   ');
        expect(create).not.toHaveBeenCalled();
        expect(i.editReply).toHaveBeenCalledWith({ content: expect.stringContaining('err-empty-field') });
    });

    test('handleReviewThanksSubmit blocks duplicate send via atomic update', async () => {
        const author = { id: 'a1', username: 'A1', toString: () => '<@a1>', send: jest.fn().mockResolvedValue() };
        const target = makeMember('t1');
        const client = {
            guildID: 'g1',
            users: { fetch: jest.fn().mockResolvedValue(author) },
            configurations: { 'staff-management-system': { reviews: { enableReviews: true, allowSayThanks: true } } },
            models: {
                'staff-management-system': {
                    StaffReview: {
                        findByPk: jest.fn().mockResolvedValue({ id: 5, targetId: 't1', authorId: 'a1', stars: 5, thanksSent: false }),
                        update: jest.fn().mockResolvedValue([0])
                    }
                }
            }
        };
        const i = {
            user: target.user,
            message: { id: 'm1' },
            fields: { getTextInputValue: () => 'ty' },
            deferUpdate: jest.fn().mockResolvedValue(),
            reply: jest.fn().mockResolvedValue(),
            followUp: jest.fn().mockResolvedValue()
        };
        await reviews.handleReviewThanksSubmit(client, i, '5');
        expect(author.send).not.toHaveBeenCalled();
        expect(i.reply).toHaveBeenCalledWith(expect.objectContaining({ content: 'staff-management-system.err-rev-thanks-sent' }));
    });

    test('handleReviewBlockSubmit rejects self-block, owner-block, and equal/higher role targets', async () => {
        const sup = makeMember('sup1', { roles: [{ id: 'sup', position: 10 }], highestPos: 10 });
        const higher = makeMember('hi1', { roles: [{ id: 'staff', position: 20 }], highestPos: 20 });
        const guild = {
            id: 'g1',
            ownerId: 'owner1',
            members: { fetch: jest.fn(async (id) => (id === 'hi1' ? higher : null)) }
        };
        const client = {
            guildID: 'g1',
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'], supervisorRoles: ['sup'], managementRoles: ['mgmt'] },
                    reviews: { enableReviews: true }
                }
            },
            models: { 'staff-management-system': {} }
        };
        const makeInt = () => ({
            guild,
            member: sup,
            user: sup.user,
            message: { id: 'm1' },
            fields: { getTextInputValue: () => 'spam' },
            deferUpdate: jest.fn().mockResolvedValue(),
            followUp: jest.fn().mockResolvedValue(),
            reply: jest.fn().mockResolvedValue()
        });

        const selfInt = makeInt();
        await reviews.handleReviewBlockSubmit(client, selfInt, 'sup1');
        expect(selfInt.reply).toHaveBeenCalledWith(expect.objectContaining({ content: 'staff-management-system.err-rev-self-block' }));

        const ownerInt = makeInt();
        await reviews.handleReviewBlockSubmit(client, ownerInt, 'owner1');
        expect(ownerInt.reply).toHaveBeenCalledWith(expect.objectContaining({ content: 'staff-management-system.err-rev-block-owner' }));

        const hiInt = makeInt();
        await reviews.handleReviewBlockSubmit(client, hiInt, 'hi1');
        expect(hiInt.followUp).toHaveBeenCalledWith(expect.objectContaining({ content: 'staff-management-system.err-rev-block-hier' }));
    });

    test('handleViewRespondentsButton enforces showViewRespondentsButton and staff permission', async () => {
        const client = {
            guildID: 'g1',
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'] },
                    'activity-checks': { showViewRespondentsButton: false }
                }
            },
            models: { 'staff-management-system': {} }
        };
        const i = {
            member: makeMember('u1', { roles: [{ id: 'staff', position: 5 }] }),
            reply: jest.fn().mockResolvedValue()
        };
        await activityChecks.handleViewRespondentsButton(client, i, '1');
        expect(i.reply).toHaveBeenCalledWith(expect.objectContaining({ content: 'staff-management-system.err-gen-no-perm' }));
    });

    test('runHealthCheck flags managed roles and non-text channels', async () => {
        const guild = {
            id: 'g1',
            members: {
                me: {
                    permissions: { has: () => true },
                    roles: { highest: { position: 20 } }
                }
            },
            roles: {
                cache: makeRoleMap([{ id: 'r-managed', name: 'BotRole', managed: true, position: 5 }])
            },
            channels: {
                cache: new Map([['c-voice', { id: 'c-voice', name: 'voice', isTextBased: () => false, isDMBased: () => false, permissionsFor: () => ({ has: () => true }) }]]),
                fetch: jest.fn().mockResolvedValue({ id: 'c-voice', name: 'voice', isTextBased: () => false, isDMBased: () => false, permissionsFor: () => ({ has: () => true }) })
            }
        };
        const client = {
            guildID: 'g1',
            guilds: { cache: { get: () => guild } },
            logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn() },
            configurations: {
                'staff-management-system': {
                    configuration: { staffRoles: ['staff'], generalLogChannel: 'c-voice' },
                    infractions: { enableInfractions: true, enableSuspensions: true, suspensionRole: 'r-managed' }
                }
            },
            models: { 'staff-management-system': {} }
        };
        const report = await healthCheck.runStartupSelfCheck(client);
        expect(report.disabled.length).toBeGreaterThan(0);
    });
});
