const { PermissionsBitField } = require('discord.js');
const { runStartupSelfCheck, isFeatureDisabled, REQUIRED_MODELS } = require('../../modules/staff-management-system/core/healthCheck');
const { formatFriendlyDiscordError } = require('../../modules/staff-management-system/core/localHelpers');

function makeModels(overrides = {}) {
    const models = {};
    for (const name of REQUIRED_MODELS) {
        models[name] = {
            findOne: jest.fn().mockResolvedValue(null)
        };
    }
    return { ...models, ...overrides };
}

function makeClient({ configs = {}, models = makeModels() } = {}) {
    return {
        user: { id: 'bot-1' },
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        configurations: {
            'staff-management-system': {
                configuration: {},
                shifts: {},
                status: {},
                'activity-checks': {},
                infractions: {},
                ...configs
            }
        },
        models: {
            'staff-management-system': models
        }
    };
}

function makeGuild({ channels = {}, roles = {}, botPerms = [], botHighestPos = 5 } = {}) {
    const roleMap = new Map(Object.entries(roles));
    return {
        members: {
            me: {
                permissions: { has: (flag) => botPerms.includes(flag) },
                roles: { highest: { position: botHighestPos } }
            },
            fetch: jest.fn().mockResolvedValue(null)
        },
        channels: {
            fetch: jest.fn(async (id) => channels[id] || null)
        },
        roles: {
            cache: roleMap,
            fetch: jest.fn(async (id) => roleMap.get(id) || null)
        }
    };
}

describe('startup health check', () => {
    test('passes when all models exist and enabled critical targets are healthy', async () => {
        const channel = {
            name: 'duty-panel',
            permissionsFor: () => ({
                has: () => true
            })
        };
        const client = makeClient({
            configs: {
                shifts: { enableShifts: true, dutyPanelChannel: 'ch1', enableLeaderboard: true, leaderboardChannel: 'ch1', onDutyRole: 'r1' }
            }
        });
        const guild = makeGuild({
            channels: { ch1: channel },
            roles: { r1: { name: 'On Duty', position: 2 } },
            botPerms: [PermissionsBitField.Flags.ManageRoles],
            botHighestPos: 5
        });

        const result = await runStartupSelfCheck(client, guild);
        expect(result.disabled).toEqual([]);
        expect(isFeatureDisabled(client, 'dutyPanel')).toBe(false);
        expect(client.logger.info).toHaveBeenCalledTimes(1);
        expect(client.logger.error).not.toHaveBeenCalled();
    });

    test('disables only affected features on missing DB columns, missing channels, or unmanageable roles', async () => {
        const badShiftModel = {
            findOne: jest.fn().mockRejectedValue(new Error('SQLITE_ERROR: no such column: totalBreakSeconds'))
        };
        const client = makeClient({
            configs: {
                shifts: { enableShifts: true, dutyPanelChannel: 'missing-ch', onDutyRole: 'high-role' },
                status: { enableStatusSystem: true, enableLoa: true, loaBoardChannel: 'ok-ch' }
            },
            models: makeModels({ StaffShift: badShiftModel })
        });
        const guild = makeGuild({
            channels: {
                'ok-ch': { name: 'loa-board', permissionsFor: () => ({ has: () => true }) }
            },
            roles: {
                'high-role': { name: 'Admin', position: 10 }
            },
            botPerms: [PermissionsBitField.Flags.ManageRoles],
            botHighestPos: 5
        });

        const result = await runStartupSelfCheck(client, guild);
        expect(result.disabled).toEqual(expect.arrayContaining(['db:StaffShift', 'dutyPanel', 'onDutyRole']));
        expect(isFeatureDisabled(client, 'dutyPanel')).toBe(true);
        expect(isFeatureDisabled(client, 'loaBoard')).toBe(false);
        expect(client.logger.error).toHaveBeenCalledTimes(3);
        expect(client.logger.warn).toHaveBeenCalledTimes(1);
    });
});

describe('formatFriendlyDiscordError', () => {
    test('maps common Discord API error codes to friendly locale keys', () => {
        expect(formatFriendlyDiscordError({ code: 50013 })).toContain('err-missing-perm');
        expect(formatFriendlyDiscordError({ code: 50013 }, 'err-internal', 'Manage Roles')).toContain('err-missing-perm-specific');
        expect(formatFriendlyDiscordError({ code: 50001 })).toContain('err-missing-access');
        expect(formatFriendlyDiscordError({ code: 10003 })).toContain('err-unknown-channel');
        expect(formatFriendlyDiscordError({ code: 10011 })).toContain('err-unknown-role');
        expect(formatFriendlyDiscordError({ code: 50007 })).toContain('err-dm-closed');
        expect(formatFriendlyDiscordError({ code: 50006 })).toContain('err-empty-message');
        expect(formatFriendlyDiscordError({ code: 50024 })).toContain('err-invalid-channel-type');
        expect(formatFriendlyDiscordError({ code: 50035 })).toContain('err-invalid-form');
        expect(formatFriendlyDiscordError({ code: 10007 })).toContain('err-unknown-member');
        expect(formatFriendlyDiscordError({ code: 10008 })).toContain('err-unknown-message');
        expect(formatFriendlyDiscordError({ code: 10013 })).toContain('err-unknown-user');
        expect(formatFriendlyDiscordError({ code: 10062 })).toContain('err-interaction-expired');
        expect(formatFriendlyDiscordError({ code: 40005 })).toContain('err-file-too-large');
        expect(formatFriendlyDiscordError({ code: 40060 })).toContain('err-interaction-ack');
        expect(formatFriendlyDiscordError({ status: 429 })).toContain('err-rate-limited');
        expect(formatFriendlyDiscordError({ code: 20016 })).toContain('err-rate-limited');
        expect(formatFriendlyDiscordError({ code: 99999 })).toContain('err-internal');
    });
});
