jest.mock('../../src/functions/localize', () => ({
    localize: jest.fn((section, key, params) => {
        if (!params) return `${section}.${key}`;
        return `${section}.${key}:${JSON.stringify(params)}`;
    })
}));

jest.mock('../../src/functions/helpers', () => ({
    embedTypeV2: jest.fn(async (tpl) => tpl ? { content: 'dm' } : null),
    embedTypeUntrusted: jest.fn(async (tpl) => tpl ? { embeds: [{ title: 'Announcement' }] } : null),
    dateToDiscordTimestamp: jest.fn((d, style) => `<t:${Math.floor(new Date(d).getTime() / 1000)}:${style}>`),
    safeSetFooter: jest.fn((embed) => embed)
}));

const {
    checkHierarchySafeguard,
    issueInfraction,
    issueSuspension
} = require('../../modules/staff-management-system/core/infractions');
const {
    canApprovePromotion,
    shouldRequireApproval,
    promoteUser,
    handlePromotionApproveButton,
    handlePromotionDenyButton,
    handlePromotionDenySubmit
} = require('../../modules/staff-management-system/core/promotions');
const {
    getDeletionCooldown,
    setDeletionCooldown
} = require('../../modules/staff-management-system/core/panels');

function makeRoleCollection(roles) {
    const map = new Map(roles.map(r => [r.id, r]));
    map.some = (fn) => [...map.values()].some(fn);
    map.filter = (fn) => [...map.values()].filter(fn);
    return map;
}

function makeMember(id, roles, { isAdmin = false, highestPos } = {}) {
    const roleMap = makeRoleCollection(roles);
    const highest = highestPos !== undefined
        ? { position: highestPos }
        : roles.reduce((best, r) => (!best || r.position > best.position ? r : best), { position: 0 });
    return {
        id,
        user: {
            id,
            tag: `user-${id}`,
            username: `user-${id}`,
            toString: () => `<@${id}>`,
            displayAvatarURL: () => `https://cdn.example/${id}.png`,
            send: jest.fn(async () => {})
        },
        roles: {
            cache: roleMap,
            highest,
            add: jest.fn(async () => {}),
            remove: jest.fn(async () => {})
        },
        permissions: {
            has: jest.fn((perm) => perm === 'Administrator' && isAdmin)
        }
    };
}

function makeClient(configOverrides = {}) {
    const metaStore = new Map();
    const promotionRows = new Map();
    let promoSeq = 1;
    let infSeq = 1;

    const DutyMeta = {
        findByPk: jest.fn(async (key) => metaStore.has(key) ? { key, value: metaStore.get(key) } : null),
        upsert: jest.fn(async ({ key, value }) => { metaStore.set(key, value); })
    };

    const Infraction = {
        create: jest.fn(async (data) => ({
            caseId: infSeq++,
            ...data,
            update: jest.fn(async function (patch) { Object.assign(this, patch); return this; })
        }))
    };

    const Promotion = {
        create: jest.fn(async (data) => {
            const row = {
                id: promoSeq++,
                status: 'APPROVED',
                ...data,
                update: jest.fn(async function (patch) { Object.assign(this, patch); return this; }),
                destroy: jest.fn(async function () { promotionRows.delete(this.id); })
            };
            promotionRows.set(row.id, row);
            return row;
        }),
        findByPk: jest.fn(async (id) => promotionRows.get(Number(id)) || null)
    };

    const StaffProfile = {
        upsert: jest.fn(async () => {})
    };

    return {
        _metaStore: metaStore,
        _promotionRows: promotionRows,
        guildID: 'g1',
        logger: {
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn()
        },
        configurations: {
            'staff-management-system': {
                configuration: {
                    staffRoles: ['r-staff', 'r-mod'],
                    supervisorRoles: ['r-sup'],
                    managementRoles: ['r-mgmt'],
                    generalLogChannel: 'c-log',
                    ...(configOverrides.configuration || {})
                },
                infractions: {
                    enableInfractions: true,
                    enableSuspensions: true,
                    enableHierarchySafeguard: true,
                    enableAutoTermination: false,
                    terminationBaseRole: '',
                    infractionLogChannel: 'c-inf',
                    infractionMessage: { embeds: [{}] },
                    suspensionMessage: { embeds: [{}] },
                    dmInfractedUser: false,
                    ...(configOverrides.infractions || {})
                },
                promotions: {
                    enablePromotions: true,
                    autoAddRole: true,
                    requirePromotionApproval: false,
                    promotionApprovalTier: 'Management',
                    promotionApprovalChannel: 'c-appr',
                    promotionApprovalExemptRoles: [],
                    promotionApprovalExemptUsers: [],
                    promotionsChannel: 'c-promo',
                    promotionMessage: { embeds: [{}] },
                    dmPromotedUser: false,
                    ...(configOverrides.promotions || {})
                }
            }
        },
        models: {
            'staff-management-system': {
                DutyMeta,
                Infraction,
                Promotion,
                StaffProfile
            }
        },
        users: {
            fetch: jest.fn(async (id) => ({
                id,
                username: `user-${id}`,
                tag: `user-${id}`,
                toString: () => `<@${id}>`,
                displayAvatarURL: () => `https://cdn.example/${id}.png`
            }))
        }
    };
}

