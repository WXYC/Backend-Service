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
    [
      'edit',
      async (auth) =>
        request
          .patch('/flowsheet')
          .set('Authorization', auth)
          .send({ entry_id: (await rowByTitle('Cosoco')).id, data: { track_title: 'Cosoco (corrected)' } }),
      200,
    ],
    [
      'delete',
      async (auth) =>
        request
          .delete('/flowsheet')
          .set('Authorization', auth)
          .send({ entry_id: (await rowByTitle('Cosoco')).id }),
      200,
    ],
    [
      'reorder',
      async (auth) =>
        request
          .patch('/flowsheet/play-order')
          .set('Authorization', auth)
          .send({
            entry_id: (await rowByTitle('Cosoco')).id,
            new_position: (await rowByTitle('la paradoja')).play_order,
          }),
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
  describe('racing the sign-off', () => {
    /** Holds the rows `query` locks until the returned function is called. */
    const hold = async (query, params) => {
      const conn = await sql.reserve();
      await conn.unsafe('BEGIN');
      await conn.unsafe(query, params);
      return async () => {
        await conn.unsafe('COMMIT');
        conn.release();
      };
    };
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
        await until('the sign-off waits for the show row', async () => {
          const [{ n }] = await sql`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0
              AND query NOT ILIKE ${'%show_djs%'}`;
          return n === 2;
        });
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
