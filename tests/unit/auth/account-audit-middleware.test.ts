/**
 * Unit tests for apps/auth/account-audit-middleware.ts (BS#2537, parent epic
 * #2534): the coverage-rule matrix (non-GET logged, GET skipped unless
 * included, OPTIONS/HEAD always skipped), the unknown-admin-path gate (M2),
 * actor + impersonator resolution, subject extraction (asserting the
 * submitted email never lands in the recorded event), error_code capture
 * for a better-auth-shaped string body, a Uint8Array chunk in the real
 * better-call shape, and an Express typed-error body, the public-mount 2xx
 * subject gate, the finish/close write-once guard, and the M1
 * close-without-finish guard.
 *
 * Admin-prefix requests are built in the Express-real, mount-stripped shape
 * (`mockAdminReq`) — that shape is exactly what let the HIGH 1
 * mount-path-stripping bug (code review BS#2537 PR #2545) ship pinned by
 * fictions in the original suite.
 *
 * Item 17 (simplify pass, code review BS#2537 PR #2545 follow-up): three
 * local helpers — `start` (invoke a middleware, flush), `settle` (trigger
 * 'finish', flush), `expectAudited` (assert the recorded row) — collapse
 * the repeated drive/assert sequences below. Tests that interleave
 * `res.statusCode`/body writes between starting and settling keep manual
 * driving (`res.triggerFinish()`/`res.triggerClose()` called directly),
 * since those two steps can't be collapsed without losing the interleave.
 *
 * `flatMountAuditMiddleware` is no longer exported (item 7: the ~20
 * per-mount Express layers collapsed into the two `mountPublicAccountAudit`/
 * `mountAuthenticatedAccountAudit` dispatch layers) — flat-mount behavior is
 * exercised through those two exports via `captureMount`, which fakes just
 * enough of an Express `app` to capture the ONE middleware function each
 * one registers.
 */
import { jest } from '@jest/globals';
import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { toNodeHandler } from 'better-call/node';
import type { Express, NextFunction, Request, Response } from 'express';

import { useSpyReporter } from '../../utils/observability';

const reporter = useSpyReporter();

import { auth } from '../../mocks/authentication.mock';
import { db, recordAccountAuditEvent } from '../../mocks/database.mock';
import {
  adminPrefixAuditMiddleware,
  holdTurnAcross,
  mountAuthenticatedAccountAudit,
  mountPublicAccountAudit,
} from '../../../apps/auth/account-audit-middleware';
import { ADMIN_ACTIONS, FLAT_MOUNTS, type AdminAction, type FlatMount } from '../../../apps/auth/audit-coverage';
// `drizzle-orm` is auto-mocked repo-wide (`tests/__mocks__/drizzle-orm.ts`,
// a node_modules manual mock — applies without an explicit jest.mock()
// call). Its `eq` returns the plain `{ eq: [left, right] }` shape, not a
// real drizzle SQL fragment, so `tests/utils/render-sql.ts` (which renders
// real `sql`-tagged fragments) doesn't recognize it — inspect `eq`'s own
// mock calls directly instead.
import { eq } from 'drizzle-orm';

type Middleware = (req: Request, res: Response, next: NextFunction) => void;

// tests/tsconfig.json runs with strict: false, so .find() types as T (not
// T | undefined) here and a `!` non-null assertion reads as unnecessary to
// @typescript-eslint/no-unnecessary-type-assertion (error-severity under
// tests/**). A throwing helper avoids the assertion entirely.
function mustFindMount(action: string): FlatMount {
  const mount = FLAT_MOUNTS.find((m) => m.action === action);
  if (!mount) throw new Error(`no FLAT_MOUNTS entry for ${action}`);
  return mount;
}

const forgetPasswordMount = mustFindMount('forget-password');
const updateUserMount = mustFindMount('update-user');
const orgCreateMount = mustFindMount('organization.create');
const deleteUserMount = mustFindMount('delete-user');
// BS#2547 (M5 re-decision, parent epic #2534): the three OTP-based
// password-reset arms, newly moved from ALLOWLIST to FLAT_MOUNTS' public
// partition — reuse the existing email-lookup machinery unchanged.
const emailOtpRequestPasswordResetMount = mustFindMount('email-otp.request-password-reset');
const emailOtpResetPasswordMount = mustFindMount('email-otp.reset-password');
const forgetPasswordEmailOtpMount = mustFindMount('forget-password.email-otp');
// BS#2551 (Option A): a body-discriminated mount has no static `.action`, so
// it can't go through `mustFindMount` — found by path instead.
function mustFindMountByPath(path: string): FlatMount {
  const mount = FLAT_MOUNTS.find((m) => m.path === path);
  if (!mount) throw new Error(`no FLAT_MOUNTS entry for ${path}`);
  return mount;
}
const sendVerificationOtpMount = mustFindMountByPath('/email-otp/send-verification-otp');
// BS#2553: the two response-body-resolved organization mounts, plus
// invite-member's move to the existing email-lookup strategy.
const orgUpdateMemberRoleMount = mustFindMount('organization.update-member-role');
const orgRemoveMemberMount = mustFindMount('organization.remove-member');
const orgInviteMemberMount = mustFindMount('organization.invite-member');

/**
 * Captures the ONE middleware function a `mountPublicAccountAudit`/
 * `mountAuthenticatedAccountAudit` call registers via `app.use('/auth', ...)`.
 * L2 (code review BS#2537 PR #2545, second round): also captures the PATH
 * argument, so tests can pin that both dispatch layers register at '/auth'
 * rather than assuming it.
 */
function captureMount(mountFn: (app: Express) => void): { middleware: Middleware; path: string } {
  let middleware: Middleware | undefined;
  let path: string | undefined;
  const fakeApp = {
    use: (usePath: string, mw: Middleware) => {
      path = usePath;
      middleware = mw;
    },
  } as unknown as Express;
  mountFn(fakeApp);
  if (!middleware || path === undefined) throw new Error('mount function never called app.use');
  return { middleware, path };
}

const publicMount = captureMount(mountPublicAccountAudit);
const authenticatedMount = captureMount(mountAuthenticatedAccountAudit);
const dispatchPublic = publicMount.middleware;
const dispatchAuthenticated = authenticatedMount.middleware;

function mockReq(overrides: Partial<Request> = {}): Request {
  return { method: 'POST', path: '/', headers: {}, body: {}, ...overrides } as Request;
}

/**
 * Express 5 strips the mount path under `app.use('/auth/admin', mw)`: a
 * request to /auth/admin/set-role arrives at the middleware with
 * req.path === '/set-role' and req.baseUrl === '/auth/admin', NOT
 * req.path === '/admin/set-role'. Every admin-prefix test below builds
 * requests in that real shape.
 */
function mockAdminReq(overrides: Partial<Request> = {}): Request {
  return mockReq({ baseUrl: '/auth/admin', path: '/unban-user', ...overrides });
}

type MockRes = Response & { triggerFinish: () => void; triggerClose: () => void };

function mockRes(): MockRes {
  const listeners: Record<string, Array<() => void>> = {};
  const res = {
    statusCode: 200,
    // M1: Node's real res.writableFinished starts false and becomes true
    // immediately before 'finish' is emitted — never on a bare 'close'.
    writableFinished: false,
    write: jest.fn(() => true),
    end: jest.fn(() => res),
    on: jest.fn((event: string, cb: () => void) => {
      (listeners[event] ??= []).push(cb);
      return res;
    }),
  } as unknown as MockRes;
  res.triggerFinish = () => {
    (res as unknown as { writableFinished: boolean }).writableFinished = true;
    listeners['finish']?.forEach((cb) => cb());
  };
  res.triggerClose = () => listeners['close']?.forEach((cb) => cb());
  return res;
}

const flush = () => new Promise((r) => setImmediate(r));

/** Invoke `mw` against `req`, flush, and return `{ res, next }` for further driving. */
async function start(mw: Middleware, req: Request): Promise<{ res: MockRes; next: jest.Mock }> {
  const res = mockRes();
  const next = jest.fn();
  mw(req, res, next as NextFunction);
  await flush();
  return { res, next };
}

/** Trigger 'finish' and flush — the common no-interleaved-write case. */
async function settle(res: MockRes): Promise<void> {
  res.triggerFinish();
  await flush();
}

function expectAudited(fields: Record<string, unknown>): void {
  expect(recordAccountAuditEvent).toHaveBeenCalledWith(expect.objectContaining(fields), expect.anything());
}

