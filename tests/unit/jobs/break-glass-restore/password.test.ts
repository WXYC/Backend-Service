/**
 * `hashAccountPassword` against the real better-auth (BS#3827). The unit suite cannot load better-auth (pure ESM), so a
 * `tsx` child runs the production helper and better-auth's own verify.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { hashAndVerify } from './real-hasher';

const AUTH_SRC = resolve(__dirname, '../../../../shared/authentication/src');

describe('hashAccountPassword', () => {
  it.each([
    ['the password that was hashed', 'correct-horse-battery', true],
    ['any other password', 'correct-horse-batterY', false],
  ])('better-auth verify answers %s with %s', (_label, candidate, expected) => {
    const { hash, valid } = hashAndVerify('correct-horse-battery', candidate);

    expect(hash).not.toContain('correct-horse-battery');
    expect(valid).toBe(expected);
  });

  // The job's random base64url password can begin with `-`, which the `tsx` child must not read as an option.
  it('hashes and verifies a password that begins with a dash', () => {
    expect(hashAndVerify('-correct-horse-battery', '-correct-horse-battery').valid).toBe(true);
  });

  it('is exported from the @wxyc/authentication barrel', () => {
    expect(readFileSync(resolve(AUTH_SRC, 'index.ts'), 'utf8')).toMatch(
      /export \{ hashAccountPassword \} from '\.\/password';/
    );
  });

  // The helper is the DEFAULT hasher. A custom `emailAndPassword.password` would make sign-in verify with something
  // else, and a restored account could not sign in.
  it('matches the auth config, which sets no custom password hasher', () => {
    const definition = readFileSync(resolve(AUTH_SRC, 'auth.definition.ts'), 'utf8');

    expect(definition).toContain('emailAndPassword: {');
    expect(definition).not.toMatch(/^\s+password:\s*\{/m);
  });
});
