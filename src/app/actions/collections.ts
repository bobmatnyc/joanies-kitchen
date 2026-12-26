'use server';

import { and, desc, eq, sql } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { authorNotPendingDeletion, ownerVisibleTo } from '@/lib/account-deletion';
import {
  insertUnlessPendingDeletion,
  pendingDeletionError,
} from '@/lib/account-deletion/guarded-insert';
import { db } from '@/lib/db';
import { recipes } from '@/lib/db/schema';
import {
  type Collection,
  collectionRecipes,
  collections,
  insertCollectionRecipeSchema,
  insertCollectionSchema,
  userProfiles,
} from '@/lib/db/user-discovery-schema';
import { toPublicRecipe } from '@/lib/recipe-public-shape';
import {
  findViewableRecipe,
  getRecipeViewer,
  recipeVisibilityCondition,
} from '@/lib/recipe-visibility';
import { collectionService } from '@/lib/services/collection-service';
import { getSessionUserId } from '@/lib/session-user';
import { userNotSuspended } from '@/lib/suspension/check';
import { isUniqueViolation, toErrorMessage } from '@/lib/utils/error-handling';
import { withVisibleCollectionCounts } from '@/lib/visible-recipe-counts';

/**
 * Collection Server Actions
 *
 * Manage recipe collections (themed groups of recipes).
 * Users can organize recipes into public or private collections.
 */

// ============================================================================
// COLLECTION CRUD
// ============================================================================

/**
 * Create a new collection
 */
export async function createCollection(data: {
  name: string;
  description?: string;
  isPublic?: boolean;
}) {
  try {
    const userId = await getSessionUserId();

    if (!userId) {
      return { success: false, error: 'Unauthorized - Please sign in' };
    }

    // Ensure user has a profile (auto-create if needed)
    const { ensureUserProfile } = await import('./user-profiles');
    const profile = await ensureUserProfile();

    if (!profile) {
      return { success: false, error: 'Failed to create user profile' };
    }

    // Generate slug from name
    const slug = data.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');

    // Validate data
    // #44: the schema is snake_case; camelCase keys failed validation on every create.
    const validatedData = insertCollectionSchema.parse({
      user_id: userId,
      name: data.name,
      slug,
      description: data.description || null,
      is_public: data.isPublic ?? false,
    });

    // #208: refused in the insert statement itself for an account pending deletion.
    const { row: newCollection } = await insertUnlessPendingDeletion(
      collections,
      validatedData,
      userId
    );
    if (!newCollection) {
      return { success: false, error: pendingDeletionError('create collections') };
    }

    revalidatePath('/collections');
    revalidatePath(`/profile/${profile.username}`);

    return { success: true, collection: newCollection };
  } catch (error) {
    console.error('Error creating collection:', error);

    // #44: match SQLSTATE 23505 (on error.cause), not message text.
    if (isUniqueViolation(error)) {
      return { success: false, error: 'You already have a collection with this name' };
    }

    return { success: false, error: toErrorMessage(error) };
  }
}

/**
 * Update an existing collection
 */
export async function updateCollection(
  collectionId: string,
  updates: {
    name?: string;
    description?: string;
    isPublic?: boolean;
    coverImageUrl?: string;
  }
) {
  try {
    const userId = await getSessionUserId();

    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    // Verify ownership
    const [existingCollection] = await db
      .select()
      .from(collections)
      .where(eq(collections.id, collectionId))
      .limit(1);

    if (!existingCollection) {
      return { success: false, error: 'Collection not found' };
    }

    if (existingCollection.user_id !== userId) {
      return { success: false, error: 'You can only edit your own collections' };
    }

    // Generate new slug if name changed
    const slug = updates.name
      ? updates.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
      : existingCollection.slug;

    // Update collection
    const [updatedCollection] = await db
      .update(collections)
      .set({
        ...updates,
        slug,
        updated_at: new Date(),
      })
      .where(eq(collections.id, collectionId))
      .returning();

    const [profile] = await db
      .select()
      .from(userProfiles)
      .where(eq(userProfiles.user_id, userId))
      .limit(1);

    revalidatePath('/collections');
    if (profile) {
      revalidatePath(`/profile/${profile.username}`);
      revalidatePath(`/collections/${profile.username}/${updatedCollection.slug}`);
    }

    return { success: true, collection: updatedCollection };
  } catch (error) {
    console.error('Error updating collection:', error);
    return { success: false, error: 'Failed to update collection' };
  }
}

