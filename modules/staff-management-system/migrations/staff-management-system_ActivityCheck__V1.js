const {DataTypes} = require('sequelize');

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
    up: async ({
                   context: {
                       queryInterface,
                       sequelize
                   }
               }) => {
        await sequelize.transaction(async (transaction) => {
            const description = await describeIfExists(queryInterface);
            if (!description.initiatorId) {
                await queryInterface.addColumn(TABLE, 'initiatorId', {
                    type: DataTypes.STRING,
                    allowNull: true
                }, {transaction});
            }
            if (!description.isAutomated) {
                await queryInterface.addColumn(TABLE, 'isAutomated', {
                    type: DataTypes.BOOLEAN,
                    defaultValue: false
                }, {transaction});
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
            if (description.isAutomated) await queryInterface.removeColumn(TABLE, 'isAutomated', {transaction});
            if (description.initiatorId) await queryInterface.removeColumn(TABLE, 'initiatorId', {transaction});
        });
    }
};