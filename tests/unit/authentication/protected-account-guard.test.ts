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
describe('last-station-manager guard against the real better-auth router (BS#3822)', () => {
  const outDir = resolve(__dirname, '../../../shared/authentication/node_modules/.cache/station-manager-guard-test');
  const outFile = resolve(outDir, 'drive-station-manager-guard.mjs');
  let result: Record<string, any>;

  beforeAll(async () => {
    mkdirSync(outDir, { recursive: true });
    const stub = resolve(__dirname, 'fixtures/stub-authentication.ts');
    await build({
      entryPoints: [resolve(__dirname, 'fixtures/drive-station-manager-guard.ts')],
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
    result = JSON.parse(line.slice('RESULT '.length));
  }, 120_000);

  it.each(GUARDED)('refuses %s on the last station manager, writes nothing and audits the code', (op) => {
    expect(result.lastManager[op]).toEqual({
      ...LAST_MANAGER,
      auditErrorCode: 'LAST_STATION_MANAGER',
      after: { name: 'solo', role: 'admin', banned: false },
    });
  });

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

describe('protected-account-guard plugin hook', () => {
  type Hook = {
    matcher: (ctx: { path?: string }) => boolean;
    handler: (ctx: { path: string; body: unknown }) => Promise<void>;
  };
  const accounts: OrgMemberAccount[] = [
    { userId: 'sm-1', memberRole: 'stationManager', userRole: 'admin', banned: false, banExpires: null },
  ];
  const select = jest.fn<(orgSlug: string) => Promise<OrgMemberAccount[]>>();
  const plugin = protectedAccountGuardPlugin({ selectOrgAccounts: select }) as unknown as { hooks: { before: Hook[] } };
  const hook = plugin.hooks.before[0];
  const configuredSlug = process.env.DEFAULT_ORG_SLUG;
  const inTurn = (path: string, body: unknown) =>
    capabilityTurn.run({ stationWide: true }, () => hook.handler({ path, body }));
  const removal = () => inTurn('/admin/remove-user', { userId: 'dj-1' });

  beforeEach(() => {
    jest.useFakeTimers();
    process.env.DEFAULT_ORG_SLUG = 'test-org';
    select.mockReset().mockResolvedValue(accounts);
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

  it('checks nothing, and says so, when no default organization is configured', async () => {
    delete process.env.DEFAULT_ORG_SLUG;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await inTurn('/admin/remove-user', { userId: 'sm-1' });
    expect(select).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('DEFAULT_ORG_SLUG'));
    warn.mockRestore();
  });

  it('matches the four guarded routes and no other', () => {
    expect(GUARDED.filter((op) => hook.matcher({ path: `/admin/${op}` }))).toEqual([...GUARDED]);
    expect(
      ['/admin/unban-user', '/admin/create-user', '/device/approve', undefined].some((path) => hook.matcher({ path }))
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
    expect(outcome).toHaveBeenCalledWith('station manager read gave no answer in 5000ms');
  });

  it('refuses the write when the read fails', async () => {
    select.mockRejectedValue(new Error('connection lost'));
    await expect(removal()).rejects.toThrow('connection lost');
  });
});

// auth.definition.ts cannot be imported here (better-auth is ESM-only), so the registration is pinned by source text.
it('is registered in the auth definition with the default-organization read', () => {
  const source = readFileSync(resolve(__dirname, '../../../shared/authentication/src/auth.definition.ts'), 'utf8');
  expect(source).toMatch(/^\s*protectedAccountGuardPlugin\(\{ selectOrgAccounts \}\),$/m);
});
