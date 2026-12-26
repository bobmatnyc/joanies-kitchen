import { createHash } from 'node:crypto';
import { and, eq, isNull, or } from 'drizzle-orm';
import { normalizeEmail } from '@/lib/auth-users';
import { db } from '@/lib/db';
import { userSuspensions } from '@/lib/db/auth-schema';

export { userNotSuspended } from './condition';

/**
 * Suspension checks — #22, before open registration.
 *
 * Why: every way in (session, API key, sign-in, undo of a deletion) must refuse
 * a suspended user, and none may depend on that user's `users` row, which a
 * later account deletion removes.
 * What: reads of `user_suspensions`; a row with `lifted_at` null is in force.
 * They throw on a DB error, so every caller decides how to refuse.
 * Test: `src/lib/suspension/__tests__/suspension.test.ts`
 */

const inForce = isNull(userSuspensions.lifted_at);

/** SHA-256 of a Google account id or an email, so a deleted account leaves neither readable. */
export function identityHash(kind: 'google' | 'email', value: string): string {
  return createHash('sha256').update(`${kind}:${value}`).digest('hex');
}

/** True while the user is suspended, whether or not their `users` row exists. Throws on DB error. */
export async function isUserSuspended(userId: string): Promise<boolean> {
  const rows = await db
    .select({ id: userSuspensions.id })
    .from(userSuspensions)
    .where(and(eq(userSuspensions.suspended_user_id, userId), inForce))
    .limit(1);
  return rows.length > 0;
}

/**
 * True when a suspension covers this sign-in: by user id, Google account id or
 * email in any letter case. The last two still match after the suspended user's
 * account is deleted. Throws on DB error.
 */
export async function isSignInSuspended(identity: {
  userId?: string;
  googleId: string;
  email: string;
}): Promise<boolean> {
  const email = normalizeEmail(identity.email);
  const rows = await db
    .select({ id: userSuspensions.id })
    .from(userSuspensions)
    .where(
      and(
        inForce,
        or(
          identity.userId ? eq(userSuspensions.suspended_user_id, identity.userId) : undefined,
          eq(userSuspensions.google_id_hash, identityHash('google', identity.googleId)),
          email ? eq(userSuspensions.email_hash, identityHash('email', email)) : undefined
        )
      )
    )
    .limit(1);
  return rows.length > 0;
}
