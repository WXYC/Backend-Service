/**
 * Break-glass restore (BS#3827): make an EXISTING account a working station manager when its own has stopped working
 * (banned, demoted, password lost), and revoke the access it already had (BS#3828). Dry run by default; `--execute`
 * writes, and only to a terminal, because it prints the new password once. "Ban" means the account ban on `auth_user`;
 * request-line bans are not this job's. It never creates an account and never reads `realName`. How to run it: README.md.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq, inArray, like, or } from 'drizzle-orm';
import { ACCOUNT_SETUP_TOKEN_PREFIX, hashAccountPassword } from '@wxyc/authentication';
import {
  account,
  closeDatabaseConnection,
  db,
  member,
  oauthAccessToken,
  organization,
  recordAccountAuditEvent,
  session,
  user,
  verification,
} from '@wxyc/database';

const JOB_NAME = 'break-glass-restore';
const log = (message: string) => console.log(`[${JOB_NAME}] ${message}`);

export type Options = { email: string; execute: boolean };

/** One email plus an optional `--execute` or `--dry-run`. Anything else throws, so a mistyped flag is not a dry run. */
export const parseArgs = (argv: string[]): Options => {
  const flags = argv.filter((arg) => arg.startsWith('--'));
  const emails = argv.filter((arg) => !arg.startsWith('--'));
  const email = emails[0]?.trim().toLowerCase(); // better-auth stores addresses lowercased
  if (emails.length !== 1 || !email || flags.length > 1 || !['--execute', '--dry-run', undefined].includes(flags[0])) {
    throw new Error(`Usage: ${JOB_NAME} <email> [--execute | --dry-run]`);
  }
  return { email, execute: flags[0] === '--execute' };
};

/**
 * The emailed codes that work without a session. better-auth keys each as `<type>-otp-<lowercased email>`, with no user
 * id on the row. Its `change-email` codes are left out: redeeming one takes a session, and every session is deleted.
 */
const EMAILED_CODE_TYPES = ['sign-in', 'email-verification', 'forget-password'];

/** What the account can still be reached with: `--execute` deletes these rows, and both modes count them. */
const revocations = (userId: string, email: string) =>
  [
    [
      'sessions',
      session,
      // Impersonation sessions the account opened carry the impersonated user's id and this account as impersonator.
      or(eq(session.userId, userId), eq(session.impersonatedBy, userId)),
    ],
    ['oidc_tokens', oauthAccessToken, eq(oauthAccessToken.userId, userId)],
    [
      'emailed_tokens',
      verification,
      or(
        // Reset and account-setup links hold the user id as their value.
        and(like(verification.identifier, `${ACCOUNT_SETUP_TOKEN_PREFIX}%`), eq(verification.value, userId)),
        inArray(
          verification.identifier,
          EMAILED_CODE_TYPES.map((type) => `${type}-otp-${email}`)
        )
      ),
    ],
  ] as const;

/** Report the account and the planned changes; with `execute`, apply them in one transaction. */
export const restore = async ({ email, execute }: Options): Promise<void> => {
  if (execute && !process.stdout.isTTY) {
    throw new Error('--execute prints a password and needs a terminal: use docker run -it, never -d or a pipe.');
  }

  const slug = process.env.DEFAULT_ORG_SLUG;
  if (!slug) throw new Error('DEFAULT_ORG_SLUG is not set.');
  const [org] = await db.select({ id: organization.id }).from(organization).where(eq(organization.slug, slug)).limit(1);
  if (!org) throw new Error(`No organization with slug "${slug}".`);

  const columns = { id: user.id, email: user.email, username: user.username, role: user.role, banned: user.banned };
  const [found] = await db.select(columns).from(user).where(eq(user.email, email)).limit(1);
  if (!found) throw new Error(`No account with email ${email}. This job restores accounts and never creates them.`);
  const [membership] = await db
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.userId, found.id), eq(member.organizationId, org.id)))
    .limit(1);

  log(
    `Account: id=${found.id} email=${found.email} username=${found.username} role=${found.role} ` +
      `banned=${found.banned} membership_role=${membership?.role ?? 'none'}`
  );
  log(
    `Changes: clear the account ban; set the "${slug}" membership role to stationManager; set auth_user.role to admin; ` +
      'mark the email verified; set hasCompletedOnboarding; set a new random password.'
  );
  const revoked = revocations(found.id, email);
  const counts: string[] = [];
  for (const [label, table, where] of revoked) counts.push(`${label}=${await db.$count(table, where)}`);
  log(`Rows to delete: ${counts.join(' ')}`);
  if (!execute) return log('Dry run: nothing written. Re-run with --execute to apply.');

  const password = randomBytes(24).toString('base64url');
  const passwordHash = await hashAccountPassword(password);
  await db.transaction(async (tx) => {
    const updatedAt = new Date();
    await tx
      .update(user)
      .set({
        banned: false,
        banReason: null,
        banExpires: null,
        role: 'admin',
        emailVerified: true,
        hasCompletedOnboarding: true,
        updatedAt,
      })
      .where(eq(user.id, found.id));
    await tx
      .insert(member)
      .values({ id: randomUUID(), organizationId: org.id, userId: found.id, role: 'stationManager' })
      .onConflictDoUpdate({ target: [member.organizationId, member.userId], set: { role: 'stationManager' } });
    const updated = await tx
      .update(account)
      .set({ password: passwordHash, updatedAt })
      .where(and(eq(account.userId, found.id), eq(account.providerId, 'credential')))
      .returning({ id: account.id });
    if (updated.length === 0) {
      await tx.insert(account).values({
        id: randomUUID(),
        userId: found.id,
        accountId: found.id,
        providerId: 'credential',
        password: passwordHash,
      });
    }
    for (const [, table, where] of revoked) await tx.delete(table).where(where);
  });

  // Awaited: this container exits as soon as the run ends. The writer never throws, so the password still prints.
  await recordAccountAuditEvent(
    { action: `job.${JOB_NAME}`, actorUserId: null, subjectUserId: found.id, outcome: 200, source: 'job' },
    { onError: (error) => console.error(`WARNING: restored, but the audit row was not written: ${String(error)}`) }
  );
  log(`Restored. New password (shown once): ${password}`);
};

export const main = async (argv: string[] = process.argv.slice(2)): Promise<void> => {
  try {
    await restore(parseArgs(argv));
  } catch (error) {
    console.error(`[${JOB_NAME}] Failed:`, error);
    process.exitCode = 1;
  } finally {
    await closeDatabaseConnection();
  }
};

// Jest sets NODE_ENV='test', so importing this file does not run it.
if (process.env.NODE_ENV !== 'test') {
  void main();
}
