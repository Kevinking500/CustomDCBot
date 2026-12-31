const path = require('path');
const { Sequelize } = require('sequelize');

const migrationV1 = require(path.join('..', '..', 'modules', 'staff-management-system', 'migrations', 'staff-management-system_StaffShift__V1.js'));

function makeSequelize() {
    return new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false });
}

describe('staff-management-system StaffShift V1 migration', () => {
    test('pre-V1 schema upgrades cleanly and rolls back cleanly', async () => {
        const sequelize = makeSequelize();
        const queryInterface = sequelize.getQueryInterface();

        await sequelize.query(`CREATE TABLE staff_management_shifts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            "userId" VARCHAR(255) NOT NULL,
            "startTime" DATETIME NOT NULL,
            "endTime" DATETIME,
            duration INTEGER,
            type VARCHAR(255) DEFAULT 'Staff',
            "breakCount" INTEGER NOT NULL DEFAULT 0,
            "createdAt" DATETIME,
            "updatedAt" DATETIME
        )`);

        await migrationV1.up({ context: { queryInterface, sequelize } });

        const cols = await queryInterface.describeTable('staff_management_shifts');
        expect(cols.breaks).toBeDefined();
        expect(cols.totalBreakSeconds).toBeDefined();
        expect(cols.endReason).toBeDefined();
        expect(cols.autoEndCheckSent).toBeDefined();

        await migrationV1.down({ context: { queryInterface, sequelize } });

        const afterDown = await queryInterface.describeTable('staff_management_shifts');
        expect(afterDown.breaks).toBeUndefined();
        expect(afterDown.totalBreakSeconds).toBeUndefined();
        expect(afterDown.endReason).toBeUndefined();
        expect(afterDown.autoEndCheckSent).toBeUndefined();

        await sequelize.close();
    });

    test('current schema: V1 up is a safe idempotent no-op', async () => {
        const sequelize = makeSequelize();
        const queryInterface = sequelize.getQueryInterface();

        await sequelize.query(`CREATE TABLE staff_management_shifts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            "userId" VARCHAR(255) NOT NULL,
            "startTime" DATETIME NOT NULL,
            "endTime" DATETIME,
            duration INTEGER,
            type VARCHAR(255) DEFAULT 'Staff',
            "breakCount" INTEGER NOT NULL DEFAULT 0,
            breaks TEXT DEFAULT '[]',
            "totalBreakSeconds" INTEGER NOT NULL DEFAULT 0,
            "endReason" VARCHAR(255),
            "autoEndCheckSent" TINYINT(1) DEFAULT 0,
            "createdAt" DATETIME,
            "updatedAt" DATETIME
        )`);

        await expect(migrationV1.up({ context: { queryInterface, sequelize } })).resolves.toBeUndefined();
        await sequelize.close();
    });
});
