const { localize } = require('../../../src/functions/localize');
const { finalizeActiveShift, runWithUserLock } = require('../core/duty');

module.exports.run = async (client, member) => {
    if (member.guild.id !== client.guildID) return;

    const StaffShift = client.models['staff-management-system']['StaffShift'];
    const StaffProfile = client.models['staff-management-system']['StaffProfile'];

    try {
        await runWithUserLock(member.id, async () => {
            const openShifts = await StaffShift.findAll({
                where: {
                    userId: member.id,
                    endTime: null
                }
            });

            for (const openShift of openShifts) {
                const freshProfile = await StaffProfile.findByPk(member.id);
                await finalizeActiveShift(client, openShift, freshProfile, {
                    endReason: 'FORCE_END',
                    enforceMinDuration: false,
                    guild: member.guild,
                    targetUser: member.user,
                    skipDm: true
                });
            }

            if (openShifts.length === 0) {
                await StaffProfile.update(
                    {
                        onDuty: false,
                        onBreak: false,
                        breakStartTime: null
                    },
                    { where: { userId: member.id } }
                );
            }
        });
    } catch (e) {
        client.logger.error(localize('staff-management-system', 'log-leave-err', { error: e.message }));
    }
};