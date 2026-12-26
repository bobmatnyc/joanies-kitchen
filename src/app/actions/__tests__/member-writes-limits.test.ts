// @vitest-environment node
/**
 * jk-T0f: comments, reviews and every way to create a recipe share a per-user
 * count, over PGlite. The recipe rows and the counters are in one database.
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ db: undefined as unknown, userId: 'cook', isAdmin: false }));
const parse = vi.hoisted(() => vi.fn());
const steps = vi.hoisted(() => ({
  discoverRecipeUrls: vi.fn(),
  extractAndValidateRecipe: vi.fn(),
  generateRecipeMetadata: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/session-user', () => ({
  getSessionUserId: async () => state.userId,
  getSessionUser: async () => ({ id: state.userId }),
}));
vi.mock('@/lib/auth-users', () => ({ getUserAdminFlag: async () => state.isAdmin }));
vi.mock('@/lib/db', () => ({
  get db() {
    return state.db;
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('@/lib/cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cache')>()),
  invalidateRecipeCaches: vi.fn(),
  invalidateRecipeById: vi.fn(),
}));
vi.mock('@/app/actions/favorites', () => ({ addFavorite: async () => ({ success: true }) }));
vi.mock('@/lib/recipe-discovery-steps', () => steps);
vi.mock('@/lib/ai/recipe-parser', () => ({
  parseRecipeWithAI: parse,
  parseRecipeFromImage: parse,
}));
// The paid-call limits have their own tests; only the member limits are real here.
vi.mock('@/lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit')>()),
  enforceRateLimit: async () => ({ allowed: true, count: 1, limit: 30 }),
}));
// The caller holds an API key of the same user as the session.
vi.mock('@/lib/api-auth/middleware', () => ({
  authenticateRequest: async () => ({
    authenticated: true,
    userId: state.userId,
    authType: 'api_key',
    scopes: ['*'],
  }),
  authHasAllScopes: () => true,
  authHasAnyScope: () => true,
}));

import { uploadRecipeWithAI } from '@/app/actions/ai-upload';
import { rateRecipe } from '@/app/actions/rate-recipe';
import { cloneRecipe } from '@/app/actions/recipe-cloning';
import { discoverRecipeFromUrl, discoverRecipes } from '@/app/actions/recipe-discovery';
import { importRecipeFromMarkdown, importRecipesFromMarkdown } from '@/app/actions/recipe-import';
import { copyRecipeToCollection, createRecipe, updateRecipe } from '@/app/actions/recipes';
import { addRecipeComment, forkRecipe, getRecipeComments } from '@/app/actions/social';
import { POST as recipesPOST } from '@/app/api/v1/recipes/route';
import { users } from '@/lib/db/auth-schema';
import * as schema from '@/lib/db/schema';
import { usageCounters } from '@/lib/db/usage-counters-schema';
import { userProfiles } from '@/lib/db/user-discovery-schema';
import type { MemberAction } from '@/lib/rate-limit/limits';
import { createVisibilityDb } from './recipe-visibility-db';

const ORIGINAL = 'aaaaaaaa-0000-4000-8000-00000000000a';
const NOW = new Date('2026-12-26T10:15:00Z');
const HOUR = '2026-12-26T10:00:00Z';
const MARKDOWN = '---\ntitle: Soup\n---\n## Ingredients\n- 1 onion\n## Instructions\n1. Cook it\n';
const HOURLY: Partial<Record<MemberAction, number>> = {
  'new-recipe': 100,
  comment: 30,
  review: 60,
};

type Result = { success: boolean; error?: string; errorCode?: string; retryAfterSec?: number };
const recipeInput = { name: 'Soup', ingredients: '["1 onion"]', instructions: '["Cook"]' };

const WRITES: Array<{
  name: string;
  action: MemberAction;
  table: string;
  run: () => Promise<unknown>;
}> = [
  {
    name: 'createRecipe',
    action: 'new-recipe',
    table: 'recipes',
    // A user id in the payload must have no effect on whose count is used.
    run: () => createRecipe({ ...recipeInput, user_id: 'someone-else' } as never),
  },
  {
    name: 'copyRecipeToCollection',
    action: 'new-recipe',
    table: 'recipes',
    run: () => copyRecipeToCollection(ORIGINAL),
  },
  {
    name: 'importRecipeFromMarkdown',
    action: 'new-recipe',
    table: 'recipes',
    run: () => importRecipeFromMarkdown(MARKDOWN),
  },
  {
    name: 'cloneRecipe',
    action: 'new-recipe',
    table: 'recipes',
    run: () => cloneRecipe(ORIGINAL),
  },
  {
    name: 'forkRecipe',
    action: 'new-recipe',
    table: 'recipes',
    run: () => forkRecipe(ORIGINAL),
  },
  {
    name: 'uploadRecipeWithAI',
    action: 'new-recipe',
    table: 'recipes',
    run: () => uploadRecipeWithAI({ text: 'soup' }),
  },
  {
    name: 'addRecipeComment',
    action: 'comment',
    table: 'recipe_comments',
    run: () => addRecipeComment(ORIGINAL, 'Lovely'),
  },
  {
    name: 'rateRecipe',
    action: 'review',
    table: 'recipe_ratings',
    run: () => rateRecipe(ORIGINAL, 5, 'Lovely'),
  },
];

let client: PGlite;

const total = async (table: string) =>
  (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${table}"`)).rows[0].n;

/** Marks `used` units of the hourly window as taken. */
const useHour = (action: MemberAction, used: number, userId = 'cook') =>
  client.query(
    `INSERT INTO usage_counters (bucket, key, window_start, count) VALUES ($1, $2, $3, $4)`,
    [`member:${action}:count:3600`, `user:${userId}`, HOUR, used]
  );

