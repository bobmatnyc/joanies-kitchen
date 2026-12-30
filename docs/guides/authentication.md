# Authentication

Joanie's Kitchen signs users in with **Auth.js (NextAuth v5)** and **Google** only. Clerk was removed in #22.

## How it works

| Piece | File | Role |
|---|---|---|
| Edge config | `src/auth.config.ts` | Google provider, 7-day JWT sessions, maps the token to `session.user.{id,isAdmin}`. No database. Used by middleware. |
| Node config | `src/auth.ts` | Adds the Drizzle adapter (`users`, `accounts`) and the DB-backed `signIn` and `jwt` callbacks. |
| Callbacks | `src/lib/auth-callbacks.ts` | `authorizeSignIn` (who may sign in) and `refreshAdminClaim` (admin flag in the JWT). |
| Adapter | `src/lib/auth-adapter.ts` | Database writes at sign-in: one user per Google identity, no second Google account per user. |
| Route handler | `src/app/api/auth/[...nextauth]/route.ts` | `/api/auth/*` endpoints. |
| Middleware | `src/middleware.ts`, `src/lib/auth-routes.ts` | Redirects signed-out users away from protected and admin routes. |
| Server helpers | `src/lib/session-user.ts` | `getSessionUser()` and `getSessionUserId()`: the signed-in user (or `null`) for server code. |
| Client hook | `src/lib/use-session-user.ts` | `useSessionUser()` → `{ isLoaded, user }`, for client components under `<AuthProvider>`. |
| Admin checks | `src/lib/admin.ts` | `checkAdminAccess`, `requireAdmin`, `authorizeAdminOrCronSecret`. |

Application code reads the session through the two helpers above, not through `src/auth.ts` directly.

### Registration

`AUTH_OPEN_REGISTRATION` is the one switch. `1` or `true` opens registration: anyone whose email Google reports as verified can join, and the first sign-in creates an ordinary user. Unset, or any other value, closes it, so a missing or mistyped value never opens sign-up. While it is closed, existing users still sign in, including pre-seeded users who never have, and so do the emails in `AUTH_ADMIN_EMAILS`.

To close registration, remove the variable or set it to `0`. On Vercel, redeploy afterwards: a running deployment keeps its old value. `/sign-in` states whether registration is open.

A refused login lands on `/sign-in?error=…`:

| Error | Reason |
|---|---|
| `AccountSuspended` | An admin suspended this user. See [Suspension](#suspension). |
| `EmailNotVerified` | Google does not report the email as verified. Applies to returning users too. |
| `RegistrationClosed` | The person is new and registration is closed. |
| `OAuthAccountNotLinked` | The email belongs to a user who has a different Google account. |
| `AccessDenied` | Another provider, no email, a deletion past its grace period, or a failed database lookup. |

**One identity, one user.** A person is found by Google account id first, then by email in any letter case. The id does not change; an email can be reassigned to someone else. A Google account is therefore linked by email only to a user who has none yet (a pre-seeded user). A user never gets a second Google account, also not when someone signs in while another user's session is open in that browser. Simultaneous first sign-ins resolve to one user through the unique constraints on `users.email` and `accounts`.

The profile (`user_profiles`) is created on first need, such as the first favorite or the first recipe view while signed in.

**Return address.** Pages link to `/sign-in` with `signInPath()` or `SignInLink`, never straight to Google, so a new user sees the Terms and Privacy notice first. `callbackUrl` is the only return parameter, and only same-site paths are followed.

### Suspension

An admin suspends a user or lifts a suspension at `/admin/users`, each with a reason. `user_suspensions` records who, when and why; a row with no `lifted_at` is in force. Admins cannot suspend themselves, and for both steps the acting admin must still be an unsuspended admin when the row is written, so a working admin always remains.

- **Sign-in** is refused by user id, Google account id or email in any letter case. The last two are SHA-256 hashes. They outlive the account, so deleting it and signing up again does not help, and are erased when the suspension is lifted.
- **Sessions**: `getSessionUser()` checks on every request, so a suspended user reads as signed out from the next one. The JWT itself ends at its next refresh, within 5 minutes; until then the header can still show the name.
- **API keys** are refused at the next request. An undo link for a pending deletion is refused too.
- **Content** is hidden, not deleted, and returns on lift: recipes through the one rule in `src/lib/recipe-public.ts`, the profile through `is_public`, and comments, reviews, collections and meals through `userNotSuspended()`. Site recipes and the stars in a recipe's average stay. A save already running is refused in its insert. A recipe that an admin restores from the trash stays hidden until the lift. A new recipe query uses the rule; a new public read of other user content must add `userNotSuspended()`.
- **A failed lookup** refuses that request for everyone it concerns, but keeps the cookie, so the next request works again.
- Lifting the suspension of an account that is already deleted deletes the record.
- If a suspended user's requested deletion falls due, the purge deletes their recipes even if they chose to keep them public.

### Admin

`users.is_admin` is the only source of admin rights. `AUTH_ADMIN_EMAILS` only writes to it.

- **`AUTH_ADMIN_EMAILS`** is a comma-separated list, compared trimmed and case-insensitively. When unset or empty it grants nothing. The real values live only in `.env.local` and Vercel; never put them in code, tests, docs or commits.
- At sign-in, a listed email gets `users.is_admin = true` written to the database, then the flag is read back into the JWT. If that write fails, the session starts without admin and the next server call re-reads the database.
- Removing an email from the list does not revoke admin. Revoke by re-running the seed script for that id with an unlisted email and no `--admin`, or with SQL.

- `checkAdminAccess()` and `requireAdmin()` re-read `users.is_admin` on every call. A revoked admin is refused at once. A database error denies.
- The JWT carries a copy (`session.user.isAdmin`), refreshed from the database at most every 5 minutes. Middleware and UI hints read this copy, so a revoked admin can still pass middleware for up to 5 minutes. The admin layout and every admin action then refuse them.
- A failed refresh clears the copy. A deleted `users` row ends the session.
- The `CRON_SECRET` bearer path in `authorizeAdminOrCronSecret` is unchanged.

## Setup

### 1. Google OAuth client

In Google Cloud Console → APIs & Services → Credentials, create an OAuth client ID of type **Web application**:

- Authorized JavaScript origins: `https://joanies.kitchen`, `http://localhost:3002`
- Authorized redirect URIs: `https://joanies.kitchen/api/auth/callback/google`, `http://localhost:3002/api/auth/callback/google`
- Set the OAuth consent screen publishing status to **In production**.

Google does not accept wildcard redirect URIs, so Vercel preview deployments cannot sign in. Test locally and in production.

### 2. Environment variables

| Variable | Where | Value |
|---|---|---|
| `AUTH_SECRET` | all | Random secret. `npx auth secret` or `openssl rand -base64 32`. Rotating it signs everyone out. |
| `AUTH_GOOGLE_ID` | all | Google client ID |
| `AUTH_GOOGLE_SECRET` | all | Google client secret |
| `AUTH_URL` | Vercel Production only | `https://joanies.kitchen` |
| `AUTH_OPEN_REGISTRATION` | where new users may join | `1` opens registration. Optional; unset keeps it closed. |
| `AUTH_ADMIN_EMAILS` | where admins sign in | Comma-separated admin emails. Optional; unset grants no admin. |

When any of the first three is missing, the app runs signed-out: `getSessionUser()` returns `null`, and middleware sends protected routes to `/sign-in`.

The former Clerk variables (`CLERK_*`, `NEXT_PUBLIC_CLERK_*`) and the admin id lists (`ADMIN_USER_IDS`, `NEXT_PUBLIC_ADMIN_USER_IDS`) are not read by the code. Do not set them for local development. Copies may still exist in the Vercel project until they are removed there.

### 3. Apply migration 0023

`drizzle/archive/0023_authjs_users.sql` creates `users`, `accounts` and `verification_tokens`. It changes no existing table. Production is managed by hand (see `drizzle/README.md`): do **not** run `drizzle-kit migrate` against it.

Dry-run first on a Neon branch, inside a transaction that is rolled back:

```bash
psql "$BRANCH_DATABASE_URL" -X -v ON_ERROR_STOP=1 \
  -c 'BEGIN' -f drizzle/archive/0023_authjs_users.sql -c '\dt users' -c 'ROLLBACK'
```

Apply to production, with the owner's confirmation:

```bash
# D3a: pooled pg_dump broke prod reads; unpooled host only
psql "$DATABASE_URL_UNPOOLED" -X -v ON_ERROR_STOP=1 -1 -f drizzle/archive/0023_authjs_users.sql
```

Rollback (drops only the three new tables; existing data is untouched):

```bash
# D3a: pooled pg_dump broke prod reads; unpooled host only
psql "$DATABASE_URL_UNPOOLED" -X -v ON_ERROR_STOP=1 -f drizzle/archive/rollback/0023_authjs_users.down.sql
```

The new tables are inert if the deployment is rolled back, so the rollback SQL is only needed to abandon Auth.js entirely.

### 4. Seed sign-in users

**Seed a Clerk-era user before their first sign-in.** A listed admin email can sign in without a seeded row, but then Auth.js creates a new `users` row with a new UUID, and the data keyed to the old Clerk id is not attached to it. Seeding first makes the first sign-in link the Google account to the seeded row (by email), so the session's user id is the old Clerk id:

```bash
pnpm auth:seed-user --id <old-clerk-user-id>    # email taken from AUTH_ADMIN_EMAILS
```

**Recovery if the admin signed in before seeding.** The seed then fails on `users_email_unique`, because the email already belongs to the new UUID row. Delete that row (its `accounts` row is removed by the cascade), then re-run the seed and sign in again:

```sql
DELETE FROM users WHERE email = '<the admin email>' AND id <> '<old-clerk-user-id>';
```

Anything the user created while signed in under the UUID stays keyed to that UUID and is left unattached.

```bash
pnpm auth:seed-user --id <users.id> [--email <google-email>] [--admin] [--dry-run]
# or: make auth-seed-user ID=<users.id> EMAIL=<google-email> ADMIN=1
```

- Without `--email`, the script uses the one address in `AUTH_ADMIN_EMAILS`. It refuses when the list is empty or holds more than one address.
- An address in `AUTH_ADMIN_EMAILS` is always seeded with `is_admin = true`.

- `--id` is the app user id. For a user who existed under Clerk, pass their old Clerk user id so their recipes, favorites and profile stay attached. New users can use any unique id.
- `--email` is the Google account email. It is stored lower-case.
- `--admin` sets `is_admin = true`. Re-running an unlisted email without `--admin` sets it back to `false`.
- `--dry-run` prints what would be written, with the email masked.

The script upserts by id. It fails if the email already belongs to a different id. It reads `DATABASE_URL` from `.env.local` or the environment. Never commit ids or emails used here.

## Local development

1. Put the three `AUTH_*` values in `.env.local`.
2. Apply migration 0023 to your development database and seed yourself.
3. `pnpm dev`, then open `http://localhost:3002/sign-in`.

## Local staging auth bypass (#60 D5f)

Local EVO staging has no Google OAuth client. It signs in through a `local-staging` Credentials provider instead, as the single user in `LOCAL_STAGING_AUTH_EMAIL`. The provider, its sign-in button and notice exist only when `src/lib/local-staging-auth.ts` returns active, which needs all of: `LOCAL_STAGING_AUTH_BYPASS=1` exactly, `LOCAL_STAGING_AUTH_EMAIL` set, a `DATABASE_URL` host of exactly `127.0.0.1`, `::1` or `localhost`, and no `VERCEL`, `VERCEL_ENV` or `VERCEL_URL`. `AUTH_SECRET` is still required, and local staging MUST use its own `AUTH_SECRET`, never production's. As a second guard, a session minted by the bypass carries `localStaging: true` in its JWT, and the `jwt` callback ends any such session wherever the bypass is inactive. Seed the user with `pnpm auth:seed-user` and list the same email in `AUTH_ADMIN_EMAILS` for admin. See `.env.example`, LOCAL STAGING ONLY.

## E2E tests (Playwright)

The Playwright auth setup does not sign in with Google, which cannot be scripted. `test/tests/e2e/setup/auth.setup.ts` seeds a fixed `e2e-test-user` row in `users`, mints a signed Auth.js session cookie for it, checks `/api/auth/session` returns that user, and saves the storageState. `auth.teardown.ts` deletes the row. You do not seed an E2E user by hand and no real account or password is involved.

Set these in the Playwright process environment:

- `E2E_TEST_AUTH=1`
- `AUTH_SECRET` equal to the dev server's `AUTH_SECRET`
- `DATABASE_URL` for the database the dev server uses

The setup refuses to run when `NODE_ENV` or `VERCEL_ENV` is `production`, or when the target is not a loopback URL. Use `pnpm auth:seed-user` only for people who sign in with Google, not for E2E.

## Tests

- `src/lib/__tests__/open-registration.test.ts` — sign-up and sign-in through the real Auth.js handlers, with Google simulated.
- `src/lib/__tests__/auth-callbacks.test.ts` — sign-in gate and JWT admin refresh.
- `src/lib/__tests__/admin-db-check.test.ts` — `requireAdmin` and `checkAdminAccess` read the database every call and deny on failure.
- `src/lib/__tests__/session-user.test.ts`, `use-session-user.test.tsx`, `auth-config.test.ts`, `auth-routes.test.ts`, `auth-seed.test.ts`.
- `src/lib/__tests__/local-staging-auth.test.ts`, `local-staging-auth-provider.test.ts` — the #60 D5f bypass stays off outside local staging.
