'use server';

import { and, asc, desc, eq, gte, isNull, like, or, type SQL, sql } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import {
  insertUnlessPendingDeletion,
  pendingDeletionRefusal,
} from '@/lib/account-deletion/guarded-insert';
import { checkAdminAccess } from '@/lib/admin';
import { invalidateRecipeById, invalidateRecipeCaches } from '@/lib/cache';
import { deleteRecipesWithChefRecount } from '@/lib/chef-recipe-count';
import { db } from '@/lib/db';
import { type NewRecipe, type Recipe, recipes } from '@/lib/db/schema';
import { isPublicRecipe, publicRecipe } from '@/lib/recipe-public';
import { type PublicRecipe, toPublicRecipe, toViewerRecipe } from '@/lib/recipe-public-shape';
import { getRecipeViewer, recipeVisibilityCondition } from '@/lib/recipe-visibility';
import { withCanonicalConflict } from '@/lib/recipes/canonical-url-conflict';
import { duplicateRefusal } from '@/lib/recipes/dedup';
import {
  boundedInt,
  boundedListLimit,
  MAX_LIST_RESULTS,
  MAX_PAGE,
  MAX_UNPAGED_RESULTS,
} from '@/lib/search/result-limits';
import { getSessionUserId } from '@/lib/session-user';
import { toErrorMessage } from '@/lib/utils/error-handling';
import { toRecipeInt } from '@/lib/utils/recipe-int';
import { hasAdminRecipeFields, pickRecipeWriteFields } from '@/lib/utils/recipe-write-fields'; // #33
import { generateUniqueSlug } from '@/lib/utils/slug';

// Get all unique tags from recipes
export async function getAllTags() {
  try {
    const userId = await getSessionUserId();

    // Get recipes based on user authentication
    // For authenticated users: their recipes + all public recipes
    // For non-authenticated users: only public recipes
    const accessCondition = userId ? or(eq(recipes.user_id, userId), publicRecipe) : publicRecipe;

    const allRecipes = await db
      .select({ tags: recipes.tags })
      .from(recipes)
      .where(and(accessCondition, isNull(recipes.deleted_at)));

    // Extract and aggregate unique tags
    const tagSet = new Set<string>();
    const tagCounts: Record<string, number> = {};

    allRecipes.forEach((recipe) => {
      if (recipe.tags) {
        try {
          const parsedTags = JSON.parse(recipe.tags);
          if (Array.isArray(parsedTags)) {
            parsedTags.forEach((tag: string) => {
              const normalizedTag = tag.trim().toLowerCase();
              tagSet.add(normalizedTag);
              tagCounts[normalizedTag] = (tagCounts[normalizedTag] || 0) + 1;
            });
          }
        } catch (_e) {
          // Handle non-JSON tags (might be comma-separated string)
          const tags = recipe.tags.split(',').map((t) => t.trim().toLowerCase());
          tags.forEach((tag) => {
            if (tag) {
              tagSet.add(tag);
              tagCounts[tag] = (tagCounts[tag] || 0) + 1;
            }
          });
        }
      }
    });

    // Sort tags by count (most popular first) and then alphabetically
    const sortedTags = Array.from(tagSet).sort((a, b) => {
      const countDiff = tagCounts[b] - tagCounts[a];
      return countDiff !== 0 ? countDiff : a.localeCompare(b);
    });

    return {
      success: true,
      data: {
        tags: sortedTags,
        counts: tagCounts,
      },
    };
  } catch (error) {
    console.error('Failed to fetch tags:', error);
    return { success: false, error: 'Failed to fetch tags' };
  }
}

// Get all recipes for the current user with optional tag filtering
export async function getRecipes(selectedTags?: string[]) {
  try {
    const userId = await getSessionUserId();

    // Build conditions array
    const conditions = [];

    // CRITICAL: Exclude soft-deleted recipes
    conditions.push(isNull(recipes.deleted_at));

    // Add user/public condition
    if (!userId) {
      conditions.push(publicRecipe);
    } else {
      conditions.push(eq(recipes.user_id, userId));
    }

    // Add tag filtering conditions if tags are selected
    if (selectedTags && selectedTags.length > 0) {
      const normalizedTags = selectedTags.map((tag) => tag.toLowerCase());
      const tagConditions = normalizedTags
        .map((tag) => or(like(recipes.tags, `%"${tag}"%`), like(recipes.tags, `%${tag}%`)))
        .filter((condition): condition is NonNullable<typeof condition> => condition !== undefined);
      conditions.push(...tagConditions);
    }

    // Build and execute query
    const query = db
      .select()
      .from(recipes)
      .where(conditions.length > 1 ? and(...conditions) : conditions[0]);

    const results = await query.orderBy(desc(recipes.created_at));

    // Additional client-side filtering for exact tag matches
    let filteredResults = results;
    if (selectedTags && selectedTags.length > 0) {
      const normalizedTags = selectedTags.map((tag) => tag.toLowerCase());
      filteredResults = results.filter((recipe) => {
        if (!recipe.tags) return false;

        try {
          const recipeTags = JSON.parse(recipe.tags);
          if (Array.isArray(recipeTags)) {
            const normalizedRecipeTags = recipeTags.map((t: string) => t.toLowerCase());
            return normalizedTags.every((tag) => normalizedRecipeTags.includes(tag));
          }
        } catch (_e) {
          // Handle non-JSON tags
          const recipeTags = recipe.tags.split(',').map((t) => t.trim().toLowerCase());
          return normalizedTags.every((tag) => recipeTags.includes(tag));
        }
        return false;
      });
    }

    // Signed in, every row is the caller's own.
    const data: PublicRecipe[] = userId ? filteredResults : filteredResults.map(toPublicRecipe);
    return { success: true, data };
  } catch (error) {
    console.error('Failed to fetch recipes:', error);
    return { success: false, error: 'Failed to fetch recipes' };
  }
}

