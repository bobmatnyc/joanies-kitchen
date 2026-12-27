'use server';

import { and, desc, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { authorNotPendingDeletion, ownerVisibleTo } from '@/lib/account-deletion';
import {
  guardedInsertResult,
  insertUnlessPendingDeletion,
  insertUnlessPendingDeletionSql,
  pendingDeletionRefusal,
} from '@/lib/account-deletion/guarded-insert';
import { db } from '@/lib/db';
import { users } from '@/lib/db/auth-schema';
import {
  ingredients,
  mealRecipes,
  meals,
  mealTemplates,
  recipes,
  type ShoppingListItem,
  shoppingLists,
} from '@/lib/db/schema';
// #218: meal_recipes inserts lock their recipes first.
import { lockRecipesForMealInsert } from '@/lib/meals/recipe-lock';
import { sessionRequiredRefusal } from '@/lib/meals/session-required';
import {
  addRecipeToMealSchema,
  createMealFromTemplateSchema,
  createMealSchema,
  generateShoppingListSchema,
  getMealTemplatesSchema,
  getUserMealsSchema,
  mealIdSchema,
  mealRecipeIdSchema,
  shoppingListIdSchema,
  updateMealRecipeSchema,
  updateMealSchema,
  updateShoppingListSchema,
  validateInput,
} from '@/lib/meals/validation';
import { reserveMemberUsage } from '@/lib/rate-limit/member-limits';
import { paidCallRefusal, rateLimitRefusal } from '@/lib/rate-limit/refusal';
import { recipeWithOwnerState } from '@/lib/recipe-public';
import { toPublicRecipe } from '@/lib/recipe-public-shape';
import {
  canViewRecipe,
  findViewableRecipe,
  getRecipeViewer,
  recipeVisibilityCondition,
} from '@/lib/recipe-visibility';
import { getSessionUserId } from '@/lib/session-user';
import { userNotSuspended } from '@/lib/suspension/check';
import { toErrorMessage } from '@/lib/utils/error-handling';
import {
  consolidateShoppingListItems,
  normalizeIngredientName,
  parseIngredientString,
} from '@/lib/utils/ingredient-consolidation';
import { normalizeIngredientName as normalizeForShopping } from '@/lib/utils/ingredient-normalizer';
import { ensureUniqueSlug, generateMealSlug } from '@/lib/utils/meal-slug';

/**
 * Create a new meal
 *
 * @param data - Meal creation data (validated against createMealSchema)
 * @returns Success response with created meal or error message
 */
export async function createMeal(data: unknown) {
  try {
    const userId = await getSessionUserId();
    if (!userId) {
      // #253: typed so a v1 route answers an API-key-only caller with 401.
      return sessionRequiredRefusal();
    }

    // Validate input with Zod schema
    const validatedData = validateInput(createMealSchema, data);

    // Generate slug from name
    const baseSlug = generateMealSlug(validatedData.name, new Date());

    // Ensure slug is unique
    const existingMeals = await db.select({ slug: meals.slug }).from(meals);
    const existingSlugs = existingMeals.map((m) => m.slug).filter((s): s is string => !!s);
    const uniqueSlug = ensureUniqueSlug(baseSlug, existingSlugs);

    // #217: refused in the insert statement itself for an account pending deletion.
    const guarded = await insertUnlessPendingDeletion(
      meals,
      { ...validatedData, user_id: userId, slug: uniqueSlug },
      userId
    );
    if (!guarded.allowed) {
      return pendingDeletionRefusal('create meals');
    }
    const newMeal = guarded.row;

    revalidatePath('/meals');
    return { success: true, data: newMeal };
  } catch (error) {
    console.error('Failed to create meal:', error);
    const errorMessage = toErrorMessage(error);
    return { success: false, error: errorMessage };
  }
}

/**
 * Update an existing meal
 *
 * @param id - Meal ID (validated as UUID)
 * @param updates - Partial meal updates (validated against updateMealSchema)
 * @returns Success response with updated meal or error message
 */
export async function updateMeal(id: unknown, updates: unknown) {
  try {
    const userId = await getSessionUserId();
    if (!userId) {
      // #253: typed so a v1 route answers an API-key-only caller with 401.
      return sessionRequiredRefusal();
    }

    // Validate ID
    const { id: validatedId } = validateInput(mealIdSchema, { id });

    // Validate updates
    const validatedUpdates = validateInput(updateMealSchema, updates);

    // #217: refused in the same statement while a deletion is pending, so an
    // edit cannot publish a meal (`is_public`) during the grace period.
    const [updatedMeal] = await db
      .update(meals)
      .set({
        ...validatedUpdates,
        updated_at: new Date(),
      })
      .where(
        and(eq(meals.id, validatedId), eq(meals.user_id, userId), authorNotPendingDeletion(userId))
      )
      .returning();

    if (!updatedMeal) {
      // #217: the read only picks the message; the guard above decided the write.
      const [pending] = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.id, userId), isNotNull(users.deletion_requested_at)))
        .limit(1);
      return pending
        ? pendingDeletionRefusal('edit meals')
        : { success: false, error: 'Meal not found' };
    }

    revalidatePath('/meals');
    revalidatePath(`/meals/${validatedId}`);
    return { success: true, data: updatedMeal };
  } catch (error) {
    console.error('Failed to update meal:', error);
    const errorMessage = toErrorMessage(error);
    return { success: false, error: errorMessage };
  }
}

