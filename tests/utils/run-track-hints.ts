/**
 * Child-process driver for `tests/integration/library-query-shared-matcher-track-hints.spec.js`: calls the real
 * `readTrackHints` with words a record's own names may hold, which the matcher itself does not do for every word of a
 * record it matched on a track.
 *
 * Usage: `tsx run-track-hints.ts <JSON { ids, words }>`. Each word is lower case letters, and a record's names hold it
 * when its artist name or album title contains it. Prints one `HINTS_RESULT:{ <record id>: hints }` line.
 */

import { closeDatabaseConnection, library } from '@wxyc/database';
import { sql } from 'drizzle-orm';
import { readTrackHints } from '../../apps/backend/services/library-track-hints.service.js';
import { runDriver } from './run-driver.js';

const main = async (): Promise<void> => {
  const { ids, words } = JSON.parse(process.argv[2]) as { ids: number[]; words: string[] };
  const hints = await readTrackHints(
    ids,
    words.map((word) => ({
      word,
      query: sql`to_tsquery('simple', ${word})`,
      inNames: sql`strpos(lower(concat(${library.artist_name}, ' ', ${library.album_title})), ${word}) > 0`,
    }))
  );
  console.log(`HINTS_RESULT:${JSON.stringify(Object.fromEntries(hints))}`);
  await closeDatabaseConnection();
};

runDriver(main);
