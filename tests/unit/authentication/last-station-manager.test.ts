import {
  assertStationManagerRemains,
  type OrgMemberAccount,
} from '../../../shared/authentication/src/last-station-manager';

const NOW = Date.parse('2026-01-15T12:00:00Z');
const PAST = new Date(NOW - 60_000);
const FUTURE = new Date(NOW + 60_000);

const MESSAGE = "This is the station's last station manager. Make someone else a station manager first.";

const account = (userId: string, over: Partial<OrgMemberAccount> = {}): OrgMemberAccount => ({
  userId,
  memberRole: 'stationManager',
  userRole: 'admin',
  banned: false,
  banExpires: null,
  ...over,
});

const attempt = (path: string, body: unknown, accounts: OrgMemberAccount[]) => () =>
  assertStationManagerRemains(path, body, accounts, NOW);

const refusal = expect.objectContaining({
  statusCode: 400,
  body: { code: 'LAST_STATION_MANAGER', message: MESSAGE },
});

/** One write per guarded path that takes `sm-1` out of the usable station managers. */
const REMOVING_WRITES: [string, string, unknown][] = [
  ['clearing the admin flag while the membership stays', '/admin/set-role', { userId: 'sm-1', role: 'user' }],
  ['set-role with an array role', '/admin/set-role', { userId: 'sm-1', role: ['user'] }],
  ['set-role joining a second role onto the flag', '/admin/set-role', { userId: 'sm-1', role: ['admin', 'user'] }],
  ['update-user clearing the role', '/admin/update-user', { userId: 'sm-1', data: { role: 'user' } }],
  ['update-user setting banned', '/admin/update-user', { userId: 'sm-1', data: { banned: true } }],
  ['update-user setting banned as a string', '/admin/update-user', { userId: 'sm-1', data: { banned: 'true' } }],
  [
    'update-user banning until a future date',
    '/admin/update-user',
    { userId: 'sm-1', data: { banned: true, banExpires: FUTURE.toISOString() } },
  ],
  ['ban-user', '/admin/ban-user', { userId: 'sm-1' }],
  ['ban-user with an expiry', '/admin/ban-user', { userId: 'sm-1', banExpiresIn: 60 }],
  ['remove-user', '/admin/remove-user', { userId: 'sm-1' }],
  ['a userId the plugin would coerce to the same account', '/admin/remove-user', { userId: ['sm-1'] }],
];

describe('assertStationManagerRemains', () => {
  it.each(REMOVING_WRITES)('refuses the last station manager: %s', (_label, path, body) => {
    expect(attempt(path, body, [account('sm-1')])).toThrow(refusal);
  });

  it.each(REMOVING_WRITES)('allows it when a second station manager stays: %s', (_label, path, body) => {
    expect(attempt(path, body, [account('sm-1'), account('sm-2')])).not.toThrow();
  });

  it.each<[string, Partial<OrgMemberAccount>]>([
    ['no ban', {}],
    ['a null banned column', { banned: null }],
    ['a lapsed ban, which counts as lifted', { banned: true, banExpires: PAST }],
    ['a ban expiring this instant', { banned: true, banExpires: new Date(NOW) }],
    ['the admin membership alias', { memberRole: 'admin' }],
    ['the owner membership alias', { memberRole: 'owner' }],
  ])('counts the other manager as usable with %s', (_label, over) => {
    expect(attempt('/admin/remove-user', { userId: 'sm-1' }, [account('sm-1'), account('sm-2', over)])).not.toThrow();
  });

  it.each<[string, Partial<OrgMemberAccount>]>([
    ['is banned with no expiry', { banned: true }],
    ['is banned until later', { banned: true, banExpires: FUTURE }],
    ['has an unreadable ban expiry', { banned: true, banExpires: new Date('infinity') }],
    ['lost the admin flag', { userRole: null }],
    ['has a joined role instead of the flag', { userRole: 'admin,user' }],
    ['holds the flag without a station manager membership', { memberRole: 'musicDirector' }],
  ])('does not count another account that %s', (_label, over) => {
    expect(attempt('/admin/remove-user', { userId: 'sm-1' }, [account('sm-1'), account('sm-2', over)])).toThrow(
      refusal
    );
  });

  it('refuses re-arming a lapsed ban on the last station manager through update-user banExpires alone', () => {
    const lapsed = [account('sm-1', { banned: true, banExpires: PAST })];
    expect(attempt('/admin/update-user', { userId: 'sm-1', data: { banExpires: null } }, lapsed)).toThrow(refusal);
  });

  it.each<[string, string, unknown]>([
    ['set-role keeping the flag', '/admin/set-role', { userId: 'sm-1', role: 'admin' }],
    ['set-role keeping the flag as an array', '/admin/set-role', { userId: 'sm-1', role: ['admin'] }],
    ['update-user keeping the flag', '/admin/update-user', { userId: 'sm-1', data: { role: 'admin' } }],
    ['update-user lifting a ban', '/admin/update-user', { userId: 'sm-1', data: { banned: false } }],
    ['update-user writing a null ban', '/admin/update-user', { userId: 'sm-1', data: { banned: null } }],
    [
      'update-user writing an already-lapsed ban',
      '/admin/update-user',
      { userId: 'sm-1', data: { banned: true, banExpires: PAST.toISOString() } },
    ],
    ['update-user renaming', '/admin/update-user', { userId: 'sm-1', data: { name: 'New Name' } }],
    ['update-user with no data', '/admin/update-user', { userId: 'sm-1' }],
    ['a route that is not guarded', '/admin/unban-user', { userId: 'sm-1' }],
    ['a write to somebody else', '/admin/remove-user', { userId: 'dj-1' }],
    ['a request with no body', '/admin/remove-user', undefined],
  ])('allows %s', (_label, path, body) => {
    expect(attempt(path, body, [account('sm-1'), account('dj-1', { memberRole: 'dj', userRole: null })])).not.toThrow();
  });

  it('refuses nothing when there is no usable station manager to lose', () => {
    expect(attempt('/admin/remove-user', { userId: 'sm-1' }, [account('sm-1', { userRole: null })])).not.toThrow();
    expect(attempt('/admin/remove-user', { userId: 'sm-1' }, [])).not.toThrow();
  });
});