// Get a single recipe by ID or slug
export async function getRecipe(idOrSlug: string) {
  try {
    const viewer = await getRecipeViewer();
    const { userId } = viewer;

    // Try to fetch by slug first (SEO-friendly)
    let recipe = await db
      .select()
      .from(recipes)
      .where(and(eq(recipes.slug, idOrSlug), isNull(recipes.deleted_at)))
      .limit(1);

    // If not found by slug, try by ID (backwards compatibility)
    if (recipe.length === 0) {
      recipe = await db
        .select()
        .from(recipes)
        .where(and(eq(recipes.id, idOrSlug), isNull(recipes.deleted_at)))
        .limit(1);
    }

    if (recipe.length === 0) {
      return { success: false, error: 'Recipe not found' };
    }

    // Check if user has access to this recipe
    const recipeData = recipe[0];
    // #134: a hidden recipe answers exactly like a missing one; a distinct error is an existence oracle.
    if (!isPublicRecipe(recipeData) && recipeData.user_id !== userId) {
      return { success: false, error: 'Recipe not found' };
    }

    return { success: true, data: toViewerRecipe(recipeData, viewer) };
  } catch (error) {
    console.error('Failed to fetch recipe:', error);
    return { success: false, error: 'Failed to fetch recipe' };
  }
}

// Get a recipe by slug (SEO-friendly lookup)
export async function getRecipeBySlug(slug: string) {
  try {
    const viewer = await getRecipeViewer();
    const { userId } = viewer;
    const recipe = await db
      .select()
      .from(recipes)
      .where(and(eq(recipes.slug, slug), isNull(recipes.deleted_at)))
      .limit(1);

    if (recipe.length === 0) {
      return { success: false, error: 'Recipe not found' };
    }

    // Check if user has access to this recipe
    const recipeData = recipe[0];
    // #134: a hidden recipe answers exactly like a missing one; a distinct error is an existence oracle.
    if (!isPublicRecipe(recipeData) && recipeData.user_id !== userId) {
      return { success: false, error: 'Recipe not found' };
    }

    return { success: true, data: toViewerRecipe(recipeData, viewer) };
  } catch (error) {
    console.error('Failed to fetch recipe by slug:', error);
    return { success: false, error: 'Failed to fetch recipe' };
  }
}

// Search recipes. No row limit: /api/v1/recipes filters, sorts, counts and then pages these rows.
export async function searchRecipes(query: string) {
  try {
    const userId = await getSessionUserId();
    const searchPattern = `%${query}%`;

    // Build search conditions
    const searchConditions = or(
      like(recipes.name, searchPattern),
      like(recipes.description, searchPattern),
      like(recipes.cuisine, searchPattern),
      like(recipes.tags, searchPattern)
    );

    // For authenticated users, search their recipes and public recipes
    // For non-authenticated users, search only public recipes
    const accessCondition = userId ? or(eq(recipes.user_id, userId), publicRecipe) : publicRecipe;

    const searchResults = await db
      .select()
      .from(recipes)
      .where(and(searchConditions, accessCondition, isNull(recipes.deleted_at)))
      .orderBy(desc(recipes.created_at));

    return { success: true, data: searchResults.map(toPublicRecipe) };
  } catch (error) {
    console.error('Failed to search recipes:', error);
    return { success: false, error: 'Failed to search recipes' };
  }
}

// Create a new recipe
export async function createRecipe(
  data: Omit<NewRecipe, 'id' | 'created_at' | 'updated_at' | 'user_id'>
) {
  try {
    const userId = await getSessionUserId();

    if (!userId) {
      return { success: false, error: 'Authentication required' };
    }

    // #33: copy only allowlisted columns; admin-only ones need users.is_admin.
    const isAdmin = hasAdminRecipeFields(data) && (await checkAdminAccess()).isAdmin;
    const allowed = pickRecipeWriteFields(data, isAdmin);

    // Generate unique slug from recipe name
    const slug = await generateUniqueSlug(data.name);

    // Ensure ingredients and instructions are JSON strings if they're arrays
    const recipeData = {
      ...allowed, // #33: never the raw client payload
      name: data.name,
      user_id: userId,
      slug, // Add generated slug
      ingredients:
        typeof data.ingredients === 'string' ? data.ingredients : JSON.stringify(data.ingredients),
      instructions:
        typeof data.instructions === 'string'
          ? data.instructions
          : JSON.stringify(data.instructions),
      tags: data.tags
        ? typeof data.tags === 'string'
          ? data.tags
          : JSON.stringify(data.tags)
        : null,
      // #12: callers pass LLM/web values (saveDiscoveredRecipe, importWebRecipe); coerce here.
      prep_time: toRecipeInt(data.prep_time),
      cook_time: toRecipeInt(data.cook_time),
      servings: toRecipeInt(data.servings),
    };

    // #220: refused in the insert statement itself for an account pending deletion.
    // #142: a source URL another live recipe holds is refused as a #135 duplicate;
    // under another name (a roundup page) the recipe is stored with a NULL key.
    const candidate = { sourceUrl: recipeData.source, name: recipeData.name };
    const inserted = await withCanonicalConflict(candidate, (key) =>
      insertUnlessPendingDeletion(recipes, { ...recipeData, ...key }, userId)
    );
    if (!inserted.ok)
      return { success: false as const, ...duplicateRefusal(inserted.duplicate, userId) };
    const guarded = inserted.value;
    if (!guarded.allowed) {
      return pendingDeletionRefusal('create recipes');
    }

    // Invalidate all recipe-related caches
    invalidateRecipeCaches();

    // Revalidate all pages that display recipes
    revalidatePath('/recipes');
    revalidatePath('/shared'); // Public recipes page
    revalidatePath('/'); // Homepage with shared recipes carousel
    revalidatePath('/recipes/top-50'); // Top 50 page if recipe is highly rated

    // #220: allowed with no onConflict, so the row is set.
    return { success: true, data: guarded.row as Recipe };
  } catch (error) {
    console.error('Failed to create recipe:', error);
    return { success: false, error: 'Failed to create recipe' };
  }
}

