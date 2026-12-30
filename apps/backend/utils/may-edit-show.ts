import type { FSEntry } from '@wxyc/database';

/**
 * The one rule for who may edit an existing show, or its entries (BS#3455, BS#3678, BS#2701). A caller holding
 * `flowsheet: manage` (music directors and station managers) may edit any show at any time, open or ended, including
 * someone else's live show. While a show is on the air, the DJs active on it (primary or co-host) may edit it. Once it
 * has ended, the DJs who were on it may still add, edit, delete and reorder its ENTRIES for 24 hours, so a DJ whose
 * show was ended by the next DJ's sign-on can finish typing it. The show's DETAILS (program, title) and its MARKERS (who
 * started, joined, left and ended it, and when) close to them at the end. Callers turn the decision into a response.
 */

/** How long after a show ends its own DJs may still change its entries. */
export const SHOW_EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * When a show's own DJs stop being able to change its entries, or null while it is on the air. `mayEditShow` enforces
 * this instant and `GET /flowsheet/playlist` publishes it as `editable_until`, so the two cannot disagree.
 */
export const showEditableUntil = (ended_at: Date | null): Date | null =>
  ended_at ? new Date(ended_at.getTime() + SHOW_EDIT_WINDOW_MS) : null;

export type ShowEditCaller = {
  id: string;
  /** Holds `flowsheet: manage`. */
  canManageFlowsheet: boolean;
};

export type ShowEditTarget = {
  /**
   * When the show ended, or null while it is on the air: `shows.end_time`, or the time of the `show_end` marker when
   * that is the show's newest row and the column was never written (BS#2065).
   */
  ended_at: Date | null;
  /**
   * Ids of the DJs who count as on the show: the active ones while it is on the air, every one it ever had once it has
   * ended, because ending a show deactivates them all. Empty means nobody.
   */
  dj_ids: string[];
};

/** What the caller wants to change. Only `entries` has a window after the show ends. */
export type ShowEditScope = 'entries' | 'details' | 'markers';

const MARKER_TYPES: ReadonlySet<string> = new Set(['show_start', 'show_end', 'dj_join', 'dj_leave']);

/**
 * The scope that adding, or writing to, a flowsheet row of this type falls under. An add's type comes from the request
 * unvalidated, and the database driver writes `['show_end']` as `show_end`, so it is compared as the same string.
 */
export const entryEditScope = (entry_type: FSEntry['entry_type'] = 'track'): ShowEditScope =>
  MARKER_TYPES.has(String(entry_type)) ? 'markers' : 'entries';

export type ShowEditDecision =
  { allowed: true } | { allowed: false; status: 400 | 403; message: string; code?: 'closed_show' };

const closedShow = (because: string): ShowEditDecision => ({
  allowed: false,
  status: 403,
  message: `Forbidden: this show ${because}; only a music director or station manager may edit it`,
  code: 'closed_show',
});

export const mayEditShow = (
  caller: ShowEditCaller,
  show: ShowEditTarget,
  scope: ShowEditScope,
  now: Date = new Date()
): ShowEditDecision => {
  if (caller.canManageFlowsheet) {
    return { allowed: true };
  }
  const onShow = show.dj_ids.includes(caller.id);
  const editableUntil = showEditableUntil(show.ended_at);
  if (editableUntil === null) {
    return onShow
      ? { allowed: true }
      : { allowed: false, status: 400, message: 'Bad Request: DJ not a member of the show this entry belongs to' };
  }
  if (scope === 'details') {
    return closedShow('has ended');
  }
  if (!onShow) {
    return closedShow('has ended and you were not on it');
  }
  if (now.getTime() >= editableUntil.getTime()) {
    return closedShow('ended more than 24 hours ago');
  }
  // Not `closed_show`: clients read that code as "this show is closed to you", and its entries are not.
  return scope === 'markers'
    ? {
        allowed: false,
        status: 400,
        message:
          'Bad Request: entries that record when a show or a DJ on it started or ended cannot be added or changed once the show is over',
      }
    : { allowed: true };
};