beforeEach(() => {
  reporter.captureException.mockClear();
  auth.api.getSession = () => Promise.resolve(null);
});

describe('coverage-rule matrix', () => {
  it('logs a non-GET request under the admin prefix', async () => {
    const { res } = await start(adminPrefixAuditMiddleware(), mockAdminReq({ method: 'POST', path: '/unban-user' }));
    await settle(res);
    expectAudited({ action: 'admin.unban-user' });
  });

  it('skips a GET request under the admin prefix that is not in the include list', async () => {
    // /impersonate-user is a known admin action (so this exercises the
    // GET-include gate specifically, not the unknown-path gate below).
    const { res } = await start(
      adminPrefixAuditMiddleware(),
      mockAdminReq({ method: 'GET', path: '/impersonate-user' })
    );
    await settle(res);
    expect(recordAccountAuditEvent).not.toHaveBeenCalled();
  });

  it('logs a GET request under the admin prefix that IS in the include list', async () => {
    const { res } = await start(adminPrefixAuditMiddleware(), mockAdminReq({ method: 'GET', path: '/get-user' }));
    await settle(res);
    expectAudited({ action: 'admin.get-user' });
  });

  it.each(['OPTIONS', 'HEAD'])('never logs %s regardless of path', async (method) => {
    const { res, next } = await start(adminPrefixAuditMiddleware(), mockAdminReq({ method, path: '/unban-user' }));
    expect(next).toHaveBeenCalled();
    await settle(res);
    expect(recordAccountAuditEvent).not.toHaveBeenCalled();
  });
});

describe('unknown admin path (M2, code review BS#2537 PR #2545)', () => {
  it('skips any request to a path outside the known admin action set, without calling getSession', async () => {
    const getSessionSpy = jest.fn(() => Promise.resolve(null));
    auth.api.getSession = getSessionSpy as never;
    const { res, next } = await start(
      adminPrefixAuditMiddleware(),
      mockAdminReq({ method: 'POST', path: '/not-a-real-admin-action' })
    );
    expect(next).toHaveBeenCalled();
    await settle(res);
    expect(getSessionSpy).not.toHaveBeenCalled();
    expect(recordAccountAuditEvent).not.toHaveBeenCalled();
  });

  it('skips an unknown GET admin path too (both gates agree)', async () => {
    const { res } = await start(
      adminPrefixAuditMiddleware(),
      mockAdminReq({ method: 'GET', path: '/not-a-real-admin-action' })
    );
    await settle(res);
    expect(recordAccountAuditEvent).not.toHaveBeenCalled();
  });
});

describe('actor + impersonator resolution', () => {
  it('resolves the session user as actor on an authenticated mount', async () => {
    auth.api.getSession = () =>
      Promise.resolve({ user: { id: 'manager-1' }, session: { impersonatedBy: null } } as never);
    const { res } = await start(dispatchAuthenticated, mockReq({ path: orgCreateMount.path, body: {} }));
    await settle(res);
    expectAudited({ actorUserId: 'manager-1' });
  });

  // BS#3859: an audit read must not write a session refresh, since the request may be refused below it.
  it.each([
    ['a flat mount', dispatchAuthenticated, () => mockReq({ path: orgCreateMount.path, body: {} })],
    ['the admin prefix', adminPrefixAuditMiddleware(), () => mockAdminReq({ path: '/unban-user', body: {} })],
  ])('reads the session without refreshing it on %s', async (_label, mw, request) => {
    const getSessionSpy = jest.fn(() => Promise.resolve(null));
    auth.api.getSession = getSessionSpy as never;

    await start(mw, request());

    expect(getSessionSpy).toHaveBeenCalledWith({ headers: expect.anything(), query: { disableRefresh: true } });
  });

  it('attributes an impersonated action to the real manager via impersonatorUserId', async () => {
    auth.api.getSession = () =>
      Promise.resolve({ user: { id: 'dj-being-impersonated' }, session: { impersonatedBy: 'manager-1' } } as never);
    const { res } = await start(adminPrefixAuditMiddleware(), mockAdminReq({ path: '/unban-user', body: {} }));
    await settle(res);
    expectAudited({ actorUserId: 'dj-being-impersonated', impersonatorUserId: 'manager-1' });
  });

  it('leaves actor NULL on a public mount, without calling getSession', async () => {
    const getSessionSpy = jest.fn(() => Promise.resolve(null));
    auth.api.getSession = getSessionSpy as never;
    const { res } = await start(dispatchPublic, mockReq({ path: '/reset-password', body: {} }));
    await settle(res);
    expect(getSessionSpy).not.toHaveBeenCalled();
    expectAudited({ actorUserId: null });
  });
});

describe('subject extraction', () => {
  it('resolves forget-password subject from email via DB, and never persists the email', async () => {
    db._chain.limit.mockResolvedValueOnce([{ id: 'resolved-user-1' }]);
    const { res } = await start(
      dispatchPublic,
      mockReq({ path: forgetPasswordMount.path, body: { email: 'dj@wxyc.org' } })
    );
    await settle(res);
    const call = recordAccountAuditEvent.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(call.subjectUserId).toBe('resolved-user-1');
    expect(JSON.stringify(call)).not.toContain('dj@wxyc.org');
  });

  it('does not resolve forget-password subject on a non-2xx outcome (429-visibility DoS-amplifier guard)', async () => {
    const { res } = await start(
      dispatchPublic,
      mockReq({ path: forgetPasswordMount.path, body: { email: 'dj@wxyc.org' } })
    );
    res.statusCode = 429;
    await settle(res);
    expect(db._chain.limit).not.toHaveBeenCalled();
    expectAudited({ subjectUserId: null, outcome: 429 });
  });

  // M1 (code review BS#2547): better-auth lowercases the email in every
  // handler AND again in findUserByEmail, and stores it lowercase at create
  // time — but the OTP arms' request schemas are plain z.string() (not
  // z.email()), so a mixed-case submission reaches this middleware
  // unchanged. Before the fix, `eq(user.email, email)` on the raw value
  // would miss the lowercase-stored row: a mixed-case reset still succeeds
  // (200, better-auth normalizes internally) while the audit row records
  // subject_user_id NULL — a fully anonymous row for a successful
  // credential change on a PUBLIC mount where actor is also never resolved.
  // Exercised on forget-password (not just the new OTP arms) because the
  // fix lives in the one shared `resolveUserIdByEmail` helper every
  // email-lookup mount calls.
  it('lowercases and trims the submitted email before the lookup, so a mixed-case submission still resolves a subject', async () => {
    db._chain.limit.mockResolvedValueOnce([{ id: 'resolved-user-1' }]);
    const { res } = await start(
      dispatchPublic,
      mockReq({ path: forgetPasswordMount.path, body: { email: '  DJ@WXYC.org  ' } })
    );
    await settle(res);
    // `eq` is the mocked drizzle-orm import — its last call's args are
    // exactly what `resolveUserIdByEmail` passed to `eq(user.email, ...)`.
    expect(eq).toHaveBeenLastCalledWith('user.email', 'dj@wxyc.org');
    const call = recordAccountAuditEvent.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(call.subjectUserId).toBe('resolved-user-1');
  });

  it('extracts a generic body.userId on an admin-prefix mount', async () => {
    auth.api.getSession = () => Promise.resolve({ user: { id: 'manager-1' }, session: {} } as never);
    const { res } = await start(
      adminPrefixAuditMiddleware(),
      mockAdminReq({ path: '/ban-user', body: { userId: 'target-1' } })
    );
    await settle(res);
    expectAudited({ subjectUserId: 'target-1' });
  });

  it('rejects an implausible body.userId (L3: email-shaped or oversized values never reach subject_user_id)', async () => {
    auth.api.getSession = () => Promise.resolve({ user: { id: 'manager-1' }, session: {} } as never);
    const { res } = await start(
      adminPrefixAuditMiddleware(),
      mockAdminReq({ path: '/ban-user', body: { userId: 'spoofed@wxyc.org' } })
    );
    await settle(res);
    expectAudited({ subjectUserId: null });
  });

  it('echoes the resolved actor as subject on a self-service mount', async () => {
    auth.api.getSession = () => Promise.resolve({ user: { id: 'self-1' }, session: {} } as never);
    const { res } = await start(dispatchAuthenticated, mockReq({ path: updateUserMount.path, body: {} }));
    await settle(res);
    expectAudited({ actorUserId: 'self-1', subjectUserId: 'self-1' });
  });

  // BS#2547 (M5 re-decision, parent epic #2534): the three OTP-based
  // password-reset arms reuse email-lookup unchanged — one mount-level test
  // per entry is sufficient since the strategy itself is already exercised
  // above via forget-password. Each asserts the recorded action slug, a
  // resolved subject from the DB lookup, and that the submitted email never
  // reaches any recorded field (AC#3).
  //
  // L3 (code review BS#2547): the request path is a HARD-CODED literal, not
  // `mount.path` — that field is the exact same one the dispatcher's Map is
  // keyed on, so driving the request off it would pass for ANY value,
  // including an un-stripped `/auth/...` (the H1 mount-path-stripping
  // failure shape this file's admin-side tests already guard against by
  // hard-coding `'/set-role'` rather than deriving it). `getMount` is still
  // used for the recorded `action` assertion, which is a distinct check —
  // did dispatching at this literal path record the action the table says
  // it should.
  const OTP_PASSWORD_RESET_MOUNTS: ReadonlyArray<[label: string, path: string, getMount: () => FlatMount]> = [
    ['email-otp/request-password-reset', '/email-otp/request-password-reset', () => emailOtpRequestPasswordResetMount],
    ['email-otp/reset-password', '/email-otp/reset-password', () => emailOtpResetPasswordMount],
    ['forget-password/email-otp', '/forget-password/email-otp', () => forgetPasswordEmailOtpMount],
  ];

  it.each(OTP_PASSWORD_RESET_MOUNTS)(
    'resolves %s subject from email via DB, and never persists the email',
    async (_label, path, getMount) => {
      const mount = getMount();
      db._chain.limit.mockResolvedValueOnce([{ id: 'resolved-user-1' }]);
      const { res } = await start(dispatchPublic, mockReq({ path, body: { email: 'dj@wxyc.org' } }));
      await settle(res);
      const call = recordAccountAuditEvent.mock.calls.at(-1)?.[0] as Record<string, unknown>;
      expect(call.action).toBe(mount.action);
      expect(call.subjectUserId).toBe('resolved-user-1');
      expect(JSON.stringify(call)).not.toContain('dj@wxyc.org');
    }
  );

  it.each(OTP_PASSWORD_RESET_MOUNTS)(
    'does not resolve %s subject on a non-2xx outcome (429-visibility DoS-amplifier guard)',
    async (_label, path, getMount) => {
      const mount = getMount();
      const { res } = await start(dispatchPublic, mockReq({ path, body: { email: 'dj@wxyc.org' } }));
      res.statusCode = 429;
      await settle(res);
      expect(db._chain.limit).not.toHaveBeenCalled();
      expectAudited({ action: mount.action, subjectUserId: null, outcome: 429 });
    }
  );
});

