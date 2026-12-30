const { DataTypes } = require('sequelize');

const TABLE = 'staff_management_activity_checks';

module.exports = {
    tables: [TABLE],
    up: async ({ context: { queryInterface, sequelize } }) => {
        await sequelize.transaction(async (transaction) => {
            const description = await queryInterface.describeTable(TABLE).catch(() => ({}));
            if (!description.reminderSent) {
                await queryInterface.addColumn(TABLE, 'reminderSent', {
                    type: DataTypes.BOOLEAN,
                    defaultValue: false
                }, { transaction });
            }
        });
    },
    down: async ({ context: { queryInterface, sequelize } }) => {
        await sequelize.transaction(async (transaction) => {
            const description = await queryInterface.describeTable(TABLE).catch(() => ({}));
            if (description.reminderSent) {
                await queryInterface.removeColumn(TABLE, 'reminderSent', { transaction });
            }
        });
    }
};
