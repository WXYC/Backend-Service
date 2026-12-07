/**
 * `jobs/break-glass-restore` (BS#3827), driven against a recording fake of `db`. The fake keeps reads and writes apart
 * and marks which writes went through the transaction handle, which the shared mock (whose `tx` IS `db`) cannot.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';

type Row = Record<string, string>;
type Write = {
  op: 'update' | 'insert' | 'delete';
  table: string;
  values?: Record<string, unknown>;
  where?: unknown;
  conflict?: unknown;
  inTx: boolean;
};

const state = {
  rows: {} as Record<string, unknown[]>,
  /** Rows of the tables the job deletes from; the fake applies each predicate to them. */
  stored: {} as Record<string, Row[]>,
  reads: [] as { table: string; columns: string[]; where: unknown }[],
  writes: [] as Write[],
  events: [] as string[],
  failOn: undefined as string | undefined,
};

jest.mock('@wxyc/database', () => {
  const table = (name: string, columns: string[]) => ({
    __name: name,
    ...Object.fromEntries(columns.map((column) => [column, `${name}.${column}`])),
  });

  type Predicate = {
    eq?: [string, string];
    like?: [string, string];
    inArray?: [string, string[]];
    and?: Predicate[];
    or?: Predicate[];
  };
  const field = (row: Row, column: string) => row[column.split('.')[1]];
  /** Evaluates the predicate shapes of the shared drizzle mock; `like` only as a literal prefix plus `%`. */
  const matches = (row: Row, { eq, like, inArray, and, or }: Predicate): boolean => {
    if (eq) return field(row, eq[0]) === eq[1];
    if (like && /^[^%_\\]*%$/.test(like[1])) return field(row, like[0]).startsWith(like[1].slice(0, -1));
    if (inArray) return inArray[1].includes(field(row, inArray[0]));
    if (and) return and.every((part) => matches(row, part));
    if (or) return or.some((part) => matches(row, part));
    throw new Error('predicate the fake cannot evaluate');
  };

  const handle = (inTx: boolean) => {
    const write = (op: Write['op'], target: { __name: string }, values?: Record<string, unknown>) => {
      if (state.failOn === target.__name) throw new Error(`write to ${target.__name} failed`);
      const entry: Write = { op, table: target.__name, values, inTx };
      state.writes.push(entry);
      return entry;
    };
    return {
      delete: (target: { __name: string }) => ({
        where: (where: Predicate) => {
          write('delete', target).where = where;
          state.stored[target.__name] = (state.stored[target.__name] ?? []).filter((row) => !matches(row, where));
          return Promise.resolve();
        },
      }),
      select: (fields: Record<string, unknown>) => ({
        from: (target: { __name: string }) => ({
          where: (where: unknown) => ({
            limit: () => {
              state.reads.push({ table: target.__name, columns: Object.keys(fields), where });
              return Promise.resolve(state.rows[target.__name] ?? []);
            },
          }),
        }),
      }),
      update: (target: { __name: string }) => ({
        set: (values: Record<string, unknown>) => ({
          where: (where: unknown) => {
            write('update', target, values).where = where;
            const matched = Promise.resolve(undefined) as Promise<unknown> & { returning?: () => Promise<unknown> };
            matched.returning = () => Promise.resolve(state.rows[`${target.__name}:updated`] ?? []);
            return matched;
          },
        }),
      }),
      insert: (target: { __name: string }) => ({
        values: (values: Record<string, unknown>) => {
          const entry = write('insert', target, values);
          const done = Promise.resolve(undefined) as Promise<unknown> & {
            onConflictDoUpdate?: (conflict: unknown) => Promise<void>;
          };
          done.onConflictDoUpdate = (conflict) => {
            entry.conflict = conflict;
            return Promise.resolve();
          };
          return done;
        },
      }),
    };
  };

  return {
    user: table('user', ['id', 'email', 'username', 'role', 'banned', 'realName']),
    member: table('member', ['role', 'userId', 'organizationId']),
    organization: table('organization', ['id', 'slug']),
    account: table('account', ['id', 'userId', 'providerId']),
    session: table('session', ['userId', 'impersonatedBy']),
    oauthAccessToken: table('oauthAccessToken', ['userId']),
    oauthConsent: table('oauthConsent', ['userId']),
    verification: table('verification', ['identifier', 'value']),
    db: {
      ...handle(false),
      $count: (target: { __name: string }, where: Predicate) =>
        Promise.resolve((state.stored[target.__name] ?? []).filter((row) => matches(row, where)).length),
      transaction: jest.fn(async (fn: (tx: unknown) => Promise<void>) => {
        await fn(handle(true));
        state.events.push('commit');
      }),
    },
    recordAccountAuditEvent: jest.fn(() => {
      state.events.push('audit');
      return Promise.resolve();
    }),
    closeDatabaseConnection: jest.fn(() => Promise.resolve()),
  };
});

