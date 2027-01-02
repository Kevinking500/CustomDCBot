const schedule = require('node-schedule');
const { Op } = require('sequelize');
const { localize } = require('../../../src/functions/localize');
const { registerProtectedMessageProvider } = require('../../../src/functions/protectedMessages');
const {
    OPEN_DB_STATUSES,
    activateStatusRequest,
    expireStatusRequest,
    scheduleStatusStart,
    scheduleStatusReminder,
    scheduleStatusExpiry,
    updateAllStatusBoards
} = require('../core/staffStatus');
const {
    initActivityCheckAutomation,
    restoreActiveActivityChecks
} = require('../core/activityChecks');
const {
    restoreActiveDutyTimers,
    initDutyLiveBoards
} = require('../core/duty');
const {
    runStartupSelfCheck,
    isFeatureDisabled
} = require('../core/healthCheck');
const { fetchMember, filterManageableRoleIds } = require('../core/localHelpers');
const suspension_check_job = 'staff-management-checks';

registerProtectedMessageProvider(async (client) => {
    const StatusListMessage = client.models?.['staff-management-system']?.['StatusListMessage'];
    if (!StatusListMessage) return [];
    const rows = await StatusListMessage.findAll({ attributes: ['channelId', 'messageId'] });
    return rows
        .filter(r => r.channelId && r.messageId)
        .map(r => ({ channelId: r.channelId, messageId: r.messageId }));
});

module.exports.run = async (client) => {
    const guild = client.guilds.cache.get(client.guildID);
    try {
        await runStartupSelfCheck(client, guild);
    } catch (e) {
        client.logger.error(localize('staff-management-system', 'log-sched-fail', {
            error: e.message
        }));
    }

    if (!isFeatureDisabled(client, 'db:LoaRequest')) {
        try {
            const LoaRequest = client.models['staff-management-system']['LoaRequest'];
            const openRequests = await LoaRequest.findAll({
                where: {
                    status: { [Op.in]: OPEN_DB_STATUSES.filter(s => s !== 'PENDING') }
                }
            });

            const now = new Date();
            for (const req of openRequests) {
                try {
                    if (new Date(req.endDate) <= now) {
                        await expireStatusRequest(client, req);
                    } else if (req.status === 'SCHEDULED' && new Date(req.startDate) <= now) {
                        await activateStatusRequest(client, req);
                    } else if (req.status === 'SCHEDULED') {
                        scheduleStatusStart(client, req);
                        scheduleStatusExpiry(client, req);
                    } else {
                        if (req.status === 'APPROVED') await req.update({ status: 'ACTIVE' });
                        scheduleStatusReminder(client, req);
                        scheduleStatusExpiry(client, req);
                    }
                } catch (e) {
                    client.logger.error(localize('staff-management-system', 'log-loa-restore-fail', {
                        id: req?.id ?? 'unknown',
                        error: e.message
                    }));
                }
            }
        } catch (e) {
            client.logger.error(localize('staff-management-system', 'log-sched-fail', {
                error: e.message
            }));
        }

        try {
            await updateAllStatusBoards(client);
        } catch (e) {
            client.logger.error(localize('staff-management-system', 'log-sched-fail', {
                error: e.message
            }));
        }
    }

    if (guild && !isFeatureDisabled(client, 'db:Infraction')) {
        try {
            await checkExpiredSuspensions(client, guild);
        } catch (e) {
            client.logger.error(localize('staff-management-system', 'log-err-exp-susp', {
                error: e.message
            }));
        }
    }

    if (!isFeatureDisabled(client, 'db:ActivityCheck')) {
        try {
            await restoreActiveActivityChecks(client);
        } catch (e) {
            client.logger.error(localize('staff-management-system', 'log-sched-fail', {
                error: e.message
            }));
        }
        if (!isFeatureDisabled(client, 'activityChecks')) {
            try {
                initActivityCheckAutomation(client);
            } catch (e) {
                client.logger.error(localize('staff-management-system', 'log-sched-fail', {
                    error: e.message
                }));
            }
        }
    }

    if (!isFeatureDisabled(client, 'db:StaffShift')) {
        try {
            await restoreActiveDutyTimers(client);
            await initDutyLiveBoards(client);
        } catch (e) {
            client.logger.error(localize('staff-management-system', 'log-sched-fail', {
                error: e.message
            }));
        }
    }

    const existingJob = schedule.scheduledJobs[suspension_check_job];
    if (existingJob) existingJob.cancel();

    schedule.scheduleJob(suspension_check_job, '0 * * * *', async () => {
        if (!client.botReadyAt) return;

        const targetGuild = client.guilds.cache.get(client.guildID);
        if (!targetGuild) return;

        try {
            await checkExpiredSuspensions(client, targetGuild);
        } catch (e) {
            client.logger.error(localize('staff-management-system', 'log-err-exp-susp', {
                error: e.message
            }));
        }
    });
};

