import { sql, type SQL } from 'drizzle-orm';
import { library } from '@wxyc/database';

/** A `library` row currently marked missing: lost, and not found since. Never NULL, so `NOT (...)` is safe. */
export const missingSql = (): SQL =>
  sql`${library.date_lost} IS NOT NULL AND (${library.date_found} IS NULL OR ${library.date_found} < ${library.date_lost})`;
