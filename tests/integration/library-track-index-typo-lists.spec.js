/**
 * BS#3989: the four lists `jobs/library-track-index` keeps for correcting a
 * mistyped song title, against real Postgres.
 *
 * Runs the REAL compiled statements (`jobs/library-track-index/dist/write.cjs`
 * and `typo-lists.cjs`): the write pass fills the track tables from stand-in
 * pins and compilation rows, then the lists are brought in line, as the job does
 * it with its switch on. Each list is compared with a plain statement of what it
 * should hold.
 *
 * The job walks the whole of `library`, so it runs here against a schema of this
 * spec's own: copies of the tables as the migrations left them, holding only the
 * rows seeded below.
 *
 * Rebuild after editing the job (`npm run build --workspace=@wxyc/library-track-index`).
 */

// The repo-wide `tests/__mocks__/drizzle-orm.ts` manual mock is auto-applied
// to every `drizzle-orm` require. The compiled bundle needs the real one.
jest.unmock('drizzle-orm');

const path = require('path');
const { getTestDb } = require('../utils/db');

/** The schema the migrations filled, which the copies are made from. */
const SHARED_SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const SCHEMA = `wxyc_test_ltt_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6)}`;
// `@wxyc/database` reads this as the bundles below load it. Jest gives each spec file its own `process.env`.
process.env.WXYC_SCHEMA_NAME = SCHEMA;

const { sql: dsql } = require('drizzle-orm');
const { db, foldedText } = require('@wxyc/database');
const distDir = path.join(__dirname, '..', '..', 'jobs', 'library-track-index', 'dist');
const { runWritePass } = require(path.join(distDir, 'write.cjs'));
const { reconcileTypoLists, previewTypoLists } = require(path.join(distDir, 'typo-lists.cjs'));

/** A counting pass that passes both floors against the handful of rows a test stores. */
const HEALTHY = { pins: 100, pins_with_tracks: 100, pins_outside_cache: 0 };
/** Above every seeded and minted legacy id. */
const BASE = 1_920_000_000;

/** The tables that reference `library`, and the column each does it by. */
const CHILDREN = {
  compilation_track_artist: 'library_id',
  album_metadata: 'album_id',
  library_track_data: 'library_id',
  library_track_index: 'library_id',
  library_song_title_record: 'library_id',
  library_search_text: 'library_id',
};
const LISTS = ['library_song_title_record', 'library_song_title', 'library_song_word', 'library_search_text'];
const NONE = { added: 0, removed: 0, changed: 0 };

beforeAll(async () => {
  const sql = getTestDb();
  await sql.unsafe(`CREATE SCHEMA "${SCHEMA}"`);
  const [{ definition }] = await sql.unsafe(
    `SELECT pg_get_functiondef('"${SHARED_SCHEMA}".fold_artist_name(text)'::regprocedure) AS definition`
  );
  await sql.unsafe(definition.replace(/FUNCTION \S+?\.fold_artist_name/, `FUNCTION "${SCHEMA}".fold_artist_name`));
  for (const table of ['library', 'library_song_title', 'library_song_word', ...Object.keys(CHILDREN)]) {
    await sql.unsafe(`CREATE TABLE "${SCHEMA}".${table} (LIKE "${SHARED_SCHEMA}".${table} INCLUDING ALL)`);
  }
  // LIKE copies no foreign keys, and the cascades are what clean up after a deleted record.
  for (const [table, column] of Object.entries(CHILDREN)) {
    await sql.unsafe(`
      ALTER TABLE "${SCHEMA}".${table}
      ADD FOREIGN KEY (${column}) REFERENCES "${SCHEMA}".library (id) ON DELETE CASCADE
    `);
  }
});

afterAll(async () => {
  await getTestDb().unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
});

