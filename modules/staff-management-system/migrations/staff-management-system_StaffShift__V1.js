const { DataTypes } = require('sequelize');

const TABLE = 'staff_management_shifts';

function isMissingTableError(err) {
    return /no such table|doesn't exist|does not exist/i.test(String(err?.message || err));
}

async function describeIfExists(queryInterface) {
    try {
        return await queryInterface.describeTable(TABLE);
    } catch (err) {
        if (isMissingTableError(err)) return {};
        throw err;
    }
}

module.exports = {
    tables: [TABLE],
    up: async ({ context: { queryInterface, sequelize } }) => {
        await sequelize.transaction(async (transaction) => {
            const description = await describeIfExists(queryInterface);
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
            const description = await describeIfExists(queryInterface);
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
