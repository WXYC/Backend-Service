/**
 * The one rule for who may edit an existing show, or its entries (BS#3455, BS#3678, BS#2701). A caller holding
 * `flowsheet: manage` (music directors and station managers) may edit any show at any time, open or ended, including
 * someone else's live show. While a show is on the air, the DJs active on it (primary or co-host) may edit it. Once it
 * has ended, the DJs who were on it may still add, edit, delete and reorder its ENTRIES for 24 hours, so a DJ whose
 * show was ended by the next DJ's sign-on can finish typing it; the show's DETAILS (program, title) close to them at
 * the end. Callers turn the decision into a response.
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
export type ShowEditScope = 'entries' | 'details';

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
  return now.getTime() < editableUntil.getTime() ? { allowed: true } : closedShow('ended more than 24 hours ago');
};
