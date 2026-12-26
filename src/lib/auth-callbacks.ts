import type { Account, Profile, User } from 'next-auth';
import type { JWT } from 'next-auth/jwt';
import { isWithinGracePeriod } from '@/lib/account-deletion';
import { issueUndoToken } from '@/lib/account-deletion/undo-token';
import { isEnvAdminEmail, isRegistrationOpen } from '@/lib/auth-env';
import {
  findSignInUser,
  getUserSessionState,
  grantUserAdmin,
  normalizeEmail,
} from '@/lib/auth-users';
import { isSignInSuspended, isUserSuspended } from '@/lib/suspension/check';

/**
 * Auth.js callbacks that need the database — #22.
 *
 * Why: who may sign in depends on the database (existing users, pending
 * deletions), and the admin flag lives in `users.is_admin`. These callbacks run
 * in Node only (`src/auth.ts`); the edge middleware never imports this file.
 * What: `authorizeSignIn` admits a Google login with a verified email when it
 * belongs to an existing user or registration is open (`isRegistrationOpen`);
 * `refreshAdminClaim` sets `is_admin` for a listed email at sign-in and
 * copies `is_admin` into the JWT at most every ADMIN_CLAIM_TTL_MS. Both fail
 * closed. #103: a user with a pending account deletion gets no session —
 * sign-in redirects to the undo page and the refresh ends an existing JWT.
 * Test: `src/lib/__tests__/auth-callbacks.test.ts`,
 * `src/lib/__tests__/open-registration.test.ts`,
 * `src/lib/account-deletion/__tests__/account-deletion.test.ts`
 */

/** #103: where a blocked sign-in sends a user with a pending deletion. */
export const UNDO_DELETION_PATH = '/account/undo-deletion';

/** How long the JWT copy of `is_admin` is trusted before it is re-read. */
export const ADMIN_CLAIM_TTL_MS = 5 * 60 * 1000;

interface SignInParams {
  user?: User | null;
  account?: Account | null;
  profile?: Profile | null;
}

/** The sign-in page shows the message for `error` (see `ERROR_MESSAGES` there). */
function refuse(
  error: 'AccountSuspended' | 'EmailNotVerified' | 'OAuthAccountNotLinked' | 'RegistrationClosed'
) {
  return `/sign-in?error=${error}`;
}

/**
 * Decides whether a login may proceed: true admits it; false (Auth.js then
 * redirects to `/sign-in?error=AccessDenied`) or a redirect path refuses it.
 *
 * Every login, returning users included, needs Google as the provider and an
 * email Google reports as verified. Then:
 * - a suspended identity is refused, also when its account was deleted since;
 * - an email whose user already has another Google account is refused, so a
 *   reassigned address cannot take that account over, nor undo its deletion;
 * - #103: a user with a pending deletion gets no session: inside the grace
 *   period the undo page URL with a signed token, after it false;
 * - any other existing user is admitted, whether registration is open or not;
 * - a new user is admitted when registration is open, or listed in AUTH_ADMIN_EMAILS.
 * A database error returns false.
 */
export async function authorizeSignIn({
  user,
  account,
  profile,
}: SignInParams): Promise<boolean | string> {
  // #22: Google is the only provider; anything else is refused.
  if (account?.provider !== 'google' || !account.providerAccountId) return false;

  // #22: matching by email is only safe for an address Google has verified.
  if (profile?.email_verified !== true) return refuse('EmailNotVerified');

  const email = normalizeEmail(user?.email ?? profile?.email);
  if (!email) return false;

  try {
    const existing = await findSignInUser(account.providerAccountId, email);
    // Checked first, so neither the undo link nor the admin shortcut below bypasses it.
    if (
      await isSignInSuspended({
        userId: existing?.userId,
        googleId: account.providerAccountId,
        email,
      })
    ) {
      return refuse('AccountSuspended');
    }
    if (existing) {
      if (existing.match === 'other-identity') return refuse('OAuthAccountNotLinked');
      if (!existing.deletionRequestedAt) return true;
      // #103: checked before the admin shortcut so no email bypasses it.
      if (!isWithinGracePeriod(existing.deletionRequestedAt)) return false;
      const token = issueUndoToken({
        userId: existing.userId,
        requestedAtMs: existing.deletionRequestedAt.getTime(),
      });
      return `${UNDO_DELETION_PATH}?token=${encodeURIComponent(token)}`;
    }
  } catch (error) {
    // #22, #103: fail closed — an unknown user or deletion state must not admit a login.
    console.error('[auth] sign-in lookup failed; denying sign-in:', error);
    return false;
  }

  // #22 (A06): a listed admin email may sign in without an existing row.
  if (isEnvAdminEmail(email) || isRegistrationOpen()) return true;
  return refuse('RegistrationClosed');
}

interface JwtParams {
  token: JWT;
  user?: User | null;
  now?: number;
}

/**
 * Keeps `token.isAdmin` in step with `users.is_admin`.
 *
 * On sign-in (`user` present) the id is copied into `token.sub`; a user whose
 * email is in AUTH_ADMIN_EMAILS first gets `is_admin = true` written to the
 * DB (a failed write leaves the token non-admin); then the flag is read.
 * Afterwards it is re-read when older than the TTL. A user row that no
 * longer exists, or (#103) has a pending account deletion, ends the session
 * (returns null) at the next re-read, so within the TTL. A DB error clears the admin
 * flag and leaves the timestamp stale so the next call retries.
 */
export async function refreshAdminClaim({
  token,
  user,
  now = Date.now(),
}: JwtParams): Promise<JWT | null> {
  if (user?.id) {
    token.sub = user.id;
    token.adminCheckedAt = 0;
    token.isAdmin = false;
    if (isEnvAdminEmail(user.email)) {
      try {
        // #22 (A06): a listed email becomes an admin in the DB at sign-in.
        await grantUserAdmin(user.id);
      } catch (error) {
        // #22: fail closed — the grant failed, so the token carries no admin;
        // adminCheckedAt stays 0 so the next call re-reads users.is_admin.
        console.error('[auth] admin grant failed; isAdmin cleared:', error);
        return token;
      }
    }
  }
  if (!token.sub) return token;

  const checkedAt = typeof token.adminCheckedAt === 'number' ? token.adminCheckedAt : 0;
  if (now - checkedAt < ADMIN_CLAIM_TTL_MS) return token;

  try {
    const state = await getUserSessionState(token.sub);
    // #22: the user row is gone — end the session.
    if (state === null) return null;
    // #103: a pending account deletion ends the session.
    if (state.deletionPending) return null;
    // #22: so does a suspension. Server code already refused the user (`getSessionUser`).
    if (await isUserSuspended(token.sub)) return null;
    token.isAdmin = state.isAdmin;
    token.adminCheckedAt = now;
  } catch (error) {
    // #22: fail closed — drop admin until a refresh succeeds.
    console.error('[auth] admin claim refresh failed; clearing isAdmin:', error);
    token.isAdmin = false;
  }
  return token;
}
