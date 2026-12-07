/**
 * The better-auth options `jobs/break-glass-restore` needs left at their defaults, because it writes and deletes auth
 * rows directly in Postgres (BS#3837). better-auth is ESM only, so the service's config object cannot load here: this
 * reads its source.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';

const definition = readFileSync(resolve(__dirname, '../../../../shared/authentication/src/auth.definition.ts'), 'utf8');

describe('the auth config the restore job depends on', () => {
  it.each([
    [
      'a custom emailAndPassword.password hasher',
      /^\s+password\s*[:,]/m,
      'sign-in would not verify the hash the job stores, so a restored account could not sign in',
    ],
    [
      'verification.storeIdentifier',
      /storeIdentifier/,
      "the job's emailed-token delete matches plain identifiers, so it would delete nothing",
    ],
    [
      'secondaryStorage',
      /secondaryStorage/,
      "sessions and verification values would live outside the database, so the job's session and emailed-token deletes would miss them",
    ],
  ])('does not set %s', (_option, pattern, breaks) => {
    // Guards against passing vacuously on a file the config has moved out of.
    expect(definition).toContain('betterAuth(');
    // The reason is the compared value, so a failure prints it.
    expect(pattern.test(definition) ? breaks : null).toBeNull();
  });
});
