'use server';

import { and, count, desc, eq } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { authorNotPendingDeletion } from '@/lib/account-deletion';
import {
  insertUnlessPendingDeletion,
  pendingDeletionError,
} from '@/lib/account-deletion/guarded-insert';
import { requireAdmin } from '@/lib/admin';
import { unhideCommentResolvingReports } from '@/lib/comment-moderation';
import { db } from '@/lib/db';
import { recipeComments, recipeForks, recipes } from '@/lib/db/schema';
import { userProfiles } from '@/lib/db/user-discovery-schema';
import { TEXT_LIMITS } from '@/lib/rate-limit/limits';
import { memberLimitRefusal } from '@/lib/rate-limit/member-limits';
import { textProblem } from '@/lib/rate-limit/text-limits';
import { ownerSuspended, recipeWithOwnerState } from '@/lib/recipe-public';
import { type PublicRecipe, toPublicRecipe } from '@/lib/recipe-public-shape';
import { canViewRecipe, getRecipeViewer, isRecipeViewable } from '@/lib/recipe-visibility';
import { forkRecipeUnlessPendingDeletion } from '@/lib/services/social-service';
import { getSessionUserId } from '@/lib/session-user';
import { userNotSuspended } from '@/lib/suspension/check';
import { toErrorMessage } from '@/lib/utils/error-handling';

// ==================
// TYPE DEFINITIONS
// ==================

export interface DataResult<T> {
  success: boolean;
  data: T;
  error?: string;
}

export interface SuccessResult {
  success: boolean;
  error?: string;
}

// ==================
// RECIPE FORKS
// ==================

/**
 * Fork a recipe (create a copy with attribution to original)
 */
export async function forkRecipe(
  originalRecipeId: string
): Promise<DataResult<typeof recipes.$inferSelect> | SuccessResult> {
  try {
    const viewer = await getRecipeViewer();
    const { userId } = viewer;

    if (!userId) {
      return { success: false, error: 'Authentication required' };
    }

    // Get the original recipe
    const originalRecipe = await db
      .select(recipeWithOwnerState)
      .from(recipes)
      .where(eq(recipes.id, originalRecipeId))
      .limit(1);

    // #32: forking copies content; a recipe the caller may not read answers as nonexistent.
    if (originalRecipe.length === 0 || !canViewRecipe(originalRecipe[0], viewer)) {
      return { success: false, error: 'Recipe not found' };
    }

    const limited = await memberLimitRefusal('new-recipe', userId); // jk-T0f
    if (limited) return limited;

    // #208: the copy and its fork link are one guarded statement; nothing for a pending account.
    const newRecipe = await forkRecipeUnlessPendingDeletion(userId, originalRecipe[0]);
    if (!newRecipe) {
      return { success: false, error: pendingDeletionError('fork recipes') };
    }

    revalidatePath('/recipes');
    revalidatePath(`/recipes/${originalRecipeId}`);

    return {
      success: true,
      data: newRecipe,
    };
  } catch (error) {
    console.error('[forkRecipe] Error:', error);
    return {
      success: false,
      error: toErrorMessage(error),
    };
  }
}

/**
 * Get fork count for a recipe
 */
export async function getRecipeForkCount(recipeId: string): Promise<DataResult<number>> {
  try {
    if (!(await isRecipeViewable(recipeId))) return { success: true, data: 0 };

    const result = await db
      .select({ count: count() })
      .from(recipeForks)
      .where(eq(recipeForks.original_recipe_id, recipeId));

    return {
      success: true,
      data: result[0]?.count || 0,
    };
  } catch (error) {
    console.error('[getRecipeForkCount] Error:', error);
    return {
      success: false,
      error: toErrorMessage(error),
      data: 0,
    };
  }
}

/**
 * Get original recipe info for a forked recipe
 */
export async function getOriginalRecipe(
  forkedRecipeId: string
): Promise<DataResult<{ originalRecipe: PublicRecipe; forkedAt: Date | null } | null>> {
  try {
    const forkInfo = await db
      .select({
        originalRecipe: recipeWithOwnerState,
        forkedAt: recipeForks.created_at,
      })
      .from(recipeForks)
      .innerJoin(recipes, eq(recipeForks.original_recipe_id, recipes.id))
      .where(eq(recipeForks.recipe_id, forkedRecipeId))
      .limit(1);

    // #32: both the fork and its original must be readable by the caller.
    const viewer = await getRecipeViewer();
    const [forked] = await db
      .select({
        is_public: recipes.is_public,
        moderation_status: recipes.moderation_status,
        deleted_at: recipes.deleted_at,
        user_id: recipes.user_id,
        is_system_recipe: recipes.is_system_recipe,
        owner_suspended: ownerSuspended,
      })
      .from(recipes)
      .where(eq(recipes.id, forkedRecipeId))
      .limit(1);
    if (
      forkInfo.length === 0 ||
      !forked ||
      !canViewRecipe(forked, viewer) ||
      !canViewRecipe(forkInfo[0].originalRecipe, viewer)
    ) {
      return { success: true, data: null };
    }

    return {
      success: true,
      data: { ...forkInfo[0], originalRecipe: toPublicRecipe(forkInfo[0].originalRecipe) },
    };
  } catch (error) {
    console.error('[getOriginalRecipe] Error:', error);
    return {
      success: false,
      error: toErrorMessage(error),
      data: null,
    };
  }
}