async function checkExpiredSuspensions(client, guild) {
    const Infraction = client.models['staff-management-system']['Infraction'];
    const StaffProfile = client.models['staff-management-system']['StaffProfile'];
    const config = client.configurations['staff-management-system']['infractions'];
    const now = new Date();

    const expiredSuspensions = await Infraction.findAll({
        where: {
            type: 'Suspension',
            active: true,
            expiresAt: {
                [Op.not]: null,
                [Op.lte]: now
            }
        }
    });

    for (const susp of expiredSuspensions) {
        const [member, profile] = await Promise.all([
            fetchMember(guild, susp.userId),
            StaffProfile.findByPk(susp.userId)
        ]);

        try {
            let rolesToRestore = [];
            if (profile?.suspendedRoles) {
                try {
                    const parsed = JSON.parse(profile.suspendedRoles);
                    if (Array.isArray(parsed)) rolesToRestore = parsed;
                } catch (e) {
                    client.logger.warn(localize('staff-management-system', 'log-susp-roles-parse-fail', {
                        user: susp.userId,
                        error: e.message
                    }));
                }
            }
            
            let restoreFailed = false;
            if (member) {
                if (rolesToRestore.length > 0) {
                    const { validIds, skippedIds } = await filterManageableRoleIds(guild, rolesToRestore);
                    if (skippedIds.length > 0) {
                        client.logger.warn(localize('staff-management-system', 'log-susp-role-skip', {
                            roles: skippedIds.join(', '),
                            user: member.user.tag
                        }));
                    }
                    if (validIds.length > 0) {
                        await member.roles.add(validIds).catch(e => {
                            restoreFailed = true;
                            client.logger.warn(localize('staff-management-system', 'log-susp-roles-restore-fail', {
                                user: member.user.tag,
                                error: e.message
                            }));
                        });
                    }
                }

                if (config.suspensionRole) {
                    const { validIds: suspValid } = await filterManageableRoleIds(guild, [config.suspensionRole]);
                    if (suspValid.length > 0 && (!member.roles?.cache?.has || member.roles.cache.has(config.suspensionRole))) {
                        await member.roles.remove(config.suspensionRole).catch(e => {
                            restoreFailed = true;
                            client.logger.warn(localize('staff-management-system', 'log-susp-role-remove-fail', {
                                user: member.user.tag,
                                error: e.message
                            }));
                        });
                    }
                }
            }

            if (restoreFailed) continue;

            if (typeof Infraction.update === 'function' && susp.caseId !== undefined) {
                const res = await Infraction.update(
                    { active: false },
                    { where: { caseId: susp.caseId, active: true } }
                );
                const affected = Array.isArray(res) ? res[0] : res;
                if (affected === 0) continue;
            } else {
                await susp.update({ active: false });
            }

            if (profile) {
                // If the member left, clear isSuspended now but keep saved roles for restoration on rejoin
                await profile.update(member
                    ? { isSuspended: false, suspendedRoles: null }
                    : { isSuspended: false }
                );
            }

            if (member) {
                client.logger.info(localize('staff-management-system', 'log-susp-end', {
                    tag: member.user.tag
                }));
            }
        } catch (e) {
            client.logger.error(localize('staff-management-system', 'log-susp-err', {
                error: e.message
            }));
        }
    }
}