// Update a recipe
export async function updateRecipe(
  id: string,
  data: Partial<Omit<Recipe, 'id' | 'createdAt' | 'updatedAt' | 'userId'>>
) {
  try {
    const userId = await getSessionUserId();

    if (!userId) {
      return { success: false, error: 'Authentication required' };
    }

    // Check if user owns this recipe
    const existingRecipe = await db.select().from(recipes).where(eq(recipes.id, id)).limit(1);

    if (existingRecipe.length === 0) {
      return { success: false, error: 'Recipe not found' };
    }

    const recipe = existingRecipe[0];

    // Check ownership
    if (recipe.user_id !== userId) {
      // #134: name the permission problem only for a recipe the caller can already see.
      if (!isPublicRecipe(recipe)) return { success: false, error: 'Recipe not found' };
      return { success: false, error: 'You do not have permission to edit this recipe' };
    }

    // System recipes cannot be modified
    if (recipe.is_system_recipe) {
      return { success: false, error: 'Shared recipes cannot be modified' };
    }

    // #33: copy only allowlisted columns; admin-only ones need users.is_admin.
    const isAdmin = hasAdminRecipeFields(data) && (await checkAdminAccess()).isAdmin;
    // Ensure ingredients and instructions are JSON strings if they're arrays
    const updateData: Partial<NewRecipe> = pickRecipeWriteFields(data, isAdmin);
    // #142: an unchanged source keeps the stored key (a copy's stays NULL), so a re-sent
    // source is never refused as a duplicate of the recipe it was copied from.
    if (updateData.source === recipe.source) delete updateData.canonical_source_url;

    if (data.ingredients) {
      updateData.ingredients =
        typeof data.ingredients === 'string' ? data.ingredients : JSON.stringify(data.ingredients);
    }

    if (data.instructions) {
      updateData.instructions =
        typeof data.instructions === 'string'
          ? data.instructions
          : JSON.stringify(data.instructions);
    }

    if (data.tags) {
      updateData.tags = typeof data.tags === 'string' ? data.tags : JSON.stringify(data.tags);
    }

    updateData.updated_at = new Date(); // #33: server-set; was `updatedAt`, not a column

    // #142: a new source URL another live recipe holds is refused, the recipe unchanged;
    // when that recipe has another name than this one will have, the key is stored NULL.
    const candidate = { sourceUrl: updateData.source, name: updateData.name ?? recipe.name };
    const updated = await withCanonicalConflict(candidate, (key) =>
      db
        .update(recipes)
        .set({ ...updateData, ...key })
        .where(and(eq(recipes.id, id), eq(recipes.user_id, userId)))
        .returning()
    );
    if (!updated.ok)
      return { success: false as const, ...duplicateRefusal(updated.duplicate, userId) };
    const result = updated.value;

    // Invalidate caches for this specific recipe and all searches
    invalidateRecipeById(id);
    invalidateRecipeCaches();

    // Revalidate all pages that display this recipe
    revalidatePath('/recipes');
    revalidatePath(`/recipes/${id}`);
    // If recipe has slug, revalidate slug-based URL too
    if (result[0]?.slug) {
      revalidatePath(`/recipes/${result[0].slug}`);
    }
    revalidatePath('/shared'); // Public recipes page
    revalidatePath('/'); // Homepage
    revalidatePath('/recipes/top-50'); // Top 50 page

    return { success: true, data: result[0] };
  } catch (error) {
    console.error('Failed to update recipe:', error);
    return { success: false, error: 'Failed to update recipe' };
  }
}

// Delete a recipe
export async function deleteRecipe(id: string) {
  try {
    const userId = await getSessionUserId();

    if (!userId) {
      return { success: false, error: 'Authentication required' };
    }

    // Check if user owns this recipe
    const existingRecipe = await db.select().from(recipes).where(eq(recipes.id, id)).limit(1);

    if (existingRecipe.length === 0) {
      return { success: false, error: 'Recipe not found' };
    }

    const recipe = existingRecipe[0];

    // Check ownership
    if (recipe.user_id !== userId) {
      // #134: name the permission problem only for a recipe the caller can already see.
      if (!isPublicRecipe(recipe)) return { success: false, error: 'Recipe not found' };
      return { success: false, error: 'You do not have permission to delete this recipe' };
    }

    // System recipes cannot be deleted
    if (recipe.is_system_recipe) {
      return { success: false, error: 'Shared recipes cannot be deleted' };
    }

    // #174: delete and chef recount in one transaction (#165: the delete cascades the links away)
    const result = await deleteRecipesWithChefRecount([id]);

    // Invalidate caches for this specific recipe and all searches
    invalidateRecipeById(id);
    invalidateRecipeCaches();

    // Revalidate all pages that displayed this recipe
    revalidatePath('/recipes');
    revalidatePath(`/recipes/${id}`);
    // If recipe had slug, revalidate slug-based URL too
    if (recipe.slug) {
      revalidatePath(`/recipes/${recipe.slug}`);
    }
    revalidatePath('/shared'); // Public recipes page
    revalidatePath('/'); // Homepage
    revalidatePath('/recipes/top-50'); // Top 50 page
    return { success: true, data: result[0] };
  } catch (error) {
    console.error('Failed to delete recipe:', error);
    return { success: false, error: 'Failed to delete recipe' };
  }
}

