import { ROTATION_BINS } from './rotation-bin.js';
import { ROTATION_SNAPSHOT_MAX_LENGTH } from './rotation-snapshot.js';
import { InferInsertModel, InferSelectModel } from 'drizzle-orm';
import { sql, eq, and, type SQL } from 'drizzle-orm';
import {
  pgSchema,
  pgTable,
  integer,
  smallint,
  varchar,
  serial,
  boolean,
  text,
  timestamp,
  time,
  index,
  pgEnum,
  date,
  numeric,
  uniqueIndex,
  customType,
  real,
  uuid,
  primaryKey,
  check,
  jsonb,
  bigint,
  bigserial,
  char,
  unique,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

// PostgreSQL tsvector. Drizzle has no first-class tsvector type, but we only
// reference these columns from raw SQL fragments (WHERE search_doc @@ ...),
// so the in-TS data type does not matter — what matters is the dataType()
// returned to drizzle-kit so generated migrations / schema diffs use the
// right SQL type name.
const tsvector = customType<{ data: string; driverData: string }>({
  dataType() {
    return 'tsvector';
  },
});

// Schema name is configurable for parallel test isolation (each Jest worker gets its own schema)
const WXYC_SCHEMA_NAME = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
export const wxyc_schema = pgSchema(WXYC_SCHEMA_NAME);

export const user = pgTable(
  'auth_user',
  {
    id: varchar('id', { length: 255 }).primaryKey(),
    name: varchar('name', { length: 255 }).notNull(),
    email: varchar('email', { length: 255 }).notNull(),
    emailVerified: boolean('email_verified').notNull().default(false),
    image: text('image'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    role: varchar('role', { length: 255 }),
    banned: boolean('banned').default(false),
    banReason: text('ban_reason'),
    banExpires: timestamp('ban_expires', { withTimezone: true }),
    username: varchar('username', { length: 255 }),
    displayUsername: varchar('display_username', { length: 255 }),
    realName: varchar('real_name', { length: 255 }),
    djName: varchar('dj_name', { length: 255 }),
    appSkin: varchar('app_skin', { length: 255 }).notNull().default('modern-light'),
    isAnonymous: boolean('is_anonymous').notNull().default(false),
    // Single source of truth for onboarding completeness — never re-derive from profile
    // fields (real_name/dj_name) in a backfill or elsewhere; see docs/authentication.md (BS#1451).
    hasCompletedOnboarding: boolean('has_completed_onboarding').notNull().default(false),
    // Cross-cutting capabilities independent of role hierarchy (e.g., 'editor', 'webmaster')
    capabilities: text('capabilities').array().notNull().default([]),
    // Station self-signup review tracking (station-signup-schema plan step 1).
    // Pending review = selfSignupAt IS NOT NULL AND selfSignupReviewedAt IS NULL —
    // deliberately no separate pending_review boolean, which would duplicate
    // what these two columns already answer.
    selfSignupAt: timestamp('self_signup_at', { withTimezone: true }),
    selfSignupReviewedAt: timestamp('self_signup_reviewed_at', { withTimezone: true }),
    selfSignupReviewedBy: varchar('self_signup_reviewed_by', { length: 255 }).references((): AnyPgColumn => user.id, {
      onDelete: 'set null',
    }),
    // Terminal marker for the ONE automatic privilege downgrade in the fleet
    // (BS#2364, jobs/station-signup-review). Set the moment that job flips an
    // account's auth_member.role from 'dj' to 'member' after 30 days pending;
    // NULL means the actuator has never fired for this account.
    //
    // It exists because the downgrade deliberately does NOT set
    // selfSignupReviewedAt — that column is the manager's review queue, shared
    // with dj-site's roster predicate, and stamping it would empty the queue
    // and hide the account. Without a separate marker the downgraded account
    // stays in the pending cohort forever and satisfies the 30-day cutoff on
    // every subsequent run, so the moment a manager re-promotes it to 'dj' the
    // next morning's run demotes it again — the "reversible with one roster
    // edit" promise inverted into a trap. The job's downgrade pass therefore
    // adds `AND self_signup_downgraded_at IS NULL`; the digest keeps selecting
    // on selfSignupReviewedAt alone, so a downgraded-but-unreviewed account
    // still nags daily.
    //
    // Never cleared by the job. A manager's re-promotion is a role edit, not a
    // history edit, and BS#2362's approve endpoint should let this survive
    // approval as the record of what happened to the account.
    selfSignupDowngradedAt: timestamp('self_signup_downgraded_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('auth_user_email_key').on(table.email),
    uniqueIndex('auth_user_username_key').on(table.username),
    // Postgres indexes the REFERENCED side of a foreign key (auth_user.id, the
    // primary key) automatically and the REFERENCING side never. Without this,
    // every DELETE of an auth_user row has to sequentially scan all of auth_user
    // to find the rows whose self_signup_reviewed_by pointed at it and NULL them,
    // because that is what ON DELETE SET NULL makes the delete responsible for.
    // Same reasoning as station_passcode_created_by_idx and the two indexes on
    // station_signup_attempt below.
    index('auth_user_self_signup_reviewed_by_idx').on(table.selfSignupReviewedBy),
    // auth_user trigram indexes (auth_user_dj_name_trgm_idx, auth_user_name_trgm_idx)
    // were dropped in migrations 0054 + 0065 — search no longer joins through
    // auth_user; reads come from the denormalized flowsheet.dj_name, which is
    // itself unindexed (see the flowsheet index list and BS#2400).
    // Declaration removed to keep schema.ts aligned with the dropped state (BS#1129).
  ]
);

export type User = InferSelectModel<typeof user>;
export type NewUser = InferInsertModel<typeof user>;

export const session = pgTable(
  'auth_session',
  {
    id: varchar('id', { length: 255 }).primaryKey(),
    userId: varchar('user_id', { length: 255 })
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    token: varchar('token', { length: 255 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    ipAddress: varchar('ip_address', { length: 255 }),
    userAgent: text('user_agent'),
    impersonatedBy: varchar('impersonated_by', { length: 255 }),
    activeOrganizationId: varchar('active_organization_id', { length: 255 }),
    // ADR 0008 — hard cap for QR sign-in sessions. Stamped on /device/token by
    // databaseHooks.session.create.before, and copied to a session created from a
    // capped one (BS#3953); enforced by databaseHooks.session.update.before
    // so better-auth's rolling refresh (getSession → updateSession with
    // expiresAt = now + 7d) cannot walk the row past the 12h ceiling.
    // Nullable so all pre-existing (non-device-flow) sessions are unaffected.
    deviceFlowExpiresAt: timestamp('device_flow_expires_at', { withTimezone: true }),
    // BS#3857 — the most this session may do: 'dj' or NULL (no ceiling),
    // nothing else (`SessionRoleCeiling`, BS#3974); any other stored value
    // is read as a cap and fails closed. 'dj' on every
    // /device/token session and on one created from a capped one
    // (BS#3953), NULL on all others. Stamped by
    // databaseHooks.session.create.before and not writable by clients.
    roleCeiling: varchar('role_ceiling', { length: 32 }),
  },
  (table) => [uniqueIndex('auth_session_token_key').on(table.token)]
);

// ADR 0008 — RFC 8628 device-authorization substrate. Owned by the better-auth
// `device-authorization` plugin. Rows are minted by /auth/device/code
// (userId NULL), claimed by GET /auth/device?user_code=… (sets userId),
// and flipped to `approved`/`denied` by /auth/device/approve|deny. Column
// names, types, and required-ness match the plugin's schema contract at
// node_modules/better-auth/dist/plugins/device-authorization/schema.mjs
// field-for-field so the drizzle adapter's field map has no aliases to
// maintain.
export const deviceCode = pgTable(
  'auth_device_code',
  {
    id: varchar('id', { length: 255 }).primaryKey(),
    deviceCode: varchar('device_code', { length: 255 }).notNull(),
    userCode: varchar('user_code', { length: 255 }).notNull(),
    userId: varchar('user_id', { length: 255 }).references(() => user.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    status: varchar('status', { length: 32 }).notNull(),
    lastPolledAt: timestamp('last_polled_at', { withTimezone: true }),
    pollingInterval: integer('polling_interval'),
    clientId: varchar('client_id', { length: 255 }),
    scope: text('scope'),
  },
  (table) => [
    uniqueIndex('auth_device_code_device_code_key').on(table.deviceCode),
    uniqueIndex('auth_device_code_user_code_key').on(table.userCode),
    index('auth_device_code_expires_at_idx').on(table.expiresAt),
  ]
);

export const account = pgTable(
  'auth_account',
  {
    id: varchar('id', { length: 255 }).primaryKey(),
    userId: varchar('user_id', { length: 255 })
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accountId: varchar('account_id', { length: 255 }).notNull(),
    providerId: varchar('provider_id', { length: 255 }).notNull(),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
    scope: varchar('scope', { length: 255 }),
    password: text('password'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('auth_account_provider_account_key').on(table.providerId, table.accountId)]
);

export const verification = pgTable('auth_verification', {
  id: varchar('id', { length: 255 }).primaryKey(),
  identifier: varchar('identifier', { length: 255 }).notNull(),
  value: text('value').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const jwks = pgTable('auth_jwks', {
  id: varchar('id', { length: 255 }).primaryKey(),
  publicKey: text('public_key').notNull(),
  privateKey: text('private_key').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const organization = pgTable(
  'auth_organization',
  {
    id: varchar('id', { length: 255 }).primaryKey(),
    name: varchar('name', { length: 255 }).notNull(),
    slug: varchar('slug', { length: 255 }).notNull(),
    logo: text('logo'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    metadata: text('metadata'),
  },
  (table) => [uniqueIndex('auth_organization_slug_key').on(table.slug)]
);

export const member = pgTable(
  'auth_member',
  {
    id: varchar('id', { length: 255 }).primaryKey(),
    organizationId: varchar('organization_id', { length: 255 })
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: varchar('user_id', { length: 255 })
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    role: varchar('role', { length: 255 }).notNull().default('member'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('auth_member_org_user_key').on(table.organizationId, table.userId)]
);

export const invitation = pgTable(
  'auth_invitation',
  {
    id: varchar('id', { length: 255 }).primaryKey(),
    organizationId: varchar('organization_id', { length: 255 })
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    email: varchar('email', { length: 255 }).notNull(),
    role: varchar('role', { length: 255 }),
    status: varchar('status', { length: 255 }).notNull().default('pending'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    inviterId: varchar('inviter_id', { length: 255 })
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('auth_invitation_email_idx').on(table.email)]
);

// Substrate for the better-auth `oidcProvider` plugin. Rows are minted by
// the /auth/oauth2/register and /auth/oauth2/authorize routes. Column names,
// types, and required-ness match the plugin's schema contract at
// node_modules/better-auth/dist/plugins/oidc-provider/schema.mjs
// field-for-field so the drizzle adapter's field map has no aliases to
// maintain. Without these three tables the adapter throws
// `BetterAuthError: The model "oauthConsent" was not found in the schema
// object` at consent-write time and the /authorize return trip 500s —
// breaking OIDC login for every downstream trusted client (Wiki.js,
// flowsheet-digitization verifier).
// Design note on the column-level `.unique(...)` calls: drizzle-kit emits
// `uniqueIndex(...)` table-level constraints after all FKs, but the
// `oauthAccessToken.client_id` and `oauthConsent.client_id` FKs *reference*
// `oauthApplication.client_id` and Postgres 42830s (`no unique constraint
// matching given keys for referenced table`) if the referenced unique
// constraint doesn't exist at ADD CONSTRAINT time. Column-level `.unique()`
// emits `UNIQUE` inline inside `CREATE TABLE`, so the constraint is present
// before the FKs in the same migration are applied.
export const oauthApplication = pgTable(
  'auth_oauth_application',
  {
    id: varchar('id', { length: 255 }).primaryKey(),
    name: varchar('name', { length: 255 }).notNull(),
    icon: text('icon'),
    metadata: text('metadata'),
    clientId: varchar('client_id', { length: 255 }).notNull().unique('auth_oauth_application_client_id_key'),
    clientSecret: text('client_secret'),
    redirectUrls: text('redirect_urls').notNull(),
    type: varchar('type', { length: 32 }).notNull(),
    disabled: boolean('disabled').default(false),
    userId: varchar('user_id', { length: 255 }).references(() => user.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('auth_oauth_application_user_id_idx').on(table.userId)]
);

export const oauthAccessToken = pgTable(
  'auth_oauth_access_token',
  {
    id: varchar('id', { length: 255 }).primaryKey(),
    accessToken: text('access_token').notNull().unique('auth_oauth_access_token_access_token_key'),
    refreshToken: text('refresh_token').notNull().unique('auth_oauth_access_token_refresh_token_key'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }).notNull(),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }).notNull(),
    clientId: varchar('client_id', { length: 255 })
      .notNull()
      .references(() => oauthApplication.clientId, { onDelete: 'cascade' }),
    userId: varchar('user_id', { length: 255 }).references(() => user.id, { onDelete: 'cascade' }),
    scopes: text('scopes').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('auth_oauth_access_token_client_id_idx').on(table.clientId),
    index('auth_oauth_access_token_user_id_idx').on(table.userId),
  ]
);

export const oauthConsent = pgTable(
  'auth_oauth_consent',
  {
    id: varchar('id', { length: 255 }).primaryKey(),
    clientId: varchar('client_id', { length: 255 })
      .notNull()
      .references(() => oauthApplication.clientId, { onDelete: 'cascade' }),
    userId: varchar('user_id', { length: 255 })
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    scopes: text('scopes').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    consentGiven: boolean('consent_given').notNull(),
  },
  (table) => [
    index('auth_oauth_consent_client_id_idx').on(table.clientId),
    index('auth_oauth_consent_user_id_idx').on(table.userId),
  ]
);

export type NewDJStats = InferInsertModel<typeof dj_stats>;
export type DJStats = InferSelectModel<typeof dj_stats>;
export const dj_stats = wxyc_schema.table('dj_stats', {
  user_id: varchar('user_id', { length: 255 })
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  shows_covered: smallint('shows_covered').default(0).notNull(),
});

// BS#1261. Request-line ban surface. Ban-target is the stable iOS-generated
// UUIDv4 in iCloud Keychain (separate item from AuthSession), sent on every
// `POST /request` to ROM and on `/sign-in/anonymous`. Per-fingerprint rather
// than per-`user.id` because better-auth anonymous re-sign-in mints a fresh
// `user.id`, so a `user.banned`-only ban is one tap away from evasion. The
// fingerprint survives anonymous re-sign-in and reinstall on the same Apple
// ID; a deliberate attacker disabling iCloud Keychain + reinstalling still
// gets a fresh value, which is the accepted limitation.
//
// `banned_by_user_id` is nullable to permit Slack-actor bans (no
// corresponding better-auth user). `ON DELETE SET NULL` so deleting an
// operator account doesn't cascade-delete ban history.
//
// Partial index on `ban_expires_at` covers the temporary-ban tail; the
// permanent rows (NULL `ban_expires_at`) are the common case and don't need
// the index. The check-request-ban handler treats `ban_expires_at < now()`
// as not-banned without deleting the row (cleanup is a separate concern).
export type NewBannedFingerprint = InferInsertModel<typeof banned_fingerprints>;
export type BannedFingerprint = InferSelectModel<typeof banned_fingerprints>;
export const banned_fingerprints = wxyc_schema.table(
  'banned_fingerprints',
  {
    fingerprint: uuid('fingerprint').primaryKey(),
    banned_at: timestamp('banned_at', { withTimezone: true }).notNull().defaultNow(),
    ban_reason: text('ban_reason').notNull(),
    ban_expires_at: timestamp('ban_expires_at', { withTimezone: true }),
    banned_by_user_id: varchar('banned_by_user_id', { length: 255 }).references(() => user.id, {
      onDelete: 'set null',
    }),
  },
  (table) => [
    index('banned_fingerprints_ban_expires_at_idx')
      .on(table.ban_expires_at)
      .where(sql`${table.ban_expires_at} IS NOT NULL`),
  ]
);

// BS#2045. Durable roster of Slack users authorized to ban request-line
// abusers, replacing request-o-matic's `SLACK_BAN_AUTHORIZED_USERS` env var
// (edited only via a Railway redeploy). Backend owns the storage for the same
// reason it owns `banned_fingerprints` above: ROM is a thin proxy with no
// database, and this puts the roster in the same Postgres as the bans those
// moderators create. Read/replaced through the key-gated
// `/internal/slack-ban-moderators` surface; edited from Slack via ROM's
// `/request-mods` modal (WXYC/request-o-matic#240).
//
// `added_by_slack_user_id` is an AUDIT TRAIL, NOT a foreign key. A Slack user
// has no `auth_user` row — the same reason `banned_fingerprints
// .banned_by_user_id` is NULL on every Slack-originated ban.
//
// `varchar(64)` because Slack IDs are 9-11 characters today but Enterprise
// Grid identifiers run longer. No display-name column: Slack display names
// change and Slack is the authority on them, so the modal resolves them at
// render time from the ID.
// The CHECK constraints are load-bearing, not decoration. The route's
// differential replace reads the live set case-INSENSITIVELY (folding to
// uppercase before comparing against `expectedCurrent`) but deletes
// case-SENSITIVELY (`slack_user_id <> ALL(:desired)`, which is plain varchar
// equality). A single stored row in any other case would therefore be folded
// into a match on read, then miss the DELETE's exclusion list and be
// deleted-and-reinserted — silently rewriting the very audit columns the
// differential replace exists to preserve, while the diff log reported no
// removal. The route is the only writer today, so the invariant holds by
// construction; these constraints make it hold by ENFORCEMENT, so a manual
// SQL fix-up, an import, or a future second writer cannot introduce the row
// that breaks it. The pattern is the same one the route validates on the
// wire, pinned at the substrate.
export type NewSlackBanModerator = InferInsertModel<typeof slack_ban_moderators>;
export type SlackBanModerator = InferSelectModel<typeof slack_ban_moderators>;
export const slack_ban_moderators = wxyc_schema.table(
  'slack_ban_moderators',
  {
    slack_user_id: varchar('slack_user_id', { length: 64 }).primaryKey(),
    added_at: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
    added_by_slack_user_id: varchar('added_by_slack_user_id', { length: 64 }),
  },
  (table) => [
    check('slack_ban_moderators_slack_user_id_upper_ck', sql`${table.slack_user_id} ~ '^[A-Z0-9]+$'`),
    check(
      'slack_ban_moderators_added_by_upper_ck',
      sql`${table.added_by_slack_user_id} IS NULL OR ${table.added_by_slack_user_id} ~ '^[A-Z0-9]+$'`
    ),
  ]
);

export type NewShift = InferInsertModel<typeof schedule>;
export type Shift = InferSelectModel<typeof schedule>;
// days {0: mon, 1: tue, ... , 6: sun}
// date n shows from now can be found with query:

export const schedule = wxyc_schema.table('schedule', {
  id: serial('id').primaryKey(),
  day: smallint('day').notNull(),
  start_time: time('start_time').notNull(),
  show_duration: smallint('show_duration').notNull(), // In 15-minute blocs
  // No onDelete here: the deployed database has always been ON DELETE NO
  // ACTION for this FK (0000_rare_prima.sql, unchanged by 0016_nervous_hydra).
  // BS#2239 resolved the schema/DB drift by de-declaring rather than adding
  // the cascade the DB never had — the opposite direction from BS#1126's
  // migration 0097/0094 fix for a different five FKs. Do not "fix" this
  // back to `{ onDelete: 'set null' }` without re-reading BS#2239.
  specialty_id: integer('specialty_id').references(() => specialty_shows.id), //null for regular shows
  assigned_dj_id: varchar('assigned_dj_id', { length: 255 }).references(() => user.id, { onDelete: 'set null' }),
  assigned_dj_id2: varchar('assigned_dj_id2', { length: 255 }).references(() => user.id, { onDelete: 'set null' }),
});

//SELECT date_trunc('week', current_timestamp + timestamp '${n} weeks') + interval '${schedule.day} days' + ${schedule.time}
//or really it could be done client side really easily...
export type NewShiftCover = InferInsertModel<typeof shift_covers>;
export type ShiftCover = InferSelectModel<typeof shift_covers>;
export const shift_covers = wxyc_schema.table('shift_covers', {
  id: serial('id').primaryKey(),
  schedule_id: integer('schedule_id')
    .references(() => schedule.id)
    .notNull(),
  shift_timestamp: timestamp('shift_timestamp', { withTimezone: true }).notNull(), //Timestamp to expire cover requests
  cover_dj_id: varchar('cover_dj_id', { length: 255 }).references(() => user.id, { onDelete: 'set null' }),
  covered: boolean('covered').default(false),
});

export type NewCronjobRun = InferInsertModel<typeof cronjob_runs>;
export type CronjobRun = InferSelectModel<typeof cronjob_runs>;
export const cronjob_runs = wxyc_schema.table('cronjob_runs', {
  job_name: varchar('job_name', { length: 64 }).primaryKey(),
  last_run: timestamp('last_run', { withTimezone: true }).notNull().defaultNow(),
  // BS#2218: opt-in OFFSET cursor for a job whose candidate query cannot use
  // `last_run` alone as a "since last run" watermark (fleet-standard on this
  // table) because its ordering key isn't time-partitionable per row -- see
  // `jobs/flowsheet-no-match-recheck/query.ts`'s module docstring for the
  // starvation this exists to break. NULL for every job that doesn't opt in
  // (every row this table already has); a job that never writes this column
  // never observes it.
  cursor_position: integer('cursor_position'),
});

export type NewArtist = InferInsertModel<typeof artists>;
export type Artist = InferSelectModel<typeof artists>;

/**
 * The six nullable reconciled-identity columns on `artists`, in one place so
 * every job that fills, clears, or preserves them works from the same list.
 * `jobs/artist-unicode-dedup` and `jobs/artist-identity-etl` still carry
 * private copies (BS#2645 review); migrate them here when next touched --
 * a seventh identity column added to the table below must be added here in
 * the same change.
 */
export const RECONCILED_IDENTITY_COLUMNS = [
  'discogs_artist_id',
  'musicbrainz_artist_id',
  'wikidata_qid',
  'spotify_artist_id',
  'apple_music_artist_id',
  'bandcamp_id',
] as const;

export const artists = wxyc_schema.table(
  'artists',
  {
    id: serial('id').primaryKey(),
    artist_name: varchar('artist_name', { length: 128 }).notNull(),
    alphabetical_name: varchar('alphabetical_name', { length: 128 }).notNull(),
    code_letters: varchar('code_letters', { length: 4 }).notNull(),
    add_date: date('add_date').defaultNow().notNull(),
    last_modified: timestamp('last_modified', { withTimezone: true }).defaultNow().notNull(),
    /**
     * SOURCE: LML's `entity.identity` PostgreSQL table via
     * `jobs/artist-identity-etl/`. Library staff own everything else on
     * this row; the six reconciled-identity columns below are populated
     * (null-fill only) by the LML ETL. Shapes LML permits and the ETL
     * preserves:
     *
     *   - All six are nullable. LML resolves identifiers per source
     *     independently; an artist can have a Discogs match but no
     *     MusicBrainz match, etc. Do NOT add NOT NULL or any composite
     *     uniqueness across these columns.
     *   - Library-staff-entered values win on conflict (the ETL only
     *     null-fills); a non-null value here is the authoritative one
     *     even if it differs from LML's current resolution.
     *   - URL construction is the consumer's responsibility (templates
     *     exist for Spotify, Apple Music, and Bandcamp).
     *
     * Constraints added to these six columns must accept the full LML
     * shape. See WXYC/Backend-Service#702 + the artist-identity-etl
     * docs in docs/jobs.md.
     */
    discogs_artist_id: integer('discogs_artist_id'),
    musicbrainz_artist_id: varchar('musicbrainz_artist_id', { length: 64 }),
    wikidata_qid: varchar('wikidata_qid', { length: 32 }),
    spotify_artist_id: varchar('spotify_artist_id', { length: 64 }),
    apple_music_artist_id: varchar('apple_music_artist_id', { length: 64 }),
    bandcamp_id: varchar('bandcamp_id', { length: 255 }),
  },
  (table) => {
    return {
      artistNameTrgmIdx: index('artist_name_trgm_idx').using(`gin`, sql`${table.artist_name} gin_trgm_ops`),
      codeLettersIdx: index('code_letters_idx').on(table.code_letters),
      // BS#2080 deliberately did NOT add a `lower(trim(coalesce(artist_name,
      // '')))` index here, though arm 3 of the `rotation_bin` fallback in
      // `FSEntryFieldsRaw` tests exactly that expression. Measured over 1,030
      // real fallback rows: the planner drives arm 3 from
      // `library_norm_album_title_idx` into `album_id_idx`, so by the time it
      // reaches `artists` it already has `l2.artist_id` and probes
      // `artists_pkey`, applying the name as a filter on ~10 surviving rows.
      // Adding the expression index made it slightly WORSE (8.88ms vs 7.02ms;
      // buffers unchanged) while costing write amplification on a table
      // bulk-written by artist-identity-etl and artist-unicode-dedup. It would
      // also have been the FOURTH artist-name index and named one character
      // class away from `artists_normalized_name_idx` (0092,
      // `normalize_artist_name`) and `artists_fold_name_idx` (0134,
      // `fold_artist_name`) — three near-identical names for three different
      // normalizations (a fourth, `text_match_key` from 0191, is laddered at
      // `library_norm_album_title_idx`). If a future plan change makes arm 3 drive from the
      // artist side, re-measure before adding it.
    };
  }
);

export type NewAlbumFormat = InferInsertModel<typeof format>;
export type AlbumFormat = InferSelectModel<typeof format>;
//cd, cdr, vinyl, vinyl - 7", vinyl - 12", 'vinyl - LP'
export const format = wxyc_schema.table('format', {
  id: serial('id').primaryKey(),
  format_name: varchar('format_name').notNull(),
  date_added: date('add_date').defaultNow().notNull(),
});

export type NewAlbum = InferInsertModel<typeof library>;
export type Album = InferSelectModel<typeof library>;

// Backend-minted `legacy_release_id` sequence (BS#1963). Floored at
// 1,000,000 so Backend-authored catalog adds (POST /library → insertAlbum)
// never collide with the tubafrenzy legacy id space (legacy max ~72,276 <
// this floor). This lets the Backend-sourced library.db producer emit a
// stored `legacy_release_id AS id`. The floor is a convention, not a
// constraint — nothing rejects an upstream id at or above it. The column
// default below draws from this sequence and fires wherever the column is
// omitted: `jobs/library-etl` sets it explicitly and so bypasses the default,
// but `dev_env/seed_db.sql` does not, so every dev library row mints from
// this sequence. See the `legacy_release_id` column comment for the full shape.
export const libraryLegacyReleaseIdSeq = wxyc_schema.sequence('library_legacy_release_id_seq', {
  startWith: 1000000,
  minValue: 1000000,
});
/**
 * SOURCE: legacy MySQL via `scripts/run-library-etl.sh` (and tubafrenzy
 * mirror writes for live additions). Library staff curate the music
 * collection in tubafrenzy/MySQL; Backend-Service is downstream. Shapes the
 * upstream permits and the ETL preserves include:
 *
 *   - NULL `artist_name` until the A.2 backfill / A.3 live-cascade has run
 *     for that row. Code paths reading `artist_name` must tolerate NULL.
 *   - NULL `label`, `label_id`, `alternate_artist_name`, `artwork_url`,
 *     `on_streaming`, `code_volume_letters` (genuine library metadata gaps).
 *   - NULL `album_artist` on EVERY row, not just some: the legacy source
 *     column was never populated (0 non-NULL of ~64,300, confirmed by the
 *     catalog parity harness against the frozen tubafrenzy MySQL on
 *     2026-09-16), so the ETL only ever mirrored NULL and no other writer
 *     existed until BS#2004 opened it on POST/PATCH /library. Kept
 *     deliberately for a future backfill from the Discogs release pins.
 *     Never gate behaviour on it — it is `false` for exactly the
 *     compilation shelf it was meant to select; use the V/A code-letters
 *     rule for "is this a compilation".
 *   - Multiple `library` rows pointing at the same `(artists.id,
 *     album_title)` — the legacy library is per-physical-format, so a CD
 *     and an LP issue of the same album are distinct rows.
 *   - NULL `canonical_entity_id` / `canonical_entity_confidence` /
 *     `canonical_entity_resolved_at` until LML resolves them (Epic B-1).
 *   - `legacy_release_id` is no longer nullable: migration 0137 (BS#1963)
 *     backfilled the NULL rows and set the column NOT NULL. It is not,
 *     however, always the upstream `LIBRARY_RELEASE.ID` — a Backend-authored
 *     add carries a sequence mint instead, and the ETL does not restamp one
 *     when a matching upstream release later arrives (BS#2073). Nothing
 *     bounds upstream ids below the 1,000,000 mint floor, so a constraint
 *     here must not assume the two id ranges stay disjoint.
 *
 * Constraints added here must accept the full upstream shape, or they will
 * block the next library-etl pass. See WXYC/Backend-Service#702.
 */
export const library = wxyc_schema.table(
  'library',
  {
    id: serial('id').primaryKey(),
    // FK + notNull preserved from the upstream schema; library rows must
    // belong to an artist in tubafrenzy.
    artist_id: integer('artist_id')
      .references(() => artists.id)
      .notNull(), // eslint-disable-line wxyc/source-tagged-constraint-confirmed
    genre_id: integer('genre_id')
      .references(() => genres.id)
      .notNull(), // eslint-disable-line wxyc/source-tagged-constraint-confirmed
    format_id: integer('format_id')
      .references(() => format.id)
      .notNull(), // eslint-disable-line wxyc/source-tagged-constraint-confirmed
    alternate_artist_name: varchar('alternate_artist_name', { length: 128 }),
    album_artist: varchar('album_artist', { length: 128 }),
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    album_title: varchar('album_title', { length: 128 }).notNull(),
    label: varchar('label', { length: 128 }),
    label_id: integer('label_id').references(() => labels.id),
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    code_number: smallint('code_number').notNull(),
    code_volume_letters: varchar('code_volume_letters', { length: 4 }),
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    disc_quantity: smallint('disc_quantity').default(1).notNull(),
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    plays: integer('plays').default(0).notNull(),
    // Canonical description of this column — the sequence, SOURCE-block, and
    // unique-index comments all defer here.
    //
    // A surrogate key present on every row, from one of two sources kept apart
    // by convention rather than by constraint: the upstream `LIBRARY_RELEASE.ID`
    // (set explicitly by `jobs/library-etl`; observed legacy max ~72,276) and a
    // mint from `library_legacy_release_id_seq` (floor 1,000,000) for
    // Backend-authored adds. The nextval default fires wherever the column is
    // omitted — `insertAlbum`, and also the dev_env seeds, which do not set it.
    // Unique since migration 0034; NOT NULL since 0137 (BS#1963), which
    // backfilled the rows still NULL at that point. A row that starts as a
    // Backend mint keeps that id even if the same release is later filed
    // upstream — the ETL's restamp branch has been unreachable since 0137
    // (BS#2073). Backend mints are authoritative for the rows they create, so
    // the source-tagged constraint is confirmed.
    legacy_release_id: integer('legacy_release_id')
      .default(sql`nextval('"wxyc_schema"."library_legacy_release_id_seq"'::regclass)`)
      .notNull(), // eslint-disable-line wxyc/source-tagged-constraint-confirmed
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    add_date: timestamp('add_date', { withTimezone: true }).defaultNow().notNull(),
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    last_modified: timestamp('last_modified', { withTimezone: true }).defaultNow().notNull(),
    date_lost: timestamp('date_lost', { withTimezone: true }),
    date_found: timestamp('date_found', { withTimezone: true }),
    on_streaming: boolean('on_streaming'),
    artwork_url: varchar('artwork_url', { length: 512 }),
    // Attempt-at marker (BS#2522) for the search-path artwork warm. Stamped by
    // `enrichWithArtwork` only on a *definitive* no-artwork outcome — LML
    // responded about this release and the match was untrusted, or it was
    // trusted and carried no usable cover — so an unresolvable release stops
    // being re-asked on every catalog search. Left NULL on every transient
    // outcome, which stays immediately retryable: a throw (5xx, network, a
    // BS#1748 client-side shed or open breaker, which the coordinator
    // re-throws), and equally a 200 carrying `degraded` or `timeout` with no
    // usable trusted cover — LML shed its enrichment tail or blew its hard cap
    // before resolving artwork for this release, so the reply is a "couldn't
    // ask", not a confirmed miss. A trusted usable cover IS persisted even
    // from a degraded/timeout reply (BS#2757): `enrichWithArtwork` extracts
    // and writes it before this marker is ever considered, since any artwork
    // such a reply does carry is real (`api.yaml`: degraded = "trustworthy
    // but incomplete"). Nothing upstream distinguishes a no-cover shed from a
    // genuine no-match — `shedReasonOf` reads only the client-side `outcome`
    // — so the call site applies the trust predicate to the raw response
    // itself rather than using the coordinator's gate, which renders
    // "degraded" and "answered, untrusted" as the same `null` and only lets
    // the second be stamped. That split is BS#1089's rule. Written under
    // the same
    // `artwork_url IS NULL` race guard as `updateArtworkUrl` (BS#718), so a
    // concurrent success is never overwritten by a negative. A stamp never
    // outranks a real answer: every reader tests `artwork_url IS NULL` first,
    // so artwork arriving from any other writer is served regardless of marker
    // age. Distinct from `discogs_unavailable` below, which is a music
    // director's deliberate statement rather than a lookup outcome. See
    // docs/migrations.md §Attempt-at markers; re-attempt is the searches
    // themselves once the stamp ages out of
    // `ARTWORK_LOOKUP_NEGATIVE_WINDOW_MS` (no cron backstop exists), and
    // `updateAlbumInDB` clears it outright when an edit changes `album_title`,
    // `artist_name`, or `artist_id` — the marker answers a question about one
    // (artist, album) pair, so a correction to that pair retires the answer.
    artwork_lookup_attempted_at: timestamp('artwork_lookup_attempted_at', { withTimezone: true }),
    // Denormalized from artists.artist_name (Epic A.1). Nullable until A.2
    // backfills it from the artists join; A.3 keeps it current on insert and
    // cascades on artists UPDATE. A.5 reads it via search_doc.
    artist_name: varchar('artist_name', { length: 128 }),
    // Reconciled canonical entity for the album, derived via LML lookup
    // (Epic B.1). Nullable until B-1.2 backfills it; B-1.3 keeps it current
    // on insert. The identifier is opaque text (e.g. a Discogs/MusicBrainz
    // release id, optionally namespaced) — schemes are decided per-source by
    // the resolver, not the column. Confidence is captured at link time so
    // retroactive analyses can re-judge weak matches; resolved_at supports
    // audit + retry policy. The B-tree index supports flowsheet → library
    // joins via canonical entity in B-2.
    canonical_entity_id: text('canonical_entity_id'),
    canonical_entity_confidence: real('canonical_entity_confidence'),
    canonical_entity_resolved_at: timestamp('canonical_entity_resolved_at', { withTimezone: true }),
    // Attempt-at marker (BS#974) for the library-identity-consumer's NULL-
    // canonical expansion. Stamped only on a *definitive no-match* (LML
    // `unresolved`/`compilation`) so the one-shot consumer doesn't re-burn LML
    // on the ~34K NULL-`canonical_entity_id` rows on a manual re-run within
    // `UNRESOLVED_RETRY_DAYS`. Left NULL on transient failures (retryable) and
    // NOT stamped on a `single_artist` resolution — the `library_identity` row
    // is that row's success marker. See docs/migrations.md §Attempt-at markers;
    // re-attempt is manual-only (this job has no cron backstop).
    unresolved_attempted_at: timestamp('unresolved_attempted_at', { withTimezone: true }),
    // "Not on Discogs" flag (BS#1281 / epic #1280). The music director marks a
    // release the LML pipeline keeps false-fuzzy-matching (embargoed promos,
    // audience-segment pressings) so lookups stop returning wrong metadata.
    // `discogs_unavailable_note` is the MD's optional rationale; the
    // `library_discogs_unavailable_note_check` CHECK enforces
    // `note alive ⟺ flag alive` at the DB level. `last_discogs_recheck_at` is
    // server-write-only, stamped by the recheck cron (later sub-issue) — the
    // PATCH handler never writes it.
    discogs_unavailable: boolean('discogs_unavailable').default(false).notNull(),
    discogs_unavailable_note: varchar('discogs_unavailable_note', { length: 500 }),
    last_discogs_recheck_at: timestamp('last_discogs_recheck_at', { withTimezone: true }),
    // STORED GENERATED tsvector covering the searchable text fields with
    // weight bands (artist=A, album=B, alternate artist name=C). NULL for
    // rows where artist_name has not been backfilled yet — A.2 populates
    // legacy rows, A.3 keeps live writes current. Read by the new tsvector
    // search path in A.5.
    //
    // `alternate_artist_name` (BS#3733) makes every word of a credit such as
    // `Kath Bloom & David Shapiro` findable through stage 1 of Both-mode
    // search the moment the release is saved, as /wxycdb's Lucene index did.
    // Weight C keeps an alternate-name-only hit below an artist or title hit
    // on the same word.
    //
    // The `wxycsearchdocgap` sentinel buys a POSITION GAP before each later
    // segment, and `ts_delete` then removes it without renumbering what
    // survives. `tsvector || tsvector` shifts the right operand's positions to
    // continue from the left's with no gap, so without this a segment's first
    // lexeme is adjacent to the previous segment's last one and a phrase
    // query matches across the field boundary (BS#2714). Deleting the
    // sentinel rather than leaving it in place is what keeps it out of the
    // GIN index — a
    // sentinel lexeme would be prefix-reachable, and `'w':*` would then match
    // every row in the catalog. Migrations 0178 and 0208 have the full
    // rationale and the measured lock budget; this expression must match 0208
    // character-for-character or drizzle-kit drift detection will propose a
    // spurious rewrite.
    search_doc: tsvector('search_doc').generatedAlwaysAs(
      sql`ts_delete(setweight(to_tsvector('simple', coalesce("artist_name", '')), 'A') || to_tsvector('simple', 'wxycsearchdocgap wxycsearchdocgap wxycsearchdocgap') || setweight(to_tsvector('simple', coalesce("album_title", '')), 'B') || to_tsvector('simple', 'wxycsearchdocgap wxycsearchdocgap wxycsearchdocgap') || setweight(to_tsvector('simple', coalesce("alternate_artist_name", '')), 'C'), 'wxycsearchdocgap')`
    ),
  },
  (table) => {
    return {
      titleTrgmIdx: index('title_trgm_idx').using(`gin`, sql`${table.album_title} gin_trgm_ops`),
      // BS#2080. The entry point for arm 3 of the `rotation_bin` fallback in
      // `FSEntryFieldsRaw`: the planner drives from this index (~1.75 rows per
      // probe) into the existing `album_id_idx` on `rotation`, then filters on
      // the artist name via `artists_pkey`. B-tree exact equality, as against
      // `title_trgm_idx` above (GIN, fuzzy search).
      //
      // The `coalesce(..., '')` is VESTIGIAL — `album_title` is `.notNull()`,
      // so it can never fire — but it is deliberately kept, because the query
      // it must match carries it (arm 3 was written when both sides were
      // LEFT-JOINed and the column could arrive NULL from the join, not from
      // the table). An expression index only serves an expression written
      // character-for-character the same way, so "cleaning up" the redundant
      // coalesce on either side alone silently unindexes the arm. Change both
      // together or neither. Contrast `rotation.artist_name` /
      // `rotation.album_title`, which ARE nullable — arm 2's coalesce is
      // load-bearing.
      // Key ladder, each rung a strict coarsening of the last: bare `lower()` ⊂
      // `fold_artist_name` (0134: NFD, strip combining marks) ⊂
      // `text_match_key` (0191: also strips a leading "the " and every
      // non-alphanumeric run; indexed by `library_text_match_album_idx`, which
      // is SQL-only, with no declaration to put this note beside). Neither
      // `fold_artist_name` nor `text_match_key` trims, and the leading "the "
      // strip is anchored at the start, so ' The Edits' and 'The Edits' are
      // equal under this index (which trims) but key to 'theedits' and 'edits'
      // under `text_match_key`. Postgres accepts CREATE OR REPLACE FUNCTION
      // wxyc_schema.text_match_key without error while the index depends on it,
      // so any later migration that changes the function body must rebuild the
      // index in the same migration with a plain REINDEX INDEX
      // wxyc_schema.library_text_match_album_idx (not CONCURRENTLY, which
      // cannot run inside the migration's transaction), or the index keeps
      // old-body keys and the candidate query silently misses rows. NFD exposes
      // the Japanese dakuten/handakuten marks (U+3099/U+309A), which are not
      // alphanumeric, so the delete step removes them: text_match_key('ポップ') =
      // text_match_key('ホップ'). Both legs share the function, so real matches
      // still link; Japanese text is not preserved byte for byte. The TS-side
      // `relaxedAlbumKey` / `looseTitleKey` keep word boundaries, so they sit
      // beside this ladder rather than on it.
      normAlbumTitleIdx: index('library_norm_album_title_idx').on(sql`lower(trim(coalesce(${table.album_title}, '')))`),
      genreIdIdx: index('genre_id_idx').on(table.genre_id),
      formatIdIdx: index('format_id_idx').on(table.format_id),
      artistIdIdx: index('artist_id_idx').on(table.artist_id),
      // Created in migration 0034. This index is what actually enforces one
      // row per legacy_release_id across both id sources; the 1,000,000 mint
      // floor is only a convention keeping them from meeting. Non-partial from
      // the start — Postgres treats NULLs as distinct, so the rows that were
      // NULL before 0137 needed no carve-out. See the column comment above.
      // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
      legacyReleaseIdIdx: uniqueIndex('library_legacy_release_id_idx').on(table.legacy_release_id),
      albumArtistTrgmIdx: index('album_artist_trgm_idx').using(`gin`, sql`${table.album_artist} gin_trgm_ops`),
      libraryArtistNameTrgmIdx: index('library_artist_name_trgm_idx').using(
        `gin`,
        sql`${table.artist_name} gin_trgm_ops`
      ),
      librarySearchDocIdx: index('library_search_doc_idx').using('gin', sql`${table.search_doc}`),
      libraryCanonicalEntityIdIdx: index('library_canonical_entity_id_idx').on(table.canonical_entity_id),
      // BS#1281: `note alive ⟺ flag alive`. A note may only exist while the
      // row is flagged unavailable.
      discogsUnavailableNoteCheck: check(
        'library_discogs_unavailable_note_check',
        sql`${table.discogs_unavailable} OR ${table.discogs_unavailable_note} IS NULL`
      ),
      // Partial index over the small flagged subset — the recheck cron's
      // candidate query and the album-level-backfill candidate filter.
      discogsUnavailableIdx: index('library_discogs_unavailable_idx')
        .on(table.discogs_unavailable)
        .where(sql`${table.discogs_unavailable} = true`),
      // BS#3694. Serves the `/labels/{id}` count, rename and delete guard
      // (`WHERE label_id = $1`). Partial because most library rows carry no
      // resolved label. Built CONCURRENTLY on prod ahead of migration 0206; see
      // that migration's header for the statement.
      labelIdIdx: index('library_label_id_idx')
        .on(table.label_id)
        .where(sql`${table.label_id} IS NOT NULL`),
      // BS#3740. Level 3 of the shared catalog matcher reads both columns with
      // `ILIKE '%w%'`. Built CONCURRENTLY on prod ahead of migration 0209; see
      // that migration's header for the statements.
      labelTrgmIdx: index('library_label_trgm_idx').using('gin', sql`${table.label} gin_trgm_ops`),
      alternateArtistNameTrgmIdx: index('library_alternate_artist_name_trgm_idx').using(
        'gin',
        sql`${table.alternate_artist_name} gin_trgm_ops`
      ),
    };
  }
);

/**
 * BS#3740. The narrow table the catalog matcher's track levels read: one row
 * per library record, holding only the `search_doc` tsvector (`simple` config,
 * titles and primary credits) so a common-word scan never reads the jsonb in
 * `library_track_data`. A record has a row in both tables or in neither. Kept
 * off `library` so the nightly writer does not fire the per-row `cdc_library`
 * trigger. Written by `jobs/library-track-index`; read by the shared catalog
 * matcher while `CATALOG_SHARED_MATCHER_ENABLED` and
 * `CATALOG_TRACK_INDEX_MATCH_ENABLED` are both on.
 */
export const library_track_index = wxyc_schema.table(
  'library_track_index',
  {
    library_id: integer('library_id')
      .primaryKey()
      .references(() => library.id, { onDelete: 'cascade' }),
    search_doc: tsvector('search_doc').notNull(),
  },
  (table) => [index('library_track_index_search_doc_idx').using('gin', sql`${table.search_doc}`)]
);

/**
 * BS#3740. Sibling of `library_track_index`: the track list and its
 * provenance, one row per library record. `source` is 'compilation' |
 * 'override' | 'album_metadata'; `source_batch` is the override batch, else
 * NULL; `discogs_release_id` is the pinned release on 'override' rows and on
 * 'compilation' rows of a pinned record, else NULL; `tracks` is
 * `[{ title, position, artist_credits: [] }]`; `fingerprint` hashes the
 * normalized tracks. The 500-character title cap is the writer's.
 */
export const library_track_data = wxyc_schema.table(
  'library_track_data',
  {
    library_id: integer('library_id')
      .primaryKey()
      .references(() => library.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    source_batch: text('source_batch'),
    discogs_release_id: integer('discogs_release_id'),
    tracks: jsonb('tracks').notNull(),
    fingerprint: text('fingerprint').notNull(),
    refreshed_at: timestamp('refreshed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('library_track_data_source_check', sql`${table.source} IN ('compilation', 'override', 'album_metadata')`),
  ]
);

/**
 * BS#3989. The song titles of each record, one row per record and distinct
 * accent-folded title (`foldedText`), for correcting a mistyped song title. Only
 * titles holding a letter or digit, from `library_track_data.tracks`. Written by
 * `jobs/library-track-index` while `LIBRARY_TRACK_INDEX_TYPO_LISTS_ENABLED` is on;
 * nothing else reads it yet.
 */
export const library_song_title_record = wxyc_schema.table(
  'library_song_title_record',
  {
    library_id: integer('library_id')
      .notNull()
      .references(() => library.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.library_id, table.title] }),
    index('library_song_title_record_title_idx').on(table.title),
  ]
);

/**
 * BS#3989. The distinct titles of `library_song_title_record`, each with the
 * number of records holding it. The GIN trigram index serves `title % <typed>`.
 * Written by the same job under the same switch.
 */
export const library_song_title = wxyc_schema.table(
  'library_song_title',
  {
    title: text('title').primaryKey(),
    records: integer('records').notNull(),
  },
  (table) => [index('library_song_title_title_trgm_idx').using('gin', sql`${table.title} gin_trgm_ops`)]
);

/**
 * BS#3989. The distinct words of `library_track_index.search_doc`, each with the
 * number of records holding it: words of two or more characters, letters and
 * digits only, not all digits. Read by primary key only. Written by the same job
 * under the same switch.
 */
export const library_song_word = wxyc_schema.table('library_song_word', {
  word: text('word').primaryKey(),
  records: integer('records').notNull(),
});

/**
 * BS#3989. Names and songs in one document, one row per `library` record with or
 * without tracks: the accent-folded `artist_name`, `album_title` and
 * `alternate_artist_name` (`simple` config), then the record's
 * `library_track_index.search_doc`. Unweighted, and positions run across the two
 * halves. Written by the same job under the same switch.
 */
export const library_search_text = wxyc_schema.table(
  'library_search_text',
  {
    library_id: integer('library_id')
      .primaryKey()
      .references(() => library.id, { onDelete: 'cascade' }),
    search_doc: tsvector('search_doc').notNull(),
  },
  (table) => [index('library_search_text_search_doc_idx').using('gin', sql`${table.search_doc}`)]
);

export type NewCompilationTrackArtist = InferInsertModel<typeof compilation_track_artist>;
export type CompilationTrackArtist = InferSelectModel<typeof compilation_track_artist>;
export const compilation_track_artist = wxyc_schema.table(
  'compilation_track_artist',
  {
    id: serial('id').primaryKey(),
    library_id: integer('library_id')
      .notNull()
      .references(() => library.id, { onDelete: 'cascade' }),
    artist_name: varchar('artist_name', { length: 255 }).notNull(),
    track_title: varchar('track_title', { length: 255 }),
    track_position: varchar('track_position', { length: 20 }),
    // BS#1990 (#801 S1) — per-track artist canonicalization link. Nullable:
    // most rows will never resolve. Naming mirrors
    // `library_identity_source.method`/`.confidence`. ON DELETE set null
    // (not cascade) follows the `concerts.headlining_artist_id` precedent —
    // deleting an artist row shouldn't take a compilation-track credit with
    // it.
    track_artist_id: integer('track_artist_id').references(() => artists.id, {
      onDelete: 'set null',
    }),
    track_artist_link_confidence: real('track_artist_link_confidence'),
    // Provenance for track_artist_id. Open vocabulary (TEXT, not pgEnum —
    // the 0109 saga showed each enum-value addition costs its own
    // migration). Values so far: 'lml_backfill', 'librarian'.
    track_artist_link_method: text('track_artist_link_method'),
  },
  (table) => [
    index('cta_library_id_idx').on(table.library_id),
    index('cta_artist_name_idx').on(table.artist_name),
    // #801 D7 (S0/#1989's prod measurement) — this key is PERMANENT.
    // (library_id, track_position) is not viable: 78.31% of rows have a
    // NULL track_position, and 61.5% of the positioned rows are duplicate
    // groups — the table's grain is one row per credited artist per track,
    // so a 66-performer track legitimately shares one position. No key
    // change ships here or ever; do not touch this index.
    uniqueIndex('cta_unique_idx').on(table.library_id, table.artist_name, table.track_title),
    // BS#1135 / 0099_cta-unique-null-track-partial.sql: complement to
    // `cta_unique_idx` that closes the NULL-track-title duplicate loophole
    // on PG 14 (prod runtime — `NULLS NOT DISTINCT` is PG15+ and
    // unavailable). `library.controller.ts`'s `validateCompilationTracksBody`
    // deliberately coerces blank/whitespace `track_title` to NULL so this
    // index — and the write path's untargeted `ON CONFLICT DO NOTHING` —
    // still dedupes titleless compilation credits. #801 D15 proposed
    // dropping this (S0/#1989 measured zero NULL-track duplicate rows in
    // prod), but that measurement can't distinguish "this scenario never
    // happens" from "this index is successfully preventing it" — 0099's own
    // precondition guard measured the same zero two months earlier, before
    // this index existed to suppress anything. BS#1990 (#801 S1) keeps this
    // index in place pending that follow-up; see the migration comment.
    uniqueIndex('cta_unique_null_track_idx')
      .on(table.library_id, table.artist_name)
      .where(sql`${table.track_title} IS NULL`),
    index('cta_track_artist_id_idx').on(table.track_artist_id),
    // #801 D15 — trgm over tsvector, on BOTH columns: the CTA suggest query
    // (`suggest.service.ts`) is exact-ILIKE artist_name + prefix-ILIKE
    // track_title, a literal sibling of the flowsheet suggest query that
    // migration 0042 indexes the same way. `pg_trgm` is already installed
    // and used by five shipped migrations; LML#269 measured trgm at 97x for
    // this shape. The pre-existing `cta_artist_name_idx` btree above cannot
    // serve exact-ILIKE (seq-scans today); this GIN pair closes that gap for
    // both predicate legs. Drop-and-rebuild candidates during S5's bulk
    // load — that call belongs to S5's trigger-strategy decision.
    index('cta_artist_name_trgm_idx').using('gin', sql`${table.artist_name} gin_trgm_ops`),
    index('cta_track_title_trgm_idx').using('gin', sql`${table.track_title} gin_trgm_ops`),
    check('cta_track_artist_link_confidence_range', sql`${table.track_artist_link_confidence} BETWEEN 0 AND 1`),
  ]
);

export type NewRotationRelease = InferInsertModel<typeof rotation>;
export type RotationRelease = InferSelectModel<typeof rotation>;
// Singles, Light, Medium, Heavy — derived from ROTATION_BINS so the Postgres
// enum and the TypeScript union cannot drift.
//
// A fifth member `'N'` existed between migrations 0041 and 0150 (BS#2173). It
// was never a rotation bin, but the mistake was a category error rather than an
// invention, and that is worth recording because it is easy to re-make.
// Tubafrenzy does have a "New": flowsheet entry-type code 5, "new vinyl, NOT
// yet in rotation", which sits next to the four bins in that enum and beside
// them in `rotationIndicator()`'s output ("H","M","L","S","New"). It is
// explicitly not a bin — `FlowsheetEntry.isRotation()` covers codes 1-4 only,
// and tubafrenzy's own `RotationTypeBackfillCLI` excludes it saying so — and it
// means the OPPOSITE of a rotation weight. The rotation-release form
// (`rotationReleaseInsert.jsp`) offers exactly four radio buttons, so the UI
// that created these rows cannot emit an 'N' at all.
//
// The value survived as the sentinel two writers used for an inbound release
// with no usable bin. Both now go through `parseRotationBin`, which keeps
// "missing" and "invalid" distinct instead. This is the canonical account; the
// other sites point here rather than restating it.
export const freqEnum = pgEnum('freq_enum', ROTATION_BINS);

export const flowsheetEntryTypeEnum = wxyc_schema.enum('flowsheet_entry_type', [
  'track',
  'show_start',
  'show_end',
  'dj_join',
  'dj_leave',
  'talkset',
  'breakpoint',
  'message',
  'spotlight',
]);

// The role a who's-on entry carries on air. Created with all five values in one CREATE TYPE (migration 0201) so the
// seed rows can use it in the same transaction; the flowsheet's spotlight column (BS#3458) reuses the type.
export const spotlightRoleEnum = wxyc_schema.enum('spotlight_role', ['performer', 'dj', 'reader', 'guest', 'host']);
// What the listener request line is for (BS#3471): song requests, messages only, or closed.
export const requestLineModeEnum = wxyc_schema.enum('request_line_mode', ['requests', 'feedback', 'closed']);

// Enrichment lifecycle for flowsheet track rows (BS#891). Replaces the
// implicit two-column state machine ({metadata_attempt_at,
// artwork_url/discogs_url}) with an explicit enum. Order is the lifecycle:
// `pending` → `enriching` → terminal (`enriched_match`, `enriched_no_match`,
// `failed_no_retry`).
//
//   pending           — never tried OR transient failure (retry-eligible).
//                       Default on every new row; the cron / Epic C consumer
//                       sweeps this slice.
//   enriching         — a consumer instance has claimed this row and is
//                       mid-LML-call. Set when the row flips from `pending`
//                       to `enriching` via the idempotent claim in Epic C
//                       C2 (#892). `enriching_since` carries the claim
//                       timestamp so the recovery sweep can revert stuck
//                       rows past a TTL (60 s in C6).
//   enriched_match    — LML returned full Discogs metadata; the populated
//                       columns on the row are authoritative.
//   enriched_no_match — LML succeeded but found no Discogs match. Only the
//                       synthesized YouTube/Bandcamp/SoundCloud search URLs
//                       are populated (post-#873 fallback path).
//                       `no_match_evidence` (BS#2606) records what LML
//                       actually returned when a row lands here.
//   failed_no_retry   — exceeded the retry budget; terminal. The cron skips
//                       these rows and they require manual triage.
//
// Wire-format definition for iOS lives at `Shared/Playlist/Sources/Playlist/V2/
// MetadataStatus.swift` (raw values must stay in sync).
export const metadataStatusEnum = wxyc_schema.enum('metadata_status_enum', [
  'pending',
  'enriching',
  'enriched_match',
  'enriched_no_match',
  'failed_no_retry',
]);

// Provenance for `rotation.discogs_release_id` (BS#1029). Values:
//
//   tubafrenzy_paste        — mirrored from tubafrenzy ROTATION_RELEASE
//                             .DISCOGS_RELEASE_ID by `jobs/rotation-etl`,
//                             populated by the rotation form's paste-URL
//                             prefill (music-director-verified).
//   lml_offline_backfill    — written by `jobs/rotation-release-id-backfill`
//                             (one-shot ETL, BS#1029) after LML resolved the
//                             `(artist, album)` tuple to a Discogs release id.
//   discogs_direct_backfill — written by the 2026-05-29 operator-run
//                             bypass-LML rescue after the 2026-05-28 picker-
//                             coverage regression collapsed LML matching. The
//                             resolver hit `api.discogs.com/database/search`
//                             directly with the `(artist, album)` pair, picked
//                             the top-ranked release whose VA-aware Jaccard
//                             scored >= 0.5 on both axes (relaxed retries for
//                             NO_RESULT: strip EP/LP/Mixtape suffix, drop
//                             bracketed annotations, self-titled coercion;
//                             diacritic strip + feat. carve-out for LOW_CONF).
//                             Tagged distinctly from `lml_offline_backfill` so
//                             a future LML-based re-run can scope its UPDATEs
//                             without clobbering the bypass-LML provenance.
//   library_identity        — written by `addToRotation`
//                             (apps/backend/services/library.service.ts) when
//                             the dj-site `POST /library/rotation` request
//                             carried an `album_id` whose `library_identity`
//                             row supplied a non-NULL `discogs_release_id`.
//                             The same call synchronously resolves
//                             `lml_identity_id` against LML; on resolve
//                             failure `lml_identity_id` lands NULL but the
//                             source is still `library_identity` — the
//                             source-of-the-Discogs-id is library_identity
//                             regardless of whether the lml mint succeeded
//                             (BS#1380).
//   md_verified             — written only by operator-run remediation
//                             scripts after a human verified the release id
//                             against Discogs (first use: the BS#1528 MD
//                             pass over the #1517 audit's held rows, via
//                             scripts/audit/bs_1528_md_remediation.py). No
//                             runtime writer emits this value. The #1522
//                             recurring auditor's default --sources scope
//                             deliberately excludes it: these rows are
//                             human-verified and score low on free-text
//                             title similarity by construction (degenerate
//                             references), so re-auditing them would only
//                             re-flag known-good ids. rotation-etl's
//                             flip-back CASE still supersedes it with
//                             `tubafrenzy_paste` if tubafrenzy later
//                             contributes a non-NULL id — a fresh MD paste
//                             outranks an old MD verification.
//
// Column default is `tubafrenzy_paste` so existing pre-migration rows
// (PG11+ `attmissingval` virtual default) and new rotation-etl inserts
// are correctly attributed without rotation-etl having to set the column
// explicitly. The backfill writes `lml_offline_backfill`, the
// dj-site `addToRotation` path writes `library_identity`, and the
// rotation-etl ON CONFLICT path flips back to `tubafrenzy_paste`
// when tubafrenzy contributes a non-NULL id (COALESCE-paired with
// `rotation.discogs_release_id`).
export const discogsReleaseIdSourceEnum = wxyc_schema.enum('discogs_release_id_source_enum', [
  'tubafrenzy_paste',
  'lml_offline_backfill',
  'discogs_direct_backfill',
  'library_identity',
  'md_verified',
  // BS#1281 (Not-on-Discogs 1a). Written by the future recheck cron when a
  // `library.discogs_unavailable` release is re-checked against Discogs and a
  // release id is (re)minted. Added in its own migration (before the
  // library-columns migration) because `ALTER TYPE ... ADD VALUE` is not usable
  // in the same transaction that adds it.
  'recheck_after_unavailable',
]);
/**
 * SOURCE: dj-site via Backend. The music director writes rotation rows in
 * dj-site; Backend-Service is the canonical authority (flipped from
 * tubafrenzy in Phase 3 of the tubafrenzy decommission — WXYC/wiki#88).
 * `jobs/rotation-etl/` is retained as one-shot code (see
 * jobs/rotation-etl/package.json), unregistered from the deploy's crontab
 * install, and refuses to run without an explicit opt-in — importing from
 * tubafrenzy now reverts Backend-side edits on every row that ever came from
 * there. Its linkage-repair tail pass, the one part that was never a backwards
 * write, survives as the scheduled `jobs/legacy-linkage-resolve/`. Tubafrenzy
 * is no longer a live writer: `/internal/rotation-webhook` is retired (its one
 * sender, the classic `/wxycdb` UI, went dark on 2026-09-16) and now returns 404.
 * Shapes this table carries — from the tubafrenzy-via-ETL era — that
 * Backend-canonical writes must accept:
 *
 *   - Multiple active rows per (album_id, rotation_bin) over an album's
 *     lifecycle (re-bins, re-adds, label-driven re-promotes). Do NOT add
 *     a partial-unique index on (album_id, rotation_bin) — see PR #696
 *     and the 2026-04-30 incident.
 *   - NULL `album_id` (rotation entries that pre-date or didn't link to
 *     a library row).
 *   - `kill_date` in the future (scheduled-kill rows are written ahead
 *     of time and only become "killed" when the date passes).
 *   - Rows with a populated `legacy_rotation_id` that haven't yet been
 *     joined to a library row by id. dj-site-originated rows leave this
 *     NULL.
 *
 * Constraints added to this table must accept the full shape above, or they
 * will block a Backend-canonical write or the retained
 * one-shot ETL — which is still meant to run in the Phase 6a maintenance
 * window, so its shape tolerance is not yet dead weight. See
 * WXYC/Backend-Service#702 + docs/jobs.md (`@wxyc/rotation-etl`).
 */
export const rotation = wxyc_schema.table(
  'rotation',
  {
    id: serial('id').primaryKey(),
    album_id: integer('album_id').references(() => library.id, { onDelete: 'cascade' }),
    // BS#2809: the row this one replaced when dj-site moved a record between
    // bins (new row in the target bin, old row killed). Lets a moved
    // pre-cutover typed-text record keep its standing despite the new
    // `add_date`. NULL for every row that is not a move.
    moved_from_rotation_id: integer('moved_from_rotation_id').references((): AnyPgColumn => rotation.id, {
      onDelete: 'set null',
    }),
    legacy_rotation_id: integer('legacy_rotation_id'),
    legacy_library_release_id: integer('legacy_library_release_id'),
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    rotation_bin: freqEnum('rotation_bin').notNull(),
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    add_date: date('add_date').defaultNow().notNull(),
    kill_date: date('kill_date'),
    artist_name: varchar('artist_name', { length: ROTATION_SNAPSHOT_MAX_LENGTH }),
    album_title: varchar('album_title', { length: ROTATION_SNAPSHOT_MAX_LENGTH }),
    record_label: varchar('record_label', { length: ROTATION_SNAPSHOT_MAX_LENGTH }),
    // BS#2409: pre-catalog format, restoring what tubafrenzy's
    // ROTATION_RELEASE.FORMAT_ID always carried. Written only while
    // `album_id IS NULL` (the same rule as the free-text trio above); once
    // the row is linked, format authority is `library.format_id`. NULL for
    // every row created before the dj-site classic add form started sending
    // it — the legacy backfill from the tubafrenzy final dump is BS#2412.
    format_id: integer('format_id').references(() => format.id),
    // BS#2409: pre-catalog label, restoring tubafrenzy's normalized
    // ROTATION_RELEASE.COMPANY_ID (Backend had flattened it to the
    // `record_label` text above). Same write rule and backfill story as
    // `format_id`; `record_label` remains the display snapshot for rows
    // whose label never resolved to a `labels` row.
    label_id: integer('label_id').references(() => labels.id),
    // Mirrored from tubafrenzy ROTATION_RELEASE.DISCOGS_RELEASE_ID by
    // jobs/rotation-etl. Populated by the rotation form's paste-URL prefill
    // in tubafrenzy. NULL when the music director added the release without
    // a Discogs URL. Read path: getDiscogsReleaseIdByRotationId — reads
    // here first, falls back to library_identity for post-tubafrenzy-turndown
    // rows created via dj-site. Also written by
    // jobs/rotation-release-id-backfill (BS#1029) — see
    // `discogs_release_id_source` below for provenance.
    discogs_release_id: integer('discogs_release_id'),
    // Provenance for `discogs_release_id` (BS#1029). See
    // `discogsReleaseIdSourceEnum` above for value semantics. The DEFAULT
    // applies virtually to existing pre-migration rows; the
    // jobs/rotation-release-id-backfill writer overrides to
    // 'lml_offline_backfill' on the UPDATE that resolves a NULL id, and
    // the 2026-05-29 bypass-LML operator rescue (see migration 0086 +
    // scripts/relabel-rotation-direct-backfill.sql) writes
    // 'discogs_direct_backfill' for rows it resolved via direct
    // Discogs search.
    discogs_release_id_source: discogsReleaseIdSourceEnum('discogs_release_id_source')
      .notNull()
      .default('tubafrenzy_paste'),
    // Stamped by `jobs/rotation-release-id-backfill` when the scheduled
    // resolver receives a definitive LML response for this row: a trusted
    // direct match, no match, trust-gated fallback, or rejected sentinel. Left
    // NULL on transient LML failures so those rows stay immediately retryable.
    // The recurring resolver re-attempts NULL markers every run and stamped
    // no-match/trust-rejected rows after its no-match TTL. Separate from
    // `tracklist_lookup_attempted_at` below, which belongs to the rotation
    // tracklist picker cascade rather than the release-id trusted store.
    discogs_release_id_resolve_attempted_at: timestamp('discogs_release_id_resolve_attempted_at', {
      withTimezone: true,
    }),
    // Stamped by `resolveRotationDiscogsReleaseViaLml` when the tier-3 LML
    // cascade returns nothing for this row. The picker read path skips the
    // LML call when this is set within `ROTATION_TRACKLIST_LOOKUP_NEGATIVE_WINDOW_MS`,
    // mirroring `flowsheet.metadata_attempt_at` (#639). The per-process LRU
    // covers within-process repeat opens; this column covers across-restart
    // survival so the 28-row "negative" set doesn't re-pay 22 s cascade-
    // exhaustion on every deploy. NULL on transient LML failures (caught arm
    // — caller decides whether to retry) so the row stays retryable.
    tracklist_lookup_attempted_at: timestamp('tracklist_lookup_attempted_at', { withTimezone: true }),
    // BS#1380: stable LML release-identity handle. Points at
    // `entity.release_identity.id` on the LML side — the right layer to
    // own a release identity, since Discogs admins periodically reorganize
    // the catalog (see BS#624 prior art) and Discogs IDs aren't
    // intrinsically stable. PG-level FK is not enforceable across the
    // network; LML owns referential integrity.
    //
    // Writers:
    //   - `addToRotation` (apps/backend/services/library.service.ts)
    //     synchronously resolves via `POST /api/v1/identity/resolve` before
    //     INSERT when `library_identity.discogs_release_id` is non-NULL.
    //     Falls back to NULL on resolve timeout / 5xx (the row's
    //     `discogs_release_id` still lands so the backfill can re-resolve).
    //   - `jobs/rotation-lml-identity-backfill` (daily cron, recurring
    //     drift-repair) sweeps rows with `lml_identity_id IS NULL AND
    //     discogs_release_id IS NOT NULL`. Catches both rotation-etl
    //     writes (rotation-etl never calls LML) and addToRotation
    //     resolve-failure fallbacks.
    //
    // Rotation-etl preserves the column across ticks via a guarded CASE
    // (see jobs/rotation-etl/job.ts) that clears it only when the
    // *effective* `discogs_release_id` changes — paste-correction lands
    // at `(X', NULL)` and the next backfill tick re-resolves.
    lml_identity_id: integer('lml_identity_id'),
    // BS#2471 (WXYC/dj-site#1480 Rotation Admin, backend PR B1): which
    // physical card within the row's bin this release is filed under.
    // Nullable — every existing row and every writer that predates the
    // Rotation Admin UI leaves it unset. No backfill in this PR; see #2477.
    // ON DELETE SET NULL: card deletion (#2472) is refused only while
    // ACTIVE rows reference the card, but killed rows keep their reference
    // forever — NO ACTION would make every once-used card undeletable at
    // the SQL level. The epic decided killed rows may be uncarded (the UI
    // shows — for uncarded), so deleting a card unfiles its killed rows.
    card_id: integer('card_id').references(() => rotation_cards.id, { onDelete: 'set null' }),
  },
  (table) => {
    return {
      albumIdIdx: index('album_id_idx').on(table.album_id),
      // FK columns aren't auto-indexed by Postgres. 0164 shipped this
      // partial on `kill_date IS NULL`, but the cards listing's per-card
      // active count and the admin list's card filter both query the
      // canonical active predicate (`rotationActiveSql()` below — `kill_date
      // IS NULL OR kill_date > CURRENT_DATE`) — broader
      // than the partial predicate implies, so Postgres could never use that
      // index for them. A non-partial predicate is also the only option
      // here: `CURRENT_DATE` is STABLE, not IMMUTABLE, so it cannot appear
      // in an index predicate at all. 0167 (BS#2479) replaced it with this
      // plain, non-partial index — `card_id` alone, not composited with
      // `kill_date`, because plain is the minimal shape both consumers
      // demonstrably need, not because the composite measured worse: on a
      // synthetic fixture at this table's documented scale both shapes
      // answer both queries in well under a millisecond (0167's header has
      // the numbers and the fixture), while the composite is ~1.6x larger
      // and is maintained on every rotation write. `kill_date` is left as a
      // post-index-scan Filter on the small per-card row set (~310 active
      // of 21,566), which costs nothing measurable at this cardinality.
      cardIdIdx: index('rotation_card_id_full_idx').on(table.card_id),
      // BS#2080. Serves arm 2 of the `rotation_bin` fallback in
      // `FSEntryFieldsRaw` — the denormalized (artist, album) snapshot match
      // for library-unlinked rotation rows. The expression must stay
      // character-for-character identical to the one in the query or the
      // planner silently ignores the index and reverts to a seq scan.
      normArtistAlbumIdx: index('rotation_norm_artist_album_idx').on(
        sql`lower(trim(coalesce(${table.artist_name}, '')))`,
        sql`lower(trim(coalesce(${table.album_title}, '')))`
      ),
      movedFromRotationIdIdx: index('rotation_moved_from_rotation_id_idx').on(table.moved_from_rotation_id),
      // legacy_rotation_id is the surrogate key tubafrenzy assigns each
      // rotation row; one row per legacy_rotation_id by tubafrenzy's invariant.
      // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
      legacyRotationIdIdx: uniqueIndex('rotation_legacy_rotation_id_idx').on(table.legacy_rotation_id),
      // BS#1429 / migration 0101: writers must supply a positive Discogs
      // release id or NULL; the `0` sentinel (and any negative drift) is
      // rejected. Operator-rescue background and the 6-row remediation
      // live in the migration header.
      // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
      discogsReleaseIdNotSentinel: check(
        'rotation_discogs_release_id_not_sentinel',
        sql`${table.discogs_release_id} IS NULL OR ${table.discogs_release_id} > 0`
      ),
    };
  }
);

/**
 * The canonical active-rotation predicate — `kill_date IS NULL OR kill_date
 * > CURRENT_DATE`, the rule `getRotationFromDB`'s doc block states and every
 * deployed rotation read applies. Every consumer MUST use it, not the
 * narrower `kill_date IS NULL`: a future-dated kill is still rotating — the
 * search projections still emit its `rotation_bin` — so under the narrow
 * spelling its card would report `active_count: 0` and the card-delete
 * guard would unfile a record DJs are still routed to. A fresh fragment per
 * call so no two queries share one `SQL` instance.
 *
 * BS#2479 consolidated the hand-written spellings of this predicate onto
 * this one exported fragment; it lives here, next to `rotation` itself,
 * because consumers span both `apps/backend` (library.service.ts's card and
 * search reads, the rotation-tracks cache warmer) and this package
 * (`library-tiebreak.ts`), and package layering only lets both sides import
 * from here. The columns interpolate as unaliased `rotation` references, so
 * the fragment serves the query builder and any raw SQL whose FROM binds
 * `rotation` un-aliased; raw SQL that aliases the table cannot consume it
 * (see the allowlist in
 * `tests/unit/database/schema.rotation-active-predicate.test.ts`, which pins
 * every spelling tree-wide). `library_artist_view` below carries the one
 * deployed duplicate — frozen into the database by migration 0166's applied
 * DDL, documented at its leftJoin.
 *
 * The same issue replaced 0164's partial `rotation_card_id_idx` — whose
 * `kill_date IS NULL` predicate this broader filter can never use, since
 * Postgres requires the query's WHERE to imply the index predicate — with
 * the non-partial `rotation_card_id_full_idx` (migration 0167) this broader
 * filter CAN use.
 */
export const rotationActiveSql = (): SQL =>
  sql`(${rotation.kill_date} IS NULL OR ${rotation.kill_date} > CURRENT_DATE)`;

/**
 * The canonical KILLED predicate — the twin of `rotationActiveSql()` above,
 * and deliberately NOT its complement.
 *
 * A row whose `kill_date` is set but still in the future satisfies BOTH: the
 * music director schedules a kill ahead, and the release keeps rotating until
 * that date arrives. `active` and `killed` therefore overlap rather than
 * partition, which is why this is its own fragment and not `not(...)`.
 *
 * It exists for the same reason its sibling does. BS#2479 collapsed four
 * hand-rolled spellings of the active window into one fragment and built
 * `tests/unit/database/schema.rotation-active-predicate.test.ts` to keep it
 * that way — but the guard only ever watched the active half, so the killed
 * half was free to acquire a second spelling (a drizzle `isNotNull` helper
 * over this column, beside the `sql` template form) without anything
 * noticing. That test now counts builder-helper retypes of both twins.
 *
 * Note for future editors: that guard greps source text and its builder-helper
 * pattern has no comment immunity, so writing the helper-call form literally
 * in prose anywhere under `apps/`, `jobs/` or `shared/` trips it.
 */
export const rotationKilledSql = (): SQL => sql`${rotation.kill_date} IS NOT NULL`;

export type NewRotationCard = InferInsertModel<typeof rotation_cards>;
export type RotationCard = InferSelectModel<typeof rotation_cards>;
/**
 * BS#2471 (WXYC/dj-site#1480 Rotation Admin, backend PR B1). A rotation bin
 * physically subdivides into numbered, optionally-named cards. Card identity
 * is the stable `id`; `number` is display order. Contiguity semantics, in
 * two layers: through the API, `number` is contiguous 1..N within a bin —
 * that is the published contract (wxyc-shared `RotationCard.number`), kept
 * by the service layer (`addRotationCard` assigns max + 1 under a lock on
 * the bin's top card; `deleteRotationCardFromDB` refuses everything but the
 * top card, under the same lock). The DB itself enforces only
 * `(bin, number)` uniqueness, so gap rows remain REPRESENTABLE as storage —
 * a manual SQL write can create one — but they are a contract violation if
 * served, not a legal state. (Migration 0164's header still says "gaps and
 * renumbers are legal"; it predates the contract and is hash-frozen — the
 * correction lives in `migrations/PRECONDITION_NOTES.md`.) `rotation.card_id`
 * (below) shipped nullable and unbackfilled; backfilled by 0165 (#2477).
 */
export const rotation_cards = wxyc_schema.table(
  'rotation_cards',
  {
    id: serial('id').primaryKey(),
    bin: freqEnum('bin').notNull(),
    number: integer('number').notNull(),
    name: text('name'),
    // When the card's membership last changed, kept by the triggers on
    // `rotation` (see the migration that adds them). NULL until something
    // changes the card: no default and no backfill, since a migration-time
    // stamp would claim every card changed on deploy day.
    last_changed_at: timestamp('last_changed_at', { withTimezone: true }),
  },
  (table) => {
    return {
      binNumberIdx: uniqueIndex('rotation_cards_bin_number_idx').on(table.bin, table.number),
    };
  }
);

export type NewRotationUrl = InferInsertModel<typeof rotation_urls>;
export type RotationUrl = InferSelectModel<typeof rotation_urls>;
/**
 * BS#2471 (WXYC/dj-site#1480 Rotation Admin, backend PR B1). A rotation entry
 * can carry more than one URL (label page, Bandcamp, streaming), so this is a
 * child table rather than an array column — ordered by `position` and
 * independently queryable/deletable per row. Unique on
 * (rotation_id, position): one URL per slot, so `ORDER BY position` is
 * deterministic and a stale-read `max(position)+1` writer collides instead
 * of silently landing a duplicate slot.
 */
export const rotation_urls = wxyc_schema.table(
  'rotation_urls',
  {
    id: serial('id').primaryKey(),
    rotation_id: integer('rotation_id')
      .notNull()
      .references(() => rotation.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    position: integer('position').notNull(),
  },
  (table) => {
    return {
      // One URL per (rotation row, slot). Its leading column also does the
      // FK-lookup duty (Postgres doesn't auto-index FK columns): every read
      // of a rotation row's URLs filters on rotation_id, which a btree on
      // (rotation_id, position) serves — no separate rotation_id index.
      rotationIdPositionIdx: uniqueIndex('rotation_urls_rotation_id_position_idx').on(
        table.rotation_id,
        table.position
      ),
    };
  }
);

export type NewLibraryUrl = InferInsertModel<typeof library_urls>;
export type LibraryUrl = InferSelectModel<typeof library_urls>;
/**
 * The definitive streaming/reference links a music director enters for a
 * release, persisted on the RELEASE rather than a rotation stint — the
 * release-scoped successor to `rotation_urls`' display half. Keyed to
 * `library.id` so the links stay visible on the release detail regardless of
 * rotation state, and reconciled to LML's identity resolver on write so LML
 * stops re-guessing the same links.
 *
 * Same child-table shape as `rotation_urls` (ordered by `position`,
 * independently queryable), and the same replace-wholesale write discipline:
 * a write deletes the release's existing rows and re-inserts the new set
 * position-ordered. `rotation_urls` is untouched by this store — its
 * migration or retirement is a separate cleanup. Unique on
 * (library_id, position): one URL per slot, so `ORDER BY position` is
 * deterministic and a stale-read `max(position)+1` writer collides instead of
 * silently landing a duplicate slot; the index's leading column also does the
 * FK-lookup duty, so there is no separate library_id index.
 */
export const library_urls = wxyc_schema.table(
  'library_urls',
  {
    id: serial('id').primaryKey(),
    library_id: integer('library_id')
      .notNull()
      .references(() => library.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    position: integer('position').notNull(),
  },
  (table) => {
    return {
      libraryIdPositionIdx: uniqueIndex('library_urls_library_id_position_idx').on(table.library_id, table.position),
    };
  }
);

/**
 * Closed vocabulary for `flowsheet.linkage_source` (BS#3078). The column stays open `text` (no pg enum, no
 * migration), like `ComposerSource`; this union is the compile-time guard (pinned by
 * `linkage-source.type-test.ts`). Raw-SQL writers and the stamps builder's `--linkage-source` choices are checked by
 * `tests/unit/database/linkage-source-vocabulary.test.ts`.
 */
export const LINKAGE_SOURCES = [
  'etl_legacy_id',
  'dj_bin_pick',
  'lml_high_confidence',
  'human_review',
  'tubafrenzy_mirror',
  'direct_text_match',
  'discogs_local_bridge',
  'fuzzy_trigram_match',
] as const;
export type LinkageSource = (typeof LINKAGE_SOURCES)[number];

export type NewFSEntry = InferInsertModel<typeof flowsheet>;
export type FSEntry = InferSelectModel<typeof flowsheet>;
/**
 * SOURCE: dj-site via Backend. DJs write flowsheet entries from dj-site;
 * Backend-Service is the canonical authority (flipped from tubafrenzy in
 * Phase 3 of the tubafrenzy decommission — WXYC/wiki#88).
 * `jobs/flowsheet-etl/` is retained as one-shot code (see
 * jobs/flowsheet-etl/package.json), unregistered from the deploy's crontab
 * install, and refuses to run without an explicit opt-in — its upserts key on
 * `legacy_entry_id`/`legacy_show_id`, which the live mirror back-stamps onto
 * dj-site-originated rows, so an import now overwrites Backend-canonical data
 * with tubafrenzy's mirror copy. Its `album_id` linkage-repair tail pass, the
 * one part that was never a backwards write, survives as the scheduled
 * `jobs/legacy-linkage-resolve/`. Tubafrenzy
 * remains a SECONDARY writer until Phase 6a: the real-time webhook at
 * `/internal/flowsheet-webhook` is still live and still accepts entries
 * from the classic UI, and Backend still mirrors its own writes back out to
 * tubafrenzy MySQL while the PostHog `backend-mirror` flag is on. Shapes
 * this table carries — from the tubafrenzy-via-webhook/ETL era and from
 * those still-open paths — that Backend-canonical writes must accept:
 *
 *   - NULL `show_id`, `album_id`, `rotation_id` (entries that pre-date a
 *     show, talkset / message rows, or never-linked tracks).
 *   - NULL `track_title`, `album_title`, `artist_name`, `record_label`
 *     (talkset / breakpoint / message / dj_join / dj_leave entries — see
 *     `flowsheetEntryTypeEnum` for non-track shapes).
 *   - `play_order` is set independently by tubafrenzy (webhook path) and
 *     dj-site (live insert path). BOTH paths are still live, so the two can
 *     still produce overlapping values and the read layer reconciles. Do
 *     NOT add a per-show UNIQUE on `play_order` — see the 2026-05-01
 *     incident memo.
 *   - NULL metadata fields (`artwork_url`, `discogs_url`, `*_url`,
 *     `release_year`, `artist_bio`, `artist_wikipedia_url`,
 *     `metadata_attempt_at`) are valid before LML enrichment runs;
 *     `metadata_attempt_at` is specifically NULL on transient LML failures
 *     so the row stays retryable.
 *   - `legacy_entry_id` is unique per row when present, but a sizable
 *     residual of dj-site-originated rows have NULL `legacy_entry_id`;
 *     webhook-originated rows still arrive with it populated.
 *   - `linkage_source` and `linkage_confidence` are NULL until B-2 / B-3
 *     resolves a linkage; do not add NOT NULL.
 *
 * Constraints added here must accept the full shape above, or they will
 * block a Backend-canonical write, a webhook delivery, or the retained
 * one-shot ETL — which is still meant to run in the Phase 6a maintenance
 * window, so its shape tolerance is not yet dead weight. See
 * WXYC/Backend-Service#702 + the 2026-05-01 flowsheet/rotation incident.
 */
export const flowsheet = wxyc_schema.table(
  'flowsheet',
  {
    id: serial('id').primaryKey(),
    show_id: integer('show_id').references(() => shows.id, { onDelete: 'set null' }),
    album_id: integer('album_id').references(() => library.id, { onDelete: 'set null' }),
    rotation_id: integer('rotation_id').references(() => rotation.id, { onDelete: 'set null' }),
    // Overloaded across four orthogonal uses with different correctness
    // requirements (BS#908; use #4 added by BS#2119). Any new write site
    // must register in scripts/check-legacy-entry-id-writes.mjs ALLOWLIST
    // with a rationale:
    //   1. Webhook upsert target — apps/backend/routes/internal.route.ts
    //      uses `ON CONFLICT (legacy_entry_id) DO UPDATE` keyed on the
    //      tubafrenzy-assigned entry ID.
    //   2. Mirror loop-guard — RETIRED by BS#2403 with the outbound mirror
    //      itself. It read `legacy_entry_id != null` as a boolean meaning
    //      "this row came from tubafrenzy, do not mirror back" (avoiding an
    //      infinite ETL → mirror → webhook → ETL loop). Numbering below is
    //      left unchanged so the allowlist rationales still line up.
    //   3. ETL incremental sync key — jobs/flowsheet-etl/job.ts uses the
    //      same `ON CONFLICT (legacy_entry_id)` shape as #1.
    //   4. Insert-only historical backfill — jobs/flowsheet-april-gap-import
    //      (BS#2119) imports the closed BS#351 residue via
    //      `ON CONFLICT (legacy_entry_id) DO NOTHING`, never `DO UPDATE`.
    //      Every id it writes is a real tubafrenzy-assigned entry ID the
    //      discovery pass confirmed present upstream and absent in Backend,
    //      so use #2's loop-guard invariant holds for these rows exactly as
    //      it does for uses #1/#3.
    // A future change that populates legacy_entry_id to a placeholder for
    // non-tubafrenzy rows would silently break use #2; the CI check at
    // scripts/check-legacy-entry-id-writes.mjs is the guardrail.
    legacy_entry_id: integer('legacy_entry_id'),
    legacy_release_id: integer('legacy_release_id'),
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    entry_type: flowsheetEntryTypeEnum('entry_type').notNull().default('track'),
    track_title: varchar('track_title', { length: 128 }),
    // Discogs `release_track.position` (vinyl side or multi-disc prefix like
    // "A1", "B3", "1-12"). Written by the dj-site flowsheet picker (E6-6)
    // when a user selects a specific track off a release; NULL for legacy
    // rows, tubafrenzy mirror rows, and free-text entries. Wire shape decided
    // in WXYC/wxyc-shared#111 / #134 — TEXT because Discogs positions are
    // free-form strings, not integers. Projected onto V2 reads by
    // `transformToV2`.
    track_position: text('track_position'),
    album_title: varchar('album_title', { length: 128 }),
    artist_name: varchar('artist_name', { length: 128 }),
    record_label: varchar('record_label', { length: 128 }),
    label_id: integer('label_id').references(() => labels.id),
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    play_order: integer('play_order').notNull(),
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    request_flag: boolean('request_flag').default(false).notNull(),
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    segue: boolean('segue').default(false).notNull(),
    message: varchar('message', { length: 250 }),
    // Who a `spotlight` row names (BS#3458): both set on spotlight rows, both NULL on every other type.
    spotlight_role: spotlightRoleEnum('spotlight_role'),
    spotlight_name: varchar('spotlight_name', { length: 128 }),
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    add_time: timestamp('add_time', { withTimezone: true }).defaultNow().notNull(),
    // Exact top-of-hour a breakpoint marks (tubafrenzy RADIO_HOUR), distinct from
    // add_time — the row's logging instant, ~1 min before the hour. Nullable: only
    // breakpoint rows populate it, and NULL until backfilled. Serialized onto V2
    // breakpoint entries so clients render the hour-marker label from the real hour
    // instead of flooring add_time across the boundary (#1448 / #1449).
    radio_hour: timestamp('radio_hour', { withTimezone: true }),
    // BS#902 (Epic F / F1). Per-row mutation timestamp. Bumped by the
    // BEFORE INSERT OR UPDATE trigger (`bump_flowsheet_updated_at`,
    // migration 0084), so every write — including the enrichment-worker
    // UPDATE that BS#628 reported never surfaced to a polling iOS client
    // — refreshes the row's stamp. The conditional-GET middleware
    // (`apps/backend/middleware/conditionalGet.ts`) does NOT read from
    // this column; it reads from the single-row `flowsheet_watermark`
    // sibling table, which the AFTER STATEMENT trigger advances on every
    // mutation including DELETE. A `MAX(updated_at)` read would retreat
    // when the row holding the peak is DELETEd and would cause polling
    // clients to 304 against a stale baseline — the sibling-table shape
    // sidesteps that. This column exists for future row-level callers
    // (ETag derivation, per-row staleness queries); the
    // `flowsheet_updated_at_idx` DESC index supports any such future
    // MAX/range scan.
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    // Metadata (fetched from LML on insert, stored inline)
    artwork_url: varchar('artwork_url', { length: 512 }),
    discogs_url: varchar('discogs_url', { length: 512 }),
    release_year: smallint('release_year'),
    spotify_url: varchar('spotify_url', { length: 512 }),
    apple_music_url: varchar('apple_music_url', { length: 512 }),
    youtube_music_url: varchar('youtube_music_url', { length: 512 }),
    bandcamp_url: varchar('bandcamp_url', { length: 512 }),
    soundcloud_url: varchar('soundcloud_url', { length: 512 }),
    artist_bio: text('artist_bio'),
    artist_wikipedia_url: varchar('artist_wikipedia_url', { length: 512 }),
    // Resolved DJ name denormalized from shows/auth_user at insert time
    // (step 5b). Backfilled by migration 0053; populated on write by the
    // ETL job and the live insert controller from step 5b.2 onward.
    dj_name: text('dj_name'),
    // Linkage audit (B-1.4). Records how `album_id` was resolved on this
    // row so we can audit match quality, undo a class of bad matches if a
    // heuristic regresses, and weight differently in ranking. Setting
    // these on new linkages is handled in B-2.1 / B-2.2 / B-3.1; this
    // migration only adds the columns nullable. Source values are
    // enum-like text, typed by `LinkageSource` (no pg enum, no migration).
    linkage_source: text('linkage_source').$type<LinkageSource>(),
    linkage_confidence: real('linkage_confidence'),
    linked_at: timestamp('linked_at', { withTimezone: true }),
    // BMI composer for this playcut, written by apps/enrichment-worker
    // (enrich.ts finalizeRow) from DiscogsMatchResult.writer_credits, with
    // artist-as-proxy fallback. NULL until enrichment runs (and on non-track
    // rows, which never enter the enrichment lifecycle). composer_source is
    // enum-like text — like linkage_source above, kept text (not a pg enum)
    // so adding a future source (e.g. musicbrainz_work, LML#699) needs no
    // enum migration. Values: 'discogs_track' | 'discogs_release' | 'artist_proxy'.
    composer: text('composer'),
    composer_source: text('composer_source'),
    // B-0.5 marker: timestamp set when the legacy_release_id → library.id
    // resolver ran for this row and could not link. Lets B-2.2's LML
    // backfill find the broken-FK residual alongside the rows that never
    // had a legacy_release_id at all. NULL means "either already linked,
    // or the FK resolver hasn't run yet". See migration 0063 +
    // jobs/broken-fk-recovery for the population pass.
    legacy_link_attempted_at: timestamp('legacy_link_attempted_at', { withTimezone: true }),
    // #639 marker: timestamp set when LML metadata fetch responded for this
    // row (success-with-match OR success-no-match). NULL has three causes,
    // all valid targets for the historical drain (#638) and the recurring
    // drift-repair sweep (#639 Phase 2):
    //   1. Row pre-dates this marker (every flowsheet row before 0069).
    //   2. Row was inserted between 0069's apply and the runtime stamp's
    //      deploy (the small race window during the same release).
    //   3. LML threw on the attempt — `.catch` in enrichment.service.ts
    //      logs to Sentry under subsystem='metadata' and leaves the column
    //      NULL precisely so the row stays retryable.
    // Lets both jobs target exactly the rows that still need an attempt,
    // without confusing tried-and-no-match for tried-and-LML-failed.
    // Stamped by `enrichment.service.ts` and #638's job.
    metadata_attempt_at: timestamp('metadata_attempt_at', { withTimezone: true }),
    // Explicit enrichment lifecycle (BS#891). See `metadataStatusEnum` above
    // for state semantics. Default `'pending'` covers every new row and every
    // pre-#891 historical row (the migration adds the column with this
    // constant default, which is a metadata-only ALTER on PG11+).
    //
    // The implicit state derived from {metadata_attempt_at, artwork_url,
    // discogs_url} is what every previous-PR consumer reads. This column
    // becomes the single source of truth once Epic C C2 (consumer) and C6
    // (cron) ship; `metadata_attempt_at` is kept as a historical marker but
    // is no longer used for control flow.
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    metadata_status: metadataStatusEnum('metadata_status').notNull().default('pending'),
    // Claim timestamp set by Epic C C2's consumer when flipping a row from
    // `pending` to `enriching`. NULL otherwise. C6's recovery sweep reads
    // this to decide which `enriching` rows have gone stale:
    //   UPDATE flowsheet SET metadata_status='pending', enriching_since=NULL
    //   WHERE metadata_status='enriching' AND enriching_since < now() - interval '60 seconds';
    // The `flowsheet_metadata_status_enriching_stale_idx` partial covers
    // that query.
    enriching_since: timestamp('enriching_since', { withTimezone: true }),
    // BS#2176: retry marker for `jobs/flowsheet-no-match-recheck`, the
    // recurring cause-agnostic re-ask sweep over `enriched_no_match` rows.
    // Deliberately a NEW column rather than reusing `metadata_attempt_at`
    // above — that column's NULL-vs-stamped split is a load-bearing
    // writer discriminator depended on by BS#1011 / BS#895 (the live CDC
    // worker leaves it NULL on no-match rows, only the backfill stamps
    // it), and the C6 gap-recovery sweep's candidate predicate reads it.
    // Overloading it would break that discriminator for every future
    // no-match row this sweep re-attempts.
    //
    // Stamped whenever the sweep receives a definitive response for the
    // row (a fresh no-match, or a trust-gate rejection) — same shared
    // shape as the other attempt-at markers in `docs/migrations.md`
    // ("Attempt-at markers"): left NULL on a transient LML error so the
    // row stays immediately retryable, stamped on every other outcome so
    // a permanent miss backs off behind `FLOWSHEET_NO_MATCH_RECHECK_TTL_DAYS`
    // instead of being re-asked every run. A row that resolves to a real
    // match leaves this column behind entirely — `metadata_status` moving
    // off `enriched_no_match` is what drops it out of the sweep's
    // candidate set, so no further write to this column is needed once
    // that happens.
    no_match_recheck_attempted_at: timestamp('no_match_recheck_attempted_at', { withTimezone: true }),
    // BS#2606: durable evidence of the LML response that produced a terminal
    // `enriched_no_match` write. Populated on the no-match arms only (both
    // linked and unlinked) of `apps/enrichment-worker/enrich.ts#finalizeRow`
    // — see `buildNoMatchEvidence` there for the payload shape and the
    // `trust_gate` classification. THREE things make this NULL, and the third
    // is not a historical artifact: "row predates this column", "row is not
    // (currently or ever) `enriched_no_match`", and — ongoing — "the row was
    // made `enriched_no_match` by a writer that does not populate this
    // column". `jobs/flowsheet-metadata-backfill`, the hourly C6 gap-recovery
    // sweep, is exactly that writer: it writes the terminal status and never
    // this column (nothing under `jobs/` references `no_match_evidence` at
    // all), so it mints NULL-evidence rows that POSTDATE migration 0173 every
    // hour. Do not read a NULL as "old row" — check which writer produced it.
    // What is here is the LANDING verdict, not necessarily the current one:
    // never cleared on a later transition to `enriched_match`, so a rechecked
    // row keeps the record of the earlier wrong verdict; `metadata_status` is
    // what disambiguates current state, and the payload's own `at` compared
    // against `no_match_recheck_attempted_at` is what says whether a later
    // re-ask has happened since. Per-playcut, not album-keyed
    // (BS#1499 precedent) — two DJs typing the same album differently can
    // get different verdicts, so this rides the flowsheet row, never
    // `album_metadata`.
    no_match_evidence: jsonb('no_match_evidence'),
    // STORED GENERATED tsvector covering the searchable text fields with
    // weight bands (artist=A, track+dj=B, album=C, label=D). Managed by
    // migration 0054 (which extended the original 0052 expression to include
    // dj_name); declared here so drizzle-kit drift detection treats it as
    // present rather than proposing to add it.
    search_doc: tsvector('search_doc').generatedAlwaysAs(
      sql`setweight(to_tsvector('simple', coalesce("artist_name", '')), 'A') || setweight(to_tsvector('simple', coalesce("track_title", '')), 'B') || setweight(to_tsvector('simple', coalesce("dj_name", '')), 'B') || setweight(to_tsvector('simple', coalesce("album_title", '')), 'C') || setweight(to_tsvector('simple', coalesce("record_label", '')), 'D')`
    ),
  },
  (table) => [
    // Added NOT VALID by migration 0203 and validated out of band (BS#3478), so the live constraint is unvalidated.
    check(
      'flowsheet_spotlight_columns_check',
      sql`CASE WHEN ${table.entry_type}::text = 'spotlight' THEN ${table.spotlight_role} IS NOT NULL AND ${table.spotlight_name} IS NOT NULL ELSE ${table.spotlight_role} IS NULL AND ${table.spotlight_name} IS NULL END`
    ),
    // legacy_entry_id is the surrogate key tubafrenzy assigns each entry;
    // unique per row when present (NULL allowed for dj-site-originated rows
    // before the webhook round-trip).
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    uniqueIndex('flowsheet_legacy_entry_id_idx').on(table.legacy_entry_id),
    index('flowsheet_legacy_release_id_idx').on(table.legacy_release_id),
    index('flowsheet_artist_name_trgm_idx').using('gin', sql`${table.artist_name} gin_trgm_ops`),
    index('flowsheet_track_title_trgm_idx').using('gin', sql`${table.track_title} gin_trgm_ops`),
    index('flowsheet_album_title_trgm_idx').using('gin', sql`${table.album_title} gin_trgm_ops`),
    index('flowsheet_record_label_trgm_idx').using('gin', sql`${table.record_label} gin_trgm_ops`),
    // `flowsheet_dj_name_trgm_idx` removed in migration 0083 (#1060) as unused
    // (idx_scan=0 in prod over months of writes + 14 autovacuum cycles). See
    // parent epic #1058 for the broader write-amplification context.
    //
    // Nothing replaced it, and `flowsheet_search_doc_idx` below does NOT stand
    // in for it: the search_doc tsvector includes dj_name, but a GIN tsvector
    // index answers `@@`, not a pattern or equality predicate on the
    // underlying text. So `dj_name` is unindexed, and every dj-name search
    // predicate is a parallel seq scan of the whole heap (prod EXPLAIN
    // 2026-09-08: cost ~230,971 for both `=` and ILIKE) that exceeds the 5s
    // statement_timeout and 500s. BS#2400 owns that; this comment previously
    // claimed the tsvector index served it, which is what let it go unnoticed.
    index('flowsheet_track_add_time_idx')
      .on(sql`${table.add_time} DESC`)
      .where(sql`${table.entry_type} = 'track'`),
    // BS#2062. Unpartitioned ASC companion to the partial index above, for the
    // public `GET /flowsheet/range?start=&end=` window read (the successor to
    // tubafrenzy's `/playlists/dailyEntries`, which dies at the turndown).
    //
    // That endpoint returns EVERY entry type in the window — the show_start /
    // show_end markers and breakpoints are what let a consumer segment a day
    // into shows — so `flowsheet_track_add_time_idx` cannot serve it: its
    // `entry_type = 'track'` predicate is not implied by a bare `add_time`
    // range, and the planner falls back to a full heap scan of the ~1.7 GB
    // table (see 0139's measurement of that same heap). On a public,
    // unauthenticated route against prod's db.t3.micro that is a table scan
    // per request, and it would exceed the 5s DB_STATEMENT_TIMEOUT_MS outright.
    //
    // ASC, not DESC: the endpoint's contract orders the window ascending
    // (api.yaml `/flowsheet/range`), the opposite of the recency-first reads
    // the DESC partial index serves.
    //
    // Single-column, deliberately. A composite `(add_time, id)` would also
    // satisfy the contract's `id` tie-break from the index and skip the sort
    // entirely, but it measured 78 MB against this one's 56 MB on a 2.6M-row
    // stand-in, and the sort it avoids is an Incremental Sort over groups of
    // rows sharing a timestamp — 0.86ms vs 0.33ms for a full 8-day window.
    // The 8-day ceiling in the contract is what makes that trade safe: it
    // bounds the sorted set to ~3k rows, so the cheaper index wins on a table
    // whose index bloat is a tracked concern (epic #1058).
    //
    // Second consumer, BS#2132: `fetchRecentRows` (playlist-proxy.service.ts)
    // also orders `desc(add_time), desc(id)`, serving `GET
    // /playlists/recentEntries`. Different bound than the range read above —
    // LIMIT 200, no WHERE clause at all — so the single-column-vs-composite
    // trade-off has to be re-weighed against this workload too, not just the
    // 8-day range one. Re-validated against prod on 2026-08-13 at that LIMIT:
    // `Index Scan Backward` on this index plus an `Incremental Sort` of 7
    // full-sort groups / 29 kB, 0.9 ms warm — single-column still wins here.
    // A future change to this index's shape should check both consumers.
    index('flowsheet_add_time_idx').on(table.add_time),
    index('flowsheet_search_doc_idx').using('gin', sql`${table.search_doc}`),
    // BS#1012 (Epic D / D5). Functional partial index that supports the
    // post-D5 playlist-proxy artwork lookup. Same expression as
    // `flowsheet_artwork_lookup_idx` above, but the WHERE predicate switches
    // from `artwork_url IS NOT NULL` to `album_id IS NOT NULL` so the
    // partial set survives D4's drop of `flowsheet.artwork_url`.
    //
    // The new query path JOINs `album_metadata` on `flowsheet.album_id` and
    // reads `album_metadata.artwork_url`; an INNER JOIN to a PK column drops
    // `album_id IS NULL` rows naturally, so the partial predicate matches the
    // planner's effective filter and the index fires.
    //
    // Free-form (`album_id IS NULL`) rows are excluded from this index — they
    // can't carry album-keyed artwork. That mirrors D4's accepted free-form
    // tradeoff: inline artwork for unlinked entries disappears with D4 and is
    // not re-introduced here.
    index('flowsheet_album_link_lookup_idx')
      .on(sql`(lower(trim(${table.artist_name})) || '-' || lower(trim(coalesce(${table.album_title}, ''))))`)
      .where(sql`${table.album_id} IS NOT NULL`),
    // FK columns aren't auto-indexed by Postgres. Without this, the
    // /flowsheet `?shows_limit=N` listing endpoint sequentially scans the
    // 2.6M-row table on every dj-site poll. See migration 0068 + issue #511.
    index('flowsheet_show_id_idx').on(table.show_id),
    // BS#2569 — at most one hourly breakpoint per (show, hour).
    //
    // `radio_hour` is the server-stamped top-of-hour marker a breakpoint
    // announces. Two breakpoints claiming the same hour of the same show are
    // never meaningful: the flowsheet renders both, and the mobile clients'
    // hour windows (`computeHourMs`, playlist-proxy.service.ts) key on the
    // value, so a duplicate pins the same window twice.
    //
    // They arose from a concurrent-fill race, not from historical residue.
    // `fillMissingHourlyBreakpoints` re-derives its watermark per request, so
    // a *stale* watermark is impossible — but two POST /flowsheet requests on
    // one show can both read the last breakpoint before either has inserted,
    // and both then generate the same hour. Measured on prod: ~1-2% of fills,
    // ~3/month, one observed pair 706 ms apart. The 25 groups that had
    // accumulated were remediated 2026-09-23 before this index was built.
    //
    // Writer coverage is NOT uniform — see the migration header for the full
    // audit. `fillMissingHourlyBreakpoints` tolerates the violation
    // (a269b724: ON CONFLICT DO NOTHING, counting what RETURNING hands back),
    // and that one mattered most because it runs on every POST /flowsheet.
    // But the manual DJ breakpoint path does not: `addEntry` stamps
    // `nearestStationHour(now)` and calls `addTrack`, a plain insert, and the
    // fill FLOORS where `nearestStationHour` ROUNDS — so a 2:05 PM track and a
    // 2:20 PM Breakpoint press both land on 2:00 PM and the second 500s.
    // The tubafrenzy webhook catches this index but keys its post-conflict
    // refresh on `legacy_entry_id`, so a cross-row collision drops the
    // delivery at 200; the two ETL jobs use targeted conflict clauses and
    // don't catch it at all. Follow-up work, not resolved here.
    //
    // The eslint suppression below is the #702 source-tagged acknowledgement.
    // It is NOT the vacuous "upstream can't reach these rows" argument:
    // tubafrenzy has its own RADIO_HOUR column (FLOWSHEET_ENTRY_PROD tuple[9])
    // and 1607 of the 1726 indexed rows carry a `legacy_entry_id`. The
    // constraint is confirmed compatible on the stronger ground that one
    // station-ID break per hour is the upstream's semantics too — unlike
    // migration 0071, which constrained (album_id, rotation_bin) on a table
    // where the MD legitimately re-adds a pair and had to be reverted by 0072.
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    uniqueIndex('flowsheet_show_radio_hour_breakpoint_idx')
      .on(table.show_id, table.radio_hour)
      .where(sql`${table.entry_type} = 'breakpoint' AND ${table.radio_hour} IS NOT NULL`),
    // Composite B-tree on (show_id, play_order DESC) covering the per-show
    // `nextPlayOrder()` MAX lookup that POST /flowsheet/ runs on every track
    // and talkset insert. The original migration 0073 shipped a single-column
    // DESC index on `play_order` to back the then-global MAX query; #693 then
    // scoped `nextPlayOrder` to `WHERE show_id = ?`, leaving the single-column
    // index misaligned (the planner can either backward-scan the global DESC
    // index and filter by show_id, or bitmap-scan `flowsheet_show_id_idx` and
    // aggregate — neither is the O(1) leaf-page lookup the original migration
    // promised). The composite makes the per-show MAX a true O(1) lookup:
    // each show's rows form a contiguous run in the index, with DESC ordering
    // putting the per-show max at the run's leading edge. Same shape also
    // accelerated the legacy mirror's announcement-entry lookup (removed by
    // BS#2403) and still serves `getEntriesByShow`
    // (`WHERE show_id IN (...) ORDER BY play_order DESC`). Built CONCURRENTLY
    // out-of-band on prod first; the migration is a no-op against the prod DB
    // via `IF NOT EXISTS`. The prior single-column index is dropped in the
    // same migration (BS#1133); the only non-per-show MAX(play_order) caller
    // is `jobs/flowsheet-etl/job.ts:resetSequences()`, a one-shot post-bulk-
    // load sequence reset that is not performance-sensitive.
    index('flowsheet_show_id_play_order_idx').on(table.show_id, sql`${table.play_order} DESC`),
    // BS#902 (Epic F / F1). DESC B-tree on `updated_at` supports any
    // per-row staleness query that filters on `updated_at` (e.g. partial
    // ETag derivation downstream). The conditional-GET middleware itself
    // reads from `flowsheet_watermark` (single-row sibling table) so DELETE
    // can't move the watermark backward — see migration 0084's comment
    // block for the trigger fan-out. The DESC ordering makes `MAX()` an
    // O(1) leaf-page peek for any caller that prefers the row-level view.
    index('flowsheet_updated_at_idx').on(sql`${table.updated_at} DESC`),
    // BS#891 / BS#895 (Epic C C6). Partial B-tree on (id) covering the
    // `metadata_status = 'pending'` slice — the cron's sweep predicate as of
    // the C6 retune. Replaced the `flowsheet_metadata_attempt_pending_idx` /
    // `_covering_idx` pair (migrations 0070 / 0074, dropped by 0132 in the
    // same PR that flipped the cron predicate — see 0132's comment header)
    // which covered `metadata_attempt_at IS NULL`, the pre-BS#891 implicit
    // marker. Same predicate shape as 0070: filter on the three clauses the
    // cron query carries (entry_type, artist_name, the lifecycle column
    // itself).
    //
    // Built CONCURRENTLY out-of-band on prod first via:
    //   CREATE INDEX CONCURRENTLY flowsheet_metadata_status_pending_idx
    //     ON wxyc_schema.flowsheet (id)
    //     WHERE entry_type = 'track' AND artist_name IS NOT NULL
    //       AND metadata_status = 'pending';
    // Migration SQL carries IF NOT EXISTS so the apply is a no-op against
    // the prod DB where the index is already present.
    index('flowsheet_metadata_status_pending_idx')
      .on(table.id)
      .where(
        sql`${table.entry_type} = 'track' AND ${table.artist_name} IS NOT NULL AND ${table.metadata_status} = 'pending'`
      ),
    // BS#891. Partial B-tree on `enriching_since` covering the stale-claim
    // recovery sweep that Epic C C6 (#895) will run. Keyed on
    // `enriching_since` (not id) so the sweep can range-scan the slice
    // older than the TTL directly:
    //   UPDATE ... SET metadata_status='pending', enriching_since=NULL
    //   WHERE metadata_status='enriching' AND enriching_since < now() - interval '60s';
    // No artist_name / entry_type guard — `enriching` is only reachable from
    // `pending`, which the writer already gates on entry_type='track' AND
    // artist_name IS NOT NULL. Keeping the partial predicate minimal lets
    // the planner reach it from any future caller variant.
    index('flowsheet_metadata_status_enriching_stale_idx')
      .on(table.enriching_since)
      .where(sql`${table.metadata_status} = 'enriching'`),
    // BS#2032 (migration 0139), widening BS#1022's `flowsheet_album_id_enriched_idx`
    // (migration 0080). Partial B-tree on (album_id) over every linked row.
    //
    // 0080 predicated on `album_id IS NOT NULL AND metadata_attempt_at IS NOT NULL`
    // to serve album-metadata-backfill's `verifyComplete`
    // (jobs/album-metadata-backfill/job.ts), which counts `count(DISTINCT album_id)
    // FROM flowsheet WHERE album_id IS NOT NULL AND metadata_attempt_at IS NOT NULL`.
    // Without an index there the planner falls back to a 2.6M-row heap walk and
    // trips the 5s `DB_STATEMENT_TIMEOUT_MS`. That consumer is still served: its
    // WHERE clause implies this wider predicate, so the planner uses this index
    // and rechecks `metadata_attempt_at` against the heap.
    //
    // Dropping the second conjunct is what lets a bare `album_id = <id>` equality
    // use the index at all — `= <const>` implies `IS NOT NULL`, but says nothing
    // about `metadata_attempt_at`, so 0080's narrower predicate could not be
    // proven to hold and the planner seq-scanned the ~1.7 GB heap instead.
    //
    // `metadata_attempt_at` is a KEY column, not dropped, and that is load-bearing.
    // Widening the predicate alone would have taken `verifyComplete` off its
    // Index Only Scan: with the column absent from the index, the surviving
    // `metadata_attempt_at IS NOT NULL` filter needs the heap, and at ~46%
    // selectivity (1.2M of 2.6M rows) the planner picks a Seq Scan — precisely the
    // 2.6M-row heap walk 0080 exists to prevent. Carrying the column keeps every
    // referenced column in the index, so that query stays index-only while a bare
    // `album_id = <id>` uses the leading key.
    //
    // The swap is close to free. Measured on prod 2026-08-07: 1,204,095 rows have
    // `album_id IS NOT NULL`, of which 1,198,233 also have `metadata_attempt_at
    // IS NOT NULL` — a delta of 5,862 entries (0.5%). Freshly built, the composite
    // came out at 10 MB against the 12 MB it replaces, because 0080's index had
    // accumulated bloat. (0080's own "~50-100k entries" estimate was low by ~12x;
    // it has always been ~1.2M entries.) Index count stays flat, which matters
    // because flowsheet's index bloat is an open concern under BS#1058.
    //
    // Built CONCURRENTLY out-of-band on prod first, under a new name so both can
    // coexist during the changeover; the migration then carries `IF NOT EXISTS` on
    // the create and `IF EXISTS` on the drop, per the docs/migrations.md
    // `if-not-exists-index` pattern. Predicate carries no `entry_type='track'`
    // guard — non-track entries always have `album_id IS NULL`, so it restricts to
    // track rows on its own.
    index('flowsheet_album_id_linked_idx')
      .on(table.album_id, table.metadata_attempt_at)
      .where(sql`${table.album_id} IS NOT NULL`),
    // BS#895 (Epic C C6 / epic #1810 W4). Partial B-tree on `rotation_id`
    // covering the W4 self-heal candidate query: rotation-linked rows stuck
    // at `metadata_status = 'enriched_no_match'`. `jobs/flowsheet-metadata-backfill`
    // joins FROM the small `rotation` table (a few hundred active rows)
    // INTO this index to find its already-blank flowsheet rows, rather than
    // seq-scanning the multi-million-row table — `rotation_id` is an FK
    // column and Postgres never auto-indexes those (see
    // `flowsheet_show_id_idx` above for the same story on `show_id`).
    // `rotation_id IS NOT NULL` keeps the index limited to linked rows —
    // the overwhelming majority of `flowsheet` never sets it. Expected size:
    // low hundreds of entries (epic #1810's 2026-07-25 audit counted 100
    // rotation-linked `enriched_no_match` rows already carrying an unused
    // `rotation.discogs_release_id`, plus 308 lacking one); grows slowly
    // with rotation traffic.
    //
    // Built CONCURRENTLY out-of-band on prod first via:
    //   CREATE INDEX CONCURRENTLY flowsheet_rotation_no_match_idx
    //     ON wxyc_schema.flowsheet (rotation_id)
    //     WHERE metadata_status = 'enriched_no_match' AND rotation_id IS NOT NULL;
    // Migration SQL carries IF NOT EXISTS so the apply is a no-op against
    // the prod DB where the index is already present.
    index('flowsheet_rotation_no_match_idx')
      .on(table.rotation_id)
      .where(sql`${table.metadata_status} = 'enriched_no_match' AND ${table.rotation_id} IS NOT NULL`),
    // BS#2112. The GENERAL partial index on `rotation_id`. Its sibling above
    // is the only other index touching this column and it does NOT serve an
    // unqualified `rotation_id` predicate: a lookup keyed on `rotation_id`
    // alone does not imply `metadata_status = 'enriched_no_match'`, so the
    // planner cannot use the partial index and falls back to a Seq Scan of the
    // ~2.6M-row / ~1.7 GB heap — past the 5 s `DB_STATEMENT_TIMEOUT_MS`.
    //
    // One consumer makes that a correctness problem rather than a slow page:
    // the `ON DELETE SET NULL` RI action on `flowsheet.rotation_id`
    // (migration 0097) does its own lookup per cascaded `rotation` row — an
    // unindexed scan each, because Postgres never auto-indexes the
    // referencing side of an FK. `DELETE /library/:id` (`deleteAlbumFromDB`)
    // cascades a release's `rotation` rows away while holding `FOR UPDATE` on
    // the release's `library` row and on all of those `rotation` rows, so a
    // statement timeout in that RI lookup aborts the delete AND blocks live
    // flowsheet writers for the duration.
    //
    // There was a second consumer when the index was built, and it was the
    // one named first: that endpoint's transitive play-count guard, which ran
    // the unqualified `rotation_id` predicate directly. BS#2565 deleted that
    // query along with the 409 refusal it fed. That does NOT leave the index
    // unjustified — removing the refusal made the RI consumer above strictly
    // HOTTER, because every delete now runs the cascade where before a release
    // carrying plays was refused outright.
    //
    // `rotation_id IS NOT NULL` keeps this to linked rows only — the
    // overwhelming majority of `flowsheet` never sets the column — so it is a
    // small index despite the table's size, and it strictly contains the
    // no-match index's entry set. The narrower sibling is kept anyway: it is
    // an order of magnitude smaller (low hundreds of entries vs. tens of
    // thousands) and the W4 self-heal query is on a cron path where its
    // selectivity is worth the second index.
    //
    // Built CONCURRENTLY out-of-band on prod BEFORE the deploy that applies
    // migration 0148, via:
    //   CREATE INDEX CONCURRENTLY IF NOT EXISTS flowsheet_rotation_id_idx
    //     ON wxyc_schema.flowsheet (rotation_id)
    //     WHERE rotation_id IS NOT NULL;
    // Migration SQL carries `IF NOT EXISTS` and is NOT `CONCURRENTLY` —
    // Drizzle wraps each migration in a transaction and `CREATE INDEX
    // CONCURRENTLY cannot run inside a transaction block` — so the apply is a
    // no-op against a prod DB where the index is already present, and a fresh
    // dev/CI database picks it up on first migrate. Skipping the out-of-band
    // build means the migration takes an AccessExclusiveLock on `flowsheet`
    // for the duration of the build, which pauses every live flowsheet write.
    index('flowsheet_rotation_id_idx')
      .on(table.rotation_id)
      .where(sql`${table.rotation_id} IS NOT NULL`),
    // BS#3694. Serves the `/labels/{id}` count, rename (`UPDATE ... WHERE
    // label_id = $1`) and delete guard, plus the FK check on `DELETE FROM labels`.
    // Without it each is a sequential scan of the ~2.6M-row table and hits the 5 s
    // statement timeout. Partial because most flowsheet rows carry no resolved
    // label. Built CONCURRENTLY on prod ahead of migration 0206; see that
    // migration's header for the statement.
    index('flowsheet_label_id_idx')
      .on(table.label_id)
      .where(sql`${table.label_id} IS NOT NULL`),
    // BS#2176, re-keyed by BS#2218 (migration 0153). Partial B-tree scoped to
    // the exact cohort `jobs/flowsheet-no-match-recheck` scans: terminal
    // no-match track rows with a real artist name. Same shape as
    // `flowsheet_metadata_status_pending_idx` above (a partial predicate
    // matching the sweep's own WHERE).
    //
    // The second key is `id` DESC, not ASC. BS#2218 flipped the sweep's
    // tiebreak to newest-first (`ORDER BY no_match_recheck_attempted_at ASC
    // NULLS FIRST, id DESC`) because oldest-first stranded 2026 playcuts
    // 132,460 rows deep. A B-tree can only supply a mixed-direction order if
    // it was built with those directions, so the original BS#2176 index
    // (`id` ASC) could no longer serve it: measured on prod 2026-08-18, the
    // planner fell back to scanning all 137,278 matching rows and top-N
    // heapsorting them — 41,326 ms and ~743 MB of heap I/O, against 76 ms
    // and 200 rows scanned under the old ordering. This index restores the
    // walk-the-index-directly plan.
    //
    // `NULLS FIRST` on the leading key is load-bearing for the same reason a
    // direction is load-bearing on the second: a plain `ASC` B-tree defaults
    // to `NULLS LAST` and cannot serve a `NULLS FIRST` query (BS#2179 review
    // MEDIUM 4). The query still visits the heap for
    // `artist_name`/`album_title`/`track_title`/`album_id`, which this index
    // does not cover — this is a no-sort scan, not an index-only scan.
    //
    // Replaces (does not accompany) the BS#2176 `flowsheet_no_match_recheck_idx`,
    // whose only distinguishing capability was the `id` ASC sort order that
    // BS#2218 removed the last consumer of. Same partial predicate, so any
    // predicate-only planner use is served identically. Built and swapped
    // CONCURRENTLY out-of-band on prod BEFORE the deploy — see migration 0153
    // for the exact two-step runbook and why the migration itself cannot use
    // the CONCURRENTLY form.
    index('flowsheet_no_match_recheck_id_desc_idx')
      .on(table.no_match_recheck_attempted_at.asc().nullsFirst(), table.id.desc().nullsFirst())
      .where(
        sql`${table.metadata_status} = 'enriched_no_match' AND ${table.entry_type} = 'track' AND ${table.artist_name} IS NOT NULL`
      ),
  ]
);

// Manual review queue for gray-zone LML matches (B-3.1, issue #501). The
// B-2.2 backfill enqueues a row per flowsheet entry whose LML lookup hit a
// fallback (right-artist, possibly-wrong-album). The CLI in
// `scripts/review-linkage.ts` drains this queue interactively. See
// migration 0066 for column rationale.
export type NewFlowsheetLinkageReview = InferInsertModel<typeof flowsheet_linkage_review>;
export type FlowsheetLinkageReview = InferSelectModel<typeof flowsheet_linkage_review>;
export const flowsheet_linkage_review = wxyc_schema.table(
  'flowsheet_linkage_review',
  {
    id: serial('id').primaryKey(),
    flowsheet_id: integer('flowsheet_id')
      .references(() => flowsheet.id, { onDelete: 'cascade' })
      .notNull()
      .unique(),
    candidate_library_ids: integer('candidate_library_ids').array().notNull(),
    candidate_confidences: real('candidate_confidences').array().notNull(),
    suggested_action: text('suggested_action').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    reviewed_at: timestamp('reviewed_at', { withTimezone: true }),
    reviewed_decision: text('reviewed_decision'),
  },
  (table) => [
    index('flowsheet_linkage_review_unreviewed_idx')
      .on(table.created_at)
      .where(sql`${table.reviewed_at} IS NULL`),
  ]
);

export type NewAlbumMetadata = InferInsertModel<typeof album_metadata>;
export type AlbumMetadata = InferSelectModel<typeof album_metadata>;
/**
 * Epic D / BS#897 — per-album extract of the 10 metadata columns currently
 * inlined on `flowsheet`. The flowsheet write path keeps writing those 10
 * columns; the V2 read path projects `COALESCE(album_metadata.col,
 * flowsheet.col)` so writers and readers cut over independently. D2
 * backfills historical rows; D3 reroutes the enrichment write path to
 * upsert here keyed by `album_id`; D4 drops the inline columns after ≥1
 * month of stabilization. See WXYC/Backend-Service#878 (epic), #897 (this
 * child), and the original framing in #532.
 *
 * `album_id` is the PK and the FK to `library.id`. Free-form flowsheet
 * entries (`album_id IS NULL`) don't reach this table — their metadata
 * stays inline on `flowsheet` until linkage resolves.
 */
/**
 * BS#902 (Epic F / F1). Single-row sibling watermark table that any
 * INSERT/UPDATE/DELETE on `flowsheet` advances via the
 * `touch_flowsheet_watermark` AFTER STATEMENT trigger (migration 0084).
 *
 * The conditional-GET middleware (`apps/backend/middleware/conditionalGet.ts`)
 * reads `last_modified_at` from this table on every poll. We can't reuse
 * `MAX(flowsheet.updated_at)` alone because DELETE on the row currently
 * holding the MAX would make the watermark *retreat* — a polling iOS
 * client's prior If-Modified-Since would 304 against the older surviving
 * MAX and miss the deletion. This sibling row only ever moves forward
 * (always `now()` on any mutation).
 *
 * The `id boolean PRIMARY KEY DEFAULT true` + `CHECK (id = true)` shape
 * is the standard singleton-row pattern: only one row can ever exist
 * (the seed inserted at migration apply time), so reads never need a
 * predicate beyond the implicit "the row".
 */
export const flowsheet_watermark = wxyc_schema.table(
  'flowsheet_watermark',
  {
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    id: boolean('id').primaryKey().notNull().default(true),
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    last_modified_at: timestamp('last_modified_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (_table) => [
    // Singleton-row guard ships in migration 0084 (BS#902 / BS#628) but was
    // missing from the Drizzle table model, leaving the snapshot/schema diff
    // perpetually "out of sync". Adding the model here lets drizzle:generate
    // produce clean diffs for downstream PRs (BS#1029 surfaced this). The
    // raw `"id" = true` form (no schema/table qualification) matches 0084's
    // snapshot byte-for-byte so no DROP/ADD pair is generated.
    check('flowsheet_watermark_singleton', sql.raw(`"id" = true`)),
  ]
);

/**
 * BS#1467 (Epic F pattern, applied to the catalog). Single-row sibling
 * watermark table that any INSERT/UPDATE/DELETE/TRUNCATE on `library` advances
 * via the `touch_library_watermark` AFTER STATEMENT trigger (migration 0104).
 * It is the conditional-GET freshness source for the catalog bulk-export
 * endpoint (#1466 child 2).
 *
 * Mirrors `flowsheet_watermark` structurally, with one deliberate divergence
 * in the trigger (not visible here — see migration 0104): the library trigger
 * advances with a plain `GREATEST(now(), last_modified_at)`, dropping 0084's
 * `+ interval '1 second'` floor. The catalog's primary writer is the
 * `jobs/library-etl/` daily sync, which runs its entire per-row loop inside a
 * single transaction; Postgres `now()` is `transaction_timestamp()` (frozen at
 * transaction start), so a `+1s` floor would push the watermark N seconds into
 * the future under a bulk write — the drift-forward half of #1106. A
 * once-daily ETL feeding a once-daily poller doesn't need 0084's same-second
 * disambiguation, so the monotonic-but-not-forced form is correct here.
 *
 * A DB trigger (not an app-level watermark) is mandatory because the ETL
 * writes straight to Postgres, bypassing the BS service layer entirely — an
 * app-level `updateLastModified()` would silently miss every ETL write (the
 * #1106 bypass failure mode).
 *
 * The `id boolean PRIMARY KEY DEFAULT true` + `CHECK (id = true)` shape is the
 * standard singleton-row pattern: only one row can ever exist (the seed
 * inserted at migration apply time), so reads never need a predicate beyond
 * the implicit "the row".
 */
export const library_watermark = wxyc_schema.table(
  'library_watermark',
  {
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    id: boolean('id').primaryKey().notNull().default(true),
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    last_modified_at: timestamp('last_modified_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (_table) => [
    // Singleton-row guard ships in migration 0104. The raw `"id" = true` form
    // (no schema/table qualification) matches 0104's snapshot byte-for-byte so
    // drizzle:generate doesn't emit a spurious DROP/ADD pair (the BS#1029 trap).
    check('library_watermark_singleton', sql.raw(`"id" = true`)),
  ]
);

/**
 * Station-wide rotation thresholds (one row, set by the music directors): how many days a record may sit in each
 * rotation bin before it is flagged for replacement, and how many days a rotation card may go unchanged before it is
 * flagged stale. Same singleton shape as `library_watermark`.
 */
export const rotation_thresholds = wxyc_schema.table(
  'rotation_thresholds',
  {
    id: boolean('id').primaryKey().notNull().default(true),
    window_days_h: integer('window_days_h').notNull().default(60),
    window_days_m: integer('window_days_m').notNull().default(60),
    window_days_l: integer('window_days_l').notNull().default(60),
    window_days_s: integer('window_days_s').notNull().default(60),
    card_stale_days: integer('card_stale_days').notNull().default(30),
  },
  (_table) => [
    check('rotation_thresholds_singleton', sql.raw(`"id" = true`)),
    check(
      'rotation_thresholds_days_positive',
      sql.raw(
        `"window_days_h" >= 1 AND "window_days_m" >= 1 AND "window_days_l" >= 1 AND "window_days_s" >= 1 AND "card_stale_days" >= 1`
      )
    ),
  ]
);

/**
 * Deleted-release denylist (BS#2112). One row per `library.legacy_release_id`
 * hard-deleted through `DELETE /library/:id`, written inside the delete's own
 * transaction.
 *
 * This exists because the delete is otherwise **not durable**.
 * `jobs/library-etl`'s `package.json` now declares `job-type: one-shot`
 * (`cd8f058e`, wiki#89 Phase 3.5), so a fresh deploy no longer re-registers
 * its crontab entry. That commit's own message is explicit that it did not
 * remove any half-hourly crontab line already installed on a host. The `# wxyc_library-etl` crontab line was removed by hand on 2026-09-17 (wiki#89 chain step 3), and a read-only check of the production host on 2026-10-07 found no library-etl, flowsheet-etl or rotation-etl line in the ec2-user or root crontab; a cron line would run its install-time image, which the BS#2581 guard does not cover. This table does not depend on that either way (see "Un-deleting" below for why). The job stays invocable
 * by hand regardless, and the upstream `LIBRARY_RELEASE` row a librarian
 * deleted in Backend still exists in tubafrenzy's MySQL. Whenever a run
 * re-selects that row — scheduled or by hand — it finds no `library` row
 * carrying its `legacy_release_id` and takes the INSERT branch of
 * `ON CONFLICT (legacy_release_id) DO UPDATE`, resurrecting the release
 * under a NEW `library.id` — stripped of the `rotation` (binning history,
 * `kill_date`, LML-resolved `discogs_release_id`), `album_metadata`,
 * `reviews` and `album_critic_reviews` rows that CASCADE-destroyed against
 * the old id and are not re-imported. `legacy_release_id` is 99.88%
 * populated, so effectively the whole catalog is resurrection-eligible —
 * UNLESS this table lists it, which is exactly what stops the INSERT branch
 * above: `loadDeleteDenylist` / `isDeniedAtWriteTime` /
 * `reconcileDenylistedInserts` in `job.ts` consult this table three times
 * and skip a denylisted release on every run.
 *
 * **The trigger is an upstream edit or a full re-sync, not the clock.**
 * `fetchLegacyReleases` filters `WHERE lr.TIME_LAST_MODIFIED > <last run>`
 * and a Backend-side delete never touches tubafrenzy, so a release nobody
 * edits upstream is not re-selected by the next run, nor by any number of
 * them, whether or not a run happens on a schedule. What re-selects it is a
 * librarian saving that release in `/wxycdb` (which bumps
 * `TIME_LAST_MODIFIED` — a routine thing to do to a release someone just
 * asked to have removed), or the documented full-resync recipe, which drops
 * the delta filter entirely. So the exposure is open-ended rather than tied
 * to any particular run cadence: the release does not come back on a timer,
 * it comes back the first time anything touches it upstream (or a run is
 * forced) AND this table's row for it has been cleared. Do not read the
 * ETL's schedule as a deadline in either direction.
 *
 * **This table has exactly ONE consumer: `jobs/library-etl`'s import loop**,
 * which skips any upstream release whose id is listed here. It is
 * deliberately NOT a `library.deleted_at` soft-delete column — that shape
 * was rejected on read-path fan-out (32 non-test files touch `library`,
 * including `GET /library/catalog`, whose conditional GET `304`s past any
 * server-side filter and would strand the tombstoned release on already-
 * cloned DJ devices). **No read path filters on this table, and none should
 * start.**
 *
 * The whole table is loaded on every ETL run with no predicate, so it also
 * holds under the documented full-resync recipe (`DELETE FROM cronjob_runs
 * WHERE job_name = 'library-etl' OR job_name LIKE 'library-etl:%'`), which drops the delta filter and would
 * otherwise return every deleted release in a single pass.
 *
 * `library_id` records the `library.id` the row carried at delete time and is
 * informational only — it deliberately carries **no FK**, since the row it
 * names is deleted in the same transaction.
 *
 * **Un-deleting.** Clearing this table's row is necessary but NOT
 * sufficient, and it would be a mistake to read the `job-type: one-shot`
 * flip above as having made it sufficient — that flip stops a fresh DEPLOY
 * from re-registering the crontab entry, it says nothing about whether a
 * previously-installed half-hourly crontab line is still firing. The `# wxyc_library-etl` crontab line was removed by hand on 2026-09-17 (wiki#89 chain step 3), and a read-only check of the production host on 2026-10-07 found no library-etl, flowsheet-etl or rotation-etl line in the ec2-user or root crontab; a cron line would run its install-time image, which the BS#2581 guard does not cover. The job stays invocable by hand (see its README). So the operative fact
 * is the one that was always true: the ETL only re-selects releases whose
 * upstream `TIME_LAST_MODIFIED` is newer than its `cronjob_runs` watermark,
 * and a Backend-side delete leaves that timestamp exactly where it was —
 * older than every subsequent watermark — so a release whose row here is
 * simply removed is not reliably re-selected on its own. The release has to
 * be pushed back into the candidate set too:
 *
 * ```sql
 * DELETE FROM wxyc_schema.library_delete_denylist WHERE legacy_release_id = <id>;
 * ```
 *
 * **Do not hand-roll a restore. `POST /library/deleted/:batchId/restore` is
 * the supported path** (BS#2585) and it does the whole job in one transaction:
 * it replays the deleted `library` row under ITS ORIGINAL `library.id` — not a
 * fresh one — then every captured dependent, then deletes this denylist row
 * itself. Because the parent id is preserved, the captured children's FKs are
 * still valid and need no rewriting.
 *
 * The manual recipe that used to live here described a genuinely different
 * world and is gone rather than amended: it restored under a NEW `library.id`,
 * required each child to be re-inserted by hand against that new id, and got
 * the release re-selected by forcing a full `library-etl` re-sync — which, as
 * that job's README warns, REVERTS every dj-site catalog edit made since the
 * Phase 3.5 freeze, across the whole catalog. Paying a catalog-wide revert to
 * recover one card is no longer a trade anyone has to make, so leaving the
 * recipe readable was the dangerous option.
 *
 * Two things the endpoint deliberately does not do. It does not re-link
 * `flowsheet` plays: the delete blanks `flowsheet.album_id` (and
 * `flowsheet.rotation_id` via the rotation cascade) on every play of the
 * release, `flowsheet` is not captured, and the restore leaves those NULL — so
 * those plays stay unlinked, except tubafrenzy-era plays carrying a
 * matching `legacy_release_id`, which `jobs/legacy-linkage-resolve` re-links
 * (the endpoint itself never does). And it does not recreate the five
 * dependents the capture excludes by design (`album_metadata`,
 * `library_identity`, `library_identity_source`,
 * `uncovered_release_search_markers`, `album_review_submissions`).
 *
 * The snapshot row holds the deleted `library` row itself
 * (`captured -> 'entity'`), which is what makes a restore possible for a
 * release Backend minted rather than imported: there is no upstream row to
 * re-select for those at all.
 *
 * **Who deleted it.** `deleted_by_*` records the authenticated subject at
 * delete time — this is the most destructive operation in the service and
 * `catalog:write` is held by two roles, so "what and when" without "who"
 * leaves incident response unable to tell a legitimate deletion from an
 * abusive one. All three columns are nullable: a delete performed under
 * `AUTH_BYPASS`, or by a token whose payload carried no `id`, records what it
 * has and NULLs the rest rather than refusing. They are audit columns and
 * nothing reads them programmatically — `jobs/library-etl` looks only at
 * `legacy_release_id`.
 */
export type NewLibraryDeleteDenylist = InferInsertModel<typeof library_delete_denylist>;
export type LibraryDeleteDenylist = InferSelectModel<typeof library_delete_denylist>;
export const library_delete_denylist = wxyc_schema.table('library_delete_denylist', {
  legacy_release_id: integer('legacy_release_id').primaryKey().notNull(),
  library_id: integer('library_id').notNull(),
  deleted_at: timestamp('deleted_at', { withTimezone: true }).defaultNow().notNull(),
  /** better-auth user id (`req.auth.id`) of the librarian who issued the delete. */
  deleted_by_user_id: text('deleted_by_user_id'),
  /** Email claim from the same token, kept so the row stays legible after a user row is removed. */
  deleted_by_email: text('deleted_by_email'),
  /** Normalized `WXYCRole` at delete time — which of the two `catalog:write` roles acted. */
  deleted_by_role: text('deleted_by_role'),
});

export type NewCatalogDeleteSnapshot = InferInsertModel<typeof catalog_delete_snapshot>;
export type CatalogDeleteSnapshot = InferSelectModel<typeof catalog_delete_snapshot>;
/**
 * Before-state capture for a catalog delete (BS#2560 / F1), written in the
 * SAME transaction as the delete it protects — a failed insert here rolls
 * the delete back. Corrects the two things tubafrenzy's
 * `AuditLibraryReleaseListener` got wrong: it fired after the fact (a
 * `CHANGE_LOG` write that could fail independently of the delete it was
 * supposed to protect, and was wrapped in a catch that logged and
 * swallowed), and it covered releases only — no listener ever existed for
 * artists, which is exactly why artist deletion was the unrecoverable one.
 *
 * `entity_kind` + `entity_id` name the deleted parent row — `'library'` /
 * `library.id` for the release path this ships with, `'artist'` /
 * `artists.id` for the artist delete, which is wired onto the same
 * `captureCatalogDeleteSnapshot` helper. No FK on `entity_id`: the row it
 * names is gone by the time this table is read, same reasoning as
 * `library_delete_denylist.library_id` above.
 *
 * **`captured` shape.** Two namespaces, not one flat map:
 *
 * ```json
 * {
 *   "entity":   { "table": "library", "row": { "id": 42, "album_title": "…", … } },
 *   "children": { "bins": [ … ], "reviews": [ … ], … }
 * }
 * ```
 *
 * `entity.row` is the DELETED PARENT ROW itself, every non-generated column of
 * it (generated columns like `library.search_doc` are recomputed by Postgres on
 * re-insert, so storing one would be permanent waste). `entity.table` names
 * which table it came from, because `entity_kind` is the queryable label and
 * does not always equal the table name (`'artist'` / `artists`).
 * `children` maps child table name -> every row that referenced the deleted
 * parent, read inside the same transaction before the delete runs. The
 * envelope is what keeps the two from colliding: no child table name can ever
 * shadow the parent's key.
 *
 * Capturing the parent is not redundant with re-importing it.
 * `jobs/library-etl` refreshes only `LEGACY_SOURCED_LIBRARY_COLUMNS`, so
 * `label`, `label_id`, `discogs_unavailable`, `discogs_unavailable_note` and
 * every LML-resolved column were never recoverable from upstream — and since
 * the wiki#89 Phase 3.5 freeze there is no upstream row at all for a release
 * Backend minted itself, which is every release filed through the new classic
 * UI. For those the documented ETL restore path cannot work, and this is the
 * only record of what the release said.
 *
 * Captures the irreplaceable children only — the ones a person typed
 * and nothing recomputes: `compilation_track_artist`, `library_urls`,
 * `reviews`, `review_prints` and `fcc_notes` (both through `album_id`, both
 * `ON DELETE CASCADE`; filing stamps each with the release, WXYC/Backend-Service#2803
 * and #2862), `intake_items` (through `album_id`, below), `album_critic_reviews`,
 * `bins`, `rotation`, `artist_library_crossreference`, and the depth-2
 * children `rotation_urls` and `review_revisions` (their own FKs point at
 * `rotation.id` and `reviews.id`, not `library.id`;
 * `captureCatalogDeleteSnapshot`'s `via` shape resolves each as one
 * correlated subquery riding along with its parent's capture).
 *
 * This is meant to be the FULL `library.id` dependent list, re-derived from
 * the deployed schema rather than asserted, and it is what a reviewer reads
 * to decide whether some newly-added FK is already accounted for — so a new
 * one belongs in one of the four buckets below even when it needs no new
 * capture. Every dependent resolves to exactly one:
 *   - Captured: the ones above.
 *   - Excluded as DERIVED, re-obtained after a restore rather than stored
 *     forever: `album_metadata` (re-enriched from LML), `library_identity` +
 *     `library_identity_source` (re-resolved), and
 *     `uncovered_release_search_markers` (a marker, not data). Retention
 *     here is PERMANENT — there is deliberately no prune job — which is
 *     exactly why storing derived data would be a standing waste rather than
 *     a one-time one.
 *   - Excluded because the row SURVIVES the delete AND capturing it would
 *     breach a PII barrier: `album_review_submissions`. Two independent
 *     reasons, either sufficient. (1) Its `album_id` is
 *     `onDelete: 'set null'` precisely "so a library deletion can't take the
 *     submission with it" (see that table's own docstring), so the row is
 *     still there, unlinked, after this delete commits — a capture would
 *     duplicate a live row, not preserve a destroyed one. (2)
 *     `captureCatalogDeleteSnapshot` reads each child with an UNPROJECTED
 *     `tx.select()`, so capturing it would copy `reviewer_raw` and
 *     `social_consent_raw` — real names collected under a form promise that
 *     "your name will not be shared" — into this permanently-retained,
 *     never-pruned `captured` column. Nothing reads `social_consent_raw`;
 *     `reviewer_raw` has three readers (the role-gated `GET /album-reviews`,
 *     the ETL's writer, and `jobs/album-reviews-import`, BS#3132), and ADR
 *     0011 requires any other reader to carry the same exclusion. The
 *     import copies the name into an imported review's `reviews.author` and
 *     its revision 1's `review_revisions.edited_by`, and those two columns
 *     ARE captured with the release like any review's: the snapshot holds a
 *     form reviewer's name for a release whose reviews were imported, as a
 *     station-only name of the same class as an in-app review's typed
 *     author (docs/pii.md). What stays out is this table, whose capture
 *     would be a second, unprojected copy of the archive row, with
 *     `social_consent_raw`. Do not "fix" this with a projection — reason (1)
 *     means there is nothing to restore.
 *   - Excluded because the delete REFUSES outright rather than ever reaching
 *     it: `flowsheet` (the 409 flowsheet-plays guard).
 *   - `digital_asset` + `digital_asset_file` are BOTH, split on status. Its FK
 *     has no `onDelete` at all, so the delete must refuse or destroy the row.
 *     A LIVE asset (any status but `'rejected'`) is audio-archive metadata
 *     nobody can casually re-enter, so the delete refuses with 409
 *     (`has_digital_assets`). A `'rejected'` asset is CAPTURED — together with
 *     its `digital_asset_file` rows, a second depth-2 `via` child, so the
 *     `object_key`s of the objects its cascade orphans stay on record — and
 *     then deleted through, because nothing in the service can clear such a
 *     row and refusing on it would leave the release permanently undeletable
 *     over evidence the station already rejected. See
 *     `NON_BLOCKING_DIGITAL_ASSET_STATUS` in `library.service.ts`, and
 *     `jobs/library-call-number-dedup/merge.ts`, which already deletes through
 *     this table on a merge for the same recoverability reason.
 *   - `intake_items` references `library.id` twice, with different rules.
 *     `album_id` is `onDelete: 'cascade'` (an item is meaningless without the
 *     release it was filed as) and is CAPTURED by the release delete, through
 *     `album_id` (WXYC/Backend-Service#2801). `cited_album_id` is
 *     `onDelete: 'set null'`: the item survives the delete unlinked, and a
 *     restore does not re-link it, so it stays NULL. A citing item whose
 *     `accepted_review_id` is one of the release's reviews is given its own
 *     copy of that review before the delete (`copyCitedCoverReviews`,
 *     WXYC/Backend-Service#2875), so the delete does not null its
 *     `accepted_review_id`; the copy is a row of a surviving item, so it is
 *     not in this snapshot.
 * `library_identity_history`, `album_popularity.representative_library_id` and
 * `flowsheet_linkage_review.candidate_library_ids` are the THREE FK-LESS
 * pointers at `library.id` (a new FK-less pointer is a fifth thing worth
 * checking for, alongside the four buckets above), and each sits outside those
 * buckets for a different reason. None is captured here. `library_identity_history` is
 * deliberately left DANGLING after a delete: it is a supersedure audit log
 * that has to outlive the row it describes — see `deleteAlbumFromDB`'s
 * docstring. `album_popularity.representative_library_id` is NULLed
 * explicitly, in the same transaction as the delete (`library.service.ts`'s
 * `deleteAlbumFromDB`, the `album_popularity` update ahead of the `DELETE
 * FROM library`), rather than left dangling — it is a display join target
 * (a canonical pressing) recomputed by `album-popularity-refresh.service.ts`
 * on its own cadence, so the NULL is a transient gap the next refresh
 * closes, not data this table needs to hold.
 *
 * `flowsheet_linkage_review.candidate_library_ids` is the one this census
 * MISSED until the BS#2560 review, and it is the one with an unhandled
 * consequence rather than a reasoned exemption. It is an `integer[]` of
 * candidate `library.id`s on the gray-zone LML match queue that
 * `scripts/review-linkage.ts` drains interactively; a delete leaves a dead id
 * inside that array, so a reviewer is later offered a candidate that resolves
 * to nothing. Two things make it invisible to the guards above: the array is
 * not an FK, so no RI action fires and no orphan scan over `library.id` finds
 * it; and the row hangs off `flowsheet_id`, not `album_id`, so the play-count
 * refusal STRUCTURALLY cannot catch it — an unreviewed queue row exists
 * precisely because its entry is NOT linked to a library row yet, which is the
 * state where all three play counts read zero. Nothing repairs this today; it
 * is recorded here rather than fixed because repairing it means either
 * rewriting the array mid-delete or refusing on an unreviewed queue row, and
 * neither belongs in BS#2560.
 *
 * `batch_id` groups every snapshot row written by one delete request — the
 * legacy `ChangeLogEntry.batchId` field, carried forward. Every writer today
 * captures exactly one entity per batch: the release delete captures one
 * release, and the artist delete refuses on any release the artist holds, so
 * it captures the artist alone. The column is one-to-many because a delete
 * that did cascade across entities would have to group them, not because one
 * does.
 *
 * **Known tradeoff, recorded rather than silently accepted (BS#2560
 * review):** `bins` rows are copied whole, including `dj_id` — an FK to
 * `user.id` with `onDelete: 'cascade'` on the LIVE `bins` table, so deleting
 * a DJ's account today removes their bin rows with it. The copy inside
 * `captured` carries the same `dj_id` in a plain jsonb column with no FK to
 * anything, so that account-deletion cascade cannot reach it — a DJ's
 * account can be gone while their handle and bin notes remain readable in a
 * `catalog_delete_snapshot` row forever (no prune job). `reviews.author`
 * behaves the same way, as does `review_revisions.edited_by`: both are Mixed
 * names (`docs/pii.md`) copied into the permanent snapshot. This is deliberately NOT addressed by redacting
 * `dj_id`/`author` from the capture: doing so would defeat the reason
 * `bins`/`reviews` are captured at all (recoverability), for a PII-in-a-
 * permanent-JSON-column concern that also has no redaction/purge mechanism
 * designed for it yet. Tracked as follow-up work rather than fixed in BS#2560.
 */
export const catalog_delete_snapshot = wxyc_schema.table(
  'catalog_delete_snapshot',
  {
    id: serial('id').primaryKey(),
    batch_id: uuid('batch_id').notNull(),
    entity_kind: text('entity_kind').notNull(),
    entity_id: integer('entity_id').notNull(),
    captured: jsonb('captured').notNull(),
    captured_at: timestamp('captured_at', { withTimezone: true }).defaultNow().notNull(),
    /** better-auth user id (`req.auth.id`) of the librarian who issued the delete. */
    actor_user_id: text('actor_user_id'),
    /** Email claim from the same token, kept so the row stays legible after a user row is removed. */
    actor_email: text('actor_email'),
    /** Normalized `WXYCRole` at delete time. */
    actor_role: text('actor_role'),
  },
  (table) => [index('catalog_delete_snapshot_entity_idx').on(table.entity_kind, table.entity_id)]
);

export const album_metadata = wxyc_schema.table('album_metadata', {
  // `.notNull()` is redundant with `.primaryKey()` at the SQL level (PK
  // implies NOT NULL), but Drizzle's `InferInsertModel` type derivation
  // only marks the column required when `.notNull()` is explicit — without
  // it, D3's writer (#899) could omit `album_id` and the TypeScript
  // compiler would silently accept it.
  album_id: integer('album_id')
    .primaryKey()
    .notNull()
    .references(() => library.id, { onDelete: 'cascade' }),
  artwork_url: varchar('artwork_url', { length: 512 }),
  discogs_url: varchar('discogs_url', { length: 512 }),
  release_year: smallint('release_year'),
  spotify_url: varchar('spotify_url', { length: 512 }),
  apple_music_url: varchar('apple_music_url', { length: 512 }),
  youtube_music_url: varchar('youtube_music_url', { length: 512 }),
  bandcamp_url: varchar('bandcamp_url', { length: 512 }),
  soundcloud_url: varchar('soundcloud_url', { length: 512 }),
  artist_bio: text('artist_bio'),
  artist_wikipedia_url: varchar('artist_wikipedia_url', { length: 512 }),
  // LML-only enrichment fields (BS#1336). These ride on the top-1
  // `DiscogsMatchResult` only when the originating lookup sets `extended:
  // true`; the enrichment-worker now forces it (handler.ts). Cold
  // `/proxy/metadata/album` fallthrough already wired these into the
  // response; persisting them here lets the BS#1331 cache-first path emit
  // the same artist+release subtree on a hit instead of shedding it.
  // `discogs_artist_id` is the external Discogs artist id (not an FK to
  // `artists`); the artist sub-panel on dj-site / iOS V1 gates on it.
  // `bio_tokens` is the persisted name for LML's `profile_tokens` (iOS's
  // `bioTokens`). `tracklist` / `bio_tokens` stay untyped jsonb here
  // (matching the existing `raw_data` column) and are typed at the read
  // boundary in `album-metadata-lookup.service.ts`.
  discogs_artist_id: integer('discogs_artist_id'),
  label: varchar('label', { length: 255 }),
  full_release_date: varchar('full_release_date', { length: 32 }),
  genres: text('genres').array(),
  styles: text('styles').array(),
  tracklist: jsonb('tracklist'),
  artist_image_url: varchar('artist_image_url', { length: 512 }),
  bio_tokens: jsonb('bio_tokens'),
  // BS#1915 (bounded self-heal of unresolved streaming links, consuming
  // LML#1053's per-service verdict). A `*_url` column alone can't
  // distinguish "checked, genuinely absent" from "couldn't check, transient"
  // — both leave it NULL. These three carry LML's disambiguating verdict per
  // service. TEXT with a documented vocabulary rather than a pgEnum (the
  // 0109 lesson: enum-value additions cost their own migration) — mirrors
  // the `source`-style columns elsewhere in this file (e.g.
  // `album_review_submissions.source`, `concerts.headlining_discogs_artist_id_source`).
  // Values: 'verified' (URL present, terminal) | 'absent' (consulted, no
  // match, terminal — negative-cached, never re-asked, preserving #1747's
  // amplifier fix) | 'unresolved' (couldn't check — transient, re-ask
  // eligible while under the attempt cap). NULL = never consulted (LML's
  // key-omission convention, mirrored here) and must NOT be treated as
  // `absent` — `apps/enrichment-worker/precheck.ts` only re-asks a service
  // currently `unresolved`, never a NULL or `absent` one.
  spotify_status: text('spotify_status'),
  apple_music_status: text('apple_music_status'),
  bandcamp_status: text('bandcamp_status'),
  // Shared per-album re-ask attempt counter — NOT per-service. A single LML
  // re-ask resolves all three services' verdicts in one call, so the bound
  // is naturally per-album, not per-(album, service). Incremented only on a
  // genuine re-ask (an UPSERT against an EXISTING row via
  // `apps/enrichment-worker/enrich.ts`'s `onConflictDoUpdate`); a fresh
  // album's first-ever write leaves this at its DEFAULT 0. Gated at
  // `STREAMING_REASK_ATTEMPT_CAP` (`enrich.ts`, default 3) so a
  // persistently-unresolved field eventually stops being re-probed — the
  // "no unbounded re-ask loop" half of the #1747 amplifier guard.
  streaming_reask_attempts: integer('streaming_reask_attempts').notNull().default(0),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Backups for the album_metadata re-ask (BS#3137 decision 7, BS#3139). The re-ask job overwrites values in three
 * tables (`album_metadata`, the catalog cover `library.artwork_url`, and inline columns on linked `flowsheet` plays)
 * and writes one row here per overwritten row, in the same statement as the write. Its `--restore <run_id>` mode reads
 * them back and restores only rows nothing has changed since.
 *
 * - `target_table`: which table `row_id` belongs to. `restore` is a per-album marker the restore mode writes
 *   (`row_id` = `album_id`).
 * - `row_id`: `album_metadata.album_id`, `library.id` or `flowsheet.id`. No foreign key on purpose: a backup must
 *   outlive a delete of the row it saved.
 * - `album_id`: the album the write was for.
 * - `before_image`: the values before the write. For `album_metadata`, all 13 release- and artist-group columns; for
 *   `library` and `flowsheet`, the overwritten columns only.
 * - `after_image`: the same columns as written. The restore's "changed since" guard.
 * - `provenance`: reason, verdict, tier, legacy_release_id, pin_release_id, pin_source, pin_export_sha256,
 *   prior_release_id, new_release_id.
 * - `written_at`: `NOW()` of the writing transaction, so an `album_metadata` row's `written_at` equals the row's new
 *   `updated_at`.
 *
 * Permanent until the owner signs off the run report and sets a retention window; dropping it is a later migration.
 */
export type NewAlbumMetadataReaskBackup = InferInsertModel<typeof album_metadata_reask_backup>;
export type AlbumMetadataReaskBackup = InferSelectModel<typeof album_metadata_reask_backup>;
export const album_metadata_reask_backup = wxyc_schema.table(
  'album_metadata_reask_backup',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    run_id: text('run_id').notNull(),
    target_table: text('target_table').notNull(),
    row_id: integer('row_id').notNull(),
    album_id: integer('album_id').notNull(),
    before_image: jsonb('before_image').notNull(),
    after_image: jsonb('after_image').notNull(),
    provenance: jsonb('provenance').notNull(),
    written_at: timestamp('written_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    index('album_metadata_reask_backup_run_target_idx').on(table.run_id, table.target_table),
    index('album_metadata_reask_backup_album_id_idx').on(table.album_id),
    check(
      'album_metadata_reask_backup_target_table_ck',
      sql`${table.target_table} IN ('album_metadata', 'library', 'flowsheet', 'restore')`
    ),
  ]
);

/**
 * One row per music-director change to a release's Discogs link through the release picker
 * (`PUT /library/:id/discogs-release`, BS#3790; table from BS#3792). There is no other catalog audit table
 * (`account_audit_event` covers `/auth` only).
 *
 * Slim on purpose: ids, a timestamp and the replaced pin's short source string, so its CDC payload stays far below
 * `pg_notify`'s 8,000-byte limit (a larger row goes to `cdc_oversized` and no handler runs, `docs/cdc.md`). An INSERT
 * here is the signal every Backend instance clears its lookup caches on; the CDC trigger fires on INSERT only, since
 * the rows are append-only. Writers that would overwrite the MD's `album_metadata` are to skip albums with a row here
 * (the guards land with the picker endpoint, BS#3794).
 *
 * `album_id` (`library.id`) and `actor_user_id` (`auth_user.id`) carry no foreign key, so the record outlives a
 * delete of the release or the user. The three release ids are positive or NULL, never Discogs' 0 sentinel (CHECKs).
 * `old_discogs_release_id` is NULL when the release had no Discogs link before;
 * the `replaced_pin_*` pair is NULL when LML held no pin for it (decision 2: a manual pin may replace a catalog-import
 * pin, and the replaced one is kept here).
 */
export type NewLibraryDiscogsReleaseChange = InferInsertModel<typeof library_discogs_release_change>;
export type LibraryDiscogsReleaseChange = InferSelectModel<typeof library_discogs_release_change>;
export const library_discogs_release_change = wxyc_schema.table(
  'library_discogs_release_change',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    album_id: integer('album_id').notNull(),
    actor_user_id: text('actor_user_id').notNull(),
    changed_at: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
    old_discogs_release_id: integer('old_discogs_release_id'),
    new_discogs_release_id: integer('new_discogs_release_id').notNull(),
    replaced_pin_discogs_release_id: integer('replaced_pin_discogs_release_id'),
    replaced_pin_source: text('replaced_pin_source'),
  },
  (table) => [
    index('library_discogs_release_change_album_id_idx').on(table.album_id),
    check('library_discogs_release_change_new_release_id_ck', sql`${table.new_discogs_release_id} > 0`),
    check(
      'library_discogs_release_change_old_release_id_ck',
      sql`${table.old_discogs_release_id} IS NULL OR ${table.old_discogs_release_id} > 0`
    ),
    check(
      'library_discogs_release_change_replaced_pin_release_id_ck',
      sql`${table.replaced_pin_discogs_release_id} IS NULL OR ${table.replaced_pin_discogs_release_id} > 0`
    ),
  ]
);

/**
 * The before image of the `album_metadata` row a `library_discogs_release_change` overwrote (BS#3792), so a change
 * can be undone by hand: every column the picker rewrites, `tracklist` and `bio_tokens` included. Modelled on
 * `album_metadata_reask_backup`.
 *
 * A separate table, with no CDC trigger, because the image is too large for `pg_notify`. Keyed by the change row and
 * deleted with it. A change to a release with no `album_metadata` row has no before row.
 */
export type NewLibraryDiscogsReleaseChangeBefore = InferInsertModel<typeof library_discogs_release_change_before>;
export type LibraryDiscogsReleaseChangeBefore = InferSelectModel<typeof library_discogs_release_change_before>;
export const library_discogs_release_change_before = wxyc_schema.table('library_discogs_release_change_before', {
  change_id: bigint('change_id', { mode: 'number' })
    .primaryKey()
    .references(() => library_discogs_release_change.id, { onDelete: 'cascade' }),
  before_image: jsonb('before_image').notNull(),
});

/**
 * Artist-level metadata cache, keyed by external Discogs artist id (BS#1624).
 *
 * The artist analog of `album_metadata`: a home for per-artist enrichment
 * that isn't tied to any one album/release. Seeded here with the Discogs
 * `genres`/`styles` taxonomy that the On Tour feature projects onto
 * `Concert.genres` (`GET /concerts`) — the same taxonomy #1336 persisted on
 * `album_metadata` for albums, but resolved for the artist as a whole (LML
 * majority-take across the artist's releases, LML#781).
 *
 * Key: `discogs_artist_id` (PK) — a bare external Discogs id with NO FK, the
 * same modelling choice as `album_metadata.discogs_artist_id` and
 * `concerts.headlining_discogs_artist_id`. It is the identity both concert
 * resolution lanes converge on: the offline LML pass (BS#1614) writes
 * `concerts.headlining_discogs_artist_id` directly, and a library-resolved
 * headliner reaches its Discogs id through `artists.discogs_artist_id`. A
 * bare id (not an FK to `artists.id`) is required because the touring
 * artists this feature surfaces are largely absent from the WXYC `artists`
 * table. `.notNull()` is redundant with `.primaryKey()` at the SQL level but
 * makes `InferInsertModel` mark the column required (same rationale as
 * `album_metadata.album_id`).
 *
 * Population: `jobs/concerts-genre-enrichment/` (nightly, chained after the
 * artist resolvers). It selects resolved headliners lacking an
 * `artist_metadata` row, calls LML's bulk artist-genres endpoint (LML#781),
 * and UPSERTs `ON CONFLICT DO NOTHING` — never overwriting a collected row.
 * Both `genres` and `styles` are nullable `text[]` (LML may resolve one and
 * not the other). `artist_bio` (BS#1734) rides the same endpoint (LML#889)
 * and is stored RAW — no `cleanDiscogsBio` at write time, matching
 * `album_metadata.artist_bio` / `flowsheet.artist_bio` precedent; cleaning is
 * a read-time-only concern.
 */
export const artist_metadata = wxyc_schema.table('artist_metadata', {
  discogs_artist_id: integer('discogs_artist_id').primaryKey().notNull(),
  genres: text('genres').array(),
  styles: text('styles').array(),
  artist_bio: text('artist_bio'),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export type ArtistMetadata = InferSelectModel<typeof artist_metadata>;
export type NewArtistMetadata = InferInsertModel<typeof artist_metadata>;

/**
 * One affinity neighbor of a resolved concert headliner, drawn from the
 * semantic-index graph (On Tour R3b, BS#1626). Mirrors the `SimilarArtist`
 * schema in `wxyc-shared/api.yaml` (merged wxyc-shared#222) verbatim, so the
 * stored jsonb IS the `Concert.similar_artists` wire shape — persisted and
 * re-emitted with zero field mapping.
 *
 * `artist_id` is a WXYC catalog artist id (`artists.id`), the SAME keyspace as
 * `Concert.headlining_artist_id`, so on-device For You matching intersects it
 * against liked-artist ids in one id space. `weight` is a raw semantic-index
 * affinity composite — list-relative (comparable within one headliner's list,
 * not across lists); persisted as-is, ranked/capped client-side.
 */
export type SimilarArtistNeighbor = { artist_id: number; weight: number };

/**
 * Artist-level cache of an IN-LIBRARY headliner's top-K affinity neighbors from
 * the semantic-index graph (On Tour R3b, BS#1626), keyed on `artists.id`. The
 * artist analog of `artist_metadata` (which caches Discogs genres), but keyed
 * on the LIBRARY artist id rather than the Discogs id — hence a real FK to
 * `artists.id` (with `ON DELETE CASCADE`), unlike `artist_metadata`'s bare
 * external Discogs id. Two curated concerts by the same headliner share one row.
 *
 * This is the LIBRARY lane of a two-lane design (BS#1701): a Discogs-only
 * touring headliner (absent from the WXYC library, so no `artists.id`) gets its
 * neighbor list from the sibling `discogs_artist_similar_artists` table instead,
 * keyed on the bare Discogs id. `GET /concerts` COALESCEs the two lanes (this
 * one wins). The affinity graph itself covers both — it is built from EVERYTHING
 * played in the flowsheet, not just the catalog — so the split is purely about
 * which id keys the cache row.
 *
 * `neighbors` is an ordered `SimilarArtistNeighbor[]` (weight descending) — the
 * exact `Concert.similar_artists` wire shape — that `GET /concerts` projects via
 * a null-safe LEFT JOIN on `headlining_artist_id`.
 *
 * Population: `jobs/concerts-similar-artists-enrichment/` (nightly, chained
 * after the artist resolvers + genre enrichment). Unlike genres (static Discogs
 * data, presence-anti-join idempotency), affinity neighbors are recomputed on
 * every semantic-index graph rebuild, so the job re-fetches the entire upcoming
 * curated in-library cohort every night and OVERWRITES (`ON CONFLICT DO UPDATE`)
 * — keeping neighbors current with the graph.
 */
export const artist_similar_artists = wxyc_schema.table('artist_similar_artists', {
  artist_id: integer('artist_id')
    .primaryKey()
    .notNull()
    .references(() => artists.id, { onDelete: 'cascade' }),
  neighbors: jsonb('neighbors').$type<SimilarArtistNeighbor[]>().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export type ArtistSimilarArtists = InferSelectModel<typeof artist_similar_artists>;
export type NewArtistSimilarArtists = InferInsertModel<typeof artist_similar_artists>;

/**
 * Artist-level cache of a headliner's all-time WXYC flowsheet play count from
 * the semantic-index graph (`artist.total_plays`), keyed on `artists.id` (On
 * Tour "For You" station-affinity tier, BS#1702). The absolute play count is
 * the station-affinity signal behind the On Tour "For You" shelf: a cold-start
 * listener (no personal likes) sees heavy-rotation touring artists ranked by
 * this scalar. Identical for every listener — carries no listener data.
 *
 * Kept in a SIBLING table rather than a column on `artist_similar_artists`
 * (BS#1626) deliberately: that table's DELETE-on-empty-neighbors lifecycle
 * would drop a play count for a heavily-played artist that happens to have no
 * affinity neighbors — exactly the cold-start card this feature exists to
 * surface. This table is UPSERT-only (no DELETE): a stale row for an artist no
 * longer touring is harmless (no upcoming concert joins it) and `total_plays`
 * drifts slowly. A real FK to `artists.id` with `ON DELETE CASCADE`, mirroring
 * `artist_similar_artists` — the affinity graph is built from the WXYC library,
 * so only IN-LIBRARY headliners (`concerts.headlining_artist_id IS NOT NULL`)
 * have a play count.
 *
 * Population: `jobs/concerts-similar-artists-enrichment/` reads the `source_plays`
 * map off the same nightly `neighbors/batch` call (semantic-index#369) and
 * UPSERTs here — `GET /concerts` LEFT-joins it onto `Concert.station_plays`.
 */
export const artist_station_plays = wxyc_schema.table('artist_station_plays', {
  artist_id: integer('artist_id')
    .primaryKey()
    .notNull()
    .references(() => artists.id, { onDelete: 'cascade' }),
  plays: integer('plays').notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export type ArtistStationPlays = InferSelectModel<typeof artist_station_plays>;
export type NewArtistStationPlays = InferInsertModel<typeof artist_station_plays>;

/**
 * DISCOGS lane of the two-lane similar-artists design (BS#1701) — the sibling of
 * `artist_similar_artists` for headliners that resolved ONLY to a Discogs artist
 * id (`concerts.headlining_discogs_artist_id`, BS#1614's LML-minted touring
 * artists) and have no `artists.id` to key the library lane on.
 *
 * Keyed on a BARE external Discogs artist id (no FK to `artists.id`), exactly
 * like `artist_metadata`: the touring artists this lane covers are largely
 * absent from the WXYC `artists` table, so a library FK is impossible. A single
 * Discogs-keyed table could NOT replace the library lane — 23 of the 38
 * currently-covered in-library headliners carry a NULL `artists.discogs_artist_id`
 * (the column is nullable), so re-keying `artist_similar_artists` on the Discogs
 * id would drop them (a 61% coverage regression). Hence two lanes, partitioned
 * by cohort so no headliner is written to both.
 *
 * `neighbors` is the SAME `SimilarArtistNeighbor[]` wire shape as the library
 * lane — the neighbors are WXYC catalog artist ids in both lanes (semantic-index
 * returns library-code neighbors regardless of the lookup key; #367 reuses
 * #354's translate path), so on-device For You matching intersects one id space.
 * `GET /concerts` LEFT-joins on `COALESCE(headlining_discogs_artist_id,
 * artists.discogs_artist_id)` and COALESCEs `artist_similar_artists.neighbors`
 * (library lane) over this table's (library wins on the rare both-present row).
 *
 * Population: `jobs/concerts-similar-artists-enrichment/` discogs lane (nightly).
 * Same OVERWRITE (`ON CONFLICT DO UPDATE`) refresh policy as the library lane —
 * affinity neighbors are recomputed on every semantic-index graph rebuild.
 */
export const discogs_artist_similar_artists = wxyc_schema.table('discogs_artist_similar_artists', {
  discogs_artist_id: integer('discogs_artist_id').primaryKey().notNull(),
  neighbors: jsonb('neighbors').$type<SimilarArtistNeighbor[]>().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export type DiscogsArtistSimilarArtists = InferSelectModel<typeof discogs_artist_similar_artists>;
export type NewDiscogsArtistSimilarArtists = InferInsertModel<typeof discogs_artist_similar_artists>;

/**
 * Free-text (artist, album) → Discogs release+master resolution cache
 * (BS#1491 / catalog-popularity Phase-2 Track 1).
 *
 * Lives SEPARATE from `flowsheet` because the mapping is many-to-one: the
 * ~43% of music plays with `album_id IS NULL` hold tens of thousands of
 * distinct normalized `(artist, album)` pairs across ~2.6M rows. A per-row
 * `flowsheet` column couldn't dedup that collapse; this table holds one row
 * per normalized pair, keyed on the composite PK `(norm_artist, norm_album)`.
 *
 * Population: the recurring cron `jobs/catalog-popularity-freetext-resolve/`
 * enumerates DISTINCT normalized pairs from
 * `flowsheet WHERE entry_type='track' AND album_id IS NULL`, resolves each
 * batch via LML `bulkLookupMetadata`, and UPSERTs the verdict here. Track 2's
 * popularity collapse reads this table to attribute the free-text plays.
 *
 * Keys:
 *   - `norm_artist` = `normalizeArtistName(artist)` (shared/database/src/normalize-artist-name.ts)
 *   - `norm_album`  = `normalizeAlbumTitle(album)`  (shared/database/src/normalize-album-title.ts)
 *
 * Columns:
 *   - `discogs_release_id` — the LML match's release id (`> 0`); NULL on
 *     no-match OR on the BS#1185 streaming-only sentinel (`release_id == 0`,
 *     which is not a linkable release). NULL is the "no usable release" state.
 *   - `discogs_master_id` — populated once LML Track 0 surfaces `master_id` in
 *     the lookup result; NULL until then (Track 1 runs in PARALLEL with Track
 *     0 and needs only the release leg). The cron fills it opportunistically.
 *   - `match_confidence` — LML's per-result `DiscogsMatchResult.confidence`.
 *   - `match_source` — provenance string (e.g. `lml_bulk_lookup`); mirrors the
 *     `library_identity_source.notes` provenance convention.
 *   - `attempt_at` — attempt-at marker (docs/migrations.md "Attempt-at
 *     markers"): stamped on a RESPONDED outcome (match OR explicit no-match),
 *     left NULL on transient LML failure so the row stays retryable. The cron
 *     re-attempts `attempt_at IS NULL` rows and no-match rows older than a TTL.
 *   - `resolved_at` — when a release id was last written (NULL while unresolved).
 */
export const flowsheet_freetext_resolution = wxyc_schema.table(
  'flowsheet_freetext_resolution',
  {
    norm_artist: text('norm_artist').notNull(),
    norm_album: text('norm_album').notNull(),
    discogs_release_id: integer('discogs_release_id'),
    discogs_master_id: integer('discogs_master_id'),
    match_confidence: real('match_confidence'),
    match_source: text('match_source'),
    attempt_at: timestamp('attempt_at', { withTimezone: true }),
    resolved_at: timestamp('resolved_at', { withTimezone: true }),
  },
  (table) => [primaryKey({ columns: [table.norm_artist, table.norm_album] })]
);

export type FlowsheetFreetextResolution = InferSelectModel<typeof flowsheet_freetext_resolution>;
export type NewFlowsheetFreetextResolution = InferInsertModel<typeof flowsheet_freetext_resolution>;

export type NewGenre = InferInsertModel<typeof genres>;
export type Genre = InferSelectModel<typeof genres>;
export const genres = wxyc_schema.table('genres', {
  id: serial('id').primaryKey(),
  genre_name: varchar('genre_name', { length: 64 }).notNull(),
  description: text('description'),
  plays: integer('plays').default(0).notNull(),
  add_date: date('add_date').defaultNow().notNull(),
  last_modified: timestamp('last_modified', { withTimezone: true }).defaultNow().notNull(),
});

export type NewLabel = InferInsertModel<typeof labels>;
export type Label = InferSelectModel<typeof labels>;
export const labels = wxyc_schema.table('labels', {
  id: serial('id').primaryKey(),
  label_name: varchar('label_name', { length: 128 }).notNull().unique(),
  parent_label_id: integer('parent_label_id'),
});

export type NewReview = InferInsertModel<typeof reviews>;
export type Review = InferSelectModel<typeof reviews>;
export const reviewMediumEnum = wxyc_schema.enum('review_medium', ['typed', 'handwritten', 'printed']);
export const reviewStatusEnum = wxyc_schema.enum('review_status', ['draft', 'submitted']);
export const reviewCreditEnum = wxyc_schema.enum('review_credit', ['dj_name', 'real_name', 'none']);

/**
 * A DJ's review of a release (slice 9 of WXYC/Backend-Service#2791): many per
 * release, and able to exist before the library row does, on an intake item.
 * Every review points at something the station holds -- `album_id` or
 * `intake_item_id` -- enforced by `reviews_target_ck`.
 *
 * `author` is text because most historical authors have no account;
 * `author_user_id` links the account when there is one and `recorded_by_user_id`
 * names who typed an on-behalf review. For an account holder's own review it is
 * a snapshot of the staff name (`readStaffName`, `staff-name.ts`: the real name,
 * else `auth_user.name`, BS#3051), so a real name inside the station. See
 * `docs/pii.md` for why `author` is never a published credit. `status` defaults to `submitted` so rows that
 * predate the column, including `reviews` rows inside delete snapshots written
 * before it existed, restore as submitted. Consent (`publish_*`, `credit`) is
 * collected, not acted on, in v1.
 *
 * A review is captured in a release's delete snapshot through `album_id`, not
 * `intake_item_id`. That `intake_item_id` (CASCADE, into a replayed table) is
 * satisfied at restore time only because an item's reviews are stamped with the
 * release it was filed as, and `intake_items` replays before `reviews`.
 */
export const reviews = wxyc_schema.table(
  'reviews',
  {
    id: serial('id').primaryKey(),
    album_id: integer('album_id').references(() => library.id, { onDelete: 'cascade' }),
    intake_item_id: integer('intake_item_id').references(() => intake_items.id, { onDelete: 'cascade' }),
    review: text('review'),
    add_date: date('add_date').defaultNow().notNull(),
    last_modified: timestamp('last_modified', { withTimezone: true }).defaultNow().notNull(),
    author: varchar('author', { length: 128 }),
    author_user_id: varchar('author_user_id', { length: 255 }).references(() => user.id, { onDelete: 'set null' }),
    recorded_by_user_id: varchar('recorded_by_user_id', { length: 255 }).references(() => user.id, {
      onDelete: 'set null',
    }),
    medium: reviewMediumEnum('medium').notNull().default('typed'),
    artist_blurb: text('artist_blurb'),
    buzzwords: text('buzzwords'),
    recommended_tracks: text('recommended_tracks'),
    fcc: text('fcc'),
    status: reviewStatusEnum('status').notNull().default('submitted'),
    submitted_at: timestamp('submitted_at', { withTimezone: true }),
    publish_website: boolean('publish_website').notNull().default(false),
    publish_apps: boolean('publish_apps').notNull().default(false),
    publish_instagram: boolean('publish_instagram').notNull().default(false),
    credit: reviewCreditEnum('credit'),
    // The form-archive row this review was copied from by `jobs/album-reviews-import` (ADR 0011). Form rows can be
    // deleted by hand, hence SET NULL; unique so the job's re-run imports nothing twice.
    imported_from_submission_id: integer('imported_from_submission_id').references(() => album_review_submissions.id, {
      onDelete: 'set null',
    }),
    // The form-archive row a music director's copy of a form review came from (set by an on-behalf `POST /reviews`).
    // Form rows can be deleted by hand, hence SET NULL; not unique, since one form review can be copied onto
    // more than one record.
    copied_from_submission_id: integer('copied_from_submission_id').references(() => album_review_submissions.id, {
      onDelete: 'set null',
    }),
  },
  (table) => [
    index('reviews_copied_from_submission_id_idx')
      .on(table.copied_from_submission_id)
      .where(sql`${table.copied_from_submission_id} IS NOT NULL`),
    uniqueIndex('reviews_imported_from_submission_id_uq')
      .on(table.imported_from_submission_id)
      .where(sql`${table.imported_from_submission_id} IS NOT NULL`),
    index('reviews_album_id_idx').on(table.album_id),
    index('reviews_intake_item_id_idx').on(table.intake_item_id),
    index('reviews_author_user_id_idx').on(table.author_user_id),
    check('reviews_target_ck', sql`${table.album_id} IS NOT NULL OR ${table.intake_item_id} IS NOT NULL`),
  ]
);

/**
 * Form-sourced album-review ARCHIVE (ADR 0011) — the ~1,650 DJ-written
 * reviews collected since March 2021 in the "Album Review Responses"
 * Google Form, mirrored nightly by `jobs/album-reviews-etl/`.
 *
 * Deliberately separate from the `reviews` table above, which holds the in-app
 * reviews (many per release, authored by an account or by free text, and
 * editable by their author at any time and by music directors, every
 * version of a submitted one kept in `review_revisions`). This archive
 * differs on the axes that matter — immutable submissions and a promise
 * that reviewer names are never shared — so it stays a table of its own.
 * Form reviews cross into `reviews` in two ways only: the linked rows
 * `jobs/album-reviews-import` copies once, after the form closes, and a
 * music director's copy of one form review onto an in-flight record
 * (copy-and-cite, WXYC/dj-site#2095), which also cites it through
 * `intake_items.cited_submission_id` and which the import then skips (see
 * docs/adr/0011-album-review-submissions-separate-archive.md).
 *
 * Identity is free-text: `album_id` is a best-effort link written only by
 * the ETL's singleton-match link pass (never overwritten; ON DELETE SET
 * NULL so a library deletion can't take the submission with it).
 *
 * PII: `reviewer_raw` holds real names and the form promised "your name
 * will not be shared" — stored for internal curation. The promise covers
 * only outside the station (ADR 0011's amendment), so the role-gated
 * `GET /album-reviews` (`apps/backend/services/album-reviews.service.ts`)
 * returns it to station staff as `reviewer`. The public attach
 * (`lookupWxycReviewsByAlbumId` in
 * `apps/backend/services/album-metadata-lookup.service.ts`) never reads it,
 * and nothing reads `social_consent_raw` (name-adjacent asides): the
 * enumerated `select({...})` of each reader is the barrier, so no
 * downstream projection or serializer can surface a column by accident.
 * Any other reader must carry the same exclusion — see ADR 0011.
 *
 * `source` is text with a documented vocabulary rather than a pgEnum (the
 * 0109 lesson: enum additions cost a migration each). Values so far:
 *   'google_form' — jobs/album-reviews-etl, written explicitly by the ETL.
 *
 * `source_key` is the UPSERT natural key: `form:<ISO-8601 UTC>` of the
 * parsed form timestamp, or the collision-proofed
 * `nots:<norm_artist>:<norm_album>:<sha256[0:8](reviewer_raw)>` fallback
 * for the rare timestamp-less row. Partial-unique (WHERE NOT NULL) so any
 * future source without a natural key can leave it NULL.
 *
 * `norm_artist`/`norm_album` are persisted `normalizeArtistName`/
 * `normalizeAlbumTitle` outputs (the `flowsheet_freetext_resolution`
 * precedent; `normalizeAlbumTitle` has no SQL twin, so persisting is what
 * makes re-link passes and dedup queryable). `add_date` is the INSERT-only
 * import date (the review's own date is `submitted_at`).
 */
export const album_review_submissions = wxyc_schema.table(
  'album_review_submissions',
  {
    id: serial('id').primaryKey(),
    album_id: integer('album_id').references(() => library.id, { onDelete: 'set null' }),
    // Raw form values, verbatim.
    artist_name: text('artist_name'),
    album_title: text('album_title'),
    record_label: text('record_label'),
    artist_blurb: text('artist_blurb'),
    review: text('review'),
    // Raw, including the form's `!`-rating markers.
    recommended_tracks: text('recommended_tracks'),
    buzzwords: text('buzzwords'),
    // Verbatim — blank ≠ "None"; the n/a family is deliberately NOT collapsed.
    fcc_violations: text('fcc_violations'),
    // Raw multi-select.
    review_purpose: text('review_purpose'),
    // PII-internal; never exposed by any read surface. See table JSDoc.
    reviewer_raw: text('reviewer_raw'),
    social_consent_raw: text('social_consent_raw'),
    social_consent: boolean('social_consent'),
    released_within_six_months: boolean('released_within_six_months'),
    rotated: boolean('rotated'),
    // Form submission instant, parsed as wall-clock America/New_York.
    submitted_at: timestamp('submitted_at', { withTimezone: true }),
    source: text('source').notNull().default('google_form'),
    source_key: text('source_key'),
    norm_artist: text('norm_artist'),
    norm_album: text('norm_album'),
    // INSERT-only import-date anchor; the writer omits it from the ON
    // CONFLICT set. Review date is `submitted_at`.
    add_date: date('add_date').defaultNow().notNull(),
    last_modified: timestamp('last_modified', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // The UPSERT conflict target. Partial so a future source may leave
    // source_key NULL without tripping uniqueness.
    uniqueIndex('album_review_submissions_source_key_uq')
      .on(table.source_key)
      .where(sql`${table.source_key} IS NOT NULL`),
    index('album_review_submissions_album_id_idx').on(table.album_id),
    index('album_review_submissions_submitted_at_idx').on(table.submitted_at),
    index('album_review_submissions_norm_artist_idx').on(table.norm_artist),
  ]
);

export type AlbumReviewSubmission = InferSelectModel<typeof album_review_submissions>;
export type NewAlbumReviewSubmission = InferInsertModel<typeof album_review_submissions>;

export const intakeItemStateEnum = wxyc_schema.enum('intake_item_state', [
  'pool',
  'requested',
  'checked_out',
  'reviewed',
  'filed',
  'finalized',
]);

/**
 * A record that has arrived and is waiting for a DJ review (slice 5 of
 * WXYC/Backend-Service#2791). `artist_name`/`album_title` are what the music
 * director typed on the slip; `album_id` is set only by filing (it points at the
 * release the item was filed as, which may be an existing release or a newly
 * created one), so it is NULL for every item still in `pool` through `reviewed`.
 *
 * Two foreign keys point at `library` with DIFFERENT delete rules, which is why
 * `jobs/library-call-number-dedup`'s integration spec keys them `table.column`
 * so the second FK on one table cannot hide: `album_id` CASCADEs
 * (an item is meaningless without the release it was filed as) while
 * `cited_album_id` SETs NULL (the citation of another release's reviews must
 * not take the item with it). Every `auth_user` reference SETs NULL so deleting
 * an account never fails because that DJ once reviewed or checked out a record.
 */
export const intake_items = wxyc_schema.table(
  'intake_items',
  {
    id: serial('id').primaryKey(),
    artist_name: varchar('artist_name', { length: 128 }).notNull(),
    album_title: varchar('album_title', { length: 128 }).notNull(),
    record_label: varchar('record_label', { length: 128 }),
    label_id: integer('label_id').references(() => labels.id),
    format_id: integer('format_id')
      .references(() => format.id)
      .notNull(),
    // An album that arrived as files: `format_id` is the CD-R format, burned once its review is chosen. Never cleared.
    digital: boolean('digital').notNull().default(false),
    discogs_release_id: integer('discogs_release_id'),
    // Listen-first links (BS#3390). Only `bandcamp_url` is ever entered; `bandcamp_url_entered` marks a music director's link so a lookup never replaces it. `links_checked_at` is the lookup's own stamp.
    spotify_url: varchar('spotify_url', { length: 512 }),
    apple_music_url: varchar('apple_music_url', { length: 512 }),
    bandcamp_url: varchar('bandcamp_url', { length: 512 }),
    bandcamp_url_entered: boolean('bandcamp_url_entered').notNull().default(false),
    links_checked_at: timestamp('links_checked_at', { withTimezone: true }),
    state: intakeItemStateEnum('state').notNull().default('pool'),
    logged_by: varchar('logged_by', { length: 255 }).references(() => user.id, { onDelete: 'set null' }),
    logged_at: timestamp('logged_at', { withTimezone: true }).defaultNow().notNull(),
    requested_dj_id: varchar('requested_dj_id', { length: 255 }).references(() => user.id, { onDelete: 'set null' }),
    requested_by: varchar('requested_by', { length: 255 }).references(() => user.id, { onDelete: 'set null' }),
    requested_at: timestamp('requested_at', { withTimezone: true }),
    checked_out_by: varchar('checked_out_by', { length: 255 }).references(() => user.id, { onDelete: 'set null' }),
    checked_out_at: timestamp('checked_out_at', { withTimezone: true }),
    // A second format or replacement copy covered by an existing release's
    // reviews. Mutually exclusive with `cited_submission_id`.
    cited_album_id: integer('cited_album_id').references(() => library.id, { onDelete: 'set null' }),
    // A review written on the Google Form before it closed. Form rows can be
    // deleted by hand, hence SET NULL.
    cited_submission_id: integer('cited_submission_id').references(() => album_review_submissions.id, {
      onDelete: 'set null',
    }),
    album_id: integer('album_id').references(() => library.id, { onDelete: 'cascade' }),
    filed_by: varchar('filed_by', { length: 255 }).references(() => user.id, { onDelete: 'set null' }),
    filed_at: timestamp('filed_at', { withTimezone: true }),
    rotation_id: integer('rotation_id').references(() => rotation.id, { onDelete: 'set null' }),
    printed_by: varchar('printed_by', { length: 255 }).references(() => user.id, { onDelete: 'set null' }),
    printed_at: timestamp('printed_at', { withTimezone: true }),
    finalized_by: varchar('finalized_by', { length: 255 }).references(() => user.id, { onDelete: 'set null' }),
    finalized_at: timestamp('finalized_at', { withTimezone: true }),
    // The review a music director accepted. `reviews` and `intake_items` now
    // reference each other, so TypeScript cannot infer either type without the
    // `AnyPgColumn` annotation. No CHECK ties `state = 'reviewed'` to a non-null
    // pointer: SET NULL would turn every delete of an accepted review into a
    // constraint failure. The services keep the two in step.
    accepted_review_id: integer('accepted_review_id').references((): AnyPgColumn => reviews.id, {
      onDelete: 'set null',
    }),
    accepted_by: varchar('accepted_by', { length: 255 }).references(() => user.id, { onDelete: 'set null' }),
    accepted_at: timestamp('accepted_at', { withTimezone: true }),
  },
  (table) => [
    index('intake_items_state_idx').on(table.state),
    index('intake_items_accepted_review_id_idx').on(table.accepted_review_id),
    index('intake_items_album_id_idx').on(table.album_id),
    index('intake_items_cited_album_id_idx').on(table.cited_album_id),
    index('intake_items_requested_dj_id_idx').on(table.requested_dj_id),
    index('intake_items_checked_out_by_idx').on(table.checked_out_by),
    check(
      'intake_items_citation_exclusive_ck',
      sql`${table.cited_album_id} IS NULL OR ${table.cited_submission_id} IS NULL`
    ),
    check(
      'intake_items_filed_requires_album_ck',
      sql`${table.state} NOT IN ('filed', 'finalized') OR ${table.album_id} IS NOT NULL`
    ),
  ]
);

export type IntakeItem = InferSelectModel<typeof intake_items>;
export type NewIntakeItem = InferInsertModel<typeof intake_items>;

// A DJ declining an item on the review shelf. Gone with the item or with the DJ's account.
export const intake_item_passes = wxyc_schema.table(
  'intake_item_passes',
  {
    id: serial('id').primaryKey(),
    intake_item_id: integer('intake_item_id')
      .references(() => intake_items.id, { onDelete: 'cascade' })
      .notNull(),
    dj_id: varchar('dj_id', { length: 255 })
      .references(() => user.id, { onDelete: 'cascade' })
      .notNull(),
    passed_at: timestamp('passed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('intake_item_passes_intake_item_id_idx').on(table.intake_item_id)]
);

export type IntakeItemPass = InferSelectModel<typeof intake_item_passes>;
export type NewIntakeItemPass = InferInsertModel<typeof intake_item_passes>;

/**
 * Every saved version of a submitted review (slice 9b of
 * WXYC/Backend-Service#2791). Deleting a review deletes its history. `edited_by`
 * is a display-name snapshot cut to 128 code points like `reviews.author`, and
 * `docs/pii.md` classifies it the same way (Mixed): revision 1 copies
 * `reviews.author`, which for an on-behalf review is free text a music
 * director typed and often a real name, and a later edit snapshots the
 * editor's staff name (`readStaffName`: the real name, else `auth_user.name`,
 * BS#3051). Consent fields are not versioned.
 */
export const review_revisions = wxyc_schema.table(
  'review_revisions',
  {
    id: serial('id').primaryKey(),
    review_id: integer('review_id')
      .references(() => reviews.id, { onDelete: 'cascade' })
      .notNull(),
    revision: integer('revision').notNull(),
    edited_by: varchar('edited_by', { length: 128 }),
    edited_by_user_id: varchar('edited_by_user_id', { length: 255 }).references(() => user.id, {
      onDelete: 'set null',
    }),
    edited_at: timestamp('edited_at', { withTimezone: true }).defaultNow().notNull(),
    review: text('review'),
    artist_blurb: text('artist_blurb'),
    buzzwords: text('buzzwords'),
    recommended_tracks: text('recommended_tracks'),
    fcc: text('fcc'),
  },
  (table) => [unique('review_revisions_review_id_revision_unique').on(table.review_id, table.revision)]
);

/**
 * The print log: which review, which version, who, when. A slip can be printed
 * for a library release that has no intake item, so either target may be set
 * (`review_prints_target_ck`). `review_id` and `revision_id` SET NULL so a
 * deleted review leaves the fact that a slip was printed.
 */
export const review_prints = wxyc_schema.table(
  'review_prints',
  {
    id: serial('id').primaryKey(),
    intake_item_id: integer('intake_item_id').references(() => intake_items.id, { onDelete: 'cascade' }),
    album_id: integer('album_id').references(() => library.id, { onDelete: 'cascade' }),
    review_id: integer('review_id').references(() => reviews.id, { onDelete: 'set null' }),
    revision_id: integer('revision_id').references(() => review_revisions.id, { onDelete: 'set null' }),
    printed_by: varchar('printed_by', { length: 255 }).references(() => user.id, { onDelete: 'set null' }),
    printed_at: timestamp('printed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('review_prints_intake_item_id_idx').on(table.intake_item_id),
    index('review_prints_album_id_idx').on(table.album_id),
    index('review_prints_review_id_idx').on(table.review_id),
    check('review_prints_target_ck', sql`${table.intake_item_id} IS NOT NULL OR ${table.album_id} IS NOT NULL`),
  ]
);

export const fccNoteStatusEnum = wxyc_schema.enum('fcc_note_status', ['reported', 'confirmed']);

/**
 * An FCC note a DJ reports against a release or an item on the review shelf,
 * confirmed by a music director. `reported_by` (required, BS#2862: the create
 * refuses a caller with no account to snapshot) and `confirmed_by` are
 * snapshots of the staff name (`readStaffName`: the real name, else
 * `auth_user.name`, BS#3051); `confirmed_by` has no account column because the
 * contract's `FccNote` carries none.
 */
export const fcc_notes = wxyc_schema.table(
  'fcc_notes',
  {
    id: serial('id').primaryKey(),
    album_id: integer('album_id').references(() => library.id, { onDelete: 'cascade' }),
    intake_item_id: integer('intake_item_id').references(() => intake_items.id, { onDelete: 'cascade' }),
    track: text('track').notNull(),
    note: text('note').notNull(),
    status: fccNoteStatusEnum('status').notNull().default('reported'),
    reported_by: varchar('reported_by', { length: 128 }).notNull(),
    reported_by_user_id: varchar('reported_by_user_id', { length: 255 }).references(() => user.id, {
      onDelete: 'set null',
    }),
    reported_at: timestamp('reported_at', { withTimezone: true }).defaultNow().notNull(),
    confirmed_by: varchar('confirmed_by', { length: 128 }),
    confirmed_at: timestamp('confirmed_at', { withTimezone: true }),
  },
  (table) => [
    index('fcc_notes_album_id_idx').on(table.album_id),
    index('fcc_notes_intake_item_id_idx').on(table.intake_item_id),
    check('fcc_notes_target_ck', sql`${table.album_id} IS NOT NULL OR ${table.intake_item_id} IS NOT NULL`),
  ]
);

/**
 * External critic-review snippets (ADR 0012) — short attributed excerpts
 * of published third-party album reviews, surfaced in the iOS playcut
 * detail view with mandatory attribution + link-out to the original.
 *
 * This is the FOURTH, deliberately-distinct review concept and must not be
 * merged with any of the others:
 *   - `reviews`: DJ-authored, in-app Review model (many per release).
 *   - `album_review_submissions` (ADR 0011): archived DJ Google-Form reviews.
 *   - the closed `AlbumReview` DTO (WXYC/wxyc-shared#229).
 * Those are all WXYC-authored. This table holds EXTERNAL critic text.
 *
 * Copyright posture (ADR 0012): store only a short excerpt (`snippet`,
 * hard-capped at ~300 chars by the seed writer — the DB caps the column at
 * 512 for headroom), never full article text; every row carries `source` +
 * `source_url` so the client can attribute and link out. This is a conscious
 * departure from the "Complement, Don't Confirm" stance (which keeps crawled
 * critic text unattributed and internal) — see the ADR for the reasoning.
 *
 * Keyed on `library.id` (via `album_id`), the stable stack-wide album key
 * `album_metadata` also FKs to, so `/proxy/metadata/album` joins these onto
 * the response by the same resolved album id. `ON DELETE CASCADE`: a critic
 * review has no meaning without its album.
 *
 * `source` is text with a documented vocabulary (the 0109 enum-cost lesson),
 * not a pgEnum. Values so far:
 *   'The Quietus' — the spike seed (`scripts/seed-critic-reviews.ts`).
 *
 * `source_key` is an optional provenance marker (the originating corpus row
 * key) for audit; idempotent re-seed is guaranteed by the
 * `(album_id, source_url)` unique constraint (the UPSERT conflict target),
 * not by `source_key`. `discogs_release_id` is a nullable hook for a future
 * release-level reconciliation pass; the spike leaves it NULL.
 */
export const album_critic_reviews = wxyc_schema.table(
  'album_critic_reviews',
  {
    id: serial('id').primaryKey(),
    album_id: integer('album_id')
      .references(() => library.id, { onDelete: 'cascade' })
      .notNull(),
    // Publication / outlet name, e.g. 'The Quietus'. Shown as attribution.
    source: text('source').notNull(),
    // Link to the original review. Mandatory — this is the link-out target
    // and half of the fair-use attribution posture. Also the UPSERT natural
    // key (paired with album_id).
    source_url: varchar('source_url', { length: 1024 }).notNull(),
    // Short attributed excerpt. Capped at ~300 chars by the seed writer; the
    // column allows 512 for headroom. NEVER full article text (ADR 0012).
    snippet: varchar('snippet', { length: 512 }).notNull(),
    // Byline, when known.
    author: varchar('author', { length: 128 }),
    // Publication date, when known.
    published_at: date('published_at'),
    // Source-native rating as free text (e.g. '8/10'), when present.
    rating: varchar('rating', { length: 32 }),
    // Nullable hook for a future release-level reconciliation pass.
    discogs_release_id: integer('discogs_release_id'),
    // Originating corpus row key, for audit. Not the idempotency key.
    source_key: text('source_key'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    last_modified: timestamp('last_modified', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // UPSERT conflict target AND the serve-path lookup index: album_id is the
    // leading column, so `WHERE album_id = ?` (the selective predicate) is an
    // index range scan on this index directly. The serve query's residual
    // `ORDER BY published_at DESC NULLS LAST, id DESC LIMIT 5` is a top-N sort
    // over only the matched rows — a per-album handful for a curated critic
    // corpus, capped at CRITIC_REVIEWS_LIMIT (5) on the read — so it stays
    // sub-ms in memory. A dedicated `(album_id, published_at DESC NULLS LAST,
    // id DESC)` ordered index would let the planner skip that sort, but the
    // payoff is immeasurable at this row count while the write-amplification on
    // every seed/ETL UPSERT is real; it's deliberately deferred until per-album
    // counts grow enough to warrant it (and the serve path is flag-gated off in
    // prod today regardless). See ADR 0012.
    uniqueIndex('album_critic_reviews_album_id_source_url_uq').on(table.album_id, table.source_url),
  ]
);

export type AlbumCriticReview = InferSelectModel<typeof album_critic_reviews>;
export type NewAlbumCriticReview = InferInsertModel<typeof album_critic_reviews>;

/**
 * "Searched, found nothing" marker for `jobs/uncovered-release-list` (BS#1877,
 * ADR 0013's "uncovered-release list handoff"). One row per `library.id` that
 * has ever been INCLUDED in a published `uncovered-releases.jsonl` snapshot —
 * written the moment a release is handed off to `WXYC/research-data` for
 * search, not after any confirmation search happened or found something.
 *
 * Why a dedicated table instead of a `source_key` convention on
 * `album_critic_reviews` (the ADR's other named option): every column that
 * table's UPSERT natural key would need to carry — `source`, `source_url`,
 * `snippet` — is `NOT NULL` and semantically "this IS a review." Recording
 * "we looked, found nothing" there would mean inventing sentinel values for
 * columns whose whole contract is "a real review's attribution," polluting
 * the exact table `GET /proxy/metadata/album` reads. A separate table keeps
 * "has a review" (`album_critic_reviews`, real rows only) and "already
 * handed off for search" (this table) as two independently-true predicates —
 * both anti-joined by the job, never conflated.
 *
 * Semantics are deliberately "publish-once, never retry": a release that
 * comes up empty is not re-searched on a future cycle (the ticket's core
 * requirement — see BS#1877), and a release that DOES get a review lands in
 * `album_critic_reviews` independently via the existing manifest ETL
 * (`jobs/album-critic-reviews-etl`), so the rotation anti-join already
 * excludes it there too — this table's exclusion is redundant-but-harmless
 * in that case. `handoff_count`/`last_handed_off_at` are audit-only (should
 * stay at 1 / == `first_handed_off_at` under normal operation); they exist
 * so a re-inclusion bug is visible in the data rather than silent. FK +
 * `ON DELETE CASCADE` mirrors `album_critic_reviews`: if a library row is
 * ever deleted, its search-handoff marker should not survive as an orphan.
 */
export const uncovered_release_search_markers = wxyc_schema.table(
  'uncovered_release_search_markers',
  {
    id: serial('id').primaryKey(),
    album_id: integer('album_id')
      .references(() => library.id, { onDelete: 'cascade' })
      .notNull(),
    first_handed_off_at: timestamp('first_handed_off_at', { withTimezone: true }).defaultNow().notNull(),
    last_handed_off_at: timestamp('last_handed_off_at', { withTimezone: true }).defaultNow().notNull(),
    handoff_count: integer('handoff_count').default(1).notNull(),
  },
  (table) => [
    // One marker row per album — the UPSERT conflict target the job's
    // `recordHandoffs` writer uses (ON CONFLICT (album_id) DO UPDATE
    // last_handed_off_at = now(), handoff_count = handoff_count + 1).
    uniqueIndex('uncovered_release_search_markers_album_id_uq').on(table.album_id),
  ]
);

export type UncoveredReleaseSearchMarker = InferSelectModel<typeof uncovered_release_search_markers>;
export type NewUncoveredReleaseSearchMarker = InferInsertModel<typeof uncovered_release_search_markers>;

export type NewBinEntry = InferInsertModel<typeof bins>;
export type BinEntry = InferSelectModel<typeof bins>;
export const bins = wxyc_schema.table('bins', {
  id: serial('id').primaryKey(),
  dj_id: varchar('dj_id', { length: 255 })
    .references(() => user.id, { onDelete: 'cascade' })
    .notNull(),
  album_id: integer('album_id')
    .references(() => library.id)
    .notNull(),
  track_title: varchar('track_title', { length: 128 }),
});

export type NewGenreArtistCrossreference = InferInsertModel<typeof genre_artist_crossreference>;
export type GenreArtistCrossreference = InferSelectModel<typeof genre_artist_crossreference>;
export const genre_artist_crossreference = wxyc_schema.table(
  'genre_artist_crossreference',
  {
    // No onDelete on either FK below: the deployed database has always been
    // ON DELETE NO ACTION for both (migration 0022). BS#2239 de-declared
    // rather than adding the cascade the DB never had — see the note on
    // schedule.specialty_id above for the full reasoning; this deliberately
    // diverges from BS#1126's opposite-direction fix for a different five FKs.
    artist_id: integer('artist_id')
      .notNull()
      .references(() => artists.id),
    genre_id: integer('genre_id')
      .notNull()
      .references(() => genres.id),
    artist_genre_code: integer('artist_genre_code').notNull(),
    // BS#2833: the section letter of a Rock/Soundtracks compilation shelf slot (tubafrenzy's `rockCompLetters`),
    // standing where `artist_genre_code` would. Release numbers restart in each lettered section.
    code_comp_letter: varchar('code_comp_letter', { length: 1 }),
  },
  (table) => [
    uniqueIndex('artist_genre_key').on(table.artist_id, table.genre_id),
    uniqueIndex('genre_artist_crossreference_genre_comp_letter_key')
      .on(table.genre_id, table.code_comp_letter)
      .where(sql`${table.code_comp_letter} IS NOT NULL`),
    check('genre_artist_crossreference_code_comp_letter_shape_ck', sql`${table.code_comp_letter} ~ '^[A-Z]$'`),
    // Stands in for "compilations only", which a CHECK cannot see (`artists.code_letters` is another table).
    check(
      'genre_artist_crossreference_code_comp_letter_slot_ck',
      sql`${table.code_comp_letter} IS NULL OR ${table.artist_genre_code} = 0`
    ),
  ]
);

export type NewArtistLibraryCrossreference = InferInsertModel<typeof artist_library_crossreference>;
export type ArtistLibraryCrossreference = InferSelectModel<typeof artist_library_crossreference>;
export const artist_library_crossreference = wxyc_schema.table(
  'artist_library_crossreference',
  {
    // No onDelete on artist_id: the deployed database has always been ON
    // DELETE NO ACTION for this FK (migration 0022). BS#2239 de-declared
    // rather than adding the cascade the DB never had — see the note on
    // schedule.specialty_id above. library_id below is untouched by #2239
    // (its CASCADE matches the DB) and keeps its own onDelete.
    artist_id: integer('artist_id')
      .notNull()
      .references(() => artists.id),
    library_id: integer('library_id')
      .notNull()
      .references(() => library.id, { onDelete: 'cascade' }),
    comment: varchar('comment', { length: 255 }),
  },
  (table) => [uniqueIndex('library_id_artist_id').on(table.artist_id, table.library_id)]
);

export type NewArtistCrossreference = InferInsertModel<typeof artist_crossreference>;
export type ArtistCrossreference = InferSelectModel<typeof artist_crossreference>;
export const artist_crossreference = wxyc_schema.table(
  'artist_crossreference',
  {
    source_artist_id: integer('source_artist_id')
      .notNull()
      .references(() => artists.id, { onDelete: 'cascade' }),
    target_artist_id: integer('target_artist_id')
      .notNull()
      .references(() => artists.id, { onDelete: 'cascade' }),
    comment: varchar('comment', { length: 255 }),
  },
  (table) => [uniqueIndex('artist_crossref_source_target').on(table.source_artist_id, table.target_artist_id)]
);

export type NewShow = InferInsertModel<typeof shows>;
export type Show = InferSelectModel<typeof shows>;
/**
 * SOURCE: dj-site via Backend. Backend-Service is the canonical authority
 * for the show calendar / who's on air (flipped from tubafrenzy in Phase 3
 * of the tubafrenzy decommission — WXYC/wiki#88); `jobs/flowsheet-etl/` is
 * retained as one-shot code (see jobs/flowsheet-etl/package.json),
 * unregistered from the deploy's crontab install, and refuses to run without
 * an explicit opt-in. The outbound mirror that replicated Backend's own show
 * lifecycle out to tubafrenzy is gone (BS#2403, after Milestone 1 took the
 * flowsheet surface to 410). Tubafrenzy can still reach this table as a
 * SECONDARY writer via the show-lifecycle path on `/internal/flowsheet-webhook`,
 * which is deliberately still routed. Shapes this table carries — from the
 * tubafrenzy-via-ETL/mirror era and from that still-open webhook path —
 * that Backend-canonical writes must accept:
 *
 *   - NULL `primary_dj_id` (legacy shows that pre-date the auth_user
 *     migration; "shadow" / fill-in shows logged before the operator
 *     account was provisioned).
 *   - NULL `specialty_id` (regular shows).
 *   - NULL `show_name` (most shows; only specialty shows carry a name).
 *   - NULL `end_time` (the active show — set when the DJ closes the show).
 *     Post-Phase-3 it can ALSO be a webhook-originated show whose `show_end`
 *     delivery was dropped: the fast-path stamp in `internal.route.ts` is the
 *     only writer that closes such a show, so a lost delivery leaves the
 *     column NULL permanently rather than for one ETL cycle. Do not read
 *     "NULL end_time" as "this show is on the air" — the `show_end` marker
 *     row is the second, independent signal (BS#1861 (b) / BS#2065), and the
 *     accumulated NULLs are repaired from the final tubafrenzy dump under
 *     #1543, not by any scheduled job.
 *   - NULL `legacy_show_id`, `legacy_dj_id`, `legacy_dj_name` for shows
 *     that originated in dj-site and were never mirrored to tubafrenzy.
 *     Nothing populates these any more: BS#2403 removed the outbound mirror
 *     that used to persist `legacy_show_id` after creating the tubafrenzy
 *     show, so every show opened from Milestone 1 (WXYC/wiki#93) onward
 *     carries NULL here by construction. On older rows a NULL is still
 *     ambiguous — the mirror's persist was best-effort inside a try/catch
 *     that only `console.error`d, so it can mean either "never mirrored" or
 *     "POSTed but the UPDATE didn't land". Not a permanent property of a
 *     dj-site show; read it as provenance, never as liveness.
 *   - Stub-shaped rows from `resolveShow` (`/internal/flowsheet-webhook`):
 *     a `start_time` of the webhook-delivery instant rather than the show's
 *     real start, NULL `show_name`, and NULL `legacy_dj_name` when the
 *     BREAKPOINT delivery beat the handle-bearing START_OF_SHOW one. The
 *     half-hourly ETL used to overwrite all three from tubafrenzy's
 *     authoritative copy on its next tick; with it unscheduled they now
 *     persist until Phase 6a retires the webhook. Read paths must not assume
 *     `start_time` is exact on a row whose `primary_dj_id` is NULL.
 *
 * Constraints added here must accept the full shape above, or they will
 * block a Backend-canonical write, a webhook delivery, or the retained
 * one-shot ETL — which is still meant to run in the Phase 6a maintenance
 * window, so its shape tolerance is not yet dead weight. In particular, do
 * NOT add NOT NULL to `show_name` or `legacy_dj_name` on the theory that the
 * ETL fills them: it no longer runs on a schedule. See
 * WXYC/Backend-Service#702.
 */
export const shows = wxyc_schema.table(
  'shows',
  {
    id: serial('id').primaryKey(),
    primary_dj_id: varchar('primary_dj_id', { length: 255 }).references(() => user.id, { onDelete: 'set null' }),
    specialty_id: integer('specialty_id').references(() => specialty_shows.id),
    legacy_show_id: integer('legacy_show_id'),
    /**
     * On-air DJ alias for the show, sourced from tubafrenzy's
     * `FLOWSHEET_RADIO_SHOW_PROD.DJ_HANDLE` column (NOT `DJ_NAME` — that's the
     * full real name; surfacing it on the public v2 wire would be PII
     * exposure, see BS#1393).
     *
     * The outbound mirror that used to forward a legal name into tubafrenzy's
     * `DJ_NAME` as `realName || name` is gone (BS#2403). No code in this repo
     * writes a real name to tubafrenzy any more; what remains here is the
     * inbound/historical read described below.
     *
     * The marker `flowsheet.dj_name` resolver (apps/backend/routes/internal.route.ts
     * via `resolveShow`'s COALESCE chain) reads this column as the fallback when
     * `auth_user.dj_name` is NULL. Anything you write here lands on the public
     * marker dj_name wire on the next webhook delivery — never write
     * `auth_user.name` or any other full-name source. The flowsheet ETL writers
     * (`jobs/flowsheet-etl/fetch-legacy.ts` and `jobs/flowsheet-etl/backfill-legacy-ids.ts`)
     * are the canonical writers; align any new writer with their `DJ_HANDLE` source.
     */
    legacy_dj_name: varchar('legacy_dj_name', { length: 128 }),
    legacy_dj_id: integer('legacy_dj_id'),
    /**
     * Per-show DJ display-name override (BS#1321, epic #1288). When non-null
     * takes precedence over `auth_user.dj_name` for every flowsheet row on
     * this show — the show_start marker (written at join time), every track
     * row added via `addEntry` (via `resolveDjNameForShow`), and the
     * tubafrenzy mirror's `djHandle`.
     *
     * Distinct from `legacy_dj_name` on purpose: `legacy_dj_name` is owned
     * by the tubafrenzy ETL upsert (it gets overwritten on every sync tick
     * for shows that round-trip through tubafrenzy — see jobs/flowsheet-etl
     * line 346), so it can't be the persistence target for an operator
     * intent. The override is a Backend-Service-only field; nothing on the
     * ETL side writes it.
     *
     * Capped at 255 to match the `auth_user.dj_name` width and the
     * `dj_name_override` request parameter cap. The dj-site joinShow
     * controller enforces the cap before INSERT; `startShow` does not
     * length-check, but truncates the name inside the `show_start` marker so
     * the marker fits `flowsheet.message` (varchar 250). The full value stays
     * here and on `flowsheet.dj_name`.
     */
    dj_name_override: varchar('dj_name_override', { length: 255 }),
    show_name: varchar('show_name', { length: 128 }),
    // The DJs' choice for this show's request line; NULL defers to the program's default (BS#3471).
    request_mode: requestLineModeEnum('request_mode'),
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    start_time: timestamp('start_time', { withTimezone: true }).defaultNow().notNull(),
    end_time: timestamp('end_time', { withTimezone: true }),
  },
  (table) => [
    // legacy_show_id is the surrogate key tubafrenzy assigns each show; one
    // row per legacy_show_id by the upstream invariant. NULL allowed for
    // dj-site-originated shows.
    // eslint-disable-next-line wxyc/source-tagged-constraint-confirmed
    uniqueIndex('shows_legacy_show_id_idx').on(table.legacy_show_id),
    // Operator close (BS#2235): `GET /flowsheet/open-shows` filters on
    // `end_time IS NULL` and orders by `start_time` ASC. `end_time` carried no
    // index at all before this, so the read was a full scan of `shows`
    // (72,736 rows in production on 2026-08-21) plus a sort. Partial on the
    // predicate, which is what makes it cheap to maintain: only 2,814 of those
    // rows qualify, and the closed 96% never enter the index. `start_time` is
    // the indexed key rather than a bare `end_time` marker so the same index
    // serves the ORDER BY and the window floor.
    index('shows_open_start_time_idx')
      .on(table.start_time)
      .where(sql`${table.end_time} IS NULL`),
    // Archive walk (BS#2399): `GET /flowsheet/playlist?show_id=` resolves the
    // neighbouring shows with `(start_time, id) < ($1, $2) ORDER BY start_time
    // DESC, id DESC LIMIT 1` and its mirror image. Non-partial on purpose —
    // `shows_open_start_time_idx` above covers only the 4% of rows with a NULL
    // `end_time`, which is the exact complement of the closed shows a visitor
    // walks. The indexed key is both the range bound and the sort, and `id` is
    // the only column selected, so both lookups are index-only scans stopping
    // at one row instead of the sequential scan of 72,893 rows they were.
    index('shows_start_time_id_idx').on(table.start_time, table.id),
    // shows_legacy_dj_name_trgm_idx was dropped in migrations 0054 + 0065 —
    // search no longer joins through shows; dj-name reads come from the
    // denormalized flowsheet.dj_name, which is itself unindexed (see the
    // flowsheet index list and BS#2400). Declaration removed to keep
    // schema.ts aligned with the dropped state (BS#1129).
  ]
);

export type NewShowDJ = InferInsertModel<typeof show_djs>;
export type ShowDJ = InferSelectModel<typeof show_djs>;
export const show_djs = wxyc_schema.table(
  'show_djs',
  {
    // No onDelete here: the deployed database has always been ON DELETE NO
    // ACTION for this FK (see the BS#2239 note on schedule.specialty_id
    // above). This is deliberately NOT the same resolution BS#1126 chose for
    // a different five FKs — do not add `{ onDelete: 'cascade' }` back
    // without re-reading BS#2239's reasoning.
    show_id: integer('show_id')
      .references(() => shows.id)
      .notNull(),
    dj_id: varchar('dj_id', { length: 255 })
      .references(() => user.id, { onDelete: 'cascade' })
      .notNull(),
    active: boolean('active').default(true),
  },
  (table) => [uniqueIndex('show_djs_show_id_dj_id_unique').on(table.show_id, table.dj_id)]
);

//create entry w/ ID 0 for regular shows
export type NewSpecialtyShow = InferInsertModel<typeof specialty_shows>;
export type SpecialtyShows = InferSelectModel<typeof specialty_shows>;

// Mirrors api.yaml `SpecialtyShowArtwork`: master (>= 3000 px) and wide (3:1 banner) are optional, so they are nullable.
export type SpecialtyShowArtwork = { square_url: string; master_url: string | null; wide_url: string | null };
// Mirrors api.yaml `SpecialtyShowSlot`. `day` 0 = Monday; `start_time` is an America/New_York wall-clock HH:MM.
export type SpecialtyShowSlot = {
  day: number;
  start_time: string;
  duration_minutes: number;
  cadence: 'weekly' | 'some_weeks' | 'last_of_month';
};

export const specialty_shows = wxyc_schema.table(
  'specialty_shows',
  {
    id: serial('id').primaryKey(),
    specialty_name: varchar('specialty_name', { length: 64 }).notNull(),
    description: text('description'),
    add_date: date('add_date').defaultNow().notNull(),
    // Moved by the BEFORE UPDATE trigger from migration 0201; the catalog's ETag derives from max(last_modified).
    last_modified: timestamp('last_modified', { withTimezone: true }).defaultNow().notNull(),
    // Stable public id (URLs, analytics, artwork paths). Never reused, so the index covers retired rows too.
    slug: varchar('slug', { length: 64 }).notNull(),
    short_name: varchar('short_name', { length: 32 }).notNull(),
    tagline: varchar('tagline', { length: 120 }),
    logs_playcuts: boolean('logs_playcuts').default(true).notNull(),
    default_spotlight_role: spotlightRoleEnum('default_spotlight_role'),
    // The request-line mode a show of this program starts from; NULL means `requests` (BS#3471).
    default_request_mode: requestLineModeEnum('default_request_mode'),
    artwork: jsonb('artwork').$type<SpecialtyShowArtwork>(),
    accent_color: char('accent_color', { length: 7 }),
    slots: jsonb('slots').$type<SpecialtyShowSlot[]>().default([]).notNull(),
    // Retired programs stay so old shows still resolve.
    active: boolean('active').default(true).notNull(),
  },
  (table) => [uniqueIndex('specialty_shows_slug_unique').on(table.slug)]
);

export const library_artist_view = wxyc_schema.view('library_artist_view').as((qb) => {
  return (
    qb
      .select({
        id: library.id,
        code_letters: artists.code_letters,
        code_artist_number: genre_artist_crossreference.artist_genre_code,
        // BS#2835: the slot's compilation section letter (migration 0186); NULL except on the lettered V/A slots.
        code_comp_letter: genre_artist_crossreference.code_comp_letter,
        code_number: library.code_number,
        // BS#2827: the release's volume letter (migration 0184).
        code_volume_letters: library.code_volume_letters,
        artist_name: artists.artist_name,
        alphabetical_name: artists.alphabetical_name,
        album_title: library.album_title,
        format_name: format.format_name,
        genre_name: genres.genre_name,
        // BS#2639: the id behind `genre_name`. The crossreference join below
        // already keys on `library.genre_id`, so `code_artist_number` above is
        // the artist's code IN this genre -- exposing the id is what lets a
        // consumer link a row to the card it names instead of collapsing a
        // multi-genre artist onto its lowest membership (BS#2637).
        genre_id: library.genre_id,
        rotation_bin: rotation.rotation_bin,
        add_date: library.add_date,
        label: library.label,
        label_id: library.label_id,
        on_streaming: library.on_streaming,
        album_artist: library.album_artist,
        plays: library.plays,
        artwork_url: library.artwork_url,
        discogs_artist_id: artists.discogs_artist_id,
        musicbrainz_artist_id: artists.musicbrainz_artist_id,
        wikidata_qid: artists.wikidata_qid,
        spotify_artist_id: artists.spotify_artist_id,
        apple_music_artist_id: artists.apple_music_artist_id,
        bandcamp_id: artists.bandcamp_id,
        // Keyed read for the artist_search_alias LATERAL JOIN (PR 5).
        artist_id: library.artist_id,
        // BS#1895 (Serialize discogsUnavailable / Not-on-Discogs epic #1280
        // sub-issue 5): the MD-set flag + optional rationale + server-write-only
        // recheck timestamp, so every read of `library_artist_view` can gate
        // rendering on it. Camelcased at the wire boundary (serializeLibraryArtistViewEntry).
        discogs_unavailable: library.discogs_unavailable,
        discogs_unavailable_note: library.discogs_unavailable_note,
        last_discogs_recheck_at: library.last_discogs_recheck_at,
        // BS#2476 (Rotation Admin epic, backend B6): the physical card the
        // active rotation row is filed under. Sourced from the SAME
        // CURRENT_DATE-filtered `rotation` LEFT JOIN that already populates
        // `rotation_bin` — never a second rotation subquery with its own date
        // logic — so `card_id` can only be non-null while the row is actively
        // rotating, and always names the same rotation row `rotation_bin` does.
        // Wrapped in `sql...as()` rather than selected as the bare column: a
        // bare `Column` reference carries its own baked-in name ("id") into the
        // view's CREATE VIEW SQL regardless of this select object's key, which
        // collides with `library.id` (already unaliased "id" above) and trips
        // Postgres's "column 'id' specified more than once". drizzle-kit
        // requires a raw `sql` field used this way to declare its own alias.
        card_id: sql<number | null>`${rotation_cards.id}`.as('rotation_card_id'),
        // The card's OWN bin, distinct from `rotation_bin` above. The two are
        // equal by a service-layer invariant only (BS#2472's 409 validation, no
        // DB constraint), so reads carry the card's own coordinate rather than
        // deriving it from the rotation row — a mismatched row then surfaces as
        // a mismatch instead of silently pointing DJs at the wrong bin.
        card_bin: rotation_cards.bin,
        card_number: rotation_cards.number,
        card_name: rotation_cards.name,
      })
      .from(library)
      .innerJoin(artists, eq(artists.id, library.artist_id))
      .innerJoin(format, eq(format.id, library.format_id))
      .innerJoin(genres, eq(genres.id, library.genre_id))
      .innerJoin(
        genre_artist_crossreference,
        and(
          eq(genre_artist_crossreference.artist_id, library.artist_id),
          eq(genre_artist_crossreference.genre_id, library.genre_id)
        )
      )
      // DELIBERATE hand-typed copy of the canonical active predicate
      // (`rotationActiveSql()` above) — the ONE allowed besides the definition
      // (pinned by tests/unit/database/schema.rotation-active-predicate.test.ts).
      // This spelling is frozen into the deployed database: migration 0166's
      // applied DDL materialized the view from these exact bytes, so editing
      // this TS mirror (even to consume the runtime fragment) would change
      // nothing in production until a view migration re-CREATEs it — worse, it
      // would make this mirror silently disagree with the deployed view.
      // Changing the predicate here requires a new view migration.
      .leftJoin(
        rotation,
        sql`${rotation.album_id} = ${library.id} AND (${rotation.kill_date} > CURRENT_DATE OR ${rotation.kill_date} IS NULL)`
      )
      .leftJoin(rotation_cards, eq(rotation_cards.id, rotation.card_id))
  );
});
// Derived from the view so a column added to its `.select({...})` appears here with no second edit.
// `legacy_release_id` is optional: it is not on `library_artist_view` until #2129 adds it, and every
// base-table projection that populates this type today (BS#2128) supplies it.
export type LibraryArtistViewEntry = typeof library_artist_view.$inferSelect & { legacy_release_id?: number | null };

// Per-album play count, aggregated from `flowsheet` track entries. The MV is
// created and indexed by migration 0059, refreshed periodically by
// `apps/backend/services/album-plays-refresh.service.ts`. Declared with
// `.existing()` because we own the SQL via the migration; this entry exists
// so drizzle-kit drift detection treats the MV as known and so the search
// service can reference its columns through Drizzle.
export const album_plays = wxyc_schema
  .materializedView('album_plays', {
    album_id: integer('album_id').notNull(),
    plays: integer('plays').notNull(),
  })
  .existing();

/**
 * Attribution-corrected, master-collapsed catalog popularity (BS#1486 Phase-2
 * Track 2 / #1492). One row per logical album, keyed by `logical_album_key`:
 *
 *   - `master:<discogs_master_id>`  — the dominant case; collapses every
 *     library pressing AND every resolved free-text play of one logical album.
 *     Derived from `library.canonical_entity_id` (`discogs:master:<id>` for
 *     ~90% of resolved rows) and `flowsheet_freetext_resolution.discogs_master_id`.
 *   - `release:<discogs_release_id>` — master-less fallback (one-offs,
 *     self-released) so a release is never lost when it has no master.
 *   - `library:<library_id>`        — linked-but-unresolved fallback
 *     (`library.canonical_entity_id IS NULL`) so a played library row's plays
 *     are never lost even though it can't collapse to a Discogs identity.
 *
 * `plays = linked_plays + freetext_plays`. `linked_plays` counts `flowsheet`
 * track rows carrying an `album_id` FK (resolved through `library`);
 * `freetext_plays` counts the ~43% unlinked plays fuzzy-matched to a
 * release/master via `flowsheet_freetext_resolution` (Track 1). Unlike the
 * linked-only, per-pressing `album_plays` MV, this collapses pressings and
 * folds in the free-text plays that MV cannot see.
 *
 * Populated as a plain TABLE (not a materialized view) by
 * `apps/backend/services/album-popularity-refresh.service.ts`: the free-text
 * leg requires TS-side normalization (`normalizeArtistName` +
 * `normalizeAlbumTitle`) to key raw flowsheet text against the resolution
 * table — work an MV's single SQL SELECT cannot express. Migration 0107
 * creates it empty; the refresh service rebuilds it on a cadence.
 * `representative_library_id` is a display join target (a canonical pressing)
 * for Track 3's export; NULL for free-text-only keys with no library row.
 */
export type NewAlbumPopularity = InferInsertModel<typeof album_popularity>;
export type AlbumPopularity = InferSelectModel<typeof album_popularity>;
export const album_popularity = wxyc_schema.table('album_popularity', {
  logical_album_key: text('logical_album_key').primaryKey(),
  plays: integer('plays').notNull(),
  linked_plays: integer('linked_plays').notNull().default(0),
  freetext_plays: integer('freetext_plays').notNull().default(0),
  representative_library_id: integer('representative_library_id'),
});

export const rotation_library_view = wxyc_schema.view('rotation_library_view').as((qb) => {
  return qb
    .select({
      library_id: library.id,
      rotation_id: rotation.id,
      label: library.label,
      label_id: library.label_id,
      rotation_bin: rotation.rotation_bin,
      album_title: library.album_title,
      artist_name: artists.artist_name,
      alphabetical_name: artists.alphabetical_name,
      kill_date: rotation.kill_date,
    })
    .from(library)
    .innerJoin(rotation, eq(library.id, rotation.album_id))
    .innerJoin(artists, eq(artists.id, library.artist_id));
});

// User activity tracking (for anonymous users)
export const user_activity = pgTable('user_activity', {
  userId: varchar('user_id', { length: 255 })
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  requestCount: integer('request_count').notNull().default(0),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export type UserActivity = InferSelectModel<typeof user_activity>;
export type NewUserActivity = InferInsertModel<typeof user_activity>;

// Anonymous device tracking for song requests (legacy - to be deprecated)
export const anonymous_devices = pgTable(
  'anonymous_devices',
  {
    id: serial('id').primaryKey(),
    deviceId: varchar('device_id', { length: 255 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    blocked: boolean('blocked').notNull().default(false),
    blockedAt: timestamp('blocked_at', { withTimezone: true }),
    blockedReason: text('blocked_reason'),
    requestCount: integer('request_count').notNull().default(0),
  },
  (table) => [uniqueIndex('anonymous_devices_device_id_key').on(table.deviceId)]
);

export type AnonymousDevice = InferSelectModel<typeof anonymous_devices>;
export type NewAnonymousDevice = InferInsertModel<typeof anonymous_devices>;

// Station self-signup passcode (station-signup-schema plan step 1). Unprefixed
// deliberately: auth_ marks better-auth-managed tables (auth_user, auth_session,
// auth_verification, auth_jwks); this table is ours, alongside the other
// hand-rolled auth-adjacent tables above (anonymous_devices in 0024,
// user_activity in 0025) — an auth_ prefix here would misrepresent ownership.
export const station_passcode = pgTable(
  'station_passcode',
  {
    id: varchar('id', { length: 255 }).primaryKey(),
    codeEncrypted: text('code_encrypted').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: varchar('created_by', { length: 255 }).references(() => user.id, { onDelete: 'set null' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedReason: text('revoked_reason'),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    useCount: integer('use_count').notNull().default(0),
    maxUses: integer('max_uses').notNull().default(25),
  },
  // FK referencing-side index — see auth_user_self_signup_reviewed_by_idx for
  // the full reasoning. Deleting the manager who cut a passcode would otherwise
  // sequentially scan station_passcode to satisfy ON DELETE SET NULL.
  (table) => [index('station_passcode_created_by_idx').on(table.createdBy)]
);

export type StationPasscode = InferSelectModel<typeof station_passcode>;
export type NewStationPasscode = InferInsertModel<typeof station_passcode>;

// Station self-signup attempt log: cooldown state + audit trail for the
// passcode gate. Composite (outcome, attempted_at) index rather than
// attempted_at alone — every cooldown read is STATION-WIDE (the cooldown is
// global, never per-IP: see the ip_hash comment below) and filters on outcome
// first (the in-window failure count, the MAX(attempted_at) WHERE outcome =
// 'cooldown_cleared' floor, and the once-per-window cooldown_refused check),
// and an attempted_at-only index would leave all three scanning a table that
// grows with the attack. No read filters on ip_hash, which is why no index
// covers it.
export const station_signup_attempt = pgTable(
  'station_signup_attempt',
  {
    id: varchar('id', { length: 255 }).primaryKey(),
    attemptedAt: timestamp('attempted_at', { withTimezone: true }).notNull().defaultNow(),
    // AUDIT ONLY — never a cooldown grouping key. See the "not a grouping key"
    // paragraph below before writing any read against this column.
    //
    // KEYED hash, not a bare digest: the first 16 lowercase hex characters of
    // HMAC-SHA256(key, canonicalClientIp). Fully specified, because every part
    // of this is a decision a reimplementation could get wrong silently:
    //
    // 1. WHICH IP. The client IP is the value of the nginx-set `X-Real-IP`
    //    request header. Never `X-Forwarded-For`, and never the bare socket.
    //    Behind this deployment's nginx, `req.socket.remoteAddress` is nginx's
    //    own upstream address — the SAME string for every client — so hashing
    //    it would write one constant into every row, destroying the column's
    //    entire information content with no test going red and no error
    //    logged. XFF is out for the opposite reason: nginx appends to it
    //    rather than replacing it, so a caller can spoof the first element.
    //    This is the same header better-auth is pinned to by
    //    `advanced.ipAddress.ipAddressHeaders: ['x-real-ip']`
    //    (shared/authentication/src/auth.definition.ts) and the same one
    //    `rateLimitKeyFromRequest` resolves (apps/auth/rate-limit-key.ts:9-14).
    //    BS#774 and BS#1048 are the two times this repo got it wrong; treat
    //    the header as the single source of client IP, here as everywhere.
    //
    // 2. CANONICALIZATION, so that two spellings of one address cannot hash
    //    apart: trim surrounding whitespace, lowercase, and reduce an
    //    IPv4-mapped IPv6 address to its dotted quad (`::ffff:1.2.3.4` and
    //    `1.2.3.4` are one address and must produce one hash — without this
    //    step the "equal IPs hash equal" property below is simply false).
    //    Hash the canonical string's UTF-8 bytes.
    //
    // 3. THE KEY. `STATION_SIGNUP_IP_HMAC_KEY`, held server-side beside the
    //    passcode's `STATION_PASSCODE_KEY` in the EC2 host's .env, and read as
    //    64 hex characters decoded to 32 raw bytes (`Buffer.from(key, 'hex')`)
    //    — one encoding, stated, so a base64 key and a hex key cannot both
    //    "work" and produce two different hash spaces for one address. A value
    //    that does not decode to exactly 32 bytes is a configuration error.
    //
    // 4. FAILURE MODES, which differ deliberately from the passcode's. The
    //    DERIVATION fails closed: never fall back to an unkeyed digest, since
    //    a plain sha256 of an IP is not a privacy control at all (IPv4's 2^32
    //    keyspace is exhaustively invertible on a laptop in seconds, making an
    //    unkeyed digest a raw IP with extra steps). But the REQUEST does not:
    //    a missing key, an absent header, or a value `net.isIP()` rejects
    //    writes NULL here — which is why the column is nullable — and the
    //    signup proceeds. Refusing a walk-in DJ over an audit-only column
    //    would be exactly the "control room is locked out" failure the epic
    //    (BS#2365) forbids, and the misconfiguration belongs at startup, where
    //    BS#2359 should surface it loudly the way create-auto-dj-user.ts:44-49
    //    surfaces its own missing var.
    //
    // What the key buys: a leaked dump or RDS snapshot yields nothing
    // invertible. It does not survive host compromise, where the .env and the
    // rows are both in hand — the same boundary BS#2359's passcode encryption
    // draws.
    //
    // NOT A GROUPING KEY. The signup cooldown is STATION-GLOBAL: it counts
    // `passcode_fail` rows table-wide within a window and never partitions by
    // source. A per-IP limiter was considered and explicitly REJECTED for this
    // feature (BS#2365) because every legitimate user shares one IP — the
    // control-room computer — so three DJs fumbling a hand-copied code would
    // lock the whole room out during a break with no manager on site. This
    // column is therefore read only after the fact, by a human asking what an
    // attack looked like or who revealed the code; nothing on the request path
    // touches it. That is why there is deliberately no index on `ip_hash`, and
    // why the sole non-FK index here is (outcome, attempted_at), which serves
    // the station-wide reads described in the table header above. BS#2359 must
    // not key the cooldown on this column: the grouping would be wrong, and no
    // index exists that could serve it.
    //
    // Being a pure function of (key, canonical IP), the derivation is stable —
    // equal client IPs produce equal hashes — which is what makes the column
    // groupable in a forensic query written days later. Rotating the key only
    // breaks correlation with rows written before the rotation, acceptable on
    // a log BS#2363 prunes at 30 days.
    //
    // Deliberately NOT the apps/auth/rate-limit-key.ts hashing recipe, despite
    // sharing that file's IP source: `rateLimitKeyFromRequest` returns a RAW
    // IP (the /56 prefix for IPv6) by design, and the 16-hex truncation there lives in `hashCredential`,
    // which is module-private and hashes session tokens and bearer credentials
    // — high-entropy secrets, where an unkeyed digest is sound and this whole
    // invertibility problem does not arise. Only the truncation width is
    // carried over, on purpose (collisions are irrelevant for an audit label,
    // and a short value limits what a leak yields), which is why this stays
    // varchar(16).
    //
    // Implemented by BS#2359; classified as a stored PII class in docs/pii.md
    // by BS#2360.
    ipHash: varchar('ip_hash', { length: 16 }),
    // Set only on manager actions (e.g. cooldown_cleared, passcode_revealed).
    actorUserId: varchar('actor_user_id', { length: 255 }).references(() => user.id, { onDelete: 'set null' }),
    // The station_passcode row this attempt resolved to. NULL whenever the
    // attempt resolved to no row: `cooldown_refused` and `cooldown_cleared`
    // never consult a passcode at all, and a mistyped code matches nothing —
    // which is exactly why the cooldown counts attempt rows instead of
    // incrementing a per-passcode counter (BS#2359). Populated for
    // `passcode_ok` and `passcode_revealed`. ON DELETE SET NULL so pruning a
    // passcode row cannot delete the attempts recorded against it — the
    // attempt log is the audit trail and the cooldown's own input.
    //
    // SETTLED by BS#2359, which owns the sole writer
    // (shared/authentication/src/station-passcode.ts — see
    // STATION_SIGNUP_OUTCOMES there, the authoritative list). This note was
    // previously OPEN, on the grounds that `passcode_fail` was the only
    // failure token and therefore had to cover both "matched nothing" and
    // "matched a row that was expired, revoked, or at its use cap". It no
    // longer does: the vocabulary grew to ten tokens, of which
    // `passcode_expired`, `passcode_revoked` and `passcode_exhausted` each
    // matched a real row and carry its id here.
    //
    // `passcode_fail` implies NULL IS now an invariant of the writer, and so
    // does `passcode_unverifiable` (an undecryptable row makes the submitted
    // code's status unknowable, so attributing it to a row would be a guess).
    // Set for `passcode_ok`, `passcode_revealed`, `passcode_expired`,
    // `passcode_revoked`, `passcode_exhausted` and `signup_identity_taken`
    // (BS#2378: a matched code that then met a taken email or username);
    // NULL for `passcode_fail`, `passcode_unverifiable`, `cooldown_refused`
    // and `cooldown_cleared`.
    //
    // Still no CHECK constraint, deliberately, and that part did not change:
    // the table has exactly one writer, which enforces the vocabulary as a
    // TypeScript union, so a CHECK would cost a migration now and another on
    // every future token to catch the same misspelling class the compiler
    // already catches. `passcode_unverifiable` and
    // `signup_identity_taken` (21 chars each) are the longest tokens and fit
    // `varchar(24)` — an eleventh token longer than that is the one change
    // here that would need a migration.
    passcodeId: varchar('passcode_id', { length: 255 }).references(() => station_passcode.id, {
      onDelete: 'set null',
    }),
    outcome: varchar('outcome', { length: 24 }).notNull(),
  },
  (table) => [
    index('station_signup_attempt_outcome_attempted_at_idx').on(table.outcome, table.attemptedAt),
    // FK referencing-side indexes — see auth_user_self_signup_reviewed_by_idx.
    // Without these, deleting one auth_user or one station_passcode row
    // sequentially scans the attempt log, which is the table that grows with an
    // attack.
    index('station_signup_attempt_actor_user_id_idx').on(table.actorUserId),
    index('station_signup_attempt_passcode_id_idx').on(table.passcodeId),
  ]
);

export type StationSignupAttempt = InferSelectModel<typeof station_signup_attempt>;
export type NewStationSignupAttempt = InferInsertModel<typeof station_signup_attempt>;

// Account-modification audit trail (parent epic #2534, substrate issue
// #2536). Records who triggered an account modification, to whom, when, and
// whether it succeeded — post-incident forensics first, institutional
// accountability (impersonation, PII bulk reads) second, no before/after
// value capture. Unprefixed (`account_audit_event`, not `auth_*`) for the
// same reason `station_passcode` is unprefixed: this is ours, not
// better-auth's, and stays outside the CLAUDE.md auth-tables sentinel list.
//
// NO FKs on actor_user_id / impersonator_user_id / subject_user_id, and this
// is deliberate, not an oversight: `admin/remove-user` is itself an audited
// action, and an `ON DELETE SET NULL` (the station_signup_attempt precedent)
// would let a manager who deletes a user also erase themselves as actor from
// every prior event touching that user. The `library_*` history tables'
// governing rule applies instead — "a cascade or set-null would destroy or
// anonymize exactly the record someone is auditing" — not
// station_signup_attempt's SET NULL, which is affordable there only because
// those rows expire at 30 days. Ids become opaque pseudonymous tombstones
// after a referenced user is deleted, which is PII-deletion-compatible.
//
// Indexes: (subject_user_id, occurred_at) and (actor_user_id, occurred_at)
// only. Deliberately NO standalone (occurred_at) index, documented here the
// way station_signup_attempt documents its own omission above: the table is
// write-mostly and — limiter-bounded on the public paths, a handful of
// privileged ops per week — stays in the thousands of rows, so the daily
// prune's range scan is a cheap seq scan and a third index would tax every
// write for a query with no caller. Add it later if volume proves otherwise.
// BS#2554 bounds exactly ONE of the surfaces that can invalidate this
// premise, not the last one: `/auth/admin/*` shipped with no limiter of any
// kind, so an anonymous loop against a known admin path could mint a row
// per request with nothing bounding volume. `apps/auth/app.ts`'s dedicated
// `adminPrefixRateLimit` (100/15min/IP, its own instance) now caps that
// surface at ~400 rows/hour/IP. That is NOT "same as every other write path
// here" — the other tiers run 10/15min (~40/hr), 30/min (~1800/hr), and
// 120/min (~7200/hr), each a different number, and the fourteen
// authenticated flat mounts this table also audits (`/change-password`,
// `/change-email`, `/update-user`, `/delete-user`, and the ten
// `/organization/*` mutations dispatched by `mountAuthenticatedAccountAudit`
// in `apps/auth/app.ts`) carry no limiter at all — still the exact defect
// class BS#2554 fixed for the admin prefix, just not yet fixed for them.
// And even on the one surface it does bound, 400/hour/IP against this
// table's 730-day default retention
// (`ACCOUNT_AUDIT_EVENT_DEFAULT_RETENTION_DAYS`, `account-audit.ts`) is
// ~9.6k rows/day sustained from a single IP at the cap, before counting a
// distributed source at all — the "stays in the thousands of rows" premise
// above is not restored by this limiter alone. BS#2604 closes the fourteen
// paths this comment used to call still-open: `/auth/change-password`,
// `/auth/change-email`, `/auth/update-user`, `/auth/delete-user`, and the
// ten `/auth/organization/*` mutations each now sit behind their own
// dedicated `apps/auth/app.ts` limiter (60s/300, 15min/200, and 15min/300
// respectively) instead of none. Every AUTHENTICATED flat mount this table
// audits is now rate-limited; the premise above is still not measured true
// (these bounds are sized from UI-emittable volume plus margin, not from
// observed load — see the BS#2604 limiters' own comments), just no longer
// contradicted by an outright-unbounded surface on that half of the table.
//
// Two things still not fixed, so "every flat mount" above deliberately says
// "authenticated": (1) `/auth/reset-password` (`apps/auth/audit-coverage.ts`,
// public, `resolveActor: false`) has no Express-layer limiter of any kind —
// only its OTP sibling `/auth/email-otp/reset-password` does — so an
// anonymous loop against it (it takes a reset token) still mints one row
// per request, unbounded. (2) even where a public flat mount IS rate
// limited, that limiter does not bound this table's write volume the way
// the BS#2604 limiters do for the authenticated half: `mountPublicAccountAudit`
// registers AHEAD of every public-path rate limiter in `apps/auth/app.ts`
// (deliberately — resolving a session there would be a pre-limit DB-read
// DoS amplifier), so a throttled request still runs the audit dispatch
// first and its `finish` listener still fires with `outcome: 429` once the
// limiter downstream rejects it — the row gets written regardless. Rate
// limiting a public path bounds handler-layer cost on that path; it does
// not bound this table's INSERT volume the way it does on the authenticated
// side, where the limiter runs first. Revisit if the standalone index is
// ever needed.
export const account_audit_event = pgTable(
  'account_audit_event',
  {
    id: varchar('id', { length: 255 }).primaryKey(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    // Path-derived dotted slug, e.g. 'admin.set-role', 'forget-password',
    // 'job.self-signup-downgrade'. See apps/auth/audit-coverage.ts (coverage
    // PR) for the authoritative action-name map.
    action: text('action').notNull(),
    // NULL = unauthenticated request or a job-sourced event.
    actorUserId: varchar('actor_user_id', { length: 255 }),
    // From auth_session.impersonatedBy when the actor was impersonating.
    impersonatorUserId: varchar('impersonator_user_id', { length: 255 }),
    // Best-effort resolution from the request body; NULL when unresolvable.
    subjectUserId: varchar('subject_user_id', { length: 255 }),
    // Raw HTTP status code. Jobs (source='job') use 200.
    outcome: integer('outcome').notNull(),
    // Populated only for outcome >= 400 responses whose JSON body carries a
    // string `code` field (better-auth APIError codes, our typed Express
    // errors). NULL otherwise.
    errorCode: text('error_code'),
    // Keyed HMAC over the client IP, the station_signup_attempt recipe
    // (deriveStationSignupIpHash, shared STATION_SIGNUP_IP_HMAC_KEY). NULL
    // for jobs, or when derivation fails (fails closed, never an unkeyed
    // digest — see the ip_hash comment on station_signup_attempt above).
    ipHash: varchar('ip_hash', { length: 16 }),
    // 'http' | 'job' — an open string column rather than a pgEnum, matching
    // the vocabulary tradeoff documented on station_signup_attempt.outcome:
    // this table has few writers, all in this codebase, so a TypeScript
    // union enforces the vocabulary at compile time without a migration
    // for every future source.
    source: text('source').notNull(),
  },
  (table) => [
    index('account_audit_event_subject_user_id_occurred_at_idx').on(table.subjectUserId, table.occurredAt),
    index('account_audit_event_actor_user_id_occurred_at_idx').on(table.actorUserId, table.occurredAt),
  ]
);

export type AccountAuditEvent = InferSelectModel<typeof account_audit_event>;
export type NewAccountAuditEvent = InferInsertModel<typeof account_audit_event>;

// Cross-cache-identity substrate (§3.2 of the library-hook-canonicalization
// plan). Three empty tables behind `BS_USE_LIBRARY_IDENTITY=false`. No writers
// or readers reference these in this PR — backfill (§4 step 2) and the
// dual-table writer (§3.2.2.2) ship in follow-up PRs under epic E2-BS (#663).
//
// Naming convention:
//   - `library_identity`         — main row, one per library row (denormalized convenience view)
//   - `library_identity_source`  — sidecar, one row per (library_id, source) — per-source-of-truth detail
//   - `library_identity_history` — supersedure log, one row per superseded decision
//
// The `library_identity.distinct_unresolved_sources` STORED generated column
// is the audit-view helper described in §3.2; it counts how many of the eight
// known sources are still NULL on this row.

export const library_identity = wxyc_schema.table(
  'library_identity',
  {
    library_id: integer('library_id')
      .primaryKey()
      .references(() => library.id),
    discogs_master_id: integer('discogs_master_id'),
    discogs_release_id: integer('discogs_release_id'),
    musicbrainz_release_group_mbid: uuid('musicbrainz_release_group_mbid'),
    musicbrainz_release_mbid: uuid('musicbrainz_release_mbid'),
    musicbrainz_recording_mbid: uuid('musicbrainz_recording_mbid'),
    wikidata_qid: text('wikidata_qid'),
    spotify_id: text('spotify_id'),
    apple_music_id: text('apple_music_id'),
    last_verified_at: timestamp('last_verified_at', { withTimezone: true }).notNull(),
    method: text('method').notNull(),
    confidence: real('confidence').notNull(),
    agreement_sources: text('agreement_sources'),
    notes: text('notes'),
    distinct_unresolved_sources: integer('distinct_unresolved_sources').generatedAlwaysAs(
      sql`(
        (CASE WHEN "discogs_master_id" IS NULL THEN 1 ELSE 0 END)
      + (CASE WHEN "discogs_release_id" IS NULL THEN 1 ELSE 0 END)
      + (CASE WHEN "musicbrainz_release_group_mbid" IS NULL THEN 1 ELSE 0 END)
      + (CASE WHEN "musicbrainz_release_mbid" IS NULL THEN 1 ELSE 0 END)
      + (CASE WHEN "musicbrainz_recording_mbid" IS NULL THEN 1 ELSE 0 END)
      + (CASE WHEN "wikidata_qid" IS NULL THEN 1 ELSE 0 END)
      + (CASE WHEN "spotify_id" IS NULL THEN 1 ELSE 0 END)
      + (CASE WHEN "apple_music_id" IS NULL THEN 1 ELSE 0 END)
      )`
    ),
  },
  (table) => [
    check('library_identity_confidence_range', sql`${table.confidence} BETWEEN 0 AND 1`),
    index('library_identity_audit_idx').on(table.confidence, sql`${table.distinct_unresolved_sources} DESC`),
  ]
);

export type LibraryIdentity = InferSelectModel<typeof library_identity>;
export type NewLibraryIdentity = InferInsertModel<typeof library_identity>;

export const library_identity_source = wxyc_schema.table(
  'library_identity_source',
  {
    library_id: integer('library_id')
      .notNull()
      .references(() => library.id),
    source: text('source').notNull(),
    external_id: text('external_id').notNull(),
    method: text('method').notNull(),
    confidence: real('confidence').notNull(),
    last_verified_at: timestamp('last_verified_at', { withTimezone: true }).notNull(),
    boost_sources: text('boost_sources'),
    notes: text('notes'),
  },
  (table) => [
    primaryKey({ columns: [table.library_id, table.source] }),
    check('library_identity_source_confidence_range', sql`${table.confidence} BETWEEN 0 AND 1`),
  ]
);

export type LibraryIdentitySource = InferSelectModel<typeof library_identity_source>;
export type NewLibraryIdentitySource = InferInsertModel<typeof library_identity_source>;

/**
 * Supersedure audit log for `library_identity`. One row per superseded
 * identity resolution, snapshotting the state that was replaced.
 *
 * **`library_id` is deliberately dangling-tolerant, and as of BS#2112 it does
 * dangle in practice.** It is `integer().notNull()` with no `.references()`,
 * because a history row has to be able to outlive the `library` row it
 * describes — that is the point of an audit log, and a cascade or set-null
 * would destroy or anonymize exactly the record someone is auditing.
 * `DELETE /library/:id` (BS#2112) therefore leaves these rows alone: it
 * deletes `bins`, `library_identity`, and `library_identity_source` for the
 * release explicitly and lets the real FKs cascade, but the history rows stay
 * behind with a `library_id` that no longer resolves.
 *
 * So a reader joining this table to `library` should expect a LEFT JOIN to
 * miss, and should read a miss as "that release was hard-deleted", not as
 * corruption. Two other signals make that reading checkable rather than
 * inferred: `wxyc_schema.library_delete_denylist` carries a row for every
 * release the endpoint deleted (with the `library.id` it held at the time, in
 * `library_id`, plus who deleted it and when), and `jobs/library-call-number-
 * dedup`'s `FK_TARGETS` repoints this column to the survivor on a merge — so
 * a merge is not a source of dangling ids, only a delete is. There is no
 * cleanup job for the orphans and none is wanted; an orphan-scan over
 * `library.id` must exclude this table (and `album_popularity`, the other
 * FK-less reference) rather than treat its rows as findings.
 */
export const library_identity_history = wxyc_schema.table('library_identity_history', {
  history_id: serial('history_id').primaryKey(),
  library_id: integer('library_id').notNull(),
  // Snapshot of the per-row state at supersedure time. NOT FK-referenced to
  // `library` because we may need the history row to outlive the library
  // row's deletion for compliance / forensics.
  discogs_master_id: integer('discogs_master_id'),
  discogs_release_id: integer('discogs_release_id'),
  musicbrainz_release_group_mbid: uuid('musicbrainz_release_group_mbid'),
  musicbrainz_release_mbid: uuid('musicbrainz_release_mbid'),
  musicbrainz_recording_mbid: uuid('musicbrainz_recording_mbid'),
  wikidata_qid: text('wikidata_qid'),
  spotify_id: text('spotify_id'),
  apple_music_id: text('apple_music_id'),
  last_verified_at: timestamp('last_verified_at', { withTimezone: true }),
  method: text('method'),
  confidence: real('confidence'),
  agreement_sources: text('agreement_sources'),
  notes: text('notes'),
  // Supersedure metadata.
  superseded_at: timestamp('superseded_at', { withTimezone: true }).notNull().defaultNow(),
  superseded_reason: text('superseded_reason').notNull(),
  reason_category: text('reason_category'),
  archived_at: timestamp('archived_at', { withTimezone: true }),
});

export type LibraryIdentityHistory = InferSelectModel<typeof library_identity_history>;
export type NewLibraryIdentityHistory = InferInsertModel<typeof library_identity_history>;

/**
 * Source-agnostic cache of alias / variant / member strings for each WXYC
 * artist, populated by `jobs/artist-search-alias-consumer/` (artist-search-alias
 * plan PR 4) from LML's `POST /api/v1/artists/search-aliases/bulk` plus a
 * shadow-ingest of `library.alternate_artist_name`. Read by the catalog search
 * via a LATERAL JOIN keyed on `artist_id` (PR 5).
 *
 * The `source` column tags origin; new sources are additive (no schema
 * migration). Design + acceptance live in WXYC/Backend-Service#1264 and the
 * artist-search-alias plan referenced therein.
 *
 * Cascade behavior:
 *   - `artist_id` ON DELETE CASCADE — alias rows belong to the artist.
 *   - `related_artist_id` ON DELETE SET NULL — the related (alias/member)
 *     artist may be removed independently without orphaning the cache row.
 */
export const artist_search_alias = wxyc_schema.table(
  'artist_search_alias',
  {
    artist_id: integer('artist_id')
      .notNull()
      .references(() => artists.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    variant: text('variant').notNull(),
    related_artist_id: integer('related_artist_id').references(() => artists.id, {
      onDelete: 'set null',
    }),
    external_subject_id: text('external_subject_id'),
    external_object_id: text('external_object_id'),
    active: boolean('active'),
    method: text('method').notNull(),
    confidence: real('confidence').notNull(),
    last_verified_at: timestamp('last_verified_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({
      name: 'artist_search_alias_pkey',
      columns: [table.artist_id, table.source, table.variant],
    }),
    index('artist_search_alias_variant_trgm_idx').using('gin', sql`${table.variant} gin_trgm_ops`),
    check('artist_search_alias_confidence_range', sql`${table.confidence} BETWEEN 0 AND 1`),
    check('artist_search_alias_variant_nonblank', sql`length(trim(${table.variant})) > 0`),
  ]
);

export type ArtistSearchAlias = InferSelectModel<typeof artist_search_alias>;
export type NewArtistSearchAlias = InferInsertModel<typeof artist_search_alias>;

/**
 * Where a concert record came from. New values land when we add a new
 * ingestion path (Bandsintown live-fetch is kept OUT of this table because
 * its ToS forbids persistent caching — only sources we own go here).
 */
export const concertSourceEnum = wxyc_schema.enum('concert_source_enum', [
  'rhp_scrape', // Rockhouse Partners venue sites (catscradle.com, local506.com, ...)
  'triangle_shows', // triangle-shows pull ETL (jobs/triangle-shows-etl, BS#1589)
]);

/**
 * Lifecycle state of a concert. Listener-facing surfaces (the iOS app's
 * "On Tour" tab, the dj-site weekly digest) read this to grey out /
 * hide / strike through. The scraper writes `on_sale` by default and
 * promotes to `sold_out` / `cancelled` when the source page says so.
 */
export const concertStatusEnum = wxyc_schema.enum('concert_status_enum', [
  'on_sale',
  'sold_out',
  'cancelled',
  'rescheduled',
]);

/**
 * Live-music venues whose calendars we ingest. Seeded by each scraper's
 * venue config at first run; admin-editable thereafter (the seed key is
 * `slug`, which the scraper looks up to attach a `venue_id` to each
 * concert). Held separately from `concerts` because we want venue-level
 * facts (name, address, coords if we add them later) to live in one place
 * even when no upcoming concert references the venue.
 */
export const venues = wxyc_schema.table(
  'venues',
  {
    id: serial('id').primaryKey(),
    slug: varchar('slug', { length: 64 }).notNull(),
    name: varchar('name', { length: 128 }).notNull(),
    city: varchar('city', { length: 64 }).notNull(),
    state: varchar('state', { length: 32 }).notNull(),
    address: varchar('address', { length: 256 }),
    added_at: timestamp('added_at', { withTimezone: true }).defaultNow().notNull(),
    last_modified: timestamp('last_modified', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex('venues_slug_idx').on(table.slug)]
);

export type Venue = InferSelectModel<typeof venues>;
export type NewVenue = InferInsertModel<typeof venues>;

/**
 * One row per known upcoming or recent concert, multi-source.
 *
 * The same logical concert can have rows from multiple `source`s (e.g., an
 * `rhp_scrape` row plus a future `submission` row from a promoter). Dedup
 * is intentionally deferred to a read-time view so we keep an audit trail
 * of who told us what and when. Per-source uniqueness is enforced via
 * `(source, source_id)` so re-scrapes UPSERT in place.
 *
 * `headlining_artist_id` is best-effort — LML's canonical-entity coverage
 * is ~24% (see [[project_lml_entity_identity_state]]) so most rows ship
 * with a NULL id and just the raw name. The daily
 * `jobs/concerts-artist-resolver/` pass backfills the id without changing
 * the raw column. Touring artists absent from the WXYC library can never
 * get that FK; `headlining_discogs_artist_id` (BS#1614) is their parallel
 * resolution lane — a bare Discogs artist id minted by the offline LML
 * verify-before-mint pass (`jobs/concerts-artist-lml-resolver/`), with
 * `headlining_discogs_artist_id_source` as provenance and
 * `artist_resolve_attempted_at` as the attempt-at marker (docs/migrations.md
 * "Attempt-at markers"). Display always renders `headlining_artist_raw`;
 * the Discogs id is a curation/linkage signal, never display text.
 *
 * `raw_data` carries the source's original payload (the parsed schema.org
 * `Event` object for `rhp_scrape`) so we can forensically diff when the
 * source's format changes.
 *
 * `scraped_at` refreshes on every UPSERT — every row's scraped_at converges
 * to the last successful sweep, so MIN/MAX(scraped_at) both answer "when
 * did the scraper last run?" and can't answer "how long has the scraper
 * been running steadily?". `first_scraped_at` is the forward-only anchor
 * for that latter question — added in migration 0093 (BS#1385), held
 * constant across re-UPSERTs by the writer's omission from the ON CONFLICT
 * `set` clause. Pre-existing rows backfilled at migration apply time carry
 * the DEFAULT now() evaluated then, NOT their original scrape time; the
 * column is meaningful only for rows inserted after migration 0093 applied
 * in the current environment. Downstream consumers asking "≥30 days
 * steady?" must filter against the migration's per-env apply timestamp
 * rather than treat backfilled rows as real first-scrape moments.
 *
 * Date semantics (migration 0112, BS#1589): `starts_on` is the venue-local
 * (America/New_York) calendar date and the NOT NULL windowing column —
 * "upcoming" queries filter on it. `starts_at` is the exact instant and is
 * nullable: many `triangle_shows` events are date-only and we never
 * fabricate times. Whenever `starts_at` is set, the DB derives `starts_on`
 * from it via the `concerts_derive_starts_on` BEFORE trigger (0112), so an
 * UPDATE moving the instant across midnight can't leave a stale calendar
 * date; date-only rows pass through with the writer-supplied `starts_on`.
 * Query note for Phase 2: range predicates on `starts_at` never match
 * null-`starts_at` rows (SQL NULL semantics — the btree indexes themselves
 * do store NULLs), so date-window queries must filter on `starts_on`; the
 * curated feed reads the `starts_on`-first partial index.
 *
 * `removed_at` (triangle_shows only): mirrors the source's soft tombstone —
 * set when the source stamps it, cleared when a delisted event reappears.
 * It is an observation ("the venue stopped advertising this"), never
 * inferred from absence-from-snapshot: source rows hard-delete 7 days past
 * their date, so some rows age out with `removed_at` never observed, which
 * is fine because `starts_on` windowing retires them from any feed.
 *
 * `triangle_shows` keying: `source_id = '<venue_slug>:' + source_key`.
 * triangle-shows' `source_key` is unique only per-venue (its unique index
 * is `(venue_id, source_key)`; VenuePilot ids are small integers that
 * collide across venues), so the venue qualifier is load-bearing. Max
 * length ~1201 chars (source slug String(100) + ':' + key String(1100);
 * in practice the ETL's startup assertion caps ingested slugs at 64 to fit
 * `venues.slug`, giving ~1165) — why `source_id` is `text`, not
 * varchar(256).
 */
export const concerts = wxyc_schema.table(
  'concerts',
  {
    id: serial('id').primaryKey(),
    source: concertSourceEnum('source').notNull(),
    source_id: text('source_id').notNull(),
    venue_id: integer('venue_id')
      .notNull()
      .references(() => venues.id, { onDelete: 'restrict' }),
    // Venue-local calendar date; the windowing column. See table JSDoc.
    starts_on: date('starts_on').notNull(),
    // Exact instant; NULL for date-only events (no fabricated times).
    starts_at: timestamp('starts_at', { withTimezone: true }),
    doors_at: timestamp('doors_at', { withTimezone: true }),
    headlining_artist_raw: varchar('headlining_artist_raw', { length: 256 }).notNull(),
    // Event name as the source displays it, when distinct from the artist.
    title: text('title'),
    headlining_artist_id: integer('headlining_artist_id').references(() => artists.id, {
      onDelete: 'set null',
    }),
    // Discogs artist id for the headliner, resolved from
    // `headlining_artist_raw` by the offline LML verify-before-mint pass
    // (BS#1614, `jobs/concerts-artist-lml-resolver/`). External id, no FK —
    // `album_metadata.discogs_artist_id` precedent. NULL until resolved.
    headlining_discogs_artist_id: integer('headlining_discogs_artist_id'),
    // Provenance for `headlining_discogs_artist_id`, à la
    // `rotation.discogs_release_id_source` — but TEXT with a documented
    // vocabulary instead of a pgEnum, because the 0109 saga showed each
    // enum-value addition costs its own migration. Values so far:
    //   'lml_artist_resolve' — jobs/concerts-artist-lml-resolver via LML#759.
    headlining_discogs_artist_id_source: text('headlining_discogs_artist_id_source'),
    // Attempt-at marker (docs/migrations.md "Attempt-at markers"): stamped
    // when LML RESPONDED for this row's name (resolved / ambiguous /
    // not_found), left NULL on `escalation_unavailable` and transport errors
    // so those rows stay immediately retryable. The resolver job re-attempts
    // NULL rows and no-match rows past a TTL.
    artist_resolve_attempted_at: timestamp('artist_resolve_attempted_at', { withTimezone: true }),
    supporting_artists_raw: text('supporting_artists_raw')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    ticket_url: text('ticket_url'),
    image_url: text('image_url'),
    // The venue's own event-detail page (distinct from ticket_url, which is
    // often a third-party seller). Nullable — many rows have no known venue
    // page. Surfaced on the Concert read model so the iOS CTA can prefer the
    // venue page over the ticket link (BS#1609).
    event_url: text('event_url'),
    // Dollars. free events carry price_min = 0 (status maps to on_sale).
    price_min: numeric('price_min', { precision: 8, scale: 2 }),
    price_max: numeric('price_max', { precision: 8, scale: 2 }),
    age_restriction: varchar('age_restriction', { length: 50 }),
    status: concertStatusEnum('status').notNull().default('on_sale'),
    // Source-observed soft tombstone; cleared on reappearance. See JSDoc.
    removed_at: timestamp('removed_at', { withTimezone: true }),
    raw_data: jsonb('raw_data').notNull(),
    scraped_at: timestamp('scraped_at', { withTimezone: true }).notNull(),
    // INSERT-only scraper-stability anchor — writer omits from ON CONFLICT
    // set so re-UPSERTs preserve the insert moment. See BS#1385 (migration
    // 0093) and the table JSDoc above for the full rationale.
    first_scraped_at: timestamp('first_scraped_at', { withTimezone: true }).defaultNow().notNull(),
    // Denormalized curated-feed flag (migration 0128, BS#1759, parent
    // #1618). Maintained by `jobs/concerts-artist-resolver`'s support
    // sync/resolve step (BS#1760): true when at least one `role='support'`
    // row for this concert has a resolved `artist_id` or
    // `discogs_artist_id`. Migration 0129 (BS#1762) widens
    // `concerts_curated_starts_on_idx` to read it as a third curated-OR
    // term — see that index's comment below.
    has_resolved_support: boolean('has_resolved_support').notNull().default(false),
    // The source's live-music classifier verdict (triangle_shows only). NULL
    // means the source does not classify (rhp_scrape rows, older feeds); a
    // heuristic, so stored for consumers to weigh rather than filtered on here.
    is_live_music: boolean('is_live_music'),
    last_modified: timestamp('last_modified', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('concerts_source_source_id_idx').on(table.source, table.source_id),
    index('concerts_venue_starts_at_idx').on(table.venue_id, table.starts_at),
    index('concerts_headlining_artist_starts_at_idx').on(table.headlining_artist_id, table.starts_at),
    // Curated-feed path (Phase 2's GET /concerts?curated=true): resolver-
    // stamped — catalog FK on the headliner, OR a Discogs id on the
    // headliner, OR a resolved support act — three lanes count (BS#1614 +
    // BS#1762) — not tombstoned, windowed by calendar date. starts_on-first
    // because starts_at is nullable post-0112 (BS#1570 correction 4). The
    // predicate must stay an exact textual twin of `buildWhere`'s curated
    // branch in apps/backend/services/concerts.service.ts or the planner
    // stops matching the partial index. Migration 0129 (BS#1762) widened
    // this from the two-term form (migration 0116, BS#1614) to also read
    // `has_resolved_support` (migration 0128, BS#1759) once its
    // sync/resolve writer (BS#1760) gave the column real data.
    index('concerts_curated_starts_on_idx')
      .on(table.starts_on)
      .where(
        sql`(${table.headlining_artist_id} IS NOT NULL OR ${table.headlining_discogs_artist_id} IS NOT NULL OR ${table.has_resolved_support}) AND ${table.removed_at} IS NULL`
      ),
    // Default (uncurated) feed path (Phase 2's GET /concerts): non-tombstoned
    // rows windowed by calendar date, ordered by (starts_on, id). The curated
    // partial index above can't serve this path (its predicate requires a
    // resolved headliner), so the default feed would seq-scan without this.
    // Partial on `removed_at IS NULL` to match every read path's tombstone
    // filter and keep the index tight. (starts_on, id) mirrors the ORDER BY.
    index('concerts_active_starts_on_id_idx')
      .on(table.starts_on, table.id)
      .where(sql`${table.removed_at} IS NULL`),
  ]
);

export type Concert = InferSelectModel<typeof concerts>;
export type NewConcert = InferInsertModel<typeof concerts>;

/**
 * Role of a performer on a concert bill. Both values are declared, but only
 * `support` rows are written by the sync/resolve slice that consumes this
 * table (migration 0128, BS#1759, parent #1618) — the headliner stays
 * denormalized on `concerts.headlining_artist_raw` /
 * `headlining_artist_id` / `headlining_discogs_artist_id`. `headliner` is a
 * forward seam, not dual-written speculatively.
 */
export const concertPerformerRoleEnum = wxyc_schema.enum('concert_performer_role_enum', ['headliner', 'support']);

/**
 * Per-performer identity rows for a concert bill — the FK substrate for
 * support-act resolution (migration 0128, BS#1759, parent #1618, On Tour
 * epic #1588). One row per `(concert_id, role, raw_name)`; a concert with
 * three support acts gets three `support` rows.
 *
 * Resolution mirrors the two-lane shape already established on
 * `concerts.headlining_*`:
 *
 *   - `artist_id` is the Phase-B pure-SQL strict/alias resolve target — FK
 *     to the WXYC library `artists` table, ON DELETE SET NULL so a deleted
 *     artist row doesn't take the performer row with it.
 *   - `discogs_artist_id` is the Phase-D LML verify-before-mint target for
 *     performers absent from the library — a bare external id with NO FK
 *     (mirrors `concerts.headlining_discogs_artist_id` /
 *     `album_metadata.discogs_artist_id`).
 *   - `discogs_artist_id_source` is provenance for `discogs_artist_id`;
 *     TEXT with a documented vocabulary rather than a pgEnum (the 0109
 *     saga: each enum-value addition costs its own migration).
 *   - `artist_resolve_attempted_at` is an attempt-at marker
 *     (docs/migrations.md "Attempt-at markers") that binds ONLY the
 *     Phase-D LML arm — byte-identical semantics to
 *     `concerts.artist_resolve_attempted_at`: stamped when LML RESPONDED
 *     (resolved / ambiguous / not_found), left NULL on
 *     `escalation_unavailable` and transport errors so those rows stay
 *     immediately retryable. The Phase-B strict/alias arm carries no
 *     marker, matching today's `concerts-artist-resolver`.
 *
 * `removed_at` is a soft-tombstone for array-shrink: when a re-sync drops a
 * previously-seen support act from the source bill, the row is tombstoned
 * rather than deleted so capture/resolve history survives a source flap.
 *
 * `UNIQUE(concert_id, role, raw_name)` is both the sync upsert target and a
 * backstop — capture/sync dedupe normalizes names insensitively before
 * insert, so two raw variants that normalize equal simply resolve to the
 * same `artist_id` rather than colliding on the constraint. The unique
 * index's leading `concert_id` column serves the embed/sync join; a
 * standalone index is deliberately omitted (add a partial
 * `(concert_id) WHERE role='support' AND removed_at IS NULL AND artist_id
 * IS NULL` only if a later slice's EXPLAIN shows the resolver candidate
 * scan needs it — the active-support set is small).
 *
 * DDL-only substrate (this migration, no writer yet). The sync/resolve
 * slice and the curated-feed slice (which widens
 * `concerts_curated_starts_on_idx` to read `concerts.has_resolved_support`)
 * land separately per this repo's migration-chain cadence discipline.
 */
export const concertPerformers = wxyc_schema.table(
  'concert_performers',
  {
    id: serial('id').primaryKey(),
    concert_id: integer('concert_id')
      .notNull()
      .references(() => concerts.id, { onDelete: 'cascade' }),
    raw_name: text('raw_name').notNull(),
    role: concertPerformerRoleEnum('role').notNull(),
    artist_id: integer('artist_id').references(() => artists.id, { onDelete: 'set null' }),
    // Discogs artist id for the performer, resolved by the (future) Phase-D
    // offline LML verify-before-mint pass. External id, no FK —
    // `concerts.headlining_discogs_artist_id` precedent.
    discogs_artist_id: integer('discogs_artist_id'),
    // Provenance for `discogs_artist_id`. See table JSDoc.
    discogs_artist_id_source: text('discogs_artist_id_source'),
    // Attempt-at marker (docs/migrations.md "Attempt-at markers"): binds
    // ONLY the Phase-D LML arm. See table JSDoc.
    artist_resolve_attempted_at: timestamp('artist_resolve_attempted_at', { withTimezone: true }),
    // Soft-tombstone for array-shrink. See table JSDoc.
    removed_at: timestamp('removed_at', { withTimezone: true }),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('concert_performers_concert_role_raw_name_idx').on(table.concert_id, table.role, table.raw_name),
  ]
);

export type ConcertPerformer = InferSelectModel<typeof concertPerformers>;
export type NewConcertPerformer = InferInsertModel<typeof concertPerformers>;

/**
 * Digital-asset object stores (BS#2318, epic WXYC/wxyc-dj-ios#135 digital
 * archive). One row per storage backend a `digital_asset_file` can live in —
 * e.g. 'azuracast-do-spaces' for today's hand-uploaded auto-DJ MP3s. Endpoint,
 * bucket, and credentials are env-configured, keyed by `name`; this table only
 * anchors the FK, never the connection details.
 */
export const digital_asset_store = wxyc_schema.table(
  'digital_asset_store',
  {
    id: serial('id').primaryKey(),
    name: text('name').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex('digital_asset_store_name_idx').on(table.name)]
);

export type DigitalAssetStore = InferSelectModel<typeof digital_asset_store>;
export type NewDigitalAssetStore = InferInsertModel<typeof digital_asset_store>;

/**
 * Digital-asset manifest core row (BS#2318): which `library.id` has audio,
 * under what provenance, and its review/bind status. Generalized so today's
 * hand-uploaded auto-DJ MP3s (`provenance = 'rotation_upload'`) and tomorrow's
 * verified CD rips (`provenance = 'cd_rip'`) are rows in the same table rather
 * than two schemas — WXYC/Backend-Service#2319 writes rows,
 * WXYC/Backend-Service#2320 reads them and serves playback.
 *
 * The rip-evidence columns (`verification_method` through `ripped_at`) are ALL
 * nullable now, on purpose: the CD-rip phase
 * (`plans/digital-archive/cd-library-digitization.md` §13.1) adds rows that
 * populate them, not new columns.
 *
 * `(library_id, provenance, disc_number)` is UNIQUE — one asset per album per
 * provenance per disc.
 */
export const digital_asset = wxyc_schema.table(
  'digital_asset',
  {
    id: serial('id').primaryKey(),
    library_id: integer('library_id')
      .notNull()
      .references(() => library.id),
    // Closed vocabulary, enforced by `digital_asset_provenance_ck` (0197):
    // 'rotation_upload' | 'cd_rip'. A new provenance costs a migration.
    provenance: text('provenance').notNull(),
    disc_number: smallint('disc_number').default(1).notNull(),
    // Closed vocabulary, enforced by `digital_asset_status_ck` (0197):
    // 'needs_review' | 'bound' | 'rejected'. The CD-rip phase's statuses
    // ('pulled' | 'ripped' | 'exception') arrive with a migration widening it.
    status: text('status').default('needs_review').notNull(),
    // Reviewer's reason for a bind/reject decision, or the matcher's evidence.
    bind_note: text('bind_note'),
    // Rip evidence — see table JSDoc.
    verification_method: text('verification_method'),
    accuraterip_confidence: integer('accuraterip_confidence'),
    c2_error_count: integer('c2_error_count'),
    has_htoa: boolean('has_htoa'),
    hdcd: boolean('hdcd'),
    pre_emphasis: boolean('pre_emphasis'),
    has_data_session: boolean('has_data_session'),
    has_subchannel: boolean('has_subchannel'),
    identity_qc_flag: text('identity_qc_flag'),
    rip_log_key: text('rip_log_key'),
    cue_sheet_key: text('cue_sheet_key'),
    toc_key: text('toc_key'),
    data_session_key: text('data_session_key'),
    album_gain_db: real('album_gain_db'),
    ripped_by: varchar('ripped_by', { length: 255 }).references(() => user.id),
    ripped_at: timestamp('ripped_at', { withTimezone: true }),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('digital_asset_library_provenance_disc_idx').on(table.library_id, table.provenance, table.disc_number),
    index('digital_asset_library_status_idx').on(table.library_id, table.status),
    check('digital_asset_provenance_ck', sql`${table.provenance} IN ('rotation_upload', 'cd_rip')`),
    check('digital_asset_status_ck', sql`${table.status} IN ('needs_review', 'bound', 'rejected')`),
  ]
);

export type DigitalAsset = InferSelectModel<typeof digital_asset>;
export type NewDigitalAsset = InferInsertModel<typeof digital_asset>;

/**
 * One physical file backing a `digital_asset` (BS#2318): which object store,
 * under what key, with what codec/checksums. A single asset can have more than
 * one file (e.g. distinct tracks of a CD rip), hence a separate table rather
 * than columns on `digital_asset`.
 *
 * `md5` is populated from the store's ETag for today's uploads; `sha256` /
 * `flac_md5` are rip-era columns, nullable until the CD-rip phase writes them.
 * `tag_artist`/`tag_album`/`tag_track` snapshot the raw tags the bind decision
 * was made against, for audit and re-bind.
 */
export const digital_asset_file = wxyc_schema.table(
  'digital_asset_file',
  {
    id: serial('id').primaryKey(),
    asset_id: integer('asset_id')
      .notNull()
      .references(() => digital_asset.id, { onDelete: 'cascade' }),
    store_id: integer('store_id')
      .notNull()
      .references(() => digital_asset_store.id),
    object_key: text('object_key').notNull(),
    // 'mp3' | 'aac' | 'flac' | 'm4a' | 'wav'
    codec: text('codec').notNull(),
    bitrate_kbps: integer('bitrate_kbps'),
    track_number: smallint('track_number'),
    title: text('title').notNull(),
    duration_secs: real('duration_secs'),
    bytes: bigint('bytes', { mode: 'number' }).notNull(),
    md5: char('md5', { length: 32 }),
    sha256: char('sha256', { length: 64 }),
    flac_md5: char('flac_md5', { length: 32 }),
    tag_artist: text('tag_artist'),
    tag_album: text('tag_album'),
    tag_track: text('tag_track'),
  },
  (table) => [uniqueIndex('digital_asset_file_store_object_key_idx').on(table.store_id, table.object_key)]
);

export type DigitalAssetFile = InferSelectModel<typeof digital_asset_file>;
export type NewDigitalAssetFile = InferInsertModel<typeof digital_asset_file>;

/**
 * Last-seen value of each env flag whose flip changes the catalog export
 * projection (BS#2318; consumed by WXYC/Backend-Service#2320's startup hook,
 * which diffs the current flag value against the stored one and calls
 * `touch_library_watermark_now()` on a change). Named for what it guards —
 * not "any feature flag may register here".
 */
export const catalog_export_flag_state = wxyc_schema.table('catalog_export_flag_state', {
  name: text('name').primaryKey(),
  value: text('value').notNull(),
  changed_at: timestamp('changed_at', { withTimezone: true }).defaultNow().notNull(),
});

export type CatalogExportFlagState = InferSelectModel<typeof catalog_export_flag_state>;
export type NewCatalogExportFlagState = InferInsertModel<typeof catalog_export_flag_state>;

// DJ-replies storage (WXYC/wiki#148). Backend keeps no listener message text --
// Slack is the record of what a listener said; this table holds only addressing
// and moderation state. `fingerprint` is the ban/anonymization key, never an
// authorization input; `anonymous_user_id` (the JWT `sub`) is the reply address.
// `fingerprint`/`anonymous_user_id`/`slack_ts` are nullable because
// WXYC/Backend-Service#2668 nulls them (and stamps `anonymized_at`) at 30 days,
// despite being non-null at creation.
export type NewListenerRequest = InferInsertModel<typeof listener_requests>;
export type ListenerRequest = InferSelectModel<typeof listener_requests>;
export const listener_requests = wxyc_schema.table(
  'listener_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    fingerprint: uuid('fingerprint'),
    anonymous_user_id: varchar('anonymous_user_id', { length: 255 }).references(() => user.id, {
      onDelete: 'set null',
    }),
    slack_channel_id: varchar('slack_channel_id', { length: 64 }).notNull(),
    slack_ts: varchar('slack_ts', { length: 32 }),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    // now() + LISTENER_REPLY_WINDOW_MINUTES at creation; bounds on-air sends only, never reads.
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    status: text('status').notNull().default('posted'),
    anonymized_at: timestamp('anonymized_at', { withTimezone: true }),
  },
  (table) => [
    index('listener_requests_channel_created_idx').on(table.slack_channel_id, table.created_at.desc().nullsFirst()),
    index('listener_requests_fingerprint_idx')
      .on(table.fingerprint)
      .where(sql`${table.fingerprint} IS NOT NULL`),
    index('listener_requests_unanonymized_idx')
      .on(table.created_at)
      .where(sql`${table.anonymized_at} IS NULL`),
    check('listener_requests_status_ck', sql`${table.status} IN ('posted', 'hidden', 'held')`),
  ]
);

// A DJ's (or moderator's) reply to a `listener_requests` row. `sent_by_slack_user_id`
// / `retracted_by_slack_user_id` are audit trails, NOT foreign keys -- a Slack user
// has no `auth_user` row (same reasoning as `slack_ban_moderators.added_by_slack_user_id`).
// Never deleted; a mistaken reply is soft-retracted. The partial unique index on
// `request_id` is the send path's idempotency guarantee: one active reply per
// request, so a duplicate Slack submission lands on it as a 409.
export type NewListenerRequestReply = InferInsertModel<typeof listener_request_replies>;
export type ListenerRequestReply = InferSelectModel<typeof listener_request_replies>;
export const listener_request_replies = wxyc_schema.table(
  'listener_request_replies',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    request_id: uuid('request_id')
      .notNull()
      .references(() => listener_requests.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    sender_kind: text('sender_kind').notNull(),
    sent_by_slack_user_id: varchar('sent_by_slack_user_id', { length: 64 }).notNull(),
    on_air_dj_name: text('on_air_dj_name'),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    retracted_at: timestamp('retracted_at', { withTimezone: true }),
    retracted_by_slack_user_id: varchar('retracted_by_slack_user_id', { length: 64 }),
    push_state: text('push_state').notNull().default('pending'),
  },
  (table) => [
    uniqueIndex('listener_request_replies_active_request_idx')
      .on(table.request_id)
      .where(sql`${table.retracted_at} IS NULL`),
    check('listener_request_replies_body_length_ck', sql`char_length(${table.body}) BETWEEN 1 AND 500`),
    check('listener_request_replies_sender_kind_ck', sql`${table.sender_kind} IN ('on_air', 'moderator')`),
    check(
      'listener_request_replies_push_state_ck',
      sql`${table.push_state} IN ('pending', 'sent', 'no_token', 'failed', 'skipped')`
    ),
  ]
);

// APNs (and, once the Android fast-follow lands, FCM) device tokens for a listener's
// reply push. `user_id` is a real FK, `ON DELETE CASCADE` -- a token whose owner is
// gone is dead (WXYC/Backend-Service#275: anonymous rows aren't pruned by anything
// today). `updated_at` is the eviction key for WXYC/Backend-Service#2667's cap.
export type NewListenerPushToken = InferInsertModel<typeof listener_push_tokens>;
export type ListenerPushToken = InferSelectModel<typeof listener_push_tokens>;
export const listener_push_tokens = wxyc_schema.table(
  'listener_push_tokens',
  {
    provider: text('provider').notNull(),
    token: text('token').notNull(),
    user_id: varchar('user_id', { length: 255 })
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    environment: text('environment').notNull(),
    bundle_id: text('bundle_id').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    last_delivered_at: timestamp('last_delivered_at', { withTimezone: true }),
    invalidated_at: timestamp('invalidated_at', { withTimezone: true }),
    invalidation_reason: text('invalidation_reason'),
  },
  (table) => [
    primaryKey({ columns: [table.provider, table.token] }),
    index('listener_push_tokens_user_id_idx').on(table.user_id),
    check('listener_push_tokens_provider_ck', sql`${table.provider} IN ('apns', 'fcm')`),
    check('listener_push_tokens_environment_ck', sql`${table.environment} IN ('production', 'sandbox')`),
  ]
);
