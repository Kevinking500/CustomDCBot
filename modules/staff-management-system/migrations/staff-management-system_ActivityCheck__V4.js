const { DataTypes } = require('sequelize');

const TABLE = 'staff_management_activity_checks';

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
            const description = await describeIfExists(queryInterface);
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
