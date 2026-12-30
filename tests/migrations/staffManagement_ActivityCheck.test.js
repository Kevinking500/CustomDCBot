const path = require('path');
const { Sequelize } = require('sequelize');

const migrationV1 = require(path.join('..', '..', 'modules', 'staff-management-system', 'migrations', 'staff-management-system_ActivityCheck__V1.js'));
const migrationV2 = require(path.join('..', '..', 'modules', 'staff-management-system', 'migrations', 'staff-management-system_ActivityCheck__V2.js'));
const migrationV3 = require(path.join('..', '..', 'modules', 'staff-management-system', 'migrations', 'staff-management-system_ActivityCheck__V3.js'));
const migrationV4 = require(path.join('..', '..', 'modules', 'staff-management-system', 'migrations', 'staff-management-system_ActivityCheck__V4.js'));

function makeSequelize() {
    return new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false });
}

describe('staff-management-system ActivityCheck V1, V2, V3 & V4 migrations', () => {
    test('pre-V1 schema upgrades cleanly through V1, V2, V3, and V4', async () => {
        const sequelize = makeSequelize();
        const queryInterface = sequelize.getQueryInterface();

        await sequelize.query(`CREATE TABLE staff_management_activity_checks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            "messageId" VARCHAR(255) NOT NULL,
            "channelId" VARCHAR(255) NOT NULL,
            "endTime" DATETIME NOT NULL,
            "targetRoles" TEXT NOT NULL,
            "respondedUsers" TEXT DEFAULT '[]',
            status VARCHAR(255) DEFAULT 'ACTIVE',
            "createdAt" DATETIME,
            "updatedAt" DATETIME
        )`);

        await migrationV1.up({ context: { queryInterface, sequelize } });
        await migrationV2.up({ context: { queryInterface, sequelize } });
        await migrationV3.up({ context: { queryInterface, sequelize } });
        await migrationV4.up({ context: { queryInterface, sequelize } });

        const cols = await queryInterface.describeTable('staff_management_activity_checks');
        expect(cols.initiatorId).toBeDefined();
        expect(cols.isAutomated).toBeDefined();
        expect(cols.reminderSent).toBeDefined();
        expect(cols.reminderDisabled).toBeDefined();
        expect(cols.expectedCount).toBeDefined();
        expect(cols.respondedCount).toBeDefined();
        expect(cols.exemptedCount).toBeDefined();

        await migrationV4.down({ context: { queryInterface, sequelize } });
        const afterV4Down = await queryInterface.describeTable('staff_management_activity_checks');
        expect(afterV4Down.expectedCount).toBeUndefined();
        expect(afterV4Down.respondedCount).toBeUndefined();
        expect(afterV4Down.exemptedCount).toBeUndefined();

        await migrationV3.down({ context: { queryInterface, sequelize } });
        const afterV3Down = await queryInterface.describeTable('staff_management_activity_checks');
        expect(afterV3Down.reminderDisabled).toBeUndefined();

        await migrationV2.down({ context: { queryInterface, sequelize } });
        const afterV2Down = await queryInterface.describeTable('staff_management_activity_checks');
        expect(afterV2Down.reminderSent).toBeUndefined();

        await sequelize.close();
    });

    test('current schema: V1, V2, V3, and V4 are safe idempotent no-ops', async () => {
        const sequelize = makeSequelize();
        const queryInterface = sequelize.getQueryInterface();

        await sequelize.query(`CREATE TABLE staff_management_activity_checks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            "messageId" VARCHAR(255) NOT NULL,
            "channelId" VARCHAR(255) NOT NULL,
            "endTime" DATETIME NOT NULL,
            "targetRoles" TEXT NOT NULL,
            "respondedUsers" TEXT DEFAULT '[]',
            status VARCHAR(255) DEFAULT 'ACTIVE',
            "initiatorId" VARCHAR(255),
            "isAutomated" TINYINT(1) DEFAULT 0,
            "reminderSent" TINYINT(1) DEFAULT 0,
            "reminderDisabled" TINYINT(1) DEFAULT 0,
            "expectedCount" INTEGER,
            "respondedCount" INTEGER,
            "exemptedCount" INTEGER,
            "createdAt" DATETIME,
            "updatedAt" DATETIME
        )`);

        await expect(migrationV1.up({ context: { queryInterface, sequelize } })).resolves.toBeUndefined();
        await expect(migrationV2.up({ context: { queryInterface, sequelize } })).resolves.toBeUndefined();
        await expect(migrationV3.up({ context: { queryInterface, sequelize } })).resolves.toBeUndefined();
        await expect(migrationV4.up({ context: { queryInterface, sequelize } })).resolves.toBeUndefined();

        await sequelize.close();
    });
});
