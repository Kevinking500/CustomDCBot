/*
 * Tests for the /staff-management command's option wiring (commands/
 * staff-management.js), separate from the underlying business logic (which is
 * covered in managementLogic / issueActions / activityChecks tests).
 *
 *   - subcommands.infraction.issue / .suspend / .void / .history and
 *     promotion.promote / review.submit pull the right options off the
 *     interaction and forward them to the (mocked) staff-management helpers
 *   - subcommands.panel renders the user panel ephemerally
 *   - activity-check.start gates on canManageChecks (permission) before starting
 *   - autoComplete.infraction.issue.type filters configured infraction types by
 *     the focused prefix, defaulting to Warning/Strike
 *
 * The sibling staff-management module is fully mocked so we only assert the
 * command layer's plumbing.
 */

const mockLocalHelpers = {
    getConfig: (client, file) => client.configurations['staff-management-system'][file],
    applyFooter: (client, embed) => embed,
    checkStaffPermissions: jest.fn(() => true),
    canViewRecordsOf: (i, user, client = i.client) => {
        if (user && user.id === i.user.id) return true;
        return mockLocalHelpers.checkStaffPermissions(i.member, mockLocalHelpers.getConfig(client, 'configuration'), 'supervisor');
    }
};

const mockInfractions = {
    issueInfraction: jest.fn().mockResolvedValue(),
    issueSuspension: jest.fn().mockResolvedValue(),
    voidInfraction: jest.fn().mockResolvedValue(),
    getInfractionHistory: jest.fn().mockResolvedValue()
};

const mockPromotions = {
    promoteUser: jest.fn().mockResolvedValue(),
    getPromotionHistory: jest.fn().mockResolvedValue()
};

const mockPanels = {
    generateUserPanel: jest.fn().mockResolvedValue({
        embeds: [],
        components: []
    })
};

const { canManageChecks } = jest.requireActual('../../modules/staff-management-system/core/activityChecks');

const mockActivityChecks = {
    canManageChecks,
    startActivityCheck: jest.fn().mockResolvedValue(),
    endActivityCheckProcess: jest.fn().mockResolvedValue(),
    handleActivityCheckStart: jest.fn().mockResolvedValue(),
    handleActivityCheckView: jest.fn().mockResolvedValue(),
    handleActivityCheckEnd: jest.fn().mockResolvedValue()
};

const mockReviews = {
    submitReview: jest.fn().mockResolvedValue(),
    getReviewHistory: jest.fn().mockResolvedValue(),
    deleteReview: jest.fn().mockResolvedValue(),
    handleReviewBlocklistCommand: jest.fn().mockResolvedValue()
};

jest.mock('../../modules/staff-management-system/core/localHelpers', () => mockLocalHelpers);
jest.mock('../../modules/staff-management-system/core/infractions', () => mockInfractions);
jest.mock('../../modules/staff-management-system/core/promotions', () => mockPromotions);
jest.mock('../../modules/staff-management-system/core/panels', () => mockPanels);
jest.mock('../../modules/staff-management-system/core/activityChecks', () => mockActivityChecks);
jest.mock('../../modules/staff-management-system/core/reviews', () => mockReviews);

const mgmt = {
    ...mockLocalHelpers,
    ...mockInfractions,
    ...mockPromotions,
    ...mockPanels,
    ...mockActivityChecks,
    ...mockReviews
};
const cmd = require('../../modules/staff-management-system/commands/staff-management');
const acCmd = require('../../modules/staff-management-system/commands/activity-check');

function makeInteraction(opts = {}) {
    const optionMap = opts.options || {};
    return {
        client: {
            configurations: {'staff-management-system': {}},
            models: {'staff-management-system': {}}
        },
        member: {
            permissions: {has: () => true},
            roles: {cache: {some: () => true}}
        },
        user: {id: 'mod'},
        options: {
            getUser: jest.fn((k) => optionMap[k]),
            getMember: jest.fn((k) => optionMap[k]),
            getString: jest.fn((k) => optionMap[k]),
            getRole: jest.fn((k) => optionMap[k]),
            getInteger: jest.fn((k) => optionMap[k]),
            getFocused: jest.fn(() => opts.focused || '')
        },
        reply: jest.fn().mockResolvedValue(),
        deferReply: jest.fn().mockResolvedValue(),
        editReply: jest.fn().mockResolvedValue(),
        respond: jest.fn().mockResolvedValue()
    };
}

beforeEach(() => {
    Object.values(mgmt).forEach(fn => typeof fn === 'function' && fn.mockClear?.());
});

describe('panel and infraction history permission', () => {
    beforeEach(() => mgmt.checkStaffPermissions.mockReturnValue(false));
    afterEach(() => mgmt.checkStaffPermissions.mockReturnValue(true));

    test('panel denies a non-supervisor viewing someone else', async () => {
        const i = makeInteraction({options: {user: {id: 'u1'}}});
        await cmd.subcommands.panel(i);
        expect(mgmt.generateUserPanel).not.toHaveBeenCalled();
        expect(i.reply).toHaveBeenCalledWith(expect.objectContaining({content: 'staff-management-system.err-gen-no-perm'}));
    });

    test('panel allows a non-supervisor viewing themselves', async () => {
        const i = makeInteraction({options: {user: {id: 'mod'}}});
        await cmd.subcommands.panel(i);
        expect(mgmt.generateUserPanel).toHaveBeenCalled();
    });

    test('infraction.history denies a non-supervisor viewing someone else', async () => {
        const i = makeInteraction({options: {user: {id: 'u1'}}});
        await cmd.subcommands.infraction.history(i);
        expect(mgmt.getInfractionHistory).not.toHaveBeenCalled();
        expect(i.reply).toHaveBeenCalledWith(expect.objectContaining({content: 'staff-management-system.err-gen-no-perm'}));
    });

    test('infraction.history allows a non-supervisor viewing themselves', async () => {
        const i = makeInteraction({options: {user: {id: 'mod'}}});
        await cmd.subcommands.infraction.history(i);
        expect(mgmt.getInfractionHistory).toHaveBeenCalled();
    });
});

