// Set required env vars before module load (ts-jest transforms imports to requires,
// so these execute before the middleware module's top-level code runs)
process.env.BETTER_AUTH_JWKS_URL = 'https://test.example.com/.well-known/jwks.json';
process.env.BETTER_AUTH_ISSUER = 'https://test.example.com';
process.env.BETTER_AUTH_AUDIENCE = 'https://test.example.com';

// Mock jose -- the middleware calls createRemoteJWKSet at module scope
// and jwtVerify on each request. decodeJwt is used in AUTH_BYPASS mode.
jest.mock('jose', () => ({
  createRemoteJWKSet: jest.fn(() => jest.fn()),
  jwtVerify: jest.fn(),
  decodeJwt: jest.fn(),
}));

import { jwtVerify, decodeJwt } from 'jose';
import { requirePermissions, type RequiredPermissions } from '../../../shared/authentication/src/auth.middleware';
import { WXYC_GRANTS } from '../../../shared/authentication/src/auth.roles';
import type { Request, Response, NextFunction } from 'express';

const mockedJwtVerify = jwtVerify as jest.MockedFunction<typeof jwtVerify>;
const mockedDecodeJwt = decodeJwt as jest.MockedFunction<typeof decodeJwt>;

function createMocks(authHeader?: string) {
  const req = {
    headers: authHeader ? { authorization: authHeader } : {},
  } as unknown as Request;

  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  } as unknown as Response;

  const next = jest.fn() as NextFunction;

  return { req, res, next };
}

function mockJwtPayload(overrides: Record<string, unknown> = {}) {
  mockedJwtVerify.mockResolvedValue({
    payload: {
      sub: 'test-user-id',
      email: 'test@wxyc.org',
      role: 'dj',
      ...overrides,
    },
    protectedHeader: { alg: 'RS256' },
    key: {} as any,
  });
}

