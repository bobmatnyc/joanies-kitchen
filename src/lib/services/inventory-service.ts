import { and, asc, desc, eq, gte, inArray, isNotNull, lte, notInArray, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '@/lib/db';
import { ingredients } from '@/lib/db/ingredients-schema';
import {
  type InventoryItem,
  type InventoryStatus,
  inventoryItems,
  type NewInventoryItem,
  type StorageLocation,
} from '@/lib/db/inventory-schema';
import { recipeIngredients, recipes } from '@/lib/db/schema';
import { CLOSED_STATUSES } from '@/lib/inventory/record-outcome';
import { publicOrOwnRecipeOf } from '@/lib/recipe-public';

/**
 * InventoryService - Business logic for inventory management
 *
 * Responsibilities:
 * - CRUD operations for inventory items
 * - Recipe matching based on available inventory
 *
 * Used and thrown-away items: `src/lib/inventory/record-outcome.ts`.
 * Note: This service is stateless. Caller must provide userId.
 */
export class InventoryService {
  /**
   * Get user's inventory with optional filters
   */
  async findByUserId(
    userId: string,
    filters?: {
      storage?: StorageLocation;
      status?: InventoryStatus;
      expiringWithinDays?: number;
    }
  ): Promise<Array<InventoryItem & { ingredient: typeof ingredients.$inferSelect }>> {
    const conditions = [eq(inventoryItems.user_id, userId)];

    if (filters?.storage) {
      conditions.push(eq(inventoryItems.storage_location, filters.storage));
    }

    if (filters?.status) {
      conditions.push(eq(inventoryItems.status, filters.status));
    }

    if (filters?.expiringWithinDays !== undefined) {
      const futureDate = new Date();
      futureDate.setDate(futureDate.getDate() + filters.expiringWithinDays);
      conditions.push(
        and(
          isNotNull(inventoryItems.expiry_date),
          lte(inventoryItems.expiry_date, futureDate),
          gte(inventoryItems.expiry_date, new Date())
        ) as any
      );
    }

    const results = await db
      .select({
        id: inventoryItems.id,
        user_id: inventoryItems.user_id,
        ingredient_id: inventoryItems.ingredient_id,
        storage_location: inventoryItems.storage_location,
        status: inventoryItems.status,
        quantity: inventoryItems.quantity,
        unit: inventoryItems.unit,
        acquisition_date: inventoryItems.acquisition_date,
        expiry_date: inventoryItems.expiry_date,
        cost_usd: inventoryItems.cost_usd,
        notes: inventoryItems.notes,
        created_at: inventoryItems.created_at,
        updated_at: inventoryItems.updated_at,
        ingredient: {
          id: ingredients.id,
          name: ingredients.name,
          display_name: ingredients.display_name,
          category: ingredients.category,
          slug: ingredients.slug,
          type: ingredients.type,
          subtype: ingredients.subtype,
          is_purchaseable: ingredients.is_purchaseable,
          common_units: ingredients.common_units,
          aliases: ingredients.aliases,
          description: ingredients.description,
          storage_tips: ingredients.storage_tips,
          substitutions: ingredients.substitutions,
          image_url: ingredients.image_url,
          is_common: ingredients.is_common,
          is_allergen: ingredients.is_allergen,
          typical_unit: ingredients.typical_unit,
          usage_count: ingredients.usage_count,
          created_at: ingredients.created_at,
          updated_at: ingredients.updated_at,
        },
      })
      .from(inventoryItems)
      .innerJoin(ingredients, eq(inventoryItems.ingredient_id, ingredients.id))
      .where(and(...conditions))
      .orderBy(asc(inventoryItems.expiry_date), desc(inventoryItems.created_at));

    return results as any;
  }

  /**
   * Find inventory item by ID
   */
  async findById(id: string): Promise<InventoryItem | null> {
    const [item] = await db.select().from(inventoryItems).where(eq(inventoryItems.id, id)).limit(1);

    return item || null;
  }

  /**
   * Create a new inventory item
   */
  async create(userId: string, data: Omit<NewInventoryItem, 'user_id'>): Promise<InventoryItem> {
    // Determine initial status based on expiry date
    let status: InventoryStatus = 'fresh';
    if (data.expiry_date) {
      const now = new Date();
      const expiryDate = new Date(data.expiry_date);
      const daysUntilExpiry = Math.floor(
        (expiryDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)
      );

      if (daysUntilExpiry < 0) {
        status = 'expired';
      } else if (daysUntilExpiry <= 1) {
        status = 'expiring';
      } else if (daysUntilExpiry <= 3) {
        status = 'use_soon';
      }
    }

    const [newItem] = await db
      .insert(inventoryItems)
      .values({
        user_id: userId,
        ...data,
        status,
        acquisition_date: new Date(),
        updated_at: new Date(),
      })
      .returning();

    if (!newItem) {
      throw new Error('Failed to create inventory item');
    }

    return newItem;
  }

  /**
   * Update an inventory item. Null when there is no such item, or when `updates`
   * sets the status of an item already recorded as used or wasted.
   */
  async update(id: string, updates: Partial<InventoryItem>): Promise<InventoryItem | null> {
    const [updatedItem] = await db
      .update(inventoryItems)
      .set({
        ...updates,
        updated_at: new Date(),
      })
      .where(
        and(
          eq(inventoryItems.id, id),
          updates.status ? notInArray(inventoryItems.status, CLOSED_STATUSES) : undefined
        )
      )
      .returning();

    return updatedItem || null;
  }

  /**
   * Delete an inventory item
   */
  async delete(id: string): Promise<boolean> {
    const result = await db.delete(inventoryItems).where(eq(inventoryItems.id, id)).returning();

    return result.length > 0;
  }

  /**
   * Match recipes to user's current inventory
   * Returns recipes that can be made with available ingredients
   */
  async matchRecipes(
    userId: string,
    options?: {
      minMatchPercentage?: number;
      prioritizeExpiring?: boolean;
      limit?: number;
    }
  ): Promise<
    Array<{
      id: string;
      name: string;
      slug: string;
      description: string | null;
      image_url: string | null;
      images: string[] | null;
      prep_time: number | null;
      cook_time: number | null;
      servings: number | null;
      difficulty: string | null;
      cuisine: string | null;
      match_percentage: number;
      total_ingredients: number;
      matched_ingredients: number;
      missing_ingredients: any[];
    }>
  > {
    const { minMatchPercentage = 50, limit = 20, prioritizeExpiring = false } = options || {};

    // Get user's available inventory
    const userInventory = await db
      .select({
        ingredient_id: inventoryItems.ingredient_id,
        status: inventoryItems.status,
      })
      .from(inventoryItems)
      .where(
        and(
          eq(inventoryItems.user_id, userId),
          or(
            eq(inventoryItems.status, 'fresh'),
            eq(inventoryItems.status, 'use_soon'),
            eq(inventoryItems.status, 'expiring')
          )
        )
      );

    if (userInventory.length === 0) {
      return [];
    }

    const inventoryIngredientIds = userInventory.map((item) => item.ingredient_id);
    // #146: `ANY(${array})` expands to a row, not an array; inArray binds one param per id
    const inInventory = inArray(sql`ri.ingredient_id`, inventoryIngredientIds);
    const notInInventory = notInArray(sql`ri.ingredient_id`, inventoryIngredientIds);

    // Find matching recipes using SQL
    const matchedRecipes = await db.execute(sql`
      WITH recipe_ingredient_counts AS (
        SELECT
          ri.recipe_id,
          COUNT(DISTINCT ri.ingredient_id) as total_ingredients,
          COUNT(DISTINCT CASE
            WHEN ${inInventory}
            THEN ri.ingredient_id
          END) as matched_ingredients
        FROM recipe_ingredients ri
        GROUP BY ri.recipe_id
      ),
      recipe_matches AS (
        SELECT
          ric.recipe_id,
          ric.total_ingredients,
          ric.matched_ingredients,
          ROUND((ric.matched_ingredients::decimal / ric.total_ingredients::decimal) * 100) as match_percentage
        FROM recipe_ingredient_counts ric
        WHERE ric.total_ingredients > 0
          AND (ric.matched_ingredients::decimal / ric.total_ingredients::decimal) * 100 >= ${minMatchPercentage}
      )
      SELECT
        r.id,
        r.name,
        r.slug,
        r.description,
        r.image_url,
        r.images,
        r.prep_time,
        r.cook_time,
        r.servings,
        r.difficulty,
        r.cuisine,
        rm.total_ingredients,
        rm.matched_ingredients,
        rm.match_percentage,
        ARRAY_AGG(
          DISTINCT CASE
            WHEN ${notInInventory}
            THEN jsonb_build_object(
              'ingredient_id', ri.ingredient_id,
              'ingredient_name', i.display_name,
              'amount', ri.amount,
              'unit', ri.unit
            )
          END
        ) FILTER (WHERE ${notInInventory}) as missing_ingredients
      FROM recipes r
      INNER JOIN recipe_matches rm ON r.id = rm.recipe_id
      LEFT JOIN recipe_ingredients ri ON r.id = ri.recipe_id
      LEFT JOIN ingredients i ON ri.ingredient_id = i.id
      WHERE
        ${publicOrOwnRecipeOf(alias(recipes, 'r'), userId)}
      GROUP BY
        r.id, r.name, r.slug, r.description, r.image_url, r.images,
        r.prep_time, r.cook_time, r.servings, r.difficulty, r.cuisine,
        rm.total_ingredients, rm.matched_ingredients, rm.match_percentage
      ORDER BY
        rm.match_percentage DESC,
        rm.total_ingredients ASC
      LIMIT ${limit}
    `);

    let results = matchedRecipes.rows as any[];

    // Optionally prioritize recipes using expiring ingredients
    if (prioritizeExpiring) {
      const expiringIngredientIds = userInventory
        .filter((item) => item.status === 'expiring' || item.status === 'use_soon')
        .map((item) => item.ingredient_id);

      results = results.map((recipe) => ({
        ...recipe,
        uses_expiring: expiringIngredientIds.some((id) => inventoryIngredientIds.includes(id)),
      }));

      results.sort((a, b) => {
        if (a.uses_expiring !== b.uses_expiring) {
          return a.uses_expiring ? -1 : 1;
        }
        return b.match_percentage - a.match_percentage;
      });
    }

    return results;
  }
}

// Export singleton instance
export const inventoryService = new InventoryService();
