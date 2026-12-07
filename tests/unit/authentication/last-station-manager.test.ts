import {
  assertStationManagerRemains,
  type Caller,
  type OrgMemberAccount,
} from '../../../shared/authentication/src/last-station-manager';

const NOW = Date.parse('2026-01-15T12:00:00Z');
const PAST = new Date(NOW - 60_000);
const FUTURE = new Date(NOW + 60_000);

const MESSAGE = "This is the station's last station manager. Make someone else a station manager first.";

const account = (userId: string, over: Partial<OrgMemberAccount> = {}): OrgMemberAccount => ({
  userId,
  memberId: `member-${userId}`,
  organizationId: 'org-default',
  email: `${userId}@test.wxyc.org`,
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

describe('assertStationManagerRemains on the membership and self-service routes (BS#3823)', () => {
  const configuredSlug = process.env.DEFAULT_ORG_SLUG;
  beforeAll(() => {
    process.env.DEFAULT_ORG_SLUG = 'test-org';
  });
  afterAll(() => {
    process.env.DEFAULT_ORG_SLUG = configuredSlug;
  });

  const dj = account('dj-1', { memberRole: 'dj', userRole: null });
  const sole = [account('sm-1'), dj];
  const two = [account('sm-1'), account('sm-2'), dj];
  const asSm1 = { userId: 'sm-1', activeOrganizationId: 'org-default' };
  const attemptAs =
    (path: string, body: unknown, accounts: OrgMemberAccount[], caller: Caller = asSm1) =>
    () =>
      assertStationManagerRemains(path, body, accounts, NOW, caller);

  const WRITES: [string, string, unknown][] = [
    ['demoting by member id', '/organization/update-member-role', { memberId: 'member-sm-1', role: 'dj' }],
    ['demoting with an array role', '/organization/update-member-role', { memberId: 'member-sm-1', role: ['dj'] }],
    [
      'joining a second role onto stationManager',
      '/organization/update-member-role',
      { memberId: 'member-sm-1', role: 'stationManager,dj' },
    ],
    ['removing by member id', '/organization/remove-member', { memberIdOrEmail: 'member-sm-1' }],
    [
      'removing by email in any case, as the plugin lowercases it',
      '/organization/remove-member',
      { memberIdOrEmail: 'SM-1@Test.WXYC.org' },
    ],
    ['leaving', '/organization/leave', { organizationId: 'org-default' }],
    ['deleting their own account', '/delete-user', {}],
  ];

  it.each(WRITES)('refuses the last station manager %s', (_label, path, body) => {
    expect(attemptAs(path, body, sole)).toThrow(refusal);
  });

  it.each(WRITES)('allows it when a second station manager stays: %s', (_label, path, body) => {
    expect(attemptAs(path, body, two)).not.toThrow();
  });

  it.each<[string, unknown]>([
    ['keeping the role', 'stationManager'],
    ['padding the role, which the plugin trims before storing', [' stationManager ']],
    ['moving to another admin-granting role', 'admin'],
  ])('allows a role change %s', (_label, role) => {
    const body = { memberId: 'member-sm-1', role };
    expect(attemptAs('/organization/update-member-role', body, sole)).not.toThrow();
  });

  it.each<[string, string, unknown]>([
    ['an unknown member id', '/organization/remove-member', { memberIdOrEmail: 'member-nobody' }],
    ['an unknown email', '/organization/remove-member', { memberIdOrEmail: 'nobody@test.wxyc.org' }],
    ['no member id or email', '/organization/remove-member', {}],
    ['a member id that is not a string', '/organization/remove-member', { memberIdOrEmail: ['member-dj-1'] }],
    ['an unknown member id', '/organization/update-member-role', { memberId: 'member-nobody', role: 'dj' }],
    ['no member id', '/organization/update-member-role', { role: 'dj' }],
  ])('refuses %s on %s, as the affected user cannot be resolved', (_label, path, body) => {
    expect(attemptAs(path, body, two)).toThrow(refusal);
  });

  it.each(['/delete-user', '/organization/leave'])('refuses %s when the caller cannot be resolved', (path) => {
    expect(attemptAs(path, { organizationId: 'org-default' }, two, {})).toThrow(refusal);
  });

  it.each<[string, string, unknown]>([
    ['deleting it', '/organization/delete', { organizationId: 'org-default' }],
    ['renaming its slug', '/organization/update', { data: { slug: 'renamed' } }],
    ['renaming its slug by id', '/organization/update', { organizationId: 'org-default', data: { slug: 'renamed' } }],
  ])('refuses %s outright, however many station managers there are', (_label, path, body) => {
    expect(attemptAs(path, body, two)).toThrow(refusal);
    expect(attemptAs(path, body, [dj])).toThrow(refusal);
  });

  it.each<[string, unknown]>([
    ['a name change', { data: { name: 'New Name' } }],
    ['a logo and metadata change', { data: { logo: 'x.png', metadata: {} } }],
    ['the slug it already has', { data: { slug: 'test-org', name: 'New Name' } }],
    ['no data', {}],
  ])('allows an organization update with %s', (_label, body) => {
    expect(attemptAs('/organization/update', body, sole)).not.toThrow();
  });

  it.each<[string, string, unknown]>([
    ['update-member-role', '/organization/update-member-role', { memberId: 'x', role: 'dj' }],
    ['remove-member', '/organization/remove-member', { memberIdOrEmail: 'x' }],
    ['leave', '/organization/leave', {}],
    ['delete', '/organization/delete', {}],
    ['update', '/organization/update', { data: { slug: 'renamed' } }],
  ])('allows %s on another organization, named in the body', (_label, path, body) => {
    const other = { ...(body as object), organizationId: 'org-other' };
    expect(attemptAs(path, other, sole)).not.toThrow();
  });

  it.each<[string, unknown]>([
    ['/organization/update-member-role', { memberId: 'x', role: 'dj' }],
    ['/organization/remove-member', { memberIdOrEmail: 'x' }],
    ['/organization/update', { data: { slug: 'renamed' } }],
  ])('allows %s when the caller has another organization active and the body names none', (path, body) => {
    expect(attemptAs(path, body, sole, { userId: 'sm-1', activeOrganizationId: 'org-other' })).not.toThrow();
  });

  it.each<[string, unknown]>([
    ['/organization/leave', {}],
    ['/organization/delete', {}],
  ])('does not take the active organization for %s, which reads only the body', (path, body) => {
    expect(attemptAs(path, body, sole, { userId: 'sm-1', activeOrganizationId: 'org-other' })).toThrow(refusal);
  });

  it('ignores an organizationId sent to /delete-user, which is not scoped to one', () => {
    expect(attemptAs('/delete-user', { organizationId: 'org-other' }, sole)).toThrow(refusal);
  });

  it.each<[string, unknown]>([
    ['named nowhere', {}],
    ['not a string', { organizationId: ['org-other'] }],
  ])('takes an organization %s to be the default one', (_label, over) => {
    const body = { memberIdOrEmail: 'member-sm-1', ...(over as object) };
    expect(attemptAs('/organization/remove-member', body, sole, {})).toThrow(refusal);
  });

  it('refuses nothing when the default organization has no memberships', () => {
    expect(attemptAs('/organization/remove-member', { memberIdOrEmail: 'x' }, [], {})).not.toThrow();
    expect(attemptAs('/organization/delete', { organizationId: 'org-x' }, [])).not.toThrow();
  });
});