// BS#2553 (extended by M1, code review PR #2596): four of these five routes
// resolve their subject from the operation's own 2xx response body via the
// 'response-user-id' strategy (admin/create-user, admin/provision-user,
// organization/remove-member, organization/update-member-role). For the
// three better-auth plugin routes among them that's because the res.locals
// subject-hint seam from STATION_SIGNUP_ACTOR_LOCAL never reaches a
// better-auth plugin route at all (see account-audit-middleware.ts's header
// comment for the empirical finding); admin/provision-user (M1) is a
// hand-written route that reaches its own `res` just fine, but has no
// `userId` in its request body to extract either, so it reuses the same
// machinery. The fifth (invite-member) uses the pre-existing 'email-lookup'
// strategy instead. Every test here asserts BOTH a resolved subjectUserId
// AND that the raw identifier submitted in the request (a member id or an
// email) never appears anywhere in the recorded event — the hazard this
// ticket exists to close.
describe('response-body subject strategy (BS#2553)', () => {
  it('resolves admin/create-user subject from the 2xx response body, never the submitted email', async () => {
    auth.api.getSession = () => Promise.resolve({ user: { id: 'manager-1' }, session: {} } as never);
    const { res } = await start(
      adminPrefixAuditMiddleware(),
      mockAdminReq({ path: '/create-user', body: { email: 'newdj@wxyc.org', password: 'x', name: 'New DJ' } })
    );
    res.end(JSON.stringify({ user: { id: 'new-user-1', email: 'newdj@wxyc.org' } }));
    await settle(res);
    const call = recordAccountAuditEvent.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(call.action).toBe('admin.create-user');
    expect(call.subjectUserId).toBe('new-user-1');
    expect(JSON.stringify(call)).not.toContain('newdj@wxyc.org');
  });

  // M1 (code review PR #2596): /admin/provision-user is the route dj-site's
  // admin pages actually call to create a DJ — /admin/create-user above is
  // the better-auth plugin route, which no WXYC client calls. Before this
  // fix, provision-user had no `subject` declared (defaulting to
  // 'body-user-id'), and provisionUser()'s request body carries no `userId`
  // field to extract, so every real provisioning wrote subjectUserId: null.
  // Same 2xx response shape as create-user (`{ user: { id, ... }, ... }`),
  // confirmed against provision-user.ts:73-81's ProvisionUserResult type.
  it('resolves admin/provision-user subject from the 2xx response body, never the submitted email', async () => {
    auth.api.getSession = () => Promise.resolve({ user: { id: 'manager-1' }, session: {} } as never);
    const { res } = await start(
      adminPrefixAuditMiddleware(),
      mockAdminReq({
        path: '/provision-user',
        body: { email: 'newdj@wxyc.org', username: 'newdj', organizationSlug: 'wxyc', role: 'dj' },
      })
    );
    res.end(
      JSON.stringify({
        user: { id: 'new-user-2', email: 'newdj@wxyc.org' },
        member: { id: 'member-3', organizationId: 'org-1', role: 'dj' },
        emailSent: true,
      })
    );
    await settle(res);
    const call = recordAccountAuditEvent.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(call.action).toBe('admin.provision-user');
    expect(call.subjectUserId).toBe('new-user-2');
    expect(JSON.stringify(call)).not.toContain('newdj@wxyc.org');
  });

  // L1 (code review PR #2596): a >4KB 2xx body used to truncate mid-JSON
  // under the shared 4KB capture cap (sized for a tiny better-auth error
  // payload, not a whole user row) — JSON.parse threw, and subjectUserId
  // came back null, reintroducing the exact defect this PR fixes. This
  // fixture's `image` field alone is ~5KB, wider than the old cap but well
  // under the new captureBodyOn2xx-specific one.
  it('resolves the subject from a 2xx body wider than the old 4KB cap', async () => {
    auth.api.getSession = () => Promise.resolve({ user: { id: 'manager-1' }, session: {} } as never);
    const { res } = await start(
      adminPrefixAuditMiddleware(),
      mockAdminReq({ path: '/create-user', body: { email: 'newdj@wxyc.org', password: 'x', name: 'New DJ' } })
    );
    res.end(JSON.stringify({ user: { id: 'new-user-3', email: 'newdj@wxyc.org', image: 'x'.repeat(5000) } }));
    await settle(res);
    const call = recordAccountAuditEvent.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(call.subjectUserId).toBe('new-user-3');
  });

  // M5 (code review PR #2596, mutation-proven): the reviewer changed
  // subjectFromResponseBody's guard to `return typeof cur === 'string' ? cur
  // : null` — dropping isPlausibleUserId entirely — and the suite still
  // passed 455/455, because the create-user fixture's id ('new-user-1')
  // never exercises the '@' rejection (the email sits at a different path,
  // user.email, that the walk never visits). This test drives an id field
  // that IS email-shaped, so the guard has something to reject.
  it('rejects an email-shaped id in the response body (L3-style guard, response-body walk)', async () => {
    auth.api.getSession = () => Promise.resolve({ user: { id: 'manager-1' }, session: {} } as never);
    const { res } = await start(
      adminPrefixAuditMiddleware(),
      mockAdminReq({ path: '/create-user', body: { email: 'newdj@wxyc.org', password: 'x', name: 'New DJ' } })
    );
    res.end(JSON.stringify({ user: { id: 'attacker@evil.com' } }));
    await settle(res);
    const call = recordAccountAuditEvent.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(call.action).toBe('admin.create-user');
    expect(call.subjectUserId).toBeNull();
  });

  it('resolves organization/update-member-role subject from the bare member object, never the raw memberId', async () => {
    auth.api.getSession = () => Promise.resolve({ user: { id: 'manager-1' }, session: {} } as never);
    const { res } = await start(
      dispatchAuthenticated,
      mockReq({ path: orgUpdateMemberRoleMount.path, body: { memberId: 'member-1', role: 'dj' } })
    );
    res.end(JSON.stringify({ id: 'member-1', userId: 'target-user-1', organizationId: 'org-1', role: 'dj' }));
    await settle(res);
    const call = recordAccountAuditEvent.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(call.action).toBe('organization.update-member-role');
    expect(call.subjectUserId).toBe('target-user-1');
  });

  it('resolves organization/remove-member subject from the nested member.userId, never the raw memberIdOrEmail', async () => {
    auth.api.getSession = () => Promise.resolve({ user: { id: 'manager-1' }, session: {} } as never);
    const { res } = await start(
      dispatchAuthenticated,
      mockReq({ path: orgRemoveMemberMount.path, body: { memberIdOrEmail: 'exdj@wxyc.org' } })
    );
    res.end(
      JSON.stringify({ member: { id: 'member-2', userId: 'target-user-2', organizationId: 'org-1', role: 'dj' } })
    );
    await settle(res);
    const call = recordAccountAuditEvent.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(call.action).toBe('organization.remove-member');
    expect(call.subjectUserId).toBe('target-user-2');
    expect(JSON.stringify(call)).not.toContain('exdj@wxyc.org');
  });

  it('resolves organization/invite-member subject via the existing email-lookup strategy, never the raw email', async () => {
    auth.api.getSession = () => Promise.resolve({ user: { id: 'manager-1' }, session: {} } as never);
    db._chain.limit.mockResolvedValueOnce([{ id: 'existing-user-1' }]);
    const { res } = await start(
      dispatchAuthenticated,
      mockReq({ path: orgInviteMemberMount.path, body: { email: 'returning-dj@wxyc.org', role: 'dj' } })
    );
    await settle(res);
    const call = recordAccountAuditEvent.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(call.action).toBe('organization.invite-member');
    expect(call.subjectUserId).toBe('existing-user-1');
    expect(JSON.stringify(call)).not.toContain('returning-dj@wxyc.org');
  });

  // M2 (code review PR #2596): organization/invite-member is resolveActor:
  // true (this dispatcher's getSession read always runs) AND email-lookup
  // (this middleware's own DB read), but reaching this dispatcher never
  // means the caller is actually authenticated — there is no auth check
  // ahead of it, only a path match (app.ts mounts it by path alone). Before
  // this fix, the subject gate was `resolve.resolveActor || res.statusCode <
  // 300`, so an authenticated-mount email lookup ran on EVERY outcome,
  // including a 401 from an unauthenticated caller — an extra `auth_user`
  // SELECT per request on a path absent from app.ts's `rateLimitedPaths`.
  it('does not resolve organization/invite-member subject on a non-2xx outcome, even though the mount is resolveActor: true (DoS-amplifier guard)', async () => {
    auth.api.getSession = () => Promise.resolve(null);
    const { res } = await start(
      dispatchAuthenticated,
      mockReq({ path: orgInviteMemberMount.path, body: { email: 'returning-dj@wxyc.org', role: 'dj' } })
    );
    res.statusCode = 401;
    res.end(JSON.stringify({ error: 'Unauthorized', code: 'UNAUTHORIZED' }));
    await settle(res);
    expect(db._chain.limit).not.toHaveBeenCalled();
    expectAudited({ action: 'organization.invite-member', subjectUserId: null, outcome: 401 });
  });

  it('leaves subjectUserId null on organization/remove-member when the response body carries no member (e.g. an error)', async () => {
    auth.api.getSession = () => Promise.resolve({ user: { id: 'manager-1' }, session: {} } as never);
    const { res } = await start(
      dispatchAuthenticated,
      mockReq({ path: orgRemoveMemberMount.path, body: { memberIdOrEmail: 'exdj@wxyc.org' } })
    );
    res.statusCode = 400;
    res.end(JSON.stringify({ error: 'MEMBER_NOT_FOUND', code: 'MEMBER_NOT_FOUND' }));
    await settle(res);
    expectAudited({ action: 'organization.remove-member', subjectUserId: null, outcome: 400 });
  });
});