// ==================
// RECIPE COMMENTS
// ==================

/**
 * Add a comment to a recipe
 */
export async function addRecipeComment(
  recipeId: string,
  content: string
): Promise<DataResult<typeof recipeComments.$inferSelect> | SuccessResult> {
  try {
    const userId = await getSessionUserId();

    if (!userId) {
      return { success: false, error: 'Authentication required' };
    }

    if (!content || content.trim().length === 0) {
      return { success: false, error: 'Comment cannot be empty' };
    }

    const tooLong = textProblem('comment', content.trim(), TEXT_LIMITS.comment); // jk-T0f
    if (tooLong) return tooLong;

    if (!(await isRecipeViewable(recipeId))) {
      return { success: false, error: 'Recipe not found' };
    }

    const limited = await memberLimitRefusal('comment', userId); // jk-T0f
    if (limited) return limited;

    // #208: refused in the insert statement itself for an account pending deletion.
    const { row: comment } = await insertUnlessPendingDeletion(
      recipeComments,
      { recipe_id: recipeId, user_id: userId, content: content.trim() },
      userId
    );
    if (!comment) {
      return { success: false, error: pendingDeletionError('comment on recipes') };
    }

    revalidatePath(`/recipes/${recipeId}`);

    return {
      success: true,
      data: comment,
    };
  } catch (error) {
    console.error('[addRecipeComment] Error:', error);
    return {
      success: false,
      error: toErrorMessage(error),
    };
  }
}

export interface RecipeCommentWithProfile {
  id: string;
  user_id: string;
  recipe_id: string;
  content: string;
  is_edited: boolean;
  is_flagged: boolean;
  created_at: Date;
  updated_at: Date;
  user_name: string;
  user_avatar?: string;
}

/**
 * Get comments for a recipe with user profile data
 */
export async function getRecipeComments(
  recipeId: string
): Promise<DataResult<RecipeCommentWithProfile[]>> {
  try {
    if (!(await isRecipeViewable(recipeId))) return { success: true, data: [] };

    const commentsWithProfiles = await db
      .select({
        id: recipeComments.id,
        userId: recipeComments.user_id,
        recipeId: recipeComments.recipe_id,
        content: recipeComments.content,
        isEdited: recipeComments.is_edited,
        isFlagged: recipeComments.is_flagged,
        createdAt: recipeComments.created_at,
        updatedAt: recipeComments.updated_at,
        displayName: userProfiles.display_name,
        avatar: userProfiles.profile_image_url,
      })
      .from(recipeComments)
      .leftJoin(userProfiles, eq(recipeComments.user_id, userProfiles.user_id))
      .where(
        and(
          eq(recipeComments.recipe_id, recipeId),
          eq(recipeComments.is_flagged, false), // Don't show flagged comments
          // #103: hide comments by an author with a pending account deletion.
          authorNotPendingDeletion(recipeComments.user_id),
          userNotSuspended(recipeComments.user_id) // #22
        )
      )
      .orderBy(desc(recipeComments.created_at));

    const comments = commentsWithProfiles.map((c) => ({
      id: c.id,
      user_id: c.userId,
      recipe_id: c.recipeId,
      content: c.content,
      is_edited: c.isEdited,
      is_flagged: c.isFlagged,
      created_at: c.createdAt || new Date(),
      updated_at: c.updatedAt || new Date(),
      user_name: c.displayName || 'Anonymous User',
      user_avatar: c.avatar || undefined,
    }));

    return {
      success: true,
      data: comments,
    };
  } catch (error) {
    console.error('[getRecipeComments] Error:', error);
    return {
      success: false,
      error: toErrorMessage(error),
      data: [],
    };
  }
}

/**
 * Update a comment
 */
