import { jest, describe, it, expect, beforeEach } from '@jest/globals';

// better-auth/api is stubbed at the jest.unit.config.ts moduleNameMapper
// level (better-auth-api.mock.ts) — the real subpath ships ESM ts-jest
// can't transform. Same pattern as better-auth/node, /plugins/access,
// /plugins/organization/access.

import {
  DEVICE_SESSION_TTL_MS,
  DEVICE_TOKEN_PATH,
  applyDeviceApproveRoleGate,
  applyDeviceSessionStampGate,
  isStampedDeviceSession,
  STEP_UP_SIGN_IN_PATHS,
  capSessionUpdateAgainstDeviceFlow,
  revokeSteppedUpDeviceSession,
  stampDeviceSessionOnCreate,
  type SessionCreateContext,
} from '../../../shared/authentication/src/device-authorization';
import type { ErrorReporter } from '../../../shared/observability/src/error-reporter';

describe('applyDeviceApproveRoleGate', () => {
  let clearClaimant: jest.Mock<(userId: string) => Promise<void>>;

  beforeEach(() => {
    clearClaimant = jest.fn(() => Promise.resolve());
  });

  it.each(['dj', 'musicDirector', 'stationManager'])('lets %s through without throwing', async (role) => {
    const select = jest.fn(() => Promise.resolve({ role }));
    await expect(applyDeviceApproveRoleGate('user-1', select, clearClaimant)).resolves.toBeUndefined();
    expect(select).toHaveBeenCalledWith('user-1');
    // A permitted role does not reset the claim.
    expect(clearClaimant).not.toHaveBeenCalled();
  });

  it('rejects a member with access_denied and clears the claim so a DJ can re-claim', async () => {
    const select = jest.fn(() => Promise.resolve({ role: 'member' }));
    await expect(applyDeviceApproveRoleGate('user-1', select, clearClaimant)).rejects.toMatchObject({
      body: { error: 'access_denied' },
    });
    expect(clearClaimant).toHaveBeenCalledWith('user-1');
  });

  it('rejects users with no membership row and clears the claim (defensive)', async () => {
    const select = jest.fn(() => Promise.resolve(undefined));
    await expect(applyDeviceApproveRoleGate('user-1', select, clearClaimant)).rejects.toMatchObject({
      body: { error: 'access_denied' },
    });
    expect(clearClaimant).toHaveBeenCalledWith('user-1');
  });

  it('rejects users whose role is not in WXYCRoles', async () => {
    const select = jest.fn(() => Promise.resolve({ role: 'admin' }));
    await expect(applyDeviceApproveRoleGate('user-1', select, clearClaimant)).rejects.toMatchObject({
      body: { error: 'access_denied' },
    });
    expect(clearClaimant).toHaveBeenCalledWith('user-1');
  });

  it('rejects a prototype-chain key (toString) even though `in WXYCRoles` would accept it', async () => {
    // N3 (#1494 review): guarding with `Object.hasOwn` instead of `in` so
    // Object.prototype properties can't slip through the allowlist.
    const select = jest.fn(() => Promise.resolve({ role: 'toString' }));
    await expect(applyDeviceApproveRoleGate('user-1', select, clearClaimant)).rejects.toMatchObject({
      body: { error: 'access_denied' },
    });
    expect(clearClaimant).toHaveBeenCalledWith('user-1');
  });
});