// BS#2551 (Option A, parent epic #2534): AC#2 of the issue — a unit test
// must prove BOTH halves of the body-discriminated classification through
// the REAL dispatcher, driven with the same hard-coded-literal-path
// discipline as OTP_PASSWORD_RESET_MOUNTS above (L3, code review BS#2547 —
// never derive the request path from `mount.path`, the exact field the
// dispatcher's Map is keyed on).
describe('body-discriminated mount /email-otp/send-verification-otp (BS#2551, Option A)', () => {
  const SEND_VERIFICATION_OTP_PATH = '/email-otp/send-verification-otp';

  it('records a row with a resolved subject and no raw email in any field when type is forget-password', async () => {
    db._chain.limit.mockResolvedValueOnce([{ id: 'resolved-user-1' }]);
    const { res } = await start(
      dispatchPublic,
      mockReq({ path: SEND_VERIFICATION_OTP_PATH, body: { type: 'forget-password', email: 'dj@wxyc.org' } })
    );
    await settle(res);
    const call = recordAccountAuditEvent.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(call.action).toBe(sendVerificationOtpMount.discriminator?.actions['forget-password']);
    expect(call.action).toBe('email-otp.send-verification-otp.forget-password');
    expect(call.subjectUserId).toBe('resolved-user-1');
    expect(JSON.stringify(call)).not.toContain('dj@wxyc.org');
  });

  it('records nothing when type is sign-in — the ratified-out-of-scope flow every real WXYC client sends here', async () => {
    const getSessionSpy = jest.fn(() => Promise.resolve(null));
    auth.api.getSession = getSessionSpy as never;
    const { res, next } = await start(
      dispatchPublic,
      mockReq({ path: SEND_VERIFICATION_OTP_PATH, body: { type: 'sign-in', email: 'dj@wxyc.org' } })
    );
    expect(next).toHaveBeenCalled();
    await settle(res);
    expect(getSessionSpy).not.toHaveBeenCalled();
    expect(db._chain.limit).not.toHaveBeenCalled();
    expect(recordAccountAuditEvent).not.toHaveBeenCalled();
  });

  it('records nothing when type is email-verification (also out of audited scope)', async () => {
    const { res } = await start(
      dispatchPublic,
      mockReq({ path: SEND_VERIFICATION_OTP_PATH, body: { type: 'email-verification', email: 'dj@wxyc.org' } })
    );
    await settle(res);
    expect(recordAccountAuditEvent).not.toHaveBeenCalled();
  });

  // H1 (code review PR #2557, adjudicated VALID end-to-end): REVERSED from
  // "records nothing" — a body missing `type` entirely (not the same as
  // `type: 'sign-in'`, which is present-but-unmapped and correctly stays
  // silent above) must fail closed and still record a row, since this is
  // exactly the shape a content-type-spoofed request that better-call still
  // processes for real produces (see the FLAT_MOUNTS entry's comment and
  // BodyDiscriminator's doc comment in audit-coverage.ts). Root cause
  // (express.json() vs. better-call content-type parity) is BS#2558; this
  // is the defense-in-depth half.
  it('fails closed and records a row (fallbackAction) for a request with no type field at all', async () => {
    db._chain.limit.mockResolvedValueOnce([{ id: 'resolved-user-1' }]);
    const { res } = await start(
      dispatchPublic,
      mockReq({ path: SEND_VERIFICATION_OTP_PATH, body: { email: 'dj@wxyc.org' } })
    );
    await settle(res);
    expectAudited({ action: 'email-otp.send-verification-otp.type-absent', subjectUserId: 'resolved-user-1' });
  });

  // H1's other reachable shape: express.json() never populated req.body at
  // all (the exact content-type-spoofing outcome the adjudicator
  // reproduced — `Content-Type: application/jsonx` returns 200 and mails a
  // real reset code while req.body is undefined here). Must fail closed
  // the same as the no-type-field case above, not classify as "unknown,
  // skip" the way it did before this fix.
  it('fails closed and records a row when req.body itself is undefined (unparsed body)', async () => {
    const { res } = await start(dispatchPublic, mockReq({ path: SEND_VERIFICATION_OTP_PATH, body: undefined }));
    await settle(res);
    expectAudited({ action: 'email-otp.send-verification-otp.type-absent' });
  });

  // M1 (code review PR #2557, adjudicated VALID end-to-end), driven through
  // the real dispatcher rather than just the pure classifier: an inherited
  // Object.prototype key must never resolve to a row, let alone one whose
  // `action` is a stringified Function or `[object Object]`. Adjudicator
  // reproduced `type: 'constructor'` writing exactly that before this fix.
  it.each(['constructor', '__proto__', 'toString'])(
    'records nothing for type: %s (inherited Object.prototype key, not a designed action)',
    async (type) => {
      const { res } = await start(dispatchPublic, mockReq({ path: SEND_VERIFICATION_OTP_PATH, body: { type } }));
      await settle(res);
      expect(recordAccountAuditEvent).not.toHaveBeenCalled();
    }
  );

  it('does not resolve the forget-password subject on a non-2xx outcome (429-visibility DoS-amplifier guard)', async () => {
    const { res } = await start(
      dispatchPublic,
      mockReq({ path: SEND_VERIFICATION_OTP_PATH, body: { type: 'forget-password', email: 'dj@wxyc.org' } })
    );
    res.statusCode = 429;
    await settle(res);
    expect(db._chain.limit).not.toHaveBeenCalled();
    expectAudited({
      action: 'email-otp.send-verification-otp.forget-password',
      subjectUserId: null,
      outcome: 429,
    });
  });
});

