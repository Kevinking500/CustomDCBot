const path = require('path');
const { Sequelize } = require('sequelize');

const promotionV1 = require(path.join('..', '..', 'modules', 'staff-management-system', 'migrations', 'staff-management-system_Promotion__V1.js'));

function makeSequelize() {
    return new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false });
}

describe('staff-management-system Promotion V1 migration', () => {
    test('Promotion V1 upgrades, rolls back, and is idempotent', async () => {
        const sequelize = makeSequelize();
        const queryInterface = sequelize.getQueryInterface();

        await sequelize.query(`CREATE TABLE staff_management_promotions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            "userId" VARCHAR(255) NOT NULL,
            "issuerId" VARCHAR(255) NOT NULL,
            "newRole" VARCHAR(255) NOT NULL,
            reason TEXT,
            "messageUrl" VARCHAR(255),
            "createdAt" DATETIME,
            "updatedAt" DATETIME
        )`);

        await promotionV1.up({ context: { queryInterface, sequelize } });
        const cols = await queryInterface.describeTable('staff_management_promotions');
        expect(cols.status).toBeDefined();
        expect(cols.approverId).toBeDefined();
        expect(cols.approvalChannelId).toBeDefined();
        expect(cols.approvalMessageId).toBeDefined();

        // Idempotent re-run
        await expect(promotionV1.up({ context: { queryInterface, sequelize } })).resolves.toBeUndefined();

        await promotionV1.down({ context: { queryInterface, sequelize } });
        const afterDown = await queryInterface.describeTable('staff_management_promotions');
        expect(afterDown.status).toBeUndefined();
        expect(afterDown.approverId).toBeUndefined();
        expect(afterDown.approvalChannelId).toBeUndefined();
        expect(afterDown.approvalMessageId).toBeUndefined();
        await sequelize.close();
    });
});
