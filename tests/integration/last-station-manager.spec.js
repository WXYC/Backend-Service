/**
 * Integration tests for the last-station-manager guard (BS#3823) on the two self-service routes, driven against the
 * live CI auth service, same idiom as `capability-assignment.spec.js`. Both act on the caller, whom the guard has to
 * resolve from an `Authorization: Bearer` header (as the mobile apps send it), which a mock cannot show.
 *
 * `test_station_manager` is made the only usable station manager by clearing every other station manager's admin flag
 * for the duration; the flags are restored afterwards.
 *
 * `/delete-user` 404s for every caller on this service (`user.deleteUser.enabled` is unset), so its case asserts the
 * guard's code: a bare non-2xx would pass without the guard. `/organization/leave` is the live route.
 */

const { getTestDb } = require('../utils/db');
const { getAuthBaseUrl } = require('../utils/account_audit_auth');

const ORG_SLUG = process.env.DEFAULT_ORG_SLUG || 'test-org';

describe('last station manager: self-service routes (BS#3823)', () => {
  const authBaseUrl = getAuthBaseUrl();
  let sql;
  let token;
  let organizationId;
  let managerId;
  /** @type {string[]} the other usable station managers, whose admin flag is cleared for these tests. */
  let sidelined = [];

  const usableManagers = async () =>
    (
      await sql.unsafe(
        `SELECT u.id FROM auth_user u
           JOIN auth_member m ON m.user_id = u.id
          WHERE m.organization_id = $1 AND m.role IN ('stationManager', 'admin', 'owner') AND u.role = 'admin'
            AND u.banned IS NOT TRUE`,
        [organizationId]
      )
    ).map((row) => row.id);

  const postBearer = (path, body) =>
    fetch(`${authBaseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    sql = getTestDb();
    organizationId = (await sql.unsafe(`SELECT id FROM auth_organization WHERE slug = $1`, [ORG_SLUG]))[0].id;
    managerId = (await sql.unsafe(`SELECT id FROM auth_user WHERE username = 'test_station_manager'`))[0].id;

    sidelined = (await usableManagers()).filter((id) => id !== managerId);
    await sql.unsafe(`UPDATE auth_user SET role = NULL WHERE id = ANY($1::text[])`, [sidelined]);
    // Without this the leave below could succeed and take the seeded manager out of the organization.
    expect(await usableManagers()).toEqual([managerId]);

    const res = await fetch(`${authBaseUrl}/sign-in/username`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'test_station_manager', password: 'testpassword123' }),
    });
    token = res.headers.get('set-auth-token');
    if (!res.ok || !token) {
      throw new Error(`bearer sign-in failed: ${res.status}`);
    }
  });

  afterAll(async () => {
    await sql.unsafe(`UPDATE auth_user SET role = 'admin' WHERE id = ANY($1::text[])`, [sidelined]);
  });

  test.each([
    ['/delete-user', () => ({})],
    ['/organization/leave', () => ({ organizationId })],
  ])('refuses %s from a bearer caller who is the last station manager', async (path, body) => {
    const res = await postBearer(path, body());
    expect((await res.json()).code).toBe('LAST_STATION_MANAGER');
    expect(res.status).toBe(400);
    expect(await usableManagers()).toEqual([managerId]);
  });
});