describe('capSessionUpdateAgainstDeviceFlow', () => {
  const now = new Date('2026-06-24T00:00:00Z');
  const cap = new Date('2026-06-24T12:00:00Z'); // 12h after `now`

  it('returns undefined when the row has no device-flow cap (non-device session)', () => {
    const data = { expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000) };
    expect(capSessionUpdateAgainstDeviceFlow(data, null)).toBeUndefined();
    expect(capSessionUpdateAgainstDeviceFlow(data, undefined)).toBeUndefined();
  });

  it('returns undefined when the payload does not touch expiresAt', () => {
    expect(capSessionUpdateAgainstDeviceFlow({ updatedAt: now }, cap)).toBeUndefined();
    expect(capSessionUpdateAgainstDeviceFlow({}, cap)).toBeUndefined();
  });

  it('downgrades expiresAt to the cap when the payload wants a later expiry', () => {
    // The 7-day refresh scenario the reviewer flagged: incoming = now + 7d,
    // cap = mint + 12h, so we override to the cap.
    const incoming = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    const out = capSessionUpdateAgainstDeviceFlow({ expiresAt: incoming }, cap);
    expect(out).toEqual({ data: { expiresAt: cap } });
  });

  it('accepts ISO-string expiresAt just as it accepts Date', () => {
    const iso = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
    const out = capSessionUpdateAgainstDeviceFlow({ expiresAt: iso }, cap);
    expect(out).toEqual({ data: { expiresAt: cap } });
  });

  it('leaves earlier or equal expiresAt untouched', () => {
    const earlier = new Date(cap.getTime() - 60 * 1000); // 1 min before cap
    expect(capSessionUpdateAgainstDeviceFlow({ expiresAt: earlier }, cap)).toBeUndefined();
    expect(capSessionUpdateAgainstDeviceFlow({ expiresAt: cap }, cap)).toBeUndefined();
  });

  it('is a no-op when expiresAt parses to NaN (defensive)', () => {
    expect(capSessionUpdateAgainstDeviceFlow({ expiresAt: 'not-a-date' }, cap)).toBeUndefined();
  });
});

describe('stampDeviceSessionOnCreate', () => {
  const now = new Date('2026-06-24T00:00:00Z');
  const expiresAt = new Date('2026-06-24T12:00:00Z');
  const yearOut = new Date('2027-06-24T00:00:00Z');
  const data = { userId: 'user-1', token: 'tok', expiresAt: yearOut };
  const stamped = { userId: 'user-1', token: 'tok', expiresAt, deviceFlowExpiresAt: expiresAt, roleCeiling: 'dj' };
  let readCap: jest.Mock<(token: string) => Promise<Date | null | undefined>>;
  let onError: jest.Mock<(error: unknown) => void>;

  const calledBy = (path: string, roleCeiling: string | null | undefined) => ({
    path,
    // The column is a varchar, so a row can hold what the type rules out.
    context: { session: { session: { token: 'caller-token', roleCeiling: roleCeiling as 'dj' } } },
  });
  const stamp = (input: Record<string, unknown>, ctx: SessionCreateContext | null | undefined) =>
    stampDeviceSessionOnCreate(input, ctx, readCap, onError, now);

  beforeEach(() => {
    readCap = jest.fn(() => Promise.resolve(expiresAt));
    onError = jest.fn();
  });

  it('exposes a 12-hour constant', () => {
    expect(DEVICE_SESSION_TTL_MS).toBe(12 * 60 * 60 * 1000);
  });

  it.each([
    ['no ceiling yet', data],
    ['a null ceiling', { ...data, roleCeiling: null }],
  ])('gives a /device/token session with %s its 12h expiry, hard cap and dj ceiling', async (_label, input) => {
    await expect(stamp(input, { path: '/device/token' })).resolves.toEqual({ data: stamped });
  });

  it('measures the 12h from the current time when no time is passed', async () => {
    jest.useFakeTimers({ now });
    try {
      await expect(stampDeviceSessionOnCreate(data, { path: '/device/token' }, readCap, onError)).resolves.toEqual({
        data: stamped,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['/sign-in/username', { path: '/sign-in/username' }],
    ['/sign-in/email-otp', { path: '/sign-in/email-otp' }],
    ['a context with no path', {}],
    ['a null context', null],
    ['an undefined context', undefined],
    ['a context whose caller session is null', { path: '/sign-in/email', context: { session: null } }],
    ['an uncapped caller session', calledBy('/admin/impersonate-user', null)],
  ])('leaves the session untouched for %s', async (_label, ctx) => {
    await expect(stamp(data, ctx)).resolves.toBeUndefined();
    expect(readCap).not.toHaveBeenCalled();
  });

  it.each(['dj', 'stationManager'])('caps at dj even when the payload already carries %s', async (roleCeiling) => {
    await expect(stamp({ ...data, roleCeiling }, { path: '/device/token' })).resolves.toEqual({ data: stamped });
  });

  it('gives a /device/token session the full device stamp whatever the caller session holds', async () => {
    await expect(stamp(data, calledBy('/device/token', 'member'))).resolves.toEqual({ data: stamped });
    expect(readCap).not.toHaveBeenCalled();
  });

  describe('a session created from a role-capped session (BS#3953)', () => {
    const cap = new Date('2026-06-24T05:00:00Z');
    const ctx = (roleCeiling: string) => calledBy('/some/new-route', roleCeiling);

    beforeEach(() => {
      readCap.mockResolvedValue(cap);
    });

    it("copies the caller's dj ceiling and ends at the caller's hard cap", async () => {
      await expect(stamp(data, ctx('dj'))).resolves.toEqual({
        data: { ...data, expiresAt: cap, deviceFlowExpiresAt: cap, roleCeiling: 'dj' },
      });
      expect(readCap).toHaveBeenCalledWith('caller-token');
      expect(onError).not.toHaveBeenCalled();
    });

    it.each(['', 'member', 'stationManager', 'bogus'])(
      'refuses the create for a caller ceiling of %j',
      async (ceiling) => {
        await expect(stamp(data, ctx(ceiling))).resolves.toBe(false);
        expect(onError).toHaveBeenCalledWith(
          expect.objectContaining({ message: expect.stringContaining('ceiling other than dj') })
        );
        expect(readCap).not.toHaveBeenCalled();
      }
    );

    it('keeps an expiry that is already earlier than the cap', async () => {
      const early = new Date(cap.getTime() - 60_000);

      await expect(stamp({ ...data, expiresAt: early }, ctx('dj'))).resolves.toEqual({
        data: { ...data, expiresAt: early, deviceFlowExpiresAt: cap, roleCeiling: 'dj' },
      });
    });

    it.each([null, undefined])('refuses the create when the caller cap reads as %s', async (none) => {
      readCap.mockResolvedValue(none);

      await expect(stamp(data, ctx('dj'))).resolves.toBe(false);
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('no hard cap') })
      );
    });

    it('refuses the create and reports the error when the cap read fails', async () => {
      const error = new Error('read failed');
      readCap.mockRejectedValue(error);

      await expect(stamp(data, ctx('dj'))).resolves.toBe(false);
      expect(onError).toHaveBeenCalledWith(error);
    });
  });
});

