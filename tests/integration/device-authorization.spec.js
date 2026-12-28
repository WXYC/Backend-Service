/**
 * RFC 8628 device-authorization integration spec for ADR 0008 (QR sign-in
 * for the shared control-room computer).
 *
 * Covers the full happy path (browser POSTs /device/code, polls
 * /device/token, iOS app authenticates and POSTs /device/approve, browser's
 * next poll returns a 12h session), the role gate (a `member`-role user
 * gets `access_denied` at /device/approve — the row is un-claimed and a
 * legitimate DJ can approve the same user_code), the deny path (a DJ
 * rejects their own pending code, browser sees `access_denied`), the
 * `slow_down` polling contract (RFC 8628 §3.5), the rolling-refresh
 * guard (getSession must not walk a 12h device-flow session back out to
 * the 7d default), the step-up sign-in that replaces a QR session
 * (BS#3862), and the revocation of a session the create hook did not stamp
 * (BS#3945).
 *
 * Coordinates with: shared/authentication/src/auth.definition.ts (plugin
 * registration + hooks + session.update.before cap),
 * shared/authentication/src/device-authorization.ts (extracted helpers),
 * apps/auth/app.ts (rate-limit wiring), and migration 0110
 * (auth_device_code substrate + auth_session.device_flow_expires_at) and
 * migration 0211 (auth_session.role_ceiling).
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const postgres = require('postgres');

const ORG_SLUG = process.env.DEFAULT_ORG_SLUG || 'test-org';

function getAuthBaseUrl() {
  if (process.env.BETTER_AUTH_URL) {
    try {
      return new URL(process.env.BETTER_AUTH_URL).toString().replace(/\/$/, '');
    } catch {
      // fall through
    }
  }
  const host = process.env.AUTH_HOST || 'localhost';
  const port = process.env.AUTH_PORT || process.env.CI_AUTH_PORT || 8083;
  return `http://${host}:${port}/auth`;
}

function makeSql() {
  return postgres({
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || process.env.CI_DB_PORT || '5433', 10),
    database: process.env.DB_NAME || 'wxyc_db',
    user: process.env.DB_USERNAME || 'test-user',
    password: process.env.DB_PASSWORD || 'test-pw',
    onnotice: () => {},
    max: 2,
  });
}

async function signIn(authBaseUrl, username, password = 'testpassword123') {
  const res = await fetch(`${authBaseUrl}/sign-in/username`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) throw new Error(`Sign-in failed for ${username}: ${res.status} ${await res.text()}`);
  const cookies = res.headers.getSetCookie();
  if (!cookies || cookies.length === 0) throw new Error('No session cookie returned by sign-in');
  return cookies.map((c) => c.split(';')[0].trim()).join('; ');
}

async function requestDeviceCode(authBaseUrl) {
  const res = await fetch(`${authBaseUrl}/device/code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: 'dj-site' }),
  });
  const body = await res.json();
  return { res, body };
}

async function pollDeviceToken(authBaseUrl, deviceCode) {
  const res = await fetch(`${authBaseUrl}/device/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: deviceCode,
      client_id: 'dj-site',
    }),
  });
  let body;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  return { res, body };
}

async function claimDeviceCode(authBaseUrl, cookie, userCode) {
  // GET /device?user_code=… is the claim step. The plugin's handler reads
  // the session from the request and, if the row has no userId, atomically
  // sets userId = session.user.id. /device/approve and /device/deny both
  // require the row to be claimed before they'll accept it.
  const res = await fetch(`${authBaseUrl}/device?user_code=${encodeURIComponent(userCode)}`, {
    method: 'GET',
    headers: { Cookie: cookie },
  });
  let body;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  return { res, body };
}

async function approveDeviceCode(authBaseUrl, cookie, userCode) {
  const res = await fetch(`${authBaseUrl}/device/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ userCode }),
  });
  let body;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  return { res, body };
}

async function denyDeviceCode(authBaseUrl, cookie, userCode) {
  const res = await fetch(`${authBaseUrl}/device/deny`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ userCode }),
  });
  let body;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  return { res, body };
}

// The session token inside a sign-in's signed `session_token` cookie.
function tokenFromCookie(cookie) {
  const match = cookie.match(/(?:__Secure-)?better-auth\.session_token=([^;]+)/);
  if (!match) throw new Error(`No session_token cookie in: ${cookie}`);
  return decodeURIComponent(match[1]).split('.')[0];
}

// Emailed-code sign-in: requests a code, reads it back, redeems it.
async function emailCodeSignIn(authBaseUrl, sql, email, extraHeaders = {}) {
  const headers = { 'Content-Type': 'application/json' };
  const sendRes = await fetch(`${authBaseUrl}/email-otp/send-verification-otp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ email, type: 'sign-in' }),
  });
  if (sendRes.status !== 200) {
    throw new Error(`OTP send failed for ${email}: ${sendRes.status}`);
  }
  // Stored as `<otp>:<attempts>`, in plain text outside production.
  const [{ value }] = await sql.unsafe(`SELECT value FROM auth_verification WHERE identifier = $1`, [
    `sign-in-otp-${email}`,
  ]);
  return fetch(`${authBaseUrl}/sign-in/email-otp`, {
    method: 'POST',
    headers: { ...headers, ...extraHeaders },
    body: JSON.stringify({ email, otp: value.split(':')[0] }),
  });
}

// Full QR flow: `username` approves, the browser's poll returns the session.
async function qrSignIn(authBaseUrl, username) {
  const { body: codeBody } = await requestDeviceCode(authBaseUrl);
  const approverCookie = await signIn(authBaseUrl, username);
  await claimDeviceCode(authBaseUrl, approverCookie, codeBody.user_code);
  await approveDeviceCode(authBaseUrl, approverCookie, codeBody.user_code);
  const { res, body } = await pollDeviceToken(authBaseUrl, codeBody.device_code);
  if (res.status !== 200) throw new Error(`QR sign-in failed for ${username}: ${res.status} ${JSON.stringify(body)}`);
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0].trim())
    .join('; ');
  return { token: body.access_token, cookie, approverCookie };
}

describe('QR device-authorization (ADR 0008)', () => {
  const authBaseUrl = getAuthBaseUrl();
  let sql;

  beforeAll(async () => {
    sql = makeSql();
  });

  afterAll(async () => {
    if (sql) await sql.end();
  });

  afterEach(async () => {
    // Drain any rows the test left behind — keeps the unique (device_code,
    // user_code) namespace clean for the next spec.
    await sql.unsafe(`DELETE FROM auth_device_code`);
  });

  test('pre-approval poll returns authorization_pending', async () => {
    // Documenting RFC 8628's interim polling response. Lives in its own
    // test (not in the happy path) so the second poll doesn't run inside
    // the plugin's `pollingInterval` (5s) window — the plugin sets
    // `lastPolledAt` on every /device/token call and returns `slow_down`
    // on any subsequent poll within the interval (routes.mjs:201). The
    // happy path's post-approval poll therefore runs against a fresh row.
    const { body: codeBody } = await requestDeviceCode(authBaseUrl);
    const { res: pendingRes, body: pendingBody } = await pollDeviceToken(authBaseUrl, codeBody.device_code);
    expect(pendingRes.status).toBe(400);
    expect(pendingBody?.error).toBe('authorization_pending');
  });

  test('slow_down: second poll within pollingInterval returns RFC 8628 slow_down (BS#1494 AC)', async () => {
    // The last acceptance criterion on #1494: /auth/device/token returns
    // the plugin's structured `slow_down` JSON body (400) when polled
    // faster than the 5s pollingInterval — NOT an HTTP 429 from
    // express-rate-limit, which would shadow it. express-rate-limit is
    // disabled under NODE_ENV=test (apps/auth/app.ts), so any 429 here
    // would be a regression in the plugin/limit wiring.
    const { body: codeBody } = await requestDeviceCode(authBaseUrl);
    const { res: firstRes, body: firstBody } = await pollDeviceToken(authBaseUrl, codeBody.device_code);
    expect(firstRes.status).toBe(400);
    expect(firstBody?.error).toBe('authorization_pending');
    // Second poll immediately — inside the plugin's 5s interval.
    const { res: secondRes, body: secondBody } = await pollDeviceToken(authBaseUrl, codeBody.device_code);
    expect(secondRes.status).toBe(400);
    expect(secondBody?.error).toBe('slow_down');
  });

  test('happy path: DJ approves, browser receives a 12h session', async () => {
    const { res: codeRes, body: codeBody } = await requestDeviceCode(authBaseUrl);
    expect(codeRes.status).toBe(200);
    expect(typeof codeBody.device_code).toBe('string');
    expect(typeof codeBody.user_code).toBe('string');
    expect(codeBody.verification_uri).toBe('https://dj.wxyc.org/device-auth');

    // iOS scans the QR. /device claims the code (sets userId = DJ's id),
    // then /device/approve flips status to approved.
    const djCookie = await signIn(authBaseUrl, 'test_dj1');
    const { res: claimRes } = await claimDeviceCode(authBaseUrl, djCookie, codeBody.user_code);
    expect(claimRes.status).toBe(200);
    const { res: approveRes } = await approveDeviceCode(authBaseUrl, djCookie, codeBody.user_code);
    expect(approveRes.status).toBe(200);

    // Browser's next poll → 200 with a 12h session.
    const t0 = Date.now();
    const { res: tokenRes, body: tokenBody } = await pollDeviceToken(authBaseUrl, codeBody.device_code);
    expect(tokenRes.status).toBe(200);
    expect(typeof tokenBody.access_token).toBe('string');
    expect(tokenBody.token_type).toBe('Bearer');
    expect(tokenBody.expires_in).toBe(12 * 60 * 60);

    // WXYC/dj-site#841: the shared control-room browser signs in off the
    // session *cookie*, not the bearer `access_token` body. The plugin's token
    // route only setNewSession()s (no setSessionCookie — it's an OAuth token
    // endpoint), so our /device/token after-hook must emit the session cookie,
    // clamped to the same 12h ceiling as the DB row (ADR 0008). Without it the
    // poll 200s but the browser never establishes a session and hangs on /login.
    // Prefix-agnostic: better-auth prepends `__Secure-` only when the auth base
    // is https (prod); the e2e/test env is http so the name is unprefixed here.
    // Matching both keeps the assertion honest if a future harness runs secure.
    const tokenSetCookies = tokenRes.headers.getSetCookie();
    const sessionCookie = tokenSetCookies.find((c) => /^(?:__Secure-)?better-auth\.session_token=/.test(c));
    expect(sessionCookie).toBeDefined();
    // Non-empty signed value, and 12h (43200s) max-age so cookie and DB agree.
    expect(sessionCookie).toMatch(/^(?:__Secure-)?better-auth\.session_token=.+/);
    expect(sessionCookie).toMatch(/Max-Age=43200\b/i);

    // The row carries all three from its INSERT (session.create.before), so
    // they are there as soon as /device/token returns.
    const rows = await sql.unsafe(
      `SELECT expires_at, device_flow_expires_at, role_ceiling FROM auth_session WHERE token = $1`,
      [tokenBody.access_token]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].role_ceiling).toBe('dj');
    const expiresAtMs = new Date(rows[0].expires_at).getTime();
    const deviceFlowMs = new Date(rows[0].device_flow_expires_at).getTime();
    const targetMs = t0 + 12 * 60 * 60 * 1000;
    // Allow ±15s slack for the request round-trip between t0 and the insert.
    expect(expiresAtMs).toBeGreaterThan(targetMs - 15_000);
    expect(expiresAtMs).toBeLessThan(targetMs + 15_000);
    // device_flow_expires_at IS the cap — if it drifts from expires_at at
    // mint time, we'd let the very first refresh legitimately extend past
    // the ADR's ceiling.
    expect(deviceFlowMs).toBe(expiresAtMs);

    // The hard cap is a server-side field: /get-session does not return it.
    const sessionRes = await fetch(`${authBaseUrl}/get-session`, {
      headers: { Authorization: `Bearer ${tokenBody.access_token}` },
    });
    const { session } = await sessionRes.json();
    expect(session.roleCeiling).toBe('dj');
    expect(session).not.toHaveProperty('deviceFlowExpiresAt');

    // Clean up the session row so we don't leak across specs.
    await sql.unsafe(`DELETE FROM auth_session WHERE token = $1`, [tokenBody.access_token]);
  });

  describe('a session the create hook did not stamp (BS#3945)', () => {
    // The auth server is a separate process, so the stamp is undone in the database: the trigger turns the insert of a
    // stamped QR session into the row a skipped stamp would leave (no ceiling, no cap, a year-long expiry).
    beforeAll(async () => {
      await sql.unsafe(`
        CREATE OR REPLACE FUNCTION unstamp_qr_session() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          NEW.role_ceiling := NULL;
          NEW.device_flow_expires_at := NULL;
          NEW.expires_at := NEW.expires_at + interval '365 days';
          RETURN NEW;
        END $$`);
      // A run killed before afterAll leaves the trigger behind.
      await sql.unsafe(`DROP TRIGGER IF EXISTS unstamp_qr_session ON auth_session`);
      await sql.unsafe(`
        CREATE TRIGGER unstamp_qr_session BEFORE INSERT ON auth_session FOR EACH ROW
        WHEN (NEW.device_flow_expires_at IS NOT NULL) EXECUTE FUNCTION unstamp_qr_session()`);
    });

    afterAll(async () => {
      await sql.unsafe(`DROP TRIGGER IF EXISTS unstamp_qr_session ON auth_session`);
      await sql.unsafe(`DROP FUNCTION IF EXISTS unstamp_qr_session()`);
    });

    test('/device/token revokes it, sets no cookie and answers server_error', async () => {
      const { body: codeBody } = await requestDeviceCode(authBaseUrl);
      const approverCookie = await signIn(authBaseUrl, 'test_dj1');
      await claimDeviceCode(authBaseUrl, approverCookie, codeBody.user_code);
      await approveDeviceCode(authBaseUrl, approverCookie, codeBody.user_code);
      const sessionIds = async () =>
        (
          await sql.unsafe(`
            SELECT s.id FROM auth_session s JOIN auth_user u ON u.id = s.user_id
            WHERE u.username = 'test_dj1' ORDER BY s.id`)
        ).map((row) => row.id);
      const before = await sessionIds();

      const { res, body } = await pollDeviceToken(authBaseUrl, codeBody.device_code);

      expect(res.status).toBe(500);
      expect(body).toMatchObject({ error: 'server_error' });
      expect(body.access_token).toBeUndefined();
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(await sessionIds()).toEqual(before);
    });
  });

  // BS#3857: the role ceiling is the privilege boundary of a QR session, so it
  // is checked against the persisted row. This is also the only proof that
  // better-auth hands `ctx.path === '/device/token'` to session.create.before.
  describe('role ceiling (BS#3857)', () => {
    const createdTokens = [];

    async function roleCeilingOf(token) {
      const rows = await sql.unsafe(`SELECT role_ceiling FROM auth_session WHERE token = $1`, [token]);
      expect(rows).toHaveLength(1);
      return rows[0].role_ceiling;
    }

    afterEach(async () => {
      for (const token of createdTokens.splice(0)) {
        await sql.unsafe(`DELETE FROM auth_session WHERE token = $1`, [token]);
      }
    });

    test.each(['test_dj1', 'test_station_manager'])(
      'a QR session approved by %s is capped at dj; their password session is not capped',
      async (username) => {
        const { token, approverCookie } = await qrSignIn(authBaseUrl, username);
        const passwordToken = tokenFromCookie(approverCookie);
        createdTokens.push(token, passwordToken);

        expect(await roleCeilingOf(token)).toBe('dj');
        expect(await roleCeilingOf(passwordToken)).toBeNull();
      }
    );

    test('an emailed-code session is not capped', async () => {
      const res = await emailCodeSignIn(authBaseUrl, sql, 'test_dj1@wxyc.org');
      expect(res.status).toBe(200);
      const { token } = await res.json();
      createdTokens.push(token);

      expect(await roleCeilingOf(token)).toBeNull();
    });

    // The same statement is run by hand once after the deploy, so it is read
    // from the migration and run twice.
    test('the 0211 backfill caps only live, uncapped QR sessions', async () => {
      const migration = fs.readFileSync(
        path.join(__dirname, '../../shared/database/src/migrations/0211_auth-session-role-ceiling.sql'),
        'utf8'
      );
      const backfill = migration.match(/^UPDATE "auth_session".*;$/m)[0];
      const [{ id: userId }] = await sql.unsafe(`SELECT id FROM auth_user WHERE username = 'test_dj1'`);
      const hour = 60 * 60 * 1000;
      const rows = [
        { name: 'live-qr', expiresIn: hour, qr: true, before: null, after: 'dj' },
        { name: 'expired-qr', expiresIn: -hour, qr: true, before: null, after: null },
        { name: 'live-password', expiresIn: hour, qr: false, before: null, after: null },
        { name: 'already-capped-qr', expiresIn: hour, qr: true, before: 'member', after: 'member' },
      ].map((row) => ({ ...row, token: `backfill-${row.name}-${Date.now()}` }));
      for (const row of rows) {
        const expiresAt = new Date(Date.now() + row.expiresIn);
        createdTokens.push(row.token);
        await sql.unsafe(
          `INSERT INTO auth_session (id, user_id, token, expires_at, device_flow_expires_at, role_ceiling)
           VALUES ($1, $2, $1, $3, $4, $5)`,
          [row.token, userId, expiresAt, row.qr ? expiresAt : null, row.before]
        );
      }

      await sql.unsafe(backfill);
      await sql.unsafe(backfill);

      for (const row of rows) {
        expect([row.name, await roleCeilingOf(row.token)]).toEqual([row.name, row.after]);
      }
    });

    // A QR session must not lift its own cap through /update-session, which the
    // BS#3859 guard refuses before better-auth sees the request.
    test.each([
      ['cookie', null],
      ['cookie', 'stationManager'],
      ['bearer', null],
      ['bearer', 'stationManager'],
    ])('POST /update-session by %s with roleCeiling %s leaves the cap in place', async (auth, roleCeiling) => {
      const { token, cookie, approverCookie } = await qrSignIn(authBaseUrl, 'test_dj1');
      createdTokens.push(token, tokenFromCookie(approverCookie));

      const res = await fetch(`${authBaseUrl}/update-session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: new URL(authBaseUrl).origin,
          ...(auth === 'cookie' ? { Cookie: cookie } : { Authorization: `Bearer ${token}` }),
        },
        body: JSON.stringify({ roleCeiling }),
      });

      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('ROLE_CAPPED_SESSION');
      expect(await roleCeilingOf(token)).toBe('dj');
    });

    // `session.additionalFields.roleCeiling.input: false` stands behind the
    // guard, so it is checked on a session the guard lets through. 400 (not
    // 401/403) shows the request authenticated and better-auth refused it.
    test.each([null, 'stationManager'])(
      'POST /update-session with roleCeiling %s is refused by better-auth itself',
      async (roleCeiling) => {
        const cookie = await signIn(authBaseUrl, 'test_dj1');
        createdTokens.push(tokenFromCookie(cookie));

        const res = await fetch(`${authBaseUrl}/update-session`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: new URL(authBaseUrl).origin, Cookie: cookie },
          body: JSON.stringify({ roleCeiling }),
        });

        expect(res.status).toBe(400);
        expect(await roleCeilingOf(tokenFromCookie(cookie))).toBeNull();
      }
    );
  });

  // BS#3859: the ceiling is enforced on the routes that authorize from the
  // database or change the account, whoever approved the QR code.
  describe('role-capped sessions (BS#3859)', () => {
    const REFUSAL = {
      error: "This QR sign-in can't do that. Confirm it's you with your password or an emailed code.",
      code: 'ROLE_CAPPED_SESSION',
    };
    const APPROVERS = ['test_station_manager', 'test_dj1'];
    const qr = {};
    let dj2;
    let managerId;

    // `status` is what the station manager's password session gets: past the guard and the role checks.
    const GUARDED = [
      { path: '/admin/list-users', status: 200 },
      { path: '/admin/impersonate-user', body: () => ({ userId: dj2.userId }), status: 200 },
      { path: '/admin/set-role', body: () => ({ userId: dj2.userId, role: 'user' }), status: 200 },
      { path: '/admin/provision-user', body: () => ({}), status: 400 },
      {
        path: '/organization/update-member-role',
        body: () => ({ memberId: dj2.memberId, organizationId: dj2.organizationId, role: 'dj' }),
        status: 200,
      },
      { path: '/list-sessions', status: 200 },
      // Email change by emailed code is off in this deployment, so better-auth's own 400 shows the request arrived.
      { path: '/email-otp/request-email-change', body: () => ({ newEmail: 'bs3859@wxyc.org' }), status: 400 },
      // No such client: the authorize handler redirects to the error page.
      { path: '/oauth2/authorize?client_id=bs3859&response_type=code', status: 302 },
    ];

    const headersFor = (auth, session) =>
      auth === 'cookie' ? { Cookie: session.cookie } : { Authorization: `Bearer ${session.token}` };

    async function call(headers, path, body) {
      const res = await fetch(`${authBaseUrl}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', Origin: new URL(authBaseUrl).origin, ...headers },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'manual',
      });
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return { status: res.status, body: json };
    }

    // `fetch` resolves dot segments before sending, so this one goes over `http.request`.
    function rawStatus(path, headers) {
      const base = new URL(authBaseUrl);
      return new Promise((resolve, reject) => {
        const req = http.request(
          { host: base.hostname, port: base.port, path: `${base.pathname}${path}`, headers },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          }
        );
        req.on('error', reject);
        req.end();
      });
    }

    beforeAll(async () => {
      [dj2] = await sql.unsafe(
        `SELECT m.user_id AS "userId", m.id AS "memberId", m.organization_id AS "organizationId"
         FROM auth_member m
         JOIN auth_user u ON u.id = m.user_id
         JOIN auth_organization o ON o.id = m.organization_id
         WHERE u.username = 'test_dj2' AND o.slug = $1`,
        [ORG_SLUG]
      );
      [{ id: managerId }] = await sql.unsafe(`SELECT id FROM auth_user WHERE username = 'test_station_manager'`);
      for (const username of APPROVERS) {
        const session = await qrSignIn(authBaseUrl, username);
        qr[username] = { ...session, password: { cookie: session.approverCookie } };
        qr[username].password.token = tokenFromCookie(session.approverCookie);
      }
    });

    afterAll(async () => {
      const tokens = Object.values(qr).flatMap((s) => [s.token, s.password.token]);
      await sql.unsafe(`DELETE FROM auth_session WHERE token = ANY($1::text[]) OR impersonated_by = $2`, [
        tokens,
        managerId,
      ]);
      await sql.unsafe(`UPDATE auth_user SET role = NULL WHERE id = $1`, [dj2.userId]);
    });

    describe.each(APPROVERS)('a QR session approved by %s', (username) => {
      test.each(GUARDED)('is refused $path by cookie and by bearer', async ({ path, body }) => {
        for (const auth of ['cookie', 'bearer']) {
          const res = await call(headersFor(auth, qr[username]), path, body?.());
          expect([auth, res.status, res.body]).toEqual([auth, 403, REFUSAL]);
        }
      });
    });

    test.each(GUARDED)("the station manager's password session still reaches $path", async ({ path, body, status }) => {
      for (const auth of ['cookie', 'bearer']) {
        const res = await call(headersFor(auth, qr.test_station_manager.password), path, body?.());
        expect([auth, res.status]).toEqual([auth, status]);
      }
    });

    test('a refused impersonation creates no session (BS#3953)', async () => {
      const sessionsOfDj2 = () =>
        sql.unsafe(`SELECT id FROM auth_session WHERE user_id = $1 ORDER BY id`, [dj2.userId]);
      const before = [...(await sessionsOfDj2())];

      for (const auth of ['cookie', 'bearer']) {
        const res = await call(headersFor(auth, qr.test_station_manager), '/admin/impersonate-user', {
          userId: dj2.userId,
        });
        expect([auth, res.status]).toEqual([auth, 403]);
      }
      expect([...(await sessionsOfDj2())]).toEqual(before);
    });

    // The anonymous sign-in loads the caller session before it creates one, so it shows the copy against the real row.
    test.each(['cookie', 'bearer'])(
      'a session created from a QR session by %s carries its cap (BS#3953)',
      async (auth) => {
        const capOf = async (token) => {
          const [row] = await sql.unsafe(
            `SELECT user_id, role_ceiling, device_flow_expires_at, expires_at FROM auth_session WHERE token = $1`,
            [token]
          );
          return row;
        };
        const res = await call(headersFor(auth, qr.test_dj1), '/sign-in/anonymous', {});
        expect(res.status).toBe(200);
        const caller = await capOf(qr.test_dj1.token);
        const derived = await capOf(res.body.token);
        try {
          expect(derived.role_ceiling).toBe(caller.role_ceiling);
          expect(derived.device_flow_expires_at).toEqual(caller.device_flow_expires_at);
          expect(derived.expires_at.getTime()).toBeLessThanOrEqual(caller.device_flow_expires_at.getTime());
        } finally {
          await sql.unsafe(`DELETE FROM auth_user WHERE id = $1`, [derived.user_id]);
        }
      }
    );

    test('a path better-auth would resolve onto an admin route is refused too', async () => {
      const path = '/x/../admin/list-users';
      const { token, password } = qr.test_station_manager;

      expect(await rawStatus(path, { Authorization: `Bearer ${password.token}` })).toBe(200);
      expect(await rawStatus(path, { Authorization: `Bearer ${token}` })).toBe(403);
    });

    test('refused admin and organization calls are audited', async () => {
      const refused = [
        ['admin.impersonate-user', '/admin/impersonate-user', { userId: dj2.userId }],
        ['admin.set-role', '/admin/set-role', { userId: dj2.userId, role: 'user' }],
        [
          'organization.update-member-role',
          '/organization/update-member-role',
          { memberId: dj2.memberId, organizationId: dj2.organizationId, role: 'dj' },
        ],
      ];
      for (const [action, path, body] of refused) {
        const [{ now }] = await sql.unsafe(`SELECT now()::text AS now`);
        await call(headersFor('bearer', qr.test_station_manager), path, body);

        // The audit write happens after the response, so poll for it.
        let rows = [];
        for (let attempt = 0; rows.length === 0 && attempt < 20; attempt += 1) {
          rows = await sql.unsafe(
            `SELECT outcome, error_code FROM account_audit_event
             WHERE action = $1 AND actor_user_id = $2 AND occurred_at >= $3::timestamptz`,
            [action, managerId, now]
          );
          if (rows.length === 0) {
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
        }
        expect([action, [...rows]]).toEqual([action, [{ outcome: 403, error_code: 'ROLE_CAPPED_SESSION' }]]);
      }
    });

    // better-auth's OIDC after-hook resumes a pending authorization, named by a signed cookie that an anonymous
    // caller can get, on any response that sets the session cookie. /get-session does for every QR session.
    test('a pending OIDC authorization is resumed by a sign-in, never by a QR session', async () => {
      const clientId = 'bs3859-resume';
      const redirectUri = 'https://bs3859.wxyc.invalid/callback';
      const [{ id: userId }] = await sql.unsafe(`SELECT id FROM auth_user WHERE username = 'test_dj1'`);
      const [{ now }] = await sql.unsafe(`SELECT now()::text AS now`);
      const codeRows = async () => {
        const [{ count }] = await sql.unsafe(
          `SELECT count(*)::int AS count FROM auth_verification
           WHERE strpos(value, $1) > 0 AND strpos(value, $2) > 0`,
          [clientId, userId]
        );
        return count;
      };
      try {
        await sql.unsafe(
          `INSERT INTO auth_oauth_application (id, name, client_id, redirect_urls, type)
           VALUES ($1, $1, $1, $2, 'public')`,
          [clientId, redirectUri]
        );
        const query = new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: 'code',
          scope: 'openid',
          code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
          code_challenge_method: 'S256',
        });
        const anonymous = await fetch(`${authBaseUrl}/oauth2/authorize?${query}`, { redirect: 'manual' });
        const prompt = anonymous.headers.getSetCookie().find((c) => c.startsWith('oidc_login_prompt='));
        expect(prompt).toBeDefined();
        const promptPair = prompt.split(';')[0];

        const qrSession = await qrSignIn(authBaseUrl, 'test_dj1');
        const res = await call({ Cookie: `${qrSession.cookie}; ${promptPair}` }, '/get-session');

        expect([res.status, res.body?.user?.id, res.body?.redirect]).toEqual([200, userId, undefined]);
        expect(await codeRows()).toBe(0);

        // An audited, refused route reads the session before the guard runs. With the cookie still on the request
        // that read throws: the answer was 500, and the audit row named no actor.
        const refused = await call({ Cookie: `${qrSession.cookie}; ${promptPair}` }, '/admin/set-role', {
          userId: dj2.userId,
          role: 'user',
        });
        expect([refused.status, refused.body]).toEqual([403, REFUSAL]);
        // The audit write happens after the response, so poll for it.
        let audited = [];
        for (let attempt = 0; audited.length === 0 && attempt < 20; attempt += 1) {
          audited = await sql.unsafe(
            `SELECT actor_user_id, outcome, error_code FROM account_audit_event
             WHERE action = 'admin.set-role' AND occurred_at >= $1::timestamptz`,
            [now]
          );
          if (audited.length === 0) {
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
        }
        expect([...audited]).toEqual([{ actor_user_id: userId, outcome: 403, error_code: 'ROLE_CAPPED_SESSION' }]);
        expect(await codeRows()).toBe(0);

        // The control: the same cookie on a password sign-in does resume. The status is not asserted, since a
        // database-registered client needs a consent page and this deployment has none.
        await call({ Cookie: promptPair }, '/sign-in/username', { username: 'test_dj1', password: 'testpassword123' });

        expect(await codeRows()).toBe(1);
      } finally {
        await sql.unsafe(`DELETE FROM auth_verification WHERE strpos(value, $1) > 0`, [clientId]);
        await sql.unsafe(`DELETE FROM auth_oauth_application WHERE client_id = $1`, [clientId]);
        await sql.unsafe(`DELETE FROM auth_session WHERE user_id = $1 AND created_at >= $2::timestamptz`, [
          userId,
          now,
        ]);
      }
    });

    test('the step-up sign-in routes, open routes and sign-out stay available', async () => {
      const session = await qrSignIn(authBaseUrl, 'test_dj1');
      const headers = headersFor('cookie', session);

      const open = [
        ['/get-session'],
        ['/organization/list-members?organizationId=' + dj2.organizationId],
        ['/update-user', { appSkin: 'modern-light' }],
        ['/email-otp/send-verification-otp', { email: 'test_dj1@wxyc.org', type: 'sign-in' }],
        ['/revoke-session', { token: 'bs3859-no-such-token' }],
        ['/sign-out', {}],
      ];
      for (const [path, body] of open) {
        const res = await call(headers, path, body);
        expect([path, res.status]).toEqual([path, 200]);
      }
      // A step-up sign-in deletes the QR session it carries (BS#3862), so it gets a QR session of its own.
      const steppingUp = await qrSignIn(authBaseUrl, 'test_dj1');
      const signedIn = await call(headersFor('cookie', steppingUp), '/sign-in/username', {
        username: 'test_dj1',
        password: 'testpassword123',
      });
      expect(signedIn.status).toBe(200);
      await sql.unsafe(`DELETE FROM auth_session WHERE token = ANY($1::text[])`, [
        [tokenFromCookie(session.approverCookie), tokenFromCookie(steppingUp.approverCookie), signedIn.body.token],
      ]);
      // A left-over code would be read in place of the next one by the emailed-code test above.
      await sql.unsafe(`DELETE FROM auth_verification WHERE identifier = 'sign-in-otp-test_dj1@wxyc.org'`);
    });
  });

  // BS#3858: the ceiling reaches the token. CI runs the API under AUTH_BYPASS, so this asserts the minted claims;
  // the refusal they cause is covered by the middleware unit tests.
  describe('JWT of a QR session (BS#3858)', () => {
    const claimsOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());

    // Both mint points: `GET /token` and the `set-auth-jwt` header on `GET /get-session`.
    async function mintedFor(headers) {
      const tokenRes = await fetch(`${authBaseUrl}/token`, { headers });
      expect(tokenRes.status).toBe(200);
      const sessionRes = await fetch(`${authBaseUrl}/get-session`, { headers });
      expect(sessionRes.status).toBe(200);
      return [claimsOf((await tokenRes.json()).token), claimsOf(sessionRes.headers.get('set-auth-jwt'))];
    }

    test.each([
      ['test_station_manager', 'stationManager'],
      ['test_music_director', 'musicDirector'],
      ['test_dj1', 'dj'],
    ])('a QR session approved by %s is minted as dj with no capabilities', async (username, role) => {
      const [{ capabilities }] = await sql.unsafe(`SELECT capabilities FROM auth_user WHERE username = $1`, [username]);
      await sql.unsafe(`UPDATE auth_user SET capabilities = ARRAY['editor'] WHERE username = $1`, [username]);
      const sessions = [];
      try {
        const { token, cookie, approverCookie } = await qrSignIn(authBaseUrl, username);
        sessions.push(token, tokenFromCookie(approverCookie));

        for (const headers of [{ Cookie: cookie }, { Authorization: `Bearer ${token}` }]) {
          for (const claims of await mintedFor(headers)) {
            expect(claims).toMatchObject({ role: 'dj', roleCeiling: 'dj', capabilities: [] });
          }
        }
        for (const claims of await mintedFor({ Cookie: approverCookie })) {
          expect(claims).toMatchObject({ role, capabilities: ['editor'] });
          expect(claims).not.toHaveProperty('roleCeiling');
        }
      } finally {
        await sql.unsafe(`UPDATE auth_user SET capabilities = $1 WHERE username = $2`, [capabilities, username]);
        await sql.unsafe(`DELETE FROM auth_session WHERE token = ANY($1)`, [sessions]);
      }
    });
  });

  // BS#3862: signing in again with a password or an emailed code, without
  // signing out, replaces the QR session the request carried.
  describe('step-up sign-in (BS#3862)', () => {
    const createdTokens = [];
    const password = 'testpassword123';
    const signInBy = {
      username: (username, headers) => postSignIn('/sign-in/username', { username, password }, headers),
      email: (username, headers) => postSignIn('/sign-in/email', { email: `${username}@wxyc.org`, password }, headers),
      'emailed code': (username, headers) => emailCodeSignIn(authBaseUrl, sql, `${username}@wxyc.org`, headers),
    };

    function postSignIn(route, body, headers) {
      return fetch(`${authBaseUrl}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
    }

    // What a browser (cookie) or an API client (bearer) sends with the sign-in.
    const carrying = (transport, { token, cookie }) => ({
      Origin: new URL(authBaseUrl).origin,
      ...(transport === 'cookie' ? { Cookie: cookie } : { Authorization: `Bearer ${token}` }),
    });

    async function qrSession(username) {
      const qr = await qrSignIn(authBaseUrl, username);
      createdTokens.push(qr.token, tokenFromCookie(qr.approverCookie));
      return qr;
    }

    const sessionRows = (token) => sql.unsafe(`SELECT role_ceiling FROM auth_session WHERE token = $1`, [token]);

    afterEach(async () => {
      for (const token of createdTokens.splice(0)) {
        await sql.unsafe(`DELETE FROM auth_session WHERE token = $1`, [token]);
      }
    });

    test.each(
      ['username', 'email', 'emailed code'].flatMap((method) => [
        [method, 'cookie'],
        [method, 'bearer'],
      ])
    )('a sign-in by %s carrying the QR %s replaces the QR session with an uncapped one', async (method, transport) => {
      const qr = await qrSession('test_station_manager');

      const res = await signInBy[method]('test_station_manager', carrying(transport, qr));

      expect(res.status).toBe(200);
      const cookie = res.headers
        .getSetCookie()
        .map((c) => c.split(';')[0].trim())
        .join('; ');
      const token = tokenFromCookie(cookie);
      createdTokens.push(token);
      expect(await sessionRows(qr.token)).toHaveLength(0);
      expect(await sessionRows(token)).toEqual([{ role_ceiling: null }]);

      const jwtRes = await fetch(`${authBaseUrl}/token`, { headers: { Cookie: cookie } });
      expect(jwtRes.status).toBe(200);
      const jwt = (await jwtRes.json()).token;
      const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
      expect(claims.role).toBe('stationManager');
      expect(claims.roleCeiling ?? null).toBeNull();
    });

    test.each(['cookie', 'bearer'])(
      "another user's sign-in carrying a QR %s leaves that QR session alone",
      async (transport) => {
        const qr = await qrSession('test_dj1');

        const res = await signInBy.username('test_dj2', carrying(transport, qr));

        expect(res.status).toBe(200);
        createdTokens.push((await res.json()).token);
        expect(await sessionRows(qr.token)).toEqual([{ role_ceiling: 'dj' }]);
      }
    );

    test('a failed sign-in leaves the QR session alone', async () => {
      const qr = await qrSession('test_dj1');

      const res = await postSignIn(
        '/sign-in/username',
        { username: 'test_dj1', password: 'not-the-password' },
        carrying('cookie', qr)
      );

      expect(res.status).toBe(401);
      expect(await sessionRows(qr.token)).toHaveLength(1);
    });

    // The expiry is pulled in first, so a read that rolled the carried session
    // forward would show.
    test('a sign-in carrying an uncapped session of the same user leaves it as it was', async () => {
      const cookie = await signIn(authBaseUrl, 'test_dj1');
      const earlier = tokenFromCookie(cookie);
      createdTokens.push(earlier);
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
      await sql.unsafe(`UPDATE auth_session SET expires_at = $1 WHERE token = $2`, [expiresAt, earlier]);

      const res = await signInBy.username('test_dj1', carrying('cookie', { cookie }));

      expect(res.status).toBe(200);
      createdTokens.push((await res.json()).token);
      const [row] = await sql.unsafe(`SELECT expires_at FROM auth_session WHERE token = $1`, [earlier]);
      expect(new Date(row.expires_at).getTime()).toBe(expiresAt.getTime());
    });
  });

  test('POST /update-session cannot write the device-flow cap', async () => {
    const cookie = await signIn(authBaseUrl, 'test_dj1');
    const token = tokenFromCookie(cookie);

    const res = await fetch(`${authBaseUrl}/update-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: new URL(authBaseUrl).origin, Cookie: cookie },
      body: JSON.stringify({ deviceFlowExpiresAt: new Date(Date.now() + 60_000).toISOString() }),
    });

    expect(res.status).toBe(400);
    const [row] = await sql.unsafe(`SELECT device_flow_expires_at FROM auth_session WHERE token = $1`, [token]);
    expect(row.device_flow_expires_at).toBeNull();
    await sql.unsafe(`DELETE FROM auth_session WHERE token = $1`, [token]);
  });

  test('rolling refresh: /get-session cannot walk a 12h device-flow session past its cap (B3)', async () => {
    // The bug the reviewer flagged: better-auth's getSession fires
    // `internalAdapter.updateSession(token, {expiresAt: now + expiresIn})`
    // whenever the row is past `updateAge` (1d). For a session clamped to
    // 12h, `(mint + 12h) - 7d + 1d ≤ now` is TRUE immediately, so the
    // very first getSession call would try to walk expires_at back out to
    // 7 days. The databaseHooks.session.update.before cap must clamp the
    // write back down to device_flow_expires_at.
    //
    // The test:
    //   1. Fake up an already-clamped device-flow session on an existing
    //      user. We backdate `updated_at` to `now - 2d` (older than the
    //      1d updateAge) so getSession's refresh math triggers on the
    //      very next read.
    //   2. Call /get-session with Bearer <token>.
    //   3. Re-read the row; assert expires_at is still ≈ cap, not now + 7d.
    const users = await sql.unsafe(`SELECT id FROM auth_user WHERE username = 'test_dj1' LIMIT 1`);
    expect(users).toHaveLength(1);
    const userId = users[0].id;

    const token = `qr-refresh-test-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
    const now = Date.now();
    const cap = new Date(now + 12 * 60 * 60 * 1000);
    const updatedAt = new Date(now - 2 * 24 * 60 * 60 * 1000);
    const sessionId = `sess-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
    await sql.unsafe(
      `INSERT INTO auth_session (id, user_id, token, expires_at, device_flow_expires_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $4, $5, $5)`,
      [sessionId, userId, token, cap, updatedAt]
    );

    const res = await fetch(`${authBaseUrl}/get-session`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);

    const rows = await sql.unsafe(`SELECT expires_at FROM auth_session WHERE token = $1`, [token]);
    expect(rows).toHaveLength(1);
    const nowExpiresAtMs = new Date(rows[0].expires_at).getTime();
    // Absolute upper bound: cap + 1s slack for postgres round-trip. If the
    // refresh went through unclamped, nowExpiresAtMs would be roughly now
    // + 7d = cap + 6.5d.
    expect(nowExpiresAtMs).toBeLessThanOrEqual(cap.getTime() + 1000);

    await sql.unsafe(`DELETE FROM auth_session WHERE token = $1`, [token]);
  });

  test('member-denied path: member at /device/approve gets access_denied, DJ can still approve same code (S1)', async () => {
    const { body: codeBody } = await requestDeviceCode(authBaseUrl);

    const memberCookie = await signIn(authBaseUrl, 'test_member');
    // Member claims first (the plugin's own /device claim step always
    // succeeds — it doesn't know about the role gate, which fires at
    // /device/approve).
    const { res: memberClaimRes } = await claimDeviceCode(authBaseUrl, memberCookie, codeBody.user_code);
    expect(memberClaimRes.status).toBe(200);
    const { res: approveRes, body: approveBody } = await approveDeviceCode(
      authBaseUrl,
      memberCookie,
      codeBody.user_code
    );
    expect(approveRes.status).toBe(403);
    expect(approveBody?.error).toBe('access_denied');

    // The role-gate rejection resets the row's userId (the S1 fix) so the
    // legitimate DJ can claim + approve the same user_code before it TTLs.
    // Without that reset, /device/approve would 403 on the DJ too, because
    // the plugin requires `deviceCodeRecord.userId === session.user.id`.
    const djCookie = await signIn(authBaseUrl, 'test_dj1');
    const { res: djClaimRes } = await claimDeviceCode(authBaseUrl, djCookie, codeBody.user_code);
    expect(djClaimRes.status).toBe(200);
    const { res: djApproveRes } = await approveDeviceCode(authBaseUrl, djCookie, codeBody.user_code);
    expect(djApproveRes.status).toBe(200);

    // Browser's next poll now returns a 12h session — sequenced far enough
    // apart from any prior poll on this device_code to avoid slow_down.
    const { res: pollRes, body: pollBody } = await pollDeviceToken(authBaseUrl, codeBody.device_code);
    expect(pollRes.status).toBe(200);
    expect(typeof pollBody.access_token).toBe('string');

    await sql.unsafe(`DELETE FROM auth_session WHERE token = $1`, [pollBody.access_token]);
  });

  test('deny path: DJ denies their own claimed code, browser sees access_denied', async () => {
    const { body: codeBody } = await requestDeviceCode(authBaseUrl);

    const djCookie = await signIn(authBaseUrl, 'test_dj1');
    const { res: claimRes } = await claimDeviceCode(authBaseUrl, djCookie, codeBody.user_code);
    expect(claimRes.status).toBe(200);
    const { res: denyRes } = await denyDeviceCode(authBaseUrl, djCookie, codeBody.user_code);
    expect(denyRes.status).toBe(200);

    const { res: pollRes, body: pollBody } = await pollDeviceToken(authBaseUrl, codeBody.device_code);
    expect(pollRes.status).toBe(400);
    expect(pollBody?.error).toBe('access_denied');
  });
});
