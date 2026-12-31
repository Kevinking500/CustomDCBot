const path = require('path');
const { Sequelize } = require('sequelize');

const profileV1 = require(path.join('..', '..', 'modules', 'staff-management-system', 'migrations', 'staff-management-system_StaffProfile__V1.js'));
const reviewV1 = require(path.join('..', '..', 'modules', 'staff-management-system', 'migrations', 'staff-management-system_StaffReview__V1.js'));

function makeSequelize() {
    return new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false });
}

describe('staff-management-system StaffProfile V1 & StaffReview V1 migrations', () => {
    test('StaffProfile V1 upgrades, rolls back, and is idempotent', async () => {
        const sequelize = makeSequelize();
        const queryInterface = sequelize.getQueryInterface();

        await sequelize.query(`CREATE TABLE staff_management_profiles (
            "userId" VARCHAR(255) PRIMARY KEY NOT NULL,
            points INTEGER NOT NULL DEFAULT 0,
            "createdAt" DATETIME,
            "updatedAt" DATETIME
        )`);

        await profileV1.up({ context: { queryInterface, sequelize } });
        const cols = await queryInterface.describeTable('staff_management_profiles');
        expect(cols.reviewDmsEnabled).toBeDefined();
        expect(cols.isReviewBlocked).toBeDefined();
        expect(cols.reviewBlockReason).toBeDefined();
        expect(cols.reviewBlockedBy).toBeDefined();

        // Idempotent re-run
        await expect(profileV1.up({ context: { queryInterface, sequelize } })).resolves.toBeUndefined();

        await profileV1.down({ context: { queryInterface, sequelize } });
        const afterDown = await queryInterface.describeTable('staff_management_profiles');
        expect(afterDown.reviewDmsEnabled).toBeUndefined();
        expect(afterDown.isReviewBlocked).toBeUndefined();
        await sequelize.close();
    });

    test('StaffReview V1 upgrades, rolls back, and is idempotent', async () => {
        const sequelize = makeSequelize();
        const queryInterface = sequelize.getQueryInterface();

        await sequelize.query(`CREATE TABLE staff_management_reviews (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            "targetId" VARCHAR(255) NOT NULL,
            "authorId" VARCHAR(255) NOT NULL,
            stars INTEGER NOT NULL,
            comment TEXT,
            "messageUrl" VARCHAR(255),
            "createdAt" DATETIME,
            "updatedAt" DATETIME
        )`);

        await reviewV1.up({ context: { queryInterface, sequelize } });
        const cols = await queryInterface.describeTable('staff_management_reviews');
        expect(cols.threadId).toBeDefined();
        expect(cols.thanksSent).toBeDefined();
        expect(cols.thanksMessageId).toBeDefined();

        // Idempotent re-run
        await expect(reviewV1.up({ context: { queryInterface, sequelize } })).resolves.toBeUndefined();

        await reviewV1.down({ context: { queryInterface, sequelize } });
        const afterDown = await queryInterface.describeTable('staff_management_reviews');
        expect(afterDown.threadId).toBeUndefined();
        expect(afterDown.thanksSent).toBeUndefined();
        await sequelize.close();
    });
});
