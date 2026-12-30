import { and, eq, getTableColumns, isNull, or, type SQL, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { recipes } from '@/lib/db/schema';
import { userNotSuspended } from '@/lib/suspension/condition';

/**
 * Who can see a recipe. This file is the only place that says so.
 *
 * - The public sees a recipe only when `is_public` is true, `moderation_status`
 *   is 'approved' and `deleted_at` is not set. Any other status, or none,
 *   counts as not approved.
 * - A suspended owner's recipes are hidden while the suspension is in force (#22).
 *   A site recipe (`is_system_recipe`) stays; the label has no other effect.
 * - The owner sees their own recipe in every state except deleted.
 * - An admin sees every recipe (`recipe-visibility.ts` resolves the caller).
 *
 * Every query on `recipes` uses one of these conditions, or `recipeVisibilityCondition`.
 * To add a condition, add it to `publicRecipeOf` and `isPublicRecipe`; every path follows.
 * Test: `src/lib/__tests__/recipe-visibility-rule.test.ts`,
 * `src/lib/__tests__/recipe-query-guard.test.ts`
 */

/** `recipes` or an alias of it; an alias has another table name in its column types. */
type RecipeColumns = Record<
  'is_public' | 'moderation_status' | 'deleted_at' | 'user_id' | 'is_system_recipe',
  PgColumn
>;

/** The public rule for `recipes` or an `alias(recipes, 'r')` in raw SQL. */
export function publicRecipeOf(table: RecipeColumns): SQL {
  return and(
    eq(table.is_public, true),
    eq(table.moderation_status, 'approved'),
    isNull(table.deleted_at),
    or(eq(table.is_system_recipe, true), userNotSuspended(table.user_id))
  ) as SQL;
}

export const publicRecipe = publicRecipeOf(recipes);

/**
 * The review queue: public recipes that wait for a decision. A private recipe is
 * not in it; when its owner makes it public, it is.
 */
export const waitingForReview = and(
  eq(recipes.is_public, true),
  eq(recipes.moderation_status, 'pending'),
  isNull(recipes.deleted_at)
) as SQL;

/** The user's own recipes, in every state except deleted. */
export function ownRecipeOf(table: RecipeColumns, userId: string): SQL {
  return and(eq(table.user_id, userId), isNull(table.deleted_at)) as SQL;
}

export function ownRecipe(userId: string): SQL {
  return ownRecipeOf(recipes, userId);
}

/** Public recipes plus the user's own. Without a user, public recipes only. */
export function publicOrOwnRecipeOf(table: RecipeColumns, userId: string | null | undefined): SQL {
  if (!userId) return publicRecipeOf(table);
  return or(publicRecipeOf(table), ownRecipeOf(table, userId)) as SQL;
}

export function publicOrOwnRecipe(userId: string | null | undefined): SQL {
  return publicOrOwnRecipeOf(recipes, userId);
}

/** The owner's suspension state, for a row that an in-memory check reads. */
export const ownerSuspended = sql`NOT ${userNotSuspended(recipes.user_id)}`.mapWith(Boolean);

/** A whole `recipes` row with the owner's state: `db.select(recipeWithOwnerState).from(recipes)`. */
export const recipeWithOwnerState = {
  ...getTableColumns(recipes),
  owner_suspended: ownerSuspended,
};

/** The fields an in-memory check needs. Select all of them; `ownerSuspended` gives the last. */
export interface RecipeVisibilityFields {
  is_public: boolean | null;
  moderation_status: string | null | undefined;
  deleted_at: Date | null | undefined;
  is_system_recipe: boolean | null | undefined;
  owner_suspended: boolean;
}

/** In-memory form of `publicRecipe`. */
export function isPublicRecipe(recipe: RecipeVisibilityFields): boolean {
  return (
    recipe.is_public === true &&
    recipe.moderation_status === 'approved' &&
    (recipe.deleted_at === undefined || recipe.deleted_at === null) &&
    (recipe.is_system_recipe === true || recipe.owner_suspended === false)
  );
}

/**
 * The status a new recipe starts with. System crawls and admin imports are
 * approved; a recipe from any other account waits for review. Callers pass the
 * result of their own server-side admin check, never a request field.
 */
export function newRecipeStatus(isAdminOrSystem: boolean): 'approved' | 'pending' {
  return isAdminOrSystem ? 'approved' : 'pending';
}
