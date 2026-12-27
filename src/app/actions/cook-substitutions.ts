'use server';

import { and, asc, desc, eq, ilike, or, sql } from 'drizzle-orm';
import { insertUnlessPendingDeletion } from '@/lib/account-deletion/guarded-insert';
import { requireAdmin } from '@/lib/admin';
import { authorActive, contentColumns, substitutionVersion } from '@/lib/cook-substitutions';
import {
  type CookSubstitutionContent,
  readSubstitution,
  storedIngredientKey,
} from '@/lib/cook-substitutions/content';
import { db } from '@/lib/db';
import { cookSubstitutions } from '@/lib/db/user-discovery-schema';
import { type MemberUsage, reserveMemberUsage } from '@/lib/rate-limit/member-limits';
import { getSessionUserId } from '@/lib/session-user';

/**
 * Suggesting, editing and reviewing substitutions from cooks (jk-T0s).
 *
 * Why: these are the only writes to `cook_substitutions`, so ownership, limits
 * and the review rule are here.
 * What: an author reads and writes only their own rows. Every edit goes back to
 * review. The review actions call `requireAdmin()` first. The writes answer
 * `{ success, error }` in plain words; the reads throw. Public reads are in
 * `src/lib/cook-substitutions`.
 * Test: `src/app/actions/__tests__/cook-substitutions.test.ts`
 */

export interface CookSubstitutionResult {
  success: boolean;
  error?: string;
}

export type SubstitutionStatus = (typeof cookSubstitutions.$inferSelect)['status'];

const SIGNED_OUT = 'You are not signed in, or your account is suspended. Nothing was saved.';
const BLOCKED =
  'Your account is suspended or scheduled for deletion, so you cannot suggest substitutions.';
const GONE = 'This suggestion no longer exists, or your account cannot change it.';
const FAILED = 'Something went wrong. Nothing was changed. Please try again.';
const MAX_REASON = 1000;
/** Rows on one review page. */
const REVIEW_PAGE = 100;

const refused = (error: string): CookSubstitutionResult => ({ success: false, error });

/** Checks the caller, the text and the limit, then runs `write`, which answers a refusal or null. */
async function save(
  input: unknown,
  write: (userId: string, content: CookSubstitutionContent) => Promise<string | null>
): Promise<CookSubstitutionResult> {
  let usage: MemberUsage | undefined;
  try {
    const userId = await getSessionUserId();
    if (!userId) return refused(SIGNED_OUT);
    const read = readSubstitution(input);
    if ('error' in read) return refused(read.error);

    usage = await reserveMemberUsage('substitution', userId);
    if (usage.refusal) return refused(usage.refusal.error);

    const problem = await write(userId, read.content);
    if (!problem) return { success: true };
    await usage.release();
    return refused(problem);
  } catch (error) {
    console.error('[cook-substitutions] save failed:', error);
    await usage?.release();
    return refused(FAILED);
  }
}

export async function suggestSubstitution(input: unknown): Promise<CookSubstitutionResult> {
  return save(input, async (userId, content) => {
    const { allowed } = await insertUnlessPendingDeletion(
      cookSubstitutions,
      { ...content, ingredient_key: storedIngredientKey(content.ingredient), user_id: userId },
      userId
    );
    return allowed ? null : BLOCKED;
  });
}

/** Saves the author's new text and sends it to review, whatever the status was. */
export async function editSubstitution(
  id: string,
  input: unknown
): Promise<CookSubstitutionResult> {
  return save(input, async (userId, content) => {
    const changed = await db
      .update(cookSubstitutions)
      .set({
        ...content,
        ingredient_key: storedIngredientKey(content.ingredient),
        status: 'pending',
        review_note: null,
        updated_at: new Date(),
      })
      .where(and(eq(cookSubstitutions.id, id), eq(cookSubstitutions.user_id, userId), authorActive))
      .returning({ id: cookSubstitutions.id });
    return changed.length > 0 ? null : GONE;
  });
}