/**
 * Delete a meal
 *
 * @param id - Meal ID (validated as UUID)
 * @returns Success response or error message
 */
export async function deleteMeal(id: unknown) {
  try {
    const userId = await getSessionUserId();
    if (!userId) {
      // #253: typed so a v1 route answers an API-key-only caller with 401.
      return sessionRequiredRefusal();
    }

    // Validate ID
    const { id: validatedId } = validateInput(mealIdSchema, { id });

    // #225: a delete of a meal the caller does not own matches no row; report it
    // as not found instead of a false success.
    const [deleted] = await db
      .delete(meals)
      .where(and(eq(meals.id, validatedId), eq(meals.user_id, userId)))
      .returning({ id: meals.id });
    if (!deleted) {
      return { success: false, error: 'Meal not found' };
    }

    revalidatePath('/meals');
    return { success: true };
  } catch (error) {
    console.error('Failed to delete meal:', error);
    const errorMessage = toErrorMessage(error);
    return { success: false, error: errorMessage };
  }
}

/**
 * Get all meals for the current user
 *
 * @param params - Query parameters (mealType filter, validated)
 * @returns Success response with meals array or error message
 */
export async function getUserMeals(params?: unknown) {
  try {
    const userId = await getSessionUserId();
    if (!userId) {
      // #253: typed so a v1 route answers an API-key-only caller with 401.
      return sessionRequiredRefusal();
    }

    // Validate query parameters (optional)
    const validatedParams = params
      ? validateInput(getUserMealsSchema, params)
      : { mealType: 'all' as const };

    const conditions = [eq(meals.user_id, userId)];
    if (validatedParams.mealType && validatedParams.mealType !== 'all') {
      conditions.push(eq(meals.meal_type, validatedParams.mealType));
    }

    const userMeals = await db
      .select()
      .from(meals)
      .where(and(...conditions))
      .orderBy(desc(meals.created_at));

    return { success: true, data: userMeals };
  } catch (error) {
    console.error('Failed to fetch meals:', error);
    const errorMessage = toErrorMessage(error);
    return { success: false, error: errorMessage };
  }
}

/**
 * Get all public meals (shared by users)
 *
 * @param params - Query parameters (mealType filter, validated)
 * @returns Success response with public meals array or error message
 */
export async function getPublicMeals(params?: unknown) {
  try {
    // Validate query parameters (optional)
    const validatedParams = params
      ? validateInput(getUserMealsSchema, params)
      : { mealType: 'all' as const };

    // #217: a pending-deletion owner's public meals are listed only to that owner.
    const conditions = [
      eq(meals.is_public, true),
      ownerVisibleTo(meals.user_id, await getSessionUserId()),
    ];
    if (validatedParams.mealType && validatedParams.mealType !== 'all') {
      conditions.push(eq(meals.meal_type, validatedParams.mealType));
    }

    const publicMeals = await db
      .select()
      .from(meals)
      .where(and(...conditions))
      .orderBy(desc(meals.created_at))
      .limit(50); // Limit to 50 most recent public meals

    return { success: true, data: publicMeals };
  } catch (error) {
    console.error('Failed to fetch public meals:', error);
    const errorMessage = toErrorMessage(error);
    return { success: false, error: errorMessage };
  }
}

/**
 * Get a single meal with all its recipes
 *
 * @param id - Meal ID (validated as UUID)
 * @returns Success response with meal and recipes or error message
 */
