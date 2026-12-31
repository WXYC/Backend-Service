/** The `COMPANY` table of the archived tubafrenzy dump (BS#2669, BS#2672). */

import { iterTableRows } from './dump.js';
import type { Company } from './resolve.js';

/**
 * Load `COMPANY` into an id → row map, skipping rows with an empty NAME.
 *
 * @param dumpPath - the gzipped mysqldump
 * @param columns - the 0-based positions of `ID` and `NAME`
 * @returns the named companies, and the number of rows read
 */
export async function loadCompanies(
  dumpPath: string,
  columns: { id: number; name: number } = { id: 0, name: 1 }
): Promise<{ companies: Map<number, Company>; totalRows: number }> {
  const companies = new Map<number, Company>();
  let totalRows = 0;
  for await (const row of iterTableRows(dumpPath, 'COMPANY')) {
    totalRows++;
    const id = Number(row[columns.id]);
    const name = (row[columns.name] ?? '').trim();
    if (!Number.isInteger(id) || id <= 0 || name === '') continue;
    companies.set(id, { id, name });
  }
  return { companies, totalRows };
}