/** The author deletes their own suggestion for good. */
export async function deleteSubstitution(id: string): Promise<CookSubstitutionResult> {
  try {
    const userId = await getSessionUserId();
    if (!userId) return refused(SIGNED_OUT);
    const deleted = await db
      .delete(cookSubstitutions)
      .where(and(eq(cookSubstitutions.id, id), eq(cookSubstitutions.user_id, userId)))
      .returning({ id: cookSubstitutions.id });
    return deleted.length > 0 ? { success: true } : refused(GONE);
  } catch (error) {
    console.error('[cook-substitutions] delete failed:', error);
    return refused(FAILED);
  }
}

/** The caller's own suggestions in every state, newest first. Empty when signed out. */
export async function getMySubstitutions() {
  const userId = await getSessionUserId();
  if (!userId) return [];
  return db
    .select({
      id: cookSubstitutions.id,
      ...contentColumns,
      status: cookSubstitutions.status,
      reviewNote: cookSubstitutions.review_note,
    })
    .from(cookSubstitutions)
    .where(eq(cookSubstitutions.user_id, userId))
    .orderBy(desc(cookSubstitutions.created_at));
}

/**
 * The admin's review list: at most 100 rows with this status whose ingredient or
 * substitute contains `query`. The queue starts with the longest wait and leaves
 * out inactive authors, whose rows are hidden anyway; the other lists start with
 * the latest decision.
 */
export async function getSubstitutionsForReview(status: SubstitutionStatus, query = '') {
  await requireAdmin();
  const contains = `%${query.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  return db
    .select({
      id: cookSubstitutions.id,
      ...contentColumns,
      version: substitutionVersion,
      userId: cookSubstitutions.user_id,
      status: cookSubstitutions.status,
      reviewNote: cookSubstitutions.review_note,
      reviewedAt: cookSubstitutions.reviewed_at,
      updatedAt: cookSubstitutions.updated_at,
    })
    .from(cookSubstitutions)
    .where(
      and(
        eq(cookSubstitutions.status, status),
        status === 'pending' ? authorActive : undefined,
        or(
          ilike(cookSubstitutions.ingredient, contains),
          ilike(cookSubstitutions.substitute, contains)
        )
      )
    )
    .orderBy(
      status === 'pending'
        ? asc(cookSubstitutions.updated_at)
        : sql`${cookSubstitutions.reviewed_at} DESC NULLS LAST`
    )
    .limit(REVIEW_PAGE);
}

/** Makes a waiting suggestion public, only when its text is still what the admin read. */
export async function approveSubstitution(
  id: string,
  seenVersion: string
): Promise<CookSubstitutionResult> {
  try {
    const { userId } = await requireAdmin();
    const approved = await db
      .update(cookSubstitutions)
      .set({ status: 'approved', reviewed_by: userId, reviewed_at: new Date(), review_note: null })
      .where(
        and(
          eq(cookSubstitutions.id, id),
          eq(cookSubstitutions.status, 'pending'),
          eq(substitutionVersion, seenVersion)
        )
      )
      .returning({ id: cookSubstitutions.id });
    if (approved.length > 0) return { success: true };
    return refused(
      'This suggestion changed, or was decided, after you opened this page. Reload the page and read it again.'
    );
  } catch (error) {
    console.error('[cook-substitutions] approve failed:', error);
    return refused(FAILED);
  }
}

/** Rejects a waiting suggestion or removes a public one. The author reads the reason. */
export async function rejectSubstitution(
  id: string,
  reasonInput: string
): Promise<CookSubstitutionResult> {
  try {
    const { userId } = await requireAdmin();
    const reason = typeof reasonInput === 'string' ? reasonInput.trim() : '';
    if (!reason || reason.length > MAX_REASON) {
      return refused(`Give a reason of at most ${MAX_REASON} characters.`);
    }
    const rejected = await db
      .update(cookSubstitutions)
      .set({
        status: 'rejected',
        reviewed_by: userId,
        reviewed_at: new Date(),
        review_note: reason,
      })
      .where(eq(cookSubstitutions.id, id))
      .returning({ id: cookSubstitutions.id });
    return rejected.length > 0 ? { success: true } : refused(GONE);
  } catch (error) {
    console.error('[cook-substitutions] reject failed:', error);
    return refused(FAILED);
  }
}