export async function getMealById(id: unknown) {
  try {
    const userId = await getSessionUserId();

    // Validate ID
    const { id: validatedId } = validateInput(mealIdSchema, { id });

    // Build query conditions based on authentication status
    // - Authenticated users: Show their own meals OR public meals
    // - Unauthenticated users: Show only public meals
    // #217: plus, for anyone but the owner, the owner has no pending deletion.
    const whereConditions = and(
      userId
        ? and(eq(meals.id, validatedId), or(eq(meals.user_id, userId), eq(meals.is_public, true)))
        : and(eq(meals.id, validatedId), eq(meals.is_public, true)),
      ownerVisibleTo(meals.user_id, userId)
    );

    const [meal] = await db.select().from(meals).where(whereConditions);

    if (!meal) {
      return { success: false, error: 'Meal not found' };
    }

    // Get all recipes for this meal
    const mealRecipesList = await db
      .select({
        mealRecipe: mealRecipes,
        recipe: recipes,
      })
      .from(mealRecipes)
      .innerJoin(recipes, eq(mealRecipes.recipe_id, recipes.id))
      .where(
        and(
          eq(mealRecipes.meal_id, validatedId),
          // #41: a meal shows only recipes the viewer may read, whoever owns it.
          recipeVisibilityCondition(await getRecipeViewer())
        )
      )
      .orderBy(mealRecipes.display_order);

    const mealWithRecipes = {
      ...meal,
      recipes: mealRecipesList.map(({ mealRecipe, recipe }) => ({
        mealRecipe,
        recipe: toPublicRecipe(recipe),
      })),
    };

    return { success: true, data: mealWithRecipes };
  } catch (error) {
    console.error('Failed to fetch meal:', error);
    const errorMessage = toErrorMessage(error);
    return { success: false, error: errorMessage };
  }
}

/**
 * Get a single meal by slug with all its recipes
 *
 * @param slug - Meal slug (e.g., "thanksgiving-dinner-2024")
 * @returns Success response with meal and recipes or error message
 */
export async function getMealBySlug(slug: string) {
  try {
    const userId = await getSessionUserId();

    // Build query conditions based on authentication status
    // - Authenticated users: Show their own meals OR public meals
    // - Unauthenticated users: Show only public meals
    // #217: plus, for anyone but the owner, the owner has no pending deletion.
    // generateMetadata on /meals/[slug] reads through here, so the title is hidden too.
    const whereConditions = and(
      userId
        ? and(eq(meals.slug, slug), or(eq(meals.user_id, userId), eq(meals.is_public, true)))
        : and(eq(meals.slug, slug), eq(meals.is_public, true)),
      ownerVisibleTo(meals.user_id, userId)
    );

    const [meal] = await db.select().from(meals).where(whereConditions);

    if (!meal) {
      return { success: false, error: 'Meal not found' };
    }

    // Get all recipes for this meal
    const mealRecipesList = await db
      .select({
        mealRecipe: mealRecipes,
        recipe: recipes,
      })
      .from(mealRecipes)
      .innerJoin(recipes, eq(mealRecipes.recipe_id, recipes.id))
      .where(
        and(
          eq(mealRecipes.meal_id, meal.id),
          // #41: a meal shows only recipes the viewer may read, whoever owns it.
          recipeVisibilityCondition(await getRecipeViewer())
        )
      )
      .orderBy(mealRecipes.display_order);

    const mealWithRecipes = {
      ...meal,
      recipes: mealRecipesList.map(({ mealRecipe, recipe }) => ({
        mealRecipe,
        recipe: toPublicRecipe(recipe),
      })),
    };

    return { success: true, data: mealWithRecipes };
  } catch (error) {
    console.error('Failed to fetch meal by slug:', error);
    const errorMessage = toErrorMessage(error);
    return { success: false, error: errorMessage };
  }
}

/**
 * Add a recipe to a meal
 *
 * @param data - Meal recipe relationship data (validated against addRecipeToMealSchema)
 * @returns Success response with created relationship or error message
 */