// Get public recipes for discover page
export async function getPublicRecipes() {
  try {
    const publicRecipes = await db
      .select()
      .from(recipes)
      .where(publicRecipe)
      .orderBy(desc(recipes.created_at))
      .limit(MAX_UNPAGED_RESULTS);

    return { success: true, data: publicRecipes.map(toPublicRecipe) };
  } catch (error) {
    console.error('Failed to fetch public recipes:', error);
    return { success: false, error: 'Failed to fetch public recipes' };
  }
}

// Toggle recipe public/private status (alias for compatibility)
export const toggleRecipeSharing = toggleRecipeVisibility;

// Toggle recipe public/private status
export async function toggleRecipeVisibility(id: string) {
  try {
    const userId = await getSessionUserId();

    if (!userId) {
      return { success: false, error: 'Authentication required' };
    }

    // Get the current recipe
    const recipe = await db.select().from(recipes).where(eq(recipes.id, id)).limit(1);

    if (recipe.length === 0) {
      return { success: false, error: 'Recipe not found' };
    }

    // Check ownership
    if (recipe[0].user_id !== userId) {
      // #134: name the permission problem only for a recipe the caller can already see.
      if (!isPublicRecipe(recipe[0])) return { success: false, error: 'Recipe not found' };
      return { success: false, error: 'You do not have permission to modify this recipe' };
    }

    // System recipes cannot have their visibility changed
    if (recipe[0].is_system_recipe) {
      return { success: false, error: 'Shared recipes are always public and cannot be modified' };
    }

    // Toggle the is_public field
    const result = await db
      .update(recipes)
      .set({
        is_public: !recipe[0].is_public,
        updated_at: new Date(),
      })
      .where(and(eq(recipes.id, id), eq(recipes.user_id, userId)))
      .returning();

    // Invalidate caches (visibility change affects search results)
    invalidateRecipeById(id);
    invalidateRecipeCaches();

    revalidatePath('/recipes');
    revalidatePath(`/recipes/${id}`);
    revalidatePath('/discover');

    return { success: true, data: result[0] };
  } catch (error) {
    console.error('Failed to toggle recipe visibility:', error);
    return { success: false, error: 'Failed to toggle recipe visibility' };
  }
}

// Get all shared recipes (public recipes including system recipes) with optional tag filtering
export async function getSharedRecipes(selectedTags?: string[]) {
  try {
    // Build conditions array
    const conditions = [publicRecipe];

    // Add tag filtering conditions if tags are selected
    if (selectedTags && selectedTags.length > 0) {
      const normalizedTags = selectedTags.map((tag) => tag.toLowerCase());
      const tagConditions = normalizedTags
        .map((tag) => or(like(recipes.tags, `%"${tag}"%`), like(recipes.tags, `%${tag}%`)))
        .filter((condition): condition is NonNullable<typeof condition> => condition !== undefined);
      conditions.push(...tagConditions);
    }

    // Build and execute query
    const query = db
      .select()
      .from(recipes)
      .where(conditions.length > 1 ? and(...conditions) : conditions[0]);

    const results = await query.orderBy(desc(recipes.is_system_recipe), desc(recipes.created_at));

    // Additional client-side filtering for exact tag matches
    let filteredResults = results;
    if (selectedTags && selectedTags.length > 0) {
      const normalizedTags = selectedTags.map((tag) => tag.toLowerCase());
      filteredResults = results.filter((recipe) => {
        if (!recipe.tags) return false;

        try {
          const recipeTags = JSON.parse(recipe.tags);
          if (Array.isArray(recipeTags)) {
            const normalizedRecipeTags = recipeTags.map((t: string) => t.toLowerCase());
            return normalizedTags.every((tag) => normalizedRecipeTags.includes(tag));
          }
        } catch (_e) {
          // Handle non-JSON tags
          const recipeTags = recipe.tags.split(',').map((t) => t.trim().toLowerCase());
          return normalizedTags.every((tag) => recipeTags.includes(tag));
        }
        return false;
      });
    }

    return {
      success: true,
      data: filteredResults.slice(0, MAX_UNPAGED_RESULTS).map(toPublicRecipe),
    };
  } catch (error) {
    console.error('Failed to fetch shared recipes:', error);
    return { success: false, error: 'Failed to fetch shared recipes' };
  }
}

// Get system recipes only
export async function getSystemRecipes() {
  try {
    const systemRecipes = await db
      .select()
      .from(recipes)
      .where(and(publicRecipe, eq(recipes.is_system_recipe, true)))
      .orderBy(desc(recipes.created_at))
      .limit(MAX_UNPAGED_RESULTS);

    return { success: true, data: systemRecipes.map(toPublicRecipe) };
  } catch (error) {
    console.error('Failed to fetch system recipes:', error);
    return { success: false, error: 'Failed to fetch system recipes' };
  }
}

// Copy a shared recipe to user's collection
export async function copyRecipeToCollection(recipeId: string) {
  try {
    const userId = await getSessionUserId();

    if (!userId) {
      return { success: false, error: 'Authentication required' };
    }

    // Get the recipe to copy
    const recipeToCopy = await db
      .select()
      .from(recipes)
      .where(and(eq(recipes.id, recipeId), publicRecipe))
      .limit(1);

    if (recipeToCopy.length === 0) {
      return { success: false, error: 'Recipe not found or not public' };
    }

    const originalRecipe = recipeToCopy[0];
    // #234: copy only the #33 owner-writable content columns. id, slug, counters, ratings,
    // moderation, QA, admin flags, chef/source ids and license take their column defaults.
    // submission_notes is the original author's note to moderators, so it is not copied.
    const { submission_notes: _notes, ...content } = pickRecipeWriteFields(originalRecipe, false);
    const name = `${originalRecipe.name} (Copy)`;
    // #234: generated the same way createRecipe does.
    const slug = await generateUniqueSlug(name);

    // Create a copy for the user
    // #220: refused in the insert statement itself for an account pending deletion.
    const guarded = await insertUnlessPendingDeletion(
      recipes,
      {
        ...content,
        // #142 (D09): the copy keeps `source` for credit; the original holds the live dedup key.
        canonical_source_url: null,
        name,
        ingredients: originalRecipe.ingredients,
        instructions: originalRecipe.instructions,
        slug,
        user_id: userId,
        is_public: false, // Make it private by default
        is_system_recipe: false, // User copies are never system recipes
        created_at: new Date(),
        updated_at: new Date(),
      },
      userId
    );
    if (!guarded.allowed) {
      return pendingDeletionRefusal('copy recipes');
    }

    revalidatePath('/recipes');
    return { success: true, data: guarded.row as Recipe };
  } catch (error) {
    console.error('Failed to copy recipe:', error);
    return { success: false, error: 'Failed to copy recipe to collection' };
  }
}

