const schedule = require('node-schedule');
const duty = require('../../modules/staff-management-system/core/duty');
const interactionCreate = require('../../modules/staff-management-system/events/interactionCreate');

afterEach(() => {
    for (const key of Object.keys(schedule.scheduledJobs)) {
        if (key.startsWith('staff-mgmt-shift-') || key.startsWith('staff-mgmt-duty-panel-')) {
            schedule.scheduledJobs[key].cancel();
        }
    }
    for (const timer of duty._test.boardDebounceTimers.values()) {
        clearTimeout(timer);
    }
    duty._test.boardDebounceTimers.clear();
});

function makeMember(id, tag, roleIds = [], isAdmin = false) {
    return {
        id,
        user: {
            id,
            tag,
            username: tag,
            bot: false,
            displayAvatarURL: () => 'https://example.com/a.png',
            toString: () => `<@${id}>`,
            send: jest.fn().mockResolvedValue()
        },
        roles: {
            cache: {
                some: (fn) => roleIds.some(rid => fn({ id: rid })),
                has: (rid) => roleIds.includes(rid)
            },
            add: jest.fn().mockResolvedValue(),
            remove: jest.fn().mockResolvedValue()
        },
        permissions: {
            has: (perm) => isAdmin && perm === 'Administrator'
        },
        guild: {
            roles: {
                cache: {
                    get: (rid) => ({ position: rid === 'high' ? 10 : 1 })
                }
            }
        }
    };
}

function makeBaseClient({ shiftsConfig = {}, configOverrides = {}, shiftRows = [], profileRows = [], metaRows = new Map(), members = [] } = {}) {
    const memberMap = new Map(members.map(m => [m.id, m]));
    const shifts = shiftRows;
    const profiles = profileRows;
    const meta = metaRows;

    const Shift = {
        create: jest.fn(async (data) => {
            const row = {
                id: shifts.length + 1,
                breaks: '[]',
                totalBreakSeconds: 0,
                breakCount: 0,
                autoEndCheckSent: false,
                ...data,
                update: jest.fn(async (patch) => Object.assign(row, patch)),
                destroy: jest.fn(async () => {
                    const idx = shifts.indexOf(row);
                    if (idx !== -1) shifts.splice(idx, 1);
                })
            };
            shifts.push(row);
            return row;
        }),
        findByPk: jest.fn(async (id) => shifts.find(s => s.id === id) || null),
        findOne: jest.fn(async ({ where } = {}) => shifts.find(s => {
            if (where?.userId && s.userId !== where.userId) return false;
            if (where?.endTime === null && s.endTime !== null && s.endTime !== undefined) return false;
            return true;
        }) || null),
        findAll: jest.fn(async ({ where, order } = {}) => {
            const rows = shifts.filter(s => {
                if (where?.userId && s.userId !== where.userId) return false;
                if (where?.type && s.type !== where.type) return false;
                if (where?.endTime === null && s.endTime !== null && s.endTime !== undefined) return false;
                if (where?.endTime && typeof where.endTime === 'object' && !s.endTime) return false;
                return true;
            });
            if (Array.isArray(order) && order.length > 0 && order[0][0] === 'endTime' && order[0][1] === 'DESC') {
                rows.sort((a, b) => new Date(b.endTime).getTime() - new Date(a.endTime).getTime());
            }
            return rows;
        }),
        destroy: jest.fn(async ({ where } = {}) => {
            for (let i = shifts.length - 1; i >= 0; i--) {
                const s = shifts[i];
                let match = true;
                if (where?.userId && s.userId !== where.userId) match = false;
                if (where?.endTime === null && s.endTime !== null && s.endTime !== undefined) match = false;
                if (match) shifts.splice(i, 1);
            }
        })
    };

    const Profile = {
        findByPk: jest.fn(async (id) => profiles.find(p => p.userId === id) || null),
        findAll: jest.fn(async () => profiles),
        upsert: jest.fn(async (data) => {
            const existing = profiles.find(p => p.userId === data.userId);
            if (existing) Object.assign(existing, data);
            else profiles.push({ ...data });
        }),
        update: jest.fn(async (patch, { where } = {}) => {
            for (const p of profiles) {
                if (where?.userId && p.userId !== where.userId) continue;
                if (where?.onDuty !== undefined && p.onDuty !== where.onDuty) continue;
                Object.assign(p, patch);
            }
        }),
        count: jest.fn(async ({ where } = {}) => profiles.filter(p => {
            if (where?.onBreak !== undefined && p.onBreak !== where.onBreak) return false;
            return true;
        }).length)
    };

    const DutyMeta = {
        findByPk: jest.fn(async (key) => meta.has(key) ? { key, value: meta.get(key) } : null),
        upsert: jest.fn(async ({ key, value }) => { meta.set(key, value); })
    };

    const guild = {
        id: 'guild-1',
        name: 'Test Guild',
        members: {
            cache: memberMap,
            fetch: jest.fn(async (id) => id ? (memberMap.get(id) || null) : memberMap)
        },
        channels: {
            fetch: jest.fn(async () => null)
        }
    };

    return {
        guildID: 'guild-1',
        botReadyAt: Date.now(),
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        users: {
            fetch: jest.fn(async (id) => memberMap.get(id)?.user || null)
        },
        guilds: {
            cache: new Map([['guild-1', guild]])
        },
        configurations: {
            'staff-management-system': {
                configuration: {
                    staffRoles: ['staff'],
                    supervisorRoles: ['sup'],
                    managementRoles: ['mgmt'],
                    ...configOverrides
                },
                shifts: {
                    enableShifts: true,
                    enableBreaks: true,
                    dutyTypes: ['Staff', 'Mod'],
                    logShiftChanges: false,
                    ...shiftsConfig
                }
            }
        },
        models: {
            'staff-management-system': {
                StaffShift: Shift,
                StaffProfile: Profile,
                DutyMeta
            }
        },
        _guild: guild,
        _shifts: shifts,
        _profiles: profiles,
        _meta: meta
    };
}