describe('revokeSteppedUpDeviceSession (BS#3862)', () => {
  const newSession = { user: { id: 'user-1' } };
  const qrSession = { session: { token: 'qr-token', roleCeiling: 'dj' as const }, user: { id: 'user-1' } };
  let deleteSession: jest.Mock<(token: string) => Promise<void>>;
  let onError: jest.Mock<(error: unknown) => void>;

  beforeEach(() => {
    deleteSession = jest.fn(() => Promise.resolve());
    onError = jest.fn();
  });

  it('covers every password and emailed-code sign-in route', () => {
    expect(STEP_UP_SIGN_IN_PATHS).toEqual(['/sign-in/username', '/sign-in/email', '/sign-in/email-otp']);
  });

  it("deletes the same user's capped session", async () => {
    const read = jest.fn(() => Promise.resolve(qrSession));

    await revokeSteppedUpDeviceSession(newSession, read, deleteSession, onError);

    expect(deleteSession).toHaveBeenCalledWith('qr-token');
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    ['the request carried no session', null],
    ['the carried session is uncapped', { ...qrSession, session: { token: 'password-token', roleCeiling: null } }],
    ['the carried session belongs to someone else', { ...qrSession, user: { id: 'user-2' } }],
  ])('deletes nothing when %s', async (_case, replaced) => {
    await revokeSteppedUpDeviceSession(newSession, () => Promise.resolve(replaced), deleteSession, onError);

    expect(deleteSession).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  // A failed sign-in creates no session; the carried one must survive it.
  it.each([null, undefined])('does not even read the carried session when the new session is %s', async (none) => {
    const read = jest.fn(() => Promise.resolve(qrSession));

    await revokeSteppedUpDeviceSession(none, read, deleteSession, onError);

    expect(read).not.toHaveBeenCalled();
    expect(deleteSession).not.toHaveBeenCalled();
  });

  // The sign-in has already succeeded by now, so neither failure may surface.
  it('reports a failed read and resolves', async () => {
    const error = new Error('read failed');

    await expect(
      revokeSteppedUpDeviceSession(newSession, () => Promise.reject(error), deleteSession, onError)
    ).resolves.toBeUndefined();

    expect(onError).toHaveBeenCalledWith(error);
    expect(deleteSession).not.toHaveBeenCalled();
  });

  it('reports a failed delete and resolves', async () => {
    const error = new Error('delete failed');
    deleteSession.mockRejectedValue(error);

    await expect(
      revokeSteppedUpDeviceSession(newSession, () => Promise.resolve(qrSession), deleteSession, onError)
    ).resolves.toBeUndefined();

    expect(onError).toHaveBeenCalledWith(error);
  });
});

describe('the /device/token stamp check (BS#3945)', () => {
  const now = new Date('2026-06-24T00:00:00Z');
  const cap = new Date('2026-06-24T12:00:00Z');
  const yearOut = new Date('2027-06-24T00:00:00Z');
  const skipped = { token: 'tok', userId: 'user-1', expiresAt: yearOut };
  const stamped = { ...skipped, expiresAt: cap, deviceFlowExpiresAt: cap, roleCeiling: 'dj' };

  describe('isStampedDeviceSession', () => {
    it('accepts what stampDeviceSessionOnCreate writes', async () => {
      const readCap = jest.fn(() => Promise.resolve(cap));
      const onError = jest.fn();
      const out = await stampDeviceSessionOnCreate(skipped, { path: DEVICE_TOKEN_PATH }, readCap, onError, now);
      expect(isStampedDeviceSession({ ...skipped, ...(out ? out.data : undefined) })).toBe(true);
    });

    it.each<[string, Parameters<typeof isStampedDeviceSession>[0], boolean]>([
      ['an expiry before the cap', { ...stamped, expiresAt: new Date(cap.getTime() - 1) }, true],
      ['a skipped stamp', skipped, false],
      ['a null ceiling', { ...stamped, roleCeiling: null }, false],
      ['an empty ceiling', { ...stamped, roleCeiling: '' }, false],
      ['a ceiling above dj', { ...stamped, roleCeiling: 'stationManager' }, false],
      ['no hard cap', { ...stamped, deviceFlowExpiresAt: undefined }, false],
      ['a null hard cap', { ...stamped, deviceFlowExpiresAt: null }, false],
      ['an expiry after the cap', { ...stamped, expiresAt: new Date(cap.getTime() + 1) }, false],
    ])('given %s, returns the expected verdict', (_label, session, expected) => {
      expect(isStampedDeviceSession(session)).toBe(expected);
    });
  });

  describe('applyDeviceSessionStampGate', () => {
    let deleteSession: jest.Mock<(token: string) => Promise<void>>;
    let captureException: jest.Mock<ErrorReporter['captureException']>;

    beforeEach(() => {
      deleteSession = jest.fn(() => Promise.resolve());
      captureException = jest.fn();
    });

    it('does nothing to a stamped session', async () => {
      await expect(applyDeviceSessionStampGate(stamped, deleteSession, { captureException })).resolves.toBeUndefined();
      expect(deleteSession).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it('revokes an unstamped session, reports once and fails with server_error', async () => {
      await expect(applyDeviceSessionStampGate(skipped, deleteSession, { captureException })).rejects.toMatchObject({
        statusCode: 500,
        body: { error: 'server_error', error_description: expect.any(String) },
      });
      expect(deleteSession.mock.calls).toEqual([['tok']]);
      expect(captureException.mock.calls).toEqual([
        [expect.any(Error), { tags: { subsystem: 'device-authorization' } }],
      ]);
    });

    it('has already reported when the revocation itself fails, and still fails the sign-in', async () => {
      const failure = new Error('db down');
      deleteSession.mockRejectedValue(failure);
      await expect(applyDeviceSessionStampGate(skipped, deleteSession, { captureException })).rejects.toBe(failure);
      expect(captureException).toHaveBeenCalledTimes(1);
    });
  });
});
