import { and, desc, eq, sql } from 'drizzle-orm';
import { ownerVisibleTo } from '@/lib/account-deletion';
import {
  AccountPendingDeletionError,
  insertUnlessPendingDeletion,
} from '@/lib/account-deletion/guarded-insert';
import { db } from '@/lib/db';
import { recipes } from '@/lib/db/schema';
import {
  type Collection,
  collectionRecipes,
  collections,
  type NewCollection,
  userProfiles,
} from '@/lib/db/user-discovery-schema';
import { type PublicRecipe, toPublicRecipe } from '@/lib/recipe-public-shape';
import { lockRecipeForRating } from '@/lib/recipe-rating-aggregates';
import {
  ANONYMOUS_VIEWER,
  type RecipeViewer,
  recipeVisibilityCondition,
} from '@/lib/recipe-visibility';
import { userNotSuspended } from '@/lib/suspension/check';
import { withVisibleCollectionCounts } from '@/lib/visible-recipe-counts';

/**
 * CollectionService - Business logic for recipe collections
 *
 * Responsibilities:
 * - CRUD operations for collections
 * - Managing recipes within collections
 * - Collection visibility and discovery
 *
 * Note: This service is stateless. Caller must provide userId for ownership checks.
 */
export class CollectionService {
  /**
   * Get all collections for a user
   */
  async findByUserId(
    userId: string,
    options?: { includePrivate?: boolean }
  ): Promise<Collection[]> {
    const { includePrivate = true } = options || {};

    const query = includePrivate
      ? eq(collections.user_id, userId)
      : and(
          eq(collections.user_id, userId),
          eq(collections.is_public, true),
          userNotSuspended(collections.user_id) // #22
        );

    const rows = await db
      .select()
      .from(collections)
      .where(query)
      .orderBy(desc(collections.created_at));
    return withVisibleCollectionCounts(rows, { userId, isAdmin: false });
  }

  /**
   * Find collection by user and slug
   */
  async findBySlug(userId: string, slug: string): Promise<Collection | null> {
    const [collection] = await db
      .select()
      .from(collections)
      .where(and(eq(collections.user_id, userId), eq(collections.slug, slug)))
      .limit(1);

    return collection || null;
  }

  /**
   * Find collection by ID
   */
  async findById(id: string): Promise<Collection | null> {
    const [collection] = await db.select().from(collections).where(eq(collections.id, id)).limit(1);

    return collection || null;
  }

  /**
   * #213: `findById` for a read. Null while the owner's deletion is pending,
   * unless the viewer is the owner. Write paths keep `findById`.
   */
  async findReadableById(
    id: string,
    viewerId: string | null | undefined
  ): Promise<Collection | null> {
    const [collection] = await db
      .select()
      .from(collections)
      .where(and(eq(collections.id, id), ownerVisibleTo(collections.user_id, viewerId)))
      .limit(1);
    if (!collection) return null;

    const viewer = { userId: viewerId ?? null, isAdmin: false };
    const [counted] = await withVisibleCollectionCounts([collection], viewer);
    return counted;
  }

  /**
   * Create a new collection.
   * #208: throws `AccountPendingDeletionError` when the account has a pending
   * deletion; the guard is in the insert statement and nothing is written.
   */
  async create(userId: string, data: Omit<NewCollection, 'user_id' | 'slug'>): Promise<Collection> {
    // Generate slug from name
    const slug = data.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');

    // #208: refused in the insert statement itself for an account pending deletion.
    const { allowed, row: newCollection } = await insertUnlessPendingDeletion(
      collections,
      {
        user_id: userId,
        name: data.name,
        slug,
        description: data.description || null,
        is_public: data.is_public ?? false,
      },
      userId
    );
    if (!allowed) {
      throw new AccountPendingDeletionError('create collections');
    }

    if (!newCollection) {
      throw new Error('Failed to create collection');
    }

    return newCollection;
  }

  /**
   * Update an existing collection
   */
  async update(
    id: string,
    updates: {
      name?: string;
      description?: string;
      is_public?: boolean;
      cover_image_url?: string;
    }
  ): Promise<Collection | null> {
    // Generate new slug if name changed
    const slug = updates.name
      ? updates.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
      : undefined;

    const [updatedCollection] = await db
      .update(collections)
      .set({
        ...updates,
        ...(slug && { slug }),
        updated_at: new Date(),
      })
      .where(eq(collections.id, id))
      .returning();

    return updatedCollection || null;
  }

  /**
   * Delete a collection
   */
  async delete(id: string): Promise<boolean> {
    const result = await db.delete(collections).where(eq(collections.id, id)).returning();

    return result.length > 0;
  }