export async function addRecipeToMeal(data: unknown) {
  try {
    const userId = await getSessionUserId();
    if (!userId) {
      // #253: typed so a v1 route answers an API-key-only caller with 401.
      return sessionRequiredRefusal();
    }

    // Validate input
    const validatedData = validateInput(addRecipeToMealSchema, data);

    // Verify the meal belongs to the user
    const [meal] = await db
      .select()
      .from(meals)
      .where(and(eq(meals.id, validatedData.meal_id), eq(meals.user_id, userId)));

    if (!meal) {
      return { success: false, error: 'Meal not found' };
    }

    // #41: a recipe the caller cannot see is answered as nonexistent.
    if (!(await findViewableRecipe(validatedData.recipe_id, await getRecipeViewer()))) {
      return { success: false, error: 'Recipe not found' };
    }

    // #218: one batch, the recipe lock first, so the insert's FK lock on the meal
    // is taken after the recipe, as the account purge orders them (no 40P01).
    // #225: the insert carries the pending-deletion guard in its own statement,
    // so a deletion requested after the reads above still refuses the write.
    const [, inserted] = await db.batch([
      lockRecipesForMealInsert([validatedData.recipe_id]),
      db.execute(insertUnlessPendingDeletionSql(mealRecipes, validatedData, userId)),
    ]);
    const guarded = guardedInsertResult(mealRecipes, inserted);
    if (!guarded.allowed) {
      return pendingDeletionRefusal('add recipes to meals');
    }
    const newMealRecipe = guarded.row;

    // Update meal times
    await updateMealTimes(validatedData.meal_id);

    revalidatePath('/meals');
    revalidatePath(`/meals/${validatedData.meal_id}`);
    return { success: true, data: newMealRecipe };
  } catch (error) {
    console.error('Failed to add recipe to meal:', error);
    const errorMessage = toErrorMessage(error);
    return { success: false, error: errorMessage };
  }
}

/**
 * Remove a recipe from a meal
 *
 * @param id - Meal recipe relationship ID (validated as UUID)
 * @param mealId - Optional meal ID; when given, the row must belong to this meal (#222)
 * @returns Success response or error message
 */
export async function removeRecipeFromMeal(id: unknown, mealId?: unknown) {
  try {
    const userId = await getSessionUserId();
    if (!userId) {
      // #253: typed so a v1 route answers an API-key-only caller with 401.
      return sessionRequiredRefusal();
    }

    // Validate ID
    const { id: validatedId } = validateInput(mealRecipeIdSchema, { id });
    // #222: a caller addressing meal A cannot remove a row of meal B.
    const inMeal =
      mealId === undefined
        ? undefined
        : eq(mealRecipes.meal_id, validateInput(mealIdSchema, { id: mealId }).id);

    // #222: the ownership check is part of the DELETE itself, so it is race-safe
    // without a transaction; another user's row answers like a missing one.
    const [mealRecipe] = await db
      .delete(mealRecipes)
      .where(and(eq(mealRecipes.id, validatedId), mealOwnedBy(userId), inMeal))
      .returning({ meal_id: mealRecipes.meal_id });

    if (!mealRecipe) {
      return { success: false, error: 'Recipe not found in meal' };
    }

    // Update meal times
    await updateMealTimes(mealRecipe.meal_id);

    revalidatePath('/meals');
    revalidatePath(`/meals/${mealRecipe.meal_id}`);
    return { success: true };
  } catch (error) {
    console.error('Failed to remove recipe from meal:', error);
    const errorMessage = toErrorMessage(error);
    return { success: false, error: errorMessage };
  }
}

/**
 * Update meal recipe (serving multiplier, display order, etc.)
 *
 * @param id - Meal recipe relationship ID (validated as UUID)
 * @param updates - Partial updates (validated against updateMealRecipeSchema)
 * @returns Success response with updated relationship or error message
 */
export async function updateMealRecipe(id: unknown, updates: unknown) {
  try {
    const userId = await getSessionUserId();
    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    // Validate ID
    const { id: validatedId } = validateInput(mealRecipeIdSchema, { id });

    // Validate updates
    const validatedUpdates = validateInput(updateMealRecipeSchema, updates);

    const [updatedMealRecipe] = await db
      .update(mealRecipes)
      .set(validatedUpdates)
      // #222: ownership is checked in the UPDATE itself; another user's row answers as not found.
      .where(and(eq(mealRecipes.id, validatedId), mealOwnedBy(userId)))
      .returning();

    if (!updatedMealRecipe) {
      return { success: false, error: 'Meal recipe not found' };
    }

    revalidatePath('/meals');
    revalidatePath(`/meals/${updatedMealRecipe.meal_id}`);
    return { success: true, data: updatedMealRecipe };
  } catch (error) {
    console.error('Failed to update meal recipe:', error);
    const errorMessage = toErrorMessage(error);
    return { success: false, error: errorMessage };
  }
}

