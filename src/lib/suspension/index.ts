import { and, eq, exists, isNull, notExists, or, type SQL, sql } from 'drizzle-orm';
import { normalizeEmail } from '@/lib/auth-users';
import { db } from '@/lib/db';
import { accounts, users, userSuspensions } from '@/lib/db/auth-schema';
import { userProfiles } from '@/lib/db/user-discovery-schema';
import { identityHash, isUserSuspended, userNotSuspended } from './check';

/**
 * Suspending a user and lifting it — #22, before open registration.
 *
 * Why: open sign-up needs a way to stop one user without destroying anything,
 * so that a mistake can be undone in full.
 * What: each function writes one `db.batch` (one transaction). Suspending
 * records who, when and why, and hides content:
 * - recipes: not written; the rule in `recipe-public.ts` hides them on read,
 *   except a site ("system") recipe.
 * - profile: `is_public` goes from true to false, with `updated_at` set to the
 *   suspension time. Lifting restores only a row that still has that time.
 * - comments, reviews, collections and meals: not written; `userNotSuspended`
 *   filters them on read.
 * Test: `src/lib/suspension/__tests__/suspension.test.ts`
 */

/** The acting admin, only while still an admin and not suspended. */
function actingAdmin(actorId: string): SQL {
  return and(eq(users.id, actorId), eq(users.is_admin, true), userNotSuspended(actorId)) as SQL;
}

export type SuspendOutcome =
  | 'suspended'
  | 'self'
  | 'not-found'
  | 'already-suspended'
  /** The acting admin was suspended or lost admin rights meanwhile. */
  | 'not-allowed';

/**
 * Suspends `userId`. The acting admin must still be an unsuspended admin when
 * the row is written, and is never the target, so at least one working admin
 * always remains. The lock on the admin rows makes two admins who suspend each
 * other take turns. Throws on DB error, with nothing written.
 */
export async function suspendUser(input: {
  actorId: string;
  userId: string;
  reason: string;
  now?: Date;
}): Promise<SuspendOutcome> {
  const { actorId, userId, reason, now = new Date() } = input;
  if (actorId === userId) return 'self';

  const [target] = await db
    .select({ email: users.email, googleId: accounts.providerAccountId })
    .from(users)
    .leftJoin(accounts, and(eq(accounts.userId, users.id), eq(accounts.provider, 'google')))
    .where(eq(users.id, userId))
    .limit(1);
  if (!target) return 'not-found';

  const id = crypto.randomUUID();
  const email = normalizeEmail(target.email);
  const text = (value: string | null): SQL<string | null> => sql`${value}::text`;
  const at = sql`${sql.param(now, userSuspensions.suspended_at)}::timestamp`;
  const written = exists(
    db.select({ one: sql`1` }).from(userSuspensions).where(eq(userSuspensions.id, id))
  );

  const [, inserted] = await db.batch([
    // Its own statement: the insert below then sees a suspension this lock waited for.
    db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.is_admin, true))
      .orderBy(users.id)
      .for('update'),
    db
      .insert(userSuspensions)
      .select(
        db
          .select({
            id: text(id).as('id'),
            suspended_user_id: text(userId).as('suspended_user_id'),
            reason: text(reason).as('reason'),
            suspended_at: at.as('suspended_at'),
            suspended_by: users.id,
            lifted_at: sql`NULL::timestamp`.as('lifted_at'),
            lifted_by: text(null).as('lifted_by'),
            lift_reason: text(null).as('lift_reason'),
            google_id_hash: text(
              target.googleId ? identityHash('google', target.googleId) : null
            ).as('google_id_hash'),
            email_hash: text(email ? identityHash('email', email) : null).as('email_hash'),
          })
          .from(users)
          .where(actingAdmin(actorId))
      )
      .onConflictDoNothing()
      .returning({ id: userSuspensions.id }),
    db
      .update(userProfiles)
      .set({ is_public: false, updated_at: now })
      .where(and(eq(userProfiles.user_id, userId), eq(userProfiles.is_public, true), written)),
  ]);

  if (inserted.length > 0) return 'suspended';
  return (await isUserSuspended(userId)) ? 'already-suspended' : 'not-allowed';
}

/** `not-found`: unknown or already lifted. `not-allowed`: as in `SuspendOutcome`. */
export type LiftOutcome = 'lifted' | 'not-found' | 'not-allowed';

/**
 * Lifts a suspension and shows the content it hid. The row stays as a record,
 * without the identity hashes; it is deleted when the account no longer exists.
 * The acting admin is checked at the write, under the same lock as `suspendUser`,
 * and the other writes happen only if this call lifted the row. Throws on DB
 * error, with nothing written.
 */
export async function liftSuspension(input: {
  actorId: string;
  suspensionId: string;
  reason: string;
  now?: Date;
}): Promise<LiftOutcome> {
  const { actorId, suspensionId, reason, now = new Date() } = input;
  const [suspension] = await db
    .select({ userId: userSuspensions.suspended_user_id, at: userSuspensions.suspended_at })
    .from(userSuspensions)
    .where(and(eq(userSuspensions.id, suspensionId), isNull(userSuspensions.lifted_at)))
    .limit(1);
  if (!suspension) return 'not-found';

  const liftedHere = and(
    eq(userSuspensions.id, suspensionId),
    eq(userSuspensions.lifted_at, now),
    eq(userSuspensions.lifted_by, actorId)
  );
  const written = exists(db.select({ one: sql`1` }).from(userSuspensions).where(liftedHere));

  const [, lifted] = await db.batch([
    // The suspended user's row too: a purge under way then finishes first, or waits.
    db
      .select({ id: users.id })
      .from(users)
      .where(or(eq(users.is_admin, true), eq(users.id, suspension.userId)))
      .orderBy(users.id)
      .for('update'),
    db
      .update(userSuspensions)
      .set({
        lifted_at: now,
        lifted_by: actorId,
        lift_reason: reason,
        google_id_hash: null,
        email_hash: null,
      })
      .where(
        and(
          eq(userSuspensions.id, suspensionId),
          isNull(userSuspensions.lifted_at),
          exists(db.select({ one: sql`1` }).from(users).where(actingAdmin(actorId)))
        )
      )
      .returning({ id: userSuspensions.id }),
    db
      .update(userProfiles)
      .set({ is_public: true, updated_at: now })
      .where(
        and(
          eq(userProfiles.user_id, suspension.userId),
          eq(userProfiles.is_public, false),
          eq(userProfiles.updated_at, suspension.at),
          written
        )
      ),
    // The account was purged while suspended: no later purge would remove the record.
    db
      .delete(userSuspensions)
      .where(
        and(
          liftedHere,
          notExists(
            db.select({ one: sql`1` }).from(users).where(eq(users.id, suspension.userId))
          )
        )
      ),
  ]);
  if (lifted.length > 0) return 'lifted';

  const [open] = await db
    .select({ id: userSuspensions.id })
    .from(userSuspensions)
    .where(and(eq(userSuspensions.id, suspensionId), isNull(userSuspensions.lifted_at)))
    .limit(1);
  return open ? 'not-allowed' : 'not-found';
}
