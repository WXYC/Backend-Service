/**
 * Integration tests for the capability-assignment check (BS#3570) on the
 * better-auth admin plugin routes that can write `auth_user.capabilities`:
 * `/admin/update-user` and `/admin/create-user` (through `data.capabilities`).
 * Driven against the live CI auth service, same idiom as
 * `account-audit-event.spec.js`.
 *
 * The admin plugin only admits users carrying the global `admin` flag, which
 * only station managers get, so a non-manager would be refused by the plugin
 * even without the check. `test_music_director` is therefore given the flag for
 * every block but the last: there its refusals can only come from the assigner check.
 * Since `@wxyc/shared` 12.20.0 (wxyc-shared#784) a `musicDirector` member role may
 * assign `reviews_beta` and nothing else, so with the flag that one write succeeds.
 * `test_dj1` keeps no flag and is refused at either layer. The last block clears the
 * flag to show the plugin, not the guard, refuses an unflagged music director's
 * `reviews_beta` write, then restores it.
 *
 * Audit rows are written after the response finishes, so row assertions poll.
 */

const { getTestDb } = require('../utils/db');
const { getAuthBaseUrl, signInAs } = require('../utils/account_audit_auth');

const CAPABILITIES = ['editor', 'webmaster', 'reviews_beta'];

