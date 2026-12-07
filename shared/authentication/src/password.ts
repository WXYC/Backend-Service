import { hashPassword } from 'better-auth/crypto';

/**
 * Hash a password for an `auth_account` row with `providerId = 'credential'`, for writers that bypass better-auth's
 * endpoints (`jobs/break-glass-restore`). This is better-auth's DEFAULT hasher, which sign-in verifies with because
 * `auth.definition.ts` sets no `emailAndPassword.password`; setting one there means changing this too.
 */
export const hashAccountPassword = (password: string): Promise<string> => hashPassword(password);