describe('error_code capture (≥400 JSON bodies only) — manual driving (interleaved statusCode/body writes)', () => {
  it('captures a better-auth-shaped { message, code } string body', async () => {
    const { res } = await start(adminPrefixAuditMiddleware(), mockAdminReq({ path: '/unban-user', body: {} }));
    res.statusCode = 403;
    res.end(JSON.stringify({ message: 'Forbidden', code: 'FORBIDDEN' }));
    await settle(res);
    expectAudited({ errorCode: 'FORBIDDEN', outcome: 403 });
  });

  // HIGH 2 (code review BS#2537 PR #2545): better-call's setResponse pumps
  // response.body.getReader() values into res.write(value) as plain
  // Uint8Array chunks — NOT Buffers (Buffer.isBuffer is false for a raw
  // Uint8Array) and NOT strings. This is the shape every real better-auth
  // ≥400 response actually arrives in; the original suite only ever wrote
  // strings via res.end(...), which is why the drop went unnoticed.
  it('captures a Uint8Array chunk in the real better-call shape (not a Buffer, not a string)', async () => {
    const { res } = await start(adminPrefixAuditMiddleware(), mockAdminReq({ path: '/unban-user', body: {} }));
    res.statusCode = 403;
    const chunk = new TextEncoder().encode(JSON.stringify({ code: 'FORBIDDEN' }));
    expect(Buffer.isBuffer(chunk)).toBe(false);
    expect(chunk).toBeInstanceOf(Uint8Array);
    res.write(chunk);
    res.end();
    await settle(res);
    expectAudited({ errorCode: 'FORBIDDEN', outcome: 403 });
  });

  it('captures an Express typed-error { error, code } body', async () => {
    const { res } = await start(adminPrefixAuditMiddleware(), mockAdminReq({ path: '/unban-user', body: {} }));
    res.statusCode = 409;
    res.end(JSON.stringify({ error: 'Two codes are already live', code: 'passcode_cap_exceeded' }));
    await settle(res);
    expectAudited({ errorCode: 'passcode_cap_exceeded', outcome: 409 });
  });

  it('never captures a body on a 2xx response (PII control)', async () => {
    const { res } = await start(adminPrefixAuditMiddleware(), mockAdminReq({ path: '/unban-user', body: {} }));
    res.statusCode = 200;
    res.end(JSON.stringify({ email: 'someone@wxyc.org', realName: 'A Real Name' }));
    await settle(res);
    expectAudited({ errorCode: null });
  });
});

describe('finish/close write-once guard — manual driving (both events)', () => {
  it('logs exactly once when both finish and close fire', async () => {
    const { res } = await start(adminPrefixAuditMiddleware(), mockAdminReq({ path: '/unban-user', body: {} }));
    res.triggerFinish();
    res.triggerClose();
    await flush();
    expect(recordAccountAuditEvent).toHaveBeenCalledTimes(1);
  });
});

describe('M1 close-without-finish guard (code review BS#2537 PR #2545) — manual driving (close only)', () => {
  it('does not record a row when close fires without a prior finish (aborted request)', async () => {
    const { res } = await start(adminPrefixAuditMiddleware(), mockAdminReq({ path: '/unban-user', body: {} }));
    // Node's default statusCode is 200 before headers are ever sent — the
    // request aborted before writeHead, so res.statusCode is still 200,
    // and writableFinished stays false because triggerFinish() was never
    // called.
    res.triggerClose();
    await flush();
    expect(recordAccountAuditEvent).not.toHaveBeenCalled();
  });

  it('does not open the public-mount 2xx subject gate for an aborted request', async () => {
    const { res } = await start(
      dispatchPublic,
      mockReq({ path: forgetPasswordMount.path, body: { email: 'dj@wxyc.org' } })
    );
    res.triggerClose();
    await flush();
    expect(db._chain.limit).not.toHaveBeenCalled();
    expect(recordAccountAuditEvent).not.toHaveBeenCalled();
  });

  it('still logs when finish fires before close (the normal case)', async () => {
    const { res } = await start(adminPrefixAuditMiddleware(), mockAdminReq({ path: '/unban-user', body: {} }));
    res.triggerFinish();
    res.triggerClose();
    await flush();
    expect(recordAccountAuditEvent).toHaveBeenCalledTimes(1);
  });
});

describe('serializeSessionRead carve-out (MEDIUM 1, code review BS#2537 PR #2545, second round)', () => {
  it('defers next() until the session promise settles on a flagged action (delete-user)', async () => {
    let resolveSession!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      resolveSession = resolve;
    });
    auth.api.getSession = () => pending as never;

    const res = mockRes();
    const next = jest.fn();
    dispatchAuthenticated(mockReq({ path: deleteUserMount.path, body: {} }), res, next as NextFunction);
    await flush();
    expect(next).not.toHaveBeenCalled();

    resolveSession({ user: { id: 'self-1' }, session: {} });
    await flush();
    expect(next).toHaveBeenCalled();
    await settle(res); // delete-user holds the station-wide turn (BS#3823) until its response finishes
  });

  it('calls next() synchronously (does not wait on the session promise) on an unflagged action (update-user)', async () => {
    let resolveSession!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      resolveSession = resolve;
    });
    auth.api.getSession = () => pending as never;

    const res = mockRes();
    const next = jest.fn();
    dispatchAuthenticated(mockReq({ path: updateUserMount.path, body: {} }), res, next as NextFunction);
    await flush();
    expect(next).toHaveBeenCalled();

    resolveSession({ user: { id: 'self-1' }, session: {} }); // settle so the promise doesn't dangle into the next test
    await flush();
  });
});

describe('dispatch layer (L2, code review BS#2537 PR #2545, second round)', () => {
  it('registers both mount functions at /auth', () => {
    expect(publicMount.path).toBe('/auth');
    expect(authenticatedMount.path).toBe('/auth');
  });

  it('normalizes a trailing slash before the Map lookup', async () => {
    const { res } = await start(
      dispatchPublic,
      mockReq({ path: `${forgetPasswordMount.path}/`, body: { email: 'dj@wxyc.org' } })
    );
    await settle(res);
    expectAudited({ action: forgetPasswordMount.action });
  });

  it('falls through to the original next() untouched on a Map miss', async () => {
    const { res, next } = await start(dispatchPublic, mockReq({ path: '/not-a-real-flat-mount', body: {} }));
    expect(next).toHaveBeenCalled();
    await settle(res);
    expect(recordAccountAuditEvent).not.toHaveBeenCalled();
  });
});

describe('await sessionPromise inside finishOnce (L3, code review BS#2537 PR #2545, second round)', () => {
  // This is the regression test for the line that makes the concurrent
  // (non-serializeSessionRead) path safe: without `await sessionPromise` in
  // finishOnce, a 'finish' that fires before getSession resolves would
  // record the row with actorId still null. Uses a manually-resolvable
  // promise so 'finish' can be driven strictly before the session settles.
  it('still records the resolved actor when finish fires before getSession settles', async () => {
    let resolveSession!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      resolveSession = resolve;
    });
    auth.api.getSession = () => pending as never;

    const { res } = await start(adminPrefixAuditMiddleware(), mockAdminReq({ path: '/unban-user', body: {} }));
    res.triggerFinish();
    await flush();
    // finishOnce is suspended inside `await sessionPromise` — the write
    // must not have happened yet.
    expect(recordAccountAuditEvent).not.toHaveBeenCalled();

    resolveSession({ user: { id: 'late-actor' }, session: {} });
    await flush();
    expectAudited({ actorUserId: 'late-actor' });
  });
});

