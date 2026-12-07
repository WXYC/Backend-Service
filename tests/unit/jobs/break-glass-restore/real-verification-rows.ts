import { execFileSync } from 'child_process';
import { resolve } from 'path';

const ROOT = resolve(__dirname, '../../../..');
// Resolved from the auth package, so this is the better-auth version the auth service writes these rows with.
const FROM = resolve(ROOT, 'shared/authentication/src/password.ts');

export type VerificationRow = { identifier: string; value: string };

const SCRIPT = `
const { resolve } = require('module').createRequire(${JSON.stringify(FROM)});
const load = (name) => import(resolve(name));
(async () => {
  const { betterAuth } = await load('better-auth');
  const { emailOTP } = await load('better-auth/plugins');
  const { memoryAdapter } = await load('better-auth/adapters/memory');
  const accounts = JSON.parse(process.argv[1]);
  const store = { user: [], session: [], account: [], verification: [] };
  const auth = betterAuth({
    baseURL: 'http://localhost',
    secret: 'unit-test-secret-unit-test-secret',
    logger: { disabled: true },
    database: memoryAdapter(store),
    emailAndPassword: { enabled: true, sendResetPassword: async () => {} },
    plugins: [emailOTP({ sendVerificationOTP: async () => {} })],
  });
  for (const { id, email } of accounts) {
    store.user.push({ id, email, name: id, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    const typed = email.toUpperCase();
    await auth.api.requestPasswordReset({ body: { email: typed } });
    for (const type of ['sign-in', 'email-verification', 'forget-password']) {
      await auth.api.sendVerificationOTP({ body: { email: typed, type } });
    }
  }
  process.stdout.write(JSON.stringify(store.verification.map(({ identifier, value }) => ({ identifier, value }))));
})();
`;

/**
 * The `auth_verification` rows the installed better-auth writes when each account asks for a password-reset link and
 * every emailed code it can ask for without a session, typing its address in capitals.
 */
export const realVerificationRows = (accounts: { id: string; email: string }[]): VerificationRow[] =>
  JSON.parse(
    execFileSync(resolve(ROOT, 'node_modules/.bin/tsx'), ['-e', SCRIPT, JSON.stringify(accounts)], {
      encoding: 'utf8',
      timeout: 30_000,
    })
  ) as VerificationRow[];
