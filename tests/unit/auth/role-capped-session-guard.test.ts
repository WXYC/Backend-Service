/**
 * BS#3859: admin, organization management and account-changing routes are refused to a session carrying a
 * `roleCeiling` (every QR sign-in). Drives the guard through a real Express app mounted the way `apps/auth/app.ts`
 * mounts it (the mount order itself is pinned in account-audit-mount-order.test.ts), over `http.request` so a path
 * reaches the server exactly as written, dot segments included.
 */
import { jest } from '@jest/globals';
import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { useSpyReporter } from '../../utils/observability';

const reporter = useSpyReporter();

import { auth } from '../../mocks/authentication.mock';
import {
  dropLoginPromptCookie,
  isRoleCappedSession,
  refuseRoleCappedRoutes,
  refuseRoleCappedSession,
  RESOLVED_SESSION_LOCAL,
} from '../../../apps/auth/role-capped-session-guard';

const REFUSAL = {
  error: "This QR sign-in can't do that. Confirm it's you with your password or an emailed code.",
  code: 'ROLE_CAPPED_SESSION',
};

type Resolved = { user: { id: string }; session: { roleCeiling?: string | null } } | null;

const capped: Resolved = { user: { id: 'u1' }, session: { roleCeiling: 'dj' } };
const uncapped: Resolved = { user: { id: 'u1' }, session: { roleCeiling: null } };

const REFUSED: [string, string][] = [
  ['GET', '/auth/admin/list-users'],
  ['POST', '/auth/admin/impersonate-user'],
  ['POST', '/auth/admin/set-role'],
  ['POST', '/auth/admin/update-user'],
  ['POST', '/auth/admin/set-user-password'],
  ['POST', '/auth/admin/provision-user'],
  ['GET', '/auth/admin/resolve-organization?slug=wxyc'],
  ['POST', '/auth/admin/station-signup/rotate'],
  ['POST', '/auth/organization/update-member-role'],
  ['POST', '/auth/organization/remove-member'],
  ['POST', '/auth/organization/invite-member'],
  ['POST', '/auth/organization/set-active'],
  // A route no list names: organization paths are refused unless they are a known read.
  ['POST', '/auth/organization/a-mutation-added-upstream'],
  ['GET', '/auth/list-sessions'],
  ['POST', '/auth/revoke-sessions'],
  ['POST', '/auth/revoke-other-sessions'],
  ['POST', '/auth/update-session'],
  ['POST', '/auth/email-otp/request-email-change'],
  ['POST', '/auth/email-otp/change-email'],
  ['POST', '/auth/change-password'],
  ['POST', '/auth/change-email'],
  ['POST', '/auth/delete-user'],
  ['GET', '/auth/delete-user/callback?token=t'],
  ['POST', '/auth/link-social'],
  ['POST', '/auth/unlink-account'],
  ['GET', '/auth/list-accounts'],
  ['GET', '/auth/account-info'],
  ['POST', '/auth/get-access-token'],
  ['POST', '/auth/refresh-token'],
  ['GET', '/auth/oauth2/authorize?client_id=c&response_type=code'],
  ['GET', '/auth/list-sessions/'],
  // better-auth routes on `new URL(...).pathname`, which resolves these; Express's own mount matching does not.
  ['POST', '/auth/x/../admin/set-role'],
  ['POST', '/auth/x/%2e%2e/change-email'],
  ['POST', '/auth/organization/list-members/../update-member-role'],
  ['POST', '/auth/x\\..\\change-password'],
];

const OPEN: [string, string][] = [
  ['GET', '/auth/organization/get-active-member'],
  ['GET', '/auth/organization/get-active-member-role'],
  ['GET', '/auth/organization/get-full-organization'],
  ['GET', '/auth/organization/get-invitation'],
  ['POST', '/auth/organization/has-permission'],
  ['GET', '/auth/organization/list'],
  ['GET', '/auth/organization/list-invitations'],
  ['GET', '/auth/organization/list-members?limit=1'],
  ['GET', '/auth/organization/list-user-invitations'],
  ['POST', '/auth/organization/check-slug'],
  ['POST', '/auth/sign-out'],
  ['POST', '/auth/revoke-session'],
  ['POST', '/auth/update-user'],
  ['POST', '/auth/wxyc/update-identity'],
  ['POST', '/auth/sign-in/email'],
  ['POST', '/auth/sign-in/username'],
  ['POST', '/auth/sign-in/email-otp'],
  ['POST', '/auth/email-otp/send-verification-otp'],
  ['GET', '/auth/get-session'],
  ['GET', '/auth/token'],
  ['POST', '/auth/device/approve'],
  ['POST', '/auth/oauth2/token'],
];

describe('isRoleCappedSession', () => {
  it.each([
    ['a dj ceiling', { roleCeiling: 'dj' }, true],
    ['any other ceiling', { roleCeiling: 'member' }, true],
    ['an empty-string ceiling', { roleCeiling: '' }, true],
    ['a null ceiling', { roleCeiling: null }, false],
    ['no ceiling field', {}, false],
    ['no session', null, false],
    ['an undefined session', undefined, false],
  ])('%s → %s', (_label, session, expected) => {
    expect(isRoleCappedSession(session)).toBe(expected);
  });
});