// L53 (BS#3473): `admin.update-user` is followed by one `capability.grant.<name>`
// / `capability.revoke.<name>` row per change in the subject's `capabilities`,
// diffed generically (a placeholder name here, so the table does not depend on
// which capabilities exist). The before-read must finish before the handler
// runs, so each case queues the before/after reads on `limit` in that order.
describe('capability diff on admin/update-user (BS#3473)', () => {
  const grant = (name: string) => `capability.grant.${name}`;
  const revoke = (name: string) => `capability.revoke.${name}`;

  // These requests take the subject's capability turn and no handler gives it back, so its
  // 15s hold timer must be fake: a real one fires after the Jest environment is torn down.
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
  });

  // The 400 row queues an after-read the 2xx guard correctly never consumes;
  // drop it so it cannot leak into the next test's `limit` queue.
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    db._chain.limit.mockReset();
    db._chain.limit.mockImplementation(() => db._chain);
  });

  it.each([
    ['grants one', ['a'], ['a', 'x'], 200, [grant('x')]],
    ['revokes one', ['a', 'x'], ['a'], 200, [revoke('x')]],
    ['grants one and revokes another', ['a', 'y'], ['a', 'x'], 200, [grant('x'), revoke('y')]],
    ['leaves the array unchanged', ['a', 'x'], ['a', 'x'], 200, []],
    ['only reorders the array', ['a', 'x'], ['x', 'a'], 200, []],
    ['fails', ['a'], ['a', 'x'], 400, []],
  ])('%s', async (_name, before, after, status, expectedActions) => {
    auth.api.getSession = () => Promise.resolve({ user: { id: 'manager-1' }, session: {} } as never);
    db._chain.limit.mockResolvedValueOnce([{ capabilities: before }] as never);
    // The after-read is queued on EVERY row, so on the 400 row only the 2xx
    // guard stands between a changed after-read and a capability audit row.
    db._chain.limit.mockResolvedValueOnce([{ capabilities: after }] as never);
    const { res, next } = await start(
      adminPrefixAuditMiddleware(),
      mockAdminReq({ path: '/update-user', body: { userId: 'dj-1', data: {} } })
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(db._chain.limit).toHaveBeenCalledTimes(1);
    res.statusCode = status;
    await settle(res);

    const actions = recordAccountAuditEvent.mock.calls.map(([event]) => (event as { action: string }).action);
    expect(actions).toEqual(['admin.update-user', ...expectedActions]);
    for (const action of expectedActions) {
      expectAudited({ action, actorUserId: 'manager-1', subjectUserId: 'dj-1', outcome: status });
    }
  });

  it('holds the handler until the before-read resolves, and reads the after-state only once the response finishes', async () => {
    auth.api.getSession = () => Promise.resolve({ user: { id: 'manager-1' }, session: {} } as never);
    const order: string[] = [];
    let releaseBefore: (rows: unknown) => void = () => undefined;
    db._chain.limit.mockImplementationOnce(() => {
      order.push('before-read');
      return new Promise((resolve) => {
        releaseBefore = resolve;
      });
    });
    db._chain.limit.mockImplementationOnce(() => {
      order.push('after-read');
      return Promise.resolve([{ capabilities: ['a', 'x'] }]);
    });
    const res = mockRes();
    const next = jest.fn(() => {
      order.push('next');
    });
    adminPrefixAuditMiddleware()(mockAdminReq({ path: '/update-user', body: { userId: 'dj-1', data: {} } }), res, next);
    await flush();
    expect(order).toEqual(['before-read']);
    expect(next).not.toHaveBeenCalled();

    releaseBefore([{ capabilities: ['a'] }]);
    await flush();
    expect(order).toEqual(['before-read', 'next']);

    res.statusCode = 200;
    await settle(res);
    expect(order).toEqual(['before-read', 'next', 'after-read']);
    expectAudited({ action: 'capability.grant.x', actorUserId: 'manager-1', subjectUserId: 'dj-1' });
  });

  // BS#3570: a created user has no row to read before the handler runs, so the
  // before-state is empty and the after-read uses the id from the response body.
  it.each([
    ['grants every capability the new user was created with', ['a', 'x'], [grant('a'), grant('x')]],
    ['writes no grant row for a user created without capabilities', [], []],
  ])('admin/create-user %s', async (_name, after, expectedActions) => {
    auth.api.getSession = () => Promise.resolve({ user: { id: 'manager-1' }, session: {} } as never);
    db._chain.limit.mockResolvedValueOnce([{ capabilities: after }] as never);
    const { res, next } = await start(
      adminPrefixAuditMiddleware(),
      mockAdminReq({
        path: '/create-user',
        body: { email: 'newdj@wxyc.org', password: 'x', name: 'New DJ', data: { capabilities: after } },
      })
    );
    expect(next).toHaveBeenCalledTimes(1);
    res.end(JSON.stringify({ user: { id: 'new-user-1' } }));
    await settle(res);

    const actions = recordAccountAuditEvent.mock.calls.map(([event]) => (event as { action: string }).action);
    expect(actions).toEqual(['admin.create-user', ...expectedActions]);
    for (const action of expectedActions) {
      expectAudited({ action, actorUserId: 'manager-1', subjectUserId: 'new-user-1' });
    }
  });

  // BS#3570: the next() gate used to be `capabilitiesBefore ?? sessionGate`, which
  // dropped the session-read serialization when one action set both flags.
  describe('an action that sets both diffCapabilities and serializeSessionRead', () => {
    const BOTH = '/admin/both-flags-fixture';
    beforeAll(() => {
      const bothFlags: AdminAction = { action: 'admin.both-flags', diffCapabilities: true, serializeSessionRead: true };
      (ADMIN_ACTIONS as Map<string, AdminAction>).set(BOTH, bothFlags);
    });
    afterAll(() => {
      (ADMIN_ACTIONS as Map<string, AdminAction>).delete(BOTH);
    });

    it('holds the handler until BOTH the capabilities before-read and the session read have settled', async () => {
      let resolveSession!: (value: unknown) => void;
      auth.api.getSession = () =>
        new Promise((resolve) => {
          resolveSession = resolve;
        }) as never;
      let releaseBefore!: (rows: unknown) => void;
      db._chain.limit.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseBefore = resolve;
          })
      );
      const res = mockRes();
      const next = jest.fn();
      adminPrefixAuditMiddleware()(
        mockAdminReq({ path: '/both-flags-fixture', body: { userId: 'dj-1' } }),
        res,
        next as NextFunction
      );
      await flush();
      expect(next).not.toHaveBeenCalled();

      // BS#3717: the before-read of an update-user waits for the session's actor.
      resolveSession({ user: { id: 'manager-1' }, session: {} });
      await flush();
      expect(next).not.toHaveBeenCalled();

      releaseBefore([{ capabilities: [] }]);
      await flush();
      expect(next).toHaveBeenCalledTimes(1);
    });
  });
});