// Mark a recipe as a system recipe (admin action - can be restricted later)
export async function markAsSystemRecipe(recipeId: string, isSystem: boolean = true) {
  try {
    const { userId, isAdmin } = await checkAdminAccess(); // #22: users.is_admin, not the JWT

    if (!userId) {
      return { success: false, error: 'Authentication required' };
    }

    // Check for admin role
    if (!isAdmin) {
      return { success: false, error: 'Admin access required' };
    }

    const result = await db
      .update(recipes)
      .set({
        is_system_recipe: isSystem,
        is_public: true, // System recipes should always be public
        updated_at: new Date(),
      })
      .where(eq(recipes.id, recipeId))
      .returning();

    if (result.length === 0) {
      return { success: false, error: 'Recipe not found' };
    }

    // Invalidate caches (system recipe flag affects search results)
    invalidateRecipeById(recipeId);
    invalidateRecipeCaches();

    revalidatePath('/shared');
    revalidatePath(`/recipes/${recipeId}`);

    return { success: true, data: result[0] };
  } catch (error) {
    console.error('Failed to mark recipe as system:', error);
    return { success: false, error: 'Failed to update recipe status' };
  }
}

// Pagination types
export interface RecipeFilters {
  cuisine?: string;
  difficulty?: 'easy' | 'medium' | 'hard';
  minRating?: number;
  tags?: string[];
  userId?: string;
  isSystemRecipe?: boolean;
  isPublic?: boolean;
  searchQuery?: string;
}

export interface PaginationParams {
  page?: number;
  limit?: number;
  filters?: RecipeFilters;
  sort?: 'rating' | 'recent' | 'name';
}

export interface PaginationMetadata {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasMore: boolean;
}

export interface PaginatedRecipeResponse {
  recipes: PublicRecipe[];
  pagination: PaginationMetadata;
}

// Category types for Top 50 filtering
export type RecipeCategory = 'mains' | 'sides' | 'desserts' | 'appetizers' | 'all';
export type MainsSubcategory =
  | 'beef'
  | 'chicken'
  | 'lamb'
  | 'pasta'
  | 'seafood'
  | 'pork'
  | 'vegetarian'
  | 'vegan';
export type SidesSubcategory = 'vegetables' | 'salads' | 'grains' | 'potatoes' | 'bread';
export type DessertsSubcategory = 'cakes' | 'cookies' | 'pies' | 'puddings' | 'frozen';
export type AppetizersSubcategory = 'dips' | 'finger-foods' | 'cheese' | 'meat' | 'vegetable';

// Tag mapping for categorization
const CATEGORY_TAG_MAPPING = {
  mains: {
    beef: ['beef', 'steak', 'ground beef', 'roast'],
    chicken: ['chicken', 'poultry', 'roasted chicken'],
    lamb: ['lamb', 'goat'],
    pasta: ['pasta', 'noodles', 'spaghetti', 'lasagna', 'ravioli'],
    seafood: ['seafood', 'fish', 'salmon', 'shrimp', 'tuna', 'cod'],
    pork: ['pork', 'bacon', 'ham', 'sausage'],
    vegetarian: ['vegetarian', 'veggie', 'meatless'],
    vegan: ['vegan', 'plant-based'],
  },
  sides: {
    vegetables: ['vegetables', 'vegetable', 'broccoli', 'carrots', 'green beans'],
    salads: ['salad', 'coleslaw', 'greens'],
    grains: ['rice', 'quinoa', 'grains', 'pilaf', 'risotto'],
    potatoes: ['potatoes', 'potato', 'mashed potatoes', 'fries'],
    bread: ['bread', 'rolls', 'biscuits'],
  },
  desserts: {
    cakes: ['cake', 'cakes', 'cupcakes', 'cheesecake'],
    cookies: ['cookies', 'cookie', 'biscotti'],
    pies: ['pie', 'pies', 'tart', 'tarts'],
    puddings: ['pudding', 'custard', 'mousse'],
    frozen: ['ice cream', 'sorbet', 'frozen dessert'],
  },
  appetizers: {
    dips: ['dip', 'dips', 'hummus', 'guacamole', 'salsa'],
    'finger-foods': ['finger food', 'appetizer', "hors d'oeuvre", 'canape'],
    cheese: ['cheese board', 'cheese platter', 'brie', 'charcuterie'],
    meat: ['meatball', 'wing', 'wings', 'skewer'],
    vegetable: ['crudite', 'veggie platter', 'stuffed mushroom'],
  },
};