/**
 * Delete a collection
 */
export async function deleteCollection(collectionId: string) {
  try {
    const userId = await getSessionUserId();

    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    // Verify ownership
    const [existingCollection] = await db
      .select()
      .from(collections)
      .where(eq(collections.id, collectionId))
      .limit(1);

    if (!existingCollection) {
      return { success: false, error: 'Collection not found' };
    }

    if (existingCollection.user_id !== userId) {
      return { success: false, error: 'You can only delete your own collections' };
    }

    // Delete collection (cascade will delete collection_recipes)
    await db.delete(collections).where(eq(collections.id, collectionId));

    const [profile] = await db
      .select()
      .from(userProfiles)
      .where(eq(userProfiles.user_id, userId))
      .limit(1);

    revalidatePath('/collections');
    if (profile) {
      revalidatePath(`/profile/${profile.username}`);
    }

    return { success: true };
  } catch (error) {
    console.error('Error deleting collection:', error);
    return { success: false, error: 'Failed to delete collection' };
  }
}

// ============================================================================
// GET COLLECTIONS
// ============================================================================

/**
 * Get user's collections with recipe preview images
 */
export async function getUserCollections(targetUserId?: string) {
  try {
    const currentUserId = await getSessionUserId();
    const userId = targetUserId || currentUserId;

    if (!userId) {
      return [];
    }

    const isOwnProfile = userId === currentUserId;

    // If viewing own profile, show all collections
    // Otherwise, only show public collections
    const userCollections = await db
      .select()
      .from(collections)
      .where(
        isOwnProfile
          ? eq(collections.user_id, userId)
          : and(
              eq(collections.user_id, userId),
              eq(collections.is_public, true),
              // #213: another viewer sees none while the owner's deletion is pending.
              authorNotPendingDeletion(collections.user_id),
              userNotSuspended(collections.user_id) // #22
            )
      )
      .orderBy(desc(collections.created_at));

    // #41: previews show only recipes this viewer may read.
    const viewer = await getRecipeViewer();
    const visible = recipeVisibilityCondition(viewer);
    const counted = await withVisibleCollectionCounts(userCollections, viewer);

    // For each collection, fetch first 4 recipes for cover image generation
    const collectionsWithRecipes = await Promise.all(
      counted.map(async (collection) => {
        const previewRecipes = await db
          .select({
            images: recipes.images,
            image_url: recipes.image_url,
            name: recipes.name,
          })
          .from(collectionRecipes)
          .innerJoin(recipes, eq(collectionRecipes.recipe_id, recipes.id))
          .where(and(eq(collectionRecipes.collection_id, collection.id), visible))
          .orderBy(collectionRecipes.position)
          .limit(4);

        return {
          ...collection,
          recipes: previewRecipes,
        };
      })
    );

    return collectionsWithRecipes;
  } catch (error) {
    console.error('Error fetching user collections:', error);
    return [];
  }
}

/**
 * Get collection by ID with recipes
 */