/**
 * Generate a shopping list from a meal
 *
 * #225: any signed-in caller may use a meal `getMealById` lets them read (their
 * own, or a public one); the list is always the caller's.
 *
 * @param data - Object with mealId (validated as UUID)
 * @returns Success response with generated shopping list or error message
 */
export async function generateShoppingList(data: unknown) {
  try {
    const userId = await getSessionUserId();
    if (!userId) {
      // #253: typed so a v1 route answers an API-key-only caller with 401.
      return sessionRequiredRefusal();
    }

    // Validate input
    const { mealId } = validateInput(generateShoppingListSchema, data);

    // Get the meal with all recipes
    const mealResult = await getMealById(mealId);
    if (!mealResult.success || !mealResult.data) {
      return { success: false, error: 'Meal not found' };
    }

    const meal = mealResult.data;

    // Collect all ingredients from recipes with serving multipliers
    const lines = meal.recipes.flatMap(({ mealRecipe, recipe }) =>
      (JSON.parse(recipe.ingredients) as string[]).map((text) => ({
        text,
        recipeId: recipe.id,
        multiplier: parseFloat(mealRecipe.serving_multiplier || '1'),
      }))
    );
    const consolidatedItems = buildShoppingListItems(lines);

    // Filter out non-purchaseable ingredients
    const ingredientNames = consolidatedItems.map((item) => item.name.toLowerCase());

    // Query which items are non-purchaseable.
    // #225: with no items (no recipes, or none the caller may read) the query is
    // skipped; an empty `IN ()` is invalid SQL.
    const nonPurchaseableIngredients =
      ingredientNames.length === 0
        ? []
        : await db
            .select({ name: ingredients.name })
            .from(ingredients)
            .where(
              and(
                sql`LOWER(${ingredients.name}) IN (${sql.join(
                  ingredientNames.map((n) => sql`${n}`),
                  sql`, `
                )})`,
                eq(ingredients.is_purchaseable, false)
              )
            );

    // Filter out non-purchaseable items
    const purchaseableItems = consolidatedItems.filter(
      (item) =>
        !nonPurchaseableIngredients.some((ni) => ni.name.toLowerCase() === item.name.toLowerCase())
    );

    const usage = await reserveMemberUsage('shopping-list', userId);
    if (usage.refusal) return usage.refusal;

    // #225: a new list owned by the caller (never the meal owner), refused in the
    // insert statement itself for an account pending deletion, as #217.
    const guarded = await insertUnlessPendingDeletion(
      shoppingLists,
      {
        user_id: userId,
        meal_id: mealId,
        name: `${meal.name} - Shopping List`,
        items: JSON.stringify(purchaseableItems),
        status: 'draft',
      },
      userId
    );
    if (!guarded.allowed) {
      await usage.release();
      return pendingDeletionRefusal('generate shopping lists');
    }
    const newShoppingList = guarded.row;

    revalidatePath('/shopping-lists');
    revalidatePath('/meals');
    revalidatePath(`/meals/${mealId}`);
    return { success: true, data: newShoppingList };
  } catch (error) {
    console.error('Failed to generate shopping list:', error);
    const errorMessage = toErrorMessage(error);
    return { success: false, error: errorMessage };
  }
}

/**
 * Get shopping list by ID
 *
 * @param id - Shopping list ID (validated as UUID)
 * @returns Success response with shopping list or error message
 */
export async function getShoppingListById(id: unknown) {
  try {
    const userId = await getSessionUserId();
    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    // Validate ID
    const { id: validatedId } = validateInput(shoppingListIdSchema, { id });

    const [shoppingList] = await db
      .select()
      .from(shoppingLists)
      .where(and(eq(shoppingLists.id, validatedId), eq(shoppingLists.user_id, userId)));

    if (!shoppingList) {
      return { success: false, error: 'Shopping list not found' };
    }

    return { success: true, data: shoppingList };
  } catch (error) {
    console.error('Failed to fetch shopping list:', error);
    const errorMessage = toErrorMessage(error);
    return { success: false, error: errorMessage };
  }
}

/**
 * Update shopping list items
 *
 * @param id - Shopping list ID (validated as UUID)
 * @param updates - Partial shopping list updates (validated against updateShoppingListSchema)
 * @returns Success response with updated shopping list or error message
 */