const postRecipe = () =>
  recipesPOST(
    new NextRequest('http://localhost/api/v1/recipes', {
      method: 'POST',
      body: JSON.stringify({ name: 'Soup', ingredients: ['1 onion'], instructions: ['Cook'] }),
    }),
    { params: Promise.resolve({}) } as never
  );

beforeAll(async () => {
  const tables = {
    users,
    userProfiles,
    recipes: schema.recipes,
    recipeComments: schema.recipeComments,
    recipeForks: schema.recipeForks,
    recipeRatings: schema.recipeRatings,
    usageCounters,
  };
  const built = await createVisibilityDb(Object.values(tables), tables, { constraints: true });
  client = built.client;
  state.db = built.db;
});
afterAll(async () => {
  vi.useRealTimers();
  await client?.close();
});
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  state.userId = 'cook';
  state.isAdmin = false;
  parse.mockReset().mockResolvedValue({ name: 'Soup', ingredients: ['1'], instructions: ['1'] });
  await client.exec(
    'DELETE FROM usage_counters; DELETE FROM recipe_comments; DELETE FROM recipe_forks; DELETE FROM recipe_ratings; DELETE FROM recipes;'
  );
  await client.query(
    `INSERT INTO recipes (id, user_id, name, slug, ingredients, instructions, is_public, moderation_status)
     VALUES ($1, 'author', 'Stew', 'stew', '["1"]', '["1"]', true, 'approved')`,
    [ORIGINAL]
  );
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

describe.each(WRITES)('$name', ({ action, table, run }) => {
  it('writes on the last free unit, then is refused with the time to wait', async () => {
    await useHour(action, (HOURLY[action] as number) - 1);
    const before = await total(table);
    expect(await run()).toMatchObject({ success: true });
    expect(await total(table)).toBe(before + 1);

    const refused = (await run()) as Result;
    expect(refused).toMatchObject({ success: false, errorCode: 'RATE_LIMITED' });
    expect(refused.retryAfterSec).toBe(45 * 60);
    expect(refused.error).toContain('Try again in 45 min.');
    expect(await total(table)).toBe(before + 1);
  });

  it('does not limit an admin', async () => {
    state.isAdmin = true;
    await useHour(action, HOURLY[action] as number);
    expect(await run()).toMatchObject({ success: true });
  });

  it('writes nothing when the count cannot be stored, while reads keep working', async () => {
    const before = await total(table);
    await client.exec('ALTER TABLE usage_counters RENAME TO usage_counters_gone;');
    try {
      expect(await run()).toMatchObject({ success: false, errorCode: 'LIMITER_UNAVAILABLE' });
      expect(await total(table)).toBe(before);
      expect(await getRecipeComments(ORIGINAL)).toMatchObject({ success: true });
    } finally {
      await client.exec('ALTER TABLE usage_counters_gone RENAME TO usage_counters;');
    }
  });
});

