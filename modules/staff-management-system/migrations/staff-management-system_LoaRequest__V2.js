const { DataTypes } = require('sequelize');

const TABLE = 'staff_management_loa_requests';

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
    up: async ({
        context: {
            queryInterface,
            sequelize
        }
    }) => {
        await sequelize.transaction(async (transaction) => {
            const description = await describeIfExists(queryInterface);
            if (!description.logChannelId) {
                await queryInterface.addColumn(TABLE, 'logChannelId', {
                    type: DataTypes.STRING,
                    allowNull: true
                }, { transaction });
            }
            if (!description.logMessageId) {
                await queryInterface.addColumn(TABLE, 'logMessageId', {
                    type: DataTypes.STRING,
                    allowNull: true
                }, { transaction });
            }
        });
    },
    down: async ({
        context: {
            queryInterface,
            sequelize
        }
    }) => {
        await sequelize.transaction(async (transaction) => {
            const description = await describeIfExists(queryInterface);
            if (description.logMessageId) await queryInterface.removeColumn(TABLE, 'logMessageId', { transaction });
            if (description.logChannelId) await queryInterface.removeColumn(TABLE, 'logChannelId', { transaction });
        });
    }
};
