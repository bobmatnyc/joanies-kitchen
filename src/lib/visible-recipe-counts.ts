import { and, count, eq, inArray } from 'drizzle-orm';
import { db } from '@/lib/db';
import { chefRecipes } from '@/lib/db/chef-schema';
import { recipes } from '@/lib/db/schema';
import { collectionRecipes } from '@/lib/db/user-discovery-schema';
import { type RecipeViewer, recipeVisibilityCondition } from '@/lib/recipe-visibility';

/**
 * Why: the stored `recipe_count` of a chef or collection counts every link. A
 * response must count only the recipes its reader may see.
 * What: returns the rows with `recipe_count` set to that number. One grouped
 * query for all rows, on the link table's index.
 * Test: `src/app/actions/__tests__/recipe-visibility-paths.test.ts`
 */
type Counted = { id: string; recipe_count: number | null };

function applyCounts<T extends Counted>(rows: T[], counts: { id: string; n: number }[]): T[] {
  const byId = new Map(counts.map((c) => [c.id, Number(c.n)]));
  return rows.map((row) => ({ ...row, recipe_count: byId.get(row.id) ?? 0 }));
}

export async function withVisibleCollectionCounts<T extends Counted>(
  rows: T[],
  viewer: RecipeViewer
): Promise<T[]> {
  if (rows.length === 0) return rows;
  const ids = rows.map((row) => row.id);
  const counts = await db
    .select({ id: collectionRecipes.collection_id, n: count(recipes.id) })
    .from(collectionRecipes)
    .innerJoin(recipes, eq(collectionRecipes.recipe_id, recipes.id))
    .where(and(inArray(collectionRecipes.collection_id, ids), recipeVisibilityCondition(viewer)))
    .groupBy(collectionRecipes.collection_id);
  return applyCounts(rows, counts);
}

export async function withVisibleChefCounts<T extends Counted>(
  rows: T[],
  viewer: RecipeViewer
): Promise<T[]> {
  if (rows.length === 0) return rows;
  const ids = rows.map((row) => row.id);
  const counts = await db
    .select({ id: chefRecipes.chef_id, n: count(recipes.id) })
    .from(chefRecipes)
    .innerJoin(recipes, eq(chefRecipes.recipe_id, recipes.id))
    .where(and(inArray(chefRecipes.chef_id, ids), recipeVisibilityCondition(viewer)))
    .groupBy(chefRecipes.chef_id);
  return applyCounts(rows, counts);
}
