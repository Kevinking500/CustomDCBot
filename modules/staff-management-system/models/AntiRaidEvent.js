const { DataTypes, Model } = require('sequelize');

module.exports = class StaffManagementAntiRaidEvent extends Model {
    static init(sequelize) {
        return super.init({
            id: {
                type: DataTypes.INTEGER,
                primaryKey: true,
                autoIncrement: true
            },
            actorId: {
                type: DataTypes.STRING,
                allowNull: false
            },
            action: {
                type: DataTypes.STRING,
                allowNull: false
            },
            targetId: {
                type: DataTypes.STRING,
                allowNull: true
            },
            channelId: {
                type: DataTypes.STRING,
                allowNull: true
            },
            summary: {
                type: DataTypes.TEXT,
                allowNull: true
            },
            blocked: {
                type: DataTypes.BOOLEAN,
                allowNull: false,
                defaultValue: false
            }
        }, {
            tableName: 'staff_management_anti_raid_events',
            timestamps: true,
            indexes: [
                { fields: ['actorId', 'createdAt'] },
                { fields: ['action', 'createdAt'] },
                { fields: ['createdAt'] }
            ],
            sequelize
        });
    }
};

module.exports.config = {
    name: 'AntiRaidEvent',
    module: 'staff-management-system'
};
