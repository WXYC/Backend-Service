# The pre-push checks, run by `.husky/pre-push` after its delete-only early
# exit, as `$PRE_PUSH_WRAPPER sh scripts/pre-push-checks.sh`. A developer may set
# PRE_PUSH_WRAPPER locally (for example in husky's `~/.config/husky/init.sh`) to
# a command prefix, such as a job runner that limits how many heavy jobs run at
# once; the whole check set is one invocation of it. Unset, the checks run
# directly. Run as `sh file`, this script does not inherit the hook's `sh -e`,
# so it sets errexit itself; the note below explains why that matters.
set -e

# NOTE: keep each check on its own line. Husky runs this script under
# `sh -e`, and POSIX errexit does NOT abort on failures inside an AND-OR
# list (e.g. `npm run typecheck && npm run lint`) — the shell exempts
# commands whose exit status is "used by a command that uses its result",
# which includes both sides of `&&`. So chaining these with `&&` silently
# lets a typecheck failure fall through to the next line. One command per
# line, no `&&`, so `set -e` actually fires.
npm run typecheck
# `lint:changed` (BS#3556) lints only what the push changes, or every tracked
# file one top-level directory at a time when a config, tsconfig, package
# manifest or .d.ts changed. The full `npm run lint` held ~5 GB per push; CI
# still runs it and gates merges.
npm run lint:changed
# `check:docs` is the warn-only pair (doc-budget + doc-rules): they surface
# gentle nudges about markdown hygiene but shouldn't block a push.
npm run check:docs || true
# `check:auth-tables-doc` (BS#1573) is hard-fail — it enforces the
# CLAUDE.md sentinel list against the Drizzle schema, and a mismatch is
# always a bug. Kept separate so `|| true` above doesn't mask it.
npm run check:auth-tables-doc
# `check:sql-claim-docs` (BS#2737) is hard-fail. Four checks, no database:
# every ```sql-claim block in docs/ parses; each doc's claim count matches
# tests/utils/sql-claim-counts.json; test.yml's `tests` paths-filter lists
# exactly the claim-bearing docs; and no tracked .md outside docs/ holds a
# block. It is the one check that can fail a docs-only push, the push least
# likely to run anything else locally.
npm run check:sql-claim-docs
# `check:better-auth-mock-sync` (BS#2282) is hard-fail — the unit suite runs
# against hand-written better-auth mocks, so this is the ONLY thing that
# notices a library upgrade changing the org-admin statement set or
# `authorize` semantics. Without it, the role pins in
# tests/unit/authentication/auth.roles.test.ts compare the mock to itself.
npm run check:better-auth-mock-sync
# `check:db-mock-sync` (BS#2448) is hard-fail for the same reason as the line
# above, on a different hand-written double: the unit suite resolves
# @wxyc/database to tests/mocks/database.mock.ts, so a column a migration adds
# to schema.ts but not to the double reads as `undefined` in every assertion
# that names it — and `toHaveBeenCalledWith({ col: undefined })` MATCHES a call
# that omitted the key. The assertion cannot fail either way. Kept separate from
# the `|| true` pair above, and never given one: a finding here is always a bug.
npm run check:db-mock-sync
# `check:audit-coverage` (BS#2537) is hard-fail: it enumerates the real
# better-auth route table plus app.ts's hand-written /auth routes and fails
# when either finds a route in neither the account-audit-coverage audited set
# nor its allowlist — the drift check the account-modification audit trail
# depends on to stay complete as routes are added. With a `.env` it runs the
# dotenvx-wrapped script (importing `auth` pulls @wxyc/database, which throws
# at import without DB env). A fresh worktree has no `.env` (gitignored), so
# without one it runs `check:audit-coverage:ci` with the same dummy env CI's
# test.yml step uses (BS#3595) rather than failing with dotenvx's
# MISSING_ENV_FILE banner. Both branches are hard-fail: under `sh -e` a failing
# command inside an `if` body aborts the hook.
if [ -f .env ]; then
  npm run check:audit-coverage
else
  echo "pre-push: no .env, running check:audit-coverage:ci with dummy DB env (as CI does)"
  NODE_ENV=test DB_HOST=localhost DB_NAME=dummy DB_USERNAME=dummy DB_PASSWORD=dummy npm run check:audit-coverage:ci
fi
