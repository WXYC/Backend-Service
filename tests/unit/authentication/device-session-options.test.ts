import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, jest, beforeEach } from '@jest/globals';

import { deviceSessionAuthOptions } from '../../../shared/authentication/src/device-session-options';
import { setSessionCookie } from '../../mocks/better-auth-cookies.mock';

const cap = new Date('2026-06-24T12:00:00Z');
const yearOut = new Date('2027-06-24T00:00:00Z');

describe('deviceSessionAuthOptions (BS#3975)', () => {
  let readDeviceFlowCap: jest.Mock<(token: string) => Promise<Date | null>>;
  let onError: jest.Mock<(message: string, error: unknown) => void>;
  let captureException: jest.Mock<(error: unknown, context?: unknown) => void>;
  let options: ReturnType<typeof deviceSessionAuthOptions>;

  beforeEach(() => {
    readDeviceFlowCap = jest.fn(() => Promise.resolve(cap));
    onError = jest.fn();
    captureException = jest.fn();
    options = deviceSessionAuthOptions({ readDeviceFlowCap, onError, getErrorReporter: () => ({ captureException }) });
  });

  // BS#966: better-auth's 7-day default silently logs DJs out.
  it('keeps sessions for a rolling year', () => {
    expect(options.session.expiresIn).toBe(365 * 24 * 60 * 60);
  });

  it('declares both cap fields, neither writable by a client', () => {
    expect(options.session.additionalFields).toEqual({
      deviceFlowExpiresAt: { type: 'date', required: false, input: false, returned: false },
      roleCeiling: { type: 'string', required: false, input: false },
    });
  });

  type Hooks = ReturnType<typeof deviceSessionAuthOptions>['databaseHooks']['session'];
  const callerCtx = {
    path: '/some/route',
    context: { session: { session: { token: 'caller-token', roleCeiling: 'dj' } } },
  };
  const createBefore = (data: unknown, ctx: unknown) =>
    options.databaseHooks.session.create.before(
      data as Parameters<Hooks['create']['before']>[0],
      ctx as Parameters<Hooks['create']['before']>[1]
    );
  const updateBefore = (data: unknown, ctx: unknown) =>
    options.databaseHooks.session.update.before(
      data as Parameters<Hooks['update']['before']>[0],
      ctx as Parameters<Hooks['update']['before']>[1]
    );

  describe('session create.before', () => {
    it('caps a session created from a role-capped session at the cap it reads', async () => {
      await expect(createBefore({ expiresAt: yearOut }, callerCtx)).resolves.toEqual({
        data: { expiresAt: cap, deviceFlowExpiresAt: cap, roleCeiling: 'dj' },
      });
      expect(readDeviceFlowCap).toHaveBeenCalledWith('caller-token');
      expect(onError).not.toHaveBeenCalled();
    });

    it('refuses the create and reports why when the cap read fails', async () => {
      const failure = new Error('read failed');
      readDeviceFlowCap.mockRejectedValue(failure);

      await expect(createBefore({ expiresAt: yearOut }, callerCtx)).resolves.toBe(false);
      expect(onError.mock.calls).toEqual([['Refused a session that could not inherit the QR cap', failure]]);
    });
  });

  describe('session update.before', () => {
    it('clamps a refresh to the hard cap of the session in context', async () => {
      await expect(updateBefore({ expiresAt: yearOut }, callerCtx)).resolves.toEqual({ data: { expiresAt: cap } });
      expect(readDeviceFlowCap).toHaveBeenCalledWith('caller-token');
    });

    it.each([
      ['an update that does not move the expiry', {}, callerCtx],
      ['no context', { expiresAt: yearOut }, null],
      ['no session in context', { expiresAt: yearOut }, { context: { session: null } }],
    ])('leaves %s alone without reading a cap', async (_label, data, ctx) => {
      await expect(updateBefore(data, ctx)).resolves.toBeUndefined();
      expect(readDeviceFlowCap).not.toHaveBeenCalled();
    });

    it('lets the update through and reports why when the cap read fails', async () => {
      const failure = new Error('read failed');
      readDeviceFlowCap.mockRejectedValue(failure);

      await expect(updateBefore({ expiresAt: yearOut }, callerCtx)).resolves.toBeUndefined();
      expect(onError.mock.calls).toEqual([['Session-update cap lookup failed', failure]]);
    });
  });

  describe('afterDeviceToken', () => {
    const stamped = { token: 'qr-token', roleCeiling: 'dj', deviceFlowExpiresAt: cap, expiresAt: cap };
    const deleteSession = jest.fn<(token: string) => Promise<void>>(() => Promise.resolve());
    const contextFor = (path: string, newSession: unknown, returned: unknown) => ({
      path,
      context: { newSession, returned, internalAdapter: { deleteSession } },
    });
    const after = (ctx: unknown) => options.afterDeviceToken(ctx as Parameters<typeof options.afterDeviceToken>[0]);

    it('sets a 12h cookie and expires_in for a stamped session', async () => {
      const newSession = { session: stamped };
      const body = { expires_in: 31536000 };
      const ctx = contextFor('/device/token', newSession, body);

      await after(ctx);

      expect(setSessionCookie.mock.calls).toEqual([[ctx, newSession, false, { maxAge: 43200 }]]);
      expect(body.expires_in).toBe(43200);
      expect(deleteSession).not.toHaveBeenCalled();
    });

    it('revokes an unstamped session and reports it, with no cookie and no rewrite', async () => {
      const body = { expires_in: 31536000 };
      const newSession = { session: { token: 'qr-token', expiresAt: yearOut } };

      await expect(after(contextFor('/device/token', newSession, body))).rejects.toMatchObject({
        statusCode: 500,
        body: { error: 'server_error' },
      });

      expect(deleteSession).toHaveBeenCalledWith('qr-token');
      expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
        tags: { subsystem: 'device-authorization' },
      });
      expect(setSessionCookie).not.toHaveBeenCalled();
      expect(body.expires_in).toBe(31536000);
    });

    it.each([
      ['another route', '/sign-in/email', { session: stamped }, { expires_in: 1 }],
      ['a failed poll', '/device/token', null, { expires_in: 1 }],
      ['no response body', '/device/token', { session: stamped }, undefined],
    ])('leaves %s alone', async (_label, path, newSession, body) => {
      await after(contextFor(path, newSession, body));

      expect(setSessionCookie).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(deleteSession).not.toHaveBeenCalled();
    });
  });
});

// The real-router test is only as good as its copy of production's wiring, so neither file may hold its own (BS#3975).
describe.each([
  ['auth.definition.ts', '../../../shared/authentication/src/auth.definition.ts'],
  ['the real-router fixture', 'fixtures/mint-qr-session-jwts.ts'],
])('the QR session wiring of %s', (_label, path) => {
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  const source = readFileSync(resolve(__dirname, path), 'utf8');

  it.each([
    /deviceSessionAuthOptions\(\{/,
    /\.\.\.deviceSession\.session\b/,
    /(\.\.\.|session: )deviceSession\.databaseHooks\.session,/,
    /deviceSession\.afterDeviceToken\b/,
  ])('comes from the shared module (%s)', (wiring) => {
    expect(source).toMatch(wiring);
  });

  it.each([
    /(deviceFlowExpiresAt|roleCeiling):\s*\{\s*type:/,
    /stampDeviceSessionOnCreate\(/,
    /capSessionUpdateAgainstDeviceFlow\(/,
    /expiresIn:\s*60 \* 60/,
    /applyDeviceSessionStampGate\(/,
    /setSessionCookie\(/,
  ])('is not re-declared there (%s)', (copy) => {
    expect(source).not.toMatch(copy);
  });
});
