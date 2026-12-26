'use server';

import { and, asc, desc, eq, ilike, inArray, or, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  ENABLE_CACHE_STATS,
  generateIngredientSearchKey,
  generateIngredientSuggestionsKey,
  generatePopularIngredientsKey,
  searchCaches,
} from '@/lib/cache';
import { db } from '@/lib/db';
import {
  type IngredientWithStats,
  ingredientStatistics,
  ingredients,
  type RecipeIngredientWithDetails,
  recipeIngredients,
} from '@/lib/db/ingredients-schema';
import { recipes } from '@/lib/db/schema';
import { applyConsolidation, getVariantsForCanonical } from '@/lib/ingredients/consolidation-map';
import { rankAndDedupeSuggestions } from '@/lib/ingredients/suggestion-ranking';
import { isPublicRecipe, publicRecipe, systemRecipe } from '@/lib/recipe-public';
import { RECIPE_SHAPE_VERSION, toPublicRecipe } from '@/lib/recipe-public-shape';
import { type RecipeWithSimilarity, rankRecipes } from '@/lib/search';
import {
  boundedListLimit,
  boundedOffset,
  boundedSearchLimit,
  DEFAULT_SEARCH_RESULTS,
  MAX_SEARCH_OFFSET,
  MAX_SEARCH_RESULTS,
} from '@/lib/search/result-limits';
import { getSessionUserId } from '@/lib/session-user';
import { toErrorMessage } from '@/lib/utils/error-handling';
import type {
  IngredientSearchResult,
  RecipeWithMatch,
  SuggestionResult,
} from '@/types/ingredient-search';

// ============================================================================
// VALIDATION SCHEMAS (Internal only - not exported)
// ============================================================================

/**
 * Match modes for ingredient-based recipe search
 */
const MatchMode = z.enum(['all', 'any', 'exact']);
type MatchModeType = z.infer<typeof MatchMode>;

/**
 * Search options schema for validation
 */
const SearchOptionsSchema = z.object({
  matchMode: MatchMode.default('any'),
  cuisine: z.string().optional(),
  difficulty: z.enum(['easy', 'medium', 'hard']).optional(),
  dietaryRestrictions: z.array(z.string()).optional(),
  minMatchPercentage: z.number().min(0).max(100).default(0),
  limit: z.number().min(1).max(MAX_SEARCH_RESULTS).default(DEFAULT_SEARCH_RESULTS),
  offset: z.number().min(0).max(MAX_SEARCH_OFFSET).default(0),
  includePrivate: z.boolean().default(false),
  /** Ranking mode to use (default: 'balanced') */
  rankingMode: z
    .enum(['balanced', 'semantic', 'quality', 'popular', 'trending', 'discovery'])
    .optional(),
  /** Include score breakdown for debugging */
  includeScoreBreakdown: z.boolean().default(false),
});

type SearchOptions = z.infer<typeof SearchOptionsSchema>;

/**
 * Ingredient suggestion options
 */
const SuggestionOptionsSchema = z.object({
  limit: z.number().min(1).max(50).default(10),
  category: z.string().optional(),
  commonOnly: z.boolean().default(false),
});

type SuggestionOptions = z.infer<typeof SuggestionOptionsSchema>;

// ============================================================================
// RESPONSE TYPES (Import from @/types/ingredient-search for client components)
// ============================================================================

/**
 * Popular ingredients response
 */
interface PopularIngredientsResult {
  success: boolean;
  ingredients: IngredientWithStats[];
  error?: string;
}

/**
 * Recipe ingredients response
 */
interface RecipeIngredientsResult {
  success: boolean;
  ingredients: RecipeIngredientWithDetails[];
  error?: string;
}

// ============================================================================
// MAIN SEARCH FUNCTION
// ============================================================================