// Check if recipe matches category based on tags
function recipeMatchesCategory(
  recipe: Recipe,
  category: RecipeCategory,
  subcategory?: string
): boolean {
  if (category === 'all') return true;

  try {
    const tags = recipe.tags ? JSON.parse(recipe.tags) : [];
    if (!Array.isArray(tags)) return false;

    const normalizedTags = tags.map((t: string) => t.toLowerCase());

    if (subcategory && CATEGORY_TAG_MAPPING[category as keyof typeof CATEGORY_TAG_MAPPING]) {
      const subcatTags = CATEGORY_TAG_MAPPING[category as keyof typeof CATEGORY_TAG_MAPPING][
        subcategory as keyof (typeof CATEGORY_TAG_MAPPING)[keyof typeof CATEGORY_TAG_MAPPING]
      ] as string[] | undefined;
      return (
        (Array.isArray(subcatTags) &&
          subcatTags.some((tag: string) => normalizedTags.some((t) => t.includes(tag)))) ||
        false
      );
    }

    // Check if recipe matches any tag in the category
    const categoryMapping = CATEGORY_TAG_MAPPING[category as keyof typeof CATEGORY_TAG_MAPPING];
    if (!categoryMapping) return false;

    return Object.values(categoryMapping).some((subcatTags) =>
      subcatTags.some((tag) => normalizedTags.some((t) => t.includes(tag)))
    );
  } catch (_error) {
    return false;
  }
}

// Get top-rated recipes with combined system and user ratings
export async function getTopRatedRecipes({
  limit = 50,
  category = 'all',
  subcategory,
}: {
  limit?: number;
  category?: RecipeCategory;
  subcategory?: string;
} = {}) {
  limit = boundedListLimit(limit, 50);
  try {
    // Query recipes ordered by rating (system + user average)
    // Fetch more than limit to account for filtering
    const fetchLimit = category === 'all' ? limit : limit * 5;

    const topRecipes = await db
      .select()
      .from(recipes)
      .where(
        and(
          publicRecipe,
          or(sql`${recipes.system_rating} IS NOT NULL`, sql`${recipes.avg_user_rating} IS NOT NULL`)
        )
      )
      .orderBy(
        // Sort by:
        // 1. Average of system rating and user rating (if both exist)
        // 2. System rating (if no user ratings)
        // 3. User rating (if no system rating)
        desc(
          sql`COALESCE(
            (COALESCE(${recipes.system_rating}, 0) + COALESCE(${recipes.avg_user_rating}, 0)) /
            NULLIF(
              (CASE WHEN ${recipes.system_rating} IS NOT NULL THEN 1 ELSE 0 END +
               CASE WHEN ${recipes.avg_user_rating} IS NOT NULL THEN 1 ELSE 0 END),
              0
            ),
            COALESCE(${recipes.system_rating}, ${recipes.avg_user_rating}, 0)
          )`
        ),
        desc(recipes.created_at)
      )
      .limit(fetchLimit);

    // Filter by category and subcategory
    let filtered = topRecipes;
    if (category !== 'all') {
      filtered = topRecipes.filter((recipe) =>
        recipeMatchesCategory(recipe, category, subcategory)
      );
    }

    // Return only the requested limit
    return filtered.slice(0, limit).map(toPublicRecipe);
  } catch (error) {
    console.error('Failed to fetch top recipes:', error);
    return [];
  }
}

/**
 * Get resourceful recipes for homepage
 * Fetches recipes with resourcefulness_score >= 4
 * Sorted by score DESC, then rating DESC
 *
 * Week 3 Task 4.3: Feature content aligned with Joanie's philosophy
 */
export async function getResourcefulRecipes({
  limit = 8,
  minScore = 4,
}: {
  limit?: number;
  minScore?: number;
} = {}) {
  limit = boundedListLimit(limit, 8);
  try {
    const resourcefulRecipes = await db
      .select()
      .from(recipes)
      .where(and(publicRecipe, sql`${recipes.resourcefulness_score} >= ${minScore}`))
      .orderBy(
        desc(recipes.resourcefulness_score),
        desc(
          sql`COALESCE(
            (COALESCE(${recipes.system_rating}, 0) + COALESCE(${recipes.avg_user_rating}, 0)) /
            NULLIF(
              (CASE WHEN ${recipes.system_rating} IS NOT NULL THEN 1 ELSE 0 END +
               CASE WHEN ${recipes.avg_user_rating} IS NOT NULL THEN 1 ELSE 0 END),
              0
            ),
            COALESCE(${recipes.system_rating}, ${recipes.avg_user_rating}, 0)
          )`
        ),
        desc(recipes.created_at)
      )
      .limit(limit);

    return resourcefulRecipes.map(toPublicRecipe);
  } catch (error) {
    console.error('Failed to fetch resourceful recipes:', error);
    return [];
  }
}

