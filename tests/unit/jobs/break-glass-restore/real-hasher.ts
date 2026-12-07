import { execFileSync } from 'child_process';
import { resolve } from 'path';

const ROOT = resolve(__dirname, '../../../..');
const HELPER = resolve(ROOT, 'shared/authentication/src/password.ts');

const run = (script: string, args: string[]): string =>
  execFileSync(resolve(ROOT, 'node_modules/.bin/tsx'), ['-e', script, '--', ...args], {
    encoding: 'utf8',
    timeout: 30_000,
  });

/** Hash with the production helper. */
export const realHash = (password: string): string =>
  run(
    `import(${JSON.stringify(HELPER)}).then(async (m) => process.stdout.write(await m.hashAccountPassword(process.argv[1])))`,
    [password]
  );

/** better-auth's own `verifyPassword`. */
export const realVerify = (hash: string, password: string): boolean =>
  run(
    // Resolved from the helper's own location, so this is the better-auth version the auth service verifies with.
    `import(require('module').createRequire(${JSON.stringify(HELPER)}).resolve('better-auth/crypto')).then(async (m) => process.stdout.write(String(await m.verifyPassword({ hash: process.argv[1], password: process.argv[2] }))))`,
    [hash, password]
  ) === 'true';

export const hashAndVerify = (password: string, candidate: string) => {
  const hash = realHash(password);
  return { hash, valid: realVerify(hash, candidate) };
};