describe('role-capped session guard', () => {
  let server: http.Server;
  let port: number;
  let resolvedAtHandler: unknown;
  let cookieAtHandler: string | undefined;
  const reached = jest.fn();
  const getSession = jest.spyOn(auth.api, 'getSession') as unknown as jest.Mock<(args: unknown) => Promise<Resolved>>;

  beforeAll(async () => {
    const app = express();
    app.use('/auth', dropLoginPromptCookie);
    app.use('/auth/admin', refuseRoleCappedSession);
    app.use('/auth', refuseRoleCappedRoutes);
    app.use((req, res) => {
      reached();
      cookieAtHandler = req.headers.cookie;
      resolvedAtHandler = res.locals[RESOLVED_SESSION_LOCAL];
      res.status(200).json({ reached: true });
    });
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    getSession.mockRestore();
  });

  beforeEach(() => {
    reached.mockClear();
    getSession.mockReset();
    resolvedAtHandler = undefined;
    cookieAtHandler = undefined;
  });

  const send = (method: string, path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
      });
      req.on('error', reject);
      req.end();
    });

  it.each(REFUSED)('refuses a capped session on %s %s', async (method, path) => {
    getSession.mockResolvedValue(capped);

    const res = await send(method, path);

    expect(res).toEqual({ status: 403, body: REFUSAL });
    expect(reached).not.toHaveBeenCalled();
  });

  it.each(OPEN)('leaves %s %s open to a capped session', async (method, path) => {
    getSession.mockResolvedValue(capped);

    expect((await send(method, path)).status).toBe(200);
  });

  it.each([
    ['an uncapped session', uncapped],
    ['an anonymous caller', null],
  ])('passes %s straight through on every refused path', async (_label, resolved) => {
    getSession.mockResolvedValue(resolved);

    for (const [method, path] of REFUSED) {
      expect([path, (await send(method, path)).status]).toEqual([path, 200]);
    }
  });

  it('resolves the caller from the request headers, so cookie and bearer are alike', async () => {
    getSession.mockResolvedValue(capped);

    await send('GET', '/auth/list-sessions', { authorization: 'Bearer abc', cookie: 'better-auth.session_token=x' });

    expect(getSession).toHaveBeenCalledWith({
      headers: expect.objectContaining({ authorization: 'Bearer abc', cookie: 'better-auth.session_token=x' }),
      // A request that is about to be refused must not write a session refresh first.
      query: { disableRefresh: true },
    });
  });

  it('resolves the session once per request and leaves it in res.locals for later handlers', async () => {
    getSession.mockResolvedValue(uncapped);

    await send('POST', '/auth/admin/provision-user');

    expect(getSession).toHaveBeenCalledTimes(1);
    expect(resolvedAtHandler).toEqual(uncapped);
  });

  it.each([
    ['POST', '/auth/admin/set-role'],
    ['POST', '/auth/organization/update-member-role'],
    ['GET', '/auth/list-sessions'],
  ])('answers 503 and does not continue when getSession throws on %s %s', async (method, path) => {
    const failure = new Error('database down');
    getSession.mockRejectedValue(failure);
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    const res = await send(method, path);
    consoleError.mockRestore();

    expect(res.status).toBe(503);
    expect(reached).not.toHaveBeenCalled();
    expect(reporter.captureException).toHaveBeenCalledWith(failure, {
      tags: { subsystem: 'role-capped-session-guard' },
    });
  });

  // better-auth's OIDC after-hook resumes /oauth2/authorize from this cookie on any response that sets the
  // session cookie, so it only survives on the sign-ins, which create a new, uncapped session.
  it.each([
    ['the only pair', 'oidc_login_prompt=%7B%7D.sig%3D', ''],
    ['the first pair', 'oidc_login_prompt=x; a=1', 'a=1'],
    ['a middle pair', 'a=1; oidc_login_prompt=x; b=2', 'a=1; b=2'],
    ['a repeated, padded name', 'a=1;  oidc_login_prompt =x;oidc_login_prompt=y', 'a=1'],
    ['a pair after a valueless one', 'junk; oidc_login_prompt=x', 'junk'],
    [
      'only look-alikes',
      'oidc_consent_prompt=c; xoidc_login_prompt=1; a=oidc_login_prompt',
      'oidc_consent_prompt=c; xoidc_login_prompt=1; a=oidc_login_prompt',
    ],
  ])('drops the login-prompt cookie: %s', async (_label, cookie, expected) => {
    await send('GET', '/auth/get-session', { cookie });

    expect(cookieAtHandler).toBe(expected);
    expect(getSession).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', '/auth/get-session'],
    ['POST', '/auth/device/token'],
    ['GET', '/auth/sign-in'],
    ['GET', '/auth/sign-in/../get-session'],
  ])('drops it on %s %s', async (method, path) => {
    await send(method, path, { cookie: 'a=1; oidc_login_prompt=x' });

    expect(cookieAtHandler).toBe('a=1');
  });

  it.each(['/auth/sign-in/email', '/auth/sign-in/username', '/auth/sign-in/email-otp'])(
    'keeps it on %s, where the sign-in resumes the authorization',
    async (path) => {
      await send('POST', path, { cookie: 'a=1; oidc_login_prompt=x' });

      expect(cookieAtHandler).toBe('a=1; oidc_login_prompt=x');
    }
  );

  it('does not resolve a session on an open route', async () => {
    await send('POST', '/auth/sign-in/email');

    expect(getSession).not.toHaveBeenCalled();
  });
});