jest.mock('@wxyc/authentication', () => ({
  hashAccountPassword: jest.fn((password: string) => Promise.resolve(`hashed:${password}`)),
  ACCOUNT_SETUP_TOKEN_PREFIX: jest.requireActual<{ ACCOUNT_SETUP_TOKEN_PREFIX: string }>(
    '../../../../shared/authentication/src/revoke-account-setup-tokens'
  ).ACCOUNT_SETUP_TOKEN_PREFIX,
  revokeOutstandingAccountSetupTokens: jest.fn(),
}));

import { hashAccountPassword, revokeOutstandingAccountSetupTokens } from '@wxyc/authentication';
import { closeDatabaseConnection, db, recordAccountAuditEvent } from '@wxyc/database';
import { main, parseArgs, restore } from '../../../../jobs/break-glass-restore/job';
import { realHash, realVerify } from './real-hasher';
import { realVerificationRows } from './real-verification-rows';

const EMAIL = 'manager@example.org';
const OTHER_EMAIL = 'other@example.org';
// Accounts whose id and email overlap the target's by prefix, in both directions, so a prefix match would take them.
const LONGER_EMAIL = `${EMAIL}.uk`;
const SHORTER_EMAIL = 'manager@example';

/**
 * One account's revocable rows, plus a consent and a non-emailed verification row that the job must leave. Its
 * sessions are two of its own and one impersonation session it opened (the row carries the impersonated user's id).
 */
const rowsOf = (userId: string, email: string) => ({
  session: [{ userId }, { userId }, { userId: `impersonated-by-${userId}`, impersonatedBy: userId }],
  oauthAccessToken: [{ userId }],
  oauthConsent: [{ userId }],
  verification: [
    { identifier: `reset-password:token-of-${userId}`, value: userId },
    { identifier: `sign-in-otp-${email}`, value: '123456:0' },
    { identifier: `email-verification-otp-${email}`, value: '123456:0' },
    { identifier: `forget-password-otp-${email}`, value: '123456:0' },
    { identifier: `authorization-code-of-${userId}`, value: userId },
  ],
});
const mine = rowsOf('user-1', EMAIL);
// Other accounts: unrelated, one whose id and email extend the target's, one whose id and email are prefixes of it.
const others = [rowsOf('user-2', OTHER_EMAIL), rowsOf('user-10', LONGER_EMAIL), rowsOf('user-', SHORTER_EMAIL)];
const theirs = {
  session: others.flatMap((rows) => rows.session),
  oauthAccessToken: others.flatMap((rows) => rows.oauthAccessToken),
  oauthConsent: others.flatMap((rows) => rows.oauthConsent),
  verification: others.flatMap((rows) => rows.verification),
};
const both = () => ({
  session: [...mine.session, ...theirs.session],
  oauthAccessToken: [...mine.oauthAccessToken, ...theirs.oauthAccessToken],
  oauthConsent: [...mine.oauthConsent, ...theirs.oauthConsent],
  verification: [...mine.verification, ...theirs.verification],
});
const PASSWORD_LINE = /New password \(shown once\): (\S+)/;

