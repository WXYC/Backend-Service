/**
 * Driven by jwt-role-ceiling-session.test.ts in a child process (better-auth is ESM-only, so jest cannot load it).
 * Runs the real better-auth router with an in-memory adapter and the production pieces of a QR sign-in (BS#3858):
 * `deviceSessionAuthOptions` (the session settings, hooks and `/device/token` after-hook), `definePayloadFor`,
 * `bearer()`, `jwt()` and `deviceAuthorization()`. A station manager signs in with a password, approves a device code,
 * and the JWTs that `GET /get-session` (`set-auth-jwt`) and `GET /token` mint are decoded for both sessions.
 *
 * Then, carrying the QR session (BS#3953): an anonymous sign-in, which loads the caller session before it creates one,
 * and a step-up password sign-in, which does not. Prints one JSON object.
 */
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { createAuthMiddleware } from 'better-auth/api';
import { anonymous, bearer, deviceAuthorization, jwt } from 'better-auth/plugins';
import { deviceSessionAuthOptions } from '../../../../shared/authentication/src/device-session-options';
import { definePayloadFor } from '../../../../shared/authentication/src/jwt-payload';
import { stepUpRevocationPlugin } from '../../../../shared/authentication/src/step-up-revocation-plugin';

const BASE = 'http://localhost:8082';
/** What `definePayload` found on the session row, one entry per mint. */
const seenCeilings: unknown[] = [];

const selectMemberRole = () => Promise.resolve({ role: 'stationManager' });
const onError = (error: unknown) => console.error(error);

const definePayload = definePayloadFor(selectMemberRole, onError);

type Row = { token: string; expiresAt: Date; deviceFlowExpiresAt?: Date | null; roleCeiling?: string | null };
const rows = { user: [], session: [] as Row[], account: [], verification: [], jwks: [], deviceCode: [] };
const sessionRow = (token: string) => rows.session.find((row) => row.token === token);
const readDeviceFlowCap = (token: string) => Promise.resolve(sessionRow(token)?.deviceFlowExpiresAt);
/** The caller session `create.before` was handed, one entry per session created. */
const callerSessions: unknown[] = [];
const deviceSession = deviceSessionAuthOptions({
  readDeviceFlowCap,
  onError: (_message, error) => onError(error),
  getErrorReporter: () => ({ captureException: onError }),
});

const auth = betterAuth({
  baseURL: `${BASE}/auth`,
  secret: 'a-test-secret-that-is-long-enough-for-better-auth-1234',
  database: memoryAdapter(rows),
  emailAndPassword: { enabled: true },
  rateLimit: { enabled: false },
  session: { ...deviceSession.session },
  user: {
    additionalFields: {
      capabilities: { type: 'string[]', required: false, defaultValue: ['editor'], input: false },
    },
  },
  databaseHooks: {
    session: {
      ...deviceSession.databaseHooks.session,
      create: {
        before: (data, ctx) => {
          callerSessions.push(ctx?.context.session?.session.token ?? null);
          return deviceSession.databaseHooks.session.create.before(data, ctx);
        },
      },
    },
  },
  hooks: { after: createAuthMiddleware((ctx) => deviceSession.afterDeviceToken(ctx)) },
  plugins: [
    anonymous(),
    stepUpRevocationPlugin(() => auth),
    bearer(),
    jwt({
      jwt: {
        definePayload: async (found) => {
          seenCeilings.push(found.session.roleCeiling ?? null);
          return definePayload(found);
        },
      },
    }),
    deviceAuthorization({ expiresIn: '5min', interval: '5s' }),
  ],
});

const call = async (path: string, init: { body?: unknown; headers?: Record<string, string> } = {}) => {
  const res = await auth.handler(
    new Request(`${BASE}/auth${path}`, {
      method: init.body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', origin: BASE, ...init.headers },
      body: init.body ? JSON.stringify(init.body) : undefined,
    })
  );
  if (!res.ok) {
    throw new Error(`${path} answered ${res.status}: ${await res.text()}`);
  }
  return res;
};

const claims = (token: string): unknown => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());

/** The JWTs both mint points hand a session, presented as a bearer token. */
const mintedFor = async (sessionToken: string) => {
  const headers = { authorization: `Bearer ${sessionToken}` };
  const fromGetSession = (await call('/get-session', { headers })).headers.get('set-auth-jwt') ?? '';
  const fromToken = ((await (await call('/token', { headers })).json()) as { token: string }).token;
  return { setAuthJwt: claims(fromGetSession), token: claims(fromToken) };
};

const email = 'manager@test.wxyc.org';
const password = 'testpassword123';
await call('/sign-up/email', { body: { email, password, name: 'manager' } });
const signIn = await call('/sign-in/email', { body: { email, password } });
const passwordToken = ((await signIn.json()) as { token: string }).token;
const approver = { authorization: `Bearer ${passwordToken}` };

const code = (await (await call('/device/code', { body: { client_id: 'dj-site' } })).json()) as {
  device_code: string;
  user_code: string;
};
await call(`/device?user_code=${code.user_code}`, { headers: approver });
await call('/device/approve', { body: { userCode: code.user_code }, headers: approver });
const grant = await call('/device/token', {
  body: {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    device_code: code.device_code,
    client_id: 'dj-site',
  },
});
const granted = (await grant.json()) as { access_token: string; expires_in: number };
const qrToken = granted.access_token;
const sessionCookie = grant.headers.getSetCookie().find((cookie) => cookie.startsWith('better-auth.session_token='));
const tokenResponse = { expiresIn: granted.expires_in, cookieMaxAge: sessionCookie?.match(/Max-Age=(\d+)/)?.[1] };

const password_ = await mintedFor(passwordToken);
const qr = await mintedFor(qrToken);
// The step-up below mints again, when the revocation reads the session it replaces.
const seenAtMint = [...seenCeilings];

const carryingQr = { authorization: `Bearer ${qrToken}` };
const hardCap = sessionRow(qrToken)?.deviceFlowExpiresAt?.getTime() ?? 0;
const tokenFrom = async (res: Response) => ((await res.json()) as { token: string }).token;

const derivedRow = sessionRow(await tokenFrom(await call('/sign-in/anonymous', { body: {}, headers: carryingQr })));
const derived = {
  roleCeiling: derivedRow?.roleCeiling,
  sharesHardCap: derivedRow?.deviceFlowExpiresAt?.getTime() === hardCap,
  expiresByCap: (derivedRow?.expiresAt.getTime() ?? Infinity) <= hardCap,
};

const steppedUpToken = await tokenFrom(
  await call('/sign-in/email', { body: { email, password }, headers: carryingQr })
);
const stepUp = {
  callerSessionAtHook: callerSessions.at(-1),
  roleCeiling: sessionRow(steppedUpToken)?.roleCeiling ?? null,
  qrSessionLeft: sessionRow(qrToken) !== undefined,
};

console.log(
  `RESULT ${JSON.stringify({ tokenResponse, seenCeilings: seenAtMint, password: password_, qr, derived, stepUp })}`
);
process.exit(0);
