export * from './auth.definition';
export { resetAuthLogRedactor, setAuthLogRedactor } from './auth-log';
export * from './auth.roles';
export * from './auth.middleware';
export * from './auth.username';
export * from './cors-origin';
export * from './device-authorization';
// The one admin-flag predicate. Exported from the barrel so `apps/auth`'s
// provision path consumes it instead of restating the role set (BS#2282).
export { grantsAdminFlag } from './admin-flag-sync';
// The one ban-in-force predicate (BS#2993), shared by the request-ban handler and the music-director notices.
export { isBanInForce } from './ban-in-force';
export { hashAccountPassword } from './password';
export { sendAccountSetupEmail, sendNotificationEmail } from './email';
export type { NotificationEmail } from './email';
// Station signup (BS#2361) sends this directly rather than going through
// better-auth's `sendVerificationEmail` endpoint: that endpoint no-ops for an
// already-`emailVerified` account (see email-verification.mjs's
// `!user.emailVerified` guard), and provisionUser sets `emailVerified: true`
// unconditionally for every caller. Calling it here is a deliberate SES
// deliverability probe, not a verification-state change — see
// apps/auth/station-signup.ts for the reasoning.
export { sendVerificationEmailMessage } from './email';
export { createAndSendAccountSetupInvite } from './account-setup';
export type { AccountSetupInviteInput, AccountSetupInviteResult } from './account-setup';
export { accountSetupTokenExpiresInSeconds, ACCOUNT_SETUP_TOKEN_DEFAULT_SECONDS } from './account-setup-token';
export { revokeOutstandingAccountSetupTokens, ACCOUNT_SETUP_TOKEN_PREFIX } from './revoke-account-setup-tokens';
export { bootstrapTrustedClients } from './bootstrap-trusted-clients';
export { buildTrustedClients } from './oidc-trusted-clients';
// The ip_hash derivation (BS#2359), absent from the barrel until now (BS#2537
// / parent epic #2534 decision 8): the account-audit middleware needs it for
// `account_audit_event.ip_hash`, which is the first consumer outside this
// package.
export { deriveStationSignupIpHash } from './signup-ip-hash';
// Station-passcode lifecycle (BS#2359). Named individually, not `export *`,
// so internals (encryption helpers, cooldown arithmetic, the advisory-lock
// key) stay private to the module and only the lifecycle surface the four
// downstream issues (#2361-#2364) actually consume is public.
export {
  generateStationPasscode,
  verifyStationPasscode,
  // The two halves of `verifyStationPasscode` (BS#2361 review). The fused
  // call cannot serve an endpoint that must run the passcode gate BEFORE its
  // enumeration-observable existence checks and the use-claim AFTER them;
  // splitting the phases is what lets apps/auth/station-signup.ts do both.
  matchStationPasscode,
  claimStationPasscode,
  recordSignupIdentityTaken,
  revealStationPasscode,
  rotateStationPasscode,
  // The read-only, never-decrypting view of station_passcode behind BS#2362's
  // status endpoint. Kept in the module so `station_passcode` keeps exactly
  // one owner of its SQL, and so the state classifier stays beside the
  // active/inactive predicates it has to agree with.
  readStationPasscodeStates,
  classifyStationPasscodeState,
  revokeStationPasscode,
  evaluateSignupCooldown,
  clearSignupCooldown,
  // The cooldown's own tunables. BS#2361's endpoint needs the hold duration
  // for its refusal message ("the gate stays closed for N minutes"), and
  // BS#2362's status response needs all three so it can describe the rule it
  // is reporting against ("21 failures in 10 minutes holds for 15") — either
  // way the number has to come from the module's own constant rather than be
  // restated by a caller.
  SIGNUP_COOLDOWN_WINDOW_MS,
  SIGNUP_COOLDOWN_HOLD_MS,
  SIGNUP_COOLDOWN_THRESHOLD,
  readRecentSignupAttempts,
  // The WINDOW-WIDE outcome census (BS#2362 review). readRecentSignupAttempts
  // is a capped display list, so counting its rows saturates at the cap; the
  // status endpoint's per-outcome numbers come from this SQL aggregate
  // instead, and its "last clear" from readLastCooldownClearedAt rather than
  // from whatever survived the cap.
  countSignupAttemptOutcomes,
  readLastCooldownClearedAt,
  pruneSignupAttempts,
  StationPasscodeCapExceededError,
  StationPasscodeDecryptionError,
  // The key-is-not-configured failure, kept distinct from a decrypt failure
  // so apps/auth can answer 503 `passcode_key_unset` instead of blaming
  // STATION_PASSCODE_KEY_PREVIOUS for a missing current key.
  StationPasscodeKeyUnsetError,
  // The `revoked_reason` rotateStationPasscode writes when it administratively
  // revokes an active row that will not decrypt (BS#2359 review). Exported so
  // #2362's admin surface can match the marker exactly instead of by prose,
  // and tell "a manager revoked this" apart from "a key rotation retired it".
  STATION_PASSCODE_UNDECRYPTABLE_REVOKED_REASON,
} from './station-passcode';
export type {
  StationPasscodeDecryptFailureReason,
  GeneratedStationPasscode,
  RotateStationPasscodeOptions,
  RotatedStationPasscode,
  RevokeStationPasscodeOptions,
  RevealedStationPasscode,
  StationPasscodeState,
  StationPasscodeStateRow,
  ReadStationPasscodeStatesOptions,
  VerifyStationPasscodeOptions,
  VerifyStationPasscodeResult,
  MatchStationPasscodeResult,
  SignupCooldownEvaluation,
  ReadRecentSignupAttemptsOptions,
  CountSignupAttemptOutcomesOptions,
  PruneSignupAttemptsOptions,
  StationSignupOutcome,
} from './station-passcode';
export { capabilityTurn, heldCapabilityTurnSubject, heldStationManagerTurn } from './capability-turn';
export type { CapabilityTurnContext } from './capability-turn';