describe('text length', () => {
  const long = (n: number) => 'x'.repeat(n);

  it.each<[string, string, () => Promise<unknown>]>([
    ['comment', 'recipe_comments', () => addRecipeComment(ORIGINAL, long(5_001))],
    ['review', 'recipe_ratings', () => rateRecipe(ORIGINAL, 5, long(2_001))],
    [
      'recipe',
      'recipes',
      () => createRecipe({ ...recipeInput, instructions: long(50_001) } as never),
    ],
    ['clone', 'recipes', () => cloneRecipe(ORIGINAL, { ingredients: long(20_001) })],
    ['markdown', 'recipes', () => importRecipeFromMarkdown(MARKDOWN + long(50_001))],
    ['AI upload', 'recipes', () => uploadRecipeWithAI({ text: 'x', images: [long(10_001)] })],
  ])('a %s over the limit is refused, not stored and not counted', async (_name, table, run) => {
    const before = await total(table);
    expect(await run()).toMatchObject({ success: false, errorCode: 'TEXT_TOO_LONG' });
    expect(await total(table)).toBe(before);
    expect(await total('usage_counters')).toBe(0);
  });

  it('a stored recipe over the limit stays editable', async () => {
    const instructions = long(60_000);
    await client.query("UPDATE recipes SET user_id = 'cook', instructions = $1 WHERE id = $2", [
      instructions,
      ORIGINAL,
    ]);
    expect(await updateRecipe(ORIGINAL, { name: 'Better stew', instructions })).toMatchObject({
      success: true,
      data: { name: 'Better stew' },
    });
    expect(await updateRecipe(ORIGINAL, { instructions: `${instructions}x` })).toMatchObject({
      errorCode: 'TEXT_TOO_LONG',
    });
  });
});

describe('one count for every way to create a recipe', () => {
  it('a session and an API key of one user count together', async () => {
    await useHour('new-recipe', 98);
    expect(await createRecipe(recipeInput as never)).toMatchObject({ success: true });
    expect((await postRecipe()).status).toBe(201);

    const refused = await postRecipe();
    expect(refused.status).toBe(429);
    expect(refused.headers.get('Retry-After')).toBe(String(45 * 60));
    expect(await forkRecipe(ORIGINAL)).toMatchObject({ errorCode: 'RATE_LIMITED' });

    state.userId = 'another-cook';
    expect(await forkRecipe(ORIGINAL)).toMatchObject({ success: true });
  });

  it('parallel requests cannot both create on the last free unit', async () => {
    await useHour('new-recipe', 99);
    const before = await total('recipes');
    const results = (await Promise.all([
      forkRecipe(ORIGINAL),
      copyRecipeToCollection(ORIGINAL),
      createRecipe(recipeInput as never),
    ])) as Result[];
    expect(results.filter((r) => r.success)).toHaveLength(1);
    expect(await total('recipes')).toBe(before + 1);
  });

  it('a refused recipe makes no paid parse', async () => {
    await useHour('new-recipe', 100);
    await uploadRecipeWithAI({ text: 'soup' });
    expect(parse).not.toHaveBeenCalled();
  });

  it('a refused discovery makes no paid search or extraction', async () => {
    await useHour('new-recipe', 100);
    for (const run of [
      () => discoverRecipes('soup'),
      () => discoverRecipeFromUrl('https://a.example/soup'),
    ]) {
      expect(await run()).toMatchObject({ success: false, errorCode: 'RATE_LIMITED' });
    }
    for (const step of Object.values(steps)) expect(step).not.toHaveBeenCalled();
  });

  it('a markdown batch keeps what it saved and stops at the limit', async () => {
    await useHour('new-recipe', 98);
    const files = ['a', 'b', 'c', 'd'].map((name) => ({ name, content: MARKDOWN }));
    const result = await importRecipesFromMarkdown(files);
    expect(result).toMatchObject({ success: false, errorCode: 'RATE_LIMITED' });
    expect(result.summary).toEqual({ total: 4, successful: 2, failed: 0 });
  });
});

/** Files that insert recipes for admins or the crawl only; each checks that itself. */
const ADMIN_OR_CRAWL = [
  'app/actions/chef-scraping.ts',
  'app/actions/recipe-ingestion.ts',
  'lib/recipe-crawl-store.ts',
  'lib/recipes/ingest-single-recipe.ts',
  'lib/services/autonomous-ingestion-store.ts',
];

it('every other file that inserts a recipe, comment or rating checks a member limit', () => {
  const src = path.resolve(__dirname, '../../..');
  const insert =
    /(?:\.insert\(|insertUnlessPendingDeletion\(\s*)(?:recipes|recipeComments|recipeRatings)\b/;
  const writers = (readdirSync(src, { recursive: true }) as string[]).filter(
    (file) =>
      /\.tsx?$/.test(file) &&
      !file.includes('__tests__') &&
      insert.test(readFileSync(path.join(src, file), 'utf8'))
  );
  const unchecked = writers.filter(
    (file) =>
      !/await (?:memberLimitRefusal|assertMemberLimit)\(/.test(
        readFileSync(path.join(src, file), 'utf8')
      )
  );
  expect(writers).toContain('app/actions/recipes.ts');
  expect(unchecked.sort()).toEqual(ADMIN_OR_CRAWL);
});
