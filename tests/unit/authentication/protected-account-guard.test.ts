import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';

import { capabilityTurn } from '../../../shared/authentication/src/capability-turn';
import type { OrgMemberAccount } from '../../../shared/authentication/src/last-station-manager';
import { protectedAccountGuardPlugin } from '../../../shared/authentication/src/protected-account-guard';

const GUARDED = ['set-role', 'update-user', 'ban-user', 'remove-user'] as const;
const LAST_MANAGER = {
  status: 400,
  code: 'LAST_STATION_MANAGER',
  message: "This is the station's last station manager. Make someone else a station manager first.",
};

// better-auth is ESM-only, so the real router runs in a child process, as in capability-assign-plugin.test.ts.
const runFixture = async (name: string): Promise<Record<string, any>> => {
  const outDir = resolve(__dirname, '../../../shared/authentication/node_modules/.cache/station-manager-guard-test');
  const outFile = resolve(outDir, `${name}.mjs`);
  mkdirSync(outDir, { recursive: true });
  const stub = resolve(__dirname, 'fixtures/stub-authentication.ts');
  await build({
    entryPoints: [resolve(__dirname, `fixtures/${name}.ts`)],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    alias: {
      '@wxyc/authentication': stub,
      '@wxyc/database': stub,
      '@wxyc/observability': stub,
      'drizzle-orm': stub,
    },
    logLevel: 'silent',
  });
  const run = spawnSync(process.execPath, [outFile], { encoding: 'utf8', timeout: 60_000 });
  const line = `${run.stdout}`.split('\n').find((l) => l.startsWith('RESULT '));
  if (!line) {
    throw new Error(`fixture produced no result: ${run.stdout}\n${run.stderr}`);
  }
  return JSON.parse(line.slice('RESULT '.length));
};

describe('last-station-manager guard against the real better-auth router (BS#3822)', () => {
  let result: Record<string, any>;

  beforeAll(async () => {
    result = await runFixture('drive-station-manager-guard');
  }, 120_000);

  it.each(GUARDED)('refuses %s on the last station manager, writes nothing and audits the code', (op) => {
    expect(result.lastManager[op]).toEqual({
      ...LAST_MANAGER,
      auditErrorCode: 'LAST_STATION_MANAGER',
      after: { name: 'solo', role: 'admin', banned: false },
    });
  });

  it.each(GUARDED)(
    'leaves %s to the admin plugin when the caller lacks the permission, whoever the target is',
    (op) => {
      const { onLastManager, onOrdinary, after } = result.nonAdmin[op];
      expect(onLastManager.status).toBe(403);
      expect(onLastManager.code).not.toBe('LAST_STATION_MANAGER');
      expect(onLastManager).toEqual(onOrdinary);
      expect(after).toEqual([
        { name: 'solo', role: 'admin', banned: false },
        { name: 'bystander', role: null, banned: false },
      ]);
    }
  );

  it.each(GUARDED)('allows %s on one of two station managers', (op) => {
    expect(result.secondManager[op]).toBe(200);
  });

  it.each(GUARDED)('refuses %s from a request that does not hold the station-wide turn', (op) => {
    expect(result.withoutTurn[op]).toMatchObject({
      status: 400,
      code: 'STATION_TURN_REQUIRED',
      after: { name: 'bystander', role: null, banned: false },
    });
  });

  it('refuses a direct auth.api call outside a turn', () => {
    expect(result.direct).toEqual({ status: 400, code: 'STATION_TURN_REQUIRED' });
  });

  it('lets an update-user that writes no role or ban through without the turn', () => {
    expect(result.rename.status).toBe(200);
  });

  it('sees through a userId the plugin coerces after the hook', () => {
    expect(result.arrayUserId).toMatchObject(LAST_MANAGER);
  });

  it('serializes two requests that would each ban one of the last two station managers', () => {
    expect(result.race).toEqual({ statuses: [200, 400], secondCode: 'LAST_STATION_MANAGER', banned: [true, false] });
  });
});

