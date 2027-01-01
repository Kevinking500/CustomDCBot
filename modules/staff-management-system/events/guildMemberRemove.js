const { localize } = require('../../../src/functions/localize');

module.exports.run = async (client, member) => {
    if (member.guild.id !== client.guildID) return;

    const StaffShift = client.models['staff-management-system']['StaffShift'];
    const StaffProfile = client.models['staff-management-system']['StaffProfile'];

    try {
        const profile = await StaffProfile.findByPk(member.id);
        const openShifts = await StaffShift.findAll({
            where: {
                userId: member.id,
                endTime: null
            }
        });

        for (const openShift of openShifts) {
            const now = new Date();
            const startMs = new Date(openShift.startTime).getTime();
            let breakSeconds = Math.max(0, parseInt(openShift.totalBreakSeconds, 10) || 0);

            if (profile?.onBreak && profile.breakStartTime) {
                const breakStartedMs = new Date(profile.breakStartTime).getTime();
                if (!Number.isNaN(breakStartedMs) && breakStartedMs <= now.getTime()) {
                    breakSeconds += Math.max(0, Math.floor((now.getTime() - breakStartedMs) / 1000));
                }
            }

            const wallSeconds = Number.isNaN(startMs) ? 0 : Math.max(0, Math.floor((now.getTime() - startMs) / 1000));
            const duration = Math.max(0, wallSeconds - breakSeconds);

            await openShift.update({
                endTime: now,
                duration
            });
        }

        await StaffProfile.update(
            {
                onDuty: false,
                onBreak: false,
                breakStartTime: null
            },
            { where: { userId: member.id } }
        );

    } catch (e) {
        client.logger.error(localize('staff-management-system', 'log-leave-err', { error: e.message }));
    }
};