function makeInteraction(member, guild, overrides = {}) {
    return {
        user: member.user,
        member,
        guild,
        options: { getChannel: () => null },
        deferReply: jest.fn(async () => {}),
        editReply: jest.fn(async () => {}),
        reply: jest.fn(async () => {}),
        deferUpdate: jest.fn(async () => {}),
        followUp: jest.fn(async () => {}),
        showModal: jest.fn(async () => {}),
        fields: { getTextInputValue: jest.fn(() => '') },
        ...overrides
    };
}

describe('Role hierarchy safeguard', () => {
    test('checkHierarchySafeguard blocks equal/higher, allows lower, Admin bypass, disabled toggle', () => {
        const cfgOn = { enableHierarchySafeguard: true };
        const cfgOff = { enableHierarchySafeguard: false };
        const sup = makeMember('1', [{ id: 'r-sup', position: 10 }]);
        const peer = makeMember('2', [{ id: 'r-sup', position: 10 }]);
        const higher = makeMember('3', [{ id: 'r-mgmt', position: 20 }]);
        const lower = makeMember('4', [{ id: 'r-staff', position: 5 }]);
        const admin = makeMember('5', [{ id: 'r-staff', position: 1 }], { isAdmin: true });

        expect(checkHierarchySafeguard(cfgOn, sup, peer)).toBe(false);
        expect(checkHierarchySafeguard(cfgOn, sup, higher)).toBe(false);
        expect(checkHierarchySafeguard(cfgOn, sup, lower)).toBe(true);
        expect(checkHierarchySafeguard(cfgOn, admin, higher)).toBe(true);
        expect(checkHierarchySafeguard(cfgOff, sup, higher)).toBe(true);
    });

    test('issueInfraction and issueSuspension enforce safeguard', async () => {
        const client = makeClient();
        const guild = {
            id: 'g1',
            roles: { cache: new Map() },
            channels: { fetch: jest.fn(async () => null) }
        };
        const sup = makeMember('sup1', [{ id: 'r-sup', position: 10 }]);
        const higher = makeMember('mgr1', [{ id: 'r-mgmt', position: 20 }]);

        const infInt = makeInteraction(sup, guild);
        await issueInfraction(client, infInt, higher, 'Warning', 'test', null);
        expect(infInt.editReply).toHaveBeenCalledWith({
            content: 'staff-management-system.err-inf-hierarchy'
        });
        expect(client.models['staff-management-system'].Infraction.create).not.toHaveBeenCalled();

        const suspInt = makeInteraction(sup, guild);
        await issueSuspension(client, suspInt, higher, '3d', 'test');
        expect(suspInt.editReply).toHaveBeenCalledWith({
            content: 'staff-management-system.err-inf-hierarchy'
        });
        expect(client.models['staff-management-system'].Infraction.create).not.toHaveBeenCalled();
    });
});