// Get recipes of the day - one from each category (appetizer, main, side, dessert)
// Uses current date as seed for deterministic selection (same recipes all day)
// Now uses meal pairing algorithms to select complementary recipes
export async function getRecipesOfTheDay() {
  try {
    // Get current date as seed (YYYY-MM-DD format)
    const today = new Date();
    const dateSeed = today.toISOString().split('T')[0];

    // Convert date to numeric seed for consistent random selection
    const numericSeed = dateSeed.split('-').join('');
    const seed = parseInt(numericSeed, 10);

    // Step 1: Select a main course using date-based deterministic selection
    const mainCourseConditions = ['dinner', 'main-course', 'lunch', 'main']
      .map((tag) => or(like(recipes.tags, `%"${tag}"%`), like(recipes.tags, `%${tag}%`)))
      .filter((condition): condition is NonNullable<typeof condition> => condition !== undefined);

    const mainCandidates = await db
      .select()
      .from(recipes)
      .where(
        and(
          publicRecipe,
          isNull(recipes.deleted_at),
          sql`(${recipes.image_url} IS NOT NULL OR ${recipes.images} IS NOT NULL)`,
          or(...mainCourseConditions)
        )
      )
      .orderBy(desc(recipes.system_rating), desc(recipes.created_at))
      .limit(30); // Get pool of top mains for variety

    if (mainCandidates.length === 0) {
      console.warn('No main courses found for recipes of the day');
      return [];
    }

    // Select main using seeded selection (deterministic)
    const mainIndex = seed % mainCandidates.length;
    const selectedMain = mainCandidates[mainIndex];

    // Step 2: Use semantic search to find complementary recipes
    // Import the semantic search function
    const { semanticSearchRecipes } = await import('./semantic-search');

    // Build search queries for complementary recipes
    // Extract cuisine and key characteristics from main dish
    const mainCuisine = selectedMain.cuisine || '';
    const _mainTags = selectedMain.tags ? JSON.parse(selectedMain.tags) : [];
    const _mainDescription = selectedMain.description || '';

    // Search for complementary appetizer (light, acidic, stimulating)
    const appetizerQuery = `light appetizer starter ${mainCuisine} acidic fresh`;
    const appetizerResult = await semanticSearchRecipes(appetizerQuery, {
      limit: 20,
      // #96 D57: calibrated cutoff — minSimilarity omitted, so search applies floor + delta.
      includePrivate: false,
    });

    const appetizerCandidates = appetizerResult.success
      ? appetizerResult.recipes.filter(
          (r) =>
            r.id !== selectedMain.id && (r.image_url || r.images) && r.tags?.includes('appetizer')
        )
      : [];

    // Search for complementary side (vegetables, texture contrast)
    const sideQuery = `side dish vegetables ${mainCuisine} crisp light`;
    const sideResult = await semanticSearchRecipes(sideQuery, {
      limit: 20,
      // #96 D57: calibrated cutoff — minSimilarity omitted, so search applies floor + delta.
      includePrivate: false,
    });

    const sideCandidates = sideResult.success
      ? sideResult.recipes.filter(
          (r) =>
            r.id !== selectedMain.id &&
            (r.image_url || r.images) &&
            (r.tags?.includes('side') || r.tags?.includes('side-dish'))
        )
      : [];

    // Search for complementary dessert (sweet conclusion)
    const dessertQuery = `dessert sweet ${mainCuisine} light pastry`;
    const dessertResult = await semanticSearchRecipes(dessertQuery, {
      limit: 20,
      // #96 D57: calibrated cutoff — minSimilarity omitted, so search applies floor + delta.
      includePrivate: false,
    });

    const dessertCandidates = dessertResult.success
      ? dessertResult.recipes.filter(
          (r) =>
            r.id !== selectedMain.id && (r.image_url || r.images) && r.tags?.includes('dessert')
        )
      : [];

    // Step 3: Select from candidates using seeded selection (deterministic)
    const recipesOfTheDay: PublicRecipe[] = [];

    // Always include the main
    recipesOfTheDay.push(selectedMain);

    // Select appetizer (if available)
    if (appetizerCandidates.length > 0) {
      const appetizerIndex = (seed + 1) % appetizerCandidates.length;
      recipesOfTheDay.unshift(appetizerCandidates[appetizerIndex]); // Add at beginning
    }

    // Select side (if available)
    if (sideCandidates.length > 0) {
      const sideIndex = (seed + 2) % sideCandidates.length;
      recipesOfTheDay.push(sideCandidates[sideIndex]);
    }

    // Select dessert (if available)
    if (dessertCandidates.length > 0) {
      const dessertIndex = (seed + 3) % dessertCandidates.length;
      recipesOfTheDay.push(dessertCandidates[dessertIndex]);
    }

    // Fallback: If we don't have all 4 courses, fill with tag-based selection
    if (recipesOfTheDay.length < 4) {
      const missingCategories = [
        { name: 'appetizer', tags: ['appetizer', 'starter', 'snack'], included: false },
        { name: 'main', tags: ['dinner', 'main-course', 'lunch', 'main'], included: true },
        { name: 'side', tags: ['side', 'side dish', 'side-dish'], included: false },
        { name: 'dessert', tags: ['dessert', 'sweet', 'pastry'], included: false },
      ];

      // Check which categories we already have
      recipesOfTheDay.forEach((recipe) => {
        const recipeTags = recipe.tags ? JSON.parse(recipe.tags) : [];
        missingCategories.forEach((cat) => {
          if (cat.tags.some((tag) => recipeTags.includes(tag))) {
            cat.included = true;
          }
        });
      });

      // Fill missing categories with tag-based selection
      for (const category of missingCategories) {
        if (!category.included && recipesOfTheDay.length < 4) {
          const tagConditions = category.tags
            .map((tag) => or(like(recipes.tags, `%"${tag}"%`), like(recipes.tags, `%${tag}%`)))
            .filter(
              (condition): condition is NonNullable<typeof condition> => condition !== undefined
            );

          const categoryRecipes = await db
            .select()
            .from(recipes)
            .where(
              and(
                publicRecipe,
                isNull(recipes.deleted_at),
                sql`(${recipes.image_url} IS NOT NULL OR ${recipes.images} IS NOT NULL)`,
                or(...tagConditions)
              )
            )
            .orderBy(desc(recipes.system_rating), desc(recipes.created_at))
            .limit(10);

          if (categoryRecipes.length > 0) {
            const index = (seed + recipesOfTheDay.length) % categoryRecipes.length;
            recipesOfTheDay.push(categoryRecipes[index]);
          }
        }
      }
    }

    return recipesOfTheDay.map(toPublicRecipe);
  } catch (error) {
    console.error('Failed to fetch recipes of the day:', error);
    return [];
  }
}

