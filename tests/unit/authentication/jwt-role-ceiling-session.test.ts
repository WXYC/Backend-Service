import { describe, it, expect, beforeAll } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';

// better-auth is ESM-only, so the real router runs in a child process (same idiom as
// capability-assign-plugin.test.ts). The fixture signs a station manager in twice, once by password and once by
// QR device approval, then signs in again carrying the QR session (BS#3953), over the better-auth version
// shared/authentication resolves.
type Claims = { role?: string; roleCeiling?: string; capabilities?: string[] };
type Minted = { setAuthJwt: Claims; token: Claims };
type Result = {
  tokenResponse: { expiresIn: number; cookieMaxAge?: string };
  seenCeilings: (string | null)[];
  password: Minted;
  qr: Minted;
  derived: { roleCeiling?: string | null; sharesHardCap: boolean; expiresByCap: boolean };
  stepUp: { callerSessionAtHook: string | null; roleCeiling: string | null; qrSessionLeft: boolean };
};

describe('the JWT of a QR session against the real better-auth router (BS#3858)', () => {
  const authDir = resolve(__dirname, '../../../shared/authentication');
  const outDir = resolve(authDir, 'node_modules/.cache/jwt-role-ceiling-test');
  const outFile = resolve(outDir, 'mint-qr-session-jwts.mjs');
  let result: Result;

  beforeAll(async () => {
    mkdirSync(outDir, { recursive: true });
    await build({
      entryPoints: [resolve(__dirname, 'fixtures/mint-qr-session-jwts.ts')],
      outfile: outFile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      // The step-up revocation plugin reports through `@wxyc/observability`, whose dist the unit job does not build.
      alias: { '@wxyc/observability': resolve(__dirname, 'fixtures/stub-authentication.ts') },
      logLevel: 'silent',
    });
    const run = spawnSync(process.execPath, [outFile], { encoding: 'utf8', timeout: 60_000 });
    const line = `${run.stdout}`.split('\n').find((l) => l.startsWith('RESULT '));
    if (!line) {
      throw new Error(`fixture produced no result: ${run.stdout}\n${run.stderr}`);
    }
    result = JSON.parse(line.slice('RESULT '.length));
  }, 90_000);

  it('answers /device/token with a 12h session cookie and expires_in', () => {
    expect(result.tokenResponse).toEqual({ expiresIn: 43200, cookieMaxAge: '43200' });
  });

  // The gating check: everything else rests on better-auth handing `definePayload` the session row with the column.
  it('hands definePayload the session row with its roleCeiling, at both mint points', () => {
    expect(result.seenCeilings).toEqual([null, null, 'dj', 'dj']);
  });

  it.each(['setAuthJwt', 'token'] as const)('mints a capped %s for the station manager QR session', (mint) => {
    expect(result.qr[mint]).toMatchObject({ role: 'dj', roleCeiling: 'dj', capabilities: [] });
  });

  it.each(['setAuthJwt', 'token'] as const)('leaves the %s of their password session uncapped', (mint) => {
    expect(result.password[mint]).toMatchObject({ role: 'stationManager', capabilities: ['editor'] });
    expect(result.password[mint]).not.toHaveProperty('roleCeiling');
  });

  // Both rest on which routes load the caller session before creating one, a better-auth internal (BS#3953).
  it('caps a session that a route creates after loading the QR session, until the same instant', () => {
    expect(result.derived).toEqual({ roleCeiling: 'dj', sharesHardCap: true, expiresByCap: true });
  });

  it('hands create.before no caller session on a step-up sign-in, so its session is uncapped', () => {
    expect(result.stepUp).toEqual({ callerSessionAtHook: null, roleCeiling: null, qrSessionLeft: false });
  });
});
