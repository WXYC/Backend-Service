import { Request, Response, NextFunction } from 'express';

/**
 * Minimal mock for @wxyc/authentication workspace package.
 * Tests that need auth should provide their own jest.mock() factory.
 */
export const auth = {
  api: {
    getSession: () => Promise.resolve(null),
  },
};

export function requirePermissions(_required: Record<string, string[]>, _options?: { capability?: string }) {
  return (req: Request, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      return res.status(401).json({ error: 'Unauthorized: Missing Authorization header.' });
    }
    return next();
  };
}

// Real implementation, not a stub: `resolveCorsOrigin` is pure env parsing
// with no auth/database dependencies, so consumers under unit test get the
// production behavior (BS#1107).
export {
  PUBLIC_READ_CORS_ROUTES,
  isPublicReadGrant,
  resolveCorsOrigin,
  resolvePublicCorsOrigins,
} from '../../shared/authentication/src/cors-origin';

// Real implementation for the same reason as `resolveCorsOrigin` above:
// `parseBearerToken` is pure string parsing with no auth/database dependency,
// and a stub here would let the rate-limit key generator's bearer arm pass
// tests against behavior the production parser doesn't have.
export { parseBearerToken } from '../../shared/authentication/src/auth.middleware';
export type { CorsModeRequest, ResolvedCorsOrigin } from '../../shared/authentication/src/cors-origin';

// Real implementation, same BS#1107 convention: `deriveStationSignupIpHash`
// is pure (env + crypto only, no DB import — that's the whole point of its
// extraction to signup-ip-hash.ts in BS#2537), and the account-audit
// middleware's fail-closed-to-NULL behavior on a missing/invalid key is
// production behavior the unit suite must exercise, not a stub's guess at it.
export { deriveStationSignupIpHash } from '../../shared/authentication/src/signup-ip-hash';

// Real implementation, same convention: `isBanInForce` is a pure predicate with no auth/database dependency.
export { isBanInForce } from '../../shared/authentication/src/ban-in-force';

// Real implementation, same convention: `roleGrants` reads the one grant matrix in `auth.roles.ts`, and a stub would
// let the flowsheet row-write gate's `canManageFlowsheet` pass tests against a matrix production does not have.
export { roleGrants } from '../../shared/authentication/src/auth.roles';

// Real implementation, same convention: `clampRoleToCeiling` is pure role ranking with no auth/database dependency.
export { clampRoleToCeiling } from '../../shared/authentication/src/auth.roles';

// Real implementation, same convention: `capAccountAtCeiling` is the pure shape built on `clampRoleToCeiling`.
export { capAccountAtCeiling } from '../../shared/authentication/src/auth.roles';

// Real implementation, same convention: "is this session capped?" is a pure null check.
export { isRoleCappedSession } from '../../shared/authentication/src/auth.roles';

// The real value: a constant the capped readers clamp to.
export { DEVICE_SESSION_ROLE_CEILING } from '../../shared/authentication/src/device-authorization';

// Real implementation: the turn context is a bare AsyncLocalStorage that `holdTurnAcross` runs the handler inside.
export {
  capabilityTurn,
  heldCapabilityTurnSubject,
  heldStationManagerTurn,
} from '../../shared/authentication/src/capability-turn';