describe('Automated termination', () => {
    const baseRoles = [
        { id: 'r-member', position: 1, managed: false },
        { id: 'r-staff', position: 5, managed: false },
        { id: 'r-mod', position: 10, managed: false },
        { id: 'r-bot', position: 12, managed: true },
        { id: 'r-sup', position: 15, managed: false },
        { id: 'g1', position: 0, managed: false }
    ];

    test('does not strip roles or ignore expiry when enableAutoTermination is false', async () => {
        const client = makeClient({ infractions: { enableAutoTermination: false } });
        const sent = { url: 'https://discord.com/channels/g1/c-inf/1' };
        const guild = {
            id: 'g1',
            roles: { cache: makeRoleCollection(baseRoles) },
            channels: { fetch: jest.fn(async () => ({ send: jest.fn(async () => sent) })) }
        };
        const issuer = makeMember('mgr', [{ id: 'r-mgmt', position: 30 }]);
        const target = makeMember('t1', baseRoles);
        const interaction = makeInteraction(issuer, guild);

        await issueInfraction(client, interaction, target, 'Termination', 'leaving', '30d');
        expect(target.roles.remove).not.toHaveBeenCalled();
        const created = client.models['staff-management-system'].Infraction.create.mock.calls[0][0];
        expect(created.expiresAt).toBeInstanceOf(Date);
    });

    test('strips roles >= terminationBaseRole, ignores managed/@everyone, forces expiresAt=null, logs info', async () => {
        const client = makeClient({
            infractions: { enableAutoTermination: true, terminationBaseRole: 'r-mod' }
        });
        const sent = { url: 'https://discord.com/channels/g1/c-inf/2' };
        const guild = {
            id: 'g1',
            roles: { cache: makeRoleCollection(baseRoles) },
            channels: { fetch: jest.fn(async () => ({ send: jest.fn(async () => sent) })) }
        };
        const issuer = makeMember('mgr', [{ id: 'r-mgmt', position: 30 }]);
        const target = makeMember('t1', baseRoles);
        const interaction = makeInteraction(issuer, guild);

        await issueInfraction(client, interaction, target, 'Termination', 'policy violation', '14d');
        expect(target.roles.remove).toHaveBeenCalledWith(['r-mod', 'r-sup']);
        const created = client.models['staff-management-system'].Infraction.create.mock.calls[0][0];
        expect(created.expiresAt).toBeNull();
        expect(client.logger.info).toHaveBeenCalledWith(expect.stringContaining('log-auto-term'));
        expect(interaction.editReply.mock.calls[0][0].content).toContain('succ-term-roles');
    });

    test('falls back to lowest configured staffRole when terminationBaseRole is empty', async () => {
        const client = makeClient({
            infractions: { enableAutoTermination: true, terminationBaseRole: '' }
        });
        const guild = {
            id: 'g1',
            roles: { cache: makeRoleCollection(baseRoles) },
            channels: { fetch: jest.fn(async () => null) }
        };
        const issuer = makeMember('mgr', [{ id: 'r-mgmt', position: 30 }]);
        const target = makeMember('t1', baseRoles);
        const interaction = makeInteraction(issuer, guild);

        await issueInfraction(client, interaction, target, 'termination', 'bad behavior', null);
        expect(target.roles.remove).toHaveBeenCalledWith(['r-staff', 'r-mod', 'r-sup']);
    });
});