/**
 * Search recipes by ingredients with advanced filtering and ranking
 *
 * Performance Optimizations (as of 2025-10-29):
 * - GIN index on ingredients.aliases field for fuzzy matching (200-300ms faster)
 * - In-memory caching with 15min TTL (saves ~500-1000ms on cache hits)
 * - Expected performance: 200-500ms for typical searches (previously 750-1100ms)
 *
 * Supports three match modes:
 * - 'all': Recipe must contain ALL specified ingredients (AND logic)
 * - 'any': Recipe must contain AT LEAST ONE ingredient (OR logic)
 * - 'exact': Recipe must contain ONLY the specified ingredients
 *
 * Ranking algorithm:
 * - Match percentage: 60% weight (how many ingredients match)
 * - System rating: 30% weight (AI quality score)
 * - User rating: 10% weight (community rating)
 *
 * @param ingredientNames - Array of ingredient names to search for
 * @param options - Search options including filters and pagination
 * @returns Ranked recipes with match information
 *
 * @example
 * // Find recipes with tomatoes OR basil
 * const result = await searchRecipesByIngredients(
 *   ['tomatoes', 'basil'],
 *   { matchMode: 'any', limit: 10 }
 * );
 *
 * @example
 * // Find Italian recipes with ALL specified ingredients
 * const result = await searchRecipesByIngredients(
 *   ['tomatoes', 'basil', 'mozzarella'],
 *   { matchMode: 'all', cuisine: 'Italian' }
 * );
 */
