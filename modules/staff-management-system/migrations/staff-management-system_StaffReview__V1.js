const { DataTypes } = require('sequelize');

const TABLE = 'staff_management_reviews';

module.exports = {
    async up({ context: { queryInterface } }) {
        const cols = await queryInterface.describeTable(TABLE);
        if (!cols.threadId) {
            await queryInterface.addColumn(TABLE, 'threadId', {
                type: DataTypes.STRING,
                allowNull: true
            });
        }
        if (!cols.thanksSent) {
            await queryInterface.addColumn(TABLE, 'thanksSent', {
                type: DataTypes.BOOLEAN,
                allowNull: false,
                defaultValue: false
            });
        }
        if (!cols.thanksMessageId) {
            await queryInterface.addColumn(TABLE, 'thanksMessageId', {
                type: DataTypes.STRING,
                allowNull: true
            });
        }
    },
    async down({ context: { queryInterface } }) {
        const cols = await queryInterface.describeTable(TABLE);
        if (cols.thanksMessageId) await queryInterface.removeColumn(TABLE, 'thanksMessageId');
        if (cols.thanksSent) await queryInterface.removeColumn(TABLE, 'thanksSent');
        if (cols.threadId) await queryInterface.removeColumn(TABLE, 'threadId');
    }
};
