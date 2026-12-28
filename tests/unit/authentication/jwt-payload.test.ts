/**
 * Characterization tests for the role resolution extracted out of the
 * `betterAuth({...})` literal. These pin the behavior as it was BEFORE the
 * extraction, so the move itself is provably behavior-preserving — the
 * existing suite cannot do that, because every other unit test against
 * `auth.definition.ts` is a source-scan and never executes this code.
 *
 * BS#2171 changes some of this deliberately (the fallback stops carrying a
 * station role). When that lands, the assertions it invalidates should be
 * changed with intent, not deleted as noise.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

import { buildJwtPayload, buildOidcUserInfoClaim } from '../../../shared/authentication/src/jwt-payload';

type FetchMock = jest.Mock<(userId: string) => Promise<{ role: string } | undefined>>;

describe('buildJwtPayload', () => {
  let onError: jest.Mock<(error: unknown) => void>;

  beforeEach(() => {
    onError = jest.fn();
  });

  const fetchReturning = (row: { role: string } | undefined): FetchMock => jest.fn(() => Promise.resolve(row));

  it('resolves role from the membership row, not from the user', async () => {
    const fetch = fetchReturning({ role: 'musicDirector' });
    // `role: 'admin'` on the user is the better-auth admin flag. It must not
    // become the station role in the token — that confusion is BS#2171.
    const payload = await buildJwtPayload({ id: 'u1', role: 'admin' }, fetch, onError);

    expect(payload.role).toBe('musicDirector');
    expect(fetch).toHaveBeenCalledWith('u1');
    expect(onError).not.toHaveBeenCalled();
  });

  it('defaults capabilities to [] when the user carries none', async () => {
    const payload = await buildJwtPayload({ id: 'u1' }, fetchReturning({ role: 'dj' }), onError);
    expect(payload.capabilities).toEqual([]);
  });

  it('passes through capabilities the user carries', async () => {
    const payload = await buildJwtPayload(
      { id: 'u1', capabilities: ['catalog:write'] },
      fetchReturning({ role: 'dj' }),
      onError
    );
    expect(payload.capabilities).toEqual(['catalog:write']);
  });

  it('spreads the rest of the user through untouched', async () => {
    const payload = await buildJwtPayload(
      { id: 'u1', email: 'dj@wxyc.org', banned: true, banReason: 'spam' },
      fetchReturning({ role: 'dj' }),
      onError
    );
    // auth.middleware.ts gates suspended accounts on these two fields, and
    // they reach it only via this spread.
    expect(payload).toMatchObject({ email: 'dj@wxyc.org', banned: true, banReason: 'spam' });
  });

  describe('when no role can be resolved', () => {
    it('omits role entirely for a user with no membership row', async () => {
      const payload = await buildJwtPayload({ id: 'u1' }, fetchReturning(undefined), onError);
      expect(payload).not.toHaveProperty('role');
      expect(onError).not.toHaveBeenCalled();
    });

    it('reports a failed lookup through onError and still returns a payload', async () => {
      const boom = new Error('connection terminated');
      const fetch: FetchMock = jest.fn(() => Promise.reject(boom));

      const payload = await buildJwtPayload({ id: 'u1', email: 'dj@wxyc.org' }, fetch, onError);

      expect(onError).toHaveBeenCalledWith(boom);
      expect(payload).toMatchObject({ id: 'u1', email: 'dj@wxyc.org', capabilities: [] });
    });

    it('skips the lookup for a user with no id', async () => {
      const fetch = fetchReturning({ role: 'dj' });
      const payload = await buildJwtPayload({}, fetch, onError);

      expect(fetch).not.toHaveBeenCalled();
      expect(payload).not.toHaveProperty('role');
    });

    it('carries the user through even when the lookup fails — pinning the pre-BS#2171 fallback', async () => {
      // The fallback currently spreads `...user`, so a stale admin flag on the
      // user row survives into the token. BS#2171 removes exactly this.
      const fetch: FetchMock = jest.fn(() => Promise.reject(new Error('down')));
      const payload = await buildJwtPayload({ id: 'u1', role: 'admin' }, fetch, onError);
      expect(payload.role).toBe('admin');
    });
  });
});

describe('buildJwtPayload under a session role ceiling (BS#3858)', () => {
  const onError = () => undefined;
  const user = { id: 'u1', email: 'dj@wxyc.org', role: 'admin', capabilities: ['editor', 'reviews_beta'] };
  const found = (role: string | undefined) => () => Promise.resolve(role === undefined ? undefined : { role });
  const lookupFails = () => Promise.reject(new Error('down'));

  it.each([
    ['a station manager', found('stationManager'), 'dj', 'dj'],
    ['a music director', found('musicDirector'), 'dj', 'dj'],
    ['a DJ', found('dj'), 'dj', 'dj'],
    ['a member', found('member'), 'dj', 'member'],
    // `user.role` is the admin flag; through the `admin` alias it would clamp to 'dj'.
    ['a user with no membership', found(undefined), 'dj', 'member'],
    ['a user whose lookup fails', lookupFails, 'dj', 'member'],
  ] as const)('caps %s and drops capabilities', async (_who, fetch, ceiling, role) => {
    const payload = await buildJwtPayload(user, fetch, onError, ceiling);

    expect(payload).toEqual({ id: 'u1', email: 'dj@wxyc.org', role, capabilities: [], roleCeiling: 'dj' });
  });

  it("claims 'dj' for a 'dj' ceiling and reports nothing", async () => {
    const report = jest.fn();
    const payload = await buildJwtPayload(user, found('stationManager'), report, 'dj');

    expect(payload).toMatchObject({ role: 'dj', roleCeiling: 'dj' });
    expect(report).not.toHaveBeenCalled();
  });

  // The column is a varchar. A value nothing writes fails closed, is reported, and is never echoed as the claim.
  it.each(['', 'bogus', 'member', 'musicDirector', 'stationManager'])(
    "fails closed on a stored ceiling of %j: member, no capabilities, the claim 'dj'",
    async (stored) => {
      const report = jest.fn();
      const payload = await buildJwtPayload(user, found('stationManager'), report, stored);

      expect(payload).toEqual({ id: 'u1', email: 'dj@wxyc.org', role: 'member', capabilities: [], roleCeiling: 'dj' });
      expect(report).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'The session has a role ceiling other than dj' })
      );
    }
  );

  it('caps a user with no id', async () => {
    const noId = { id: undefined, role: 'admin' };
    const payload = await buildJwtPayload(noId, found('stationManager'), onError, 'dj');

    expect(payload).toEqual({ role: 'member', capabilities: [], roleCeiling: 'dj' });
  });

  it('still reports a failed lookup', async () => {
    const report = jest.fn();
    await buildJwtPayload(user, lookupFails, report, 'dj');

    expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: 'down' }));
  });

  // Byte-identical: the serialized claim set, key order included, is what it was before the ceiling existed.
  it.each([
    [
      'a membership row',
      found('stationManager'),
      '{"id":"u1","email":"dj@wxyc.org","role":"stationManager","capabilities":["editor","reviews_beta"]}',
    ],
    [
      'no membership',
      found(undefined),
      '{"id":"u1","email":"dj@wxyc.org","role":"admin","capabilities":["editor","reviews_beta"]}',
    ],
    [
      'a failed lookup',
      lookupFails,
      '{"id":"u1","email":"dj@wxyc.org","role":"admin","capabilities":["editor","reviews_beta"]}',
    ],
  ])('leaves an uncapped payload with %s byte-identical', async (_case, fetch, expected) => {
    for (const ceiling of [null, undefined]) {
      expect(JSON.stringify(await buildJwtPayload(user, fetch, onError, ceiling))).toBe(expected);
    }
  });
});

describe('buildOidcUserInfoClaim', () => {
  it('resolves role from the membership row', async () => {
    const claim = await buildOidcUserInfoClaim(
      { id: 'u1' },
      jest.fn(() => Promise.resolve({ role: 'stationManager' }))
    );
    expect(claim).toEqual({ role: 'stationManager', capabilities: [] });
  });

  it('passes through capabilities the user record carries', async () => {
    const claim = await buildOidcUserInfoClaim(
      { id: 'u1', capabilities: ['flowsheet:write'] },
      jest.fn(() => Promise.resolve({ role: 'dj' }))
    );
    expect(claim.capabilities).toEqual(['flowsheet:write']);
  });

  // `returned: false` does not reach this path: better-auth passes the raw
  // adapter row, so the explicit allowlist in buildOidcUserInfoClaim is the
  // only thing keeping the rest of the record (e.g. selfSignupReviewedBy, the
  // reviewing manager's auth_user.id) off the claim every relying party gets.
  // Harmonising it with buildJwtPayload into `{ ...userRecord, ... }` must
  // turn this red.
  it('emits only role and capabilities, never the rest of the user record', async () => {
    const userRecord = {
      id: 'u1',
      capabilities: ['editor'],
      email: 'dj@example.org',
      realName: 'Jessica Pratt',
      selfSignupReviewedBy: 'manager-user-id',
    };
    const claim = await buildOidcUserInfoClaim(
      userRecord,
      jest.fn(() => Promise.resolve({ role: 'dj' }))
    );
    expect(Object.keys(claim).sort()).toEqual(['capabilities', 'role']);
    expect(claim).toEqual({ role: 'dj', capabilities: ['editor'] });
  });

  it('degrades to the least-privileged role when there is no membership row', async () => {
    const claim = await buildOidcUserInfoClaim(
      { id: 'u1' },
      jest.fn(() => Promise.resolve(undefined))
    );
    expect(claim.role).toBe('member');
  });

  it('degrades to member and drops capabilities when the lookup throws', async () => {
    // Fail-closed: an id_token must never claim more authority than the
    // caller can prove, and this path has no onError by design — see the
    // module docstring.
    const claim = await buildOidcUserInfoClaim(
      { id: 'u1', capabilities: ['catalog:write'] },
      jest.fn(() => Promise.reject(new Error('down')))
    );
    expect(claim).toEqual({ role: 'member', capabilities: [] });
  });
});