export async function updateShoppingList(id: unknown, updates: unknown) {
  try {
    const userId = await getSessionUserId();
    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    // Validate ID
    const { id: validatedId } = validateInput(shoppingListIdSchema, { id });

    // Validate updates
    const validatedUpdates = validateInput(updateShoppingListSchema, updates);

    const [updatedList] = await db
      .update(shoppingLists)
      .set({
        ...validatedUpdates,
        updated_at: new Date(),
      })
      .where(
        and(
          eq(shoppingLists.id, validatedId),
          eq(shoppingLists.user_id, userId),
          userNotSuspended(userId) // #22
        )
      )
      .returning();

    if (!updatedList) {
      return { success: false, error: 'Shopping list not found' };
    }

    revalidatePath('/meals');
    revalidatePath('/shopping-lists');
    revalidatePath(`/shopping-lists/${validatedId}`);
    return { success: true, data: updatedList };
  } catch (error) {
    console.error('Failed to update shopping list:', error);
    const errorMessage = toErrorMessage(error);
    return { success: false, error: errorMessage };
  }
}

/**
 * Get meal templates
 *
 * @param params - Query parameters (mealType filter, validated)
 * @returns Success response with templates array or error message
 */
export async function getMealTemplates(params?: unknown) {
  try {
    // Validate query parameters (optional)
    const validatedParams = params
      ? validateInput(getMealTemplatesSchema, params)
      : { mealType: 'all' as const };

    const conditions = [];
    if (validatedParams.mealType && validatedParams.mealType !== 'all') {
      conditions.push(eq(mealTemplates.meal_type, validatedParams.mealType));
    }

    const templates = await db
      .select()
      .from(mealTemplates)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(mealTemplates.times_used));

    return { success: true, data: templates };
  } catch (error) {
    console.error('Failed to fetch meal templates:', error);
    const errorMessage = toErrorMessage(error);
    return { success: false, error: errorMessage };
  }
}

/**
 * Create a meal from a template
 *
 * @param data - Object with templateId and mealName (validated)
 * @returns Success response with created meal or error message
 */
export async function createMealFromTemplate(data: unknown) {
  try {
    const userId = await getSessionUserId();
    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    // Validate input
    const { templateId, mealName } = validateInput(createMealFromTemplateSchema, data);

    const [template] = await db
      .select()
      .from(mealTemplates)
      .where(eq(mealTemplates.id, templateId));

    if (!template) {
      return { success: false, error: 'Template not found' };
    }

    // #217: refused in the insert statement itself for an account pending deletion;
    // the template counter below moves only after the guard allowed the insert.
    const guarded = await insertUnlessPendingDeletion(
      meals,
      {
        user_id: userId,
        name: mealName || template.name,
        description: template.description,
        meal_type: template.meal_type,
        serves: template.default_serves,
      },
      userId
    );
    if (!guarded.allowed) {
      return pendingDeletionRefusal('create meals');
    }
    const newMeal = guarded.row;

    // Increment template usage
    await db
      .update(mealTemplates)
      .set({
        times_used: (template.times_used || 0) + 1,
      })
      .where(eq(mealTemplates.id, templateId));

    revalidatePath('/meals');
    return { success: true, data: newMeal };
  } catch (error) {
    console.error('Failed to create meal from template:', error);
    const errorMessage = toErrorMessage(error);
    return { success: false, error: errorMessage };
  }
}

// Helper functions

/**
 * #222: `meal_recipes.meal_id IN (SELECT id FROM meals WHERE user_id = $userId)`.
 * Used inside a write's WHERE so ownership and the write are one statement.
 */
function mealOwnedBy(userId: string) {
  return inArray(
    mealRecipes.meal_id,
    db.select({ id: meals.id }).from(meals).where(eq(meals.user_id, userId))
  );
}

/**
 * Update meal's total prep and cook times based on recipes
 */
async function updateMealTimes(mealId: string) {
  const mealRecipesList = await db
    .select({
      recipe: recipes,
    })
    .from(mealRecipes)
    .innerJoin(recipes, eq(mealRecipes.recipe_id, recipes.id))
    .where(eq(mealRecipes.meal_id, mealId));

  const totalPrepTime = mealRecipesList.reduce(
    (sum, { recipe }) => sum + (recipe.prep_time || 0),
    0
  );
  const totalCookTime = mealRecipesList.reduce(
    (sum, { recipe }) => sum + (recipe.cook_time || 0),
    0
  );

  await db
    .update(meals)
    .set({
      total_prep_time: totalPrepTime,
      total_cook_time: totalCookTime,
      updated_at: new Date(),
    })
    .where(eq(meals.id, mealId));
}

