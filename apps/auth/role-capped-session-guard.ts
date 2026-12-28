/**
 * What a role-capped session may not do (BS#3859). Every QR sign-in carries `auth_session.role_ceiling` (BS#3857),
 * and these routes authorize from the database or change the account, so capping the JWT would not close them.
 * `app.ts` mounts `refuseRoleCappedSession` on `/auth/admin` and `refuseRoleCappedRoutes` on `/auth`, both below the
 * account-audit mounts (a refusal is still recorded) and above every handler they refuse. It mounts
 * `dropLoginPromptCookie` on `/auth` ahead of the audit mounts, which read the session. The route lists and the reason
 * for each are in docs/authentication.md.
 */
import type { NextFunction, Request, Response } from 'express';
import { fromNodeHeaders } from 'better-auth/node';
import { auth } from '@wxyc/authentication';
import { getErrorReporter } from '@wxyc/observability';

const REFUSAL = {
  error: "This QR sign-in can't do that. Confirm it's you with your password or an emailed code.",
  code: 'ROLE_CAPPED_SESSION',
};

/** Where the guard leaves what `auth.api.getSession` answered (`null` for an anonymous caller). */
export const RESOLVED_SESSION_LOCAL = 'resolvedSession';

/** The organization routes that only read. Any other `/organization/` path is refused, including ones added upstream. */
const ORGANIZATION_READS: ReadonlySet<string> = new Set([
  '/organization/check-slug',
  '/organization/get-active-member',
  '/organization/get-active-member-role',
  '/organization/get-full-organization',
  '/organization/get-invitation',
  '/organization/has-permission',
  '/organization/list',
  '/organization/list-invitations',
  '/organization/list-members',
  '/organization/list-user-invitations',
]);

/** Routes that change the email, password, linked accounts or sessions, plus the OIDC authorization step. */
const REFUSED_ROUTES: ReadonlySet<string> = new Set([
  '/account-info',
  '/change-email',
  '/change-password',
  '/delete-user',
  '/delete-user/callback',
  '/email-otp/change-email',
  '/email-otp/request-email-change',
  '/get-access-token',
  '/link-social',
  '/list-accounts',
  '/list-sessions',
  // The ID token and userinfo claims carry the uncapped role, and they are built without the session. The other way
  // into this step, better-auth's resume of a pending authorization, is closed by `dropLoginPromptCookie`.
  '/oauth2/authorize',
  '/refresh-token',
  '/revoke-other-sessions',
  '/revoke-sessions',
  '/unlink-account',
  '/update-session',
]);

/** True whenever the session has a ceiling, whatever it is. */
export function isRoleCappedSession(session: { roleCeiling?: string | null } | null | undefined): boolean {
  return session?.roleCeiling != null;
}

/**
 * 403 for a capped session, by cookie or bearer alike; uncapped sessions and anonymous callers pass through to the
 * route's own checks. Fails closed: 503 when the session cannot be resolved.
 */
export async function refuseRoleCappedSession(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (res.locals[RESOLVED_SESSION_LOCAL] === undefined) {
      res.locals[RESOLVED_SESSION_LOCAL] = await auth.api.getSession({
        headers: fromNodeHeaders(req.headers),
        // No refresh write for a request that may be refused, and no session cookie to trigger the OIDC resume.
        query: { disableRefresh: true },
      });
    }
  } catch (error) {
    console.error('[ROLE CAP] Failed to resolve the session:', error);
    getErrorReporter().captureException(error, { tags: { subsystem: 'role-capped-session-guard' } });
    res.status(503).json({ error: 'Could not check this session. Try again.' });
    return;
  }

  const resolved = res.locals[RESOLVED_SESSION_LOCAL] as { session?: { roleCeiling?: string | null } } | null;
  if (isRoleCappedSession(resolved?.session)) {
    res.status(403).json(REFUSAL);
    return;
  }
  next();
}

/**
 * The path under `/auth` that better-auth will route to. It reads `new URL(...).pathname`, which resolves dot
 * segments (`/x/../admin/set-role`) that Express's mount matching does not.
 */
const routedPath = (req: Request): string =>
  new URL(`http://localhost${req.originalUrl}`).pathname.slice('/auth'.length).replace(/\/+$/, '');

const isRefusedToCappedSessions = (path: string): boolean =>
  path.startsWith('/admin/') ||
  (path.startsWith('/organization/') && !ORGANIZATION_READS.has(path)) ||
  REFUSED_ROUTES.has(path);

/** The signed cookie naming a pending OIDC authorization. better-auth sets and reads it under this name, unprefixed. */
const LOGIN_PROMPT_COOKIE = 'oidc_login_prompt';

/**
 * better-auth's oidc-provider after-hook resumes `/oauth2/authorize` on any endpoint whose response sets the session
 * cookie while the request carries this cookie, which an anonymous caller can obtain and replay. `/get-session`
 * refreshes a QR session's cookie on every call, so the cookie is removed everywhere except the sign-ins, whose new
 * session has no ceiling. Removes every pair of that name, splitting on `;` as better-auth's cookie parsers do.
 *
 * Mount it ahead of every session read, the account-audit mounts included: a read that refreshes with the cookie
 * still present fires the hook, which throws on a server-side call.
 */
export function dropLoginPromptCookie(req: Request, _res: Response, next: NextFunction): void {
  if (req.headers.cookie !== undefined && !routedPath(req).startsWith('/sign-in/')) {
    req.headers.cookie = req.headers.cookie
      .split(';')
      .filter((pair) => pair.split('=')[0].trim() !== LOGIN_PROMPT_COOKIE)
      .join(';')
      .trim();
  }
  next();
}

/** `refuseRoleCappedSession` for the refused routes; every other path passes through. */
export function refuseRoleCappedRoutes(req: Request, res: Response, next: NextFunction): void {
  if (!isRefusedToCappedSessions(routedPath(req))) {
    next();
    return;
  }
  void refuseRoleCappedSession(req, res, next);
}