export async function searchRecipesByIngredients(
  ingredientNames: string[],
  options: Partial<SearchOptions> = {}
): Promise<IngredientSearchResult> {
  try {
    // Validate inputs
    if (!ingredientNames || ingredientNames.length === 0) {
      return {
        success: false,
        recipes: [],
        totalCount: 0,
        error: 'Validation error: At least one ingredient must be specified',
      };
    }

    // Validate ingredient names are not empty strings
    const validIngredients = ingredientNames.filter((name) => name && name.trim().length > 0);
    if (validIngredients.length === 0) {
      return {
        success: false,
        recipes: [],
        totalCount: 0,
        error: 'Validation error: Please provide valid ingredient names',
      };
    }

    // Limit number of ingredients to prevent performance issues
    if (validIngredients.length > 50) {
      return {
        success: false,
        recipes: [],
        totalCount: 0,
        error: 'Validation error: Maximum 50 ingredients allowed per search',
      };
    }

    // Bounded before the schema, so an out-of-range value is adjusted, not refused.
    const validatedOptions = SearchOptionsSchema.parse({
      ...options,
      limit: boundedSearchLimit(options?.limit),
      offset: boundedOffset(options?.offset),
    });
    const userId = await getSessionUserId();

    // Generate cache key
    const cacheKey = generateIngredientSearchKey(validIngredients, {
      ...validatedOptions,
      userId: userId || 'anonymous',
      shape: RECIPE_SHAPE_VERSION,
    });

    // Check cache - significantly reduces database load for repeated searches
    const cached = searchCaches.ingredient.get<IngredientSearchResult>(cacheKey);
    if (cached) {
      if (ENABLE_CACHE_STATS) {
        console.log(
          `[Cache HIT] Ingredient search: ${validIngredients.slice(0, 3).join(', ')} (saved ~500-1000ms)`
        );
      }
      return cached;
    }

    // Normalize ingredient names (lowercase, trim)
    const normalizedNames = validIngredients.map((name) => name.toLowerCase().trim());

    // Apply consolidation mapping to ingredient names
    // This maps variants like "basil" -> "basil leaves"
    const consolidatedNames = normalizedNames.map((name) => applyConsolidation(name));

    // Create a comprehensive search list that includes:
    // 1. Consolidated canonical names
    // 2. Original input names (in case user searched for the canonical form)
    // 3. All known variants of each canonical name
    const searchNames = new Set<string>();
    consolidatedNames.forEach((canonical) => {
      searchNames.add(canonical);
      // Also add variants that map to this canonical form
      const variants = getVariantsForCanonical(canonical);
      variants.forEach((v) => searchNames.add(v));
    });
    // Add original names to search
    normalizedNames.forEach((name) => searchNames.add(name));

    const allSearchNames = Array.from(searchNames);

    // Step 1: Find ingredient IDs from names (fuzzy match using aliases and consolidation)
    // Note: Now uses GIN index on aliases field for 200-300ms performance improvement
    const foundIngredients = await db
      .select()
      .from(ingredients)
      .where(
        or(
          ...allSearchNames.map((name) =>
            or(
              eq(ingredients.name, name),
              ilike(ingredients.display_name, name),
              sql`${ingredients.aliases}::text ILIKE ${`%${name}%`}`
            )
          )
        )
      );

    if (foundIngredients.length === 0) {
      return {
        success: true,
        recipes: [],
        totalCount: 0,
      };
    }

    const ingredientIds = foundIngredients.map((ing) => ing.id);

    // Step 2: Find recipes containing these ingredients
    const recipeIngredientLinks = await db
      .select({
        recipeId: recipeIngredients.recipe_id,
        ingredientId: recipeIngredients.ingredient_id,
        ingredientName: ingredients.name,
      })
      .from(recipeIngredients)
      .innerJoin(ingredients, eq(recipeIngredients.ingredient_id, ingredients.id))
      .where(inArray(recipeIngredients.ingredient_id, ingredientIds));

    // Group by recipe ID and calculate matches
    const recipeMatches = new Map<string, Set<string>>();
    recipeIngredientLinks.forEach((link) => {
      if (!recipeMatches.has(link.recipeId)) {
        recipeMatches.set(link.recipeId, new Set());
      }
      recipeMatches.get(link.recipeId)?.add(link.ingredientName);
    });

    // Apply match mode filtering
    let matchedRecipeIds: string[] = [];

    if (validatedOptions.matchMode === 'all') {
      // Recipe must have ALL ingredients
      matchedRecipeIds = Array.from(recipeMatches.entries())
        .filter(([_, matchedSet]) => {
          return normalizedNames.every((name) => matchedSet.has(name));
        })
        .map(([recipeId]) => recipeId);
    } else if (validatedOptions.matchMode === 'any') {
      // Recipe must have AT LEAST ONE ingredient
      matchedRecipeIds = Array.from(recipeMatches.keys());
    } else if (validatedOptions.matchMode === 'exact') {
      // Recipe must have ONLY these ingredients (no more, no less)
      // This requires checking total ingredient count per recipe
      const recipeTotalCounts = await db
        .select({
          recipeId: recipeIngredients.recipe_id,
          totalCount: sql<number>`COUNT(DISTINCT ${recipeIngredients.ingredient_id})::int`,
        })
        .from(recipeIngredients)
        .where(inArray(recipeIngredients.recipe_id, Array.from(recipeMatches.keys())))
        .groupBy(recipeIngredients.recipe_id);

      matchedRecipeIds = recipeTotalCounts
        .filter(({ recipeId, totalCount }) => {
          const matched = recipeMatches.get(recipeId);
          return (
            matched &&
            matched.size === ingredientNames.length &&
            totalCount === ingredientNames.length
          );
        })
        .map(({ recipeId }) => recipeId);
    }

    if (matchedRecipeIds.length === 0) {
      return {
        success: true,
        recipes: [],
        totalCount: 0,
      };
    }

    // Step 3: Build recipe query with filters
    const conditions: SQL[] = [inArray(recipes.id, matchedRecipeIds)];

    // Access control filter
    if (!validatedOptions.includePrivate || !userId) {
      // Only public or system recipes
      const visibilityCondition = or(publicRecipe, systemRecipe);
      if (visibilityCondition) {
        conditions.push(visibilityCondition);
      }
    } else {
      // Include user's private recipes + public/system recipes
      const visibilityCondition = or(publicRecipe, systemRecipe, eq(recipes.user_id, userId));
      if (visibilityCondition) {
        conditions.push(visibilityCondition);
      }
    }

    // Apply additional filters
    if (validatedOptions.cuisine) {
      conditions.push(eq(recipes.cuisine, validatedOptions.cuisine));
    }

    if (validatedOptions.difficulty) {
      conditions.push(eq(recipes.difficulty, validatedOptions.difficulty));
    }

    // Fetch matching recipes
    const matchedRecipes = await db
      .select()
      .from(recipes)
      .where(and(...conditions));

    // Step 4: Apply dietary restrictions filter (tag-based)
    let filteredRecipes = matchedRecipes;
    if (validatedOptions.dietaryRestrictions && validatedOptions.dietaryRestrictions.length > 0) {
      filteredRecipes = matchedRecipes.filter((recipe) => {
        if (!recipe.tags) return false;

        try {
          const tags = typeof recipe.tags === 'string' ? JSON.parse(recipe.tags) : recipe.tags;

          if (!Array.isArray(tags)) return false;

          // Recipe must have at least one of the dietary restrictions
          return validatedOptions.dietaryRestrictions?.some((restriction) =>
            tags.some((tag: string) => tag.toLowerCase().includes(restriction.toLowerCase()))
          );
        } catch (_error) {
          return false;
        }
      });
    }

    // Step 5: Get total ingredient counts for each recipe
    const recipeTotalCounts = await db
      .select({
        recipeId: recipeIngredients.recipe_id,
        totalCount: sql<number>`COUNT(DISTINCT ${recipeIngredients.ingredient_id})::int`,
      })
      .from(recipeIngredients)
      .where(
        inArray(
          recipeIngredients.recipe_id,
          filteredRecipes.map((r) => r.id)
        )
      )
      .groupBy(recipeIngredients.recipe_id);

    const totalCountMap = new Map(
      recipeTotalCounts.map(({ recipeId, totalCount }) => [recipeId, totalCount])
    );

    // Step 6: Calculate match percentage and prepare for ranking
    const recipesWithSimilarity: (RecipeWithSimilarity & {
      matchedIngredients: string[];
      totalIngredients: number;
      matchPercentage: number;
    })[] = filteredRecipes.map((recipe) => {
      const matchedSet = recipeMatches.get(recipe.id) || new Set();
      const totalIngredients = totalCountMap.get(recipe.id) || 1;
      const matchPercentage = (matchedSet.size / totalIngredients) * 100;

      return {
        ...recipe,
        matchedIngredients: Array.from(matchedSet),
        totalIngredients,
        matchPercentage,
        // Use match percentage as similarity score for ranking
        similarity: matchPercentage / 100,
      };
    });

    // Step 7: Filter by minimum match percentage
    const filteredByMatch = recipesWithSimilarity.filter(
      (recipe) => recipe.matchPercentage >= validatedOptions.minMatchPercentage
    );

    // Step 8: Apply weighted ranking algorithm
    const rankedRecipes = rankRecipes(filteredByMatch, {
      mode: validatedOptions.rankingMode || 'balanced',
      similarityKey: 'matchPercentage', // Use match percentage as similarity
      includeScoreBreakdown: validatedOptions.includeScoreBreakdown,
    });

    // Map to RecipeWithMatch format (includes rankingScore)
    const sortedRecipes: RecipeWithMatch[] = rankedRecipes.map((r) => {
      // Find the original recipe with match data
      const originalRecipe = recipesWithSimilarity.find((orig) => orig.id === r.id);
      return {
        ...toPublicRecipe(r),
        matchedIngredients: originalRecipe?.matchedIngredients || [],
        totalIngredients: originalRecipe?.totalIngredients || 0,
        matchPercentage: originalRecipe?.matchPercentage || 0,
        rankingScore: r.rankingScore * 100, // Scale to 0-100 for consistency
      };
    });

    // Step 9: Apply pagination
    const totalCount = sortedRecipes.length;
    const paginatedRecipes = sortedRecipes.slice(
      validatedOptions.offset,
      validatedOptions.offset + validatedOptions.limit
    );

    const result = {
      success: true,
      recipes: paginatedRecipes,
      totalCount,
    };

    // Store in cache
    searchCaches.ingredient.set(cacheKey, result);
    if (ENABLE_CACHE_STATS) {
      console.log(`[Cache MISS] Ingredient search: ${validIngredients.slice(0, 3).join(', ')}`);
    }

    return result;
  } catch (error: unknown) {
    console.error('Ingredient search failed:', error);

    // Provide helpful error messages based on error type
    let errorMessage = toErrorMessage(error);

    // Check for common database errors
    if (errorMessage.includes('connect') || errorMessage.includes('ECONNREFUSED')) {
      errorMessage = 'Database connection error. Please try again in a moment.';
    } else if (errorMessage.includes('timeout')) {
      errorMessage = 'Search timed out. Please try with fewer ingredients.';
    } else if (errorMessage.includes('syntax')) {
      errorMessage = 'Invalid search query. Please check your input.';
    }

    return {
      success: false,
      recipes: [],
      totalCount: 0,
      error: errorMessage,
    };
  }
}

