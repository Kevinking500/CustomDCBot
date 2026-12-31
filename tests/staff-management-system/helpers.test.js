/*
 * Pure-logic tests for the staff-management-system helper functions exported
 * from core/localHelpers.js:
 *   - checkStaffPermissions(): admin shortcut, per-level role gating
 *     (staff/supervisor/management), and the no-member / no-roles defaults
 *   - parseDurationToDays(): parses "5d"/"2w"/"3m" duration strings to days,
 *     defaulting the unit to days, and rejecting malformed input
 *   - getSafeChannelId(): coerces array/string channel config into a single id
 *   - formatDuration(): humanises a second count into h/m/s parts
 *   - getIsoWeekNumber(): ISO-8601 week numbers for known dates
 *
 * localize is auto-stubbed by jest.config moduleNameMapper, so the formatted
 * strings carry deterministic "namespace.key" tokens we can assert against.
 */

const {
    checkStaffPermissions,
    parseDurationToDays,
    parseStartDateInput,
    formatStatusLabel,
    getSafeChannelId,
    formatDuration,
    getIsoWeekNumber,
    chunkFieldLines,
    buildMentionFields
} = require('../../modules/staff-management-system/core/localHelpers');

function member(roleIds, {admin = false} = {}) {
    return {
        permissions: {has: (p) => admin && p === 'Administrator'},
        roles: {cache: {some: (fn) => roleIds.some(id => fn({id}))}}
    };
}

const config = {
    staffRoles: ['staff'],
    supervisorRoles: ['sup'],
    managementRoles: ['mgmt']
};

describe('checkStaffPermissions', () => {
    test('returns false when no member is supplied', () => {
        expect(checkStaffPermissions(null, config, 'staff')).toBe(false);
    });

    test('administrators always pass regardless of level', () => {
        expect(checkStaffPermissions(member([], {admin: true}), config, 'management')).toBe(true);
    });

    test('staff level accepts staff, supervisor and management roles', () => {
        expect(checkStaffPermissions(member(['staff']), config, 'staff')).toBe(true);
        expect(checkStaffPermissions(member(['sup']), config, 'staff')).toBe(true);
        expect(checkStaffPermissions(member(['mgmt']), config, 'staff')).toBe(true);
    });

    test('supervisor level rejects plain staff but accepts supervisor/management', () => {
        expect(checkStaffPermissions(member(['staff']), config, 'supervisor')).toBe(false);
        expect(checkStaffPermissions(member(['sup']), config, 'supervisor')).toBe(true);
        expect(checkStaffPermissions(member(['mgmt']), config, 'supervisor')).toBe(true);
    });

    test('management level only accepts management roles', () => {
        expect(checkStaffPermissions(member(['sup']), config, 'management')).toBe(false);
        expect(checkStaffPermissions(member(['mgmt']), config, 'management')).toBe(true);
    });

    test('a member with none of the configured roles is rejected', () => {
        expect(checkStaffPermissions(member(['other']), config, 'staff')).toBe(false);
    });

    test('defaults to the staff level for an unknown level', () => {
        expect(checkStaffPermissions(member(['staff']), config, 'bogus')).toBe(true);
    });
});

describe('parseDurationToDays', () => {
    test('returns null for empty/invalid input', () => {
        expect(parseDurationToDays(null)).toBeNull();
        expect(parseDurationToDays('')).toBeNull();
        expect(parseDurationToDays('abc')).toBeNull();
        expect(parseDurationToDays('5x')).toBeNull();
    });

    test('defaults a bare number to days', () => {
        expect(parseDurationToDays('5')).toBe(5);
        expect(parseDurationToDays('5d')).toBe(5);
    });

    test('converts weeks and months', () => {
        expect(parseDurationToDays('2w')).toBe(14);
        expect(parseDurationToDays('3m')).toBe(90);
    });

    test('is case-insensitive on the unit', () => {
        expect(parseDurationToDays('1W')).toBe(7);
        expect(parseDurationToDays('1M')).toBe(30);
    });
});

