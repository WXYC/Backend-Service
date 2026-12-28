import { NextFunction, Request, Response } from 'express';
import { createRemoteJWKSet, decodeJwt, jwtVerify, type JWTPayload } from 'jose';
import { AccessControlStatement, WXYCRole, WXYCRoles, isRoleCeilingSet, normalizeRole } from './auth.roles';
import type { DEVICE_SESSION_ROLE_CEILING } from './device-authorization';

// JWT payload structure expected from better-auth JWT plugin
// When used with organization plugin, tokens include user info and organization role
// Standard JWT fields: 'sub' (user ID), 'email'
// Organization plugin adds: organization context with member role
export type WXYCAuthJwtPayload = JWTPayload & {
  id?: string; // User ID (may be in 'sub' field, better-auth may map it)
  sub?: string; // Standard JWT subject (user ID)
  email: string;
  role?: WXYCRole; // Organization member role (absent for anonymous users)
  banned?: boolean;
  banReason?: string | null;
  capabilities?: string[]; // Per-user grants independent of role (auth_user.capabilities)
  roleCeiling?: typeof DEVICE_SESSION_ROLE_CEILING; // On a capped (QR) session's token: `role` is already clamped and `capabilities` admit nobody
  admittedByCapability?: string; // Set by requirePermissions only when a capability admitted a role that fell short
};

// Lazily initialized on first use so that importing this module from the auth
// service (which only needs the `auth` instance, not `requirePermissions`)
// doesn't throw when BETTER_AUTH_JWKS_URL is absent.
let _jwks: ReturnType<typeof createRemoteJWKSet> | null = null;

function getJWKS() {
  if (!_jwks) {
    const jwksUrl = process.env.BETTER_AUTH_JWKS_URL;
    if (!jwksUrl) {
      throw new Error('BETTER_AUTH_JWKS_URL environment variable is not set.');
    }
    _jwks = createRemoteJWKSet(new URL(jwksUrl));
  }
  return _jwks;
}

/**
 * Extract the token from an `Authorization` header carrying the Bearer scheme.
 *
 * The scheme name is case-insensitive per RFC 6750 §2.1 (`bearer`, `Bearer`,
 * and `BEARER` are equivalent), and one or more whitespace characters may
 * separate the scheme from the token. Returns the trimmed token, or `null`
 * when the header is absent, does not carry the Bearer scheme, or carries the
 * scheme with no token (e.g. a bare `Bearer`).
 *
 * Shared by both the production and AUTH_BYPASS branches of
 * `requirePermissions` so the two parsers cannot drift apart again (BS#1125).
 */
export function parseBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) {
    return null;
  }
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return null;
  }
  const token = match[1].trim();
  return token.length > 0 ? token : null;
}

async function verify(token: string) {
  const issuer = process.env.BETTER_AUTH_ISSUER;
  const audience = process.env.BETTER_AUTH_AUDIENCE;

  if (!issuer || !audience) {
    throw new Error('JWT verification environment variables are not properly set.');
  }

  try {
    const { payload } = await jwtVerify(token, getJWKS(), {
      issuer: issuer,
      audience: audience,
    });

    return payload as WXYCAuthJwtPayload;
  } catch (error) {
    throw new Error(`JWT verification failed: ${error}`, { cause: error });
  }
}

declare module 'express-serve-static-core' {
  interface Request {
    auth?: Awaited<ReturnType<typeof verify>>;
  }
}

export type RequiredPermissions = {
  [K in keyof AccessControlStatement]?: AccessControlStatement[K][number][];
};

export type RequirePermissionsOptions = {
  /** Admit a caller whose role check fails but whose verified `capabilities` claim holds this name. */
  capability?: string;
};

function holdsCapability(payload: WXYCAuthJwtPayload, capability: string): boolean {
  const claim: unknown = payload.capabilities;
  return Array.isArray(claim) && claim.every((c) => typeof c === 'string') && claim.includes(capability);
}