export async function getCollectionById(collectionId: string) {
  try {
    const userId = await getSessionUserId();

    const [collection] = await db
      .select()
      .from(collections)
      // #213: hidden from everyone but the owner while the owner's deletion is pending.
      .where(and(eq(collections.id, collectionId), ownerVisibleTo(collections.user_id, userId)))
      .limit(1);

    if (!collection) {
      return null;
    }

    // Check visibility
    if (!collection.is_public && collection.user_id !== userId) {
      return null;
    }

    // Get recipes in collection
    const collectionRecipesList = await db
      .select({
        collectionRecipe: collectionRecipes,
        recipe: recipes,
      })
      .from(collectionRecipes)
      .innerJoin(recipes, eq(collectionRecipes.recipe_id, recipes.id))
      .where(
        and(
          eq(collectionRecipes.collection_id, collectionId),
          // #41: a collection shows only recipes the viewer may read, whoever owns it.
          recipeVisibilityCondition(await getRecipeViewer())
        )
      )
      .orderBy(collectionRecipes.position);

    return {
      ...collection,
      recipe_count: collectionRecipesList.length,
      recipes: collectionRecipesList.map((cr) => ({
        ...toPublicRecipe(cr.recipe),
        position: cr.collectionRecipe.position,
        personalNote: cr.collectionRecipe.personal_note,
        addedAt: cr.collectionRecipe.added_at,
      })),
    };
  } catch (error) {
    console.error('Error fetching collection:', error);
    return null;
  }
}

/**
 * Get collection by username and slug
 */
export async function getCollectionBySlug(username: string, slug: string) {
  try {
    const currentUserId = await getSessionUserId();

    // Find user profile
    const [profile] = await db
      .select()
      .from(userProfiles)
      .where(eq(sql`LOWER(${userProfiles.username})`, username.toLowerCase()))
      .limit(1);

    if (!profile) {
      return null;
    }

    // Find collection
    const [collection] = await db
      .select()
      .from(collections)
      .where(
        and(
          eq(collections.user_id, profile.user_id),
          eq(collections.slug, slug),
          // #213: hidden from everyone but the owner while the owner's deletion is pending.
          ownerVisibleTo(collections.user_id, currentUserId)
        )
      )
      .limit(1);

    if (!collection) {
      return null;
    }

    // Check visibility
    const isOwner = currentUserId === collection.user_id;
    if (!collection.is_public && !isOwner) {
      return null;
    }

    // Get recipes in collection
    const collectionRecipesList = await db
      .select({
        collectionRecipe: collectionRecipes,
        recipe: recipes,
      })
      .from(collectionRecipes)
      .innerJoin(recipes, eq(collectionRecipes.recipe_id, recipes.id))
      .where(
        and(
          eq(collectionRecipes.collection_id, collection.id),
          // #41: a collection shows only recipes the viewer may read, whoever owns it.
          recipeVisibilityCondition(await getRecipeViewer())
        )
      )
      .orderBy(collectionRecipes.position);

    return {
      ...collection,
      ownerUsername: profile.username,
      recipe_count: collectionRecipesList.length,
      recipes: collectionRecipesList.map((cr) => ({
        ...toPublicRecipe(cr.recipe),
        position: cr.collectionRecipe.position,
        personalNote: cr.collectionRecipe.personal_note,
        addedAt: cr.collectionRecipe.added_at,
      })),
    };
  } catch (error) {
    console.error('Error fetching collection by slug:', error);
    return null;
  }
}

/**
 * Get public collections (browse/discover) with recipe preview images
 */
export async function getPublicCollections(limit = 20, offset = 0) {
  try {
    const viewer = await getRecipeViewer();
    const publicCollections = await db
      .select({
        collection: collections,
        profile: userProfiles,
      })
      .from(collections)
      .innerJoin(userProfiles, eq(collections.user_id, userProfiles.user_id))
      .where(
        and(
          eq(collections.is_public, true),
          // #213: omits a pending-deletion owner's collections and profile row, except for the owner.
          ownerVisibleTo(collections.user_id, viewer.userId)
        )
      )
      .orderBy(desc(collections.created_at))
      .limit(limit)
      .offset(offset);

    // #41: previews show only recipes this viewer may read.
    const visible = recipeVisibilityCondition(viewer);
    const counts = new Map(
      (
        await withVisibleCollectionCounts(
          publicCollections.map((c) => c.collection),
          viewer
        )
      ).map((c) => [c.id, c.recipe_count])
    );

    // For each collection, fetch first 4 recipes for cover image generation
    const collectionsWithRecipes = await Promise.all(
      publicCollections.map(async (c) => {
        const previewRecipes = await db
          .select({
            images: recipes.images,
            image_url: recipes.image_url,
            name: recipes.name,
          })
          .from(collectionRecipes)
          .innerJoin(recipes, eq(collectionRecipes.recipe_id, recipes.id))
          .where(and(eq(collectionRecipes.collection_id, c.collection.id), visible))
          .orderBy(collectionRecipes.position)
          .limit(4);

        return {
          ...c.collection,
          recipe_count: counts.get(c.collection.id) ?? 0,
          ownerUsername: c.profile.username,
          ownerDisplayName: c.profile.display_name,
          recipes: previewRecipes,
        };
      })
    );

    return collectionsWithRecipes;
  } catch (error) {
    console.error('Error fetching public collections:', error);
    return [];
  }
}

