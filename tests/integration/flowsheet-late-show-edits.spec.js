/**
 * BS#2701: the DJs who were on a show may add, edit, delete and reorder its entries for 24 hours after it ends, while
 * the next DJ's show is live or with nobody on the air. `flowsheet: manage` may do so on any show at any time.
 *
 * The reported case is a takeover: the next DJ signs on while the outgoing DJ is still typing. `takeOver` below makes
 * that shape through the API, then ties the old show's last entry to its closing markers, because a tie is what sends
 * a late row to the wrong side of `show_end` when it is placed by timestamp alone.
 *
 * Needs `FLOWSHEET_TAKEOVER_ENABLED=true` and `FLOWSHEET_SPOTLIGHT_ENABLED=true` on the backend service env (test.yml,
 * dev_env/docker-compose.yml). Every show here is named with `NAME_PREFIX` and removed in `afterEach`.
 */
const http = require('http');
const request = require('supertest')(`${process.env.TEST_HOST}:${process.env.PORT}`);
const { getTestDb } = require('../utils/db');
const fls_util = require('../utils/flowsheet_util');

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const NAME_PREFIX = 'bs2701:';
const HOUR_MS = 60 * 60 * 1000;

// The seeded station-manager account, used as "the next DJ". A raw user-id Bearer carries no role claim, so it holds no
// `flowsheet: manage` here (see flowsheet-takeover.spec.js).
const NEXT_DJ_ID = 'test-sm-id-0000000000000000001';
const NEXT_DJ = `Bearer ${NEXT_DJ_ID}`;
// A second co-host, added by hand: only their membership and their handle matter.
const THIRD_DJ_ID = 'test-md-id-0000000000000000001';
const STRANGER = 'Bearer bs2701-never-on-any-show';

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const MANAGER = `Bearer ${b64url({ alg: 'none' })}.${b64url({ id: 'bs2701-md', role: 'musicDirector' })}.x`;

const track = (track_title, extra = {}) => ({
  artist_name: 'Juana Molina',
  album_title: 'DOGA',
  track_title,
  record_label: 'Sonamos',
  request_flag: false,
  ...extra,
});

