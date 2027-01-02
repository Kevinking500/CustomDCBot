const { DataTypes } = require('sequelize');

const TABLE = 'staff_management_promotions';

module.exports = {
    tables: [TABLE],
    async up({ context: { queryInterface, sequelize } }) {
        await sequelize.transaction(async (transaction) => {
            const cols = await queryInterface.describeTable(TABLE);
            if (!cols.status) {
                await queryInterface.addColumn(TABLE, 'status', {
                    type: DataTypes.STRING,
                    allowNull: false,
                    defaultValue: 'APPROVED'
                }, { transaction });
            }
            if (!cols.approverId) {
                await queryInterface.addColumn(TABLE, 'approverId', {
                    type: DataTypes.STRING,
                    allowNull: true
                }, { transaction });
            }
            if (!cols.approvalChannelId) {
                await queryInterface.addColumn(TABLE, 'approvalChannelId', {
                    type: DataTypes.STRING,
                    allowNull: true
                }, { transaction });
            }
            if (!cols.approvalMessageId) {
                await queryInterface.addColumn(TABLE, 'approvalMessageId', {
                    type: DataTypes.STRING,
                    allowNull: true
                }, { transaction });
            }
        });
    },
    async down({ context: { queryInterface, sequelize } }) {
        await sequelize.transaction(async (transaction) => {
            const cols = await queryInterface.describeTable(TABLE);
            if (cols.approvalMessageId) await queryInterface.removeColumn(TABLE, 'approvalMessageId', { transaction });
            if (cols.approvalChannelId) await queryInterface.removeColumn(TABLE, 'approvalChannelId', { transaction });
            if (cols.approverId) await queryInterface.removeColumn(TABLE, 'approverId', { transaction });
            if (cols.status) await queryInterface.removeColumn(TABLE, 'status', { transaction });
        });
    }
};
