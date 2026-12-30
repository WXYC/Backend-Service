import { db, createMockQueryChain } from '../../mocks/database.mock';
import { endShow } from '../../../apps/backend/services/flowsheet.service';

const makeAwaitablePlayOrderChain = (max: number) => {
  const chain = createMockQueryChain();
  (chain as unknown as { then: (resolve: (v: unknown) => void) => void }).then = (resolve) => resolve([{ max }]);
  return chain;
};

describe('endShow', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('persists dj_name (from user.djName) on the show_end flowsheet row', async () => {
    // remaining_djs select — no guests so the loop is a no-op
    const remainingDjsSelect = createMockQueryChain();
    remainingDjsSelect.where.mockResolvedValue([]);
    db.select.mockReturnValueOnce(remainingDjsSelect);

    // primary DJ user lookup
    const userSelect = createMockQueryChain();
    userSelect.limit.mockResolvedValue([{ djName: 'DJ Night Owl', name: 'Riley Owens' }]);
    db.select.mockReturnValueOnce(userSelect);

    // nextPlayOrder select for the flowsheet insert
    db.select.mockReturnValueOnce(makeAwaitablePlayOrderChain(7));

    // flowsheet insert — inspection target
    const flowsheetInsert = createMockQueryChain([{ id: 999 }]);
    db.insert.mockReturnValueOnce(flowsheetInsert);

    // shows update (end_time) — the compare-and-set that claims the show. It
    // runs FIRST now, and endShow returns its .returning() row directly (no
    // getLatestShow re-read; BS#1119 follow-up)
    db.update.mockReturnValueOnce(createMockQueryChain([{ id: 42, end_time: new Date() }]));

    await endShow({ id: 42, primary_dj_id: 'user-1' } as unknown as Parameters<typeof endShow>[0]);

    const flowsheetValues = flowsheetInsert.values.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(flowsheetValues).toEqual(
      expect.objectContaining({
        entry_type: 'show_end',
        dj_name: 'DJ Night Owl',
      })
    );
  });

  it('persists null dj_name when djName is null — never leaks auth_user.name (BS#1371 PII)', async () => {
    const remainingDjsSelect = createMockQueryChain();
    remainingDjsSelect.where.mockResolvedValue([]);
    db.select.mockReturnValueOnce(remainingDjsSelect);

    const userSelect = createMockQueryChain();
    userSelect.limit.mockResolvedValue([{ djName: null, name: 'Riley Owens (real name)' }]);
    db.select.mockReturnValueOnce(userSelect);

    db.select.mockReturnValueOnce(makeAwaitablePlayOrderChain(0));

    const flowsheetInsert = createMockQueryChain([{ id: 999 }]);
    db.insert.mockReturnValueOnce(flowsheetInsert);
    db.update.mockReturnValueOnce(createMockQueryChain([{ id: 42, end_time: new Date() }]));

    await endShow({ id: 42, primary_dj_id: 'user-1' } as unknown as Parameters<typeof endShow>[0]);

    const flowsheetValues = flowsheetInsert.values.mock.calls[0]?.[0] as Record<string, unknown>;
    // show_end row is kept (the show ended) but dj_name is null; endShow's
    // asymmetric-fallback emits the degraded message body.
    expect(flowsheetValues.dj_name).toBeNull();
  });

  /**
   * BS#2093, decided by BS#2235. This used to `throw new Error('Primary DJ not
   * found')`, which made a NULL-primary show permanently un-endable — and
   * `shows.primary_dj_id` is `onDelete: 'set null'`, so deleting a DJ's
   * account orphans every show they ran. The legacy ETL cohort is the bulk of
   * it: 2,813 of production's 2,814 open shows carried NULL here on
   * 2026-08-21, and they are exactly what `POST /flowsheet/shows/:id/force-end`
   * exists to close.
   */
  it('ends a show whose primary_dj_id is NULL, with the degraded marker wording', async () => {
    const remainingDjsSelect = createMockQueryChain();
    remainingDjsSelect.where.mockResolvedValue([]);
    db.select.mockReturnValueOnce(remainingDjsSelect);

    // No user lookup happens on this path — there is no id to look up — so the
    // next select the implementation reaches for is nextPlayOrder's.
    db.select.mockReturnValueOnce(makeAwaitablePlayOrderChain(3));

    const flowsheetInsert = createMockQueryChain([{ id: 999 }]);
    db.insert.mockReturnValueOnce(flowsheetInsert);
    db.update.mockReturnValueOnce(createMockQueryChain([{ id: 74840, end_time: new Date() }]));

    const finalized = await endShow({
      id: 74840,
      primary_dj_id: null,
    } as unknown as Parameters<typeof endShow>[0]);

    expect(finalized).toMatchObject({ id: 74840 });

    const flowsheetValues = flowsheetInsert.values.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(flowsheetValues).toEqual(expect.objectContaining({ entry_type: 'show_end', show_id: 74840, dj_name: null }));
    // The name-less template, same one an unresolvable djName produces.
    expect(flowsheetValues.message).toMatch(/^End of show: /);
  });

  it('deactivates every show_djs row when primary_dj_id is NULL', async () => {
    // The loop skips the primary so it does not write itself a leave marker.
    // With a NULL primary, `dj.dj_id === primary_dj_id` is false for every row
    // (dj_id is NOT NULL), so every membership deactivates and every co-host
    // gets a leave marker — correct for an ownerless show.
    const remainingDjsSelect = createMockQueryChain();
    remainingDjsSelect.where.mockResolvedValue([{ show_id: 74840, dj_id: 'guest-1', active: true }]);
    db.select.mockReturnValueOnce(remainingDjsSelect);

    // createLeaveNotification: user lookup, then nextPlayOrder, then insert.
    const guestUserSelect = createMockQueryChain();
    guestUserSelect.limit.mockResolvedValue([{ djName: 'DJ Guest' }]);
    db.select.mockReturnValueOnce(guestUserSelect);
    db.select.mockReturnValueOnce(makeAwaitablePlayOrderChain(1));
    const leaveInsert = createMockQueryChain([{ id: 111 }]);
    db.insert.mockReturnValueOnce(leaveInsert);

    // Then the show_end marker's own nextPlayOrder + insert.
    db.select.mockReturnValueOnce(makeAwaitablePlayOrderChain(2));
    db.insert.mockReturnValueOnce(createMockQueryChain([{ id: 999 }]));

    const showDjsUpdate = createMockQueryChain([{ show_id: 74840, dj_id: 'guest-1', active: false }]);
    db.update.mockReturnValueOnce(createMockQueryChain([{ id: 74840, end_time: new Date() }]));
    db.update.mockReturnValueOnce(showDjsUpdate);

    await endShow({ id: 74840, primary_dj_id: null } as unknown as Parameters<typeof endShow>[0]);

    expect(showDjsUpdate.set).toHaveBeenCalledWith({ active: false });
    expect(leaveInsert.values).toHaveBeenCalledWith(expect.objectContaining({ entry_type: 'dj_leave' }));
  });

  /**
   * BS#2235 review finding 1/2 — `endShow` was written for a DJ signing off
   * NOW, and the operator path reuses it for shows that stopped long ago. The
   * two public reads that make `now()` wrong there (rather than merely
   * imprecise) are set out once, on `endShow` itself.
   */
  it('stamps end_time and the marker add_time from the supplied instant, not now()', async () => {
    const endedAt = new Date('2006-04-02T05:15:30.276Z');

    const remainingDjsSelect = createMockQueryChain();
    remainingDjsSelect.where.mockResolvedValue([]);
    db.select.mockReturnValueOnce(remainingDjsSelect);

    const userSelect = createMockQueryChain();
    userSelect.limit.mockResolvedValue([{ djName: 'DJ Flacko' }]);
    db.select.mockReturnValueOnce(userSelect);
    db.select.mockReturnValueOnce(makeAwaitablePlayOrderChain(1));

    const flowsheetInsert = createMockQueryChain([{ id: 999 }]);
    db.insert.mockReturnValueOnce(flowsheetInsert);

    const showsUpdate = createMockQueryChain([{ id: 72464, end_time: endedAt }]);
    db.update.mockReturnValueOnce(showsUpdate);

    await endShow({ id: 72464, primary_dj_id: 'user-1' } as unknown as Parameters<typeof endShow>[0], endedAt);

    expect(showsUpdate.set).toHaveBeenCalledWith({ end_time: endedAt });

    const flowsheetValues = flowsheetInsert.values.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(flowsheetValues.add_time).toEqual(endedAt);
    // The rendered wording follows the same instant, so a closed show cannot
    // disagree with its own marker about when it ended.
    expect(flowsheetValues.message).toContain('2006');
  });

  it('defaults to now() when no instant is supplied, leaving the live sign-off unchanged', async () => {
    const remainingDjsSelect = createMockQueryChain();
    remainingDjsSelect.where.mockResolvedValue([]);
    db.select.mockReturnValueOnce(remainingDjsSelect);

    const userSelect = createMockQueryChain();
    userSelect.limit.mockResolvedValue([{ djName: 'DJ Night Owl' }]);
    db.select.mockReturnValueOnce(userSelect);
    db.select.mockReturnValueOnce(makeAwaitablePlayOrderChain(1));
    db.insert.mockReturnValueOnce(createMockQueryChain([{ id: 999 }]));

    const showsUpdate = createMockQueryChain([{ id: 42, end_time: new Date() }]);
    db.update.mockReturnValueOnce(showsUpdate);

    const before = Date.now();
    await endShow({ id: 42, primary_dj_id: 'user-1' } as unknown as Parameters<typeof endShow>[0]);
    const after = Date.now();

    const stamped = (showsUpdate.set.mock.calls[0]?.[0] as { end_time: Date }).end_time;
    expect(stamped.getTime()).toBeGreaterThanOrEqual(before);
    expect(stamped.getTime()).toBeLessThanOrEqual(after);
  });

  /**
   * BS#2235 review finding 3. The marker name used to come from a bare
   * `auth_user.dj_name` read, which ignored `shows.dj_name_override` — so a
   * show carrying an override put it on `show_start` and on every track row,
   * then reverted here, leaving the one within-show inconsistency BS#1321 set
   * out to remove on the closing marker.
   */
  it('honours dj_name_override on the show_end marker', async () => {
    const remainingDjsSelect = createMockQueryChain();
    remainingDjsSelect.where.mockResolvedValue([]);
    db.select.mockReturnValueOnce(remainingDjsSelect);

    db.select.mockReturnValueOnce(makeAwaitablePlayOrderChain(4));

    const flowsheetInsert = createMockQueryChain([{ id: 999 }]);
    db.insert.mockReturnValueOnce(flowsheetInsert);
    db.update.mockReturnValueOnce(createMockQueryChain([{ id: 42, end_time: new Date() }]));

    await endShow({
      id: 42,
      primary_dj_id: 'user-1',
      dj_name_override: 'Aubrey Hearst',
    } as unknown as Parameters<typeof endShow>[0]);

    const flowsheetValues = flowsheetInsert.values.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(flowsheetValues.dj_name).toBe('Aubrey Hearst');
  });

  /**
   * The other half of finding 3: with a NULL `primary_dj_id` there is no user
   * row at all, so the old bare read resolved `null` for the ENTIRE legacy
   * cohort and wrote a nameless marker among sibling rows that do carry the
   * tubafrenzy handle.
   */
  it('falls back to legacy_dj_name on the show_end marker of an ownerless show', async () => {
    const remainingDjsSelect = createMockQueryChain();
    remainingDjsSelect.where.mockResolvedValue([]);
    db.select.mockReturnValueOnce(remainingDjsSelect);

    db.select.mockReturnValueOnce(makeAwaitablePlayOrderChain(2));

    const flowsheetInsert = createMockQueryChain([{ id: 999 }]);
    db.insert.mockReturnValueOnce(flowsheetInsert);
    db.update.mockReturnValueOnce(createMockQueryChain([{ id: 73249, end_time: new Date() }]));

    await endShow({
      id: 73249,
      primary_dj_id: null,
      legacy_dj_name: 'DJ Mouseness',
    } as unknown as Parameters<typeof endShow>[0]);

    const flowsheetValues = flowsheetInsert.values.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(flowsheetValues.dj_name).toBe('DJ Mouseness');
    expect(flowsheetValues.message).toContain('DJ Mouseness');
  });

  it('rejects the loser of a concurrent double-end without writing a second show_end marker', async () => {
    // The end_time UPDATE is a compare-and-set (`WHERE id = ? AND end_time IS
    // NULL`) and runs FIRST, before any other write. The controller's own
    // `end_time !== null` guard only rejects a second end after the first
    // COMMITS — a double-click has both requests reading a live show, and
    // without the CAS both wrote a marker and both returned 200, so the mirror
    // signed tubafrenzy off twice. An empty `.returning()` is the loser.
    db.update.mockReturnValueOnce(createMockQueryChain([]));

    const flowsheetInsert = createMockQueryChain([{ id: 999 }]);
    db.insert.mockReturnValueOnce(flowsheetInsert);

    await expect(
      endShow({ id: 42, primary_dj_id: 'user-1' } as unknown as Parameters<typeof endShow>[0])
    ).rejects.toMatchObject({ statusCode: 400 });

    // Claiming the show comes before every other write, so the loser leaves no
    // trace at all: no second show_end marker, no guest-DJ deactivation.
    expect(flowsheetInsert.values).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
  });

  /**
   * BS#2236. `endShow` used to fan the co-hosts' `dj_leave` writes out under
   * `Promise.all`; each one read `nextPlayOrder` before any of them inserted,
   * so every co-host got the same value (show 1951164: two rows at 144). This
   * models `flowsheet.play_order` as a store that `nextPlayOrder` reads and an
   * insert appends to, which is the only thing that distinguishes concurrent
   * writes from sequential ones — queued `mockReturnValueOnce` values cannot.
   */
  describe('with several active co-hosts', () => {
    // Earlier tests leave unconsumed mockReturnValueOnce entries behind, which
    // would take precedence over the implementations below.
    beforeEach(() => {
      db.select.mockReset();
      db.insert.mockReset();
      db.update.mockReset();
    });

    it('writes distinct, increasing play_order values, with show_end after all of them', async () => {
      const playOrders: number[] = [4];
      const inserted: Array<Record<string, unknown>> = [];

      const activeDjs = ['host-1', 'guest-1', 'guest-2', 'guest-3'].map((dj_id) => ({
        show_id: 42,
        dj_id,
        active: true,
      }));
      let plainSelects = 0;
      db.select.mockImplementation((fields?: Record<string, unknown>) => {
        if (fields && 'max' in fields) {
          // nextPlayOrder: reads the store at await time, as the real query reads the table
          const chain = { from: () => chain, where: () => chain } as Record<string, unknown>;
          chain.then = (resolve: (v: unknown) => void) => resolve([{ max: Math.max(...playOrders) }]);
          return chain;
        }
        // The first argument-less select is the remaining co-host list; every other read is a user lookup.
        const rows = !fields && plainSelects++ === 0 ? activeDjs : [{ djName: 'DJ Co-Host' }];
        const lookup = Promise.resolve(rows) as Promise<unknown[]> & { limit?: () => Promise<unknown[]> };
        lookup.limit = () => Promise.resolve(rows);
        const chain = { from: () => chain, where: () => lookup };
        return chain;
      });
      db.insert.mockImplementation(() => ({
        values: (row: Record<string, unknown>) => {
          inserted.push(row);
          playOrders.push(row.play_order as number);
          return { returning: () => Promise.resolve([row]) };
        },
      }));
      // The show_djs deactivations take the default; the end_time claim comes first.
      db.update.mockReturnValue(createMockQueryChain());
      db.update.mockReturnValueOnce(createMockQueryChain([{ id: 42, end_time: new Date() }]));

      await endShow({ id: 42, primary_dj_id: 'host-1' } as unknown as Parameters<typeof endShow>[0]);

      const leaves = inserted.filter((row) => row.entry_type === 'dj_leave').map((row) => row.play_order);
      const end = inserted.find((row) => row.entry_type === 'show_end');
      expect(leaves).toEqual([5, 6, 7]);
      expect(end?.play_order).toBe(8);
    });

    it('writes the closing markers on the transaction that holds the show row, never on the pool (BS#2701)', async () => {
      // A pool query from inside an open transaction needs a second connection, which can exhaust the pool.
      const rows = (list: unknown[]) => {
        const chain = createMockQueryChain(list);
        (chain as unknown as { then: (resolve: (v: unknown) => void) => void }).then = (resolve) => resolve(list);
        return chain;
      };
      const trx = {
        select: jest.fn(() => rows([{ djName: 'DJ Co-Host', max: 4 }])),
        insert: jest.fn(() => rows([{ id: 1 }])),
        update: jest.fn(() => rows([{ id: 42, end_time: new Date('2026-10-01T20:00:00Z') }])),
      };
      const poolQueries = () => db.select.mock.calls.length + db.insert.mock.calls.length + db.update.mock.calls.length;
      const poolQueriesAround: number[] = [];
      db.select.mockImplementation(() => rows([{ show_id: 42, dj_id: 'guest-1', active: true, djName: 'DJ A' }]));
      db.update.mockImplementation(() => rows([{ id: 42, end_time: new Date() }]));
      db.transaction.mockImplementationOnce(async (fn: (tx: unknown) => Promise<void>) => {
        poolQueriesAround.push(poolQueries());
        await fn(trx);
        poolQueriesAround.push(poolQueries());
      });

      await endShow({ id: 42, primary_dj_id: 'host-1' } as unknown as Parameters<typeof endShow>[0]);

      expect(trx.insert).toHaveBeenCalledTimes(2);
      expect(trx.update.mock.invocationCallOrder[0]).toBeLessThan(trx.insert.mock.invocationCallOrder[0]);
      expect(poolQueriesAround[1]).toBe(poolQueriesAround[0]);
    });
  });
});
