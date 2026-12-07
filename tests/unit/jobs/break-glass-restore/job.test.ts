/**
 * `jobs/break-glass-restore` (BS#3827), driven against a recording fake of `db`. The fake keeps reads and writes apart
 * and marks which writes went through the transaction handle, which the shared mock (whose `tx` IS `db`) cannot.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';

type Write = {
  op: 'update' | 'insert';
  table: string;
  values: Record<string, unknown>;
  where?: unknown;
  conflict?: unknown;
  inTx: boolean;
};

const state = {
  rows: {} as Record<string, unknown[]>,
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

  const handle = (inTx: boolean) => {
    const write = (op: Write['op'], target: { __name: string }, values: Record<string, unknown>) => {
      if (state.failOn === target.__name) throw new Error(`write to ${target.__name} failed`);
      const entry: Write = { op, table: target.__name, values, inTx };
      state.writes.push(entry);
      return entry;
    };
    return {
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
    db: {
      ...handle(false),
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
}));

import { hashAccountPassword } from '@wxyc/authentication';
import { closeDatabaseConnection, db, recordAccountAuditEvent } from '@wxyc/database';
import { main, parseArgs, restore } from '../../../../jobs/break-glass-restore/job';
import { realHash, realVerify } from './real-hasher';

const EMAIL = 'manager@example.org';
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

  it('makes every write through one transaction, touching only the user, member and credential rows', async () => {
    await run();

    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(state.writes.map((write) => write.table)).toEqual(['user', 'member', 'account']);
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

  it.each(['user', 'member', 'account'])(
    'prints no password and records no audit row when the %s write fails',
    async (table) => {
      state.failOn = table;

      await expect(run()).rejects.toThrow(`write to ${table} failed`);

      expect(state.events).toEqual([]);
      expect(printed()).not.toMatch(PASSWORD_LINE);
    }
  );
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