/** `ShoppingListItemSchema` accepts no other quantity; "1/0" parses to Infinity. */
function validQuantity(quantity: number): number {
  return Number.isFinite(quantity) && quantity >= 0 ? quantity : 0;
}

/**
 * Why: one item that `ShoppingListItemSchema` rejects makes a saved list unreadable.
 * What: the merged items for both list generators. A line without an ingredient
 * name, such as "(for the sauce)", keeps its text as its own item: an empty name
 * matches every other name when merged. Blank lines are dropped.
 * Test: `src/app/actions/__tests__/shopping-list-page.test.ts`
 */
function buildShoppingListItems(
  lines: Array<{ text: string; recipeId: string; multiplier: number }>
): ShoppingListItem[] {
  const named: ShoppingListItem[] = [];
  const unnamed: ShoppingListItem[] = [];

  for (const { text, recipeId, multiplier } of lines) {
    const parsed = parseIngredientString(text);
    // The two names that `consolidateShoppingListItems` shows and compares.
    if (parsed && normalizeIngredientName(normalizeForShopping(parsed.name))) {
      named.push({
        name: parsed.name,
        // Checked before merging too, so "1/0 cup milk" does not undo "2 cups milk".
        quantity: validQuantity(parsed.quantity * multiplier),
        unit: parsed.unit,
        category: categorizeIngredient(parsed.name),
        checked: false,
        from_recipes: [recipeId],
      });
    } else if (text.trim()) {
      unnamed.push({
        name: text.trim(),
        quantity: 0,
        unit: '',
        category: 'other',
        checked: false,
        from_recipes: [recipeId],
      });
    }
  }

  return [...consolidateShoppingListItems(named), ...unnamed].map((item) => ({
    ...item,
    quantity: validQuantity(item.quantity),
  }));
}

/**
 * Categorize ingredient for shopping list
 */
function categorizeIngredient(ingredientName: string): string {
  const name = ingredientName.toLowerCase();

  // Proteins
  if (
    name.includes('chicken') ||
    name.includes('beef') ||
    name.includes('pork') ||
    name.includes('fish') ||
    name.includes('turkey') ||
    name.includes('lamb') ||
    name.includes('egg')
  ) {
    return 'proteins';
  }

  // Dairy
  if (
    name.includes('milk') ||
    name.includes('cheese') ||
    name.includes('butter') ||
    name.includes('cream') ||
    name.includes('yogurt')
  ) {
    return 'dairy';
  }

  // Vegetables
  if (
    name.includes('tomato') ||
    name.includes('onion') ||
    name.includes('garlic') ||
    name.includes('pepper') ||
    name.includes('carrot') ||
    name.includes('lettuce') ||
    name.includes('spinach') ||
    name.includes('broccoli') ||
    name.includes('celery')
  ) {
    return 'vegetables';
  }

  // Fruits
  if (
    name.includes('apple') ||
    name.includes('banana') ||
    name.includes('orange') ||
    name.includes('lemon') ||
    name.includes('lime') ||
    name.includes('berry')
  ) {
    return 'fruits';
  }

  // Grains
  if (
    name.includes('flour') ||
    name.includes('rice') ||
    name.includes('pasta') ||
    name.includes('bread') ||
    name.includes('oat')
  ) {
    return 'grains';
  }

  // Spices
  if (
    name.includes('salt') ||
    name.includes('pepper') ||
    name.includes('spice') ||
    name.includes('herb') ||
    name.includes('oregano') ||
    name.includes('basil') ||
    name.includes('thyme')
  ) {
    return 'spices';
  }

  // Condiments
  if (
    name.includes('oil') ||
    name.includes('vinegar') ||
    name.includes('sauce') ||
    name.includes('ketchup') ||
    name.includes('mustard')
  ) {
    return 'condiments';
  }

  return 'other';
}

/**
 * Get AI-powered recipe recommendations based on a main dish
 * Analyzes cuisine, cooking method, flavor profile, and suggests matching sides/appetizers
 *
 * @param mainRecipeId - ID of the main dish recipe
 * @returns Success response with recommendations or error message
 */