describe('membership and self-service routes against the real organization plugin (BS#3823)', () => {
  const OPS = [
    'update-member-role',
    'remove-member by id',
    'remove-member by email',
    'leave',
    'delete',
    'update slug',
    'delete-user',
  ];
  let result: Record<string, any>;

  beforeAll(async () => {
    result = await runFixture('drive-station-manager-membership');
  }, 120_000);

  it.each(OPS)('refuses %s from a bearer caller on the last station manager, and writes nothing', (op) => {
    expect(result.lastManager[op]).toEqual({
      ...LAST_MANAGER,
      after: { slug: 'test-org', memberRole: 'stationManager', account: true },
    });
  });

  it.each(OPS)('refuses %s from a request that does not hold the station-wide turn', (op) => {
    expect(result.withoutTurn[op]).toBe('STATION_TURN_REQUIRED');
  });

  it.each([
    'plain remove-member by id',
    'plain delete',
    'plain update slug',
    'outsider update-member-role',
    'outsider remove-member by id',
    'outsider delete',
    'outsider update slug',
  ])("leaves '%s' to the plugin's refusal, whoever the target is", (key) => {
    const { onLastManager, onOrdinary } = result.refusedCaller[key];
    expect(onLastManager.status).toBeGreaterThanOrEqual(400);
    expect(onLastManager.code).not.toBe('LAST_STATION_MANAGER');
    expect(onLastManager).toEqual(onOrdinary);
  });

  it("leaves a station manager's delete to the plugin, as no WXYC role may delete an organization", () => {
    expect(result.stationManagerDelete).toMatchObject({
      status: 403,
      code: 'YOU_ARE_NOT_ALLOWED_TO_DELETE_THIS_ORGANIZATION',
      after: { slug: 'test-org' },
    });
  });

  it('refuses a member id or email that resolves to nobody', () => {
    expect(result.unresolved).toEqual({
      'remove-member': 'LAST_STATION_MANAGER',
      'update-member-role': 'LAST_STATION_MANAGER',
    });
  });

  it('lets an organization update that keeps the slug through without the turn', () => {
    expect(result.rename).toBe(200);
  });

  it('passes writes on another organization', () => {
    expect(result.otherOrg).toEqual([200, 200, 200, 200]);
  });

  it.each(['update-member-role', 'remove-member by id', 'remove-member by email', 'leave', 'delete-user'])(
    'allows %s on one of two station managers',
    (op) => {
      expect(result.secondManager[op]).toBe(200);
    }
  );
});

