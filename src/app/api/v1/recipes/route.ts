/**
 * REST API v1 - Recipes Collection Endpoints
 *
 * GET    /api/v1/recipes - List user's recipes with filters
 * POST   /api/v1/recipes - Create new recipe
 *
 * Authentication: Requires a signed-in session or API key
 * Authorization: Scope-based permissions
 */

import type { NextRequest } from 'next/server';
import { createRecipe, getRecipes, searchRecipes } from '@/app/actions/recipes';
import { isPendingDeletionRefusal } from '@/lib/account-deletion/guarded-insert';
import {
  apiError,
  apiSuccess,
  apiSuccessPaginated,
  applyFilters,
  applyPagination,
  applySorting,
  parseJsonBody,
  parseQueryParams,
} from '@/lib/api';
import { requireScopes, SCOPES } from '@/lib/api-auth';
import type { NewRecipe } from '@/lib/db/schema';
import { isRateLimitRefusal, refusalResponse } from '@/lib/rate-limit/refusal';
import { isTextRefusal } from '@/lib/rate-limit/text-limits';
import { createRecipeSchema, listRecipesQuerySchema } from '@/lib/validations/recipe-api';

/**
 * GET /api/v1/recipes
 *
 * List recipes for the authenticated user with optional filtering
 *
 * Query Parameters:
 * - tags: Comma-separated list of tags to filter by
 * - search: Text search query
 * - page: Page number (default: 1)
 * - limit: Items per page (default: 20, max: 100)
 * - sortBy: Sort field (created_at, updated_at, name)
 * - order: Sort order (asc, desc)
 * - cuisine: Filter by cuisine type
 * - difficulty: Filter by difficulty (easy, medium, hard)
 * - isPublic: Filter by public/private status
 *
 * Response:
 * {
 *   success: true,
 *   data: {
 *     recipes: Recipe[],
 *     pagination: {
 *       page: number,
 *       limit: number,
 *       total: number,
 *       totalPages: number,
 *       hasMore: boolean
 *     }
 *   }
 * }
 *
 * Errors:
 * - 401: Not authenticated
 * - 403: Insufficient permissions (missing read:recipes scope)
 * - 400: Invalid query parameters
 * - 500: Internal server error
 */
export const GET = requireScopes([SCOPES.READ_RECIPES], async (request: NextRequest, _auth) => {
  try {
    // Parse and validate query parameters
    const parsed = parseQueryParams(request, listRecipesQuerySchema);
    if ('error' in parsed) return parsed.error;

    const { data: validatedQuery } = parsed;

    // Fetch recipes (search or regular listing)
    const result = validatedQuery.search
      ? await searchRecipes(validatedQuery.search)
      : await getRecipes(
          validatedQuery.tags ? validatedQuery.tags.split(',').map((t) => t.trim()) : undefined
        );

    if (!result.success) {
      return apiError(result.error || 'Failed to fetch recipes', 500);
    }

    let recipes = result.data || [];

    // Build filter criteria
    const filters: Record<string, unknown> = {};
    if (validatedQuery.cuisine) filters.cuisine = validatedQuery.cuisine;
    if (validatedQuery.difficulty) filters.difficulty = validatedQuery.difficulty;
    if (validatedQuery.isPublic !== undefined) filters.is_public = validatedQuery.isPublic;

    // Apply filters
    recipes = applyFilters(recipes, filters);

    // Apply sorting (defaults guaranteed by schema)
    recipes = applySorting(recipes, validatedQuery.sortBy!, validatedQuery.order!);

    // Apply pagination (defaults guaranteed by schema)
    const { items: paginatedRecipes, total } = applyPagination(
      recipes,
      validatedQuery.page!,
      validatedQuery.limit!
    );

    return apiSuccessPaginated(
      paginatedRecipes,
      validatedQuery.page!,
      validatedQuery.limit!,
      total
    );
  } catch (error) {
    console.error('Error fetching recipes:', error);
    return apiError('Internal server error');
  }
});

/**
 * POST /api/v1/recipes
 *
 * Create a new recipe for the authenticated user
 *
 * Request Body:
 * {
 *   name: string,
 *   description?: string,
 *   ingredients: string[],
 *   instructions: string[],
 *   prep_time?: number,
 *   cook_time?: number,
 *   servings?: number,
 *   difficulty?: 'easy' | 'medium' | 'hard',
 *   cuisine?: string,
 *   tags?: string[],
 *   images?: string[],
 *   is_public?: boolean,
 *   is_meal_prep_friendly?: boolean,
 *   nutrition_info?: object,
 *   video_url?: string,
 *   source?: string,
 *   license?: 'PUBLIC_DOMAIN' | 'CC_BY' | ... (see schema)
 * }
 *
 * Response:
 * {
 *   success: true,
 *   data: Recipe
 * }
 *
 * Errors:
 * - 401: Not authenticated
 * - 403: Insufficient permissions (missing write:recipes scope), or the account
 *   has a pending deletion (#220)
 * - 400: Invalid request body
 * - 429: New-recipe limit reached (Retry-After); 503 when it cannot be checked
 * - 500: Internal server error
 */
export const POST = requireScopes([SCOPES.WRITE_RECIPES], async (request: NextRequest, _auth) => {
  try {
    // Parse and validate request body
    const parsed = await parseJsonBody(request, createRecipeSchema);
    if ('error' in parsed) return parsed.error;

    const { data: validatedData } = parsed;

    // Map Zod-validated input to NewRecipe format.
    // The action expects JSON-stringified fields (ingredients, instructions, tags, images,
    // nutrition_info), but the Zod schema returns typed arrays/objects.
    // The createRecipe action converts arrays internally; we only need to handle
    // nutrition_info and images which the action does NOT convert.
    const recipeInput: Omit<NewRecipe, 'id' | 'created_at' | 'updated_at' | 'user_id'> = {
      ...validatedData,
      ingredients: JSON.stringify(validatedData.ingredients),
      instructions: JSON.stringify(validatedData.instructions),
      tags: validatedData.tags ? JSON.stringify(validatedData.tags) : null,
      images: validatedData.images ? JSON.stringify(validatedData.images) : null,
      nutrition_info: validatedData.nutrition_info
        ? JSON.stringify(validatedData.nutrition_info)
        : null,
    };
    const result = await createRecipe(recipeInput);

    if (!result.success) {
      if (isRateLimitRefusal(result)) return refusalResponse(result); // jk-T0f: 429 or 503
      if (isTextRefusal(result)) return apiError(result.error, 400); // jk-T0f
      // #220: the account has a pending deletion; nothing was written.
      return apiError(
        result.error || 'Failed to create recipe',
        isPendingDeletionRefusal(result) ? 403 : 500
      );
    }

    return apiSuccess(result.data, 201);
  } catch (error) {
    console.error('Error creating recipe:', error);
    return apiError('Internal server error');
  }
});
