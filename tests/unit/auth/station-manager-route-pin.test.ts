/**
 * BS#3822: every route apps/auth/audit-coverage.ts knows is classified against the last-station-manager rule. The audit
 * drift check fails on a new `auth.api` endpoint until it is added to that file, and this test then fails until the new
 * entry is put in one of the three sets here.
 */
import { ADMIN_ACTIONS, ALLOWLIST, EXPLICIT_CALL_SITES, FLAT_MOUNTS } from '../../../apps/auth/audit-coverage';
import { STATION_MANAGER_WRITE_PATHS } from '../../../shared/authentication/src/last-station-manager';

const GUARDED = ['/admin/set-role', '/admin/update-user', '/admin/ban-user', '/admin/remove-user'];

/** Routes that can leave the station with no usable station manager and are not covered yet. BS#3823 empties this. */
const NOT_YET_GUARDED = [
  '/organization/update-member-role', // BS#3823
  '/organization/remove-member', // BS#3823
  '/organization/leave', // BS#3823
  '/organization/delete', // BS#3823
  // Renaming the default organization's slug orphans the configured default slug, the same effect as
  // `/organization/delete`: no membership is left in "the default organization". BS#3823 decides it.
  '/organization/update',
  '/delete-user', // BS#3823
];

/** Routes that cannot take a station manager's membership, admin flag or account, and cannot ban it. */
const NOT_RELEVANT = [
  // admin plugin and hand-written admin routes: reads, sessions, passwords, new accounts, lifting a ban
  '/admin/get-user',
  '/admin/create-user',
  '/admin/list-users',
  '/admin/list-user-sessions',
  '/admin/unban-user',
  '/admin/impersonate-user',
  '/admin/stop-impersonating',
  '/admin/revoke-user-session',
  '/admin/revoke-user-sessions',
  '/admin/set-user-password',
  '/admin/has-permission',
  '/admin/provision-user',
  '/admin/station-signup/reveal',
  '/admin/station-signup/rotate',
  '/admin/station-signup/revoke',
  '/admin/station-signup/clear-cooldown',
  '/admin/station-signup/status',
  '/admin/station-signup/approve', // only changes `member` to `dj`

  // password, email and profile (the role and ban columns are not self-writable)
  '/request-password-reset',
  '/reset-password',
  '/reset-password/:token',
  '/email-otp/request-password-reset',
  '/email-otp/reset-password',
  '/forget-password/email-otp',
  '/email-otp/send-verification-otp',
  '/email-otp/check-verification-otp',
  '/email-otp/verify-email',
  '/email-otp/change-email',
  '/email-otp/request-email-change',
  '/change-password',
  '/change-email',
  '/update-user',
  '/verify-password',
  '/verify-email',
  '/send-verification-email',
  '/wxyc/complete-onboarding',
  '/wxyc/update-identity',

  // organization writes that add or describe, and organization reads
  '/organization/create',
  '/organization/invite-member',
  '/organization/cancel-invitation',
  '/organization/accept-invitation',
  '/organization/reject-invitation',
  '/organization/get-active-member',
  '/organization/get-active-member-role',
  '/organization/get-full-organization',
  '/organization/get-invitation',
  '/organization/has-permission',
  '/organization/list',
  '/organization/list-invitations',
  '/organization/list-members',
  '/organization/list-user-invitations',
  '/organization/check-slug',
  '/organization/set-active',

  // sign-in, sessions, tokens, devices
  '/sign-in/social',
  '/sign-in/email',
  '/sign-in/email-otp',
  '/sign-in/username',
  '/sign-in/anonymous',
  '/sign-up/email',
  '/sign-out',
  '/callback/:id',
  '/delete-anonymous-user', // anonymous accounts hold no membership
  '/delete-user/callback', // dead; see audit-coverage.ts
  '/is-username-available',
  '/link-social',
  '/unlink-account',
  '/get-access-token',
  '/get-session',
  '/list-sessions',
  '/list-accounts',
  '/account-info',
  '/revoke-session',
  '/revoke-sessions',
  '/revoke-other-sessions',
  '/update-session',
  '/refresh-token',
  '/device',
  '/device/code',
  '/device/token',
  '/device/approve',
  '/device/deny',
  '/.well-known/openid-configuration',
  '/oauth2/authorize',
  '/oauth2/consent',
  '/oauth2/token',
  '/oauth2/userinfo',
  '/oauth2/register',
  '/oauth2/client/:id',
  '/oauth2/endsession',
  '/jwks',
  '/token',

  // utility, reads and test-only routes
  '/ok',
  '/error',
  '/wxyc/lookup-email',
  '/wxyc/station-signup',
  '/check-request-ban',
  '/test/verification-token',
  '/test/expire-session',
  '/test/confirm-user',
  '/test/reset-incomplete-user',
];

const everyRoute = (): string[] => [
  ...ADMIN_ACTIONS.keys(),
  ...FLAT_MOUNTS.map((mount) => mount.path),
  ...EXPLICIT_CALL_SITES,
  ...ALLOWLIST,
];

const classified = [...GUARDED, ...NOT_YET_GUARDED, ...NOT_RELEVANT];

const flagged = (): string[] => [
  ...[...ADMIN_ACTIONS].filter(([, action]) => action.stationManagerTurn).map(([path]) => path),
  ...FLAT_MOUNTS.filter((mount) => mount.stationManagerTurn).map((mount) => mount.path),
];

describe('last-station-manager route pin', () => {
  it('classifies every route in audit-coverage.ts', () => {
    expect(everyRoute().filter((path) => !classified.includes(path))).toEqual([]);
  });

  it('classifies each route once, and only routes that exist', () => {
    expect(classified.filter((path, i) => classified.indexOf(path) !== i)).toEqual([]);
    expect(classified.filter((path) => !everyRoute().includes(path))).toEqual([]);
  });

  it('guards exactly the guarded set', () => {
    expect([...STATION_MANAGER_WRITE_PATHS].sort()).toEqual([...GUARDED].sort());
  });

  it('gives every guarded route, and no other yet, the station-wide turn', () => {
    expect(flagged().sort()).toEqual([...GUARDED].sort());
  });
});