let output: string[];
const printed = () => output.join('\n');
const printedPassword = () => PASSWORD_LINE.exec(printed())?.[1];
const writesTo = (table: string) => state.writes.filter((write) => write.table === table);
const setTerminal = (isTTY: boolean | undefined) =>
  Object.defineProperty(process.stdout, 'isTTY', { value: isTTY, configurable: true });

const originalTTY = process.stdout.isTTY;
const originalSlug = process.env.DEFAULT_ORG_SLUG;

beforeEach(() => {
  state.rows = {
    organization: [{ id: 'org-1' }],
    user: [{ id: 'user-1', email: EMAIL, username: 'manager', role: null, banned: true }],
    member: [{ role: 'dj' }],
    'account:updated': [{ id: 'account-1' }],
  };
  state.stored = both();
  state.reads = [];
  state.writes = [];
  state.events = [];
  state.failOn = undefined;
  output = [];
  const capture = (...args: unknown[]) => void output.push(args.map(String).join(' '));
  jest.spyOn(console, 'log').mockImplementation(capture);
  jest.spyOn(console, 'error').mockImplementation(capture);
  process.env.DEFAULT_ORG_SLUG = 'test-org';
  setTerminal(true);
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(() => {
  setTerminal(originalTTY);
  process.env.DEFAULT_ORG_SLUG = originalSlug;
  process.exitCode = 0;
});

describe('parseArgs', () => {
  it.each([
    ['dry run by default', [EMAIL], { email: EMAIL, execute: false }],
    ['--dry-run spelled out', [EMAIL, '--dry-run'], { email: EMAIL, execute: false }],
    ['--execute', [EMAIL, '--execute'], { email: EMAIL, execute: true }],
    // better-auth stores and looks up addresses lowercased.
    ['the address as better-auth stores it', ['--execute', ' Manager@Example.ORG '], { email: EMAIL, execute: true }],
  ])('reads %s', (_label, argv, expected) => {
    expect(parseArgs(argv)).toEqual(expected);
  });

  it.each([
    ['no email', ['--execute']],
    ['a blank email', ['  ']],
    ['two emails', [EMAIL, 'other@example.org']],
    ['a mistyped flag', [EMAIL, '--exceute']],
    ['contradictory flags', [EMAIL, '--execute', '--dry-run']],
  ])('refuses %s', (_label, argv) => {
    expect(() => parseArgs(argv)).toThrow(/Usage/);
  });
});

describe('dry run', () => {
  it('writes nothing, hashes nothing and records no audit row', async () => {
    await restore({ email: EMAIL, execute: false });

    expect(state.writes).toEqual([]);
    expect(db.transaction).not.toHaveBeenCalled();
    expect(hashAccountPassword).not.toHaveBeenCalled();
    expect(recordAccountAuditEvent).not.toHaveBeenCalled();
    expect(printed()).not.toMatch(PASSWORD_LINE);
  });

  it('prints the named columns and every planned change', async () => {
    await restore({ email: EMAIL, execute: false });

    for (const expected of [
      'id=user-1',
      `email=${EMAIL}`,
      'username=manager',
      'role=null',
      'banned=true',
      'membership_role=dj',
      'clear the account ban',
      'stationManager',
      'auth_user.role to admin',
      'email verified',
      'hasCompletedOnboarding',
      'new random password',
      'nothing written',
    ]) {
      expect(printed()).toContain(expected);
    }
  });

  it('reads the account by email through a named projection that leaves out realName', async () => {
    await restore({ email: EMAIL, execute: false });

    expect(state.reads.map((read) => read.table)).toEqual(['organization', 'user', 'member']);
    expect(state.reads[0].where).toEqual({ eq: ['organization.slug', 'test-org'] });
    expect(state.reads[1]).toMatchObject({
      columns: ['id', 'email', 'username', 'role', 'banned'],
      where: { eq: ['user.email', EMAIL] },
    });
    expect(state.reads[2].where).toEqual({
      and: [{ eq: ['member.userId', 'user-1'] }, { eq: ['member.organizationId', 'org-1'] }],
    });
  });

  it('reports a missing membership as none', async () => {
    state.rows.member = [];

    await restore({ email: EMAIL, execute: false });

    expect(printed()).toContain('membership_role=none');
  });

  it('runs without a terminal', async () => {
    setTerminal(undefined);

    await expect(restore({ email: EMAIL, execute: false })).resolves.toBeUndefined();
  });
});

describe('stops before writing', () => {
  it.each([
    ['dry run', false],
    ['execute', true],
  ])('when no account has the email (%s), and creates none', async (_label, execute) => {
    state.rows.user = [];

    await expect(restore({ email: EMAIL, execute })).rejects.toThrow(/No account with email .*never creates/);

    expect(state.writes).toEqual([]);
    expect(recordAccountAuditEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['DEFAULT_ORG_SLUG is unset', () => delete process.env.DEFAULT_ORG_SLUG, /DEFAULT_ORG_SLUG is not set/],
    ['no organization has the slug', () => (state.rows.organization = []), /No organization with slug "test-org"/],
  ])('when %s', async (_label, arrange, message) => {
    arrange();

    await expect(restore({ email: EMAIL, execute: true })).rejects.toThrow(message);

    expect(state.writes).toEqual([]);
  });

  it.each([[false], [undefined]])('when --execute runs with stdout.isTTY=%s, before any query', async (isTTY) => {
    setTerminal(isTTY);

    await expect(restore({ email: EMAIL, execute: true })).rejects.toThrow(/terminal/);

    expect(state.reads).toEqual([]);
    expect(state.writes).toEqual([]);
    expect(hashAccountPassword).not.toHaveBeenCalled();
  });
});

describe('execute', () => {
  const run = () => restore({ email: EMAIL, execute: true });

  it('makes every write through one transaction, restore and revocation alike', async () => {
    await run();

    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(state.writes.map((write) => `${write.op} ${write.table}`)).toEqual([
      'update user',
      'insert member',
      'update account',
      'delete session',
      'delete oauthAccessToken',
      'delete verification',
    ]);
    expect(state.writes.every((write) => write.inTx)).toBe(true);
  });

  it('clears the ban, sets the admin flag, verifies the email and completes onboarding', async () => {
    await run();

    expect(writesTo('user')).toEqual([
      expect.objectContaining({
        op: 'update',
        where: { eq: ['user.id', 'user-1'] },
        values: {
          banned: false,
          banReason: null,
          banExpires: null,
          role: 'admin',
          emailVerified: true,
          hasCompletedOnboarding: true,
          updatedAt: expect.any(Date),
        },
      }),
    ]);
  });

  it('upserts the default-organization membership to station manager', async () => {
    await run();

    expect(writesTo('member')).toEqual([
      expect.objectContaining({
        op: 'insert',
        values: { id: expect.any(String), organizationId: 'org-1', userId: 'user-1', role: 'stationManager' },
        conflict: { target: ['member.organizationId', 'member.userId'], set: { role: 'stationManager' } },
      }),
    ]);
  });

  it('stores the hash of the printed password on the existing credential row', async () => {
    await run();

    expect(writesTo('account')).toEqual([
      expect.objectContaining({
        op: 'update',
        where: { and: [{ eq: ['account.userId', 'user-1'] }, { eq: ['account.providerId', 'credential'] }] },
        values: { password: `hashed:${printedPassword()}`, updatedAt: expect.any(Date) },
      }),
    ]);
  });

  it('inserts the credential row when the account has none', async () => {
    state.rows['account:updated'] = [];

    await run();

    const [, inserted] = writesTo('account');
    expect(inserted).toMatchObject({
      op: 'insert',
      inTx: true,
      values: {
        id: expect.any(String),
        userId: 'user-1',
        accountId: 'user-1',
        providerId: 'credential',
        password: `hashed:${printedPassword()}`,
      },
    });
  });

  it('prints a new long random password exactly once per run', async () => {
    await run();
    const first = printedPassword();
    expect(first.length).toBeGreaterThanOrEqual(24);
    expect(printed().split(first)).toHaveLength(2);

    output = [];
    await run();
    expect(printedPassword()).not.toBe(first);
  });

  it("stores a hash that better-auth's own verify accepts for the printed password", async () => {
    jest.mocked(hashAccountPassword).mockImplementationOnce((password) => Promise.resolve(realHash(password)));

    await run();

    const stored = writesTo('account')[0].values.password as string;
    expect(realVerify(stored, printedPassword())).toBe(true);
  });

  it('records one job-sourced audit row with a NULL actor, after the commit', async () => {
    await run();

    expect(state.events).toEqual(['commit', 'audit']);
    expect(recordAccountAuditEvent).toHaveBeenCalledTimes(1);
    expect(recordAccountAuditEvent).toHaveBeenCalledWith(
      { action: 'job.break-glass-restore', actorUserId: null, subjectUserId: 'user-1', outcome: 200, source: 'job' },
      { onError: expect.any(Function) }
    );
  });

  it('awaits the audit write before printing the password and returning', async () => {
    let finishAudit!: () => void;
    jest
      .mocked(recordAccountAuditEvent)
      .mockImplementationOnce(() => new Promise<void>((done) => (finishAudit = done)));
    let settled = false;

    const running = run().then(() => (settled = true));
    await new Promise((tick) => setImmediate(tick));
    expect(settled).toBe(false);
    expect(printed()).not.toMatch(PASSWORD_LINE);

    finishAudit();
    await running;
    expect(printed()).toMatch(PASSWORD_LINE);
  });

  it('still prints the password, with a warning, when the audit write fails', async () => {
    jest.mocked(recordAccountAuditEvent).mockImplementationOnce((_event, deps) => {
      deps.onError(new Error('audit insert refused'));
      return Promise.resolve();
    });

    await run();

    expect(printed()).toMatch(/WARNING.*audit row was not written.*audit insert refused/);
    expect(printed()).toMatch(PASSWORD_LINE);
  });

  it.each(['user', 'member', 'account', 'session', 'oauthAccessToken', 'verification'])(
    'prints no password and records no audit row when the %s write fails',
    async (table) => {
      state.failOn = table;

      await expect(run()).rejects.toThrow(`write to ${table} failed`);

      expect(state.events).toEqual([]);
      expect(printed()).not.toMatch(PASSWORD_LINE);
    }
  );
});

describe('revocation', () => {
  it.each([
    ['every session, including the impersonation sessions the account opened', 'session', theirs.session],
    ['every OIDC access-token row', 'oauthAccessToken', theirs.oauthAccessToken],
    [
      'the link token by user id and the emailed codes by email',
      'verification',
      [mine.verification[4], ...theirs.verification],
    ],
    ['no consent', 'oauthConsent', both().oauthConsent],
  ])("--execute deletes %s and leaves another user's rows", async (_label, table, left) => {
    await restore({ email: EMAIL, execute: true });

    expect(state.stored[table]).toEqual(left);
  });

  it.each([
    ['dry run', false],
    ['execute', true],
  ])('reports how many of each it would delete (%s)', async (_label, execute) => {
    await restore({ email: EMAIL, execute });

    expect(printed()).toContain('sessions=3 oidc_tokens=1 emailed_tokens=4');
  });

  it("deletes an impersonation session the account opened, by another user's id, and counts it", async () => {
    const opened = { userId: 'a-dj', impersonatedBy: 'user-1' };
    state.stored.session = [opened, { userId: 'a-dj' }, { userId: 'a-dj', impersonatedBy: 'user-2' }];

    await restore({ email: EMAIL, execute: false });
    expect(printed()).toContain('sessions=1 ');
    expect(state.stored.session).toHaveLength(3);

    await restore({ email: EMAIL, execute: true });
    expect(state.stored.session).toEqual([{ userId: 'a-dj' }, { userId: 'a-dj', impersonatedBy: 'user-2' }]);
  });

  it('deletes nothing on a dry run', async () => {
    await restore({ email: EMAIL, execute: false });

    expect(state.stored).toEqual(both());
  });

  it('reports zeroes and still restores an account that has nothing to revoke', async () => {
    state.stored = {};

    await restore({ email: EMAIL, execute: true });

    expect(printed()).toContain('sessions=0 oidc_tokens=0 emailed_tokens=0');
    expect(printed()).toMatch(PASSWORD_LINE);
  });

  // better-auth stores the identifiers plain unless `verification.storeIdentifier` says otherwise. The import of
  // better-auth is ESM only, so the service's own config cannot load here: this reads its source, like the hasher check.
  it('matches the auth config, which does not hash verification identifiers', () => {
    const definition = readFileSync(
      resolve(__dirname, '../../../../shared/authentication/src/auth.definition.ts'),
      'utf8'
    );

    expect(definition).toContain('betterAuth(');
    expect(definition).not.toMatch(/storeIdentifier/);
  });

  it('does not use the helper that swallows errors and writes outside the transaction', async () => {
    await restore({ email: EMAIL, execute: true });

    expect(revokeOutstandingAccountSetupTokens).not.toHaveBeenCalled();
  });

  it('deletes the reset link and every emailed code the installed better-auth writes', async () => {
    const written = realVerificationRows([
      { id: 'user-1', email: EMAIL },
      { id: 'user-2', email: OTHER_EMAIL },
    ]);
    state.stored.verification = written;
    const isTheirs = (row: { identifier: string; value: string }) =>
      row.value === 'user-2' || row.identifier.endsWith(OTHER_EMAIL);

    await restore({ email: EMAIL, execute: true });

    expect(written).toHaveLength(8);
    expect(state.stored.verification).toEqual(written.filter(isTheirs));
    expect(state.stored.verification).toHaveLength(4);
  }, 30_000);
});

describe('main', () => {
  beforeEach(() => {
    process.exitCode = 0;
  });

  it('runs the restore and closes the database connection', async () => {
    await main([EMAIL]);

    expect(state.reads).not.toEqual([]);
    expect(closeDatabaseConnection).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(0);
  });

  it('reports a failure, exits non-zero and still closes the connection', async () => {
    state.rows.user = [];

    await main([EMAIL, '--execute']);

    expect(printed()).toMatch(/Failed.*No account with email/);
    expect(process.exitCode).toBe(1);
    expect(closeDatabaseConnection).toHaveBeenCalledTimes(1);
    process.exitCode = 0;
  });
});

describe('packaging', () => {
  const root = resolve(__dirname, '../../../..');
  const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

  it('is a one-shot job with a typecheck script and only the two workspace dependencies', () => {
    const manifest = JSON.parse(read('jobs/break-glass-restore/package.json'));

    expect(manifest['job-type']).toBe('one-shot');
    expect(manifest.scripts.typecheck).toBe('tsc --noEmit');
    expect(Object.keys(manifest.dependencies)).toEqual(['@wxyc/authentication', '@wxyc/database']);
  });

  it('passes docker run arguments through to the job', () => {
    expect(read('Dockerfile.break-glass-restore')).toContain(
      'ENTRYPOINT ["node", "/break-glass-restore/jobs/break-glass-restore/dist/job.js"]'
    );
  });

  it.each(['jobs/break-glass-restore/README.md', 'docs/jobs.md'])('states the JWT gap in %s', (path) => {
    expect(read(path)).toContain('JWTs already issued stay valid until they expire');
  });

  it.each(['jobs/break-glass-restore/README.md', 'docs/jobs.md'])('names the impersonation sessions in %s', (path) => {
    expect(read(path)).toContain('impersonat');
  });

  it('documents the rebuild step and an attached, self-removing command only', () => {
    const readme = read('jobs/break-glass-restore/README.md');
    const commands = readme.split('\n').filter((line) => line.startsWith('docker run'));

    expect(readme).toContain('rebuild=true');
    expect(commands).toHaveLength(2);
    for (const command of commands) {
      expect(command).toMatch(/^docker run --rm -it --env-file \.env /);
      expect(command).not.toMatch(/\s(-d|--detach)\s/);
    }
    expect(commands.filter((command) => command.endsWith('--execute'))).toHaveLength(1);
  });
});
