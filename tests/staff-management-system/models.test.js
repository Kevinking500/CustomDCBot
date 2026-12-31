/*
 * Schema tests for every staff-management-system sequelize model.
 *
 * Each model's static init() forwards an attribute map + options to
 * Sequelize.Model.init. We mock the sequelize module so init() simply captures
 * those two arguments, letting us assert on the persisted schema without a real
 * database:
 *   - table names + timestamps flags
 *   - primary keys / autoIncrement
 *   - NOT NULL columns, defaults, and the StaffReview 1..5 star validator
 *   - the ActivityCheckResponse unique (activityCheckId,userId) index
 *   - the static module.exports.config (name + module) for the loader
 */

jest.mock('sequelize', () => {
    const DataTypes = new Proxy({}, {
        get: (_t, prop) => {
            // STRING is callable (e.g. STRING(1024)) and also usable as a token.
            const token = {__type: prop};
            const fn = (...args) => ({
                __type: prop,
                args
            });
            fn.__type = prop;
            return typeof prop === 'string' ? fn : token;
        }
    });

    class Model {
        static init(attributes, options) {
            this._attributes = attributes;
            this._options = options;
            return this;
        }
    }

    return {
        DataTypes,
        Model,
        Op: {}
    };
});

function load(name) {
    const mod = require(`../../modules/staff-management-system/models/${name}`);
    const fakeSequelize = {};
    mod.init(fakeSequelize);
    return {
        attributes: mod._attributes,
        options: mod._options,
        config: mod.config
    };
}