describe('getSafeChannelId', () => {
    test('returns the first element of a non-empty array', () => {
        expect(getSafeChannelId(['a', 'b'])).toBe('a');
    });

    test('returns a plain string unchanged', () => {
        expect(getSafeChannelId('chan')).toBe('chan');
    });

    test('returns null for empty arrays and other types', () => {
        expect(getSafeChannelId([])).toBeNull();
        expect(getSafeChannelId(null)).toBeNull();
        expect(getSafeChannelId(undefined)).toBeNull();
        expect(getSafeChannelId(42)).toBeNull();
    });
});

describe('formatDuration', () => {
    test('returns the zero token for non-positive durations', () => {
        expect(formatDuration(0)).toContain('time-zero');
        expect(formatDuration(-5)).toContain('time-zero');
    });

    test('includes hours, minutes and seconds parts as needed', () => {
        const out = formatDuration(3661); // 1h 1m 1s
        expect(out).toContain('1 staff-management-system.time-hour');
        expect(out).toContain('1 staff-management-system.time-min');
        expect(out).toContain('1 staff-management-system.time-sec');
    });

    test('omits zero-valued parts', () => {
        const out = formatDuration(120); // exactly 2 minutes
        expect(out).toContain('2 staff-management-system.time-mins');
        expect(out).not.toContain('time-hour');
        expect(out).not.toContain('time-sec');
    });
});

describe('getIsoWeekNumber', () => {
    test('Jan 4th is always in ISO week 1', () => {
        expect(getIsoWeekNumber(new Date(Date.UTC(2024, 0, 4)))).toBe(1);
    });

    test('computes mid-year week numbers', () => {
        // 2024-07-01 is a Monday in ISO week 27.
        expect(getIsoWeekNumber(new Date(Date.UTC(2024, 6, 1)))).toBe(27);
    });

    test('Dec 31 2020 belongs to ISO week 53', () => {
        expect(getIsoWeekNumber(new Date(Date.UTC(2020, 11, 31)))).toBe(53);
    });
});


describe('chunkFieldLines', () => {
    test('returns a single field when everything fits', () => {
        expect(chunkFieldLines('Name', ['a', 'b'])).toEqual([{name: 'Name', value: 'a\nb'}]);
    });

    test('returns no fields for no items', () => {
        expect(chunkFieldLines('Name', [])).toEqual([]);
    });

    test('splits at 1024 characters and numbers continuation fields', () => {
        const lines = Array.from({length: 40}, () => 'x'.repeat(99));
        const fields = chunkFieldLines('Name', lines);
        expect(fields.length).toBeGreaterThan(1);
        expect(fields[0].name).toBe('Name');
        expect(fields[1].name).toBe('Name (2)');
        for (const f of fields) expect(f.value.length).toBeLessThanOrEqual(1024);
        expect(fields.map(f => f.value).join('\n').split('\n')).toHaveLength(40);
    });

    test('counts the separator and truncates a single oversized item', () => {
        const fields = chunkFieldLines('Name', ['a'.repeat(1000), 'b'.repeat(30), 'c'.repeat(2000)], ', ');
        expect(fields).toHaveLength(3);
        expect(fields[2].value).toHaveLength(1024);
    });
});

describe('buildMentionFields', () => {
    test('shows the none placeholder for an empty list', () => {
        expect(buildMentionFields('Name', [])).toEqual([{name: 'Name', value: 'staff-management-system.info-none'}]);
    });

    test('lists every mention comma separated when the list is short', () => {
        expect(buildMentionFields('Name', [{id: '1'}, {id: '2'}])).toEqual([{name: 'Name', value: '<@1>, <@2>'}]);
    });

    test('caps long lists with a more-marker and never cuts a mention in half', () => {
        const members = Array.from({length: 500}, (_, i) => ({id: String(100000000000000000 + i)}));
        const fields = buildMentionFields('Name', members);
        const joined = fields.map(f => f.value).join(', ');
        expect(joined).toContain('ac-more');
        expect(joined.match(/<@\d+>/g).every(m => m.length === 21)).toBe(true);
        expect(fields.length).toBeLessThanOrEqual(2);
    });
});

