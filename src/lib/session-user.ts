import type { Session } from 'next-auth';
import { cache } from 'react';
import { auth } from '@/auth';
import { isAuthConfigured } from '@/lib/auth-env';
import { isUserSuspended } from '@/lib/suspension/check';

/** #22: one read per page render; server actions and route handlers read every time. */
const readSuspended = cache(isUserSuspended);

/**
 * Why: server code needs the signed-in user without each caller repeating the
 * unconfigured-auth guard (#161/#154).
 * What: returns the Auth.js `session.user`, or null when Auth.js is not
 * configured (the session is then never read), when there is no session, or
 * when the session carries no `user.id`. #22: also null for a suspended user,
 * and when that cannot be read; the cookie is kept, so the next request can work.
 * Test: `src/lib/__tests__/session-user.test.ts`
 */
export async function getSessionUser(): Promise<Session['user'] | null> {
  // #22: no Auth.js config means nobody is signed in (fail closed).
  if (!isAuthConfigured()) return null;

  const session = await auth();
  const user = session?.user;
  if (!user?.id) return null;

  try {
    if (await readSuspended(user.id)) return null;
  } catch (error) {
    console.error('[session] suspension lookup failed; treating as signed out:', error);
    return null;
  }

  return user;
}

/**
 * Why: almost every server caller needs only the signed-in user's id.
 * What: returns `session.user.id` exactly as stored in `users.id` — a legacy
 * user keeps the Clerk-era id string (See #22) — or null when signed out,
 * under the same rules as `getSessionUser()`.
 * Test: `src/lib/__tests__/session-user.test.ts`
 */
export async function getSessionUserId(): Promise<string | null> {
  const user = await getSessionUser();
  return user?.id ?? null;
}

/**
 * Why: a suspended user reads as signed out, so an open page told them to sign in.
 * What: the refusal text for a caller without a session user. Only the holder of a
 * suspended account's own session reads that it is suspended; a signed-out visitor
 * and a failed lookup get the usual text. Once Auth.js ends the session (within
 * minutes) the usual text applies, and `/sign-in` names the suspension.
 * Test: `src/lib/__tests__/session-user.test.ts`
 */
export async function signedOutError(): Promise<string> {
  const signedOut = 'Authentication required';
  if (!isAuthConfigured()) return signedOut;
  const userId = (await auth())?.user?.id;
  if (!userId) return signedOut;
  try {
    return (await readSuspended(userId)) ? 'This account is suspended.' : signedOut;
  } catch {
    // getSessionUser() has already logged the failed lookup.
    return signedOut;
  }
}
