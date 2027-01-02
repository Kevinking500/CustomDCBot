const reviews = require('../../modules/staff-management-system/core/reviews');
const profiles = require('../../modules/staff-management-system/core/profiles');
const interactionCreate = require('../../modules/staff-management-system/events/interactionCreate');
const staffCmd = require('../../modules/staff-management-system/commands/staff-management');

function makeUser(id, username) {
    return {
        id,
        username,
        tag: username,
        toString: () => `<@${id}>`,
        displayAvatarURL: () => 'https://example.com/a.png',
        send: jest.fn().mockResolvedValue()
    };
}

function makeMember(user, roles = [], isAdmin = false) {
    return {
        id: user.id,
        user,
        permissions: { has: (p) => isAdmin && p === 'Administrator' },
        roles: { cache: { some: (fn) => roles.some(r => fn({ id: r })) } },
        presence: null
    };
}

function makeClient({ reviewsConfig = {}, profilesConfig = {}, profileRows = [], reviewRows = [], users = [], channel = null } = {}) {
    const userMap = new Map(users.map(u => [u.id, u]));
    const memberMap = new Map(users.map(u => [u.id, makeMember(u, ['staff'])]));
    const profilesArr = profileRows;
    const reviewsArr = reviewRows;

    const StaffProfile = {
        findByPk: jest.fn(async (id) => profilesArr.find(p => p.userId === id) || null),
        findOrCreate: jest.fn(async ({ where }) => {
            let row = profilesArr.find(p => p.userId === where.userId);
            if (!row) {
                row = {
                    userId: where.userId,
                    reviewDmsEnabled: true,
                    isReviewBlocked: false,
                    reviewBlockReason: null,
                    reviewBlockedBy: null,
                    update: jest.fn(async (patch) => Object.assign(row, patch))
                };
                profilesArr.push(row);
            } else if (!row.update) {
                row.update = jest.fn(async (patch) => Object.assign(row, patch));
            }
            return [row, false];
        }),
        upsert: jest.fn(async (data) => {
            const row = profilesArr.find(p => p.userId === data.userId);
            if (row) Object.assign(row, data);
            else profilesArr.push({ ...data });
        })
    };

    const StaffReview = {
        create: jest.fn(async (data) => {
            const row = {
                id: reviewsArr.length + 1,
                thanksSent: false,
                threadId: null,
                thanksMessageId: null,
                ...data,
                update: jest.fn(async (patch) => Object.assign(row, patch)),
                destroy: jest.fn(async () => {
                    const idx = reviewsArr.indexOf(row);
                    if (idx !== -1) reviewsArr.splice(idx, 1);
                })
            };
            reviewsArr.push(row);
            return row;
        }),
        findByPk: jest.fn(async (id) => reviewsArr.find(r => r.id === id) || null),
        findAll: jest.fn(async ({ where } = {}) => reviewsArr.filter(r => !where?.targetId || r.targetId === where.targetId))
    };

    const channelsMap = new Map();
    if (channel) channelsMap.set(channel.id, channel);

    const guild = {
        id: 'g1',
        members: {
            fetch: jest.fn(async (id) => memberMap.get(id) || null)
        },
        channels: {
            cache: channelsMap,
            fetch: jest.fn(async (id) => channelsMap.get(id) || null)
        }
    };

    return {
        guildID: 'g1',
        botReadyAt: Date.now(),
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        users: {
            fetch: jest.fn(async (id) => userMap.get(id) || null)
        },
        guilds: {
            cache: new Map([['g1', guild]])
        },
        configurations: {
            'staff-management-system': {
                configuration: { staffRoles: ['staff'], supervisorRoles: ['sup'], managementRoles: ['mgmt'] },
                reviews: {
                    enableReviews: true,
                    onlyAllowStaffReview: true,
                    allowReviewDeletion: true,
                    createReviewThread: false,
                    allowSayThanks: true,
                    dmReviewedStaff: true,
                    reviewLogChannel: channel?.id || '',
                    ratingMessage: { _schema: 'v3', embeds: [{ title: 'Review #%id%', description: '%comment%' }] },
                    reviewDmMessage: { _schema: 'v3', embeds: [{ title: 'DM #%id%', description: '%comment%' }] },
                    sayThanksMessage: { _schema: 'v3', embeds: [{ title: 'Thanks!', description: '%staff-mention%' }] },
                    ...reviewsConfig
                },
                profiles: {
                    enableProfiles: true,
                    onlyAllowStaffProfile: false,
                    profileEmbedMessage: { _schema: 'v3', embeds: [{ title: '%username%', description: '%intro%' }] },
                    ...profilesConfig
                }
            }
        },
        models: {
            'staff-management-system': { StaffProfile, StaffReview }
        },
        _guild: guild,
        _profiles: profilesArr,
        _reviews: reviewsArr
    };
}

