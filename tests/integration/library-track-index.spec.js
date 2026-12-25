/**
 * BS#3752: the id-set statements of `jobs/library-track-index` against the live
 * `library` table.
 *
 * Runs the REAL compiled statements (`jobs/library-track-index/dist/query.cjs`)
 * through `@wxyc/database`'s postgres-js driver. The unit suite backs `db.select`
 * with an in-memory table; only a real planner shows that the generated SQL reads
 * `legacy_release_id`, filters, orders and pages as intended.
 *
 * Rebuild after editing `query.ts` (`npm run build --workspace=@wxyc/library-track-index`).
 */

// The repo-wide `tests/__mocks__/drizzle-orm.ts` manual mock is auto-applied
// to every `drizzle-orm` require. The compiled bundle needs the real one.
jest.unmock('drizzle-orm');

const path = require('path');
const { getTestDb } = require('../utils/db');

const distDir = path.join(__dirname, '..', '..', 'jobs', 'library-track-index', 'dist');
const { loadLegacyIdPage, countDiscogsUnavailable } = require(path.join(distDir, 'query.cjs'));

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
/** Above every seeded and minted legacy id, so the cursor isolates this spec's rows. */
const BASE = 1_900_000_000;

describe('BS#3752 library-track-index id set (REAL statements, real PG)', () => {
  let sql;
  let unavailableBefore;
  const rows = [];

  const seed = async (legacyReleaseId, discogsUnavailable = false) => {
    const [row] = await sql`
      INSERT INTO ${sql(SCHEMA)}.library
        (artist_id, genre_id, format_id, album_title, code_number, legacy_release_id, discogs_unavailable)
      VALUES (1, 11, 1, ${'b3752-track-index-' + legacyReleaseId}, 9999, ${legacyReleaseId}, ${discogsUnavailable})
      RETURNING id, legacy_release_id
    `;
    rows.push(row);
    return row;
  };

  const pair = (legacyReleaseId) => rows.find((r) => r.legacy_release_id === legacyReleaseId);

  beforeAll(async () => {
    sql = getTestDb();
    unavailableBefore = await countDiscogsUnavailable();
    // Inserted out of legacy id order, so library.id order differs from it.
    await seed(BASE + 3);
    await seed(BASE + 1);
    await seed(BASE + 2, true);
    await seed(BASE + 4);
  });

  afterAll(async () => {
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(rows.map((r) => r.id))}`;
  });

  it('returns each id pair in legacy id order, without discogs_unavailable rows', async () => {
    expect(await loadLegacyIdPage(BASE, 1000)).toEqual([pair(BASE + 1), pair(BASE + 3), pair(BASE + 4)]);
  });

  it('pages by keyset: the limit holds and the cursor is exclusive', async () => {
    expect(await loadLegacyIdPage(BASE, 2)).toEqual([pair(BASE + 1), pair(BASE + 3)]);
    expect(await loadLegacyIdPage(BASE + 3, 2)).toEqual([pair(BASE + 4)]);
    expect(await loadLegacyIdPage(BASE + 4, 2)).toEqual([]);
  });

  it('starts at the lowest legacy id when there is no cursor', async () => {
    const [lowest] = await sql`
      SELECT id, legacy_release_id FROM ${sql(SCHEMA)}.library
      WHERE discogs_unavailable = false ORDER BY legacy_release_id LIMIT 1
    `;
    expect(await loadLegacyIdPage(null, 1)).toEqual([lowest]);
  });

  it('counts the skipped rows', async () => {
    expect(await countDiscogsUnavailable()).toBe(unavailableBefore + 1);
  });
});