// ============================================================================
// INGREDIENT AUTOCOMPLETE
// ============================================================================

/**
 * Get ingredient suggestions for autocomplete
 * Uses fuzzy search (pg_trgm) for typo tolerance
 *
 * @param query - Partial ingredient name
 * @param options - Suggestion options
 * @returns Array of matching ingredient suggestions
 *
 * @example
 * const result = await getIngredientSuggestions('toma', { limit: 5 });
 * // Returns: ['tomato', 'tomatoes', 'cherry tomatoes', ...]
 */
export async function getIngredientSuggestions(
  query: string,
  options: Partial<SuggestionOptions> = {}
): Promise<SuggestionResult> {
  try {
    // Validate query length
    if (!query || query.trim().length < 2) {
      return {
        success: true,
        suggestions: [],
      };
    }

    // Prevent excessively long queries
    if (query.length > 100) {
      return {
        success: false,
        suggestions: [],
        error: 'Search query is too long',
      };
    }

    const validatedOptions = SuggestionOptionsSchema.parse(options);
    const normalizedQuery = query.toLowerCase().trim();

    // Generate cache key BEFORE any expensive operations
    const cacheKey = generateIngredientSuggestionsKey(query, validatedOptions);

    // Check cache EARLY - return immediately if hit
    const cached = searchCaches.ingredientSuggestions.get<SuggestionResult>(cacheKey);
    if (cached) {
      if (ENABLE_CACHE_STATS) {
        console.log(`[Cache HIT] Ingredient suggestions: ${query} (saved ~300-500ms)`);
      }
      return cached;
    }

    // Apply consolidation to the query to suggest canonical forms
    const consolidatedQuery = applyConsolidation(normalizedQuery);

    // Build search conditions
    // Search for both the original query and the consolidated form
    const searchQueries = [normalizedQuery];
    if (consolidatedQuery !== normalizedQuery) {
      searchQueries.push(consolidatedQuery);
    }

    // #47: fetch a wider candidate pool so ranking and dedup run before the
    // final limit, and order exact/prefix matches first in SQL as well.
    const candidateLimit = Math.min(validatedOptions.limit * 4, 100);
    // #47: rank on display_name (what the user sees), not name: a row with
    // name='chicken' and display_name='Frying Chicken' must not rank as exact.
    // Empty display_name falls back to name, matching matchTier in suggestion-ranking.ts.
    const matchRank = sql`CASE WHEN lower(COALESCE(NULLIF(${ingredients.display_name}, ''), ${ingredients.name})) = ${normalizedQuery} THEN 0 WHEN lower(COALESCE(NULLIF(${ingredients.display_name}, ''), ${ingredients.name})) LIKE ${`${normalizedQuery}%`} THEN 1 ELSE 2 END`;

    // OPTIMIZATION: Start with name-only search (fastest, uses primary index)
    const nameConditions: SQL[] = [
      or(...searchQueries.flatMap((q) => [ilike(ingredients.name, `%${q}%`)])) as SQL,
    ];

    // Filter by category if specified
    if (validatedOptions.category) {
      nameConditions.push(eq(ingredients.category, validatedOptions.category));
    }

    // Filter by common ingredients only
    if (validatedOptions.commonOnly) {
      nameConditions.push(eq(ingredients.is_common, true));
    }

    // Fetch suggestions with MINIMAL fields (name search only, no statistics join)
    // This is 2-3x faster than joining with statistics
    const nameSuggestions = await db
      .select({
        id: ingredients.id,
        name: ingredients.name,
        displayName: ingredients.display_name,
        category: ingredients.category,
        isCommon: ingredients.is_common,
      })
      .from(ingredients)
      .where(and(...nameConditions))
      .orderBy(
        matchRank, // #47: exact, then prefix, then substring
        desc(ingredients.is_common), // Common ingredients first
        asc(ingredients.name) // Then alphabetically
      )
      .limit(candidateLimit);
    // #47: rank exact/prefix above substring, drop duplicates, fix categories.
    const rankedNameSuggestions = rankAndDedupeSuggestions(
      nameSuggestions,
      normalizedQuery,
      validatedOptions.limit
    );

    // If we have enough results from name search, return early (saves 200-300ms)
    // #47: compare the deduped count against the requested limit.
    if (rankedNameSuggestions.length >= validatedOptions.limit) {
      const result = {
        success: true,
        suggestions: rankedNameSuggestions.map((s) => ({
          id: s.id,
          name: s.name,
          displayName: s.displayName,
          category: s.category,
          isCommon: s.isCommon,
          recipeCount: 0, // Skip recipe count for speed
        })),
      };

      // Store in cache
      searchCaches.ingredientSuggestions.set(cacheKey, result);
      if (ENABLE_CACHE_STATS) {
        console.log(`[Cache MISS - Fast Path] Ingredient suggestions: ${query}`);
      }

      return result;
    }

    // If < 10 results, search display_name and aliases (slower but more complete)
    const allConditions: SQL[] = [
      or(
        ...searchQueries.flatMap((q) => [
          ilike(ingredients.name, `%${q}%`),
          ilike(ingredients.display_name, `%${q}%`),
          sql`${ingredients.aliases}::text ILIKE ${`%${q}%`}`,
        ])
      ) as SQL,
    ];

    // Apply same filters
    if (validatedOptions.category) {
      allConditions.push(eq(ingredients.category, validatedOptions.category));
    }
    if (validatedOptions.commonOnly) {
      allConditions.push(eq(ingredients.is_common, true));
    }

    // Fetch with full search (still no statistics join for speed)
    const allSuggestions = await db
      .select({
        id: ingredients.id,
        name: ingredients.name,
        displayName: ingredients.display_name,
        category: ingredients.category,
        isCommon: ingredients.is_common,
      })
      .from(ingredients)
      .where(and(...allConditions))
      .orderBy(matchRank, desc(ingredients.is_common), asc(ingredients.name)) // #47
      .limit(candidateLimit);

    const result = {
      success: true,
      // #47: same ranking, dedup and category correction as the fast path.
      suggestions: rankAndDedupeSuggestions(
        allSuggestions,
        normalizedQuery,
        validatedOptions.limit
      ).map((s) => ({
        id: s.id,
        name: s.name,
        displayName: s.displayName,
        category: s.category,
        isCommon: s.isCommon,
        recipeCount: 0, // Skip recipe count for speed
      })),
    };

    // Store in cache
    searchCaches.ingredientSuggestions.set(cacheKey, result);
    if (ENABLE_CACHE_STATS) {
      console.log(`[Cache MISS - Full Search] Ingredient suggestions: ${query}`);
    }

    return result;
  } catch (error: unknown) {
    console.error('Get ingredient suggestions failed:', error);

    // Provide helpful error messages
    let errorMessage = toErrorMessage(error);

    if (errorMessage.includes('connect') || errorMessage.includes('ECONNREFUSED')) {
      errorMessage = 'Database connection error. Please try again.';
    } else if (errorMessage.includes('timeout')) {
      errorMessage = 'Search timed out. Please try again.';
    }

    return {
      success: false,
      suggestions: [],
      error: errorMessage,
    };
  }
}

