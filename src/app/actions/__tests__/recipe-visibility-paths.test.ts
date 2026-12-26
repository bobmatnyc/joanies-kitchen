// @vitest-environment node
/**
 * One recipe in each review state, read through one path of every group: lists,
 * search, direct link, counts, chef, collection, comments, export, sitemap and
 * the review queue. Every path answers with the shared rule.
 */
import type { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const OWNER = 'user_owner';
const ADMIN = 'user_admin';
const SHOWN = 'shown';
const PENDING = 'waiting';
const ING = '77777777-7777-4777-8777-777777777777';
const CHEF = '66666666-6666-4666-8666-666666666666';
const COLLECTION = '55555555-5555-4555-8555-555555555555';

const state = vi.hoisted(() => ({ db: undefined as unknown, userId: null as string | null }));

vi.mock('@/lib/session-user', () => ({
  getSessionUserId: async () => state.userId,
  getSessionUser: async () => (state.userId ? { id: state.userId } : null),
}));
vi.mock('@/lib/auth-users', () => ({
  getUserAdminFlag: async (userId: string) => userId === ADMIN,
}));
vi.mock('@/lib/db', () => ({
  get db() {
    return state.db;
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

import { revalidatePath } from 'next/cache';
import { getFavoriteCount } from '@/app/actions/favorites';
import { searchRecipesByIngredients } from '@/app/actions/ingredient-search';
import { getModerationStats, getRecipesByStatus, rejectRecipe } from '@/app/actions/moderation';
import { exportRecipeAsMarkdown } from '@/app/actions/recipe-export';
import {
  getRecipe,
  getRecipeBySlug,
  getRecipesPaginated,
  getTotalRecipeCount,
  searchRecipes,
  toggleRecipeVisibility,
} from '@/app/actions/recipes';
import {
  addRecipeComment,
  getRecipeCommentCount,
  getRecipeComments,
  getRecipeForkCount,
} from '@/app/actions/social';
import { GET } from '@/app/api/recipes/paginated/route';
import sitemap from '@/app/sitemap';
import { searchCaches } from '@/lib/cache';
import { users } from '@/lib/db/auth-schema';
import { chefRecipes, chefs } from '@/lib/db/chef-schema';
import { ingredients, recipeIngredients } from '@/lib/db/ingredients-schema';
import * as schema from '@/lib/db/schema';
import {
  collectionRecipes,
  collections,
  favorites,
  userProfiles,
} from '@/lib/db/user-discovery-schema';
import { chefService } from '@/lib/services/chef-service';
import { collectionService } from '@/lib/services/collection-service';
import { createVisibilityDb } from './recipe-visibility-db';

const tables = {
  users,
  chefs,
  chefRecipes,
  ingredients,
  recipeIngredients,
  collections,
  collectionRecipes,
  favorites,
  userProfiles,
};

let client: PGlite;
const db = () => state.db as typeof import('@/lib/db').db;

const row = (id: string, moderation_status: 'approved' | 'pending') => ({
  id,
  slug: id,
  user_id: OWNER,
  name: `Soup ${id}`,
  ingredients: '["salt"]',
  instructions: '["Boil"]',
  is_public: true,
  is_system_recipe: true,
  moderation_status,
});

beforeAll(async () => {
  const made = await createVisibilityDb(
    [
      schema.recipes,
      schema.recipeComments,
      schema.recipeForks,
      users,
      chefs,
      chefRecipes,
      ingredients,
      recipeIngredients,
      collections,
      collectionRecipes,
      favorites,
      userProfiles,
    ],
    { ...schema, ...tables },
    { constraints: true }
  );
  client = made.client;
  state.db = made.db;
});
afterAll(async () => client?.close());

beforeEach(async () => {
  vi.clearAllMocks();
  state.userId = null;
  for (const cache of Object.values(searchCaches)) cache.clear();
  for (const t of ['recipes', 'recipe_comments', 'recipe_forks', 'chefs', 'chef_recipes']) {
    await client.exec(`DELETE FROM "${t}";`);
  }
  for (const t of ['ingredients', 'recipe_ingredients', 'collections', 'collection_recipes']) {
    await client.exec(`DELETE FROM "${t}";`);
  }
  await client.exec('DELETE FROM "favorites"; DELETE FROM "users";');
  await client.exec(`INSERT INTO "users" (id, email) VALUES ('${OWNER}', 'owner@example.com')`);
  await db()
    .insert(schema.recipes)
    .values([row(SHOWN, 'approved'), row(PENDING, 'pending')]);
  await db()
    .insert(ingredients)
    .values({
      id: ING,
      name: 'salt',
      display_name: 'Salt',
      slug: 'salt',
      category: 'other',
    } as never);
  await db().insert(chefs).values({ id: CHEF, slug: 'ada', name: 'Ada', recipe_count: 2 });
  await db().insert(collections).values({
    id: COLLECTION,
    user_id: OWNER,
    name: 'Soups',
    slug: 'soups',
    is_public: true,
    recipe_count: 2,
  });
  for (const [i, recipe_id] of [SHOWN, PENDING].entries()) {
    await db()
      .insert(recipeIngredients)
      .values({ recipe_id, ingredient_id: ING, position: i } as never);
    await db().insert(chefRecipes).values({ chef_id: CHEF, recipe_id });
    await db().insert(collectionRecipes).values({ collection_id: COLLECTION, recipe_id });
    await db().insert(favorites).values({ user_id: OWNER, recipe_id });
    await db()
      .insert(schema.recipeComments)
      .values({ recipe_id, user_id: OWNER, content: `note on ${recipe_id}` });
    await db()
      .insert(schema.recipeForks)
      .values({ recipe_id: `fork-${i}`, original_recipe_id: recipe_id, user_id: OWNER });
  }
});

const ids = (rows: { id: string }[] | undefined) => (rows ?? []).map((r) => r.id).sort();

describe('the public', () => {
  it('lists and counts approved recipes only', async () => {
    const page = await getRecipesPaginated({ limit: 10 });
    expect(ids(page.data?.recipes)).toEqual([SHOWN]);
    expect(page.data?.pagination.total).toBe(1);
    expect(await getTotalRecipeCount()).toBe(1);
  });

  it('finds approved recipes only', async () => {
    expect(ids((await searchRecipes('Soup')).data)).toEqual([SHOWN]);
    const byIngredient = await searchRecipesByIngredients(['salt'], { matchMode: 'any' });
    expect(ids(byIngredient.recipes)).toEqual([SHOWN]);
    expect(byIngredient.totalCount).toBe(1);
  });

  it('gets the not-found answer for a direct link to a waiting recipe', async () => {
    expect(await getRecipe(PENDING)).toEqual(await getRecipe('no-such-recipe'));
    expect(await getRecipeBySlug(PENDING)).toEqual(await getRecipeBySlug('no-such-recipe'));
    expect((await getRecipe(SHOWN)).success).toBe(true);
    await expect(exportRecipeAsMarkdown(PENDING)).rejects.toThrow(/not found/i);
  });

  it('sees counts without waiting recipes on chefs and collections', async () => {
    expect((await chefService.findBySlug('ada'))?.recipe_count).toBe(1);
    expect((await collectionService.findReadableById(COLLECTION, null))?.recipe_count).toBe(1);
    expect(ids(await collectionService.getRecipes(COLLECTION))).toEqual([SHOWN]);
  });

  it('reaches no comments, forks or favorite counts of a waiting recipe', async () => {
    expect((await getRecipeComments(PENDING)).data).toEqual([]);
    expect((await getRecipeCommentCount(PENDING)).data).toBe(0);
    expect((await getRecipeForkCount(PENDING)).data).toBe(0);
    expect(await getFavoriteCount(PENDING)).toBe(0);
    expect((await getRecipeCommentCount(SHOWN)).data).toBe(1);
    expect((await getRecipeForkCount(SHOWN)).data).toBe(1);
    expect(await getFavoriteCount(SHOWN)).toBe(1);

    state.userId = 'someone-else';
    expect((await addRecipeComment(PENDING, 'hello')).success).toBe(false);
  });

  it('gets a sitemap with approved recipes only', async () => {
    const urls = (await sitemap()).map((entry) => entry.url).filter((u) => u.includes('/recipes/'));
    expect(urls.some((u) => u.endsWith(`/${SHOWN}`))).toBe(true);
    expect(urls.some((u) => u.endsWith(`/${PENDING}`))).toBe(false);
  });
});

describe('a status change', () => {
  it('applies to a cached search at the next request', async () => {
    const search = () => searchRecipesByIngredients(['salt'], { matchMode: 'any' });
    expect(ids((await search()).recipes)).toEqual([SHOWN]);

    // Written by another process: this process keeps its cache entry.
    await db()
      .update(schema.recipes)
      .set({ moderation_status: 'flagged' })
      .where(eq(schema.recipes.id, SHOWN));

    const after = await search();
    expect(after.recipes).toEqual([]);
    expect(after.totalCount).toBe(0);
  });

  it('refreshes the list pages', async () => {
    state.userId = ADMIN;
    expect((await rejectRecipe(SHOWN, 'Not a recipe')).success).toBe(true);
    const paths = vi.mocked(revalidatePath).mock.calls.map(([p]) => p);
    expect(paths).toEqual(
      expect.arrayContaining(['/recipes/top-50', '/sitemap.xml', `/recipes/${SHOWN}`])
    );
    state.userId = null;
    expect(await getTotalRecipeCount()).toBe(0);
  });
});

describe('the shared cache of the paginated list', () => {
  const cacheControl = async (query: string) => {
    const response = await GET(new NextRequest(`http://localhost/api/recipes/paginated?${query}`));
    const body = (await response.json()) as { recipes: { id: string }[] };
    return { ids: ids(body.recipes), header: response.headers.get('Cache-Control') };
  };

  it("does not store an owner's page of public rows when a waiting recipe is on a later page", async () => {
    await db()
      .update(schema.recipes)
      .set({ system_rating: '5.0' })
      .where(eq(schema.recipes.id, SHOWN));
    await db()
      .update(schema.recipes)
      .set({ system_rating: '1.0' })
      .where(eq(schema.recipes.id, PENDING));
    state.userId = OWNER;
    expect(await cacheControl('limit=1')).toEqual({ ids: [SHOWN], header: 'private, no-store' });
    state.userId = null;
    expect((await cacheControl('limit=1')).header).toMatch(/^public/);
  });

  it("does not store an admin's empty page", async () => {
    state.userId = ADMIN;
    expect(await cacheControl('page=9')).toEqual({ ids: [], header: 'private, no-store' });
  });
});

describe('the owner and the review queue', () => {
  it('a private recipe enters the queue when its owner makes it public', async () => {
    await db()
      .update(schema.recipes)
      .set({ is_public: false, is_system_recipe: false })
      .where(eq(schema.recipes.id, PENDING));
    const queue = async () => {
      state.userId = ADMIN;
      return {
        waiting: ids((await getRecipesByStatus('pending')).data),
        count: (await getModerationStats()).data?.totalPending,
      };
    };
    expect(await queue()).toEqual({ waiting: [], count: 0 });

    state.userId = OWNER;
    expect((await toggleRecipeVisibility(PENDING)).success).toBe(true);
    expect(await queue()).toEqual({ waiting: [PENDING], count: 1 });
    state.userId = null;
    expect((await getRecipe(PENDING)).success).toBe(false);
  });

  it('the owner opens a waiting recipe and lists show its state', async () => {
    state.userId = OWNER;
    expect((await getRecipe(PENDING)).success).toBe(true);
    const page = await getRecipesPaginated({ limit: 10 });
    const waiting = page.data?.recipes.find((r) => r.id === PENDING);
    expect(waiting?.review_status).toBe('pending');
    expect(page.data?.recipes.find((r) => r.id === SHOWN)).not.toHaveProperty('review_status');
  });

  it('an admin sees what waits and how many', async () => {
    state.userId = ADMIN;
    expect((await getRecipe(PENDING)).success).toBe(true);
    expect(ids((await getRecipesByStatus('pending')).data)).toEqual([PENDING]);
    expect((await getModerationStats()).data?.totalPending).toBe(1);
  });
});