describe('protected-account-guard plugin hook', () => {
  type Hook = {
    matcher: (ctx: { path?: string }) => boolean;
    handler: (ctx: { path: string; body: unknown }) => Promise<void>;
  };
  const accounts: OrgMemberAccount[] = [
    {
      userId: 'sm-1',
      memberId: 'member-sm-1',
      organizationId: 'org-default',
      email: 'sm-1@test.wxyc.org',
      memberRole: 'stationManager',
      userRole: 'admin',
      banned: false,
      banExpires: null,
    },
  ];
  const select = jest.fn<(orgSlug: string) => Promise<OrgMemberAccount[]>>();
  type Session = {
    user?: { id: string; role?: string | null } | null;
    session?: { activeOrganizationId?: string | null };
  } | null;
  const getSession = jest.fn<(input: { headers: Headers }) => Promise<Session>>();
  const userHasPermission =
    jest.fn<
      (input: {
        body: { userId: string; role?: string; permissions: Record<string, string[]> };
      }) => Promise<{ success: boolean }>
    >();
  const hasPermission =
    jest.fn<
      (input: {
        headers: Headers;
        body: { organizationId?: string; permissions: Record<string, string[]> };
      }) => Promise<{ success: boolean }>
    >();
  const plugin = protectedAccountGuardPlugin(() => ({ api: { getSession, userHasPermission, hasPermission } }), {
    selectOrgAccounts: select,
  }) as unknown as { hooks: { before: Hook[] } };
  const hook = plugin.hooks.before[0];
  const configuredSlug = process.env.DEFAULT_ORG_SLUG;
  const inTurn = (path: string, body: unknown) =>
    capabilityTurn.run({ stationWide: true }, () => hook.handler({ path, body }));
  const removal = () => inTurn('/admin/remove-user', { userId: 'dj-1' });

  beforeEach(() => {
    jest.useFakeTimers();
    process.env.DEFAULT_ORG_SLUG = 'test-org';
    select.mockReset().mockResolvedValue(accounts);
    getSession.mockReset().mockResolvedValue({ user: { id: 'operator-1', role: 'admin' } });
    userHasPermission.mockReset().mockResolvedValue({ success: true });
    hasPermission.mockReset().mockResolvedValue({ success: true });
  });
  afterEach(() => {
    jest.useRealTimers();
    process.env.DEFAULT_ORG_SLUG = configuredSlug;
  });

  it('reads the default organization and refuses on what it finds', async () => {
    await expect(inTurn('/admin/remove-user', { userId: 'sm-1' })).rejects.toMatchObject({
      body: { code: 'LAST_STATION_MANAGER' },
    });
    expect(select).toHaveBeenCalledWith('test-org');
  });

  it('refuses, and says so, when no default organization is configured', async () => {
    delete process.env.DEFAULT_ORG_SLUG;
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(inTurn('/admin/remove-user', { userId: 'sm-1' })).rejects.toThrow('DEFAULT_ORG_SLUG');
    expect(select).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('DEFAULT_ORG_SLUG'));
    error.mockRestore();
  });

  describe('a caller the admin plugin would refuse', () => {
    it.each([
      ['/admin/set-role', { userId: 'sm-1', role: 'user' }, [['set-role']]],
      ['/admin/update-user', { userId: 'sm-1', data: { role: 'user' } }, [['update'], ['set-role']]],
      ['/admin/update-user', { userId: 'sm-1', data: { banned: true } }, [['update'], ['ban']]],
      ['/admin/update-user', { userId: 'sm-1', data: { banned: true, banReason: 'x' } }, [['update'], ['ban']]],
      ['/admin/ban-user', { userId: 'sm-1' }, [['ban']]],
      ['/admin/remove-user', { userId: 'sm-1' }, [['delete']]],
    ])("asks the plugin's own permission check one permission at a time about %s %j", async (path, body, actions) => {
      await expect(inTurn(path, body)).rejects.toMatchObject({ body: { code: 'LAST_STATION_MANAGER' } });
      expect(userHasPermission.mock.calls).toEqual(
        actions.map((action) => [{ body: { userId: 'operator-1', role: 'admin', permissions: { user: action } } }])
      );
    });

    const answers = (byAction: Record<string, boolean | 'throws' | 'hangs'>) =>
      userHasPermission.mockImplementation(async ({ body }) => {
        const answer = byAction[body.permissions.user[0]] ?? true;
        if (answer === 'throws') {
          throw new Error('lookup failed');
        }
        if (answer === 'hangs') {
          return new Promise(() => undefined);
        }
        return { success: answer };
      });
    const updateAndBan = () => inTurn('/admin/update-user', { userId: 'sm-1', data: { banned: true } });

    it.each([
      ['lacks ban but holds update', { ban: false }],
      ['lacks update but holds ban', { update: false }],
      ['lacks ban while the other question throws', { update: 'throws', ban: false }],
      ['lacks ban while the other question never answers', { update: 'hangs', ban: false }],
    ] as const)('is skipped when a caller %s, as the plugin refuses on any one', async (_label, byAction) => {
      answers(byAction);
      await expect(updateAndBan()).resolves.toBeUndefined();
      expect(select).not.toHaveBeenCalled();
    });

    it.each([
      ['one question throws and the other allows', { update: 'throws' }],
      ['one question never answers and the other allows', { ban: 'hangs' }],
      ['both allow', {}],
    ] as const)('is asserted when %s', async (_label, byAction) => {
      answers(byAction);
      const outcome = jest.fn();
      void updateAndBan().then(
        () => outcome('allowed'),
        (error: { body?: { code?: string } }) => outcome(error.body?.code)
      );
      await jest.advanceTimersByTimeAsync(5_000);
      expect(outcome).toHaveBeenCalledWith('LAST_STATION_MANAGER');
    });

    it("gets no verdict and no read, and is left to the plugin's refusal", async () => {
      userHasPermission.mockResolvedValue({ success: false });
      await expect(inTurn('/admin/remove-user', { userId: 'sm-1' })).resolves.toBeUndefined();
      expect(select).not.toHaveBeenCalled();
    });

    it('is looked up by id alone when its session carries no role', async () => {
      getSession.mockResolvedValue({ user: { id: 'operator-1', role: null } });
      await inTurn('/admin/remove-user', { userId: 'dj-1' });
      expect(userHasPermission).toHaveBeenCalledWith({
        body: { userId: 'operator-1', permissions: { user: ['delete'] } },
      });
    });
  });

  describe('fails closed when the caller or the permission cannot be determined', () => {
    it.each([
      ['no session resolves', () => getSession.mockResolvedValue(null)],
      ['the session read fails', () => getSession.mockRejectedValue(new Error('session store down'))],
      ['the permission check fails', () => userHasPermission.mockRejectedValue(new Error('lookup failed'))],
      ['the permission check answers nothing usable', () => userHasPermission.mockResolvedValue(undefined as never)],
    ])('asserts when %s', async (_label, arrange) => {
      arrange();
      await expect(inTurn('/admin/remove-user', { userId: 'sm-1' })).rejects.toMatchObject({
        body: { code: 'LAST_STATION_MANAGER' },
      });
    });

    it('asserts when the permission check never answers, within the bound', async () => {
      userHasPermission.mockReturnValue(new Promise(() => undefined));
      const outcome = jest.fn();
      void inTurn('/admin/remove-user', { userId: 'sm-1' }).then(
        () => outcome('allowed'),
        (error: { body?: { code?: string } }) => outcome(error.body?.code)
      );
      await jest.advanceTimersByTimeAsync(5_000);
      expect(outcome).toHaveBeenCalledWith('LAST_STATION_MANAGER');
    });
  });

  describe('the membership and self-service routes (BS#3823)', () => {
    const asSm1 = () =>
      getSession.mockResolvedValue({
        user: { id: 'sm-1', role: 'admin' },
        session: { activeOrganizationId: 'org-default' },
      });
    const LAST = { body: { code: 'LAST_STATION_MANAGER', message: LAST_MANAGER.message } };

    const ROUTES: [string, unknown, Record<string, string[]> | null][] = [
      ['/organization/update-member-role', { memberId: 'member-sm-1', role: 'dj' }, { member: ['update'] }],
      ['/organization/remove-member', { memberIdOrEmail: 'sm-1@test.wxyc.org' }, { member: ['delete'] }],
      ['/organization/leave', { organizationId: 'org-default' }, null],
      ['/organization/delete', { organizationId: 'org-default' }, { organization: ['delete'] }],
      ['/organization/update', { data: { slug: 'renamed' } }, { organization: ['update'] }],
      ['/delete-user', {}, null],
    ];

    it.each(ROUTES)('refuses %s under the station-wide turn', async (path, body, permissions) => {
      asSm1();
      await expect(inTurn(path, body)).rejects.toMatchObject(LAST);
      expect(select).toHaveBeenCalledWith('test-org');
      expect(userHasPermission).not.toHaveBeenCalled();
      const organizationId = (body as { organizationId?: string }).organizationId;
      expect(hasPermission.mock.calls.map(([input]) => input.body)).toEqual(
        permissions ? [{ ...(organizationId && { organizationId }), permissions }] : []
      );
    });

    it.each(ROUTES)('refuses %s without the station-wide turn, and reads nothing', async (path, body) => {
      await expect(hook.handler({ path, body })).rejects.toMatchObject({ body: { code: 'STATION_TURN_REQUIRED' } });
      expect(select).not.toHaveBeenCalled();
      expect(getSession).not.toHaveBeenCalled();
    });

    const SCOPED = ROUTES.filter(([, , permissions]) => permissions);
    const TRUSTED_NO = SCOPED.filter(([path]) => path !== '/organization/update-member-role');

    it.each(TRUSTED_NO)("leaves %s to the plugin when the plugin's check says no", async (path, body) => {
      asSm1();
      hasPermission.mockResolvedValue({ success: false });
      await expect(inTurn(path, body)).resolves.toBeUndefined();
      expect(select).not.toHaveBeenCalled();
    });

    it('asserts update-member-role even on a no, as that route lets the creator role past it', async () => {
      asSm1();
      hasPermission.mockResolvedValue({ success: false });
      await expect(inTurn('/organization/update-member-role', ROUTES[0][1])).rejects.toMatchObject(LAST);
    });

    const pluginRefusal = (code: string) => Object.assign(new Error(code), { body: { code } });

    it.each(
      SCOPED.flatMap(([path, body]) =>
        ['USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION', 'NO_ACTIVE_ORGANIZATION'].map(
          (code) => [path, code, body] as const
        )
      )
    )('gives a caller %s would refuse with %s no verdict', async (path, code, body) => {
      asSm1();
      hasPermission.mockRejectedValue(pluginRefusal(code));
      await expect(inTurn(path, body)).resolves.toBeUndefined();
      expect(select).not.toHaveBeenCalled();
    });

    it.each(SCOPED)('asserts %s when the permission check fails for another reason', async (path, body) => {
      asSm1();
      hasPermission.mockRejectedValue(new Error('lookup failed'));
      await expect(inTurn(path, body)).rejects.toMatchObject(LAST);
    });

    /** Runs the hook, lets the whole 5 s deadline pass and reports the refusal code, or `allowed`. */
    const verdict = async (path: string, body: unknown) => {
      const outcome = inTurn(path, body).then(
        () => 'allowed',
        (error: { body?: { code?: string } }) => error.body?.code
      );
      await jest.advanceTimersByTimeAsync(5_000);
      return outcome;
    };
    const UNRESOLVED: [string, () => unknown][] = [
      ['no session resolves', () => getSession.mockResolvedValue(null)],
      ['the session read fails', () => getSession.mockRejectedValue(new Error('session store down'))],
      ['the session read never answers', () => getSession.mockReturnValue(new Promise(() => undefined))],
    ];

    it.each(
      ['/delete-user', '/organization/leave'].flatMap((path) =>
        UNRESOLVED.map(([why, arrange]) => [path, why, arrange] as const)
      )
    )('refuses %s when %s, as the affected user is the caller', async (path, _why, arrange) => {
      // A second manager stays, so only the unresolved caller can be what refuses.
      select.mockResolvedValue([...accounts, { ...accounts[0], userId: 'sm-2', memberId: 'member-sm-2' }]);
      arrange();
      expect(await verdict(path, { organizationId: 'org-default' })).toBe('LAST_STATION_MANAGER');
    });

    it.each([
      ['never answers', () => hasPermission.mockReturnValue(new Promise(() => undefined))],
      ['answers nothing usable', () => hasPermission.mockResolvedValue(undefined as never)],
    ])('asserts when the organization permission check %s', async (_label, arrange) => {
      asSm1();
      arrange();
      expect(await verdict('/organization/remove-member', { memberIdOrEmail: 'member-sm-1' })).toBe(
        'LAST_STATION_MANAGER'
      );
    });

    it("passes the request's headers to the caller lookup and the permission check", async () => {
      asSm1();
      const headers = new Headers({ authorization: 'Bearer token-1' });
      await expect(
        capabilityTurn.run({ stationWide: true }, () =>
          hook.handler({
            path: '/organization/remove-member',
            body: { memberIdOrEmail: 'member-sm-1' },
            headers,
          } as never)
        )
      ).rejects.toMatchObject(LAST);
      expect(getSession).toHaveBeenCalledWith({ headers });
      expect(hasPermission).toHaveBeenCalledWith(expect.objectContaining({ headers }));
    });

    it("passes a write on the caller's other active organization", async () => {
      getSession.mockResolvedValue({ user: { id: 'sm-1' }, session: { activeOrganizationId: 'org-other' } });
      await expect(inTurn('/organization/remove-member', { memberIdOrEmail: 'x' })).resolves.toBeUndefined();
    });

    it('reads nothing for an organization update that keeps the slug', async () => {
      await inTurn('/organization/update', { data: { name: 'New Name' } });
      await hook.handler({ path: '/organization/update', body: { data: { slug: 'test-org' } } });
      expect(select).not.toHaveBeenCalled();
      expect(getSession).not.toHaveBeenCalled();
    });
  });

  it('matches the ten guarded routes and no other', () => {
    const paths = [
      ...GUARDED.map((op) => `/admin/${op}`),
      '/organization/update-member-role',
      '/organization/remove-member',
      '/organization/leave',
      '/organization/delete',
      '/organization/update',
      '/delete-user',
    ];
    expect(paths.filter((path) => hook.matcher({ path }))).toEqual(paths);
    expect(
      [
        '/admin/unban-user',
        '/admin/create-user',
        '/organization/create',
        '/organization/has-permission',
        '/delete-user/callback',
        '/device/approve',
        undefined,
      ].some((path) => hook.matcher({ path }))
    ).toBe(false);
  });

  it('does not accept a subject turn in place of the station-wide one, and reads nothing', async () => {
    await expect(
      capabilityTurn.run({ subjectId: 'dj-1' }, () =>
        hook.handler({ path: '/admin/ban-user', body: { userId: 'dj-1' } })
      )
    ).rejects.toMatchObject({ body: { code: 'STATION_TURN_REQUIRED' } });
    expect(select).not.toHaveBeenCalled();
  });

  it('reads nothing for an update that cannot change who is usable', async () => {
    await inTurn('/admin/update-user', { userId: 'sm-1', data: { name: 'New Name' } });
    expect(select).not.toHaveBeenCalled();
    expect(getSession).not.toHaveBeenCalled();
  });

  it('leaves no timer behind after a read that answers', async () => {
    await removal();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('gives up on a read that never answers, so the held station-wide turn is released', async () => {
    select.mockReturnValue(new Promise(() => undefined));
    const outcome = jest.fn();
    void removal().then(
      () => outcome('allowed'),
      (error: Error) => outcome(error.message)
    );
    await jest.advanceTimersByTimeAsync(4_999);
    expect(outcome).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(outcome).toHaveBeenCalledWith('station manager guard gave no answer in 5000ms');
  });

  describe('one deadline for the whole guard', () => {
    const settle = (run: () => Promise<void>) => {
      const outcome = jest.fn();
      void run().then(
        () => outcome('allowed'),
        (error: { message?: string; body?: { code?: string } }) => outcome(error.body?.code ?? error.message)
      );
      return outcome;
    };

    it('refuses at 5 s in all when the caller lookup and the read both stall, not after 10 s', async () => {
      getSession.mockReturnValue(new Promise(() => undefined));
      select.mockReturnValue(new Promise(() => undefined));
      const outcome = settle(removal);
      await jest.advanceTimersByTimeAsync(4_999);
      expect(outcome).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(outcome).toHaveBeenCalledWith('station manager guard gave no answer in 5000ms');
      expect(jest.getTimerCount()).toBe(0);
    });

    it('asserts when the caller lookup stalls and time remains for the read', async () => {
      getSession.mockReturnValue(new Promise(() => undefined));
      const outcome = settle(() => inTurn('/admin/remove-user', { userId: 'sm-1' }));
      await jest.advanceTimersByTimeAsync(4_999);
      expect(outcome).toHaveBeenCalledWith('LAST_STATION_MANAGER');
      expect(jest.getTimerCount()).toBe(0);
    });

    it('gives the caller lookup 2 s, and starts the read once that share is spent', async () => {
      getSession.mockReturnValue(new Promise(() => undefined));
      const outcome = settle(() => inTurn('/admin/remove-user', { userId: 'sm-1' }));
      await jest.advanceTimersByTimeAsync(1_999);
      expect(select).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(select).toHaveBeenCalledTimes(1);
      expect(outcome).toHaveBeenCalledWith('LAST_STATION_MANAGER');
    });

    it('shares what the caller lookup left with the read', async () => {
      getSession.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(null), 3_000)));
      select.mockReturnValue(new Promise(() => undefined));
      const outcome = settle(removal);
      await jest.advanceTimersByTimeAsync(4_999);
      expect(outcome).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(outcome).toHaveBeenCalledWith('station manager guard gave no answer in 5000ms');
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  it('refuses the write when the read fails', async () => {
    select.mockRejectedValue(new Error('connection lost'));
    await expect(removal()).rejects.toThrow('connection lost');
  });
});

// auth.definition.ts cannot be imported here (better-auth is ESM-only), so the registration is pinned by source text.
it('is registered in the auth definition with the default-organization read', () => {
  const source = readFileSync(resolve(__dirname, '../../../shared/authentication/src/auth.definition.ts'), 'utf8');
  expect(source).toMatch(
    /^\s*protectedAccountGuardPlugin\(\(\) => auth as unknown as GuardAuth, \{ selectOrgAccounts \}\),$/m
  );
  // The columns the membership routes are resolved by (BS#3823).
  const read = source.slice(source.indexOf('const selectOrgAccounts'), source.indexOf('const hasOtherAdminMembership'));
  for (const column of ['userId: user.id', 'memberId: member.id', 'organizationId: member.organizationId']) {
    expect(read).toContain(`${column},`);
  }
  expect(read).toContain('email: user.email,');
});
