/**
 * A show's DJs may add a song up to the end of the edit window, and the song takes the `add_time` of the show's last entry. These ties keep the backfill's retry window and the no-match digest's play-age ceiling wide enough for such a song when any one of the three values changes.
 */
import { SHOW_EDIT_WINDOW_MS } from '../../../../apps/backend/utils/may-edit-show';
import { RECOVERY_WINDOW_HOURS_DEFAULT } from '../../../../jobs/flowsheet-metadata-backfill/orchestrate';
import {
  DIGEST_MAX_PLAY_AGE_HOURS_DEFAULT,
  FIRST_RUN_WINDOW_HOURS,
} from '../../../../jobs/metadata-no-match-digest/watermark';

const SHOW_EDIT_WINDOW_HOURS = SHOW_EDIT_WINDOW_MS / (60 * 60 * 1000);
const MISSED_EVENT_MARGIN_HOURS = 6;

describe('late-song retry window defaults', () => {
  it('the recovery window covers the show edit window plus the missed-event margin', () => {
    expect(RECOVERY_WINDOW_HOURS_DEFAULT).toBeGreaterThanOrEqual(SHOW_EDIT_WINDOW_HOURS + MISSED_EVENT_MARGIN_HOURS);
  });

  it('the digest play-age ceiling covers the recovery window plus one digest cadence', () => {
    // FIRST_RUN_WINDOW_HOURS is the digest's one cadence period.
    expect(DIGEST_MAX_PLAY_AGE_HOURS_DEFAULT).toBeGreaterThanOrEqual(
      RECOVERY_WINDOW_HOURS_DEFAULT + FIRST_RUN_WINDOW_HOURS
    );
  });
});
