/**
 * Driver for `tests/unit/utils/run-tsx-driver.test.ts`: prints an answer of a chosen size through `runDriver`, or fails.
 *
 * Usage: `tsx print-result-driver.ts <length of the answer> [error message to fail with after printing]`.
 */

import { runDriver } from '../utils/run-driver.js';

runDriver(() => {
  const [length, failure] = process.argv.slice(2);
  console.log(`PRINT_RESULT:${JSON.stringify('x'.repeat(Number(length)))}`);
  return failure ? Promise.reject(new Error(failure)) : Promise.resolve();
});
