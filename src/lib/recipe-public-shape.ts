import type { Recipe } from '@/lib/db/schema';
import type { RecipeReviewStatus } from '@/lib/recipe-review-status';
import type { RecipeViewer } from '@/lib/recipe-visibility';

/**
 * Why: list and search responses need one stated shape. This is an allowlist, so a new
 * `recipes` column stays on the server until it is added here.
 * What: the `recipes` columns the site's own pages and `/api/v1` clients read.
 * Test: `src/app/actions/__tests__/public-recipe-shape.test.ts`
 */
export const PUBLIC_RECIPE_FIELDS = [
  'id',
  'slug',
  'name',
  'description',
  'ingredients',
  'instructions',
  'prep_time',
  'cook_time',
  'servings',
  'difficulty',
  'cuisine',
  'tags',
  'image_url',
  'images',
  'is_ai_generated', // badge
  'is_public', // edit form default; v1 `isPublic` filter
  'is_system_recipe', // "Shared" badge
  'source', // credit line and fork attribution
  'created_at', // sort
  'updated_at', // sort
  'system_rating',
  'avg_user_rating',
  'total_user_ratings',
  'like_count',
  'fork_count',
  'collection_count',
  // Waste-reduction section and /recipes/zero-waste
  'resourcefulness_score',
  'waste_reduction_tags',
  'scrap_utilization_notes',
  'environmental_notes',
  // Structured data on the recipe page, and /api/v1
  'nutrition_info',
  'license',
  'video_url', // /api/v1 only
] as const satisfies readonly (keyof Recipe)[];

export type PublicRecipeField = (typeof PUBLIC_RECIPE_FIELDS)[number];

/** The recipe every caller may receive. */
export type PublicRecipe = Pick<Recipe, PublicRecipeField> & {
  /** Set only on a recipe that is not approved, which only its owner or an admin receives. */
  review_status?: RecipeReviewStatus;
};

/** A single-recipe response: the public shape, plus the other columns for the owner or an admin. */
export type ViewerRecipe = PublicRecipe & Partial<Omit<Recipe, PublicRecipeField>>;

/** Part of every search cache key, so entries of another shape are never read. Bump on change. */
export const RECIPE_SHAPE_VERSION = 'public-v1';

/**
 * Copies only `PUBLIC_RECIPE_FIELDS`, plus `review_status` on a recipe that is not approved.
 * Computed values (similarity, position) are added by the caller.
 */
export function toPublicRecipe<T extends PublicRecipeLike>(
  row: T
): Pick<T, Extract<keyof T, PublicRecipeField>> & { review_status?: RecipeReviewStatus } {
  const shaped: Record<string, unknown> = {};
  for (const field of PUBLIC_RECIPE_FIELDS) {
    if (field in row) shaped[field] = row[field];
  }
  const status = 'moderation_status' in row ? row.moderation_status : undefined;
  if (status === 'pending' || status === 'rejected' || status === 'flagged') {
    shaped.review_status = status;
  }
  return shaped as Pick<T, Extract<keyof T, PublicRecipeField>> & {
    review_status?: RecipeReviewStatus;
  };
}

/** Any row keyed by the public fields; the value types may be parsed ones (`ParsedRecipe`). */
type PublicRecipeLike = { [K in PublicRecipeField]: unknown };

/** The whole row for its owner or an admin, else the public shape. */
export function toViewerRecipe(row: Recipe, viewer: RecipeViewer): ViewerRecipe {
  const isOwner = viewer.userId !== null && row.user_id === viewer.userId;
  return isOwner || viewer.isAdmin ? row : toPublicRecipe(row);
}