export async function updateRecipeComment(
  commentId: string,
  content: string
): Promise<DataResult<typeof recipeComments.$inferSelect> | SuccessResult> {
  try {
    const userId = await getSessionUserId();

    if (!userId) {
      return { success: false, error: 'Authentication required' };
    }

    if (!content || content.trim().length === 0) {
      return { success: false, error: 'Comment cannot be empty' };
    }

    // Check if user owns the comment
    const comment = await db
      .select()
      .from(recipeComments)
      .where(eq(recipeComments.id, commentId))
      .limit(1);

    if (comment.length === 0) {
      return { success: false, error: 'Comment not found' };
    }

    if (comment[0].user_id !== userId) {
      return { success: false, error: 'Unauthorized' };
    }

    const tooLong = textProblem(
      'comment',
      content.trim(),
      TEXT_LIMITS.comment,
      comment[0].content
    ); // jk-T0f
    if (tooLong) return tooLong;

    const [updatedComment] = await db
      .update(recipeComments)
      .set({
        content: content.trim(),
        is_edited: true,
        updated_at: new Date(),
      })
      .where(eq(recipeComments.id, commentId))
      .returning();

    revalidatePath(`/recipes/${comment[0].recipe_id}`);

    return {
      success: true,
      data: updatedComment,
    };
  } catch (error) {
    console.error('[updateRecipeComment] Error:', error);
    return {
      success: false,
      error: toErrorMessage(error),
    };
  }
}

/**
 * Delete a comment
 */
export async function deleteRecipeComment(commentId: string): Promise<SuccessResult> {
  try {
    const userId = await getSessionUserId();

    if (!userId) {
      return { success: false, error: 'Authentication required' };
    }

    // Check if user owns the comment
    const comment = await db
      .select()
      .from(recipeComments)
      .where(eq(recipeComments.id, commentId))
      .limit(1);

    if (comment.length === 0) {
      return { success: false, error: 'Comment not found' };
    }

    if (comment[0].user_id !== userId) {
      return { success: false, error: 'Unauthorized' };
    }

    await db.delete(recipeComments).where(eq(recipeComments.id, commentId));

    revalidatePath(`/recipes/${comment[0].recipe_id}`);

    return {
      success: true,
    };
  } catch (error) {
    console.error('[deleteRecipeComment] Error:', error);
    return {
      success: false,
      error: toErrorMessage(error),
    };
  }
}

/**
 * Get comment count for a recipe
 */
export async function getRecipeCommentCount(recipeId: string): Promise<DataResult<number>> {
  try {
    if (!(await isRecipeViewable(recipeId))) return { success: true, data: 0 };

    const result = await db
      .select({ count: count() })
      .from(recipeComments)
      .where(
        and(
          eq(recipeComments.recipe_id, recipeId),
          eq(recipeComments.is_flagged, false),
          authorNotPendingDeletion(recipeComments.user_id), // #103
          userNotSuspended(recipeComments.user_id) // #22
        )
      );

    return {
      success: true,
      data: result[0]?.count || 0,
    };
  } catch (error) {
    console.error('[getRecipeCommentCount] Error:', error);
    return {
      success: false,
      error: toErrorMessage(error),
      data: 0,
    };
  }
}

/**
 * Why: #59 lets an admin hide an abusive comment without deleting it.
 * What: admin-only. Sets (`hidden: true`) or clears `recipe_comments.is_flagged`;
 * `getRecipeComments` and `getRecipeCommentCount` already exclude flagged rows.
 * An unhide also dismisses the comment's pending reports in the same transaction
 * (#194, `unhideCommentResolvingReports`). #59: an unhide of a visible comment
 * returns `STALE_HIDDEN_COMMENT_ERROR` and writes nothing.
 * A comment id that matches no row, or any thrown error, returns `success: false`.
 * Test: `src/app/actions/__tests__/report-moderation.test.ts`,
 * `src/app/actions/__tests__/comment-reports.test.ts`
 */
export async function setCommentHidden(commentId: string, hidden: boolean): Promise<SuccessResult> {
  try {
    const { userId } = await requireAdmin();

    // #194: an unhide must not leave pending reports that re-hide on the next report.
    const updated = hidden
      ? ((
          await db
            .update(recipeComments)
            .set({ is_flagged: true, updated_at: new Date() })
            .where(eq(recipeComments.id, commentId))
            .returning({ recipeId: recipeComments.recipe_id })
        )[0] ?? { error: 'Comment not found' })
      : await unhideCommentResolvingReports(commentId, userId, null);

    if ('error' in updated) {
      return { success: false, error: updated.error };
    }

    revalidatePath(`/recipes/${updated.recipeId}`);
    return { success: true };
  } catch (error) {
    console.error('[setCommentHidden] Error:', error);
    return { success: false, error: toErrorMessage(error) };
  }
}
