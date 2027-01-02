const { DataTypes } = require('sequelize');

const TABLE = 'staff_management_profiles';

module.exports = {
    tables: [TABLE],
    async up({ context: { queryInterface, sequelize } }) {
        await sequelize.transaction(async (transaction) => {
            const cols = await queryInterface.describeTable(TABLE);
            if (!cols.reviewDmsEnabled) {
                await queryInterface.addColumn(TABLE, 'reviewDmsEnabled', {
                    type: DataTypes.BOOLEAN,
                    allowNull: false,
                    defaultValue: true
                }, { transaction });
            }
            if (!cols.isReviewBlocked) {
                await queryInterface.addColumn(TABLE, 'isReviewBlocked', {
                    type: DataTypes.BOOLEAN,
                    allowNull: false,
                    defaultValue: false
                }, { transaction });
            }
            if (!cols.reviewBlockReason) {
                await queryInterface.addColumn(TABLE, 'reviewBlockReason', {
                    type: DataTypes.TEXT,
                    allowNull: true
                }, { transaction });
            }
            if (!cols.reviewBlockedBy) {
                await queryInterface.addColumn(TABLE, 'reviewBlockedBy', {
                    type: DataTypes.STRING,
                    allowNull: true
                }, { transaction });
            }
        });
    },
    async down({ context: { queryInterface, sequelize } }) {
        await sequelize.transaction(async (transaction) => {
            const cols = await queryInterface.describeTable(TABLE);
            if (cols.reviewBlockedBy) await queryInterface.removeColumn(TABLE, 'reviewBlockedBy', { transaction });
            if (cols.reviewBlockReason) await queryInterface.removeColumn(TABLE, 'reviewBlockReason', { transaction });
            if (cols.isReviewBlocked) await queryInterface.removeColumn(TABLE, 'isReviewBlocked', { transaction });
            if (cols.reviewDmsEnabled) await queryInterface.removeColumn(TABLE, 'reviewDmsEnabled', { transaction });
        });
    }
};
