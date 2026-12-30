const { DataTypes } = require('sequelize');

const TABLE = 'staff_management_activity_checks';

module.exports = {
    tables: [TABLE],
    up: async ({ context: { queryInterface, sequelize } }) => {
        await sequelize.transaction(async (transaction) => {
            const description = await queryInterface.describeTable(TABLE).catch(() => ({}));
            if (!description.expectedCount) {
                await queryInterface.addColumn(TABLE, 'expectedCount', {
                    type: DataTypes.INTEGER,
                    allowNull: true
                }, { transaction });
            }
            if (!description.respondedCount) {
                await queryInterface.addColumn(TABLE, 'respondedCount', {
                    type: DataTypes.INTEGER,
                    allowNull: true
                }, { transaction });
            }
            if (!description.exemptedCount) {
                await queryInterface.addColumn(TABLE, 'exemptedCount', {
                    type: DataTypes.INTEGER,
                    allowNull: true
                }, { transaction });
            }
        });
    },
    down: async ({ context: { queryInterface, sequelize } }) => {
        await sequelize.transaction(async (transaction) => {
            const description = await queryInterface.describeTable(TABLE).catch(() => ({}));
            if (description.exemptedCount) {
                await queryInterface.removeColumn(TABLE, 'exemptedCount', { transaction });
            }
            if (description.respondedCount) {
                await queryInterface.removeColumn(TABLE, 'respondedCount', { transaction });
            }
            if (description.expectedCount) {
                await queryInterface.removeColumn(TABLE, 'expectedCount', { transaction });
            }
        });
    }
};
