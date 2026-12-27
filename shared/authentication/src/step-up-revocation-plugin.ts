import type { BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import { getErrorReporter } from '@wxyc/observability';
import { STEP_UP_SIGN_IN_PATHS, revokeSteppedUpDeviceSession, type CarriedSession } from './device-authorization';

/** The slice of the `betterAuth()` instance that reads the session a sign-in request carried. */
export interface CarriedSessionApi {
  api: {
    getSession: (input: { headers: Headers; query: { disableRefresh: true } }) => Promise<CarriedSession | null>;
  };
}

/**
 * A password or emailed-code sign-in replaces the QR session the request carried, by cookie or bearer (BS#3862).
 *
 * This must be an after-hook of a plugin listed after `anonymous()`, not an arm of `hooks.after`. The anonymous
 * plugin's own `/sign-in` after-hook reads the carried session again. `hooks.after` runs before every plugin hook,
 * so deleting the row there makes that read miss, and better-auth then expires the session cookies, the new
 * session's among them. `getAuth` is a thunk because the plugin is built while `auth` is still being defined.
 */
export function stepUpRevocationPlugin(getAuth: () => CarriedSessionApi): BetterAuthPlugin {
  return {
    id: 'step-up-revocation',
    hooks: {
      after: [
        {
          matcher: (ctx) => STEP_UP_SIGN_IN_PATHS.includes(ctx.path ?? ''),
          handler: createAuthMiddleware(async (ctx) => {
            await revokeSteppedUpDeviceSession(
              ctx.context.newSession,
              // ctx.headers still holds the carried credential; the new session is only on the response.
              // disableRefresh: reading the session must not extend it.
              () =>
                getAuth().api.getSession({ headers: ctx.headers ?? new Headers(), query: { disableRefresh: true } }),
              (token) => ctx.context.internalAdapter.deleteSession(token),
              (error) => {
                console.error('[device-auth] Failed to revoke the replaced QR session:', error);
                getErrorReporter().captureException(error, { tags: { subsystem: 'device-authorization' } });
              }
            );
          }),
        },
      ],
    },
  };
}