describe('parseStartDateInput', () => {
    const now = new Date(2026, 11, 13, 14, 30, 15, 0);

    test('returns immediate now when omitted or blank', () => {
        expect(parseStartDateInput(null, now)).toEqual({startDate: now, isFuture: false});
        expect(parseStartDateInput('   ', now)).toEqual({startDate: now, isFuture: false});
    });

    test('rejects invalid formats and impossible calendar dates', () => {
        expect(parseStartDateInput('2026-12-20', now)).toEqual({error: 'err-invalid-start-date'});
        expect(parseStartDateInput('1-1-2027', now)).toEqual({error: 'err-invalid-start-date'});
        expect(parseStartDateInput('31-02-2026', now)).toEqual({error: 'err-invalid-start-date'});
        expect(parseStartDateInput('31-04-2026', now)).toEqual({error: 'err-invalid-start-date'});
    });

    test('rejects dates in the past', () => {
        expect(parseStartDateInput('12-12-2026', now)).toEqual({error: 'err-past-start-date'});
    });

    test('treats today DD-MM-YYYY as starting immediately at request time', () => {
        expect(parseStartDateInput('13-12-2026', now)).toEqual({startDate: now, isFuture: false});
    });

    test('preserves request time-of-day on future DD-MM-YYYY dates', () => {
        const res = parseStartDateInput('25-12-2026', now);
        expect(res.isFuture).toBe(true);
        expect(res.startDate.getFullYear()).toBe(2026);
        expect(res.startDate.getMonth()).toBe(11);
        expect(res.startDate.getDate()).toBe(25);
        expect(res.startDate.getHours()).toBe(14);
        expect(res.startDate.getMinutes()).toBe(30);
        expect(res.startDate.getSeconds()).toBe(15);
    });
});

describe('formatStatusLabel', () => {
    test('maps internal uppercase statuses to localized non-caps labels', () => {
        expect(formatStatusLabel('PENDING')).toBe('staff-management-system.status-label-pending');
        expect(formatStatusLabel('SCHEDULED')).toBe('staff-management-system.status-label-scheduled');
        expect(formatStatusLabel('ACTIVE')).toBe('staff-management-system.status-label-active');
        expect(formatStatusLabel('EXPIRED')).toBe('staff-management-system.status-label-expired');
        expect(formatStatusLabel('ENDED_EARLY')).toBe('staff-management-system.status-label-ended-early');
        expect(formatStatusLabel('CANCELLED')).toBe('staff-management-system.status-label-cancelled');
        expect(formatStatusLabel('DENIED')).toBe('staff-management-system.status-label-denied');
    });

    test('title-cases unknown statuses without all-caps', () => {
        expect(formatStatusLabel('SOME_CUSTOM_STATUS')).toBe('Some Custom Status');
    });
});

