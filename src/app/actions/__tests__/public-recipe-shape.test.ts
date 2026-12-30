// @vitest-environment node
/**
 * Search and list responses return the public recipe shape, whatever columns the
 * `recipes` table has, and never more than the stated number of results.
 */

import { like } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const OWNER = 'user_owner';
const OTHER = 'user_other';
const ADMIN = 'user_admin';
const ING = '77777777-7777-4777-8777-777777777777';
const COLLECTION = '11111111-1111-4111-8111-111111111111';
const CHEF = '22222222-2222-4222-8222-222222222222';
const TOOL = '33333333-3333-4333-8333-333333333333';
const RECIPE_COUNT = 60;
const recipeId = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const FIRST = recipeId(0);
const FORK = recipeId(1);
const PRIVATE = recipeId(999);

// Stands for a column added to `recipes` after the public list was written. Added
// before any import, because `recipeWithOwnerState` copies the columns at import.
await vi.hoisted(async () => {
  const { getTableColumns } = await import('drizzle-orm');
  const { pgTable, text } = await import('drizzle-orm/pg-core');
  const { recipes } = await import('@/lib/db/schema');
  const { future_column } = getTableColumns(
    pgTable('recipes', { future_column: text('future_column') })
  );
  Object.assign(getTableColumns(recipes), { future_column });
});

const state = vi.hoisted(() => ({ db: undefined as unknown, userId: null as string | null }));