// ============================================================================
// MANAGE RECIPES IN COLLECTION
// ============================================================================

/**
 * Add recipe to collection
 */
export async function addRecipeToCollection(
  collectionId: string,
  recipeId: string,
  personalNote?: string
) {
  try {
    const userId = await getSessionUserId();

    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    // Verify collection ownership
    const [collection] = await db
      .select()
      .from(collections)
      .where(eq(collections.id, collectionId))
      .limit(1);

    if (!collection) {
      return { success: false, error: 'Collection not found' };
    }

    if (collection.user_id !== userId) {
      return { success: false, error: 'You can only add recipes to your own collections' };
    }

    // #41: a recipe the caller cannot see is answered as nonexistent.
    const recipe = await findViewableRecipe(recipeId, await getRecipeViewer());

    if (!recipe) {
      return { success: false, error: 'Recipe not found' };
    }

    // Get current max position
    const [maxPosition] = await db
      .select({ max: sql<number>`COALESCE(MAX(${collectionRecipes.position}), -1)` })
      .from(collectionRecipes)
      .where(eq(collectionRecipes.collection_id, collectionId));

    const position = (maxPosition?.max ?? -1) + 1;

    // Add recipe to collection
    // #43: the schema is snake_case; camelCase keys failed validation on every add.
    const validatedData = insertCollectionRecipeSchema.parse({
      collection_id: collectionId,
      recipe_id: recipeId,
      position,
      personal_note: personalNote || null,
    });

    // #208: refused in the insert statement itself for an account pending deletion.
    // The counters below run only after a row landed, each in its own statement as
    // before, so the refusal changes no count and no new lock order is added.
    const { row: newCollectionRecipe } = await insertUnlessPendingDeletion(
      collectionRecipes,
      validatedData,
      userId
    );
    if (!newCollectionRecipe) {
      return { success: false, error: pendingDeletionError('add recipes to collections') };
    }

    // Update collection recipe count and last added timestamp
    await db
      .update(collections)
      .set({
        recipe_count: sql`${collections.recipe_count} + 1`,
        last_recipe_added_at: new Date(),
        updated_at: new Date(),
      })
      .where(eq(collections.id, collectionId));

    // Increment recipe's collection_count
    await db
      .update(recipes)
      .set({
        collection_count: sql`${recipes.collection_count} + 1`,
      })
      .where(eq(recipes.id, recipeId));

    revalidatePath(`/collections/${collectionId}`);
    revalidatePath(`/recipes/${recipeId}`);

    return { success: true, collectionRecipe: newCollectionRecipe };
  } catch (error) {
    console.error('Error adding recipe to collection:', error);

    // #43: drizzle wraps the driver error, so SQLSTATE 23505 is only on `cause`.
    // #44: shared helper, no 'unique' text fallback (it misreported other errors).
    if (isUniqueViolation(error)) {
      return { success: false, error: 'Recipe already in this collection' };
    }

    return { success: false, error: toErrorMessage(error) };
  }
}

/**
 * Remove recipe from collection
 */