describe('BS#3989 library-track-index typo lists (REAL statements, real PG)', () => {
  let sql;
  let ids;
  let pins;
  let nextLegacy = BASE;

  const lookup = async (legacyIds) => legacyIds.map((id) => ({ legacy_release_id: id, pin: pins.get(id) ?? null }));
  const log = () => {};

  const seed = async (artist, album, { alternate = null, titles } = {}) => {
    const legacy = ++nextLegacy;
    const [row] = await sql`
      INSERT INTO ${sql(SCHEMA)}.library
        (artist_id, genre_id, format_id, artist_name, album_title, alternate_artist_name, code_number, legacy_release_id)
      VALUES (1, 11, 1, ${artist}, ${album}, ${alternate}, 9999, ${legacy})
      RETURNING id
    `;
    if (titles) {
      pin(legacy, titles);
    }
    return { id: row.id, legacy };
  };

  const pin = (legacy, titles) =>
    pins.set(legacy, {
      discogs_release_id: 55,
      source: 'alex-l-2026',
      in_cache: true,
      tracks: titles.map((title, i) => ({ sequence: i + 1, position: `A${i + 1}`, title, artist_credits: [] })),
    });

  const compile = (id, title) => sql`
    INSERT INTO ${sql(SCHEMA)}.compilation_track_artist (library_id, artist_name, track_title, track_position)
    VALUES (${id}, 'Cat Power', ${title}, 'A1')
  `;

  const run = async () => {
    let changes;
    await runWritePass(lookup, 500, log, HEALTHY, async () => {
      changes = await reconcileTypoLists(log);
    });
    return changes;
  };

  /** Every stored row, with what changes on any write to it, a row lock included. */
  const snapshot = async () => {
    const out = {};
    for (const table of LISTS) {
      out[table] = await sql.unsafe(
        `SELECT ctid::text, xmin::text, xmax::text, t::text AS row FROM "${SCHEMA}".${table} t ORDER BY row`
      );
    }
    return out;
  };

  const stored = async () => ({
    library_song_title_record: await sql`
      SELECT library_id, title FROM ${sql(SCHEMA)}.library_song_title_record ORDER BY library_id, title`,
    library_song_title: await sql`SELECT title, records FROM ${sql(SCHEMA)}.library_song_title ORDER BY title`,
    library_song_word: await sql`SELECT word, records FROM ${sql(SCHEMA)}.library_song_word ORDER BY word`,
    library_search_text: await sql`
      SELECT library_id, search_doc::text AS search_doc
      FROM ${sql(SCHEMA)}.library_search_text ORDER BY library_id`,
  });

  /** The statements of the issue, with `fold()` as `foldedText`. */
  const wanted = async () => {
    const table = (name) => dsql.raw(`"${SCHEMA}".${name}`);
    const titles = dsql`
      SELECT DISTINCT d.library_id, ${foldedText(dsql`t.track ->> 'title'`)} AS title
      FROM ${table('library_track_data')} d CROSS JOIN LATERAL jsonb_array_elements(d.tracks) AS t(track)
      WHERE t.track ->> 'title' ~ '[[:alnum:]]'`;
    const all = async (statement) => [...(await db.execute(statement))];
    return {
      library_song_title_record: await all(dsql`SELECT * FROM (${titles}) x ORDER BY library_id, title`),
      library_song_title: await all(
        dsql`SELECT title, count(*)::integer AS records FROM (${titles}) x GROUP BY title ORDER BY title`
      ),
      library_song_word: await all(dsql`
        SELECT word, ndoc AS records FROM ts_stat(${`SELECT search_doc FROM "${SCHEMA}".library_track_index`})
        WHERE length(word) >= 2 AND word ~ '^[[:alnum:]]+$' AND word !~ '^[0-9]+$' ORDER BY word`),
      library_search_text: await all(dsql`
        SELECT COALESCE(l.id, i.library_id) AS library_id,
          (to_tsvector('simple', ${foldedText(
            dsql`concat_ws(' ', l.artist_name, l.album_title, l.alternate_artist_name)`
          )}) || COALESCE(i.search_doc, ''::tsvector))::text AS search_doc
        FROM ${table('library')} l LEFT JOIN ${table('library_track_index')} i ON i.library_id = l.id
        ORDER BY 1`),
    };
  };

  const plain = (result) =>
    Object.fromEntries(Object.entries(result).map(([table, rows]) => [table, rows.map((row) => ({ ...row }))]));
  const expectInLine = async () => expect(plain(await stored())).toEqual(plain(await wanted()));

  const records = async (title) => {
    const [row] = await sql`SELECT records FROM ${sql(SCHEMA)}.library_song_title WHERE title = ${title}`;
    return row?.records;
  };

  const searchDoc = async (id) => {
    const [row] = await sql`
      SELECT search_doc::text AS doc FROM ${sql(SCHEMA)}.library_search_text WHERE library_id = ${id}`;
    return row?.doc;
  };

  beforeAll(() => {
    sql = getTestDb();
  });

  beforeEach(async () => {
    // Deleting the records cascades to everything but the two lists that name none.
    for (const table of ['library', 'library_song_title', 'library_song_word']) {
      await sql.unsafe(`DELETE FROM "${SCHEMA}".${table}`);
    }
    pins = new Map();
    ids = {
      pratt: await seed('Jessica Pratt', 'On Your Own Love Again', { titles: ['Back, Baby', 'Strange Melody'] }),
      stereolab: await seed('Stereolab', 'Emperor Tomato Ketchup', {
        titles: ['French Disko', 'Metronomic Underground', '1999'],
      }),
      molina: await seed('Juana Molina', 'DOGA', { titles: ['la paradoja', 'María También', '???'] }),
      catPower: await seed('Cat Power', 'Moon Pix', { alternate: 'Chan Marshall' }),
      bare: await seed('Jessica Pratt', 'Quiet Signs'),
    };
    await compile(ids.catPower.id, 'Cross Bones Style');
    await compile(ids.catPower.id, 'French Disko');
  });

  it('fills all four lists on a first run, records the write pass leaves unchanged included', async () => {
    await runWritePass(lookup, 500, log, HEALTHY);
    expect(plain(await stored())).toEqual(Object.fromEntries(LISTS.map((table) => [table, []])));

    const changes = await run();

    await expectInLine();
    for (const table of LISTS) {
      expect(changes[table]).toEqual({ added: (await stored())[table].length, removed: 0, changed: 0 });
    }
    expect(await records('french disko')).toBe(2);
    expect(await records('maria tambien')).toBe(1);
    expect(await records('???')).toBeUndefined();
    const words = (await stored()).library_song_word.map((row) => row.word);
    expect(words).toEqual(expect.arrayContaining(['baby', 'disko', 'paradoja', 'tambien']));
    expect(words).not.toContain('1999');
    expect(await searchDoc(ids.bare.id)).toBe("'jessica':1 'pratt':2 'quiet':3 'signs':4");
    expect(await searchDoc(ids.catPower.id)).toContain("'marshall':6");
    const [{ title }] = await sql`
      SELECT title FROM ${sql(SCHEMA)}.library_song_title
      WHERE title % 'back babby' ORDER BY similarity(title, 'back babby') DESC LIMIT 1`;
    expect(title).toBe('back, baby');
  });

  it('writes no row in any of them on a second run with nothing changed', async () => {
    await run();
    const before = await snapshot();

    const changes = await run();

    expect(changes).toEqual(Object.fromEntries(LISTS.map((table) => [table, NONE])));
    expect(await snapshot()).toEqual(before);
  });

  it('carries a changed tracklist, a removed record, lost rows and an edited name to the next run', async () => {
    await run();

    pin(ids.pratt.legacy, ['Back, Baby', 'Poly Blue']);
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id = ${ids.stereolab.id}`;
    pins.delete(ids.stereolab.legacy);
    // Still counted by the count floor, and the deleted record's rows went with it.
    await sql`DELETE FROM ${sql(SCHEMA)}.compilation_track_artist WHERE library_id = ${ids.catPower.id}`;
    await sql`UPDATE ${sql(SCHEMA)}.library SET artist_name = 'Juana Molina y Familia' WHERE id = ${ids.molina.id}`;
    const changes = await run();

    await expectInLine();
    expect(await records('strange melody')).toBeUndefined();
    expect(await records('poly blue')).toBe(1);
    expect(await records('french disko')).toBeUndefined();
    expect(await records('cross bones style')).toBeUndefined();
    expect(await searchDoc(ids.molina.id)).toContain("'familia':4");
    expect(await searchDoc(ids.catPower.id)).not.toContain('bones');
    expect(changes.library_search_text).toEqual({ added: 0, removed: 0, changed: 3 });
  });

  it('corrects the count of a title one record drops and another keeps', async () => {
    await run();
    await sql`DELETE FROM ${sql(SCHEMA)}.compilation_track_artist WHERE library_id = ${ids.catPower.id}`;

    const changes = await run();

    expect(await records('french disko')).toBe(1);
    expect(changes.library_song_title).toEqual({ added: 0, removed: 1, changed: 1 });
  });

  it('brings them in line although the count floor holds a lost pin and the run throws', async () => {
    await run();
    pins.delete(ids.pratt.legacy);
    await sql`UPDATE ${sql(SCHEMA)}.library SET album_title = 'Here in the Pitch' WHERE id = ${ids.bare.id}`;

    await expect(run()).rejects.toThrow(/count floor/);

    await expectInLine();
    expect(await searchDoc(ids.bare.id)).toContain("'pitch'");
  });

  it('previews what a run would change, per list, and writes nothing', async () => {
    await runWritePass(lookup, 500, log, HEALTHY);
    const first = await previewTypoLists();
    expect(await snapshot()).toEqual(Object.fromEntries(LISTS.map((table) => [table, []])));
    expect(await reconcileTypoLists(log)).toEqual(first);

    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id = ${ids.stereolab.id}`;
    const before = await snapshot();
    const next = await previewTypoLists();

    expect(await snapshot()).toEqual(before);
    expect(next.library_song_title).toEqual({ added: 0, removed: 2, changed: 1 });
    expect(await reconcileTypoLists(log)).toEqual(next);
  });

  it('serves a trigram match on the title list from its index', async () => {
    let plan;
    // The migrations' own table and index, filled and rolled back: an empty table gives the planner nothing to weigh.
    await sql
      .begin(async (tx) => {
        await tx.unsafe(`
          INSERT INTO "${SHARED_SCHEMA}".library_song_title (title, records)
          SELECT 'bs3989 ' || md5(n::text), 1 FROM generate_series(1, 5000) n`);
        // New GIN entries wait in the pending list, which the planner charges to every scan until it is merged.
        await tx.unsafe(`SELECT gin_clean_pending_list('"${SHARED_SCHEMA}".library_song_title_title_trgm_idx')`);
        await tx.unsafe(`ANALYZE "${SHARED_SCHEMA}".library_song_title`);
        await tx`SET LOCAL enable_seqscan = off`;
        plan = await tx.unsafe(
          `EXPLAIN SELECT title FROM "${SHARED_SCHEMA}".library_song_title WHERE title % 'back babby'`
        );
        throw new Error('roll back');
      })
      .catch((err) => {
        if (err.message !== 'roll back') {
          throw err;
        }
      });

    expect(plan.map((row) => row['QUERY PLAN']).join('\n')).toContain(
      'Bitmap Index Scan on library_song_title_title_trgm_idx'
    );
  });
});