// ============================================================================
// CATEGORY-BASED SEARCH
// ============================================================================

/**
 * Get all ingredients in a specific category or categories
 * Sorted by popularity (recipe count)
 *
 * @param categories - Single category or array of categories
 * @returns Ingredients in the specified categories
 *
 * @example
 * const result = await getIngredientsByCategory('vegetables');
 * const result = await getIngredientsByCategory(['vegetables', 'herbs']);
 */
export async function getIngredientsByCategory(categories: string | string[]): Promise<{
  success: boolean;
  ingredients: IngredientWithStats[];
  error?: string;
}> {
  try {
    const categoryArray = Array.isArray(categories) ? categories : [categories];

    if (categoryArray.length === 0) {
      return {
        success: false,
        ingredients: [],
        error: 'At least one category must be specified',
      };
    }

    const results = await db
      .select({
        ingredient: ingredients,
        statistics: ingredientStatistics,
      })
      .from(ingredients)
      .leftJoin(ingredientStatistics, eq(ingredients.id, ingredientStatistics.ingredient_id))
      .where(
        categoryArray.length === 1
          ? eq(ingredients.category, categoryArray[0])
          : inArray(ingredients.category, categoryArray)
      )
      .orderBy(desc(ingredientStatistics.total_recipes), asc(ingredients.name));

    const ingredientsWithStats: IngredientWithStats[] = results.map((r) => ({
      ...r.ingredient,
      statistics: r.statistics || undefined,
    }));

    return {
      success: true,
      ingredients: ingredientsWithStats,
    };
  } catch (error: unknown) {
    console.error('Get ingredients by category failed:', error);
    return {
      success: false,
      ingredients: [],
      error: toErrorMessage(error),
    };
  }
}