describe('Reviews overhaul & profile dropdown', () => {
    test('staff-management removes profile.edit and exposes review.delete & review.blocklist', () => {
        expect(staffCmd.subcommands.profile.edit).toBeUndefined();
        expect(staffCmd.subcommands.review.delete).toBeDefined();
        expect(staffCmd.subcommands.review.blocklist).toBeDefined();
        const opts = staffCmd.config.options({
            configurations: {
                'staff-management-system': {
                    profiles: { enableProfiles: true },
                    reviews: { enableReviews: true, allowReviewDeletion: true }
                }
            }
        });
        const prof = opts.find(o => o.name === 'profile');
        expect(prof.options.some(o => o.name === 'edit')).toBe(false);
        const rev = opts.find(o => o.name === 'review');
        expect(rev.options.some(o => o.name === 'delete')).toBe(true);
        expect(rev.options.some(o => o.name === 'blocklist')).toBe(true);
    });

    test('blocked user cannot submit a review', async () => {
        const author = makeUser('a1', 'BlockedGuy');
        const target = makeUser('t1', 'StaffMember');
        const client = makeClient({
            users: [author, target],
            profileRows: [{ userId: 'a1', isReviewBlocked: true, reviewBlockReason: 'Spamming reviews' }]
        });
        const i = {
            user: author,
            guild: client._guild,
            deferReply: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue()
        };

        await reviews.submitReview(client, i, target, 1, 'bad');
        expect(client._reviews.length).toBe(0);
        expect(i.editReply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('err-rev-blocked')
        }));
    });

    test('submitReview creates thread and places Say Thanks inside thread when enabled, and sends review DM with opt-out button', async () => {
        const author = makeUser('a1', 'Reviewer');
        const target = makeUser('t1', 'StaffMember');
        const thread = {
            id: 'th-1',
            send: jest.fn().mockResolvedValue({ id: 'th-msg-1' })
        };
        const sentMsg = {
            id: 'm-1',
            url: 'https://discord.com/channels/g1/c1/m-1',
            startThread: jest.fn().mockResolvedValue(thread),
            edit: jest.fn()
        };
        const channel = { id: 'c1', send: jest.fn().mockResolvedValue(sentMsg) };
        const client = makeClient({
            reviewsConfig: { createReviewThread: true, reviewThreadName: 'Review #%id% - %staff-name%' },
            users: [author, target],
            channel
        });
        const i = {
            user: author,
            guild: client._guild,
            deferReply: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue()
        };

        await reviews.submitReview(client, i, target, 5, 'Awesome help!');
        expect(sentMsg.startThread).toHaveBeenCalledWith(expect.objectContaining({
            name: 'Review #1 - StaffMember'
        }));
        expect(thread.send).toHaveBeenCalledTimes(1);
        expect(target.send).toHaveBeenCalledTimes(1);
        const dmRow = target.send.mock.calls[0][0].components[0];
        expect(dmRow.components[0].custom_id).toBe('staff-mgmt_rev-dm-off_t1');
    });

    test('Say thanks opens optional message modal, sends DM with message, removes button after use, and leaves button if author has DMs closed', async () => {
        const author = makeUser('a1', 'Reviewer');
        const target = makeUser('t1', 'StaffMember');
        const review = {
            id: 1, targetId: 't1', authorId: 'a1', stars: 5,
            threadId: 'th-1', thanksMessageId: 'th-msg-1', thanksSent: false
        };
        const client = makeClient({ users: [author, target], reviewRows: [review] });
        review.update = jest.fn(async (p) => Object.assign(review, p));

        // Button opens optional message modal
        const iBtn = {
            user: target,
            showModal: jest.fn().mockResolvedValue(),
            reply: jest.fn().mockResolvedValue()
        };
        await reviews.handleReviewThanksButton(client, iBtn, '1');
        expect(iBtn.showModal).toHaveBeenCalledTimes(1);

        // First submit attempt: author DMs closed
        author.send.mockRejectedValueOnce(Object.assign(new Error('closed'), { code: 50007 }));
        const iFail = {
            user: target,
            message: { id: 'th-msg-1' },
            fields: { getTextInputValue: () => 'Thanks a ton!' },
            reply: jest.fn().mockResolvedValue(),
            deferUpdate: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue(),
            followUp: jest.fn().mockResolvedValue()
        };
        await reviews.handleReviewThanksSubmit(client, iFail, '1');
        expect(iFail.editReply).not.toHaveBeenCalled();
        expect(iFail.followUp).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('err-dm-closed')
        }));

        // Second submit attempt: succeeds with personal message and removes button
        const iOk = {
            user: target,
            message: { id: 'th-msg-1' },
            fields: { getTextInputValue: () => 'Thanks a ton!' },
            reply: jest.fn().mockResolvedValue(),
            deferUpdate: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue(),
            followUp: jest.fn().mockResolvedValue()
        };
        await reviews.handleReviewThanksSubmit(client, iOk, '1');
        expect(review.thanksSent).toBe(true);
        const sentEmbed = author.send.mock.calls[1][0].embeds[0];
        const fields = sentEmbed.data?.fields || sentEmbed.fields || [];
        expect(fields.some(f => f.value === 'Thanks a ton!')).toBe(true);
        expect(iOk.deferUpdate).toHaveBeenCalledTimes(1);
        expect(iOk.editReply).toHaveBeenCalledWith(expect.objectContaining({ components: [] }));
    });

    test('DM-safe rev-dm-off disables reviewDmsEnabled without a guild', async () => {
        const target = makeUser('t1', 'StaffMember');
        const client = makeClient({ users: [target] });
        const dmInt = {
            customId: 'staff-mgmt_rev-dm-off_t1',
            guild: null,
            user: target,
            replied: false,
            deferred: false,
            update: jest.fn().mockResolvedValue(),
            followUp: jest.fn().mockResolvedValue()
        };

        await interactionCreate.run(client, dmInt);
        expect(client._profiles[0].reviewDmsEnabled).toBe(false);
        expect(dmInt.update).toHaveBeenCalledTimes(1);
    });

    test('deleteReview deletes DB row, Discord message, thread, and logs as info', async () => {
        const sup = makeUser('s1', 'Supervisor');
        const thread = { id: '999', delete: jest.fn().mockResolvedValue() };
        const msg = { id: '333', delete: jest.fn().mockResolvedValue() };
        const channel = { id: '222', messages: { fetch: jest.fn().mockResolvedValue(msg) } };
        const review = {
            id: 5, targetId: 't1', authorId: 'a1', stars: 1,
            messageUrl: 'https://discord.com/channels/111/222/333',
            threadId: '999'
        };
        const client = makeClient({ users: [sup], reviewRows: [review], channel });
        client._guild.channels.cache.set('999', thread);
        review.destroy = jest.fn(async () => client._reviews.splice(0, 1));

        const i = {
            user: sup,
            member: makeMember(sup, ['sup']),
            guild: client._guild,
            deferReply: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue()
        };

        await reviews.deleteReview(client, i, 5, 'Trolling');
        expect(thread.delete).toHaveBeenCalled();
        expect(msg.delete).toHaveBeenCalled();
        expect(review.destroy).toHaveBeenCalled();
        expect(client.logger.info).toHaveBeenCalledWith(expect.stringContaining('log-rev-deleted'));
    });

    test('profile view includes dropdown only for owner, and toggling review DMs updates StaffProfile', async () => {
        const owner = makeUser('u1', 'Owner');
        const other = makeUser('u2', 'Other');
        const client = makeClient({ users: [owner, other] });

        const ownInt = {
            user: owner,
            member: makeMember(owner, ['staff']),
            guild: client._guild,
            editReply: jest.fn().mockResolvedValue()
        };
        await profiles.handleProfileView(client, ownInt, owner);
        expect(ownInt.editReply.mock.calls[0][0].components).toBeDefined();
        expect(ownInt.editReply.mock.calls[0][0].components[0].components[0].custom_id).toBe('staff-mgmt_prof-select_u1');

        const toggleInt = {
            user: owner,
            member: makeMember(owner, ['staff']),
            guild: client._guild,
            values: ['toggle-rev-dm'],
            deferUpdate: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue(),
            followUp: jest.fn().mockResolvedValue()
        };
        await profiles.handleProfileSelect(client, toggleInt, 'u1');
        expect(client._profiles[0].reviewDmsEnabled).toBe(false);
        expect(toggleInt.followUp).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('succ-rev-dm-off')
        }));

        const viewOtherInt = {
            user: other,
            member: makeMember(other, ['sup']),
            guild: client._guild,
            editReply: jest.fn().mockResolvedValue()
        };
        await profiles.handleProfileView(client, viewOtherInt, owner);
        expect(viewOtherInt.editReply.mock.calls[0][0].components).toBeUndefined();
    });

    test('submitReview sets dynamic embed color based on 1-5 star rating on review and DM embeds', async () => {
        const expectedColors = {
            1: 0xe74c3c,
            2: 0xff6b9d,
            3: 0xf39c12,
            4: 0xa3e635,
            5: 0x2ecc71
        };
        for (const stars of [1, 2, 3, 4, 5]) {
            const author = makeUser('a1', 'Reviewer');
            const target = makeUser('t1', 'StaffMember');
            const sentMsg = { id: '1', url: 'https://discord.com/channels/1/2/3' };
            const channel = { id: 'c1', send: jest.fn().mockResolvedValue(sentMsg) };
            const client = makeClient({ users: [author, target], channel });
            const i = {
                user: author,
                guild: client._guild,
                deferReply: jest.fn().mockResolvedValue(),
                editReply: jest.fn().mockResolvedValue()
            };

            await reviews.submitReview(client, i, target, stars, 'rating test');
            const revEmbed = channel.send.mock.calls[0][0].embeds[0];
            const dmEmbed = target.send.mock.calls[0][0].embeds[0];
            expect(revEmbed.data?.color ?? revEmbed.color).toBe(expectedColors[stars]);
            expect(dmEmbed.data?.color ?? dmEmbed.color).toBe(expectedColors[stars]);
        }
    });

    test('handleReviewBlockSubmit updates the existing embed instead of replying again', async () => {
        const sup = makeUser('s1', 'Supervisor');
        const target = makeUser('t1', 'Spammer');
        const client = makeClient({ users: [sup, target] });
        const i = {
            user: sup,
            member: makeMember(sup, ['sup']),
            guild: client._guild,
            message: { id: 'orig-1' },
            fields: { getTextInputValue: () => 'Repeated spam reviews' },
            deferUpdate: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue(),
            reply: jest.fn().mockResolvedValue()
        };

        await reviews.handleReviewBlockSubmit(client, i, 't1');
        expect(i.deferUpdate).toHaveBeenCalledTimes(1);
        expect(i.editReply).toHaveBeenCalledTimes(1);
        expect(i.reply).not.toHaveBeenCalled();
        expect(i.editReply.mock.calls[0][0].components[0].components[0].custom_id).toBe('staff-mgmt_rev-unblock_t1');
        expect(client._profiles[0].isReviewBlocked).toBe(true);
    });

    test('deleteReview uses err-rev-del-dis when review deletion is disabled', async () => {
        const sup = makeUser('s1', 'Supervisor');
        const client = makeClient({ reviewsConfig: { allowReviewDeletion: false }, users: [sup] });
        const i = {
            user: sup,
            member: makeMember(sup, ['sup']),
            guild: client._guild,
            deferReply: jest.fn().mockResolvedValue(),
            editReply: jest.fn().mockResolvedValue()
        };

        await reviews.deleteReview(client, i, 1);
        expect(i.editReply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('err-rev-del-dis')
        }));
    });
});