describe('cache-first Discord lookup helpers', () => {
    const {
        fetchMember,
        fetchChannel,
        fetchUser,
        getAdminMembers,
        prepareEmbedTemplate,
        getConfirmModalStrings
    } = require('../../modules/staff-management-system/core/localHelpers');

    test('fetchMember returns cached member without calling fetch', async () => {
        const cached = { id: 'u1' };
        const fetch = jest.fn();
        const guild = { members: { cache: new Map([['u1', cached]]), fetch } };
        expect(await fetchMember(guild, 'u1')).toBe(cached);
        expect(fetch).not.toHaveBeenCalled();
    });

    test('fetchMember fetches on cache miss and returns null on error', async () => {
        const fetched = { id: 'u2' };
        const guild = { members: { cache: new Map(), fetch: jest.fn().mockResolvedValue(fetched) } };
        expect(await fetchMember(guild, 'u2')).toBe(fetched);
        expect(guild.members.fetch).toHaveBeenCalledWith('u2');

        const failingGuild = { members: { cache: new Map(), fetch: jest.fn().mockRejectedValue(new Error('nope')) } };
        expect(await fetchMember(failingGuild, 'u3')).toBeNull();
    });

    test('fetchChannel returns cached channel before fetching', async () => {
        const cached = { id: 'c1' };
        const fetch = jest.fn();
        const guild = { channels: { cache: new Map([['c1', cached]]), fetch } };
        expect(await fetchChannel(guild, 'c1')).toBe(cached);
        expect(fetch).not.toHaveBeenCalled();
    });

    test('fetchUser returns cached user before fetching', async () => {
        const cached = { id: 'u1' };
        const fetch = jest.fn();
        const client = { users: { cache: new Map([['u1', cached]]), fetch } };
        expect(await fetchUser(client, 'u1')).toBe(cached);
        expect(fetch).not.toHaveBeenCalled();
    });

    test('getAdminMembers uses cache when populated and skips bots', async () => {
        const admin = { id: 'a1', user: { bot: false }, permissions: { has: p => p === 'Administrator' } };
        const botAdmin = { id: 'b1', user: { bot: true }, permissions: { has: p => p === 'Administrator' } };
        const regular = { id: 'r1', user: { bot: false }, permissions: { has: () => false } };
        const fetch = jest.fn();
        const guild = {
            members: {
                cache: new Map([['a1', admin], ['b1', botAdmin], ['r1', regular]]),
                fetch
            }
        };
        expect(await getAdminMembers(guild)).toEqual([admin]);
        expect(fetch).not.toHaveBeenCalled();
    });

    test('getAdminMembers falls back to full fetch when cache has fewer than 2 entries', async () => {
        const admin = { id: 'a1', user: { bot: false }, permissions: { has: p => p === 'Administrator' } };
        const fetched = new Map([['a1', admin]]);
        const fetch = jest.fn().mockResolvedValue(fetched);
        const guild = { members: { cache: new Map(), fetch } };
        expect(await getAdminMembers(guild)).toEqual([admin]);
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    test('prepareEmbedTemplate adds _schema v3 without mutating the original object', () => {
        const original = { embeds: [{ title: 'Hello' }] };
        const prepared = prepareEmbedTemplate(original);
        expect(prepared._schema).toBe('v3');
        expect(original._schema).toBeUndefined();
        expect(prepareEmbedTemplate(null)).toBeNull();
    });

    test('getConfirmModalStrings returns phrase and label strings', () => {
        const res = getConfirmModalStrings();
        expect(res.phrase).toContain('del-conf-phrase');
        expect(res.label).toContain('mod-del-lbl');
    });

    test('fetchFreshAdminMembers shares in-flight requests and caches fresh results', async () => {
        const { fetchFreshAdminMembers } = require('../../modules/staff-management-system/core/localHelpers');
        const admin = { id: 'a1', user: { bot: false }, permissions: { has: p => p === 'Administrator' } };
        let resolveFetch;
        const fetch = jest.fn(() => new Promise(res => { resolveFetch = res; }));
        const guild = { members: { cache: new Map(), fetch } };

        const p1 = fetchFreshAdminMembers(guild, 30000);
        const p2 = fetchFreshAdminMembers(guild, 30000);
        resolveFetch(new Map([['a1', admin]]));

        const [r1, r2] = await Promise.all([p1, p2]);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(r1).toEqual([admin]);
        expect(r2).toEqual([admin]);

        // Reuses cached fresh result inside TTL
        const r3 = await fetchFreshAdminMembers(guild, 30000);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(r3).toEqual([admin]);
    });

    test('fetchFreshAdminMembers returns null on fetch failure and does not cache the failure', async () => {
        const { fetchFreshAdminMembers } = require('../../modules/staff-management-system/core/localHelpers');
        const admin = { id: 'a2', user: { bot: false }, permissions: { has: p => p === 'Administrator' } };
        const fetch = jest.fn()
            .mockRejectedValueOnce(new Error('gateway timeout'))
            .mockResolvedValueOnce(new Map([['a2', admin]]));
        const guild = { members: { cache: new Map(), fetch } };

        expect(await fetchFreshAdminMembers(guild, 30000)).toBeNull();
        expect(await fetchFreshAdminMembers(guild, 30000)).toEqual([admin]);
        expect(fetch).toHaveBeenCalledTimes(2);
    });
});