describe('requirePermissions middleware', () => {
  const originalAuthBypass = process.env.AUTH_BYPASS;

  beforeEach(() => {
    delete process.env.AUTH_BYPASS;
  });

  afterAll(() => {
    if (originalAuthBypass !== undefined) {
      process.env.AUTH_BYPASS = originalAuthBypass;
    } else {
      delete process.env.AUTH_BYPASS;
    }
  });

  describe('AUTH_BYPASS', () => {
    beforeEach(() => {
      process.env.AUTH_BYPASS = 'true';
    });

    it('should skip JWKS validation when AUTH_BYPASS is "true"', async () => {
      const { req, res, next } = createMocks('Bearer test-user-id');
      const middleware = requirePermissions({ catalog: ['read'] });

      await middleware(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    it('should reject requests without auth header even in bypass mode', async () => {
      const { req, res, next } = createMocks();
      const middleware = requirePermissions({ catalog: ['read'] });

      await middleware(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(401);
    });

    it('should populate req.auth from decoded JWT when token is a valid JWT', async () => {
      mockedDecodeJwt.mockReturnValue({
        sub: 'jwt-user-id',
        email: 'test@wxyc.org',
        role: 'dj',
      });
      const { req, res, next } = createMocks('Bearer some.jwt.token');
      const middleware = requirePermissions({ bin: ['read'] });

      await middleware(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(req.auth?.id).toBe('jwt-user-id');
    });

    // No capability check runs under bypass, so a decoded token must not be
    // able to claim one admitted it (BS#3249).
    it('does not take admittedByCapability from a decoded token', async () => {
      mockedDecodeJwt.mockReturnValue({
        sub: 'jwt-user-id',
        email: 'test@wxyc.org',
        role: 'dj',
        admittedByCapability: 'archive_admin',
      });
      const { req, res, next } = createMocks('Bearer some.jwt.token');
      const middleware = requirePermissions({ bin: ['read'] }, { capability: 'archive_admin' });

      await middleware(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(req.auth?.admittedByCapability).toBeUndefined();
    });

    it('should use raw token as user ID when token is not a valid JWT', async () => {
      mockedDecodeJwt.mockImplementation(() => {
        throw new Error('Invalid token');
      });
      const userId = 'abc-123-user-id';
      const { req, res, next } = createMocks(`Bearer ${userId}`);
      const middleware = requirePermissions({ bin: ['read'] });

      await middleware(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(req.auth?.id).toBe(userId);
    });

    // BS#1941: the bypass branch skips JWKS signature verification but must
    // still honor a decodable JWT's `banned` claim exactly like the
    // production JWT-verify branch does (see the "token validation" ->
    // banned coverage below is production-only today; this pins the bypass
    // side). Before this fix, a banned user's JWT sailed straight through to
    // next() under AUTH_BYPASS (the regime CI's Integration-Tests job runs
    // under).
    describe('banned claim', () => {
      it('should return 403 with the same shape as the production branch when the JWT-shaped bypass token has banned: true', async () => {
        mockedDecodeJwt.mockReturnValue({
          sub: 'banned-user-id',
          email: 'banned@wxyc.org',
          banned: true,
          banReason: 'spamming slurs',
        });
        const { req, res, next } = createMocks('Bearer some.jwt.token');
        const middleware = requirePermissions({ bin: ['read'] });

        await middleware(req, res, next);

        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith({
          message: 'Access denied',
          reason: 'spamming slurs',
        });
      });

      it('should fall back to "Account suspended" when banned: true but banReason is absent', async () => {
        mockedDecodeJwt.mockReturnValue({
          sub: 'banned-user-id',
          email: 'banned@wxyc.org',
          banned: true,
        });
        const { req, res, next } = createMocks('Bearer some.jwt.token');
        const middleware = requirePermissions({ bin: ['read'] });

        await middleware(req, res, next);

        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith({
          message: 'Access denied',
          reason: 'Account suspended',
        });
      });

      it('should call next() when the JWT-shaped bypass token has banned: false', async () => {
        mockedDecodeJwt.mockReturnValue({
          sub: 'clean-user-id',
          email: 'clean@wxyc.org',
          banned: false,
        });
        const { req, res, next } = createMocks('Bearer some.jwt.token');
        const middleware = requirePermissions({ bin: ['read'] });

        await middleware(req, res, next);

        expect(next).toHaveBeenCalled();
        expect(res.status).not.toHaveBeenCalled();
        expect(req.auth?.id).toBe('clean-user-id');
      });

      it('should call next() when the JWT-shaped bypass token has no banned claim at all', async () => {
        mockedDecodeJwt.mockReturnValue({
          sub: 'clean-user-id',
          email: 'clean@wxyc.org',
        });
        const { req, res, next } = createMocks('Bearer some.jwt.token');
        const middleware = requirePermissions({ bin: ['read'] });

        await middleware(req, res, next);

        expect(next).toHaveBeenCalled();
        expect(res.status).not.toHaveBeenCalled();
        expect(req.auth?.id).toBe('clean-user-id');
      });

      it('should still fall back to the raw token as user ID when the token is not a decodable JWT (banned check never runs)', async () => {
        mockedDecodeJwt.mockImplementation(() => {
          throw new Error('Invalid token');
        });
        const userId = 'raw-session-token';
        const { req, res, next } = createMocks(`Bearer ${userId}`);
        const middleware = requirePermissions({ bin: ['read'] });

        await middleware(req, res, next);

        expect(next).toHaveBeenCalled();
        expect(res.status).not.toHaveBeenCalled();
        expect(req.auth?.id).toBe(userId);
      });
    });
  });

  describe('token validation', () => {
    it('should return 401 when Authorization header is missing', async () => {
      const { req, res, next } = createMocks();
      const middleware = requirePermissions({ catalog: ['read'] });

      await middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
    });

    it('should return 401 when JWT verification fails', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      mockedJwtVerify.mockRejectedValue(new Error('invalid signature'));
      const { req, res, next } = createMocks('Bearer bad-token');
      const middleware = requirePermissions({ catalog: ['read'] });

      await middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
    });

    // RFC 6750 §2.1: the Bearer scheme is case-insensitive. The production
    // branch must strip the scheme regardless of case and hand jwtVerify only
    // the token — not the whole "<scheme> <token>" string (BS#1125).
    it.each(['bearer', 'Bearer', 'BEARER', 'BeArEr'])(
      'should strip the "%s" scheme and verify the bare token',
      async (scheme) => {
        mockJwtPayload({ role: 'dj' });
        const { req, res, next } = createMocks(`${scheme} valid.jwt.token`);
        const middleware = requirePermissions({ catalog: ['read'] });

        await middleware(req, res, next);

        expect(mockedJwtVerify).toHaveBeenCalledWith('valid.jwt.token', expect.anything(), expect.anything());
        expect(next).toHaveBeenCalled();
        expect(res.status).not.toHaveBeenCalled();
      }
    );

    it('should return 401 for a bare "Bearer" with no token, without calling jwtVerify', async () => {
      const { req, res, next } = createMocks('Bearer');
      const middleware = requirePermissions({ catalog: ['read'] });

      await middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(mockedJwtVerify).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
    });
  });

  describe('role normalization', () => {
    /**
     * Regression test for the 403 bug. Before this fix, WXYCRoles did not
     * include "admin" or "owner". When better-auth assigned one of those
     * roles to a user's JWT, the middleware returned 403 "Invalid role".
     *
     * The fix normalizes system roles to their WXYC equivalents instead of
     * adding them as separate roles.
     */
    it('should normalize "admin" to stationManager and pass through', async () => {
      mockJwtPayload({ role: 'admin' });
      const { req, res, next } = createMocks('Bearer valid-token');
      const middleware = requirePermissions({ catalog: ['read'] });

      await middleware(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
      expect(req.auth?.role).toBe('stationManager');
    });

    it('should normalize "owner" to stationManager and pass through', async () => {
      mockJwtPayload({ role: 'owner' });
      const { req, res, next } = createMocks('Bearer valid-token');
      const middleware = requirePermissions({ catalog: ['read'] });

      await middleware(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
      expect(req.auth?.role).toBe('stationManager');
    });

    it('should pass through "dj" role unchanged', async () => {
      mockJwtPayload({ role: 'dj' });
      const { req, res, next } = createMocks('Bearer valid-token');
      const middleware = requirePermissions({ flowsheet: ['write'] });

      await middleware(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(req.auth?.role).toBe('dj');
    });

    it('should return 403 for an unrecognized role', async () => {
      mockJwtPayload({ role: 'nonexistent_role' });
      const { req, res, next } = createMocks('Bearer valid-token');
      const middleware = requirePermissions({ catalog: ['read'] });

      await middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.stringContaining('Invalid role') })
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('should return 403 when role is missing from token', async () => {
      mockJwtPayload({ role: undefined });
      const { req, res, next } = createMocks('Bearer valid-token');
      const middleware = requirePermissions({ catalog: ['read'] });

      await middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    });
  });

  describe('permission checks', () => {
    it.each(['member', 'dj', 'musicDirector', 'stationManager'] as const)(
      '"%s" should be authorized for catalog:read',
      async (role) => {
        mockJwtPayload({ role });
        const { req, res, next } = createMocks('Bearer valid-token');
        const middleware = requirePermissions({ catalog: ['read'] });

        await middleware(req, res, next);

        expect(next).toHaveBeenCalled();
        expect(res.status).not.toHaveBeenCalled();
      }
    );

    it('should return 403 when role lacks required permission', async () => {
      mockJwtPayload({ role: 'member' });
      const { req, res, next } = createMocks('Bearer valid-token');
      const middleware = requirePermissions({ catalog: ['write'] });

      await middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.stringContaining('insufficient permissions'),
        })
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('normalized admin should have stationManager permissions (catalog:write)', async () => {
      mockJwtPayload({ role: 'admin' });
      const { req, res, next } = createMocks('Bearer valid-token');
      const middleware = requirePermissions({ catalog: ['write'] });

      await middleware(req, res, next);

      expect(next).toHaveBeenCalled();
    });

    it('normalized owner should have stationManager permissions (flowsheet:write)', async () => {
      mockJwtPayload({ role: 'owner' });
      const { req, res, next } = createMocks('Bearer valid-token');
      const middleware = requirePermissions({ flowsheet: ['write'] });

      await middleware(req, res, next);

      expect(next).toHaveBeenCalled();
    });

    /**
     * `album_reviews: ['read']` gates `GET /album-reviews` (ADR 0011), the internal
     * DJ-review surface that serves the archive WITHOUT the public attach's
     * `social_consent = true` filter. These cases run the real middleware
     * against a controlled role claim — the integration tier cannot, because
     * it runs `AUTH_BYPASS=true` and short-circuits to next() at the top of
     * this middleware, long before the permission block.
     */
    it.each(['dj', 'musicDirector', 'stationManager'] as const)(
      '"%s" should be authorized for album_reviews:read (ADR 0011 internal surface)',
      async (role) => {
        mockJwtPayload({ role });
        const { req, res, next } = createMocks('Bearer valid-token');
        const middleware = requirePermissions({ album_reviews: ['read'] });

        await middleware(req, res, next);

        expect(next).toHaveBeenCalled();
        expect(res.status).not.toHaveBeenCalled();
      }
    );

    it('member should be rejected with 403 for album_reviews:read', async () => {
      mockJwtPayload({ role: 'member' });
      const { req, res, next } = createMocks('Bearer valid-token');
      const middleware = requirePermissions({ album_reviews: ['read'] });

      await middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.stringContaining('insufficient permissions'),
        })
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('an anonymous session (no role claim) is rejected with 403 for album_reviews:read', async () => {
      // Anonymous sessions carry no membership, so buildJwtPayload leaves
      // `role` unset — the property that keeps the listener app out of the
      // unfiltered archive.
      mockJwtPayload({ role: undefined });
      const { req, res, next } = createMocks('Bearer valid-token');
      const middleware = requirePermissions({ album_reviews: ['read'] });

      await middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    });
  });

  // Capability option: a route that names a capability admits a caller whose role check fails but whose verified
  // `capabilities` claim holds it. These run the real middleware with a mocked jwtVerify; the integration tier runs
  // under AUTH_BYPASS and never reaches this gate.
  describe('capability option', () => {
    const CAPABILITY = 'archive_admin';
    // flowsheet:manage is held by musicDirector and stationManager only.
    const required: RequiredPermissions = { flowsheet: ['manage'] };
    const ROLES_HOLDING_KEY = ['musicDirector', 'stationManager'];
    const ROLES_THAT_RESOLVE = ['member', 'dj', 'musicDirector', 'stationManager'];

    const roles = ['member', 'dj', 'musicDirector', 'stationManager', undefined, 'wizard'];
    const claims: [string, unknown][] = [
      ['[]', []],
      ["['archive_admin']", [CAPABILITY]],
      ["['editor']", ['editor']],
      ["'archive_admin' (not an array)", CAPABILITY],
      ['[1]', [1]],
      ["['archive_admin', 1]", [CAPABILITY, 1]],
      ['missing', undefined],
    ];
    const options: [string, { capability?: string } | undefined][] = [
      ['no option', undefined],
      ['{ capability: archive_admin }', { capability: CAPABILITY }],
    ];

    const cases = roles.flatMap((role) =>
      claims.flatMap(([claimLabel, claim]) =>
        options.map(([optionLabel, option]) => {
          const byRole = role !== undefined && ROLES_HOLDING_KEY.includes(role);
          const byCapability =
            !byRole &&
            role !== undefined &&
            ROLES_THAT_RESOLVE.includes(role) &&
            option?.capability === CAPABILITY &&
            Array.isArray(claim) &&
            claim.length > 0 &&
            claim.every((c) => typeof c === 'string') &&
            claim.includes(CAPABILITY);
          const refusal =
            role === undefined
              ? 'Forbidden: Missing role in token.'
              : role === 'wizard'
                ? 'Forbidden: Invalid role.'
                : 'Forbidden: insufficient permissions';
          return [String(role), claimLabel, optionLabel, role, claim, option, byRole, byCapability, refusal] as const;
        })
      )
    );

    it.each(cases)('role=%s claim=%s %s', async (_r, _c, _o, role, claim, option, byRole, byCapability, refusal) => {
      mockJwtPayload({ role, capabilities: claim });
      const { req, res, next } = createMocks('Bearer valid-token');
      const middleware = requirePermissions(required, option);

      await middleware(req, res, next);

      if (byRole || byCapability) {
        expect(next).toHaveBeenCalledTimes(1);
        expect(res.status).not.toHaveBeenCalled();
        expect(req.auth?.admittedByCapability).toBe(byCapability ? CAPABILITY : undefined);
      } else {
        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith({ error: refusal });
      }
    });

    it('refuses a banned user holding the capability with the ban response', async () => {
      mockJwtPayload({ role: 'dj', capabilities: [CAPABILITY], banned: true, banReason: 'spam' });
      const { req, res, next } = createMocks('Bearer valid-token');
      const middleware = requirePermissions(required, { capability: CAPABILITY });

      await middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ message: 'Access denied', reason: 'spam' });
      expect(next).not.toHaveBeenCalled();
    });

    it('ignores the option for requirePermissions({}) and does not record a capability', async () => {
      mockJwtPayload({ role: undefined, capabilities: [CAPABILITY] });
      const { req, res, next } = createMocks('Bearer valid-token');
      const middleware = requirePermissions({}, { capability: CAPABILITY });

      await middleware(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(req.auth?.admittedByCapability).toBeUndefined();
    });

    it('does not take admittedByCapability from the token', async () => {
      mockJwtPayload({ role: 'musicDirector', admittedByCapability: CAPABILITY });
      const { req, res, next } = createMocks('Bearer valid-token');
      const middleware = requirePermissions(required, { capability: CAPABILITY });

      await middleware(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(req.auth?.admittedByCapability).toBeUndefined();
    });
  });

  // BS#3858: what a capped (QR) session's token is admitted to. Every station permission is enumerated from the grant
  // data, so a new key that opens above `dj` is covered without an edit here.
  describe('a token carrying roleCeiling', () => {
    const permissions = Object.entries(WXYC_GRANTS.stationManager).flatMap(([resource, actions]) =>
      (actions as readonly string[]).map((action) => {
        const djActions = (WXYC_GRANTS.dj as unknown as Record<string, readonly string[]>)[resource];
        return [`${resource}:${action}`, resource, action, djActions.includes(action)] as const;
      })
    );

    it('has permissions on both sides of the DJ tier to check', () => {
      expect(permissions.map(([, , , djHolds]) => djHolds)).toEqual(expect.arrayContaining([true, false]));
    });

    it.each(permissions)('%s', async (_label, resource, action, djHolds) => {
      mockJwtPayload({ role: 'dj', roleCeiling: 'dj', capabilities: [] });
      const { req, res, next } = createMocks('Bearer valid-token');

      await requirePermissions({ [resource]: [action] })(req, res, next);

      if (djHolds) {
        expect(next).toHaveBeenCalledTimes(1);
      } else {
        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(403);
      }
    });

    // The second layer: a mint path that forgot to empty `capabilities` still admits nobody by capability.
    it.each([
      ['refuses', { roleCeiling: 'dj' }, 403],
      ['refuses, with an empty-string ceiling,', { roleCeiling: '' }, 403],
      ['admits, without roleCeiling,', {}, undefined],
      ['admits, with a null ceiling,', { roleCeiling: null }, undefined],
    ])('%s the same token on a capability route', async (_verb, claim, status) => {
      mockJwtPayload({ role: 'dj', capabilities: ['archive_admin'], ...claim });
      const { req, res, next } = createMocks('Bearer valid-token');
      const middleware = requirePermissions({ flowsheet: ['manage'] }, { capability: 'archive_admin' });

      await middleware(req, res, next);

      expect(jest.mocked(res.status).mock.calls[0]?.[0]).toBe(status);
      expect(next).toHaveBeenCalledTimes(status ? 0 : 1);
      expect(req.auth?.admittedByCapability).toBe(status ? undefined : 'archive_admin');
    });
  });
});
