// @vitest-environment node
/**
 * #220: every user-initiated recipe insert refuses an account whose deletion
 * is pending (`users.deletion_requested_at` set). The check rides in the
 * INSERT itself (`insertUnlessPendingDeletion`), so a refused write leaves no
 * recipe, no embedding, no fork_count bump and no favorite, and a deletion
 * requested after every earlier read still refuses. Ids with no `users` row
 * and accounts with no pending deletion write exactly as before.
 * Real server actions and the v1 route against PGlite tables carrying the
 * production foreign keys. AI, scrape, search and embedding calls are mocked.
 */

import type { PGlite } from '@electric-sql/pglite';
import { eq, sql } from 'drizzle-orm';
import { integer, pgEnum, pgSchema, pgTable, text } from 'drizzle-orm/pg-core';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  db: undefined as unknown,
  client: undefined as unknown,
  userId: null as string | null,
  discoverUrls: [{ url: 'https://example.test/stew', title: 'Stew' }],
  /** #233: true only while an admin-only route runs; every other path is a non-admin. */
  isAdmin: false,
}));
/** The id with no `users` row; its admin lookup finds nothing, as in production. */
const LEGACY = 'user_legacy_no_users_row';
const addFavorite = vi.hoisted(() => vi.fn(async () => ({ success: true })));