describe('subcommand wiring', () => {
    test('panel renders the user panel ephemerally', async () => {
        const user = {id: 'u1'};
        const i = makeInteraction({options: {user}});
        await cmd.subcommands.panel(i);
        expect(mgmt.generateUserPanel).toHaveBeenCalledWith(i.client, user);
        expect(i.reply).toHaveBeenCalledWith(expect.objectContaining({flags: expect.anything()}));
    });

    test('infraction.issue forwards user/type/reason/expiry', async () => {
        const member = {id: 'target'};
        const i = makeInteraction({
            options: {
                user: member,
                type: 'Warning',
                reason: 'why',
                expiry: '7d'
            }
        });
        await cmd.subcommands.infraction.issue(i);
        expect(mgmt.issueInfraction).toHaveBeenCalledWith(i.client, i, member, 'Warning', 'why', '7d');
    });

    test('infraction.suspend forwards user/duration/reason', async () => {
        const member = {id: 'target'};
        const i = makeInteraction({
            options: {
                user: member,
                duration: '7d',
                reason: 'why'
            }
        });
        await cmd.subcommands.infraction.suspend(i);
        expect(mgmt.issueSuspension).toHaveBeenCalledWith(i.client, i, member, '7d', 'why');
    });

    test('infraction.void forwards the reference', async () => {
        const i = makeInteraction({options: {reference: '42'}});
        await cmd.subcommands.infraction.void(i);
        expect(mgmt.voidInfraction).toHaveBeenCalledWith(i.client, i, '42');
    });

    test('infraction.history forwards the target user', async () => {
        const user = {id: 'u1'};
        const i = makeInteraction({options: {user}});
        await cmd.subcommands.infraction.history(i);
        expect(mgmt.getInfractionHistory).toHaveBeenCalledWith(i.client, i, user);
    });

    test('promotion.promote forwards user/role/reason', async () => {
        const member = {id: 'target'};
        const role = {id: 'role9'};
        const i = makeInteraction({
            options: {
                user: member,
                rank: role,
                reason: 'earned'
            }
        });
        await cmd.subcommands.promotion.promote(i);
        expect(mgmt.promoteUser).toHaveBeenCalledWith(i.client, i, member, role, 'earned');
    });

    test('review.submit forwards user/stars/comment', async () => {
        const user = {id: 'u1'};
        const i = makeInteraction({
            options: {
                user,
                stars: 5,
                comment: 'great'
            }
        });
        await cmd.subcommands.review.submit(i);
        expect(mgmt.submitReview).toHaveBeenCalledWith(i.client, i, user, 5, 'great');
    });
});

describe('standalone /activity-check command wiring', () => {
    test('staff-management no longer exposes activity-check subcommands or options', () => {
        expect(cmd.subcommands['activity-check']).toBeUndefined();
        const opts = cmd.config.options({
            configurations: {
                'staff-management-system': {
                    'activity-checks': {enableActivityChecks: true}
                }
            }
        });
        expect(opts.some(o => o.name === 'activity-check')).toBe(false);
    });

    test('activity-check.disabled reflects enableActivityChecks config', () => {
        expect(acCmd.config.disabled({
            configurations: {'staff-management-system': {'activity-checks': {enableActivityChecks: false}}}
        })).toBe(true);
        expect(acCmd.config.disabled({
            configurations: {'staff-management-system': {'activity-checks': {enableActivityChecks: true}}}
        })).toBe(false);
    });

    test('activity-check view option defines optional activity-check-id INTEGER', () => {
        const viewOpt = acCmd.config.options.find(o => o.name === 'view');
        const idOpt = viewOpt.options.find(o => o.name === 'activity-check-id');
        expect(idOpt).toBeDefined();
        expect(idOpt.type).toBe('INTEGER');
        expect(idOpt.required).toBe(false);
    });

    test('start, view, and end forward to core activityChecks handlers', async () => {
        const i = makeInteraction({options: {'activity-check-id': 42}});
        await acCmd.subcommands.start(i);
        expect(mgmt.handleActivityCheckStart).toHaveBeenCalledWith(i.client, i);

        await acCmd.subcommands.view(i);
        expect(mgmt.handleActivityCheckView).toHaveBeenCalledWith(i.client, i, 42);

        await acCmd.subcommands.end(i);
        expect(mgmt.handleActivityCheckEnd).toHaveBeenCalledWith(i.client, i);
    });
});

describe('infraction type autocomplete', () => {
    test('filters configured infraction types by the focused prefix', async () => {
        const i = makeInteraction({focused: 'str'});
        i.client.configurations['staff-management-system'].infractions = {infractionTypes: ['Warning', 'Strike', 'Strike 2']};
        await cmd.autoComplete.infraction.issue.type(i);
        const values = i.respond.mock.calls[0][0].map(c => c.value);
        expect(values).toEqual(['Strike', 'Strike 2']);
    });

    test('defaults to Warning/Strike when none are configured', async () => {
        const i = makeInteraction({focused: ''});
        i.client.configurations['staff-management-system'].infractions = {};
        await cmd.autoComplete.infraction.issue.type(i);
        expect(i.respond.mock.calls[0][0].map(c => c.value)).toEqual(['Warning', 'Strike']);
    });
});