// BS#3717: two admin sessions writing the same subject's `capabilities` at once.
// The actor is a per-request local, so the actor column cannot cross requests;
// the shared state is the subject's row, which both requests diff. Without a
// per-subject turn, request A's after-read contained B's write and A recorded a
// `capability.grant` row for a capability B assigned, under A's actor.
// The turn is held across the awaited auth handler (`holdTurnAcross`), which is
// what the handler promise does in production: it settles when better-call is
// done with the request, with or without a live socket.
describe('concurrent admin/update-user calls on one subject (BS#3717)', () => {
  const sessions: Record<string, string> = { 'bearer-1': 'manager-1', 'bearer-2': 'manager-2' };
  let stored: string[];
  let subject: string;
  let counter = 0;

  const bearerOf = (headers: unknown): string => {
    const h = headers as Record<string, string> & { get?: (name: string) => string | null };
    return h.authorization ?? h.get?.('authorization') ?? '';
  };

  const rowsFor = (actor: string) =>
    recordAccountAuditEvent.mock.calls
      .map(([event]) => event as { action: string; actorUserId: string })
      .filter((event) => event.actorUserId === actor)
      .map((event) => event.action);

  beforeEach(() => {
    stored = ['a'];
    subject = `dj-concurrent-${++counter}`;
    auth.api.getSession = (({ headers }: { headers: unknown }) =>
      Promise.resolve({ user: { id: sessions[bearerOf(headers)] }, session: {} })) as never;
    db._chain.limit.mockImplementation(() => Promise.resolve([{ capabilities: [...stored] }]));
  });
  afterEach(() => {
    db._chain.limit.mockReset();
    db._chain.limit.mockImplementation(() => db._chain);
  });

  // Mock-driven harness: the handler is `holdTurnAcross`-wrapped, as at the production mount, and ends
  // by returning, with no res.end and no 'finish' (what better-call does on a destroyed socket).
  describe('with fake timers', () => {
    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    });
    afterEach(() => {
      jest.clearAllTimers();
      jest.useRealTimers();
    });

    /**
     * A request whose handler appends `grants` to the stored capabilities once `finishHandler` is called (at once unless `defer`).
     * `viaNext`: a failure is handed to the handler's `next` and the handler resolves, as better-call's node adapter does
     * from 1.4.7 on when it is given a `next`, instead of rejecting.
     */
    function request(
      token: string,
      grants: string[],
      opts: { defer?: boolean; lateEntry?: boolean; viaNext?: boolean } = {}
    ) {
      const res = mockRes();
      (res as unknown as { status: unknown }).status = jest.fn((code: number) => {
        res.statusCode = code;
        return res;
      });
      (res as unknown as { json: unknown }).json = jest.fn(() => res.end());
      let finishHandler!: () => void;
      let failHandler!: (error: Error) => void;
      const gate = new Promise<void>((resolve, reject) => {
        finishHandler = resolve;
        failHandler = reject;
      });
      if (!opts.defer) {
        finishHandler();
      }
      const handler = jest.fn(async (_req: unknown, _res: unknown, next?: NextFunction) => {
        try {
          await gate;
        } catch (error) {
          if (opts.viaNext && next) {
            next(error);
            return;
          }
          throw error;
        }
        stored = [...stored, ...grants];
        res.statusCode = 200;
      });
      const wrapped = holdTurnAcross(handler as never);
      const handled = { error: undefined as unknown };
      // What the handler hands on: Express's error routing at the production mount.
      const downstream = jest.fn();
      const enter = () =>
        void wrapped(mockReq(), res, downstream).catch((error: unknown) => {
          handled.error = error;
        });
      // `lateEntry`: the request is still on its way through the other middleware; the test calls `enter`.
      const next = jest.fn(() => {
        if (!opts.lateEntry) {
          enter();
        }
      });
      adminPrefixAuditMiddleware()(
        mockAdminReq({ path: '/update-user', headers: { authorization: token }, body: { userId: subject, data: {} } }),
        res,
        next as NextFunction
      );
      return { res, next, handler, handled, downstream, finishHandler, failHandler, enter };
    }

    const settleRequests = async (): Promise<void> => {
      for (let attempt = 0; attempt < 10; attempt++) {
        await flush();
      }
    };

    it('records each capability change once, under the actor that made it', async () => {
      const a = request('bearer-1', ['x']);
      const b = request('bearer-2', ['y']);
      await settleRequests();
      expect(rowsFor('manager-1')).toEqual(['admin.update-user', 'capability.grant.x']);
      expect(rowsFor('manager-2')).toEqual(['admin.update-user', 'capability.grant.y']);
      expect(a.handler).toHaveBeenCalledTimes(1);
      expect(b.handler).toHaveBeenCalledTimes(1);
    });

    it('does not run the second handler until the first has returned and its audit rows are written', async () => {
      const a = request('bearer-1', ['x'], { defer: true });
      const b = request('bearer-2', ['y']);
      await settleRequests();
      expect(a.handler).toHaveBeenCalledTimes(1);
      expect(b.handler).not.toHaveBeenCalled();

      let openGate!: () => void;
      recordAccountAuditEvent.mockImplementationOnce(() => new Promise<void>((resolve) => (openGate = resolve)));
      a.finishHandler(); // handler returns; A's audit rows are still pending
      await settleRequests();
      expect(b.handler).not.toHaveBeenCalled();

      openGate();
      await settleRequests();
      expect(b.handler).toHaveBeenCalledTimes(1);
      expect(rowsFor('manager-1')).toEqual(['admin.update-user', 'capability.grant.x']);
    });

    it('keeps the turn through a close while the handler is still running', async () => {
      const a = request('bearer-1', ['x'], { defer: true });
      const b = request('bearer-2', ['y']);
      await settleRequests();
      a.res.triggerClose(); // socket dropped while the handler runs
      await settleRequests();
      expect(b.handler).not.toHaveBeenCalled();

      a.finishHandler();
      await settleRequests();
      expect(b.handler).toHaveBeenCalledTimes(1);
      expect(rowsFor('manager-1')).toEqual(['admin.update-user', 'capability.grant.x']);
      expect(rowsFor('manager-2')).toEqual(['admin.update-user', 'capability.grant.y']);
    });

    it('never runs the handler of a request whose socket closed while it waited for the turn, and gives the turn on', async () => {
      const a = request('bearer-1', ['x'], { defer: true });
      const b = request('bearer-2', ['y']);
      const c = request('bearer-1', ['z']);
      await settleRequests();
      b.res.triggerClose();
      a.finishHandler();
      await settleRequests();
      expect(b.next).not.toHaveBeenCalled();
      expect(b.handler).not.toHaveBeenCalled();
      expect(c.handler).toHaveBeenCalledTimes(1);
      expect(stored).toEqual(['a', 'x', 'z']);
      expect(db._chain.limit).toHaveBeenCalledTimes(4); // A and C read before and after; B reads nothing
    });

    it('does not run the handler of a request whose socket closed between the audit middleware and the handler, and gives the turn on', async () => {
      const a = request('bearer-1', ['x'], { lateEntry: true });
      const b = request('bearer-2', ['y']);
      await settleRequests();
      expect(a.next).toHaveBeenCalledTimes(1);
      a.res.triggerClose();
      await settleRequests();
      a.enter();
      await settleRequests();
      expect(a.handler).not.toHaveBeenCalled();
      expect(b.handler).toHaveBeenCalledTimes(1);
      expect(stored).toEqual(['a', 'y']);
    });

    it('does not run the handler of a request whose socket closed during its before-read, and gives the turn on', async () => {
      let releaseBefore!: (rows: unknown) => void;
      db._chain.limit.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseBefore = resolve;
          })
      );
      const a = request('bearer-1', ['x']);
      const b = request('bearer-2', ['y']);
      await settleRequests();
      a.res.triggerClose();
      releaseBefore([{ capabilities: ['a'] }]);
      await settleRequests();
      expect(a.next).not.toHaveBeenCalled();
      expect(b.handler).toHaveBeenCalledTimes(1);
    });

    it('gives the turn back, and records a 500, when the handler rejects', async () => {
      const a = request('bearer-1', ['x'], { defer: true });
      const b = request('bearer-2', ['y']);
      await settleRequests();
      a.failHandler(new Error('handler failed'));
      await settleRequests();
      expect(a.handled.error).toEqual(expect.objectContaining({ message: 'handler failed' }));
      expect(b.handler).toHaveBeenCalledTimes(1);
      expectAudited({ action: 'admin.update-user', actorUserId: 'manager-1', outcome: 500 });
      expect(rowsFor('manager-1')).toEqual(['admin.update-user']);
    });

    it('records a 500, and still hands the error on, when the handler passes its failure to next and resolves', async () => {
      const a = request('bearer-1', ['x'], { defer: true, viaNext: true });
      const b = request('bearer-2', ['y']);
      await settleRequests();
      a.failHandler(new Error('handler failed'));
      await settleRequests();
      expect(a.handled.error).toBeUndefined();
      expect(a.downstream).toHaveBeenCalledWith(expect.objectContaining({ message: 'handler failed' }));
      expect(b.handler).toHaveBeenCalledTimes(1);
      expectAudited({ action: 'admin.update-user', actorUserId: 'manager-1', outcome: 500 });
      expect(rowsFor('manager-1')).toEqual(['admin.update-user']);
    });

    it('refuses with 500, not 401, a caller whose session read failed', async () => {
      auth.api.getSession = (() => Promise.reject(new Error('db down'))) as never;
      const a = request('bearer-1', ['x']);
      await settleRequests();
      expect(a.next).not.toHaveBeenCalled();
      expect(a.res.statusCode).toBe(500);
      expect(reporter.captureException).toHaveBeenCalled();
    });

    it('refuses an unauthenticated caller without enqueueing or running the handler', async () => {
      const a = request('bearer-1', ['x'], { defer: true });
      const anon = request('no-such-token', ['q']);
      await settleRequests();
      expect(anon.next).not.toHaveBeenCalled();
      expect(anon.res.statusCode).toBe(401);
      a.finishHandler();
      await settleRequests();
      expect(a.handler).toHaveBeenCalledTimes(1);
    });

    it('refuses with 409 a request that cannot get its turn in time, then lets the next one through', async () => {
      const a = request('bearer-1', ['x'], { defer: true });
      const b = request('bearer-2', ['y']);
      await settleRequests();
      jest.advanceTimersByTime(5_000);
      await settleRequests();
      expect(b.res.statusCode).toBe(409);
      expect(b.handler).not.toHaveBeenCalled();

      const c = request('bearer-2', ['z']);
      a.finishHandler();
      await settleRequests();
      expect(c.handler).toHaveBeenCalledTimes(1);
    });

    it('keeps the turn with a holder still running past the hold limit, reports it, and passes the turn on when it ends', async () => {
      const a = request('bearer-1', ['x'], { defer: true });
      await settleRequests();
      jest.advanceTimersByTime(11_000);
      const b = request('bearer-2', ['y']);
      await settleRequests();
      reporter.captureException.mockClear();
      jest.advanceTimersByTime(4_000); // t = 15s: the hold limit passes while A's handler is still running
      await settleRequests();
      expect(reporter.captureException).toHaveBeenCalled();
      expect(b.handler).not.toHaveBeenCalled();
      jest.advanceTimersByTime(5_000); // B's own 5s wait bound
      await settleRequests();
      expect(b.res.statusCode).toBe(409);
      expect(b.handler).not.toHaveBeenCalled();

      a.finishHandler();
      await settleRequests();
      const d = request('bearer-2', ['w']);
      await settleRequests();
      expect(d.handler).toHaveBeenCalledTimes(1);
      expect(rowsFor('manager-1')).toEqual(['admin.update-user', 'capability.grant.x']);
    });

    it('queues update-user requests for different subjects behind each other, on the station-wide turn (BS#3822)', async () => {
      const a = request('bearer-1', ['x'], { defer: true });
      const res = mockRes();
      const next = jest.fn();
      adminPrefixAuditMiddleware()(
        mockAdminReq({
          path: '/update-user',
          headers: { authorization: 'bearer-2' },
          body: { userId: `${subject}-other`, data: {} },
        }),
        res,
        next as NextFunction
      );
      await settleRequests();
      expect(a.handler).toHaveBeenCalledTimes(1);
      expect(next).not.toHaveBeenCalled();

      a.finishHandler();
      await settleRequests();
      expect(next).toHaveBeenCalledTimes(1);
      res.triggerFinish(); // gives the second request's turns back
      await settleRequests();
    });
  });

  // Real http server, real better-call response writer, real client sockets: the sequences production produces.
  describe('over a real socket', () => {
    let server: http.Server;
    let port: number;
    let inFlight: number;
    let maxInFlight: number;
    let handlerRuns: string[];
    let gates: Map<string, Promise<void>>;
    let failFor: Set<string>;

    beforeEach(async () => {
      inFlight = 0;
      maxInFlight = 0;
      handlerRuns = [];
      gates = new Map();
      failFor = new Set();
      // Stand-in for the better-auth handler, behind better-call's own node adapter.
      const authHandler = toNodeHandler(async (request: globalThis.Request) => {
        const body = (await request.json()) as { grants: string[] };
        const token = request.headers.get('authorization') ?? '';
        handlerRuns.push(token);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await gates.get(token);
          if (failFor.has(token)) {
            throw new Error('handler failed');
          }
          stored = [...stored, ...body.grants];
          return Response.json({ status: true });
        } finally {
          inFlight--;
        }
      });
      const app = express();
      app.use(express.json());
      app.use('/auth/admin', adminPrefixAuditMiddleware());
      app.use('/auth', holdTurnAcross(authHandler as never));
      server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = (server.address() as AddressInfo).port;
    });
    afterEach(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });

    /** POST update-user; `destroy()` drops the socket, `response` settles with the status (or null if the socket was dropped). */
    function post(token: string, grants: string[]) {
      const payload = JSON.stringify({ userId: subject, data: {}, grants });
      let status: number | null = null;
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/auth/admin/update-user',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          authorization: token,
        },
      });
      const response = new Promise<number | null>((resolve) => {
        req.on('response', (res) => {
          status = res.statusCode ?? null;
          res.resume();
          res.on('end', () => resolve(status));
        });
        req.on('error', () => resolve(status));
        req.on('close', () => resolve(status));
      });
      req.end(payload);
      return { response, destroy: () => req.destroy() };
    }

    const until = async (predicate: () => boolean): Promise<void> => {
      for (let attempt = 0; attempt < 400 && !predicate(); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(predicate()).toBe(true);
    };

    /** A gate the test opens to let the handler for `token` return. */
    const gateFor = (token: string): (() => void) => {
      let open!: () => void;
      gates.set(token, new Promise<void>((resolve) => (open = resolve)));
      return open;
    };

    it('gives the turn back after a client drops mid-handler, runs the next update on the subject, and audits the completed write', async () => {
      const openA = gateFor('bearer-1');
      const a = post('bearer-1', ['x']);
      await until(() => handlerRuns.includes('bearer-1'));
      a.destroy(); // the socket closes while the handler is running
      await a.response;
      openA();
      await until(() => rowsFor('manager-1').length === 2);
      expect(rowsFor('manager-1')).toEqual(['admin.update-user', 'capability.grant.x']);
      expectAudited({ action: 'capability.grant.x', actorUserId: 'manager-1', subjectUserId: subject, outcome: 200 });

      const b = post('bearer-2', ['y']);
      expect(await b.response).toBe(200);
      await until(() => rowsFor('manager-2').length === 2);
      expect(rowsFor('manager-2')).toEqual(['admin.update-user', 'capability.grant.y']);
      expect(stored).toEqual(['a', 'x', 'y']);
    });

    it('never runs the handler of a request whose socket closed while it waited for the turn', async () => {
      const openA = gateFor('bearer-1');
      const a = post('bearer-1', ['x']);
      await until(() => handlerRuns.includes('bearer-1'));
      const b = post('bearer-2', ['y']);
      await new Promise((resolve) => setTimeout(resolve, 50)); // B is queued behind A
      b.destroy();
      await b.response;
      await new Promise((resolve) => setTimeout(resolve, 50));
      openA();
      expect(await a.response).toBe(200);
      const c = post('bearer-1', ['z']);
      expect(await c.response).toBe(200);
      expect(handlerRuns).toEqual(['bearer-1', 'bearer-1']);
      expect(stored).toEqual(['a', 'x', 'z']);
    });

    it('never overlaps two requests on one subject, and each records only its own grants', async () => {
      const openA = gateFor('bearer-1');
      const a = post('bearer-1', ['x']);
      await until(() => handlerRuns.includes('bearer-1'));
      const b = post('bearer-2', ['y']);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(handlerRuns).toEqual(['bearer-1']);
      openA();
      expect([await a.response, await b.response]).toEqual([200, 200]);
      await until(() => rowsFor('manager-1').length === 2 && rowsFor('manager-2').length === 2);
      expect(maxInFlight).toBe(1);
      expect(rowsFor('manager-1')).toEqual(['admin.update-user', 'capability.grant.x']);
      expect(rowsFor('manager-2')).toEqual(['admin.update-user', 'capability.grant.y']);
    });

    it('gives the turn back, and records a 500 with no grants, when the handler rejects', async () => {
      failFor.add('bearer-1');
      const a = post('bearer-1', ['x']);
      expect(await a.response).toBe(500);
      await until(() => rowsFor('manager-1').length === 1);
      expect(rowsFor('manager-1')).toEqual(['admin.update-user']);
      expectAudited({ action: 'admin.update-user', actorUserId: 'manager-1', outcome: 500 });

      const b = post('bearer-2', ['y']);
      expect(await b.response).toBe(200);
      expect(stored).toEqual(['a', 'y']);
    });
  });
});