vi.mock('@/lib/rate-limit/member-limits', () => import('@/lib/rate-limit/__tests__/allow-all'));
vi.mock('@/lib/session-user', () => ({
  getSessionUserId: async () => state.userId,
  getSessionUser: async () => (state.userId ? { id: state.userId } : null),
}));
// #233: admin only inside the POST /api/ingest-recipe entries; an id with no users row is
// never an admin (`getUserAdminFlag` answers null for it).
vi.mock('@/lib/auth-users', () => ({
  getUserAdminFlag: async (userId: string) =>
    userId === 'user_legacy_no_users_row' ? null : state.isAdmin,
}));
vi.mock('@/lib/db', () => ({
  get db() {
    return state.db;
  },
}));
vi.mock('@/lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit')>()),
  enforceRateLimit: async () => ({ allowed: true, count: 1, limit: 20 }),
  checkRateLimit: async () => ({ allowed: true, count: 1, limit: 20 }),
}));
vi.mock('@/lib/ai/recipe-ingestion-parser', () => ({
  parseRecipeForIngestion: async () => ({
    name: 'Ingested Stew',
    description: 'From the ingest parser',
    ingredients: [{ quantity: '1', unit: '', name: 'turnip', notes: '', preparation: '' }],
    instructions: ['Stew it'],
    prep_time: 10,
    cook_time: 20,
    servings: 2,
    difficulty: 'easy',
    cuisine: 'Irish',
    tags: ['winter'],
  }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
// A session caller with every scope; no apiKeyId, so no api_key_usage tracking.
vi.mock('@/lib/api-auth/middleware', () => ({
  authenticateRequest: async () =>
    state.userId
      ? { authenticated: true, userId: state.userId, authType: 'session', scopes: ['*'] }
      : { authenticated: false, error: 'Authentication required' },
  authHasAllScopes: () => true,
  authHasAnyScope: () => true,
}));
vi.mock('@/app/actions/favorites', () => ({ addFavorite }));
vi.mock('@/lib/ai/recipe-parser', () => {
  const parse = async () => ({
    name: 'Parsed Stew',
    description: 'From the parser',
    ingredients: ['1 carrot'],
    instructions: ['Stew it'],
    prepTime: 10,
    cookTime: 20,
    servings: 2,
    difficulty: 'easy',
    cuisine: 'Irish',
    tags: ['winter'],
  });
  return { parseRecipeWithAI: parse, parseRecipeFromImage: parse };
});
vi.mock('@/lib/firecrawl', () => ({
  scrapeRecipePage: async () => ({ success: true, markdown: '# Stew', html: '', metadata: {} }),
}));
vi.mock('@/lib/recipe-discovery-steps', () => ({
  discoverRecipeUrls: async () => state.discoverUrls,
  extractAndValidateRecipe: async () => ({
    success: true,
    confidenceScore: 0.9,
    recipe: {
      name: 'Found Stew',
      description: 'Found',
      ingredients: ['1 leek'],
      instructions: ['Cook'],
      prepTime: 5,
      cookTime: 15,
      servings: 3,
    },
  }),
  generateRecipeMetadata: async () => ({ cuisine: 'Irish', tags: ['found'], difficulty: 'easy' }),
}));
vi.mock('@/lib/recipes/dedup', async (importOriginal) => ({
  // #142: the recipe inserts write canonicalizeSourceUrl(source); keep the real one.
  canonicalizeSourceUrl: (await importOriginal<typeof import('@/lib/recipes/dedup')>())
    .canonicalizeSourceUrl,
  findDuplicateRecipe: async () => null,
  duplicateRefusal: () => ({ error: 'duplicate' }),
  duplicateSkipReason: () => 'duplicate',
  isDisclosableDuplicate: () => false,
}));
vi.mock('@/lib/ai/embeddings', () => ({
  generateRecipeEmbedding: async () => ({
    embedding: [0.1, 0.2],
    embeddingText: 'stew',
    modelName: 'test-embedder',
  }),
}));
// The embedding is a dependent row: written after, and only after, the recipe lands.
vi.mock('@/lib/db/embeddings', () => ({
  saveRecipeEmbedding: async (recipeId: string, _e: number[], text: string, model: string) => {
    await (state.client as PGlite).query(
      'INSERT INTO recipe_embeddings (recipe_id, embedding_text, model_name) VALUES ($1, $2, $3)',
      [recipeId, text, model]
    );
  },
}));

import { createVisibilityDb } from '@/app/actions/__tests__/recipe-visibility-db';
import { uploadRecipeFromUrl, uploadRecipeWithAI } from '@/app/actions/ai-upload';
import { cloneRecipe } from '@/app/actions/recipe-cloning';
import { discoverRecipeFromUrl, discoverRecipes } from '@/app/actions/recipe-discovery';
import { importRecipeFromMarkdown, importRecipesFromMarkdown } from '@/app/actions/recipe-import';
import { bulkImportRecipes, importWebRecipe } from '@/app/actions/recipe-search';
import { copyRecipeToCollection, createRecipe } from '@/app/actions/recipes';
import { POST as ingestPOST } from '@/app/api/ingest-recipe/route';
import { POST as recipesPOST } from '@/app/api/v1/recipes/route';
import {
  insertUnlessPendingDeletion,
  pendingDeletionError,
} from '@/lib/account-deletion/guarded-insert';
import type { RouteContext } from '@/lib/api-auth/types';
import { users } from '@/lib/db/auth-schema';
import * as schema from '@/lib/db/schema';

const PENDING = 'user_pending';
const NORMAL = 'user_normal';
const OWNER = 'user_owner';
const ORIGINAL = 'aaaaaaaa-0000-4000-8000-00000000000a';
const REQUESTED_AT = new Date('2026-10-01T00:00:00.000Z');
const MARKDOWN = `---
title: Markdown Soup
servings: 4
---

## Ingredients

- 1 onion

## Instructions

1. Simmer
`;
const WEB_RECIPE = {
  name: 'Web Soup',
  description: 'From the web',
  ingredients: ['1 bean'],
  instructions: ['Boil'],
};

let client: PGlite;

async function rows(query: string, params: unknown[] = []) {
  return (await client.query(query, params)).rows as Record<string, unknown>[];
}

/** Every row a recipe-creation path could write, in full. */
async function snapshot() {
  return {
    recipes: await rows('SELECT * FROM recipes ORDER BY id'),
    embeddings: await rows('SELECT * FROM recipe_embeddings ORDER BY recipe_id'),
    favorites: addFavorite.mock.calls.length,
  };
}

async function api(
  path: string,
  body: unknown,
  handler: (req: NextRequest, ctx: RouteContext) => Promise<Response> = recipesPOST
): Promise<{ status: number; body: any }> {
  const req = new NextRequest(`http://localhost${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const res = await handler(req, { params: Promise.resolve({}) } as RouteContext);
  return { status: res.status, body: await res.json() };
}

/** A route call: success, or its error text and status. */
async function route(call: () => Promise<{ status: number; body: any }>): Promise<Outcome> {
  const r = await call();
  return r.status < 300 ? { ok: true } : { refused: r.body.error, status: r.status };
}

type Outcome = { ok: true } | { refused: string; status?: number };

/** #233: runs `call` with the caller an admin, then back to a non-admin. */
async function asAdmin<T>(call: () => Promise<T>): Promise<T> {
  state.isAdmin = true;
  try {
    return await call();
  } finally {
    state.isAdmin = false;
  }
}

async function action(call: () => Promise<{ success: boolean; error?: string }>): Promise<Outcome> {
  const result = await call();
  return result.success ? { ok: true } : { refused: result.error ?? '' };
}

/**
 * One entry per user-initiated recipe insert. `action` names the refused
 * action; `status` is a route's answer. An account that may write gets `{ ok: true }`.
 */
const PATHS: Array<{
  name: string;
  action: string;
  status?: number;
  /** #233: an admin-only route; it runs as an admin, and a legacy id gets 403. */
  adminOnly?: true;
  run: () => Promise<Outcome>;
}> = [
  {
    name: 'createRecipe (server action)',
    action: 'create recipes',
    run: () =>
      action(() =>
        createRecipe({ name: 'Leek Soup', ingredients: '["1 leek"]', instructions: '["Simmer"]' })
      ),
  },
  {
    name: 'POST /api/v1/recipes',
    action: 'create recipes',
    status: 403,
    run: () =>
      route(() =>
        api('/api/v1/recipes', {
          name: 'Api Soup',
          ingredients: ['1 leek'],
          instructions: ['Simmer'],
        })
      ),
  },
  {
    name: 'POST /api/ingest-recipe (single url)',
    action: 'import recipes',
    status: 403,
    adminOnly: true,
    run: () =>
      asAdmin(() =>
        route(() =>
          api('/api/ingest-recipe', { url: 'https://example.test/stew' }, ingestPOST as never)
        )
      ),
  },
  {
    name: 'importWebRecipe (server action, via createRecipe)',
    action: 'create recipes',
    run: () => action(() => importWebRecipe(WEB_RECIPE)),
  },
  {
    name: 'bulkImportRecipes (server action, via createRecipe)',
    action: 'create recipes',
    run: async () => {
      const r = await bulkImportRecipes([WEB_RECIPE]);
      return r.success ? { ok: true } : { refused: r.message };
    },
  },
  {
    name: 'copyRecipeToCollection (server action)',
    action: 'copy recipes',
    run: () => action(() => copyRecipeToCollection(ORIGINAL)),
  },
  {
    name: 'cloneRecipe (server action)',
    action: 'clone recipes',
    run: () => action(() => cloneRecipe(ORIGINAL)),
  },
  {
    name: 'importRecipeFromMarkdown (server action)',
    action: 'import recipes',
    run: () => action(() => importRecipeFromMarkdown(MARKDOWN)),
  },
  {
    name: 'importRecipesFromMarkdown (server action)',
    action: 'import recipes',
    run: () => action(() => importRecipesFromMarkdown([{ name: 'a.md', content: MARKDOWN }])),
  },
  {
    name: 'uploadRecipeWithAI (server action)',
    action: 'upload recipes',
    run: () => action(() => uploadRecipeWithAI({ text: 'stew' })),
  },
  {
    name: 'uploadRecipeFromUrl (server action)',
    action: 'import recipes',
    run: () => action(() => uploadRecipeFromUrl('https://example.test/stew')),
  },
  {
    name: 'discoverRecipeFromUrl (server action)',
    action: 'save discovered recipes',
    run: () => action(() => discoverRecipeFromUrl('https://example.test/stew')),
  },
  {
    name: 'discoverRecipes (server action)',
    action: 'save discovered recipes',
    run: () => action(() => discoverRecipes('stew', { maxResults: 1 })),
  },
];

const refusalOf = (p: (typeof PATHS)[number]): Outcome =>
  p.status
    ? { refused: pendingDeletionError(p.action), status: p.status }
    : { refused: pendingDeletionError(p.action) };

// Case-insensitive: drizzle's plain `.insert()` writes `insert into`, the guarded CTE `INSERT INTO`.
const insertsRecipe = (text: string) => /INSERT INTO "recipes"/i.test(text);

/** Every SQL text the drizzle client sends while `call` runs. */
async function statementsOf(call: () => Promise<unknown>): Promise<string[]> {
  const query = vi.spyOn(client, 'query');
  await call();
  const texts = query.mock.calls.map(([t]) => String(t));
  query.mockRestore();
  return texts;
}

/** Sets `userId`'s deletion flag inside the recipe insert's own call, after every earlier read. */
function requestDeletionAtRecipeInsert(userId: string) {
  const original = client.query.bind(client);
  vi.spyOn(client, 'query').mockImplementation((async (t: string, ...rest: unknown[]) => {
    if (insertsRecipe(String(t))) {
      await original('UPDATE users SET deletion_requested_at = now() WHERE id = $1', [userId]);
    }
    return (original as (...a: unknown[]) => unknown)(t, ...rest);
  }) as typeof client.query);
}

beforeAll(async () => {
  const built = await createVisibilityDb([users, schema.recipes], schema, { constraints: true });
  client = built.client;
  state.client = client;
  state.db = built.db;
  // The production foreign keys of the rows these paths write (schema.ts).
  await client.exec(`
    CREATE TABLE "recipe_embeddings" ("recipe_id" text NOT NULL, "embedding_text" text NOT NULL,
      "model_name" varchar(100) NOT NULL);
    ALTER TABLE "recipe_embeddings" ADD FOREIGN KEY ("recipe_id") REFERENCES "recipes" ("id") ON DELETE CASCADE;`);
});

afterAll(async () => {
  await client?.close();
});

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  addFavorite.mockClear();
  await client.exec('DELETE FROM recipe_embeddings; DELETE FROM recipes; DELETE FROM users;');
  await rows(
    `INSERT INTO users (id, email, deletion_requested_at) VALUES
      ($1, 'p@example.test', $4), ($2, 'n@example.test', NULL), ($3, 'o@example.test', NULL)`,
    [PENDING, NORMAL, OWNER, REQUESTED_AT]
  );
  // fork_count starts non-zero, so a bump shows.
  await client.exec(`INSERT INTO recipes (id, user_id, name, ingredients, instructions,
      is_public, moderation_status, slug, fork_count) VALUES
    ('${ORIGINAL}', '${OWNER}', 'Soup', '["1 leek"]', '["Simmer"]', true, 'approved', 'soup', 2)`);
});

afterEach(() => {
  vi.restoreAllMocks();
  state.userId = null;
  state.discoverUrls = [{ url: 'https://example.test/stew', title: 'Stew' }];
});

describe('#220 recipe creation refuses an account with a pending deletion', () => {
  it.each(PATHS)('$name: refuses and writes nothing', async (p) => {
    state.userId = PENDING;
    const before = await snapshot();

    expect(await p.run()).toEqual(refusalOf(p));

    expect(await snapshot()).toEqual(before);
  });

  it.each(PATHS)(
    '$name: refuses when the deletion is requested after every read before the insert',
    async (p) => {
      // A guard in a separate query before the statement passes here and the write lands.
      requestDeletionAtRecipeInsert(NORMAL);
      state.userId = NORMAL;
      const before = await snapshot();

      expect(await p.run()).toEqual(refusalOf(p));

      expect(await snapshot()).toEqual(before);
    }
  );

  // A normal user, so the insert runs whatever any pre-check would answer.
  it.each(PATHS)('$name: one recipe insert statement, carrying the guard', async (p) => {
    state.userId = NORMAL;

    const texts = await statementsOf(() => p.run());

    const inserts = texts.filter(insertsRecipe).map((t) => t.replace(/\s+/g, ' '));
    expect(inserts).toHaveLength(1);
    const guard =
      'NOT EXISTS \\(SELECT 1 FROM "users" WHERE "users"\\."id" = \\$\\d+ AND "users"\\."deletion_requested_at" IS NOT NULL\\)';
    expect(inserts[0]).toMatch(
      new RegExp(
        `^ WITH allowed AS \\( SELECT 1 AS ok WHERE ${guard} AND NOT EXISTS \\(SELECT 1 FROM "user_suspensions" WHERE "user_suspensions"\\."suspended_user_id" = \\$\\d+ AND "user_suspensions"\\."lifted_at" IS NULL\\) \\), inserted AS \\( INSERT INTO "recipes" \\([^)]*\\) SELECT .* FROM allowed `
      )
    );
  });
});

describe('#220 recipe creation is unchanged for other accounts', () => {
  it.each(
    PATHS.flatMap((p) => [
      { ...p, who: 'a users row with no pending deletion', userId: NORMAL },
      { ...p, who: 'a legacy id with no users row', userId: LEGACY },
    ])
  )('$name, $who: writes exactly one recipe', async (p) => {
    state.userId = p.userId;
    const before = await rows('SELECT id FROM recipes');

    const outcome = await p.run();

    const added = await rows('SELECT * FROM recipes WHERE NOT (id = ANY($1))', [
      before.map((r) => r.id),
    ]);
    if (p.adminOnly && p.userId === LEGACY) {
      // #233: an id with no users row is not an admin, so the admin-only route refuses it.
      expect(outcome).toEqual({ refused: 'Admin access required', status: 403 });
      expect(added).toHaveLength(0);
      return;
    }
    expect(outcome).toEqual({ ok: true });
    expect(added).toHaveLength(1);
    expect(added[0].user_id).toBe(p.userId);
  });

  it('createRecipe returns the stored row, with its generated id and slug', async () => {
    state.userId = NORMAL;

    const result = await createRecipe({
      name: 'Leek Soup',
      ingredients: ['1 leek'] as never,
      instructions: '["Simmer"]',
      tags: ['winter'] as never,
      prep_time: '15 minutes' as never,
    });

    expect(result.success).toBe(true);
    const created = (result as { data: typeof schema.recipes.$inferSelect }).data;
    const [stored] = await (state.db as typeof import('@/lib/db').db)
      .select()
      .from(schema.recipes)
      .where(eq(schema.recipes.id, created.id));
    expect(created).toEqual(stored);
    expect(created).toMatchObject({
      user_id: NORMAL,
      slug: 'leek-soup',
      ingredients: '["1 leek"]',
      tags: '["winter"]',
      prep_time: 15,
      license: 'ALL_RIGHTS_RESERVED',
      moderation_status: 'pending',
      is_public: false,
      like_count: 0,
    });
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('cloneRecipe bumps the original fork_count and favorites it once', async () => {
    state.userId = NORMAL;

    const result = await cloneRecipe(ORIGINAL);

    expect(result).toMatchObject({ success: true, clonedRecipe: { user_id: NORMAL } });
    expect(await rows('SELECT fork_count FROM recipes WHERE id = $1', [ORIGINAL])).toEqual([
      { fork_count: 3 },
    ]);
    expect(addFavorite).toHaveBeenCalledTimes(1);
  });

  // #234: the copy used to reuse the original's id and slug and always failed.
  it('copyRecipeToCollection writes a new private row with a new id and a unique slug', async () => {
    state.userId = NORMAL;
    await rows('UPDATE recipes SET like_count = 5, collection_count = 4 WHERE id = $1', [ORIGINAL]);
    const original = await rows('SELECT * FROM recipes WHERE id = $1', [ORIGINAL]);

    const first = await copyRecipeToCollection(ORIGINAL);
    const second = await copyRecipeToCollection(ORIGINAL);

    expect(first).toMatchObject({ success: true });
    expect(second).toMatchObject({ success: true });
    const copies = await rows(
      'SELECT id, user_id, name, slug, ingredients, is_public, like_count, fork_count, collection_count FROM recipes WHERE id <> $1 ORDER BY created_at, slug',
      [ORIGINAL]
    );
    const copy = {
      user_id: NORMAL,
      name: 'Soup (Copy)',
      ingredients: '["1 leek"]',
      is_public: false,
      like_count: 0,
      fork_count: 0,
      collection_count: 0,
    };
    expect(copies).toEqual([
      { ...copy, id: (first as { data: { id: string } }).data.id, slug: 'soup-copy' },
      { ...copy, id: (second as { data: { id: string } }).data.id, slug: 'soup-copy-2' },
    ]);
    expect(copies[0].id).not.toBe(copies[1].id);
    expect(await rows('SELECT * FROM recipes WHERE id = $1', [ORIGINAL])).toEqual(original);
  });

  // #234: a copy keeps content only; server-managed columns take their column defaults.
  it('copyRecipeToCollection resets moderation, QA, admin and attribution columns', async () => {
    state.userId = NORMAL;
    const managed = [
      'moderation_status',
      'moderation_notes',
      'moderated_by',
      'moderated_at',
      'submission_notes',
      'qa_status',
      'qa_timestamp',
      'qa_method',
      'qa_confidence',
      'qa_notes',
      'qa_issues_found',
      'qa_fixes_applied',
      'image_flagged_for_regeneration',
      'image_regeneration_requested_at',
      'image_regeneration_requested_by',
      'content_flagged_for_cleanup',
      'ingredients_need_cleanup',
      'instructions_need_cleanup',
      'system_rating',
      'system_rating_reason',
      'chef_id',
      'source_id',
      'license',
    ];
    await rows(
      `UPDATE recipes SET moderation_status = 'approved', moderation_notes = 'ok', moderated_by = 'admin',
        moderated_at = now(), submission_notes = 'please review', is_system_recipe = true,
        chef_id = 'cccccccc-0000-4000-8000-00000000000c', source_id = 'dddddddd-0000-4000-8000-00000000000d',
        qa_status = 'flagged', qa_timestamp = now(), qa_method = 'human', qa_confidence = 0.9,
        qa_notes = 'n', qa_issues_found = '["x"]', qa_fixes_applied = '["y"]',
        image_flagged_for_regeneration = true, image_regeneration_requested_at = now(),
        image_regeneration_requested_by = 'admin', content_flagged_for_cleanup = true,
        ingredients_need_cleanup = true, instructions_need_cleanup = true,
        system_rating = 4.5, system_rating_reason = 'good', license = 'PUBLIC_DOMAIN',
        cuisine = 'French', prep_time = 10
      WHERE id = $1`,
      [ORIGINAL]
    );
    // A row given only the required columns holds every column default.
    const [defaults] = await rows(
      `INSERT INTO recipes (id, user_id, name, ingredients, instructions)
       VALUES ('dddddddd-0000-4000-8000-0000000000de', $1, 'Defaults', '[]', '[]') RETURNING *`,
      [OWNER]
    );
    await rows('DELETE FROM recipes WHERE id = $1', [defaults.id]);

    const result = await copyRecipeToCollection(ORIGINAL);

    expect(result).toMatchObject({ success: true });
    const [copy] = await rows('SELECT * FROM recipes WHERE id = $1', [
      (result as { data: { id: string } }).data.id,
    ]);
    const pick = (r: Record<string, unknown>) => Object.fromEntries(managed.map((k) => [k, r[k]]));
    expect(pick(copy)).toEqual(pick(defaults));
    expect(copy).toMatchObject({
      user_id: NORMAL,
      is_system_recipe: false,
      is_public: false,
      cuisine: 'French',
      prep_time: 10,
    });
  });

  it('discoverRecipeFromUrl writes the embedding row for the saved recipe', async () => {
    state.userId = NORMAL;

    const result = await discoverRecipeFromUrl('https://example.test/stew');

    const id = (result as { recipe?: { id: string } }).recipe?.id;
    expect(id).toBeDefined();
    expect(await rows('SELECT recipe_id, model_name FROM recipe_embeddings')).toEqual([
      { recipe_id: id, model_name: 'test-embedder' },
    ]);
  });

  it('once the deletion is cancelled the account creates recipes again', async () => {
    await rows('UPDATE users SET deletion_requested_at = NULL WHERE id = $1', [PENDING]);
    state.userId = PENDING;

    expect(
      await createRecipe({ name: 'Back', ingredients: '["a"]', instructions: '["b"]' })
    ).toMatchObject({ success: true });
  });
});

describe('#220 batches stop at the first refusal', () => {
  it('POST /api/ingest-recipe with urls: 403 and nothing written for a pending account', async () => {
    state.userId = PENDING;
    const before = await snapshot();

    const r = await asAdmin(() =>
      api(
        '/api/ingest-recipe',
        { urls: ['https://example.test/a', 'https://example.test/b'] },
        ingestPOST as never
      )
    );

    expect(r).toEqual({
      status: 403,
      body: {
        success: false,
        error: pendingDeletionError('import recipes'),
        errorCode: 'ACCOUNT_PENDING_DELETION',
      },
    });
    expect(await snapshot()).toEqual(before);
  });

  it('discoverRecipes returns the recipes saved before a mid-batch refusal', async () => {
    state.discoverUrls = [
      { url: 'https://example.test/a', title: 'A' },
      { url: 'https://example.test/b', title: 'B' },
    ];
    // The deletion is requested inside the second recipe insert.
    const original = client.query.bind(client);
    let inserts = 0;
    vi.spyOn(client, 'query').mockImplementation((async (t: string, ...rest: unknown[]) => {
      if (insertsRecipe(String(t)) && ++inserts === 2) {
        await original('UPDATE users SET deletion_requested_at = now() WHERE id = $1', [NORMAL]);
      }
      return (original as (...a: unknown[]) => unknown)(t, ...rest);
    }) as typeof client.query);
    state.userId = NORMAL;

    const result = await discoverRecipes('stew', { maxResults: 2 });

    const stored = await rows('SELECT id FROM recipes WHERE user_id = $1', [NORMAL]);
    expect(stored).toHaveLength(1);
    expect(result).toMatchObject({
      success: false,
      error: pendingDeletionError('save discovered recipes'),
      stats: { saved: 1 },
    });
    expect(result.recipes.map((r) => r.id)).toEqual([stored[0].id]);
  }, 15_000);
});

describe('#220 insertUnlessPendingDeletion matches drizzle .values().returning()', () => {
  type Db = {
    insert: (t: unknown) => {
      values: (v: unknown) => { returning: () => Promise<Array<Record<string, unknown>>> };
    };
  };
  const strip = (r: Record<string, unknown> | null) => {
    const { id: _id, created_at: _c, updated_at: _u, slug: _s, ...rest } = r ?? {};
    return rest;
  };

  it('into recipes, with the license enum, text enums, decimals and timestamps', async () => {
    const values = (id: string, slug: string): typeof schema.recipes.$inferInsert => ({
      id,
      slug,
      user_id: NORMAL,
      name: 'Round trip',
      ingredients: '["a"]',
      instructions: '["b"]',
      difficulty: 'medium',
      license: 'CC_BY_SA',
      sweetness_level: 'rich',
      serving_temperature: 'cold',
      moderation_status: 'approved',
      confidence_score: '0.75',
      system_rating: '4.5',
      discovery_date: new Date('2026-01-02T03:04:05.000Z'),
      published_date: new Date('2026-01-03T00:00:00.000Z'),
      qa_status: 'validated',
      instruction_metadata_version: '1.0.0',
      is_meal_prep_friendly: true,
      like_count: 7,
    });

    const [viaDrizzle] = await (state.db as Db)
      .insert(schema.recipes)
      .values(values('eeeeeeee-0000-4000-8000-00000000000e', 'drizzle-slug'))
      .returning();
    const { row: viaGuard } = await insertUnlessPendingDeletion(
      schema.recipes,
      values('ffffffff-0000-4000-8000-00000000000f', 'guard-slug'),
      NORMAL
    );

    expect(viaGuard).not.toBeNull();
    expect(strip(viaGuard)).toEqual(strip(viaDrizzle));
    expect(viaGuard?.license).toBe('CC_BY_SA');
    expect(viaGuard?.discovery_date).toEqual(new Date('2026-01-02T03:04:05.000Z'));
  });

  it('into recipes with only required columns: defaults and $defaultFn id apply alike', async () => {
    const values = { user_id: LEGACY, name: 'Bare', ingredients: '[]', instructions: '[]' };

    const [viaDrizzle] = await (state.db as Db).insert(schema.recipes).values(values).returning();
    const { row: viaGuard } = await insertUnlessPendingDeletion(schema.recipes, values, LEGACY);

    expect(strip(viaGuard)).toEqual(strip(viaDrizzle));
    expect(viaGuard?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(viaGuard?.id).not.toBe(viaDrizzle.id);
  });

  // #220: an enum whose name needs quoting or a schema, and a generated-always column.
  const kitchen = pgSchema('kitchen');
  const course = kitchen.enum('Course', ['Starter', 'Main']);
  const mood = pgEnum('Mood', ['Calm', 'Busy']);
  const probe = pgTable('guard_probe', {
    id: text('id').primaryKey(),
    user_id: text('user_id').notNull(),
    course: course('course').notNull(),
    mood: mood('mood'),
    n: integer('n').notNull(),
    doubled: integer('doubled').generatedAlwaysAs(sql`n * 2`),
  });

  it('casts to a quoted, schema-qualified enum and skips a generated column', async () => {
    await client.exec(`
      DROP TABLE IF EXISTS guard_probe; DROP TYPE IF EXISTS "Mood"; DROP SCHEMA IF EXISTS kitchen CASCADE;
      CREATE SCHEMA kitchen; CREATE TYPE kitchen."Course" AS ENUM ('Starter', 'Main');
      CREATE TYPE "Mood" AS ENUM ('Calm', 'Busy');
      CREATE TABLE guard_probe (id text PRIMARY KEY, user_id text NOT NULL,
        course kitchen."Course" NOT NULL, mood "Mood", n integer NOT NULL,
        doubled integer GENERATED ALWAYS AS (n * 2) STORED);`);
    // A spread of a read row carries the generated column; `.values()` drops it.
    const values = (id: string) =>
      ({ id, user_id: NORMAL, course: 'Main', mood: 'Busy', n: 4, doubled: 99 }) as never;

    const [viaDrizzle] = await (state.db as Db).insert(probe).values(values('a')).returning();
    const { row: viaGuard } = await insertUnlessPendingDeletion(probe, values('b'), NORMAL);

    expect(viaGuard).toEqual({ ...viaDrizzle, id: 'b' });
    expect(viaGuard).toMatchObject({ course: 'Main', mood: 'Busy', doubled: 8 });
  });
});
