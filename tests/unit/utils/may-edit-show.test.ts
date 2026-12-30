/**
 * Decision table for `mayEditShow` (BS#3455, BS#2701): who may edit an existing show, or its entries. The module is
 * pure, so each case is a fake caller, a fake show and a fixed clock.
 */
import {
  entryEditScope,
  mayEditShow,
  showEditableUntil,
  ShowEditCaller,
  ShowEditTarget,
} from '../../../apps/backend/utils/may-edit-show';

const NOW = new Date('2026-10-02T02:00:00Z');
const HOUR_MS = 60 * 60 * 1000;
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * HOUR_MS);

const dj: ShowEditCaller = { id: 'dj-a', canManageFlowsheet: false };
const coHost: ShowEditCaller = { ...dj, id: 'dj-b' };
const stranger: ShowEditCaller = { ...dj, id: 'dj-z' };
const nobody: ShowEditCaller = { ...dj, id: '' };
const manager: ShowEditCaller = { id: 'md-1', canManageFlowsheet: true };

const openShow: ShowEditTarget = { ended_at: null, dj_ids: ['dj-a', 'dj-b'] };
const ended = (at: Date): ShowEditTarget => ({ ...openShow, ended_at: at });
const justInside = ended(new Date(hoursAgo(24).getTime() + 1));
const atTheLimit = ended(hoursAgo(24));

const ALLOWED = { allowed: true };
const NOT_ON_OPEN_SHOW = { allowed: false, status: 400 };
const MARKER = { allowed: false, status: 400 };
const CLOSED = { allowed: false, status: 403, code: 'closed_show' };

describe('mayEditShow (BS#3455, BS#2701)', () => {
  // The scopes agree except on an ended show inside the window.
  const table: Array<[string, ShowEditCaller, ShowEditTarget, unknown, unknown?, unknown?]> = [
    ['a member of an open show', dj, openShow, ALLOWED],
    ['a co-host of an open show', coHost, openShow, ALLOWED],
    ['a non-member of an open show', stranger, openShow, NOT_ON_OPEN_SHOW],
    ['a manager who is not on an open show', manager, openShow, ALLOWED],
    ['a manager who is on an open show', { ...manager, id: 'dj-a' }, openShow, ALLOWED],
    ['a member of a show that just ended', dj, ended(NOW), ALLOWED, CLOSED, MARKER],
    ['a co-host of a show that just ended', coHost, ended(NOW), ALLOWED, CLOSED, MARKER],
    ['a member one millisecond inside the window', dj, justInside, ALLOWED, CLOSED, MARKER],
    ['a member once 24 hours have passed', dj, atTheLimit, CLOSED],
    ['a non-member of a show that just ended', stranger, ended(NOW), CLOSED],
    ['a caller with no id on an ended show', nobody, ended(NOW), CLOSED],
    ['any DJ on an ended show with no DJs recorded', dj, { ended_at: NOW, dj_ids: [] }, CLOSED],
    ['a manager on a show that just ended', manager, ended(NOW), ALLOWED],
    ['a manager long after the window', manager, ended(hoursAgo(24 * 365)), ALLOWED],
  ];
  const cases = table.flatMap(([name, caller, show, entries, details = entries, markers = entries]) => [
    [name, 'entries', caller, show, entries] as const,
    [name, 'details', caller, show, details] as const,
    [name, 'markers', caller, show, markers] as const,
  ]);

  test.each(cases)('%s, editing its %s', (_name, scope, caller, show, expected) => {
    expect(mayEditShow(caller, show, scope, NOW)).toMatchObject(expected as object);
  });

  test('says which refusal it is: the window is over, or the caller was not on the show', () => {
    expect(mayEditShow(dj, atTheLimit, 'entries', NOW)).toMatchObject({
      message: expect.stringContaining('ended more than 24 hours ago'),
    });
    expect(mayEditShow(stranger, atTheLimit, 'entries', NOW)).toMatchObject({
      message: expect.stringContaining('you were not on it'),
    });
  });
});

describe('entryEditScope (BS#2701)', () => {
  test.each([
    ['show_start', 'markers'],
    ['show_end', 'markers'],
    ['dj_join', 'markers'],
    ['dj_leave', 'markers'],
    ['track', 'entries'],
    ['talkset', 'entries'],
    ['breakpoint', 'entries'],
    ['message', 'entries'],
    ['spotlight', 'entries'],
  ] as const)('a %s row is edited under %s', (entry_type, scope) => {
    expect(entryEditScope(entry_type)).toBe(scope);
  });
});

describe('showEditableUntil (BS#2701)', () => {
  test('is null while the show is open and 24 hours after the end once it has ended, however long ago', () => {
    expect(showEditableUntil(null)).toBeNull();
    expect(showEditableUntil(new Date('2006-01-01T00:00:00.123Z'))).toEqual(new Date('2006-01-02T00:00:00.123Z'));
  });
});