// Get recipes with pagination, filtering, and sorting
export async function getRecipesPaginated({
  page = 1,
  limit = 24,
  filters = {},
  sort = 'rating',
}: PaginationParams): Promise<{
  success: boolean;
  data?: PaginatedRecipeResponse;
  /** True when every row is one any visitor may see, so a shared cache may store the page. */
  publicOnly?: boolean;
  error?: string;
}> {
  try {
    // #32: caller-supplied filters (userId, isPublic: false) must not widen visibility.
    const viewer = await getRecipeViewer();
    const userId = viewer.userId;
    // A server action is callable directly, so cap the page size here, not only in the API route.
    page = boundedInt(page, { max: MAX_PAGE, fallback: 1 });
    limit = boundedInt(limit, { max: MAX_LIST_RESULTS, fallback: 24 });
    const offset = (page - 1) * limit;

    // Build WHERE conditions
    const conditions: SQL[] = [];

    // CRITICAL: Exclude soft-deleted recipes
    conditions.push(isNull(recipes.deleted_at));

    // #32: always applied; the branches below only narrow it.
    const visibility = recipeVisibilityCondition(viewer);
    if (visibility) {
      conditions.push(visibility);
    }

    // Access control: user's recipes OR public recipes
    if (filters.userId) {
      // Specific user filter
      conditions.push(eq(recipes.user_id, filters.userId));
    } else if (filters.isPublic !== undefined) {
      // Public/private filter
      conditions.push(eq(recipes.is_public, filters.isPublic));

      // If requesting public recipes and user is authenticated, include their recipes too
      if (filters.isPublic && userId) {
        const accessCondition = or(publicRecipe, eq(recipes.user_id, userId));
        if (accessCondition) {
          // Replace last condition with combined access condition
          conditions.pop();
          conditions.push(accessCondition);
        }
      }
    } else if (userId) {
      // Default: authenticated user sees their recipes + public recipes
      const accessCondition = or(eq(recipes.user_id, userId), publicRecipe);
      if (accessCondition) {
        conditions.push(accessCondition);
      }
    } else {
      // Not authenticated: only public recipes
      conditions.push(publicRecipe);
    }

    // Apply additional filters
    if (filters.cuisine) {
      conditions.push(eq(recipes.cuisine, filters.cuisine));
    }

    if (filters.difficulty) {
      conditions.push(eq(recipes.difficulty, filters.difficulty));
    }

    if (filters.minRating !== undefined) {
      conditions.push(gte(recipes.system_rating, filters.minRating.toString()));
    }

    if (filters.isSystemRecipe !== undefined) {
      conditions.push(eq(recipes.is_system_recipe, filters.isSystemRecipe));
    }

    // Search query filter
    if (filters.searchQuery?.trim()) {
      const searchPattern = `%${filters.searchQuery.trim()}%`;
      const searchCondition = or(
        like(recipes.name, searchPattern),
        like(recipes.description, searchPattern),
        like(recipes.cuisine, searchPattern),
        like(recipes.tags, searchPattern)
      );
      if (searchCondition) {
        conditions.push(searchCondition);
      }
    }

    // Tag filtering (if specified)
    if (filters.tags && filters.tags.length > 0) {
      const normalizedTags = filters.tags.map((tag) => tag.toLowerCase());
      const tagConditions = normalizedTags
        .map((tag) => or(like(recipes.tags, `%"${tag}"%`), like(recipes.tags, `%${tag}%`)))
        .filter((condition): condition is NonNullable<typeof condition> => condition !== undefined);

      conditions.push(...tagConditions);
    }

    // Build base query
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    // Determine sort order
    let orderByClause;
    if (sort === 'rating') {
      orderByClause = [
        desc(recipes.system_rating),
        desc(recipes.avg_user_rating),
        desc(recipes.created_at),
      ];
    } else if (sort === 'recent') {
      orderByClause = [desc(recipes.created_at)];
    } else if (sort === 'name') {
      orderByClause = [asc(recipes.name)];
    } else {
      // Default to rating
      orderByClause = [desc(recipes.system_rating), desc(recipes.avg_user_rating)];
    }

    // Execute paginated query
    const query = db
      .select()
      .from(recipes)
      .where(whereClause)
      .orderBy(...orderByClause)
      .limit(limit)
      .offset(offset);

    const results = await query;

    // Get total count for pagination metadata
    const countQuery = db
      .select({ count: sql<number>`count(*)::int` })
      .from(recipes)
      .where(whereClause);

    const countResult = await countQuery;
    const total = countResult[0]?.count || 0;

    // Additional client-side tag filtering for exact matches (if tags specified)
    let filteredResults = results;
    if (filters.tags && filters.tags.length > 0) {
      const normalizedTags = filters.tags.map((tag) => tag.toLowerCase());
      filteredResults = results.filter((recipe) => {
        if (!recipe.tags) return false;

        try {
          const recipeTags = JSON.parse(recipe.tags);
          if (Array.isArray(recipeTags)) {
            const normalizedRecipeTags = recipeTags.map((t: string) => t.toLowerCase());
            return normalizedTags.every((tag) => normalizedRecipeTags.includes(tag));
          }
        } catch (_e) {
          // Handle non-JSON tags
          const recipeTags = recipe.tags.split(',').map((t) => t.trim().toLowerCase());
          return normalizedTags.every((tag) => recipeTags.includes(tag));
        }
        return false;
      });
    }

    return {
      success: true,
      publicOnly: filteredResults.every(isPublicRecipe),
      data: {
        recipes: filteredResults.map(toPublicRecipe),
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
          hasMore: page * limit < total,
        },
      },
    };
  } catch (error) {
    console.error('Failed to fetch paginated recipes:', error);
    return { success: false, error: 'Failed to fetch recipes' };
  }
}

// Get total count of all recipes (system + public)
export async function getTotalRecipeCount() {
  try {
    const countResult = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(recipes)
      .where(isNull(recipes.deleted_at));

    return countResult[0]?.count || 0;
  } catch (error) {
    console.error('Failed to get recipe count:', error);
    return 0;
  }
}