// ============================================================================
// RECIPE INGREDIENTS
// ============================================================================

/**
 * Get the full ingredient list for a specific recipe
 * Includes amounts, units, preparations, and maintains proper ordering
 *
 * @param recipeId - ID of the recipe
 * @returns Ordered list of recipe ingredients with full details
 *
 * @example
 * const result = await getRecipeIngredients('recipe-123');
 * // Returns detailed ingredients with amounts, units, preparations
 */
export async function getRecipeIngredients(recipeId: string): Promise<RecipeIngredientsResult> {
  try {
    if (!recipeId) {
      return {
        success: false,
        ingredients: [],
        error: 'Recipe ID is required',
      };
    }

    const userId = await getSessionUserId();

    // Check if user has access to this recipe
    const recipe = await db.select().from(recipes).where(eq(recipes.id, recipeId)).limit(1);

    if (recipe.length === 0) {
      return {
        success: false,
        ingredients: [],
        error: 'Recipe not found',
      };
    }

    // #134: a hidden recipe answers exactly like a missing one; a distinct error is an existence oracle.
    if (!isPublicRecipe(recipe[0]) && recipe[0].user_id !== userId) {
      return {
        success: false,
        ingredients: [],
        error: 'Recipe not found',
      };
    }

    // Fetch ingredients with full details
    const results = await db
      .select({
        recipeIngredient: recipeIngredients,
        ingredient: ingredients,
      })
      .from(recipeIngredients)
      .innerJoin(ingredients, eq(recipeIngredients.ingredient_id, ingredients.id))
      .where(eq(recipeIngredients.recipe_id, recipeId))
      .orderBy(asc(recipeIngredients.ingredient_group), asc(recipeIngredients.position));

    const ingredientsWithDetails: RecipeIngredientWithDetails[] = results.map((r) => ({
      ...r.recipeIngredient,
      ingredient: r.ingredient,
    }));

    return {
      success: true,
      ingredients: ingredientsWithDetails,
    };
  } catch (error: unknown) {
    console.error('Get recipe ingredients failed:', error);
    return {
      success: false,
      ingredients: [],
      error: toErrorMessage(error),
    };
  }
}