export async function getRecipeRecommendations(mainRecipeId: string) {
  try {
    // See #13: paid OpenRouter call; meal planning is a signed-in feature.
    const viewer = await getRecipeViewer();
    if (!viewer.userId) {
      return { success: false, error: 'Authentication required' };
    }

    // Get the main recipe
    const [mainRecipe] = await db
      .select(recipeWithOwnerState)
      .from(recipes)
      .where(eq(recipes.id, mainRecipeId));

    // #32: the AI sees the recipe's content; a recipe the caller may not read answers as nonexistent.
    if (!mainRecipe || !canViewRecipe(mainRecipe, viewer)) {
      return { success: false, error: 'Main recipe not found' };
    }

    // Per-user limit before the paid LLM call; fails closed when the limiter is down.
    const refusal = await rateLimitRefusal('meal-recommendations', viewer.userId, 'recommendation');
    if (refusal) return refusal;

    // Import AI recommendation logic
    const { generateMealRecommendations } = await import('@/lib/ai/meal-recommendations');

    // Generate recommendations using AI
    const recommendations = await generateMealRecommendations(mainRecipe);

    return { success: true, data: recommendations };
  } catch (error) {
    console.error('Failed to generate recommendations:', error);
    const blocked = paidCallRefusal(error); // #57: typed cost-ceiling code
    if (blocked) return blocked;
    const errorMessage = toErrorMessage(error);
    return { success: false, error: errorMessage };
  }
}

/**
 * Generate a shopping list from a collection of recipes
 *
 * @param data - Object with collectionId
 * @returns Success response with generated shopping list or error message
 */
export async function generateShoppingListFromCollection(data: unknown) {
  try {
    const userId = await getSessionUserId();
    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    // Validate input - expecting { collectionId: string }
    const validated = generateShoppingListSchema.parse(data);
    const collectionId = validated.mealId; // Reuse the same schema, treating collectionId as mealId

    // Get the collection with all recipes
    const { getCollectionById } = await import('./collections');
    const collection = await getCollectionById(collectionId);

    if (!collection) {
      return { success: false, error: 'Collection not found' };
    }

    // Check if user has access
    if (!collection.is_public && collection.user_id !== userId) {
      return { success: false, error: 'Unauthorized' };
    }

    // Collect all ingredients from all recipes in collection
    const lines = collection.recipes.flatMap((recipe) =>
      (JSON.parse(recipe.ingredients) as string[]).map((text) => ({
        text,
        recipeId: recipe.id,
        multiplier: 1,
      }))
    );
    const consolidatedItems = buildShoppingListItems(lines);

    // Filter out non-purchaseable ingredients
    const ingredientNames = consolidatedItems.map((item) => item.name.toLowerCase());

    // Query which items are non-purchaseable.
    // #225: with no items (no recipes, or none the caller may read) the query is
    // skipped; an empty `IN ()` is invalid SQL.
    const nonPurchaseableIngredients =
      ingredientNames.length === 0
        ? []
        : await db
            .select({ name: ingredients.name })
            .from(ingredients)
            .where(
              and(
                sql`LOWER(${ingredients.name}) IN (${sql.join(
                  ingredientNames.map((n) => sql`${n}`),
                  sql`, `
                )})`,
                eq(ingredients.is_purchaseable, false)
              )
            );

    // Filter out non-purchaseable items
    const purchaseableItems = consolidatedItems.filter(
      (item) =>
        !nonPurchaseableIngredients.some((ni) => ni.name.toLowerCase() === item.name.toLowerCase())
    );

    const usage = await reserveMemberUsage('shopping-list', userId);
    if (usage.refusal) return usage.refusal;

    // Refused in the insert statement itself for a suspended account (#22) or one
    // pending deletion, as `generateShoppingList`.
    const guarded = await insertUnlessPendingDeletion(
      shoppingLists,
      {
        user_id: userId,
        meal_id: null, // No associated meal for collection-based shopping lists
        name: `${collection.name} - Shopping List`,
        items: JSON.stringify(purchaseableItems),
        status: 'draft',
      },
      userId
    );
    if (!guarded.allowed) {
      await usage.release();
      return pendingDeletionRefusal('generate shopping lists');
    }
    const newShoppingList = guarded.row;

    revalidatePath('/shopping-lists');
    revalidatePath('/collections');
    revalidatePath(`/collections/${collection.user_id}/${collection.slug}`);
    return { success: true, data: newShoppingList };
  } catch (error) {
    console.error('Failed to generate shopping list from collection:', error);
    const errorMessage = toErrorMessage(error);
    return { success: false, error: errorMessage };
  }
}
