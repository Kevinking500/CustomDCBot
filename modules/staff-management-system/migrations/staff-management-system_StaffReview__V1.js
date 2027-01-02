const { DataTypes } = require('sequelize');

const TABLE = 'staff_management_reviews';

module.exports = {
    tables: [TABLE],
    async up({ context: { queryInterface, sequelize } }) {
        await sequelize.transaction(async (transaction) => {
            const cols = await queryInterface.describeTable(TABLE);
            if (!cols.threadId) {
                await queryInterface.addColumn(TABLE, 'threadId', {
                    type: DataTypes.STRING,
                    allowNull: true
                }, { transaction });
            }
            if (!cols.thanksSent) {
                await queryInterface.addColumn(TABLE, 'thanksSent', {
                    type: DataTypes.BOOLEAN,
                    allowNull: false,
                    defaultValue: false
                }, { transaction });
            }
            if (!cols.thanksMessageId) {
                await queryInterface.addColumn(TABLE, 'thanksMessageId', {
                    type: DataTypes.STRING,
                    allowNull: true
                }, { transaction });
            }
        });
    },
    async down({ context: { queryInterface, sequelize } }) {
        await sequelize.transaction(async (transaction) => {
            const cols = await queryInterface.describeTable(TABLE);
            if (cols.thanksMessageId) await queryInterface.removeColumn(TABLE, 'thanksMessageId', { transaction });
            if (cols.thanksSent) await queryInterface.removeColumn(TABLE, 'thanksSent', { transaction });
            if (cols.threadId) await queryInterface.removeColumn(TABLE, 'threadId', { transaction });
        });
    }
};
