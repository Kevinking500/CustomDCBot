const { DataTypes } = require('sequelize');

const TABLE = 'staff_management_promotions';

module.exports = {
    async up({ context: { queryInterface } }) {
        const cols = await queryInterface.describeTable(TABLE);
        if (!cols.status) {
            await queryInterface.addColumn(TABLE, 'status', {
                type: DataTypes.STRING,
                allowNull: false,
                defaultValue: 'APPROVED'
            });
        }
        if (!cols.approverId) {
            await queryInterface.addColumn(TABLE, 'approverId', {
                type: DataTypes.STRING,
                allowNull: true
            });
        }
        if (!cols.approvalChannelId) {
            await queryInterface.addColumn(TABLE, 'approvalChannelId', {
                type: DataTypes.STRING,
                allowNull: true
            });
        }
        if (!cols.approvalMessageId) {
            await queryInterface.addColumn(TABLE, 'approvalMessageId', {
                type: DataTypes.STRING,
                allowNull: true
            });
        }
    },
    async down({ context: { queryInterface } }) {
        const cols = await queryInterface.describeTable(TABLE);
        if (cols.approvalMessageId) await queryInterface.removeColumn(TABLE, 'approvalMessageId');
        if (cols.approvalChannelId) await queryInterface.removeColumn(TABLE, 'approvalChannelId');
        if (cols.approverId) await queryInterface.removeColumn(TABLE, 'approverId');
        if (cols.status) await queryInterface.removeColumn(TABLE, 'status');
    }
};
