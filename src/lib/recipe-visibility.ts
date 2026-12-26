import { and, eq, inArray, isNull, type SQL } from 'drizzle-orm';
import { checkAdminAccess } from '@/lib/admin';
import { db } from '@/lib/db';
import { recipes } from '@/lib/db/schema';
import {
  isPublicRecipe,
  publicOrOwnRecipe,
  type RecipeVisibilityFields,
  recipeWithOwnerState,
} from '@/lib/recipe-public';

/**
 * Applies the rule in `recipe-public.ts` to the current caller (#32).
 *
 * What: resolves the caller, then answers "may this caller read this recipe" in
 * SQL and in memory. Admin is read from `users.is_admin` by `checkAdminAccess()`
 * (#22), never from the JWT. Without a session, or when the lookup fails, the
 * public rule applies. Callers that deny must answer exactly as they do for a
 * nonexistent recipe.
 * Test: `src/app/actions/__tests__/private-recipe-visibility.test.ts`,
 * `src/lib/__tests__/recipe-visibility-rule.test.ts`
 */

export interface RecipeViewer {
  userId: string | null;
  isAdmin: boolean;
}

/** A signed-out viewer: sees public recipes only. */
export const ANONYMOUS_VIEWER: RecipeViewer = { userId: null, isAdmin: false };

/** Resolves the current caller. Signed out or a failed lookup yields the public view. */
export async function getRecipeViewer(): Promise<RecipeViewer> {
  try {
    const { userId, isAdmin } = await checkAdminAccess();
    return userId ? { userId, isAdmin: isAdmin === true } : ANONYMOUS_VIEWER;
  } catch (error) {
    console.error('[recipe-visibility] viewer lookup failed; using the public view:', error);
    return ANONYMOUS_VIEWER;
  }
}

/** True when the viewer may read this recipe row. */
export function canViewRecipe(
  recipe: RecipeVisibilityFields & { user_id: string },
  viewer: RecipeViewer
): boolean {
  if (isPublicRecipe(recipe) || viewer.isAdmin) return true;
  return viewer.userId !== null && recipe.user_id === viewer.userId && !recipe.deleted_at;
}

/**
 * SQL form of `canViewRecipe` for queries on `recipes`. Returns undefined for
 * an admin (no restriction); drizzle's `and()` ignores an undefined operand.
 */
export function recipeVisibilityCondition(viewer: RecipeViewer): SQL | undefined {
  return viewer.isAdmin ? undefined : publicOrOwnRecipe(viewer.userId);
}

/**
 * #41: lookup used by every attach path (collections, favorites, meals, likes,
 * views, flags). Returns the recipe only when it exists, is not soft-deleted
 * and the viewer may read it; otherwise null, so a private recipe and a
 * nonexistent one get the same answer.
 */
export async function findViewableRecipe(recipeId: string, viewer: RecipeViewer) {
  const [recipe] = await db
    .select(recipeWithOwnerState)
    .from(recipes)
    .where(and(eq(recipes.id, recipeId), isNull(recipes.deleted_at)))
    .limit(1);
  return recipe && canViewRecipe(recipe, viewer) ? recipe : null;
}

/**
 * True when the current caller may read this recipe. Gates data that hangs off a
 * recipe id: comments, counts, tools, notes.
 */
export async function isRecipeViewable(recipeId: string): Promise<boolean> {
  const viewer = await getRecipeViewer();
  const rows = await db
    .select({ id: recipes.id })
    .from(recipes)
    .where(
      and(eq(recipes.id, recipeId), isNull(recipes.deleted_at), recipeVisibilityCondition(viewer))
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * Why: search results are cached per process, so an entry can outlive a change of
 * a recipe's status made in another process.
 * What: keeps the rows that satisfy `visible` now, in order. One primary-key query.
 */
export async function keepVisible<T extends { id: string }>(rows: T[], visible: SQL): Promise<T[]> {
  if (rows.length === 0) return rows;
  const ids = rows.map((row) => row.id);
  const current = await db
    .select({ id: recipes.id })
    .from(recipes)
    .where(and(inArray(recipes.id, ids), visible));
  const keep = new Set(current.map((row) => row.id));
  return rows.filter((row) => keep.has(row.id));
}

/** Cache-key segment that separates viewers whose visible recipe sets differ. */
export function recipeViewerScope(viewer: RecipeViewer): string {
  if (viewer.isAdmin) return 'admin';
  return viewer.userId ? `user:${viewer.userId}` : 'anonymous';
}
