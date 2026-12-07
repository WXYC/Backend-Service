# break-glass-restore

Makes an existing account a working station manager again, for when a station manager's account has stopped working (banned, demoted, password lost) and no other station manager can repair it from the roster.

## What it changes

In one transaction, for the account with the given email:

- clears the account ban (`auth_user.banned`, `ban_reason`, `ban_expires`)
- sets the membership in the `DEFAULT_ORG_SLUG` organization to `stationManager`, creating it if missing
- sets the admin flag (`auth_user.role = 'admin'`)
- marks the email verified
- sets `has_completed_onboarding`, so the DJ site does not send the account to onboarding
- sets a new random password, creating the `credential` row in `auth_account` if the account has none

After the commit it writes one `account_audit_event` row (`action: 'job.break-glass-restore'`, `source: 'job'`, no actor) and prints the new password once. If the audit write fails, it prints a warning and still prints the password.

It never creates an account: an unknown email stops the run. It does not touch request-line bans (`banned_fingerprints`), which belong to listener devices, and it does not revoke the account's existing sessions, OIDC tokens or emailed links. If the account may be in someone else's hands, revoke those separately.

## Before running: rebuild the image

One-shot images are rebuilt only when the job's own files change, so the published image can be older than the database schema. Rebuild it from current `main` first: GitHub Actions, **Manual Build & Deploy**, target `break-glass-restore`, `rebuild=true`.

## Running it

On the host, from the directory that holds the service's `.env`. Dry run first (prints the account's id, email, username, role, ban flag and membership role, plus the planned changes, and writes nothing):

```bash
docker run --rm -it --env-file .env <image> <email>
```

Then apply:

```bash
docker run --rm -it --env-file .env <image> <email> --execute
```

Keep `-it` and `--rm`, and never run it detached: `--execute` refuses to run unless stdout is a terminal, and without `--rm` the printed password stays in Docker's log on the host. Do not pipe the output to `tee` or a file for the same reason.

Sign in with the printed password, then change it.

## Environment

`DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USERNAME`, `DB_PASSWORD` and `DEFAULT_ORG_SLUG`, all from the service's `.env`.
