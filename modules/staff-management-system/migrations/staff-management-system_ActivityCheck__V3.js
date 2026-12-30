const { DataTypes } = require('sequelize');

const TABLE = 'staff_management_activity_checks';

module.exports = {
    tables: [TABLE],
    up: async ({ context: { queryInterface, sequelize } }) => {
        await sequelize.transaction(async (transaction) => {
            const description = await queryInterface.describeTable(TABLE).catch(() => ({}));
            if (!description.reminderDisabled) {
                await queryInterface.addColumn(TABLE, 'reminderDisabled', {
                    type: DataTypes.BOOLEAN,
                    defaultValue: false
                }, { transaction });
            }
        });
    },
    down: async ({ context: { queryInterface, sequelize } }) => {
        await sequelize.transaction(async (transaction) => {
            const description = await queryInterface.describeTable(TABLE).catch(() => ({}));
            if (description.reminderDisabled) {
                await queryInterface.removeColumn(TABLE, 'reminderDisabled', { transaction });
            }
        });
    }
};
