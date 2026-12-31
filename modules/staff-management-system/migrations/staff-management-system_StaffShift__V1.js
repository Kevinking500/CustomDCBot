const { DataTypes } = require('sequelize');

const TABLE = 'staff_management_shifts';

module.exports = {
    tables: [TABLE],
    up: async ({ context: { queryInterface, sequelize } }) => {
        await sequelize.transaction(async (transaction) => {
            const description = await queryInterface.describeTable(TABLE).catch(() => ({}));
            if (!description.breaks) {
                await queryInterface.addColumn(TABLE, 'breaks', {
                    type: DataTypes.TEXT,
                    defaultValue: '[]'
                }, { transaction });
            }
            if (!description.totalBreakSeconds) {
                await queryInterface.addColumn(TABLE, 'totalBreakSeconds', {
                    type: DataTypes.INTEGER,
                    allowNull: false,
                    defaultValue: 0
                }, { transaction });
            }
            if (!description.endReason) {
                await queryInterface.addColumn(TABLE, 'endReason', {
                    type: DataTypes.STRING,
                    allowNull: true
                }, { transaction });
            }
            if (!description.autoEndCheckSent) {
                await queryInterface.addColumn(TABLE, 'autoEndCheckSent', {
                    type: DataTypes.BOOLEAN,
                    defaultValue: false
                }, { transaction });
            }
        });
    },
    down: async ({ context: { queryInterface, sequelize } }) => {
        await sequelize.transaction(async (transaction) => {
            const description = await queryInterface.describeTable(TABLE).catch(() => ({}));
            if (description.autoEndCheckSent) {
                await queryInterface.removeColumn(TABLE, 'autoEndCheckSent', { transaction });
            }
            if (description.endReason) {
                await queryInterface.removeColumn(TABLE, 'endReason', { transaction });
            }
            if (description.totalBreakSeconds) {
                await queryInterface.removeColumn(TABLE, 'totalBreakSeconds', { transaction });
            }
            if (description.breaks) {
                await queryInterface.removeColumn(TABLE, 'breaks', { transaction });
            }
        });
    }
};