  /**
   * Add a recipe to a collection. `userId` is the caller, already checked to
   * own the collection.
   * #208: throws `AccountPendingDeletionError` when the account has a pending
   * deletion; no row is added and no count changes.
   */
  async addRecipe(
    userId: string,
    collectionId: string,
    recipeId: string,
    personalNote?: string
  ): Promise<void> {
    // Get current max position
    const [maxPosition] = await db
      .select({ max: sql<number>`COALESCE(MAX(${collectionRecipes.position}), -1)` })
      .from(collectionRecipes)
      .where(eq(collectionRecipes.collection_id, collectionId));

    const position = (maxPosition?.max ?? -1) + 1;

    // #208: refused in the insert statement itself; the counters below run only
    // after a row landed, each in its own statement as before (no new lock order).
    const { allowed } = await insertUnlessPendingDeletion(
      collectionRecipes,
      {
        collection_id: collectionId,
        recipe_id: recipeId,
        position,
        personal_note: personalNote || null,
      },
      userId
    );
    if (!allowed) {
      throw new AccountPendingDeletionError('add recipes to collections');
    }

    // Update collection recipe count and timestamp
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
  }

  /**
   * Why: #231: the counters were lowered even when the DELETE removed no row (a
   * repeat remove, or a row the account purge already deleted), so
   * `recipes.collection_count` drifted one low.
   * What: one `db.batch` (one transaction on neon-http): `lockRecipeForRating`
   * locks the recipe row first, the purge's recipes-first order (#158, #211);
   * then the collection row, as a collection delete locks it before its cascade
   * reaches `collection_recipes`; then ONE statement deletes the `collection_recipes` row and lowers
   * `collections.recipe_count` and `recipes.collection_count` (floor 0) only for
   * the row the DELETE returned. Returns whether a row was removed. The caller
   * checks ownership; the server action and the v1 DELETE route both call this.
   * Test: `src/lib/services/__tests__/collection-remove-recipe-count.test.ts`
   */
  async removeRecipe(collectionId: string, recipeId: string): Promise<boolean> {
    // #231: decrement only what the DELETE returned, in the same statement.
    const [, , result] = await db.batch([
      lockRecipeForRating(recipeId),
      // #231: collection row before the (C, R) row, or a concurrent collection
      // delete (C, then its cascade into R's row) could deadlock (40P01).
      db
        .select({ id: collections.id })
        .from(collections)
        .where(eq(collections.id, collectionId))
        .for('no key update'),
      db.execute(sql`
        WITH removed AS (
          DELETE FROM ${collectionRecipes}
          WHERE ${collectionRecipes.collection_id} = ${collectionId}
            AND ${collectionRecipes.recipe_id} = ${recipeId}
          RETURNING ${collectionRecipes.collection_id}, ${collectionRecipes.recipe_id}
        ), dropped_collection AS (
          UPDATE ${collections}
          SET recipe_count = GREATEST(${collections.recipe_count} - 1, 0), updated_at = now()
          WHERE ${collections.id} IN (SELECT collection_id FROM removed)
          RETURNING 1
        ), dropped_recipe AS (
          UPDATE ${recipes}
          SET collection_count = GREATEST(${recipes.collection_count} - 1, 0)
          WHERE ${recipes.id} IN (SELECT recipe_id FROM removed)
          RETURNING 1
        )
        SELECT count(*)::int AS removed FROM removed
      `),
    ]);
    const row = (result.rows as unknown as Array<{ removed: number | string }>)[0];
    return Number(row?.removed ?? 0) > 0;
  }

  /**
   * Get all recipes in a collection
   */
  async getRecipes(
    collectionId: string,
    viewer: RecipeViewer = ANONYMOUS_VIEWER
  ): Promise<PublicRecipe[]> {
    const collectionRecipesList = await db
      .select({
        recipe: recipes,
        position: collectionRecipes.position,
      })
      .from(collectionRecipes)
      .innerJoin(recipes, eq(collectionRecipes.recipe_id, recipes.id))
      .where(
        and(
          eq(collectionRecipes.collection_id, collectionId),
          recipeVisibilityCondition(viewer) // #41: only recipes the viewer may read
        )
      )
      .orderBy(collectionRecipes.position);

    return collectionRecipesList.map((cr) => toPublicRecipe(cr.recipe));
  }

  /**
   * Get public collections with pagination
   */
  async findPublic(limit = 20, offset = 0): Promise<Collection[]> {
    // #213: a public listing omits owners whose deletion is pending.
    const rows = await db
      .select()
      .from(collections)
      .where(and(eq(collections.is_public, true), ownerVisibleTo(collections.user_id, null)))
      .orderBy(desc(collections.created_at))
      .limit(limit)
      .offset(offset);
    return withVisibleCollectionCounts(rows, ANONYMOUS_VIEWER);
  }

  /**
   * Check if a recipe is in a collection
   */
  async isRecipeInCollection(recipeId: string, collectionId: string): Promise<boolean> {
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
  }

  /**
   * Get collection IDs that contain a specific recipe (for a user)
   */
  async getRecipeCollectionIds(recipeId: string, userId: string): Promise<string[]> {
    const userCollections = await db
      .select({
        collection_id: collectionRecipes.collection_id,
      })
      .from(collectionRecipes)
      .innerJoin(collections, eq(collectionRecipes.collection_id, collections.id))
      .where(and(eq(collectionRecipes.recipe_id, recipeId), eq(collections.user_id, userId)));

    return userCollections.map((c) => c.collection_id);
  }

  /**
   * Reorder recipes in a collection
   */
  async reorderRecipes(collectionId: string, recipeIds: string[]): Promise<void> {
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
  }
}

// Export singleton instance
export const collectionService = new CollectionService();
