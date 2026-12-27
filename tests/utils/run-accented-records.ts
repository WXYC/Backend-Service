/**
 * Child-process driver for `tests/integration/library-query-shared-matcher-name-accents.spec.js`: reads the matcher's
 * accented records around writes to one record, in one process, so that what it keeps between reads is exercised.
 *
 * Usage: `tsx run-accented-records.ts <library id> <album title filed plain>`. Prints `ACCENTED_RESULT:[...]`, whether
 * the id was among them before any write, after an accent was added to its title, and after the title was restored.
 */

import { closeDatabaseConnection, db, library } from '@wxyc/database';
import { eq } from 'drizzle-orm';
import { readAccentedRecords } from '../../apps/backend/services/library-accented-records.service.js';
import { runDriver } from './run-driver.js';

const main = async (): Promise<void> => {
  const [id, title] = [Number(process.argv[2]), process.argv[3]];
  const held = async () => ((await readAccentedRecords())(title) ?? '').slice(1, -1).split(',').includes(String(id));
  const file = (album_title: string) => db.update(library).set({ album_title }).where(eq(library.id, id));

  const before = await held();
  await file(`${title} é`);
  const accented = await held();
  const again = await held();
  await file(title);
  console.log(`ACCENTED_RESULT:${JSON.stringify([before, accented, again, await held()])}`);
  await closeDatabaseConnection();
};

runDriver(main);