export async function removeRecipeFromCollection(collectionId: string, recipeId: string) {
  try {
    const userId = await getSessionUserId();

    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    // Verify collection ownership
    const [collection] = await db
      .select()
      .from(collections)
      .where(eq(collections.id, collectionId))
      .limit(1);

    if (!collection) {
      return { success: false, error: 'Collection not found' };
    }

    if (collection.user_id !== userId) {
      return { success: false, error: 'You can only modify your own collections' };
    }

    // #231: the counts drop only when the DELETE removed a row, in one statement.
    await collectionService.removeRecipe(collectionId, recipeId);

    revalidatePath(`/collections/${collectionId}`);
    revalidatePath(`/recipes/${recipeId}`);

    return { success: true };
  } catch (error) {
    console.error('Error removing recipe from collection:', error);
    return { success: false, error: 'Failed to remove recipe' };
  }
}

/**
 * Reorder recipes in collection
 */
export async function reorderCollectionRecipes(collectionId: string, recipeIds: string[]) {
  try {
    const userId = await getSessionUserId();

    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    // Verify collection ownership
    const [collection] = await db
      .select()
      .from(collections)
      .where(eq(collections.id, collectionId))
      .limit(1);

    if (!collection) {
      return { success: false, error: 'Collection not found' };
    }

    if (collection.user_id !== userId) {
      return { success: false, error: 'You can only reorder your own collections' };
    }

    // Update position for each recipe
    for (let i = 0; i < recipeIds.length; i++) {
      await db
        .update(collectionRecipes)
        .set({ position: i })
        .where(
          and(
            eq(collectionRecipes.collection_id, collectionId),
            eq(collectionRecipes.recipe_id, recipeIds[i])
          )
        );
    }

    // Update collection timestamp
    await db
      .update(collections)
      .set({ updated_at: new Date() })
      .where(eq(collections.id, collectionId));

    revalidatePath(`/collections/${collectionId}`);

    return { success: true };
  } catch (error) {
    console.error('Error reordering recipes:', error);
    return { success: false, error: 'Failed to reorder recipes' };
  }
}

// ============================================================================
// COLLECTION MEMBERSHIP CHECKS
// ============================================================================

/**
 * Get all collections that contain a specific recipe
 * Only returns collections visible to the current user
 */
export async function getRecipeCollections(recipeId: string): Promise<Collection[]> {
  try {
    const userId = await getSessionUserId();

    if (!userId) {
      return [];
    }

    // Get collections containing this recipe
    const recipeCollectionsList = await db
      .select({
        collection: collections,
      })
      .from(collectionRecipes)
      .innerJoin(collections, eq(collectionRecipes.collection_id, collections.id))
      .where(
        and(
          eq(collectionRecipes.recipe_id, recipeId),
          eq(collections.user_id, userId) // Only user's own collections
        )
      )
      .orderBy(desc(collections.created_at));

    return recipeCollectionsList.map((c) => c.collection);
  } catch (error) {
    console.error('Error fetching recipe collections:', error);
    return [];
  }
}

/**
 * Check if a recipe is in a specific collection
 */
export async function isRecipeInCollection(
  recipeId: string,
  collectionId: string
): Promise<boolean> {
  try {
    const [existingEntry] = await db
      .select()
      .from(collectionRecipes)
      .where(
        and(
          eq(collectionRecipes.recipe_id, recipeId),
          eq(collectionRecipes.collection_id, collectionId)
        )
      )
      .limit(1);

    return !!existingEntry;
  } catch (error) {
    console.error('Error checking collection membership:', error);
    return false;
  }
}

/**
 * Get collection IDs that contain a specific recipe (for current user)
 * Useful for bulk checking which collections a recipe is in
 */
export async function getRecipeCollectionIds(recipeId: string): Promise<string[]> {
  try {
    const userId = await getSessionUserId();

    if (!userId) {
      return [];
    }

    const userCollections = await db
      .select({
        collection_id: collectionRecipes.collection_id,
      })
      .from(collectionRecipes)
      .innerJoin(collections, eq(collectionRecipes.collection_id, collections.id))
      .where(and(eq(collectionRecipes.recipe_id, recipeId), eq(collections.user_id, userId)));

    return userCollections.map((c) => c.collection_id);
  } catch (error) {
    console.error('Error fetching recipe collection IDs:', error);
    return [];
  }
}