vi.mock('@/lib/session-user', () => ({
  getSessionUserId: async () => state.userId,
  getSessionUser: async () => (state.userId ? { id: state.userId } : null),
}));
vi.mock('@/lib/auth-users', () => ({
  getUserAdminFlag: async (userId: string) => userId === 'user_admin',
}));
vi.mock('@/lib/db', () => ({
  get db() {
    return state.db;
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('@/lib/rate-limit', () => ({ enforceRateLimit: async () => ({ allowed: true }) }));
vi.mock('@/lib/api-auth/middleware', () => ({
  authenticateRequest: async () => ({
    authenticated: true,
    userId: 'user_api',
    authType: 'session',
    scopes: ['*'],
  }),
  authHasAllScopes: () => true,
  authHasAnyScope: () => true,
}));
vi.mock('@/lib/ai/embeddings', () => ({
  generateQueryEmbedding: async () => [0.1, 0.2],
  generateRecipeEmbedding: vi.fn(),
}));
vi.mock('@/lib/db/embeddings', () => ({
  findSimilarRecipes: vi.fn(async () => []),
  getRecipeEmbedding: async () => ({ embedding: [0.1, 0.2] }),
}));

import { searchRecipesByIngredients } from '@/app/actions/ingredient-search';
import { getRecipesUsingIngredient } from '@/app/actions/ingredients';
import { getOriginalRecipe, getRecipeForks } from '@/app/actions/recipe-cloning';
import * as recipeActions from '@/app/actions/recipes';
import {
  findSimilarToRecipe,
  hybridSearchRecipes,
  semanticSearchRecipes,
} from '@/app/actions/semantic-search';
import { getToolBySlug } from '@/app/actions/tools';
import * as profileActions from '@/app/actions/user-profiles';
import { GET as paginatedGET } from '@/app/api/recipes/paginated/route';
import { GET, POST } from '@/app/api/search/semantic/route';
import { GET as v1RecipesGET } from '@/app/api/v1/recipes/route';
import { generateSemanticSearchKey, searchCaches } from '@/lib/cache';
import { chefRecipes } from '@/lib/db/chef-schema';
import { findSimilarRecipes } from '@/lib/db/embeddings';
import { ingredients, recipeIngredients } from '@/lib/db/ingredients-schema';
import * as schema from '@/lib/db/schema';
import { collectionRecipes, favorites, userProfiles } from '@/lib/db/user-discovery-schema';
import { recipeWithOwnerState } from '@/lib/recipe-public';
import { buildRecipeJsonLd } from '@/lib/recipes/recipe-json-ld';
import { chefService } from '@/lib/services/chef-service';
import { collectionService } from '@/lib/services/collection-service';
import { ingredientService } from '@/lib/services/ingredient-service';
import { socialService } from '@/lib/services/social-service';
import { parseRecipe } from '@/lib/utils/recipe-utils';
import { createVisibilityDb } from './recipe-visibility-db';

// Written out here, not imported, so a change to the list is a change to this test too.
const PUBLIC_FIELDS = [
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
  'is_ai_generated',
  'is_public',
  'is_system_recipe',
  'source',
  'created_at',
  'updated_at',
  'system_rating',
  'avg_user_rating',
  'total_user_ratings',
  'like_count',
  'fork_count',
  'collection_count',
  'resourcefulness_score',
  'waste_reduction_tags',
  'scrap_utilization_notes',
  'environmental_notes',
  'nutrition_info',
  'license',
  'video_url',
];
const SCORE_FIELDS = [
  'similarity',
  'rankingScore',
  'scoreComponents',
  'matchedIngredients',
  'totalIngredients',
  'matchPercentage',
];

const INTERNAL = 'internal-only-value';

function row(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    slug: `recipe-${id.slice(-3)}`,
    user_id: OWNER,
    name: `Tomato soup ${id.slice(-3)}`,
    description: 'A soup',
    ingredients: '["tomato"]',
    instructions: '["Simmer"]',
    tags: '["main"]',
    cuisine: 'Italian',
    image_url: 'https://img.test/a.jpg',
    is_public: true,
    is_system_recipe: true,
    system_rating: '4.5',
    resourcefulness_score: 5,
    nutrition_info: '{"calories":"210 kcal"}',
    license: 'CC_BY' as const,
    video_url: 'https://video.test/a',
    moderation_status: 'approved' as const,
    moderation_notes: INTERNAL,
    moderated_by: INTERNAL,
    submission_notes: INTERNAL,
    qa_notes: INTERNAL,
    qa_issues_found: INTERNAL,
    system_rating_reason: INTERNAL,
    search_query: INTERNAL,
    last_cleaned_model: INTERNAL,
    future_column: INTERNAL,
    created_at: new Date('2026-01-01T00:00:00Z'),
    updated_at: new Date('2026-01-01T00:00:00Z'),
    ...over,
  };
}

const ids = Array.from({ length: RECIPE_COUNT }, (_, n) => recipeId(n));

beforeAll(async () => {
  const tables = [
    schema.recipes,
    ingredients,
    recipeIngredients,
    schema.tools,
    schema.recipeTools,
    chefRecipes,
    collectionRecipes,
    favorites,
    userProfiles,
  ];
  const made = await createVisibilityDb(tables, { ...schema, ingredients, recipeIngredients });
  state.db = made.db;
  const db = made.db as any;
  await db
    .insert(schema.recipes)
    .values([
      ...ids.map((id) => row(id, id === FORK ? { source: `Forked from recipe ID: ${FIRST}` } : {})),
      row(PRIVATE, { is_public: false, is_system_recipe: false }),
    ]);
  await db
    .insert(ingredients)
    .values({ id: ING, name: 'tomato', display_name: 'Tomato', slug: 'tomato' });
  await db
    .insert(recipeIngredients)
    .values([...ids, PRIVATE].map((recipe_id) => ({ recipe_id, ingredient_id: ING })));
  await db.insert(schema.tools).values({
    id: TOOL,
    name: 'pot',
    display_name: 'Pot',
    category: 'cookware',
    slug: 'pot',
  });
  await db.insert(schema.recipeTools).values({ recipe_id: FIRST, tool_id: TOOL });
  await db.insert(chefRecipes).values({ chef_id: CHEF, recipe_id: FIRST });
  await db.insert(collectionRecipes).values({ collection_id: COLLECTION, recipe_id: FIRST });
  await db.insert(favorites).values({ user_id: OTHER, recipe_id: FIRST });
  await db.insert(userProfiles).values({
    user_id: OWNER,
    username: 'ada',
    display_name: 'Ada',
    is_public: true,
  });
});

beforeEach(() => {
  state.userId = null;
  for (const cache of [
    searchCaches.semantic,
    searchCaches.hybrid,
    searchCaches.similar,
    searchCaches.ingredient,
  ]) {
    cache.clear();
  }
  vi.mocked(findSimilarRecipes).mockImplementation(
    async () => [...ids, PRIVATE].map((recipe_id) => ({ recipe_id, similarity: 0.9 })) as never
  );
});

const searchUrl = (query: string) =>
  new NextRequest(`http://localhost/api/search/semantic?${query}`);
const searchPost = (body: unknown) =>
  new NextRequest('http://localhost/api/search/semantic', {
    method: 'POST',
    body: JSON.stringify(body),
  });
const json = async (response: Response) => response.json();

/** Each path resolves to the recipes in its response. */
const PATHS: Record<string, () => Promise<any[] | undefined>> = {
  'GET /api/search/semantic': async () => (await json(await GET(searchUrl('q=soup')))).recipes,
  'GET /api/search/semantic, hybrid': async () =>
    (await json(await GET(searchUrl('q=soup&mode=hybrid')))).recipes,
  'POST /api/search/semantic': async () =>
    (await json(await POST(searchPost({ query: 'soup' })))).recipes,
  'POST /api/search/semantic, hybrid': async () =>
    (
      await json(
        await POST(
          searchPost({ query: 'soup', mode: 'hybrid', options: { includeScoreBreakdown: true } })
        )
      )
    ).recipes,
  semanticSearchRecipes: async () => (await semanticSearchRecipes('soup')).recipes,
  'hybridSearchRecipes, keyword half only': async () => {
    vi.mocked(findSimilarRecipes).mockResolvedValue([]);
    return (await hybridSearchRecipes('soup')).recipes;
  },
  findSimilarToRecipe: async () => (await findSimilarToRecipe(FIRST)).recipes,
  searchRecipesByIngredients: async () => (await searchRecipesByIngredients(['tomato'])).recipes,
  searchRecipes: async () => (await recipeActions.searchRecipes('soup')).data,
  'GET /api/recipes/paginated': async () =>
    (
      await json(
        await paginatedGET(
          new NextRequest('http://localhost/api/recipes/paginated?searchQuery=soup')
        )
      )
    ).recipes,
  getRecipe: async () => [(await recipeActions.getRecipe(FIRST)).data],
  getRecipeBySlug: async () => [(await recipeActions.getRecipeBySlug('recipe-000')).data],
  getPublicRecipes: async () => (await recipeActions.getPublicRecipes()).data,
  getSharedRecipes: async () => (await recipeActions.getSharedRecipes()).data,
  getSystemRecipes: async () => (await recipeActions.getSystemRecipes()).data,
  getTopRatedRecipes: () => recipeActions.getTopRatedRecipes(),
  getResourcefulRecipes: () => recipeActions.getResourcefulRecipes(),
  getRecipesOfTheDay: () => recipeActions.getRecipesOfTheDay(),
  getUserRecipes: async () => (await profileActions.getUserRecipes('ada')).recipes,
  getRecipesUsingIngredient: async () => (await getRecipesUsingIngredient(ING)).recipes,
  getToolBySlug: async () => (await getToolBySlug('pot')).recipesUsingTool,
  getRecipeForks: () => getRecipeForks(FIRST),
  getOriginalRecipe: async () => [await getOriginalRecipe(FORK)],
  'chefService.findRecipesByChef': () => chefService.findRecipesByChef(CHEF),
  'collectionService.getRecipes': () => collectionService.getRecipes(COLLECTION),
  'ingredientService.getRecipesUsingIngredient': () =>
    ingredientService.getRecipesUsingIngredient(ING),
  'socialService.getFavorites': () => socialService.getFavorites(OTHER),
};

function expectPublicShape(recipes: any[] | undefined) {
  expect(recipes?.length).toBeGreaterThan(0);
  const allowed = new Set([...PUBLIC_FIELDS, ...SCORE_FIELDS]);
  const unlisted = new Set((recipes ?? []).flatMap(Object.keys).filter((key) => !allowed.has(key)));
  expect([...unlisted]).toEqual([]);
  expect(JSON.stringify(recipes)).not.toContain(INTERNAL);
}

describe('public recipe shape', () => {
  it('the rows that single-recipe and paged reads select have the added column', () => {
    expect(recipeWithOwnerState).toHaveProperty('future_column');
  });

  it.each(Object.keys(PATHS))('%s returns only listed fields when signed out', async (name) => {
    expectPublicShape(await PATHS[name]());
  });

  // getRecipes lists the caller's own recipes when signed in, so it is checked signed out only.
  it('getRecipes returns only listed fields when signed out', async () => {
    expectPublicShape((await recipeActions.getRecipes()).data);
  });

  it.each(Object.keys(PATHS))('%s returns only listed fields to another user', async (name) => {
    state.userId = OTHER;
    expectPublicShape(await PATHS[name]());
  });

  it.each([
    ['owner', OWNER],
    ['admin', ADMIN],
  ])('getRecipe keeps every column for the %s', async (_role, userId) => {
    state.userId = userId;
    const { data } = await recipeActions.getRecipe(FIRST);
    expect(data).toMatchObject({
      user_id: OWNER,
      moderation_notes: INTERNAL,
      future_column: INTERNAL,
    });
  });

  it('structured data has nutrition and licence when signed out', async () => {
    const { data } = await recipeActions.getRecipe(FIRST);
    const jsonLd = buildRecipeJsonLd({
      recipe: parseRecipe(data as NonNullable<typeof data>),
      baseUrl: 'https://site.test',
      totalTime: 0,
      authorProfile: null,
      source: null,
    });
    expect(jsonLd).toMatchObject({
      nutrition: { '@type': 'NutritionInformation', calories: '210 kcal' },
      license: 'https://creativecommons.org/licenses/cc-by/4.0/',
    });
  });

  it('getRecipeAuthor gives the public profile name without the user id', async () => {
    expect(await profileActions.getRecipeAuthor(FIRST)).toEqual({
      username: 'ada',
      display_name: 'Ada',
    });
    expect(await profileActions.getRecipeAuthor(PRIVATE)).toBeNull();
  });
});

describe('result count', () => {
  const BAD_LIMITS = [-5, 0, Number.NaN, Number.POSITIVE_INFINITY, 'abc' as unknown as number];

  it('is at most 50 for ranked searches', async () => {
    const huge = { limit: 1_000_000 };
    const post = await json(await POST(searchPost({ query: 'soup', options: huge })));
    expect({
      semantic: (await semanticSearchRecipes('soup', huge)).recipes.length,
      hybrid: (await hybridSearchRecipes('soup', huge)).recipes.length,
      similar: (await findSimilarToRecipe(FIRST, 1_000_000)).recipes.length,
      ingredient: (await searchRecipesByIngredients(['tomato'], huge)).recipes.length,
      get: (await json(await GET(searchUrl('q=soup&limit=1000000')))).recipes.length,
      post: post.recipes.length,
    }).toEqual({ semantic: 50, hybrid: 50, similar: 50, ingredient: 50, get: 50, post: 50 });
  });

  it.each(BAD_LIMITS)('uses the default for a limit of %s', async (limit) => {
    expect((await semanticSearchRecipes('soup', { limit })).recipes).toHaveLength(20);
    expect((await hybridSearchRecipes('soup', { limit })).recipes).toHaveLength(20);
    expect((await findSimilarToRecipe(FIRST, limit)).recipes).toHaveLength(10);
    expect((await searchRecipesByIngredients(['tomato'], { limit })).recipes).toHaveLength(20);
  });

  it('asks the vector index for a bounded number of rows', async () => {
    vi.mocked(findSimilarRecipes).mockClear();
    await hybridSearchRecipes('soup', { limit: 1_000_000 });
    expect(vi.mocked(findSimilarRecipes).mock.calls[0][1]).toBe(300);
  });

  it('bounds the offset and the page number', async () => {
    const search = (offset: number) => searchRecipesByIngredients(['tomato'], { offset });
    expect((await search(-5)).recipes).toHaveLength(20);
    expect(await search(1e12)).toMatchObject({ success: true, recipes: [] });
    const far = await recipeActions.getRecipesPaginated({ page: 1e300 });
    expect(far).toMatchObject({ success: true, data: { recipes: [] } });
  });
});

describe('GET /api/v1/recipes keyword search', () => {
  const v1 = async (query: string) =>
    json(
      await v1RecipesGET(
        new NextRequest(`http://localhost/api/v1/recipes?search=Chickpea&${query}`),
        { params: Promise.resolve({}) }
      )
    );

  it('filters and counts every match, and bounds the page', async () => {
    const db = state.db as any;
    // The one Italian recipe is older than 500 other matches.
    const matches = Array.from({ length: 501 }, (_, n) =>
      row(recipeId(2000 + n), {
        slug: `chickpea-${n}`,
        name: `Chickpea ${n}`,
        cuisine: n === 0 ? 'Italian' : 'Thai',
        created_at: new Date(Date.UTC(2026, 0, 1, 0, n)),
      })
    );
    try {
      for (let i = 0; i < matches.length; i += 100) {
        await db.insert(schema.recipes).values(matches.slice(i, i + 100));
      }
      const italian = await v1('cuisine=Italian');
      expect(italian.data.items.map((r: { name: string }) => r.name)).toEqual(['Chickpea 0']);
      expect(italian.data.pagination).toMatchObject({ total: 1, hasMore: false });

      const all = await v1('limit=100');
      expect(all.data.items).toHaveLength(100);
      expect(all.data.pagination).toMatchObject({ total: 501, hasMore: true });
      expect((await v1('limit=101')).success).toBe(false);
    } finally {
      await db.delete(schema.recipes).where(like(schema.recipes.name, 'Chickpea %'));
    }
  });
});

describe('search cache', () => {
  it('does not read an entry stored under the earlier key', async () => {
    const options = { limit: 20 };
    const earlier = generateSemanticSearchKey('soup', { ...options, userId: 'anonymous' });
    const stored = { success: true, recipes: [row(FIRST)] };
    searchCaches.semantic.set(earlier, stored);
    searchCaches.hybrid.set(`hybrid:${earlier}`, stored);
    expectPublicShape((await semanticSearchRecipes('soup', options)).recipes);
    expectPublicShape((await hybridSearchRecipes('soup', options)).recipes);
  });

  it('keeps one caller’s results from another', async () => {
    const options = { limit: 50, includePrivate: true };
    vi.mocked(findSimilarRecipes).mockResolvedValue([
      { recipe_id: PRIVATE, similarity: 0.9 },
    ] as never);
    state.userId = OWNER;
    expect((await semanticSearchRecipes('soup', options)).recipes.map((r) => r.id)).toEqual([
      PRIVATE,
    ]);
    state.userId = null;
    expect((await semanticSearchRecipes('soup', options)).recipes).toEqual([]);
  });
});