describe('Promotion approval system', () => {
    test('canApprovePromotion and shouldRequireApproval respect tier and exemptions', () => {
        const general = {
            staffRoles: ['r-staff'],
            supervisorRoles: ['r-sup'],
            managementRoles: ['r-mgmt']
        };
        const cfg = {
            requirePromotionApproval: true,
            promotionApprovalTier: 'Management',
            promotionApprovalExemptRoles: ['r-exempt'],
            promotionApprovalExemptUsers: ['u-exempt']
        };
        const sup = makeMember('u-sup', [{ id: 'r-sup', position: 10 }]);
        const mgmt = makeMember('u-mgmt', [{ id: 'r-mgmt', position: 20 }]);
        const exemptRole = makeMember('u-er', [{ id: 'r-sup', position: 10 }, { id: 'r-exempt', position: 11 }]);
        const exemptUser = makeMember('u-exempt', [{ id: 'r-sup', position: 10 }]);
        const admin = makeMember('u-admin', [{ id: 'r-staff', position: 5 }], { isAdmin: true });

        expect(shouldRequireApproval(sup, general, cfg)).toBe(true);
        expect(shouldRequireApproval(mgmt, general, cfg)).toBe(false);
        expect(shouldRequireApproval(exemptRole, general, cfg)).toBe(false);
        expect(shouldRequireApproval(exemptUser, general, cfg)).toBe(false);

        const adminTierCfg = { ...cfg, promotionApprovalTier: 'Administrator' };
        expect(canApprovePromotion(mgmt, general, adminTierCfg)).toBe(false);
        expect(canApprovePromotion(admin, general, adminTierCfg)).toBe(true);
        expect(shouldRequireApproval(mgmt, general, adminTierCfg)).toBe(true);
        expect(shouldRequireApproval(admin, general, adminTierCfg)).toBe(false);
    });

    test('pending -> approve adds role, announces, updates embed, rejects duplicate clicks', async () => {
        const client = makeClient({
            promotions: { requirePromotionApproval: true, promotionApprovalTier: 'Management' }
        });
        const apprSend = jest.fn(async () => ({ id: 'm-appr' }));
        const promoSend = jest.fn(async () => ({ url: 'https://discord.com/channels/g1/c-promo/9' }));
        const newRole = { id: 'r-mod', name: 'Mod', position: 10, toString: () => '<@&r-mod>' };
        const target = makeMember('target1', [{ id: 'r-staff', position: 5 }]);
        const sup = makeMember('sup1', [{ id: 'r-sup', position: 15 }]);
        const mgmt = makeMember('mgr1', [{ id: 'r-mgmt', position: 25 }]);
        const guild = {
            id: 'g1',
            members: {
                me: { roles: { highest: { position: 50 } } },
                fetch: jest.fn(async (id) => (id === 'target1' ? target : null))
            },
            roles: {
                cache: new Map([['r-mod', newRole]]),
                fetch: jest.fn(async () => newRole)
            },
            channels: {
                fetch: jest.fn(async (id) => {
                    if (id === 'c-appr') return { id: 'c-appr', send: apprSend };
                    if (id === 'c-promo') return { id: 'c-promo', send: promoSend };
                    return null;
                })
            }
        };

        const createInt = makeInteraction(sup, guild);
        await promoteUser(client, createInt, target, newRole, 'Great work');
        expect(target.roles.add).not.toHaveBeenCalled();
        expect(promoSend).not.toHaveBeenCalled();
        expect(apprSend).toHaveBeenCalledTimes(1);
        const rec = client._promotionRows.get(1);
        expect(rec.status).toBe('PENDING');
        expect(rec.approvalMessageId).toBe('m-appr');
        expect(createInt.editReply.mock.calls[0][0].content).toContain('succ-promo-pending');

        const apprInt = makeInteraction(mgmt, guild, {
            message: { embeds: [{ title: 'Promotion approval #1', description: 'desc' }] }
        });
        await handlePromotionApproveButton(client, apprInt, 1);
        expect(target.roles.add).toHaveBeenCalledWith(newRole);
        expect(promoSend).toHaveBeenCalledTimes(1);
        expect(rec.status).toBe('APPROVED');
        expect(rec.approverId).toBe('mgr1');
        expect(apprInt.editReply).toHaveBeenCalledWith(expect.objectContaining({ components: [] }));
        expect(client.logger.info).toHaveBeenCalledWith(expect.stringContaining('log-promo-approved'));

        // Re-click rejected
        const dupInt = makeInteraction(mgmt, guild);
        await handlePromotionApproveButton(client, dupInt, 1);
        expect(dupInt.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: 'staff-management-system.err-promo-already-handled'
        }));
    });

    test('deny button opens modal and submit updates embed to red and marks DENIED', async () => {
        const client = makeClient({
            promotions: { requirePromotionApproval: true, promotionApprovalTier: 'Management' }
        });
        await client.models['staff-management-system'].Promotion.create({
            userId: 't2',
            issuerId: 'sup1',
            newRole: 'r-mod',
            reason: 'Asked nicely',
            status: 'PENDING'
        });
        const mgmt = makeMember('mgr1', [{ id: 'r-mgmt', position: 25 }]);
        const guild = { id: 'g1', roles: { cache: new Map() }, channels: { fetch: jest.fn() } };

        const btnInt = makeInteraction(mgmt, guild);
        await handlePromotionDenyButton(client, btnInt, 1);
        expect(btnInt.showModal).toHaveBeenCalledTimes(1);

        const subInt = makeInteraction(mgmt, guild, {
            message: { embeds: [{ title: 'Promotion approval #1', description: 'desc' }] },
            fields: { getTextInputValue: jest.fn(() => 'Not ready yet') }
        });
        await handlePromotionDenySubmit(client, subInt, 1);
        const rec = client._promotionRows.get(1);
        expect(rec.status).toBe('DENIED');
        expect(rec.approverId).toBe('mgr1');
        expect(subInt.deferUpdate).toHaveBeenCalled();
        const edited = subInt.editReply.mock.calls[0][0];
        expect(edited.components).toEqual([]);
        expect(edited.embeds[0].color).toBe(0xE74C3C);
        expect(client.logger.info).toHaveBeenCalledWith(expect.stringContaining('log-promo-denied'));
    });

    test('approve button enforces approver role hierarchy (owner exempt) and rejects managed roles', async () => {
        const client = makeClient({
            promotions: { requirePromotionApproval: true, promotionApprovalTier: 'Management', autoAddRole: true }
        });
        await client.models['staff-management-system'].Promotion.create({
            userId: 'target1',
            issuerId: 'sup1',
            newRole: 'r-high',
            reason: 'Need higher',
            status: 'PENDING'
        });
        const highRole = { id: 'r-high', name: 'Admin', position: 30, managed: false, toString: () => '<@&r-high>' };
        const target = makeMember('target1', [{ id: 'r-staff', position: 5 }]);
        const mgmt = makeMember('mgr1', [{ id: 'r-mgmt', position: 25 }]);
        const owner = makeMember('owner1', [{ id: 'r-staff', position: 5 }], { isAdmin: true });
        const guild = {
            id: 'g1',
            ownerId: 'owner1',
            members: {
                me: { roles: { highest: { position: 50 } } },
                fetch: jest.fn(async (id) => (id === 'target1' ? target : null))
            },
            roles: {
                cache: new Map([['r-high', highRole]]),
                fetch: jest.fn(async () => highRole)
            },
            channels: { fetch: jest.fn(async () => null) }
        };

        const lowApprInt = makeInteraction(mgmt, guild);
        await handlePromotionApproveButton(client, lowApprInt, 1);
        expect(lowApprInt.followUp).toHaveBeenCalledWith(expect.objectContaining({
            content: 'staff-management-system.err-promo-role-hier'
        }));
        expect(target.roles.add).not.toHaveBeenCalled();

        // Owner can approve despite lower role position
        const ownerInt = makeInteraction(owner, guild, {
            message: { embeds: [{ title: 'Promotion approval #1', description: 'desc' }] }
        });
        await handlePromotionApproveButton(client, ownerInt, 1);
        expect(target.roles.add).toHaveBeenCalledWith(highRole);

        // Managed role rejected on approval even for owner
        await client.models['staff-management-system'].Promotion.create({
            userId: 'target1',
            issuerId: 'sup1',
            newRole: 'r-managed',
            reason: 'Bot role',
            status: 'PENDING'
        });
        const managedRole = { id: 'r-managed', name: 'Managed', position: 1, managed: true, toString: () => '<@&r-managed>' };
        guild.roles.cache.set('r-managed', managedRole);
        const managedInt = makeInteraction(owner, guild);
        await handlePromotionApproveButton(client, managedInt, 2);
        expect(managedInt.followUp).toHaveBeenCalledWith(expect.objectContaining({
            content: 'staff-management-system.err-promo-managed-role'
        }));
    });
});