describe('Duty Rework', () => {
    test('Admin Remove Time rejects removal exceeding available time and shows current total', async () => {
        const target = makeMember('u1', 'UserOne', ['staff']);
        const mgmt = makeMember('m1', 'Manager', ['mgmt']);
        const shift = {
            id: 1, userId: 'u1', type: 'Staff',
            startTime: new Date('2024-01-01T00:00:00Z'),
            endTime: new Date('2024-01-01T00:30:00Z'),
            duration: 1800,
            update: jest.fn(),
            destroy: jest.fn()
        };
        const client = makeBaseClient({ shiftRows: [shift], members: [target, mgmt] });
        const interaction = {
            customId: 'duty-mgmt_admin-removetime-submit_u1',
            user: mgmt.user,
            member: mgmt,
            guild: client._guild,
            fields: {
                getTextInputValue: (k) => (k === 'minutes' ? '60' : 'Staff')
            },
            reply: jest.fn().mockResolvedValue()
        };

        await duty.handleDutyAdminRemoveTimeSubmit(client, interaction);
        expect(interaction.reply).toHaveBeenCalledTimes(1);
        const arg = interaction.reply.mock.calls[0][0];
        expect(arg.content).toContain('err-rem-exceeds');
        expect(shift.destroy).not.toHaveBeenCalled();
    });

    test('Admin Remove Time subtracts newest shifts first and clamps/destroys exhausted shifts', async () => {
        const target = makeMember('u1', 'UserOne', ['staff']);
        const mgmt = makeMember('m1', 'Manager', ['mgmt']);
        const older = {
            id: 1, userId: 'u1', type: 'Staff',
            startTime: new Date('2024-01-01T00:00:00Z'),
            endTime: new Date('2024-01-01T01:00:00Z'),
            duration: 3600
        };
        const newer = {
            id: 2, userId: 'u1', type: 'Staff',
            startTime: new Date('2024-01-02T00:00:00Z'),
            endTime: new Date('2024-01-02T00:20:00Z'),
            duration: 1200
        };
        const client = makeBaseClient({ shiftRows: [older, newer], members: [target, mgmt] });
        for (const s of client._shifts) {
            s.update = jest.fn(async (p) => Object.assign(s, p));
            s.destroy = jest.fn(async () => {
                const i = client._shifts.indexOf(s);
                if (i !== -1) client._shifts.splice(i, 1);
            });
        }
        const interaction = {
            customId: 'duty-mgmt_admin-removetime-submit_u1',
            user: mgmt.user,
            member: mgmt,
            guild: client._guild,
            fields: {
                getTextInputValue: (k) => (k === 'minutes' ? '30' : 'Staff')
            },
            reply: jest.fn().mockResolvedValue()
        };

        await duty.handleDutyAdminRemoveTimeSubmit(client, interaction);
        expect(newer.destroy).toHaveBeenCalled();
        expect(older.update).toHaveBeenCalledWith({ duration: 3000 });
    });

    test('Break button enforces maxBreakCount and disabled breaks toggle', async () => {
        const user = makeMember('u1', 'UserOne', ['staff']);
        const shift = {
            id: 1, userId: 'u1', type: 'Staff',
            startTime: new Date(Date.now() - 3600000),
            endTime: null,
            breakCount: 1,
            breaks: '[]',
            totalBreakSeconds: 0,
            update: jest.fn()
        };
        const profile = { userId: 'u1', onDuty: true, onBreak: false, breakStartTime: null };

        const clientMax = makeBaseClient({
            shiftsConfig: { enableBreaks: true, maxBreakCount: 1 },
            shiftRows: [shift],
            profileRows: [profile],
            members: [user]
        });
        const iMax = {
            customId: 'duty-mgmt_break_u1',
            user: user.user,
            guild: clientMax._guild,
            editReply: jest.fn(),
            followUp: jest.fn()
        };
        await duty.handleDutyBreakButton(clientMax, iMax);
        expect(iMax.followUp).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('err-brk-max-count')
        }));

        const clientDis = makeBaseClient({
            shiftsConfig: { enableBreaks: false },
            shiftRows: [shift],
            profileRows: [profile],
            members: [user]
        });
        const iDis = { ...iMax, followUp: jest.fn() };
        await duty.handleDutyBreakButton(clientDis, iDis);
        expect(iDis.followUp).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('err-breaks-dis')
        }));
    });

    test('interactionCreate routes DM-safe EOS report button without a guild', async () => {
        const user = makeMember('u1', 'UserOne', ['staff']);
        const shift = {
            id: 42, userId: 'u1', type: 'Staff',
            startTime: new Date('2024-01-01T00:00:00Z'),
            endTime: new Date('2024-01-01T01:00:00Z'),
            duration: 3000,
            breakCount: 1,
            breaks: JSON.stringify([{ start: '2024-01-01T00:20:00Z', end: '2024-01-01T00:30:00Z' }]),
            totalBreakSeconds: 600,
            endReason: 'AUTO_MAX_DURATION'
        };
        const client = makeBaseClient({
            shiftsConfig: { enableQuotas: true, quotaTimeframe: 'Weekly', quotas: { staff: '2' } },
            shiftRows: [shift],
            members: [user]
        });
        const dmInteraction = {
            customId: 'duty-mgmt_eos_42',
            guild: null,
            user: user.user,
            replied: false,
            deferred: false,
            reply: jest.fn().mockResolvedValue()
        };

        await interactionCreate.run(client, dmInteraction);
        expect(dmInteraction.reply).toHaveBeenCalledTimes(1);
        const embed = dmInteraction.reply.mock.calls[0][0].embeds[0];
        const fieldNames = embed.fields.map(f => f.name);
        expect(fieldNames.some(n => n.includes('eos-quota-hdr'))).toBe(true);
        const infoField = embed.fields[0].value;
        expect(infoField).toContain('duty-end-reason-auto-max');
    });

    test('Check-in button in DM resets autoEndCheckSent and disables button', async () => {
        const user = makeMember('u1', 'UserOne', ['staff']);
        const shift = {
            id: 7, userId: 'u1', type: 'Staff',
            startTime: new Date(Date.now() - 3 * 3600 * 1000),
            endTime: null,
            autoEndCheckSent: true,
            update: jest.fn(async (p) => Object.assign(shift, p))
        };
        const client = makeBaseClient({
            shiftsConfig: { autoEndShiftHours: 4 },
            shiftRows: [shift],
            members: [user]
        });
        const dmInteraction = {
            customId: 'duty-mgmt_checkin_7',
            guild: null,
            user: user.user,
            replied: false,
            deferred: false,
            update: jest.fn().mockResolvedValue()
        };

        await interactionCreate.run(client, dmInteraction);
        expect(shift.update).toHaveBeenCalledWith({ autoEndCheckSent: false });
        expect(dmInteraction.update).toHaveBeenCalledTimes(1);
        const disabledBtn = dmInteraction.update.mock.calls[0][0].components[0].components[0];
        expect(disabledBtn.disabled).toBe(true);
    });

    test('Server wipe backs up ALL staff (including 0m), DMs Discord Administrators only, enforces 24h cooldown, and recovers backup', async () => {
        const staffZero = makeMember('s0', 'ZeroStaff', ['staff'], false);
        const staffActive = makeMember('s1', 'ActiveStaff', ['staff'], false);
        const mgmtNotAdmin = makeMember('m1', 'MgmtOnly', ['mgmt'], false);
        const realAdmin = makeMember('a1', 'RealAdmin', [], true);

        const shiftCompleted = {
            id: 1, userId: 's1', type: 'Staff',
            startTime: new Date('2024-01-01T00:00:00Z'),
            endTime: new Date('2024-01-01T02:00:00Z'),
            duration: 7200
        };
        const shiftActive = {
            id: 2, userId: 's1', type: 'Staff',
            startTime: new Date(),
            endTime: null,
            breaks: '[]',
            totalBreakSeconds: 0,
            breakCount: 0,
            update: jest.fn(async (p) => Object.assign(shiftActive, p)),
            destroy: jest.fn()
        };
        const client = makeBaseClient({
            shiftRows: [shiftCompleted, shiftActive],
            profileRows: [{ userId: 's1', onDuty: true, onBreak: false, breakStartTime: null }],
            members: [staffZero, staffActive, mgmtNotAdmin, realAdmin]
        });

        const interaction = {
            customId: 'duty-mgmt_srv-wipe-submit',
            user: realAdmin.user,
            member: realAdmin,
            guild: client._guild,
            fields: {
                getTextInputValue: () => 'staff-management-system.del-conf-phrase'
            },
            reply: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue()
        };

        await duty.handleServerWipeSubmit(client, interaction);

        expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('srv-wipe-making-backup')
        }));
        // Real Discord Administrator got DM with attachment; mgmt-only did NOT
        expect(realAdmin.user.send).toHaveBeenCalledTimes(1);
        expect(mgmtNotAdmin.user.send).not.toHaveBeenCalled();
        const backupBuf = realAdmin.user.send.mock.calls[0][0].files[0].attachment;
        const backupText = backupBuf.toString('utf-8');
        expect(backupText).toContain('ZeroStaff');
        expect(backupText).toContain('ActiveStaff');

        // All shifts destroyed, wipe cooldown set
        expect(client._shifts.length).toBe(0);
        expect(client._meta.has('lastServerWipeAt')).toBe(true);
        expect(client._meta.has('lastBackup')).toBe(true);

        // Cooldown blocks second wipe
        const modalInt = {
            customId: 'duty-mgmt_srv-wipe',
            user: realAdmin.user,
            member: realAdmin,
            guild: client._guild,
            reply: jest.fn().mockResolvedValue(),
            showModal: jest.fn()
        };
        await duty.handleServerWipeModal(client, modalInt);
        expect(modalInt.showModal).not.toHaveBeenCalled();
        expect(modalInt.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('err-srv-wipe-cd')
        }));

        // Recover backup restores ActiveStaff's completed 7200s shift and the 0s shift ended before wipe
        const recoverInt = {
            customId: 'duty-mgmt_srv-recover-confirm',
            user: realAdmin.user,
            member: realAdmin,
            guild: client._guild,
            editReply: jest.fn().mockResolvedValue()
        };
        await duty.handleServerRecoverExecute(client, recoverInt);
        expect(client._shifts.length).toBe(2);
        expect(client._shifts.some(s => s.userId === 's1' && s.duration === 7200)).toBe(true);
        expect(client._meta.get('lastBackup')).toBeNull();
    });

    test('Server transfer leaves users already on target type unchanged and moves others', async () => {
        const mgmt = makeMember('m1', 'Manager', ['mgmt']);
        const s1 = { id: 1, userId: 'u1', type: 'Staff', startTime: new Date(), endTime: null, update: jest.fn(async p => Object.assign(s1, p)), destroy: jest.fn() };
        const s2 = { id: 2, userId: 'u2', type: 'Mod', startTime: new Date(), endTime: null, update: jest.fn(async p => Object.assign(s2, p)), destroy: jest.fn() };
        const client = makeBaseClient({
            shiftsConfig: { dutyTypes: ['Staff', 'Mod'] },
            shiftRows: [s1, s2],
            members: [mgmt]
        });
        const i = {
            customId: 'duty-mgmt_srv-transfer-confirm_1', // Mod
            user: mgmt.user,
            member: mgmt,
            guild: client._guild,
            editReply: jest.fn().mockResolvedValue()
        };

        await duty.handleServerTransferExecute(client, i);
        expect(s1.update).toHaveBeenCalledWith({ type: 'Mod' });
        expect(s2.update).not.toHaveBeenCalled();
    });

    test('buildDutyAdminPayload and buildServerPanelPayload use Components V2 containers with embedded dropdowns', async () => {
        const target = makeMember('u1', 'TargetUser', ['staff']);
        const mgmt = makeMember('m1', 'Manager', ['mgmt']);
        const activeShift = {
            id: 1, userId: 'u1', type: 'Staff',
            startTime: new Date(Date.now() - 600000),
            endTime: null
        };
        const client = makeBaseClient({
            shiftRows: [activeShift],
            profileRows: [{ userId: 'u1', onDuty: true, onBreak: false, breakStartTime: null }],
            members: [target, mgmt]
        });

        const adminPayload = await duty.buildDutyAdminPayload(client, target, mgmt);
        expect(adminPayload.embeds).toBeUndefined();
        expect(adminPayload.flags).toBe(32768); // MessageFlags.IsComponentsV2
        expect(adminPayload.components[0].type).toBe(17); // Container
        const adminSelectRow = adminPayload.components[0].components.find(c => c.type === 1);
        expect(adminSelectRow.components[0].type).toBe(3); // StringSelectMenu
        expect(adminSelectRow.components[0].custom_id).toBe('duty-mgmt_admin-select_u1');
        expect(adminSelectRow.components[0].options.map(o => o.value)).toEqual(
            expect.arrayContaining(['forceend', 'voidactive', 'addtime', 'removetime', 'voidall'])
        );

        const srvPayload = await duty.buildServerPanelPayload(client);
        expect(srvPayload.embeds).toBeUndefined();
        expect(srvPayload.flags).toBe(32768);
        expect(srvPayload.components[0].type).toBe(17);
        const srvSelectRow = srvPayload.components[0].components.find(c => c.type === 1);
        expect(srvSelectRow.components[0].type).toBe(3);
        expect(srvSelectRow.components[0].custom_id).toBe('duty-mgmt_srv-select');
        expect(srvSelectRow.components[0].options.map(o => o.value)).toEqual(
            expect.arrayContaining(['forceoff', 'transfer', 'voidall', 'wipe'])
        );
    });

    test('handleServerSelect opens modal directly for voidall without deferUpdate, and defers for forceoff', async () => {
        const mgmt = makeMember('m1', 'Manager', ['mgmt']);
        const client = makeBaseClient({ members: [mgmt] });

        const voidInt = {
            customId: 'duty-mgmt_srv-select',
            values: ['voidall'],
            user: mgmt.user,
            member: mgmt,
            guild: client._guild,
            showModal: jest.fn().mockResolvedValue(),
            deferUpdate: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue()
        };
        await duty.handleServerSelect(client, voidInt);
        expect(voidInt.deferUpdate).not.toHaveBeenCalled();
        expect(voidInt.showModal).toHaveBeenCalledTimes(1);

        const forceInt = {
            customId: 'duty-mgmt_srv-select',
            values: ['forceoff'],
            user: mgmt.user,
            member: mgmt,
            guild: client._guild,
            showModal: jest.fn().mockResolvedValue(),
            deferUpdate: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue()
        };
        await duty.handleServerSelect(client, forceInt);
        expect(forceInt.deferUpdate).toHaveBeenCalledTimes(1);
        expect(forceInt.editReply).toHaveBeenCalledWith(expect.objectContaining({ flags: 32768 }));
    });

    test('buildDutyManagePayload appends live quota remaining line when on duty', async () => {
        const user = makeMember('u1', 'UserOne', ['staff']);
        const activeShift = {
            id: 1, userId: 'u1', type: 'Staff',
            startTime: new Date(Date.now() - 1800 * 1000), // 30m active
            endTime: null,
            breakCount: 0,
            totalBreakSeconds: 0
        };
        const client = makeBaseClient({
            shiftsConfig: { enableQuotas: true, quotaTimeframe: 'Weekly', quotas: { staff: '2' } },
            shiftRows: [activeShift],
            profileRows: [{ userId: 'u1', onDuty: true, onBreak: false, breakStartTime: null }],
            members: [user]
        });

        const payload = await duty.buildDutyManagePayload(client, 'u1', 'Staff');
        expect(payload.embeds[0].fields[0].value).toContain('duty-quota-remaining');
    });

    test('handleDutyAdminSelect works with getter-only guild/member/user properties like BaseInteraction', async () => {
        const target = makeMember('u1', 'TargetUser', ['staff']);
        const mgmt = makeMember('m1', 'Manager', ['mgmt']);
        const client = makeBaseClient({ members: [target, mgmt] });

        const base = Object.create(null);
        Object.defineProperty(base, 'guild', { get: () => client._guild });
        Object.defineProperty(base, 'member', { get: () => mgmt });
        Object.defineProperty(base, 'user', { get: () => mgmt.user });
        base.customId = 'duty-mgmt_admin-select_u1';
        base.values = ['addtime'];
        base.deferred = false;
        base.replied = false;
        base.showModal = jest.fn().mockResolvedValue();
        base.deferUpdate = jest.fn().mockResolvedValue();
        base.editReply = jest.fn().mockResolvedValue();
        base.followUp = jest.fn().mockResolvedValue();
        base.reply = jest.fn().mockResolvedValue();

        await duty.handleDutyAdminSelect(client, base);
        expect(base.showModal).toHaveBeenCalledTimes(1);
    });
});