export function requirePermissions(required: RequiredPermissions, options: RequirePermissionsOptions = {}) {
  return async (req: Request, res: Response, next: NextFunction) => {
    // Positive-list gate (BS#1097): bypass requires explicit dev/test NODE_ENV.
    // A negative check (`!== 'production'`) was unsafe — any operator who
    // forgot to set NODE_ENV on EC2 (`.env.example` shipped `AUTH_BYPASS=true`,
    // no Dockerfile pinned NODE_ENV) chained into account takeover via
    // BS#1112/#1115. Keep this safe-by-default.
    if (
      process.env.AUTH_BYPASS === 'true' &&
      (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test')
    ) {
      // In bypass mode, skip JWKS signature verification but still enforce
      // the same request structure as production: require a Bearer token.
      const authHeader = req.headers.authorization;
      if (!authHeader) {
        return res.status(401).json({ error: 'Unauthorized: Missing Authorization header.' });
      }
      const token = parseBearerToken(authHeader);
      if (!token) {
        return res.status(401).json({ error: 'Unauthorized: Missing token in Authorization header.' });
      }
      // Try to decode the JWT so req.auth is populated for controllers.
      // If the token is not a valid JWT (e.g. integration tests pass a raw
      // user ID), fall back to using the token value as the user ID directly.
      try {
        const payload = decodeJwt(token);
        const userId = payload.id || payload.sub;
        if (userId) {
          // Cast mirrors the catch branch below: `email` is required on
          // WXYCAuthJwtPayload but `decodeJwt`'s `JWTPayload` doesn't carry
          // it as a known field. Dep churn (added @sentry/node 2026-05-24
          // BS#1070) tightened type inference enough that the dts build
          // now refuses the implicit spread; the cast makes the existing
          // intent explicit without changing runtime behavior.
          req.auth = { ...payload, id: userId } as WXYCAuthJwtPayload;
          // No capability check runs here, so nothing may claim one admitted it.
          delete req.auth.admittedByCapability;

          // Check if user is banned (BS#1941): this branch skips JWKS
          // signature verification but a JWT-shaped bypass token still
          // carries the same `banned`/`banReason` claims better-auth's JWT
          // plugin spreads onto the payload the production branch verifies
          // below (~line 184). Without this check, AUTH_BYPASS mode (the
          // regime CI's Integration-Tests job runs under) let a banned
          // user's decodable JWT sail straight through to `next()`. Mirrors
          // the production branch's status code and error shape exactly so
          // bypass and prod never diverge on ban enforcement.
          if (req.auth.banned) {
            return res.status(403).json({
              message: 'Access denied',
              reason: req.auth.banReason || 'Account suspended',
            });
          }
        }
      } catch {
        req.auth = { id: token } as WXYCAuthJwtPayload;
      }
      return next();
    }

    // Extract Bearer token from Authorization header
    const authHeader = req.headers.authorization;

    if (!authHeader) {
      return res.status(401).json({ error: 'Unauthorized: Missing Authorization header.' });
    }

    // Parse the Bearer token with the same case-insensitive helper the bypass
    // branch uses (BS#1125), so the two paths cannot diverge on scheme casing
    // or malformed-header handling (RFC 6750 §2.1).
    const token = parseBearerToken(authHeader);

    if (!token) {
      return res.status(401).json({ error: 'Unauthorized: Missing token in Authorization header.' });
    }

    // Verify JWT using JWKS from better-auth service
    let payload: WXYCAuthJwtPayload;
    try {
      payload = await verify(token);
    } catch (error) {
      console.error('JWT verification failed:', error);
      return res.status(401).json({ error: 'Unauthorized: Invalid or expired token.' });
    }

    // Normalize user ID - JWT standard uses 'sub', but better-auth may also include 'id'
    const userId = payload.id || payload.sub;
    if (!userId) {
      return res.status(403).json({ error: 'Forbidden: Missing user ID in token.' });
    }

    // Attach authenticated payload to request (ensure id field is set)
    req.auth = {
      ...payload,
      id: userId,
    };
    // Only the capability path below may set this; never take it from the token.
    delete req.auth.admittedByCapability;

    // Check if user is banned (field is included in JWT payload via ...user spread)
    if (payload.banned) {
      return res.status(403).json({
        message: 'Access denied',
        reason: (payload as any).banReason || 'Account suspended',
      });
    }

    // Role and permission checks only apply when specific permissions are required.
    // requirePermissions({}) means "verify JWT only" — no role needed (e.g. anonymous users).
    const hasPermissions = Object.keys(required).length > 0;

    if (hasPermissions) {
      if (!payload.role) {
        return res.status(403).json({ error: 'Forbidden: Missing role in token.' });
      }

      const normalizedRole = normalizeRole(payload.role);
      if (!normalizedRole) {
        return res.status(403).json({ error: 'Forbidden: Invalid role.' });
      }

      // Update req.auth with normalized role so downstream sees a valid WXYCRole
      req.auth = { ...req.auth, role: normalizedRole };

      const roleImpl = WXYCRoles[normalizedRole];

      const ok = Object.entries(required).every(([resource, actions]) => {
        if (!actions || actions.length === 0) return true;

        const authorize = roleImpl.authorize as (request: RequiredPermissions) => { success: boolean };

        const result = authorize({
          [resource]: actions,
        });

        return result.success;
      });

      if (!ok) {
        // A capped token is never admitted by capability (BS#3858), whatever its claim holds.
        if (
          options.capability &&
          !isRoleCeilingSet(payload.roleCeiling) &&
          holdsCapability(payload, options.capability)
        ) {
          req.auth = { ...req.auth, admittedByCapability: options.capability };
          return next();
        }
        return res.status(403).json({ error: 'Forbidden: insufficient permissions' });
      }
    }

    return next();
  };
}
