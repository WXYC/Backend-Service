/**
 * Behavioral pins for `.husky/pre-push` and the checks it hands to
 * `scripts/pre-push-checks.sh`.
 *
 * The account-audit coverage line (BS#3595) runs dotenvx-wrapped when `.env`
 * exists and with CI's dummy env when it does not, and is hard-fail in both
 * branches. The optional `PRE_PUSH_WRAPPER` prefix (a local job runner a
 * developer sets) wraps the whole check set once, changes nothing when unset,
 * and lets a failing check fail the push through the wrapper; a delete-only
 * push exits 0 before any check or wrapper.
 *
 * The real hook runs under `sh -e` in a scratch directory with a stub `npm`
 * first on PATH that records each invocation (and the env the dummy branch
 * must supply) and fails on demand. The real checks script is copied to the
 * scratch directory's `scripts/`, where git runs the hook from the repo root.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOOK = path.resolve(__dirname, '../../../.husky/pre-push');
const CHECKS = path.resolve(__dirname, '../../../scripts/pre-push-checks.sh');
const REAL_PUSH_LINE = `refs/heads/x ${'a'.repeat(40)} refs/heads/x ${'b'.repeat(40)}\n`;
const DELETE_PUSH_LINE = `(delete) ${'0'.repeat(40)} refs/heads/x ${'b'.repeat(40)}\n`;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'pre-push-audit-'));
  const stub = path.join(dir, 'npm');
  writeFileSync(
    stub,
    '#!/bin/sh\necho "$* NODE_ENV=$NODE_ENV DB_HOST=$DB_HOST DB_NAME=$DB_NAME DB_USERNAME=$DB_USERNAME DB_PASSWORD=$DB_PASSWORD" >> "$STUB_LOG"\n[ "$*" = "run $FAIL_ON" ] && exit 1\nexit 0\n'
  );
  chmodSync(stub, 0o755);
  mkdirSync(path.join(dir, 'scripts'));
  copyFileSync(CHECKS, path.join(dir, 'scripts', 'pre-push-checks.sh'));
  // A wrapper stand-in: records its own arguments, then runs the command it was given.
  const wrap = path.join(dir, 'wrap');
  writeFileSync(
    wrap,
    '#!/bin/sh\necho "wrap $*" >> "$WRAP_LOG"\n[ -n "$WRAP_FAIL" ] && exit 7\nexec "$@"\n'
  );
  chmodSync(wrap, 0o755);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const runHook = (opts: {
  withEnv: boolean;
  failOn?: string;
  wrapper?: string;
  wrapFail?: boolean;
  input?: string;
  checksArgv?: string[];
}) => {
  const envFile = path.join(dir, '.env');
  rmSync(envFile, { force: true });
  if (opts.withEnv) {
    writeFileSync(envFile, '');
  }
  const log = path.join(dir, 'calls.log');
  writeFileSync(log, '');
  const wrapLog = path.join(dir, 'wrap.log');
  writeFileSync(wrapLog, '');
  const env: Record<string, string> = {
    PATH: `${dir}:${process.env.PATH}`,
    STUB_LOG: log,
    WRAP_LOG: wrapLog,
    FAIL_ON: opts.failOn ?? '',
  };
  if (opts.wrapper !== undefined) {
    env.PRE_PUSH_WRAPPER = opts.wrapper;
  }
  if (opts.wrapFail) {
    env.WRAP_FAIL = '1';
  }
  const r = spawnSync('sh', ['-e', HOOK], { cwd: dir, input: opts.input ?? REAL_PUSH_LINE, encoding: 'utf8', env });
  const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
  const wraps = readFileSync(wrapLog, 'utf8').trim().split('\n').filter(Boolean);
  return { status: r.status, out: r.stdout + r.stderr, calls, wraps };
};

const auditCalls = (calls: string[]) => calls.filter((c) => c.startsWith('run check:audit-coverage'));

describe('pre-push account-audit coverage line', () => {
  it('runs the dotenvx-wrapped script, with no dummy env, when .env exists', () => {
    const { status, calls } = runHook({ withEnv: true });
    expect(status).toBe(0);
    expect(auditCalls(calls)).toEqual([
      'run check:audit-coverage NODE_ENV= DB_HOST= DB_NAME= DB_USERNAME= DB_PASSWORD=',
    ]);
  });

  it('runs the :ci script with CI dummy env and says so when .env is absent', () => {
    const { status, calls, out } = runHook({ withEnv: false });
    expect(status).toBe(0);
    expect(auditCalls(calls)).toEqual([
      'run check:audit-coverage:ci NODE_ENV=test DB_HOST=localhost DB_NAME=dummy DB_USERNAME=dummy DB_PASSWORD=dummy',
    ]);
    expect(out.match(/no \.env/gi)).toHaveLength(1);
  });

  it.each([
    ['with .env', true, 'check:audit-coverage'],
    ['without .env', false, 'check:audit-coverage:ci'],
  ])('fails the hook when the check fails (%s)', (_label, withEnv, script) => {
    const { status } = runHook({ withEnv, failOn: script });
    expect(status).not.toBe(0);
  });

  it.each([true, false])('still runs every other check first (.env present: %s)', (withEnv) => {
    const { calls } = runHook({ withEnv });
    // Derived from the hook itself so the expectation cannot drift when a check is renamed.
    const expected = readFileSync(CHECKS, 'utf8')
      .split('\n')
      .map((line) => /^npm run (\S+)/.exec(line)?.[1])
      .filter((name): name is string => name !== undefined && !name.startsWith('check:audit-coverage'));
    expect(expected.length).toBeGreaterThan(0);
    expect(calls.slice(0, expected.length).map((c) => c.split(' ')[1])).toEqual(expected);
  });
});

describe('pre-push PRE_PUSH_WRAPPER', () => {
  const checkNames = (calls: string[]) => calls.map((c) => c.split(' ')[1]);

  it('runs the checks directly, with no wrapper, when the variable is unset', () => {
    const { status, calls, wraps } = runHook({ withEnv: true });
    expect(status).toBe(0);
    expect(wraps).toEqual([]);
    expect(calls.length).toBeGreaterThan(0);
  });

  it('runs the same checks in the same order under a wrapper, which is invoked once for the whole set', () => {
    const direct = runHook({ withEnv: true });
    const wrapped = runHook({ withEnv: true, wrapper: path.join(dir, 'wrap') });
    expect(wrapped.status).toBe(0);
    expect(wrapped.calls).toEqual(direct.calls);
    expect(wrapped.wraps).toEqual(['wrap sh scripts/pre-push-checks.sh']);
  });

  it('splits a multi-word prefix', () => {
    const { status, wraps, calls } = runHook({ withEnv: true, wrapper: `${path.join(dir, 'wrap')} env` });
    expect(status).toBe(0);
    expect(wraps).toEqual(['wrap env sh scripts/pre-push-checks.sh']);
    expect(calls.length).toBeGreaterThan(0);
  });

  it.each([
    ['unset', undefined],
    ['set', 'wrap'],
  ])('fails the push on a failing check, and runs nothing after it (wrapper %s)', (_label, wrapper) => {
    const { status, calls } = runHook({
      withEnv: true,
      failOn: 'typecheck',
      wrapper: wrapper && path.join(dir, wrapper),
    });
    expect(status).not.toBe(0);
    expect(checkNames(calls)).toEqual(['typecheck']);
  });

  it('fails the push when the wrapper itself fails', () => {
    const { status, calls } = runHook({ withEnv: true, wrapper: path.join(dir, 'wrap'), wrapFail: true });
    expect(status).toBe(7);
    expect(calls).toEqual([]);
  });

  it.each([
    ['unset', undefined],
    ['set', 'wrap'],
  ])('exits 0 on a delete-only push before any check or wrapper (wrapper %s)', (_label, wrapper) => {
    const { status, calls, wraps } = runHook({
      withEnv: true,
      input: DELETE_PUSH_LINE,
      wrapper: wrapper && path.join(dir, wrapper),
    });
    expect(status).toBe(0);
    expect(calls).toEqual([]);
    expect(wraps).toEqual([]);
  });

  it('carries its own errexit, since `sh file` does not inherit the hook’s `sh -e`', () => {
    const log = path.join(dir, 'calls.log');
    writeFileSync(log, '');
    const r = spawnSync('sh', ['scripts/pre-push-checks.sh'], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: `${dir}:${process.env.PATH}`, STUB_LOG: log, FAIL_ON: 'typecheck' },
    });
    expect(r.status).not.toBe(0);
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(1);
  });
});
