const { DataTypes, Model } = require('sequelize');

module.exports = class StaffManagementDutyMeta extends Model {
    static init(sequelize) {
        return super.init({
            key: {
                type: DataTypes.STRING,
                primaryKey: true,
                allowNull: false
            },
            value: {
                type: DataTypes.TEXT,
                allowNull: true
            }
        }, {
            tableName: 'staff_management_duty_meta',
            timestamps: true,
            sequelize
        });
    }
};

module.exports.config = {
    name: 'DutyMeta',
    module: 'staff-management-system'
};
