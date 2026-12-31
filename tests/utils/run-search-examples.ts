/**
 * Child-process driver for `tests/integration/library-search-examples.spec.js`: the real `getSearchExamples`, at a time
 * the spec chooses and with the matcher flags on, which the CI backend does not have.
 *
 * Usage: `tsx run-search-examples.ts <JSON array of instants>`. Prints one `EXAMPLES_RESULT:[...]` line, one entry per
 * instant: the response, and for each example what searching its text answers.
 */

import { closeDatabaseConnection } from '@wxyc/database';
import { getSearchExamples } from '../../apps/backend/services/library-search-examples.service.js';
import { searchLibrary } from '../../apps/backend/services/library-search.service.js';
import { runDriver } from './run-driver.js';

const main = async (): Promise<void> => {
  const answers = [];
  for (const instant of JSON.parse(process.argv[2]) as string[]) {
    const response = await getSearchExamples(new Date(instant));
    const found: Record<string, { rows: number; closestSpelling: boolean }> = {};
    for (const [line, q] of Object.entries(response.examples)) {
      const { results, closest_spelling } = await searchLibrary({
        q: String(q),
        page: 0,
        limit: 10,
        sort: 'relevance',
        order: 'asc',
      });
      found[line] = { rows: results.length, closestSpelling: closest_spelling === true };
    }
    answers.push({ ...response, found });
  }
  console.log(`EXAMPLES_RESULT:${JSON.stringify(answers)}`);
  await closeDatabaseConnection();
};

runDriver(main);