// ============================================================================
// POPULAR INGREDIENTS
// ============================================================================

/**
 * Get the most popular ingredients based on usage statistics
 * Useful for displaying trending ingredients or suggestions
 *
 * @param limit - Maximum number of ingredients to return (default: 20)
 * @returns Most popular ingredients with statistics
 *
 * @example
 * const result = await getPopularIngredients(10);
 * // Returns top 10 most-used ingredients
 */
export async function getPopularIngredients(
  limit: number = 20,
  category?: string
): Promise<PopularIngredientsResult> {
  try {
    const validLimit = boundedListLimit(limit, 20);

    // Generate cache key
    const cacheKey = generatePopularIngredientsKey(category, validLimit);

    // Check cache
    const cached = searchCaches.popularIngredients.get<PopularIngredientsResult>(cacheKey);
    if (cached) {
      if (ENABLE_CACHE_STATS) {
        console.log(`[Cache HIT] Popular ingredients: ${category || 'all'}`);
      }
      return cached;
    }

    // Build query with optional category filter
    const query = category
      ? db
          .select({
            ingredient: ingredients,
            statistics: ingredientStatistics,
          })
          .from(ingredients)
          .innerJoin(ingredientStatistics, eq(ingredients.id, ingredientStatistics.ingredient_id))
          .where(eq(ingredients.category, category))
          .orderBy(
            desc(ingredientStatistics.total_recipes),
            desc(ingredientStatistics.trending_score),
            asc(ingredients.name)
          )
          .limit(validLimit)
      : db
          .select({
            ingredient: ingredients,
            statistics: ingredientStatistics,
          })
          .from(ingredients)
          .innerJoin(ingredientStatistics, eq(ingredients.id, ingredientStatistics.ingredient_id))
          .orderBy(
            desc(ingredientStatistics.total_recipes),
            desc(ingredientStatistics.trending_score),
            asc(ingredients.name)
          )
          .limit(validLimit);

    const results = await query;

    const popularIngredients: IngredientWithStats[] = results.map((r) => ({
      ...r.ingredient,
      statistics: r.statistics,
    }));

    const result = {
      success: true,
      ingredients: popularIngredients,
    };

    // Store in cache
    searchCaches.popularIngredients.set(cacheKey, result);
    if (ENABLE_CACHE_STATS) {
      console.log(`[Cache MISS] Popular ingredients: ${category || 'all'}`);
    }

    return result;
  } catch (error: unknown) {
    console.error('Get popular ingredients failed:', error);
    return {
      success: false,
      ingredients: [],
      error: toErrorMessage(error),
    };
  }
}