describe('Per-user data deletion cooldowns', () => {
    test('individual feature deletion sets a 24h cooldown only for that user and feature', async () => {
        const client = makeClient();
        const expiry = await setDeletionCooldown(client, 'u1', 'del_infractions');
        const diffHours = (expiry.getTime() - Date.now()) / (60 * 60 * 1000);
        expect(diffHours).toBeGreaterThan(23.9);
        expect(diffHours).toBeLessThanOrEqual(24.01);

        expect(await getDeletionCooldown(client, 'u1', 'del_infractions')).toBeInstanceOf(Date);
        expect(await getDeletionCooldown(client, 'u1', 'del_reviews')).toBeNull();
        expect(await getDeletionCooldown(client, 'u2', 'del_infractions')).toBeNull();
    });

    test('del_all sets a 168h cooldown blocking both del_all and individual features only for that user', async () => {
        const client = makeClient();
        const expiry = await setDeletionCooldown(client, 'u1', 'del_all');
        const diffHours = (expiry.getTime() - Date.now()) / (60 * 60 * 1000);
        expect(diffHours).toBeGreaterThan(167.9);
        expect(diffHours).toBeLessThanOrEqual(168.01);

        expect(await getDeletionCooldown(client, 'u1', 'del_all')).toBeInstanceOf(Date);
        expect(await getDeletionCooldown(client, 'u1', 'del_infractions')).toBeInstanceOf(Date);
        expect(await getDeletionCooldown(client, 'u2', 'del_all')).toBeNull();
        expect(await getDeletionCooldown(client, 'u2', 'del_infractions')).toBeNull();
    });

    test('expired cooldown returns null', async () => {
        const client = makeClient();
        client._metaStore.set('del_cd:u1:del_infractions', String(Date.now() - 1000));
        expect(await getDeletionCooldown(client, 'u1', 'del_infractions')).toBeNull();
    });
});
