const { DataTypes } = require('sequelize');

const TABLE = 'staff_management_profiles';

module.exports = {
    async up({ context: { queryInterface } }) {
        const cols = await queryInterface.describeTable(TABLE);
        if (!cols.reviewDmsEnabled) {
            await queryInterface.addColumn(TABLE, 'reviewDmsEnabled', {
                type: DataTypes.BOOLEAN,
                allowNull: false,
                defaultValue: true
            });
        }
        if (!cols.isReviewBlocked) {
            await queryInterface.addColumn(TABLE, 'isReviewBlocked', {
                type: DataTypes.BOOLEAN,
                allowNull: false,
                defaultValue: false
            });
        }
        if (!cols.reviewBlockReason) {
            await queryInterface.addColumn(TABLE, 'reviewBlockReason', {
                type: DataTypes.TEXT,
                allowNull: true
            });
        }
        if (!cols.reviewBlockedBy) {
            await queryInterface.addColumn(TABLE, 'reviewBlockedBy', {
                type: DataTypes.STRING,
                allowNull: true
            });
        }
    },
    async down({ context: { queryInterface } }) {
        const cols = await queryInterface.describeTable(TABLE);
        if (cols.reviewBlockedBy) await queryInterface.removeColumn(TABLE, 'reviewBlockedBy');
        if (cols.reviewBlockReason) await queryInterface.removeColumn(TABLE, 'reviewBlockReason');
        if (cols.isReviewBlocked) await queryInterface.removeColumn(TABLE, 'isReviewBlocked');
        if (cols.reviewDmsEnabled) await queryInterface.removeColumn(TABLE, 'reviewDmsEnabled');
    }
};