describe('finishing a show after it ends (BS#2701)', () => {
  let sql;
  let oldShowId;
  let liveShowId;

  const post = (auth, body) => request.post('/flowsheet').set('Authorization', auth).send(body);
  const edit = (auth, entry_id, data) =>
    request.patch('/flowsheet').set('Authorization', auth).send({ entry_id, data });
  const remove = (auth, entry_id) => request.delete('/flowsheet').set('Authorization', auth).send({ entry_id });
  const move = (auth, entry_id, new_position) =>
    request.patch('/flowsheet/play-order').set('Authorization', auth).send({ entry_id, new_position });
  const label = (row) => (row.entry_type === 'track' ? row.track_title : row.entry_type);

  const startShow = async (id, auth, name, extra = {}) => {
    const res = await fls_util.join_show(id, auth, { show_name: NAME_PREFIX + name, ...extra });
    return (await res.json()).id;
  };

  /** The primary DJ's show with two songs and a co-host, still open. */
  const openOldShow = async () => {
    oldShowId = await startShow(global.primary_dj_id, global.access_token, 'old');
    await fls_util.join_show(global.secondary_dj_id, global.secondary_access_token, { intent: 'join' });
    await post(global.access_token, track('la paradoja')).expect(201);
    await post(global.access_token, track('Cosoco')).expect(201);
  };

  const tieLastEntryToTheMarkers = () =>
    sql.unsafe(
      `UPDATE ${SCHEMA}.flowsheet f SET add_time = s.end_time FROM ${SCHEMA}.shows s
       WHERE s.id = $1 AND f.show_id = s.id AND f.track_title = 'Cosoco'`,
      [oldShowId]
    );

  const takeOver = async () => {
    await openOldShow();
    liveShowId = await startShow(NEXT_DJ_ID, NEXT_DJ, 'live', { intent: 'takeover', expected_show_id: oldShowId });
    await tieLastEntryToTheMarkers();
  };

  const endWithNoSuccessor = async () => {
    await openOldShow();
    await fls_util.leave_show(global.primary_dj_id, global.access_token);
    liveShowId = null;
  };

  /** Moves the ended show's whole timeline back, so it ended `hours` ago. */
  const ageOldShow = async (hours) => {
    const by = `${hours} hours`;
    await sql.unsafe(
      `UPDATE ${SCHEMA}.shows SET start_time = start_time - $2::text::interval, end_time = end_time - $2::text::interval WHERE id = $1`,
      [oldShowId, by]
    );
    await sql.unsafe(`UPDATE ${SCHEMA}.flowsheet SET add_time = add_time - $2::text::interval WHERE show_id = $1`, [
      oldShowId,
      by,
    ]);
  };

  const rowsOf = (showId) =>
    sql.unsafe(`SELECT * FROM ${SCHEMA}.flowsheet WHERE show_id = $1 ORDER BY play_order, id`, [showId]);
  const rowByTitle = async (title) => (await rowsOf(oldShowId)).find((r) => r.track_title === title);

  const feed = async () => (await request.get('/flowsheet').query({ limit: 20 }).expect(200)).body.entries;
  const playlist = async (id = oldShowId) =>
    (await request.get('/flowsheet/playlist').query({ show_id: id }).expect(200)).body;

  beforeAll(() => {
    sql = getTestDb();
  });

  afterEach(async () => {
    await fls_util.leave_show(NEXT_DJ_ID, NEXT_DJ);
    await fls_util.leave_show(global.secondary_dj_id, global.secondary_access_token);
    await fls_util.leave_show(global.primary_dj_id, global.access_token);
    const mine = `(SELECT id FROM ${SCHEMA}.shows WHERE show_name LIKE '${NAME_PREFIX}%')`;
    await sql.unsafe(`DELETE FROM ${SCHEMA}.flowsheet WHERE show_id IN ${mine}`);
    await sql.unsafe(`DELETE FROM ${SCHEMA}.show_djs WHERE show_id IN ${mine}`);
    await sql.unsafe(`DELETE FROM ${SCHEMA}.shows WHERE show_name LIKE '${NAME_PREFIX}%'`);
  });

  const operations = [
    ['add', (auth) => post(auth, track('late song', { show_id: oldShowId })), 201],
    ['edit', async (auth) => edit(auth, (await rowByTitle('Cosoco')).id, { track_title: 'Cosoco (corrected)' }), 200],
    ['delete', async (auth) => remove(auth, (await rowByTitle('Cosoco')).id), 200],
    [
      'reorder',
      async (auth) => move(auth, (await rowByTitle('Cosoco')).id, (await rowByTitle('la paradoja')).play_order),
      200,
    ],
  ];

  describe.each(operations)('%s an entry', (_name, act, success) => {
    test.each([
      ['the primary DJ, with the next show live', takeOver, () => global.access_token],
      ['a co-host, with the next show live', takeOver, () => global.secondary_access_token],
      ['the primary DJ, with nobody signed on after', endWithNoSuccessor, () => global.access_token],
      [
        'the primary DJ, 23 hours after the end',
        async () => {
          await takeOver();
          await ageOldShow(23);
        },
        () => global.access_token,
      ],
      [
        'a manager, long after the end',
        async () => {
          await takeOver();
          await ageOldShow(24 * 90);
        },
        () => MANAGER,
      ],
    ])('is allowed for %s', async (_who, arrange, auth) => {
      await arrange();
      const before = await rowsOf(oldShowId);

      const res = await act(auth());

      expect(res.status).toBe(success);
      expect(await rowsOf(oldShowId)).not.toEqual(before);
    });

    test.each([
      ['the live DJ, who was never on the ended show', takeOver, () => NEXT_DJ],
      ['a DJ who was on no show', takeOver, () => STRANGER],
      [
        'the primary DJ, 25 hours after the end',
        async () => {
          await takeOver();
          await ageOldShow(25);
        },
        () => global.access_token,
      ],
      [
        'anyone on a show that has no DJs recorded',
        async () => {
          await takeOver();
          await sql.unsafe(`DELETE FROM ${SCHEMA}.show_djs WHERE show_id = $1`, [oldShowId]);
        },
        () => global.access_token,
      ],
    ])('is refused with 403 closed_show for %s', async (_who, arrange, auth) => {
      await arrange();
      const before = await rowsOf(oldShowId);

      const res = await act(auth());

      expect([res.status, res.body.code]).toEqual([403, 'closed_show']);
      expect(await rowsOf(oldShowId)).toEqual(before);
    });

    test('is refused with a 400 on an open show the caller is not on, and allowed there for a manager', async () => {
      await openOldShow();
      const before = await rowsOf(oldShowId);

      const refused = await act(NEXT_DJ);

      expect(refused.status).toBe(400);
      expect(refused.body.code).toBeUndefined();
      expect(await rowsOf(oldShowId)).toEqual(before);
      expect((await act(MANAGER)).status).toBe(success);
    });
  });

  describe('where a late entry lands', () => {
    const LATE = ['late one', 'late two', 'late three'];
    const addLate = async () => {
      for (const title of LATE) {
        await post(global.access_token, track(title, { show_id: oldShowId })).expect(201);
      }
    };
    const closing = ['dj_leave', 'show_end'];
    const opening = ['show_start', 'dj_join'];

    test('after a takeover: before the closing markers and the next show, in typed order, in every read', async () => {
      await takeOver();
      await addLate();
      await post(NEXT_DJ, track('Back, Baby', { artist_name: 'Jessica Pratt' })).expect(201);

      const oldShow = [...opening, 'la paradoja', 'Cosoco', ...LATE, ...closing];
      expect((await playlist()).entries.map(label).reverse()).toEqual(oldShow);
      const ours = (await feed()).filter((e) => [oldShowId, liveShowId].includes(e.show_id));
      expect(ours.map(label).reverse()).toEqual([...oldShow, 'show_start', 'Back, Baby']);
      const latest = await request.get('/flowsheet/latest').expect(200);
      expect(latest.body).toMatchObject({ show_id: liveShowId, track_title: 'Back, Baby' });
    });

    test('is never the newest entry, even before the next DJ has logged anything', async () => {
      await takeOver();
      await addLate();

      const latest = await request.get('/flowsheet/latest').expect(200);

      expect(latest.body).toMatchObject({ show_id: liveShowId, entry_type: 'show_start' });
    });

    test('an entry that raced the takeover and landed after the next show began does not pull late ones with it', async () => {
      await takeOver();
      await sql.unsafe(
        `UPDATE ${SCHEMA}.flowsheet SET add_time = now() WHERE show_id = $1 AND track_title = 'Cosoco'`,
        [oldShowId]
      );
      await addLate();

      const ours = (await feed()).filter((e) => [oldShowId, liveShowId].includes(e.show_id)).map(label);
      const nextStart = ours.indexOf('show_start');
      expect(ours.slice(nextStart + 1, nextStart + 6)).toEqual(['show_end', 'dj_leave', ...[...LATE].reverse()]);
    });

    test('orders the legacy mobile feed the same way, whose clients sort by chronOrderID', async () => {
      await takeOver();
      await post(NEXT_DJ, track('Back, Baby', { artist_name: 'Jessica Pratt' })).expect(201);
      await addLate();

      const res = await request.get('/playlists/recentEntries').query({ v: 2, n: 50 }).expect(200);

      const titles = [...res.body.playcuts]
        .sort((a, b) => b.chronOrderID - a.chronOrderID)
        .map((p) => p.songTitle)
        .slice(0, 6);
      expect(titles).toEqual(['Back, Baby', ...[...LATE].reverse(), 'Cosoco', 'la paradoja']);
    });

    test('keeps the end time and the closing markers in agreement, and does not let it creep', async () => {
      await takeOver();
      const drift = async () =>
        (
          await sql.unsafe(
            `SELECT bool_and(f.add_time = s.end_time) AS agree,
                    extract(epoch FROM max(s.end_time) - $2::timestamptz) AS moved
             FROM ${SCHEMA}.shows s JOIN ${SCHEMA}.flowsheet f ON f.show_id = s.id
             WHERE s.id = $1 AND f.entry_type IN ('show_end', 'dj_leave')`,
            [oldShowId, endTime]
          )
        )[0];
      const [{ end_time: endTime }] = await sql.unsafe(`SELECT end_time::text FROM ${SCHEMA}.shows WHERE id = $1`, [
        oldShowId,
      ]);

      await addLate();

      expect(await drift()).toEqual({ agree: true, moved: '0.000001' });
    });

    test('concurrent late adds all land before the closing markers with distinct positions', async () => {
      await takeOver();

      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => post(global.access_token, track(`parallel ${i}`, { show_id: oldShowId })))
      );

      expect(results.map((r) => r.status)).toEqual(Array(8).fill(201));
      const rows = await rowsOf(oldShowId);
      expect(new Set(rows.map((r) => r.play_order)).size).toBe(rows.length);
      expect(rows.slice(-2).map(label)).toEqual(closing);
    });

    test('a show that ended without a show_end marker takes the entry after its last one', async () => {
      await takeOver();
      await sql.unsafe(
        `DELETE FROM ${SCHEMA}.flowsheet WHERE show_id = $1 AND entry_type IN ('show_end', 'dj_leave')`,
        [oldShowId]
      );
      await addLate();

      expect((await playlist()).entries.map(label).slice(0, 4)).toEqual([...LATE].reverse().concat('Cosoco'));
      const latest = await request.get('/flowsheet/latest').expect(200);
      expect(latest.body.show_id).toBe(liveShowId);
    });

    test('a show with a show_end marker but no end_time stays ended after a late entry takes the highest id', async () => {
      await endWithNoSuccessor();
      await sql.unsafe(`UPDATE ${SCHEMA}.shows SET end_time = NULL WHERE id = $1`, [oldShowId]);

      await addLate();

      const [marker] = await sql.unsafe(
        `SELECT s.end_time = f.add_time AS agree FROM ${SCHEMA}.shows s JOIN ${SCHEMA}.flowsheet f ON f.show_id = s.id
         WHERE s.id = $1 AND f.entry_type = 'show_end'`,
        [oldShowId]
      );
      expect(marker.agree).toBe(true);
      expect((await playlist()).entries.map(label).slice(0, 3)).toEqual(['show_end', 'dj_leave', 'late three']);
      // The next go-live starts its own show rather than joining the ended one.
      expect(await startShow(NEXT_DJ_ID, NEXT_DJ, 'after')).not.toBe(oldShowId);
    });

    describe('when another show started before this one ended', () => {
      /** Spreads the ended show over an hour that ended an hour ago: ten minutes from one row to the next. */
      const spreadOldShow = () =>
        sql.unsafe(
          `WITH s AS (
             UPDATE ${SCHEMA}.shows SET start_time = now() - interval '2 hours', end_time = now() - interval '1 hour'
             WHERE id = $1 RETURNING id, start_time, end_time)
           UPDATE ${SCHEMA}.flowsheet f
           SET add_time = CASE WHEN f.entry_type IN ('show_end', 'dj_leave') THEN s.end_time
                               ELSE s.start_time + f.play_order * interval '10 minutes' END
           FROM s WHERE f.show_id = s.id`,
          [oldShowId]
        );
      const insertShow = (minutesAfterStart, name = 'overlap') =>
        sql.unsafe(
          `INSERT INTO ${SCHEMA}.shows (show_name, start_time, end_time)
           SELECT $2, start_time + $3::int * interval '1 minute', end_time + interval '1 hour' FROM ${SCHEMA}.shows WHERE id = $1`,
          [oldShowId, NAME_PREFIX + name, minutesAfterStart]
        );
      /** The show in the order the public feed reads it, with each row's time against the show's own span. */
      const inFeedOrder = () =>
        sql.unsafe(
          `SELECT f.*, f.add_time >= s.start_time AS after_start, f.add_time <= s.end_time AS by_end,
                  f.add_time = max(f.add_time) FILTER (WHERE f.track_title = 'Cosoco') OVER () AS with_last_song
           FROM ${SCHEMA}.flowsheet f JOIN ${SCHEMA}.shows s ON s.id = f.show_id WHERE s.id = $1 ORDER BY f.add_time, f.id`,
          [oldShowId]
        );

      test.each([
        ['at the same instant', [0]],
        ['at the same instant, several times over', [0, 0, 0]],
        ['between two of its songs', [35]],
        ['between its last song and its end', [50]],
      ])('%s, a late entry still follows its own last entry', async (_when, starts) => {
        await endWithNoSuccessor();
        await spreadOldShow();
        for (const minutes of starts) {
          await insertShow(minutes);
        }

        for (const title of LATE) {
          await post(MANAGER, track(title, { show_id: oldShowId })).expect(201);
        }

        const expected = [...opening, 'la paradoja', 'Cosoco', ...LATE, ...closing];
        const rows = await inFeedOrder();
        expect(rows.map(label)).toEqual(expected);
        expect((await rowsOf(oldShowId)).map(label)).toEqual(expected);
        expect(rows.filter((r) => LATE.includes(r.track_title)).map((r) => r.with_last_song)).toEqual([
          true,
          true,
          true,
        ]);
        expect(rows.every((r) => r.after_start && r.by_end)).toBe(true);
      });

      test.each([
        ['at the same instant', 0],
        ['after it ended', 90],
      ])(
        'a show with no entries takes a late one at its own start, with another show started %s',
        async (_when, minutes) => {
          await endWithNoSuccessor();
          await spreadOldShow();
          await sql.unsafe(`DELETE FROM ${SCHEMA}.flowsheet WHERE show_id = $1`, [oldShowId]);
          await insertShow(minutes);

          await post(MANAGER, track('only', { show_id: oldShowId })).expect(201);

          const [{ at_start }] = await sql.unsafe(
            `SELECT f.add_time = s.start_time AS at_start FROM ${SCHEMA}.flowsheet f JOIN ${SCHEMA}.shows s ON s.id = f.show_id WHERE s.id = $1`,
            [oldShowId]
          );
          expect(at_start).toBe(true);
        }
      );

      test('a show with no length keeps its late entry and its end at or after its start', async () => {
        await endWithNoSuccessor();
        await spreadOldShow();
        await sql.unsafe(`UPDATE ${SCHEMA}.shows SET end_time = start_time WHERE id = $1`, [oldShowId]);
        await sql.unsafe(
          `UPDATE ${SCHEMA}.flowsheet f SET add_time = s.start_time FROM ${SCHEMA}.shows s WHERE s.id = $1 AND f.show_id = s.id`,
          [oldShowId]
        );
        await insertShow(0);

        await post(MANAGER, track('late one', { show_id: oldShowId })).expect(201);

        const rows = await inFeedOrder();
        expect(rows.map(label)).toEqual([...opening, 'la paradoja', 'Cosoco', 'late one', ...closing]);
        expect(rows.every((r) => r.after_start && r.by_end)).toBe(true);
      });

      test('the show that took over is still the limit for an entry that raced it', async () => {
        await takeOver();
        await insertShow(0);
        await sql.unsafe(
          `UPDATE ${SCHEMA}.flowsheet SET add_time = now() WHERE show_id = $1 AND track_title = 'Cosoco'`,
          [oldShowId]
        );

        await post(global.access_token, track('late one', { show_id: oldShowId })).expect(201);

        const [{ placed }] = await sql.unsafe(
          `SELECT f.add_time < live.start_time AND f.add_time >= s.start_time AS placed
           FROM ${SCHEMA}.flowsheet f JOIN ${SCHEMA}.shows s ON s.id = f.show_id, ${SCHEMA}.shows live
           WHERE s.id = $1 AND f.track_title = 'late one' AND live.id = $2`,
          [oldShowId, liveShowId]
        );
        expect(placed).toBe(true);
      });
    });

    test('an entry for an old show nobody ever closed does not land in the live show', async () => {
      await openOldShow();
      await fls_util.leave_show(global.primary_dj_id, global.access_token);
      liveShowId = await startShow(NEXT_DJ_ID, NEXT_DJ, 'live');
      await sql.unsafe(`UPDATE ${SCHEMA}.shows SET end_time = NULL WHERE id = $1`, [oldShowId]);
      await sql.unsafe(`DELETE FROM ${SCHEMA}.flowsheet WHERE show_id = $1 AND entry_type = 'show_end'`, [oldShowId]);

      await post(MANAGER, track('late song', { show_id: oldShowId })).expect(201);

      const latest = await request.get('/flowsheet/latest').expect(200);
      expect(latest.body.show_id).toBe(liveShowId);
    });
  });

  /**
   * The reported moment: a DJ presses Enter while the next DJ is taking over. `endShow` claims the show in one statement
   * and writes its closing markers in later ones, so an add can run between them. Each test stops the sign-off at a
   * chosen point by holding a row lock from a second connection, and waits until PostgreSQL itself reports that the
   * request is blocked, so the interleaving never depends on timing.
   */
  describe('the markers of an ended show', () => {
    const MARKERS = ['show_start', 'dj_join', 'dj_leave', 'show_end'];
    const rowOfType = async (type) => (await rowsOf(oldShowId)).find((r) => r.entry_type === type);
    const rowOperations = [
      ['deleting', (auth, row) => remove(auth, row.id)],
      ['editing', (auth, row) => edit(auth, row.id, { message: 'rewritten' })],
      ['moving', (auth, row) => move(auth, row.id, row.play_order === 3 ? 4 : 3)],
    ];
    const table = MARKERS.flatMap((type) => rowOperations.map(([what, act]) => [what, type, act]));

    test.each(table)('%s its %s is a 400 for its own DJ, and changes nothing', async (_what, type, act) => {
      await takeOver();
      const before = await rowsOf(oldShowId);

      const res = await act(global.access_token, await rowOfType(type));

      expect([res.status, res.body.code]).toEqual([400, undefined]);
      expect(await rowsOf(oldShowId)).toEqual(before);
    });

    test.each(table)('%s its %s is still allowed for a manager', async (_what, type, act) => {
      await takeOver();
      const before = await rowsOf(oldShowId);

      expect((await act(MANAGER, await rowOfType(type))).status).toBe(200);
      expect(await rowsOf(oldShowId)).not.toEqual(before);
    });

    // With and without a message: the two bodies are built into rows on different paths.
    const added = MARKERS.flatMap((entry_type) => [
      [entry_type, 'a message', { message: 'forged', entry_type }],
      [entry_type, 'track fields', track('forged', { entry_type })],
      // Nothing validates the type of the field, and the database driver writes this as the bare string.
      [entry_type, 'its type in an array', { message: 'forged', entry_type: [entry_type] }],
    ]);

    test.each(added)('adding a %s with %s is a 400 for its own DJ, and writes nothing', async (_type, _with, body) => {
      await takeOver();
      const before = await rowsOf(oldShowId);

      const res = await post(global.access_token, { ...body, show_id: oldShowId });

      expect([res.status, res.body.code]).toEqual([400, undefined]);
      expect(res.body.message).toContain('cannot be added or changed');
      expect(await rowsOf(oldShowId)).toEqual(before);
    });

    test.each(added)('adding a %s with %s is still allowed for a manager', async (entry_type, _with, body) => {
      await takeOver();

      const res = await post(MANAGER, { ...body, show_id: oldShowId }).expect(201);

      expect(res.body).toMatchObject({ entry_type, show_id: oldShowId });
    });

    test.each(MARKERS)('adding a %s to an open show is still allowed for its DJ', async (entry_type) => {
      await openOldShow();

      await post(global.access_token, { message: 'typed', entry_type, show_id: oldShowId }).expect(201);
      await post(global.access_token, { message: 'typed', entry_type }).expect(201);
    });

    test.each([
      ['a track', track('late song')],
      ['a talkset', { message: 'Talkset', entry_type: 'talkset' }],
      ['a message', { message: 'typed' }],
    ])('adding %s is allowed for its own DJ', async (_what, body) => {
      await takeOver();

      await post(global.access_token, { ...body, show_id: oldShowId }).expect(201);
    });

    test('a DJ who may not edit the show at all is told that instead', async () => {
      await takeOver();

      const res = await remove(NEXT_DJ, (await rowOfType('show_end')).id);

      expect([res.status, res.body.code]).toEqual([403, 'closed_show']);
    });

    test.each(rowOperations)('%s a marker of an open show is still allowed for its DJ', async (_what, act) => {
      await openOldShow();

      expect((await act(global.access_token, await rowOfType('dj_join'))).status).toBe(200);
    });

    test.each(
      ['talkset', 'message', 'breakpoint'].flatMap((type) => rowOperations.map(([what, act]) => [what, type, act]))
    )('%s a %s is allowed for its own DJ', async (_what, type, act) => {
      await takeOver();
      await sql.unsafe(
        `UPDATE ${SCHEMA}.flowsheet SET entry_type = $2, message = 'typed' WHERE show_id = $1 AND track_title = 'Cosoco'`,
        [oldShowId, type]
      );
      const before = await rowsOf(oldShowId);

      expect((await act(global.access_token, await rowOfType(type))).status).toBe(200);
      expect(await rowsOf(oldShowId)).not.toEqual(before);
    });
  });

  describe('how far an entry can be moved', () => {
    const order = async () => (await rowsOf(oldShowId)).map(label);
    const START = ['show_start', 'dj_join'];
    const END = ['dj_leave', 'show_end'];

    // Six rows: show_start 1, dj_join 2, la paradoja 3, Cosoco 4, dj_leave 5, show_end 6.
    test.each([
      ['the last entry', 'la paradoja', 4, 4, [...START, 'Cosoco', 'la paradoja', ...END]],
      ['the closing dj_leave', 'la paradoja', 5, 4, [...START, 'Cosoco', 'la paradoja', ...END]],
      ['show_end', 'la paradoja', 6, 4, [...START, 'Cosoco', 'la paradoja', ...END]],
      ['far past show_end', 'la paradoja', 999, 4, [...START, 'Cosoco', 'la paradoja', ...END]],
      ['past show_end, from the bottom', 'Cosoco', 999, 4, [...START, 'la paradoja', 'Cosoco', ...END]],
      ['show_start', 'Cosoco', 1, 2, ['show_start', 'Cosoco', 'dj_join', 'la paradoja', ...END]],
      ['above show_start', 'Cosoco', -5, 2, ['show_start', 'Cosoco', 'dj_join', 'la paradoja', ...END]],
    ])('to the position of %s, by its own DJ', async (_where, title, to, landed, expected) => {
      await takeOver();

      const res = await move(global.access_token, (await rowByTitle(title)).id, to).expect(200);

      expect(res.body.play_order).toBe(landed);
      expect(await order()).toEqual(expected);
      expect((await rowsOf(oldShowId)).map((r) => r.play_order)).toEqual([1, 2, 3, 4, 5, 6]);
    });

    test.each([
      ['down', 999, ['la paradoja', 'Cosoco', 'stray']],
      ['up', 3, ['stray', 'la paradoja', 'Cosoco']],
    ])('%s, for an entry an unnamed add left below show_end', async (_way, to, songs) => {
      await takeOver();
      await sql.unsafe(
        `INSERT INTO ${SCHEMA}.flowsheet (show_id, entry_type, track_title, play_order) VALUES ($1, 'track', 'stray', 7)`,
        [oldShowId]
      );

      await move(global.access_token, (await rowByTitle('stray')).id, to).expect(200);

      expect(await order()).toEqual([...START, ...songs, ...END]);
    });

    test('a co-host who left mid-show is no limit', async () => {
      await openOldShow();
      await fls_util.leave_show(global.secondary_dj_id, global.secondary_access_token);
      await post(global.access_token, track('Eras')).expect(201);
      await fls_util.leave_show(global.primary_dj_id, global.access_token);

      await move(global.access_token, (await rowByTitle('la paradoja')).id, 999).expect(200);

      expect(await order()).toEqual([...START, 'Cosoco', 'dj_leave', 'Eras', 'la paradoja', 'show_end']);
    });

    test.each([
      ['a manager, on an ended show', takeOver, () => MANAGER, 6],
      ['a DJ, on their open show', openOldShow, () => global.access_token, 4],
    ])('is as unlimited as before for %s', async (_who, arrange, auth, last) => {
      await arrange();
      const { id } = await rowByTitle('la paradoja');

      await move(auth(), id, last).expect(200);
      expect((await order()).at(-1)).toBe('la paradoja');
      await move(auth(), id, 1).expect(200);
      expect((await order())[0]).toBe('la paradoja');
    });
  });

  describe('racing the sign-off', () => {
    let held = [];
    /**
     * Holds the rows `query` locks until the returned function is called, or the test is over. Its `query` runs more on
     * the same connection.
     */
    const hold = async (query, params) => {
      const conn = await sql.reserve();
      await conn.unsafe('BEGIN');
      await conn.unsafe(query, params);
      const release = async () => {
        if (held.includes(release)) {
          held = held.filter((other) => other !== release);
          await conn.unsafe('COMMIT');
          conn.release();
        }
      };
      release.query = (text, values) => conn.unsafe(text, values);
      held.push(release);
      return release;
    };
    // A test that fails while it holds a row must not block the cleanup, or the next test.
    afterEach(() => Promise.all(held.map((release) => release())));

    const holdShow = () => hold(`SELECT 1 FROM ${SCHEMA}.shows WHERE id = $1 FOR UPDATE`, [oldShowId]);
    /** `endShow` deactivates each membership after the claim, so this stops it on that DJ, before `show_end`. */
    const holdMembership = (djId) =>
      hold(`SELECT 1 FROM ${SCHEMA}.show_djs WHERE show_id = $1 AND dj_id = $2 FOR UPDATE`, [oldShowId, djId]);

    const until = async (what, check) => {
      const deadline = Date.now() + 5000;
      while (!(await check())) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting until ${what}`);
        }
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    const untilBlocked = (sessions) =>
      until(`${sessions} session(s) are blocked`, async () => {
        const [{ n }] = await sql`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
        return n === sessions;
      });
    /** The sign-off is past the memberships and queued for the show row, as one of `sessions` blocked ones. */
    const untilSignOffWaitsForShow = (sessions) =>
      until('the sign-off waits for the show row', async () => {
        const [{ n }] = await sql`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0
            AND query NOT ILIKE ${'%show_djs%'}`;
        return n === sessions;
      });

    // Both start the request at once and resolve when it answers.
    const signOff = {
      'the DJ signing off': () => fls_util.leave_show(global.primary_dj_id, global.access_token),
      'the next DJ taking over': () =>
        fls_util.join_show(NEXT_DJ_ID, NEXT_DJ, {
          show_name: `${NAME_PREFIX}live`,
          intent: 'takeover',
          expected_show_id: oldShowId,
        }),
    };
    const addNamed = (title) => post(global.access_token, track(title, { show_id: oldShowId })).then((res) => res);

    const openSolo = async () => {
      oldShowId = await startShow(global.primary_dj_id, global.access_token, 'old');
      await post(global.access_token, track('la paradoja')).expect(201);
    };
    // Two co-hosts: holding the second one's membership stops the sign-off after the first one's turn.
    const openWithCoHosts = async () => {
      await openSolo();
      await fls_util.join_show(global.secondary_dj_id, global.secondary_access_token, { intent: 'join' });
      await sql.unsafe(`INSERT INTO ${SCHEMA}.show_djs (show_id, dj_id, active) VALUES ($1, $2, true)`, [
        oldShowId,
        THIRD_DJ_ID,
      ]);
    };

    const expectSongsBeforeMarkers = async (songs, markers) => {
      const byPlayOrder = await rowsOf(oldShowId);
      const byAddTime = await sql.unsafe(`SELECT * FROM ${SCHEMA}.flowsheet WHERE show_id = $1 ORDER BY add_time, id`, [
        oldShowId,
      ]);
      const tail = [...songs, ...markers];
      expect(byPlayOrder.slice(-tail.length).map(label)).toEqual(tail);
      expect(byAddTime.slice(-tail.length).map(label)).toEqual(tail);
      expect(new Set(byPlayOrder.map((r) => r.play_order)).size).toBe(byPlayOrder.length);
      const [{ agree }] = await sql.unsafe(
        `SELECT bool_and(f.add_time = s.end_time) AS agree FROM ${SCHEMA}.flowsheet f JOIN ${SCHEMA}.shows s ON s.id = f.show_id
         WHERE s.id = $1 AND f.entry_type IN ('show_end', 'dj_leave')`,
        [oldShowId]
      );
      expect(agree).toBe(true);
    };

    const shapes = [
      ['a show with co-hosts', openWithCoHosts, () => THIRD_DJ_ID, ['dj_leave', 'dj_leave', 'show_end']],
      ['a show with one DJ', openSolo, () => global.primary_dj_id, ['show_end']],
    ];
    const cases = Object.keys(signOff).flatMap((who) => shapes.map((shape) => [who, ...shape]));

    test.each(cases)(
      'an add between the claim and the markers, with %s on %s',
      async (who, _shape, open, heldDj, markers) => {
        await open();
        const release = await holdMembership(heldDj());
        const ending = signOff[who]();
        let added;
        try {
          await untilBlocked(1);
          added = await addNamed('late one');
        } finally {
          await release();
        }

        expect(added.status).toBe(201);
        expect((await ending).status).toBe(200);
        await expectSongsBeforeMarkers(['late one'], markers);
        // And one more, now that the markers exist.
        expect((await addNamed('late two')).status).toBe(201);
        await expectSongsBeforeMarkers(['late one', 'late two'], markers);
      }
    );

    test.each(cases)(
      'an add that commits while the markers are being written, with %s on %s',
      async (who, _shape, open, heldDj, markers) => {
        await open();
        const releaseMembership = await holdMembership(heldDj());
        const ending = signOff[who]();
        await untilBlocked(1);
        const releaseShow = await holdShow();
        const adding = addNamed('late one');
        // The add queues on the show row first, then the sign-off runs on into its markers and queues behind it.
        await untilBlocked(2);
        await releaseMembership();
        await untilSignOffWaitsForShow(2);
        await releaseShow();

        expect((await adding).status).toBe(201);
        expect((await ending).status).toBe(200);
        await expectSongsBeforeMarkers(['late one'], markers);
      }
    );

    test.each(cases)(
      'an add that commits just before the claim, with %s on %s',
      async (who, _shape, open, _heldDj, markers) => {
        await open();
        const releaseShow = await holdShow();
        const adding = addNamed('just in time');
        await untilBlocked(1);
        // A takeover has already read the last entry's time by the time it queues here, and cannot see this one.
        const ending = signOff[who]();
        await untilBlocked(2);
        await releaseShow();

        expect((await adding).status).toBe(201);
        expect((await ending).status).toBe(200);
        await expectSongsBeforeMarkers(['just in time'], markers);
      }
    );

    describe('a reorder', () => {
      const moveToBottom = async (title) =>
        move(global.access_token, (await rowByTitle(title)).id, 999).then((res) => res);
      const holdEntry = (title) =>
        hold(`SELECT 1 FROM ${SCHEMA}.flowsheet WHERE show_id = $1 AND track_title = $2 FOR UPDATE`, [
          oldShowId,
          title,
        ]);

      test('that starts during a late add goes below the new entry', async () => {
        await takeOver();
        // Stops the add inside its transaction, holding the show row.
        const release = await hold(
          `SELECT 1 FROM ${SCHEMA}.flowsheet WHERE show_id = $1 AND entry_type = 'show_end' FOR UPDATE`,
          [oldShowId]
        );
        const adding = addNamed('late one');
        await untilBlocked(1);
        const moving = moveToBottom('la paradoja');
        await untilBlocked(2);
        await release();

        expect([(await adding).status, (await moving).status]).toEqual([201, 200]);
        const rows = await rowsOf(oldShowId);
        expect(rows.map(label).slice(2)).toEqual(['Cosoco', 'late one', 'la paradoja', 'dj_leave', 'show_end']);
        expect(rows.map((r) => r.play_order)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      });

      test('that a late add overtakes stays above the new entry', async () => {
        await takeOver();
        const release = await holdEntry('la paradoja');
        const moving = moveToBottom('la paradoja');
        await untilBlocked(1);
        const adding = addNamed('late one');
        await untilBlocked(2);
        await release();

        expect([(await adding).status, (await moving).status]).toEqual([201, 200]);
        const rows = await rowsOf(oldShowId);
        expect(rows.map(label).slice(2)).toEqual(['Cosoco', 'la paradoja', 'late one', 'dj_leave', 'show_end']);
        expect(rows.map((r) => r.play_order)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      });

      test('of show_end by a manager makes a late add wait for the show, not for a marker, so they cannot deadlock', async () => {
        await takeOver();
        const { id } = (await rowsOf(oldShowId)).at(-1);
        // Stops the reorder after it has locked show_end and before it shifts dj_leave. The add moves both.
        const release = await holdEntry('la paradoja');
        const moving = move(MANAGER, id, 3).then((res) => res);
        await untilBlocked(1);
        const adding = addNamed('late one');
        await untilBlocked(2);
        const waiting = await sql`
          SELECT query FROM pg_stat_activity
          WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0 AND query NOT ILIKE 'update%'`;
        await release();

        expect(waiting.map((w) => w.query)).toEqual([expect.stringMatching(/"shows".*for no key update/)]);
        expect([(await adding).status, (await moving).status]).toEqual([201, 200]);
      });

      test.each(['before', 'after'])(
        'that runs just %s the closing markers are written stays above them',
        async (when) => {
          await openWithCoHosts();
          await post(global.access_token, track('Cosoco')).expect(201);
          const releaseMembership = await holdMembership(THIRD_DJ_ID);
          const ending = signOff['the DJ signing off']();
          await untilBlocked(1);
          const releaseShow = await holdShow();
          let moving;
          if (when === 'before') {
            moving = moveToBottom('la paradoja');
            await untilBlocked(2);
            await releaseMembership();
            await untilSignOffWaitsForShow(2);
          } else {
            await releaseMembership();
            await untilSignOffWaitsForShow(1);
            moving = moveToBottom('la paradoja');
            await untilBlocked(2);
          }
          await releaseShow();

          expect([(await ending).status, (await moving).status]).toEqual([200, 200]);
          const rows = await rowsOf(oldShowId);
          expect(rows.slice(-5).map(label)).toEqual(['Cosoco', 'la paradoja', 'dj_leave', 'dj_leave', 'show_end']);
          expect(new Set(rows.map((r) => r.play_order)).size).toBe(rows.length);
        }
      );
    });

    describe('the hourly fill of an add that names the show', () => {
      const HOURS = 2;
      const openWithMissedHours = async () => {
        await openSolo();
        await ageOldShow(HOURS);
      };
      const endOf = async () =>
        (await sql.unsafe(`SELECT end_time::text FROM ${SCHEMA}.shows WHERE id = $1`, [oldShowId]))[0].end_time;
      const holdUsers = () => hold('LOCK TABLE auth_user IN ACCESS EXCLUSIVE MODE', []);

      test.each([
        ['with nobody signed on after', false],
        ['with the next show live', true],
      ])('is not written when the show ends after the first check, %s', async (_next, succeeded) => {
        await openWithMissedHours();
        // The add reads the user table to check the caller, and next to name the DJ. The second lock is queued behind
        // the first read, so the add stops at the next one: authorized on an open show, with nothing written.
        const releaseCheck = await holdUsers();
        const adding = addNamed('late one');
        await untilBlocked(1);
        const holdingNaming = holdUsers();
        await untilBlocked(2);
        await releaseCheck();
        const releaseNaming = await holdingNaming;
        await untilBlocked(1);
        // What a sign-off commits, and a sign-on. Through the API they would wait for the user table too.
        await releaseNaming.query(
          `WITH ended AS (UPDATE ${SCHEMA}.shows SET end_time = date_trunc('milliseconds', clock_timestamp()) WHERE id = $1 RETURNING end_time)
           INSERT INTO ${SCHEMA}.flowsheet (show_id, entry_type, message, add_time, play_order)
           SELECT $1, 'show_end', 'End of Show', end_time, 3 FROM ended`,
          [oldShowId]
        );
        if (succeeded) {
          [{ id: liveShowId }] = await releaseNaming.query(
            `INSERT INTO ${SCHEMA}.shows (show_name, start_time) VALUES ($1, clock_timestamp()) RETURNING id`,
            [`${NAME_PREFIX}live`]
          );
        }
        const [{ end_time: ended }] = await releaseNaming.query(
          `SELECT end_time::text FROM ${SCHEMA}.shows WHERE id = $1`,
          [oldShowId]
        );
        await releaseNaming();

        expect((await adding).status).toBe(201);
        await expectSongsBeforeMarkers(['show_start', 'la paradoja', 'late one'], ['show_end']);
        expect(await rowsOf(oldShowId)).toHaveLength(4);
        expect(await endOf()).toBe(ended);
      });

      test.each([
        ['a track', track('named'), 0],
        ['a breakpoint', { message: 'typed Breakpoint', entry_type: 'breakpoint' }, 1],
      ])('comes before %s on an open show, one marker per missed hour', async (_what, body, own) => {
        await openWithMissedHours();

        const res = await post(global.access_token, { ...body, show_id: oldShowId }).expect(201);

        const rows = await rowsOf(oldShowId);
        expect(rows.at(-1).id).toBe(res.body.id);
        expect(rows.map((r) => r.play_order)).toEqual(rows.map((_, index) => index + 1));
        const hours = rows.filter((r) => r.entry_type === 'breakpoint').map((r) => new Date(r.radio_hour).getTime());
        // One either way: the run can cross an hour, and a breakpoint names the nearest hour, not the last one.
        expect(Math.abs(hours.length - HOURS - own)).toBeLessThanOrEqual(1);
        expect(hours).toEqual(hours.map((_, index) => hours[0] + index * HOUR_MS));
        const byAddTime = await sql.unsafe(
          `SELECT id FROM ${SCHEMA}.flowsheet WHERE show_id = $1 ORDER BY add_time, id`,
          [oldShowId]
        );
        expect(byAddTime.map((r) => r.id)).toEqual(rows.map((r) => r.id));
      });

      test('costs the DJ nothing when it fails', async () => {
        await openWithMissedHours();
        await sql.unsafe(`
          CREATE FUNCTION ${SCHEMA}.bs2701_fail() RETURNS trigger LANGUAGE plpgsql AS
            $f$ BEGIN RAISE EXCEPTION 'bs2701 probe'; END $f$;
          CREATE TRIGGER bs2701_fail BEFORE INSERT ON ${SCHEMA}.flowsheet FOR EACH ROW
            WHEN (NEW.entry_type = 'breakpoint' AND NEW.show_id = ${Number(oldShowId)}) EXECUTE FUNCTION ${SCHEMA}.bs2701_fail();`);
        try {
          expect((await addNamed('named')).status).toBe(201);
        } finally {
          await sql.unsafe(`DROP FUNCTION ${SCHEMA}.bs2701_fail() CASCADE`);
        }

        expect((await rowsOf(oldShowId)).map(label)).toEqual(['show_start', 'la paradoja', 'named']);
      });
    });

    test('a marker is refused when the show ends after the add was first checked', async () => {
      await openSolo();
      const before = await rowsOf(oldShowId);
      // The add still reads an open show, then waits for this row and reads it again once the end has committed.
      const release = await hold(`UPDATE ${SCHEMA}.shows SET end_time = now() WHERE id = $1`, [oldShowId]);
      const adding = post(global.access_token, { message: 'forged', entry_type: 'show_end', show_id: oldShowId }).then(
        (res) => res
      );
      await untilBlocked(1);
      await release();

      expect((await adding).status).toBe(400);
      expect(await rowsOf(oldShowId)).toEqual(before);
    });

    test('an add that names no show is refused as soon as the show is claimed, before any marker exists', async () => {
      await openSolo();
      const release = await holdMembership(global.primary_dj_id);
      const ending = signOff['the DJ signing off']();
      try {
        await untilBlocked(1);
        await post(global.access_token, track('unnamed')).expect(400);
      } finally {
        await release();
      }

      expect((await ending).status).toBe(200);
      await expectSongsBeforeMarkers(['la paradoja'], ['show_end']);
    });

    test('a late add in progress does not hold up an insert that already passed its open-show check', async () => {
      await takeOver();
      // Stops the late add inside its transaction, after it has taken the show row.
      const release = await hold(
        `SELECT 1 FROM ${SCHEMA}.flowsheet WHERE show_id = $1 AND entry_type = 'show_end' FOR UPDATE`,
        [oldShowId]
      );
      const adding = addNamed('late one');
      try {
        await untilBlocked(1);
        await sql.begin(async (tx) => {
          await tx`SET LOCAL lock_timeout = '1s'`;
          await tx.unsafe(
            `INSERT INTO ${SCHEMA}.flowsheet (show_id, entry_type, play_order, message) VALUES ($1, 'message', 99, 'plain')`,
            [oldShowId]
          );
        });
      } finally {
        await release();
      }

      expect((await adding).status).toBe(201);
    });

    test('a sign-off that fails at its last marker leaves the show closed, nobody active, and no stray marker', async () => {
      await openWithCoHosts();
      await sql.unsafe(`
        CREATE FUNCTION ${SCHEMA}.bs2701_fail() RETURNS trigger LANGUAGE plpgsql AS
          $f$ BEGIN RAISE EXCEPTION 'bs2701 probe'; END $f$;
        CREATE TRIGGER bs2701_fail BEFORE INSERT ON ${SCHEMA}.flowsheet FOR EACH ROW
          WHEN (NEW.entry_type = 'show_end' AND NEW.show_id = ${Number(oldShowId)}) EXECUTE FUNCTION ${SCHEMA}.bs2701_fail();`);
      try {
        await request
          .post('/flowsheet/end')
          .set('Authorization', global.access_token)
          .send({ dj_id: global.primary_dj_id })
          .expect(500);
      } finally {
        await sql.unsafe(`DROP FUNCTION ${SCHEMA}.bs2701_fail() CASCADE`);
      }

      const [state] = await sql.unsafe(
        `SELECT end_time IS NOT NULL AS ended,
                (SELECT count(*)::int FROM ${SCHEMA}.show_djs WHERE show_id = s.id AND active) AS active,
                (SELECT count(*)::int FROM ${SCHEMA}.flowsheet WHERE show_id = s.id AND entry_type = 'dj_leave') AS leaves
         FROM ${SCHEMA}.shows s WHERE id = $1`,
        [oldShowId]
      );
      expect(state).toEqual({ ended: true, active: 0, leaves: 0 });
      expect((await addNamed('late one')).status).toBe(201);
    });

    test('of two sign-offs at once, one closes the show and the other gets a 400 and writes no marker', async () => {
      await openSolo();
      const release = await holdShow();
      const both = [signOff['the DJ signing off'](), signOff['the DJ signing off']()];
      await untilBlocked(2);
      await release();

      expect((await Promise.all(both)).map((r) => r.status).sort()).toEqual([200, 400]);
      expect((await rowsOf(oldShowId)).filter((r) => r.entry_type === 'show_end')).toHaveLength(1);
    });
  });

  describe('what a late entry does not do', () => {
    test('creates no hour markers, on either show', async () => {
      await takeOver();
      await ageOldShow(5);

      await post(global.access_token, track('late song', { show_id: oldShowId })).expect(201);

      const rows = [...(await rowsOf(oldShowId)), ...(await rowsOf(liveShowId))];
      expect(rows.filter((r) => r.entry_type === 'breakpoint')).toEqual([]);
    });

    test.each([
      ['named by entry_type', { message: 'top of the hour', entry_type: 'breakpoint' }],
      ['inferred from the message', { message: '2:00 PM Breakpoint' }],
      ['on a track-shaped body', track('x', { entry_type: 'breakpoint' })],
      ['with its type in an array', { message: 'typed', entry_type: ['breakpoint'] }],
    ])('a breakpoint %s is refused with a 400, for a DJ and a manager', async (_how, body) => {
      await takeOver();
      const before = await rowsOf(oldShowId);

      await post(global.access_token, { ...body, show_id: oldShowId }).expect(400);
      await post(MANAGER, { ...body, show_id: oldShowId }).expect(400);

      expect(await rowsOf(oldShowId)).toEqual(before);
    });

    test.each([
      ['a talkset', { message: 'Talkset', entry_type: 'talkset' }, 'talkset'],
      [
        'a spotlight',
        { entry_type: 'spotlight', spotlight_role: 'guest', spotlight_name: 'Jessica Pratt' },
        'spotlight',
      ],
    ])('%s is accepted and lands before the closing markers', async (_what, body, entry_type) => {
      await takeOver();

      await post(global.access_token, { ...body, show_id: oldShowId }).expect(201);

      expect((await rowsOf(oldShowId)).slice(-3).map(label)).toEqual([entry_type, 'dj_leave', 'show_end']);
    });

    test('reaches live clients as a refetch, never as a new song', async () => {
      await takeOver();
      const events = [];
      const url = new URL(`${process.env.TEST_HOST}:${process.env.PORT}/events/stream?topics=live-fs-topic`);
      const stream = await new Promise((resolve, reject) => {
        const req = http.get(url, (res) => {
          let buffer = '';
          res.on('error', () => {});
          res.on('data', (chunk) => {
            const parts = (buffer + chunk).split('\n\n');
            buffer = parts.pop();
            for (const part of parts.filter((p) => p.startsWith('data: '))) {
              events.push(JSON.parse(part.slice(6)));
              resolve(req);
            }
          });
        });
        req.on('error', reject);
      });

      try {
        const late = await post(global.access_token, track('late song', { show_id: oldShowId })).expect(201);
        // A live add afterwards bounds the wait: once its insert has arrived, the late row's would have too.
        const live = await post(NEXT_DJ, track('Back, Baby', { artist_name: 'Jessica Pratt' })).expect(201);
        const deadline = Date.now() + 5000;
        const inserted = () => events.filter((e) => e.type === 'insert').map((e) => e.payload.id);
        while (!inserted().includes(live.body.id) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
        }

        expect(inserted()).toEqual([live.body.id]);
        expect(inserted()).not.toContain(late.body.id);
        expect(events.filter((e) => e.type === 'refetch').map((e) => e.payload.source)).toContain('late-add');
      } finally {
        stream.destroy();
      }
    });
  });

  describe('show_id on POST /flowsheet', () => {
    test('naming the open show adds to it like an unnamed add', async () => {
      await openOldShow();

      const res = await post(global.access_token, track('named', { show_id: oldShowId })).expect(201);

      expect(res.body.show_id).toBe(oldShowId);
      expect((await rowsOf(oldShowId)).at(-1).track_title).toBe('named');
      expect((await request.get('/flowsheet/latest').expect(200)).body.id).toBe(res.body.id);
    });

    test('a show that does not exist is a 404, for a DJ and a manager', async () => {
      await takeOver();

      await post(global.access_token, track('x', { show_id: 2147483647 })).expect(404);
      await post(MANAGER, track('x', { show_id: 2147483647 })).expect(404);
    });

    test.each([['12'], [0], [1.5], [null]])('show_id %p is a 400', async (show_id) => {
      await takeOver();

      await post(global.access_token, track('x', { show_id })).expect(400);
    });

    test('omitted, it still refuses anyone not on the open show, managers and the outgoing DJ included', async () => {
      await takeOver();

      await post(MANAGER, track('x')).expect(400);
      await post(global.access_token, track('x')).expect(400);
      const added = await post(NEXT_DJ, track('x')).expect(201);
      expect(added.body.show_id).toBe(liveShowId);
    });
  });

  describe('editable_until on GET /flowsheet/playlist', () => {
    const endMs = async () =>
      new Date(
        (await sql.unsafe(`SELECT end_time FROM ${SCHEMA}.shows WHERE id = $1`, [oldShowId]))[0].end_time
      ).getTime();

    test('is null while the show is open', async () => {
      await openOldShow();

      expect((await playlist()).editable_until).toBeNull();
    });

    test.each([
      ['a show that just ended', 0],
      ['a show that ended long ago', 24 * 365],
    ])('is the end plus 24 hours for %s', async (_when, hours) => {
      await takeOver();
      await ageOldShow(hours);

      expect((await playlist()).editable_until).toBe(new Date((await endMs()) + 24 * HOUR_MS).toISOString());
    });

    test('comes from the show_end marker when end_time was never written', async () => {
      await takeOver();
      const expected = new Date((await endMs()) + 24 * HOUR_MS).toISOString();
      await sql.unsafe(`UPDATE ${SCHEMA}.shows SET end_time = NULL WHERE id = $1`, [oldShowId]);

      expect((await playlist()).editable_until).toBe(expected);
    });
  });

  test('the show details stay closed to its own DJ as soon as the show ends', async () => {
    await takeOver();

    const res = await request
      .patch(`/flowsheet/shows/${oldShowId}`)
      .set('Authorization', global.access_token)
      .send({ show_name: `${NAME_PREFIX}renamed` });

    expect([res.status, res.body.code]).toEqual([403, 'closed_show']);
  });
});