async function pollAuditActions(sql, subjectUserId, expected, maxWaitMs = 5000) {
  const startTime = Date.now();
  let actions = [];
  while (Date.now() - startTime < maxWaitMs) {
    const rows = await sql.unsafe(`SELECT action FROM account_audit_event WHERE subject_user_id = $1`, [subjectUserId]);
    actions = rows.map((r) => r.action).sort();
    if (expected.every((a) => actions.includes(a))) return actions;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return actions;
}

describe('capability assignment (BS#3570)', () => {
  const authBaseUrl = getAuthBaseUrl();
  let sql;
  const cookies = {};
  const bearerTokens = {};
  /** @type {string[]} user ids created by these tests; deleted in afterEach. */
  const createdUserIds = [];

  const post = (caller, path, body) =>
    fetch(`${authBaseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookies[caller] },
      body: JSON.stringify(body),
    });

  /** Same as `post`, but authenticated the way the DJ iOS app is: `Authorization: Bearer <session token>`. */
  const postBearer = (caller, path, body) =>
    fetch(`${authBaseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearerTokens[caller]}` },
      body: JSON.stringify(body),
    });

  async function bearerTokenFor(username) {
    const res = await fetch(`${authBaseUrl}/sign-in/username`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'testpassword123' }),
    });
    const token = res.headers.get('set-auth-token');
    if (!res.ok || !token) {
      throw new Error(`bearer sign-in failed for ${username}: ${res.status}`);
    }
    return token;
  }

  const createPayload = (capabilities) => ({
    email: `cap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.wxyc.org`,
    password: 'testpassword123',
    name: 'Capability Test',
    role: 'user',
    data: { capabilities },
  });

  /** Creates a capability-less user as the station manager and returns its id. */
  async function seedTarget() {
    const res = await post('stationManager', '/admin/create-user', createPayload([]));
    if (!res.ok) {
      throw new Error(`seed create-user failed: ${res.status} ${await res.text()}`);
    }
    const id = (await res.json()).user.id;
    createdUserIds.push(id);
    return id;
  }

  const storedCapabilities = async (id) =>
    (await sql.unsafe(`SELECT capabilities FROM auth_user WHERE id = $1`, [id]))[0]?.capabilities;

  beforeAll(async () => {
    sql = getTestDb();
    await sql.unsafe(`UPDATE auth_user SET role = 'admin' WHERE username = 'test_music_director'`);
    cookies.stationManager = (await signInAs(authBaseUrl, 'test_station_manager')).cookie;
    cookies.musicDirector = (await signInAs(authBaseUrl, 'test_music_director')).cookie;
    cookies.dj = (await signInAs(authBaseUrl, 'test_dj1')).cookie;
    bearerTokens.stationManager = await bearerTokenFor('test_station_manager');
    bearerTokens.musicDirector = await bearerTokenFor('test_music_director');
  });

  afterAll(async () => {
    await sql.unsafe(`UPDATE auth_user SET role = NULL WHERE username = 'test_music_director'`);
  });

  afterEach(async () => {
    if (createdUserIds.length === 0) return;
    await sql.unsafe(`DELETE FROM auth_user WHERE id = ANY($1::text[])`, [createdUserIds.splice(0)]);
  });

  const table = [];
  const assignable = {
    stationManager: CAPABILITIES,
    musicDirector: ['reviews_beta'],
    dj: [],
  };
  for (const [caller, capabilities] of Object.entries(assignable)) {
    for (const capability of CAPABILITIES) {
      const allowed = capabilities.includes(capability);
      table.push([caller, '/admin/update-user', capability, allowed]);
      table.push([caller, '/admin/create-user', capability, allowed]);
    }
  }

  test.each(table)('%s on %s assigning %s -> allowed=%s', async (caller, route, capability, allowed) => {
    let targetId;
    let res;
    if (route === '/admin/update-user') {
      targetId = await seedTarget();
      res = await post(caller, route, { userId: targetId, data: { capabilities: [capability] } });
    } else {
      const payload = createPayload([capability]);
      res = await post(caller, route, payload);
      if (res.ok) {
        targetId = (await res.json()).user.id;
        createdUserIds.push(targetId);
      }
    }

    if (allowed) {
      expect(res.status).toBe(200);
      expect(await storedCapabilities(targetId)).toEqual([capability]);
    } else {
      expect(res.status).toBe(403);
      if (route === '/admin/update-user') {
        expect(await storedCapabilities(targetId)).toEqual([]);
      }
    }
  });

  // BS#3570 round 2: a bearer caller sends no cookie, so a guard that read the session in a before-hook
  // saw nobody and let the admin plugin write the capabilities unchecked.
  test.each(['/admin/update-user', '/admin/create-user'])(
    'a bearer-authenticated non-station-manager admin is refused on %s',
    async (route) => {
      let res;
      let targetId;
      if (route === '/admin/update-user') {
        targetId = await seedTarget();
        res = await postBearer('musicDirector', route, { userId: targetId, data: { capabilities: ['webmaster'] } });
      } else {
        const payload = createPayload(['webmaster']);
        res = await postBearer('musicDirector', route, payload);
        const rows = await sql.unsafe(`SELECT id FROM auth_user WHERE email = $1`, [payload.email.toLowerCase()]);
        expect(rows).toHaveLength(0);
      }
      expect(res.status).toBe(403);
      if (targetId) {
        expect(await storedCapabilities(targetId)).toEqual([]);
      }
    }
  );

  test('a bearer-authenticated station manager can assign capabilities, with grant rows', async () => {
    const targetId = await seedTarget();
    const update = await postBearer('stationManager', '/admin/update-user', {
      userId: targetId,
      data: { capabilities: ['editor'] },
    });
    expect(update.status).toBe(200);
    expect(await storedCapabilities(targetId)).toEqual(['editor']);
    expect(await pollAuditActions(sql, targetId, ['capability.grant.editor'])).toContain('capability.grant.editor');

    const create = await postBearer('stationManager', '/admin/create-user', createPayload(['reviews_beta']));
    expect(create.status).toBe(200);
    const id = (await create.json()).user.id;
    createdUserIds.push(id);
    expect(await storedCapabilities(id)).toEqual(['reviews_beta']);
    expect(await pollAuditActions(sql, id, ['capability.grant.reviews_beta'])).toContain(
      'capability.grant.reviews_beta'
    );
  });

  test('a refused create-user leaves no user row behind', async () => {
    const payload = createPayload(['webmaster']);
    const res = await post('musicDirector', '/admin/create-user', payload);
    expect(res.status).toBe(403);
    const rows = await sql.unsafe(`SELECT id FROM auth_user WHERE email = $1`, [payload.email.toLowerCase()]);
    expect(rows).toHaveLength(0);
  });

  test('a station manager removing a capability through update-user is allowed and audited as a revoke', async () => {
    const targetId = await seedTarget();
    await post('stationManager', '/admin/update-user', { userId: targetId, data: { capabilities: ['editor'] } });
    const res = await post('stationManager', '/admin/update-user', { userId: targetId, data: { capabilities: [] } });
    expect(res.status).toBe(200);
    expect(await storedCapabilities(targetId)).toEqual([]);
    expect(await pollAuditActions(sql, targetId, ['capability.revoke.editor'])).toContain('capability.revoke.editor');
  });

  test('a music director cannot remove a capability it could not grant', async () => {
    const targetId = await seedTarget();
    await post('stationManager', '/admin/update-user', { userId: targetId, data: { capabilities: ['webmaster'] } });
    const res = await post('musicDirector', '/admin/update-user', { userId: targetId, data: { capabilities: [] } });
    expect(res.status).toBe(403);
    expect(await storedCapabilities(targetId)).toEqual(['webmaster']);
  });

  test('create-user with capabilities writes a capability.grant.<name> row per capability', async () => {
    const res = await post('stationManager', '/admin/create-user', createPayload(['editor', 'reviews_beta']));
    expect(res.status).toBe(200);
    const id = (await res.json()).user.id;
    createdUserIds.push(id);

    const actions = await pollAuditActions(sql, id, ['capability.grant.editor', 'capability.grant.reviews_beta']);
    expect(actions).toEqual(['admin.create-user', 'capability.grant.editor', 'capability.grant.reviews_beta']);
  });

  test('create-user without capabilities writes no capability rows', async () => {
    const id = await seedTarget();
    const actions = await pollAuditActions(sql, id, ['admin.create-user']);
    expect(actions.filter((a) => a.startsWith('capability.'))).toEqual([]);
  });

  test('rejects a non-array capabilities value with 400', async () => {
    const res = await post('stationManager', '/admin/create-user', createPayload('webmaster'));
    expect(res.status).toBe(400);
  });

  // The guard admits a music director's reviews_beta write (@wxyc/shared 12.22.0, BS#3813), so without the admin
  // flag the only thing refusing it is the admin plugin. This pins that second gate: in production no music director
  // carries the flag, and the write must stop at the plugin's 403 with nothing stored.
  describe('a music director without the admin flag', () => {
    let unflaggedCookie;

    beforeAll(async () => {
      await sql.unsafe(`UPDATE auth_user SET role = NULL WHERE username = 'test_music_director'`);
      unflaggedCookie = (await signInAs(authBaseUrl, 'test_music_director')).cookie;
    });

    afterAll(async () => {
      // Restore the flag the enclosing beforeAll set, so rows declared after this block see the same caller.
      await sql.unsafe(`UPDATE auth_user SET role = 'admin' WHERE username = 'test_music_director'`);
    });

    const postUnflagged = (path, body) =>
      fetch(`${authBaseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: unflaggedCookie },
        body: JSON.stringify(body),
      });

    test.each([
      ['/admin/update-user', 'YOU_ARE_NOT_ALLOWED_TO_UPDATE_USERS'],
      ['/admin/create-user', 'YOU_ARE_NOT_ALLOWED_TO_CREATE_USERS'],
    ])(
      'is refused by the admin plugin on %s when sending reviews_beta, and nothing is written',
      async (route, code) => {
        if (route === '/admin/update-user') {
          const targetId = await seedTarget();
          const res = await postUnflagged(route, { userId: targetId, data: { capabilities: ['reviews_beta'] } });
          expect(res.status).toBe(403);
          expect((await res.json()).code).toBe(code);
          expect(await storedCapabilities(targetId)).toEqual([]);
        } else {
          const payload = createPayload(['reviews_beta']);
          const res = await postUnflagged(route, payload);
          expect(res.status).toBe(403);
          expect((await res.json()).code).toBe(code);
          const rows = await sql.unsafe(`SELECT id FROM auth_user WHERE email = $1`, [payload.email.toLowerCase()]);
          expect(rows).toHaveLength(0);
        }
      }
    );
  });
});