describe('staff-management-system models', () => {
    test('Infraction: caseId PK autoIncrement, NOT NULL columns, active default', () => {
        const {
            attributes,
            options,
            config
        } = load('Infraction');
        expect(attributes.caseId.primaryKey).toBe(true);
        expect(attributes.caseId.autoIncrement).toBe(true);
        expect(attributes.userId.allowNull).toBe(false);
        expect(attributes.issuerId.allowNull).toBe(false);
        expect(attributes.type.allowNull).toBe(false);
        expect(attributes.active.defaultValue).toBe(true);
        expect(options.tableName).toBe('staff_management_infractions');
        expect(options.timestamps).toBe(true);
        expect(config).toEqual({
            name: 'Infraction',
            module: 'staff-management-system'
        });
    });

    test('StaffReview: stars validated to the 1..5 range', () => {
        const {
            attributes,
            config
        } = load('StaffReview');
        expect(attributes.stars.allowNull).toBe(false);
        expect(attributes.stars.validate).toEqual({
            min: 1,
            max: 5
        });
        expect(attributes.threadId.allowNull).toBe(true);
        expect(attributes.thanksSent.defaultValue).toBe(false);
        expect(attributes.thanksMessageId.allowNull).toBe(true);
        expect(config.name).toBe('StaffReview');
    });

    test('StaffProfile: userId PK and sensible duty/status defaults', () => {
        const {
            attributes,
            options
        } = load('StaffProfile');
        expect(attributes.userId.primaryKey).toBe(true);
        expect(attributes.points.defaultValue).toBe(0);
        expect(attributes.onDuty.defaultValue).toBe(false);
        expect(attributes.activityStatus.defaultValue).toBe('ACTIVE');
        expect(attributes.isSuspended.defaultValue).toBe(false);
        expect(attributes.onBreak.defaultValue).toBe(false);
        expect(attributes.reviewDmsEnabled.defaultValue).toBe(true);
        expect(attributes.isReviewBlocked.defaultValue).toBe(false);
        expect(attributes.reviewBlockReason.allowNull).toBe(true);
        expect(attributes.reviewBlockedBy.allowNull).toBe(true);
        expect(options.tableName).toBe('staff_management_profiles');
    });

    test('LoaRequest: required reason/dates, PENDING default status, note & reminderSent', () => {
        const {attributes} = load('LoaRequest');
        expect(attributes.reason.allowNull).toBe(false);
        expect(attributes.startDate.allowNull).toBe(false);
        expect(attributes.endDate.allowNull).toBe(false);
        expect(attributes.status.defaultValue).toBe('PENDING');
        expect(attributes.approverId.allowNull).toBe(true);
        expect(attributes.note.allowNull).toBe(true);
        expect(attributes.reminderSent.defaultValue).toBe(false);
        expect(attributes.logChannelId.allowNull).toBe(true);
        expect(attributes.logMessageId.allowNull).toBe(true);
    });

    test('StatusListMessage: type PK, required channelId, messageId', () => {
        const {
            attributes,
            options,
            config
        } = load('StatusListMessage');
        expect(attributes.type.primaryKey).toBe(true);
        expect(attributes.type.allowNull).toBe(false);
        expect(attributes.channelId.allowNull).toBe(false);
        expect(attributes.messageId.allowNull).toBe(true);
        expect(options.tableName).toBe('staff_management_status_list_messages');
        expect(config).toEqual({
            name: 'StatusListMessage',
            module: 'staff-management-system'
        });
    });

    test('Promotion: newRole required, reason optional, approval columns with APPROVED default', () => {
        const {
            attributes,
            options
        } = load('Promotion');
        expect(attributes.newRole.allowNull).toBe(false);
        expect(attributes.reason.allowNull).toBe(true);
        expect(attributes.status.allowNull).toBe(false);
        expect(attributes.status.defaultValue).toBe('APPROVED');
        expect(attributes.approverId.allowNull).toBe(true);
        expect(attributes.approvalChannelId.allowNull).toBe(true);
        expect(attributes.approvalMessageId.allowNull).toBe(true);
        expect(options.tableName).toBe('staff_management_promotions');
    });

    test('ActivityCheck: ACTIVE default status, isAutomated, reminderSent and reminderDisabled default false', () => {
        const {attributes} = load('ActivityCheck');
        expect(attributes.messageId.allowNull).toBe(false);
        expect(attributes.status.defaultValue).toBe('ACTIVE');
        expect(attributes.respondedUsers.defaultValue).toBe('[]');
        expect(attributes.isAutomated.defaultValue).toBe(false);
        expect(attributes.reminderSent.defaultValue).toBe(false);
        expect(attributes.reminderDisabled.defaultValue).toBe(false);
        expect(attributes.expectedCount.allowNull).toBe(true);
        expect(attributes.respondedCount.allowNull).toBe(true);
        expect(attributes.exemptedCount.allowNull).toBe(true);
    });

    test('ActivityCheckResponse: unique (activityCheckId,userId) index', () => {
        const {
            attributes,
            options
        } = load('ActivityCheckResponse');
        expect(attributes.activityCheckId.allowNull).toBe(false);
        expect(attributes.userId.allowNull).toBe(false);
        expect(options.indexes).toEqual([{
            unique: true,
            fields: ['activityCheckId', 'userId']
        }]);
    });

    test('StaffShift: type defaults to Staff, breakCount/totalBreakSeconds/breaks/endReason/autoEndCheckSent', () => {
        const {
            attributes,
            options
        } = load('StaffShift');
        expect(attributes.startTime.allowNull).toBe(false);
        expect(attributes.endTime.allowNull).toBe(true);
        expect(attributes.type.defaultValue).toBe('Staff');
        expect(attributes.breakCount.defaultValue).toBe(0);
        expect(attributes.breaks.defaultValue).toBe('[]');
        expect(attributes.totalBreakSeconds.defaultValue).toBe(0);
        expect(attributes.endReason.allowNull).toBe(true);
        expect(attributes.autoEndCheckSent.defaultValue).toBe(false);
        expect(options.tableName).toBe('staff_management_shifts');
    });

    test('DutyMeta: key PK, nullable value, correct tableName and config', () => {
        const {
            attributes,
            options,
            config
        } = load('DutyMeta');
        expect(attributes.key.primaryKey).toBe(true);
        expect(attributes.key.allowNull).toBe(false);
        expect(attributes.value.allowNull).toBe(true);
        expect(options.tableName).toBe('staff_management_duty_meta');
        expect(config).toEqual({
            name: 'DutyMeta',
            module: 'staff-management-system'
        });
    });

    test('AntiRaidEvent: required actorId/action, blocked defaults false, indexes present', () => {
        const {
            attributes,
            options,
            config
        } = load('AntiRaidEvent');
        expect(attributes.id.primaryKey).toBe(true);
        expect(attributes.id.autoIncrement).toBe(true);
        expect(attributes.actorId.allowNull).toBe(false);
        expect(attributes.action.allowNull).toBe(false);
        expect(attributes.blocked.defaultValue).toBe(false);
        expect(options.tableName).toBe('staff_management_anti_raid_events');
        expect(options.indexes.length).toBeGreaterThanOrEqual(3);
        expect(config).toEqual({
            name: 'AntiRaidEvent',
            module: 'staff-management-system'
        });
    });
});