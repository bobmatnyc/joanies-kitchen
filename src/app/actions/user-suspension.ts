'use server';

import { and, desc, eq, ilike, isNull, or } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { requireAdmin } from '@/lib/admin';
import { invalidateRecipeCaches } from '@/lib/cache';
import { db } from '@/lib/db';
import { users, userSuspensions } from '@/lib/db/auth-schema';
import { userProfiles } from '@/lib/db/user-discovery-schema';
import { liftSuspension, type SuspendOutcome, suspendUser } from '@/lib/suspension';

/**
 * Admin server actions behind /admin/users — #22.
 *
 * Why: only an admin may see or change suspensions, whatever the caller sends.
 * What: every action calls `requireAdmin()` first. The two writes need a reason
 * and answer `{ success, error }`; the two reads throw.
 * Test: `src/lib/suspension/__tests__/suspension.test.ts`
 */

export interface SuspensionResult {
  success: boolean;
  error?: string;
}

const MAX_REASON = 1000;
const FAILED = 'Something went wrong. Nothing was changed. Please try again.';
const REASON_REQUIRED = `Give a reason of at most ${MAX_REASON} characters.`;

const REFUSALS: Record<Exclude<SuspendOutcome, 'suspended'>, string> = {
  self: 'You cannot suspend yourself.',
  'not-found': 'User not found.',
  'already-suspended': 'This user is already suspended.',
  'not-allowed': 'Your admin access has ended.',
};

function validReason(value: unknown): string | null {
  const reason = typeof value === 'string' ? value.trim() : '';
  return reason && reason.length <= MAX_REASON ? reason : null;
}

/** Drops cached pages and search results that show the user's content. Never fails a committed change. */
function refreshPublicPages(): void {
  try {
    invalidateRecipeCaches();
    revalidatePath('/', 'layout');
  } catch (error) {
    console.error('[user-suspension] cache refresh failed:', error);
  }
}

export async function suspendUserAction(
  userId: string,
  reasonInput: string
): Promise<SuspensionResult> {
  try {
    const { userId: actorId } = await requireAdmin();
    const reason = validReason(reasonInput);
    if (!reason) return { success: false, error: REASON_REQUIRED };
    if (typeof userId !== 'string') return { success: false, error: REFUSALS['not-found'] };

    const outcome = await suspendUser({ actorId, userId, reason });
    if (outcome !== 'suspended') return { success: false, error: REFUSALS[outcome] };
  } catch (error) {
    console.error('[suspendUserAction] failed:', error);
    return { success: false, error: FAILED };
  }
  refreshPublicPages();
  return { success: true };
}

export async function liftSuspensionAction(
  suspensionId: string,
  reasonInput: string
): Promise<SuspensionResult> {
  try {
    const { userId: actorId } = await requireAdmin();
    const reason = validReason(reasonInput);
    if (!reason) return { success: false, error: REASON_REQUIRED };
    const outcome =
      typeof suspensionId === 'string'
        ? await liftSuspension({ actorId, suspensionId, reason })
        : 'not-found';
    if (outcome === 'not-allowed') return { success: false, error: REFUSALS[outcome] };
    if (outcome !== 'lifted') {
      return { success: false, error: 'This suspension is already lifted.' };
    }
  } catch (error) {
    console.error('[liftSuspensionAction] failed:', error);
    return { success: false, error: FAILED };
  }
  refreshPublicPages();
  return { success: true };
}

/** Up to 25 users whose id is `query`, or whose email, name or username contains it. */
export async function findUsers(query: string) {
  await requireAdmin();
  const term = query.trim();
  if (!term) return [];
  const contains = `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  return db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      isAdmin: users.is_admin,
      username: userProfiles.username,
      suspensionId: userSuspensions.id,
    })
    .from(users)
    .leftJoin(userProfiles, eq(userProfiles.user_id, users.id))
    .leftJoin(
      userSuspensions,
      and(eq(userSuspensions.suspended_user_id, users.id), isNull(userSuspensions.lifted_at))
    )
    .where(
      or(
        eq(users.id, term),
        ilike(users.email, contains),
        ilike(users.name, contains),
        ilike(userProfiles.username, contains)
      )
    )
    .orderBy(users.email)
    .limit(25);
}

/** The latest 100 suspensions, lifted ones included. `email` is null once the account is deleted. */
export async function listSuspensions() {
  await requireAdmin();
  return db
    .select({
      id: userSuspensions.id,
      userId: userSuspensions.suspended_user_id,
      email: users.email,
      reason: userSuspensions.reason,
      suspendedAt: userSuspensions.suspended_at,
      suspendedBy: userSuspensions.suspended_by,
      liftedAt: userSuspensions.lifted_at,
      liftedBy: userSuspensions.lifted_by,
      liftReason: userSuspensions.lift_reason,
    })
    .from(userSuspensions)
    .leftJoin(users, eq(users.id, userSuspensions.suspended_user_id))
    .orderBy(desc(userSuspensions.suspended_at))
    .limit(100);
}
