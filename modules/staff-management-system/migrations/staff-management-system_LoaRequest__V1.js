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
            if (!description.note) {
                await queryInterface.addColumn(TABLE, 'note', {
                    type: DataTypes.TEXT,
                    allowNull: true
                }, { transaction });
            }
            if (!description.reminderSent) {
                await queryInterface.addColumn(TABLE, 'reminderSent', {
                    type: DataTypes.BOOLEAN,
                    defaultValue: false
                }, { transaction });
            }

            // Migrate legacy APPROVED statuses to accurate lifecycle statuses; keep ENDED as-is
            if (Object.keys(description).length > 0) {
                const now = new Date();
                await sequelize.query(
                    `UPDATE ${TABLE} SET status = 'SCHEDULED' WHERE status = 'APPROVED' AND startDate > :now`,
                    { replacements: { now }, transaction }
                );
                await sequelize.query(
                    `UPDATE ${TABLE} SET status = 'ACTIVE' WHERE status = 'APPROVED' AND endDate > :now`,
                    { replacements: { now }, transaction }
                );
                await sequelize.query(
                    `UPDATE ${TABLE} SET status = 'ACTIVE' WHERE status = 'APPROVED' AND endDate <= :now`,
                    { replacements: { now }, transaction }
                );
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
            if (Object.keys(description).length > 0) {
                await sequelize.query(
                    `UPDATE ${TABLE} SET status = 'APPROVED' WHERE status IN ('SCHEDULED', 'ACTIVE', 'EXPIRED')`,
                    { transaction }
                );
            }
            if (description.reminderSent) await queryInterface.removeColumn(TABLE, 'reminderSent', { transaction });
            if (description.note) await queryInterface.removeColumn(TABLE, 'note', { transaction });
        });
    }
};
