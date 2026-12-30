// @vitest-environment node
/**
 * An owner's change to the content of an approved recipe waits for review. The
 * database decides in the same write, on the row as it is at that moment.
 */
import type { PGlite } from '@electric-sql/pglite';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const OWNER = 'user_owner';
const ADMIN = 'user_admin';
const ID = 'aaaaaaaa-0000-4000-8000-00000000000a';
const FLAG = 'cccccccc-0000-4000-8000-00000000000c';

const state = vi.hoisted(() => ({
  db: undefined as unknown,
  userId: null as string | null,
  /** Runs once after updateRecipe read the row and before it writes. */
  duringEdit: null as null | (() => Promise<unknown>),
}));

vi.mock('@/lib/session-user', () => ({
  getSessionUserId: async () => state.userId,
  getSessionUser: async () => (state.userId ? { id: state.userId } : null),
}));
vi.mock('@/lib/auth-users', () => ({
  getUserAdminFlag: async (userId: string) => {
    const hook = state.duringEdit;
    state.duringEdit = null;
    await hook?.();
    return userId === ADMIN;
  },
}));
vi.mock('@/lib/db', () => ({
  get db() {
    return state.db;
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('@/lib/api-auth/middleware', () => ({
  authenticateRequest: async () => ({
    authenticated: true,
    userId: state.userId,
    authType: 'session',
    scopes: ['*'],
  }),
  authHasAllScopes: () => true,
  authHasAnyScope: () => true,
}));

import { revalidatePath } from 'next/cache';
import { updateRecipeInstructions } from '@/app/actions/admin-edit';
import { actOnRecipeFlag } from '@/app/actions/flag-recipe';
import { approveRecipe, getRecipesByStatus, rejectRecipe } from '@/app/actions/moderation';
import {
  getRecipe,
  getRecipesPaginated,
  toggleRecipeVisibility,
  updateRecipe,
} from '@/app/actions/recipes';
import { PATCH } from '@/app/api/v1/recipes/[id]/route';
import * as schema from '@/lib/db/schema';
import { createVisibilityDb } from './recipe-visibility-db';

let client: PGlite;
const db = () => state.db as typeof import('@/lib/db').db;

type Status = 'approved' | 'pending' | 'rejected' | 'flagged';
const STORED = {
  id: ID,
  slug: 'soup',
  name: 'Soup',
  description: 'Warm',
  ingredients: '["salt"]',
  instructions: '["Boil"]',
  images: '["https://example.com/a.jpg"]',
  image_url: 'https://example.com/a.jpg',
  video_url: 'https://example.com/v',
  source: 'Grandma',
  cuisine: 'French',
  tags: '["winter"]',
  nutrition_info: '{"calories":1}',
};

async function seed(moderation_status: Status, user_id = OWNER, is_public = true) {
  await client.exec('DELETE FROM "recipes"; DELETE FROM "recipe_flags";');
  await db()
    .insert(schema.recipes)
    .values({
      ...STORED,
      user_id,
      is_public,
      moderation_status,
      moderated_at: moderation_status === 'pending' ? null : new Date('2026-01-01T00:00:00Z'),
      updated_at: new Date('2026-01-01T00:00:00Z'),
    });
}

async function status() {
  const result = await client.query<{ moderation_status: string }>(
    'SELECT moderation_status FROM recipes'
  );
  return result.rows[0].moderation_status;
}

async function editAsOwner(changes: Record<string, unknown>) {
  state.userId = OWNER;
  const result = await updateRecipe(ID, changes as never);
  expect(result.success).toBe(true);
  return status();
}

async function queued() {
  state.userId = ADMIN;
  return (await getRecipesByStatus('pending')).data?.[0];
}

beforeAll(async () => {
  const made = await createVisibilityDb([schema.recipes, schema.recipeFlags], schema, {
    constraints: true,
  });
  client = made.client;
  state.db = made.db;
});
afterAll(async () => client?.close());
beforeEach(async () => {
  vi.clearAllMocks();
  state.duringEdit = null;
  await seed('approved');
});

describe("an owner's edit of an approved recipe", () => {
  it.each([
    ['name', 'Stew'],
    ['description', 'Hot'],
    ['ingredients', '["pepper"]'],
    ['instructions', '["Fry"]'],
    ['images', '["https://example.com/b.jpg"]'],
    ['image_url', 'https://example.com/b.jpg'],
    ['video_url', null],
    ['source', 'Aunt'],
    ['cuisine', 'Any text'],
    ['tags', '["any text"]'],
    ['nutrition_info', '{"calories":2}'],
  ])('waits for review when %s changes', async (field, value) => {
    expect(await editAsOwner({ [field]: value })).toBe('pending');
  });

  it('stays approved when no content changes', async () => {
    const { id: _id, slug: _slug, ...content } = STORED;
    const sameList = { ...content, tags: '[ "winter" ]' };
    expect(await editAsOwner({ ...sameList, prep_time: 5, servings: 2 })).toBe('approved');
    expect(await editAsOwner({ is_public: false })).toBe('approved');
  });

  it.each([null, '', '[]', '{}'])('stays approved when a blank list replaces %j', async (empty) => {
    await db().update(schema.recipes).set({ tags: empty, images: empty, nutrition_info: empty });
    expect(await editAsOwner({ tags: '[]', images: '[]', nutrition_info: '{}' })).toBe('approved');
  });

  it('stays approved when only the key order of an object changes', async () => {
    await db().update(schema.recipes).set({ nutrition_info: '{"a":1,"b":{"c":2,"d":3}}' });
    expect(await editAsOwner({ nutrition_info: '{"b":{"d":3,"c":2},"a":1}' })).toBe('approved');
  });

  it('ignores a status in the request', async () => {
    expect(await editAsOwner({ name: 'Stew', moderation_status: 'approved' })).toBe('pending');
  });

  it('a private recipe follows the same rule, so it is reviewed before it is public', async () => {
    await seed('approved', OWNER, false);
    expect(await editAsOwner({ name: 'Stew' })).toBe('pending');
  });

  it('applies through the API', async () => {
    state.userId = OWNER;
    const request = new NextRequest(`http://localhost/api/v1/recipes/${ID}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: 'Stew' }),
    });
    const response = await PATCH(request, { params: Promise.resolve({ id: ID }) } as never);
    expect(response.status).toBe(200);
    expect(await status()).toBe('pending');
  });

  it('leaves the lists at once, stays with its owner, and is marked in the queue', async () => {
    await editAsOwner({ name: 'Stew' });
    expect((await getRecipe(ID)).success).toBe(true);
    expect(vi.mocked(revalidatePath).mock.calls.flat()).toContain('/recipes/top-50');
    state.userId = null;
    expect((await getRecipe(ID)).success).toBe(false);
    expect((await getRecipesPaginated({})).data?.recipes).toEqual([]);
    expect(await queued()).toMatchObject({ name: 'Stew', moderated_at: expect.any(Date) });
  });
});

it.each(['pending', 'rejected', 'flagged'] as const)('an edit keeps the status %s', async (s) => {
  await seed(s);
  expect(await editAsOwner({ name: 'Stew' })).toBe(s);
});

describe("an admin's edit keeps the recipe approved", () => {
  it('of their own recipe', async () => {
    await seed('approved', ADMIN);
    state.userId = ADMIN;
    expect((await updateRecipe(ID, { name: 'Stew' })).success).toBe(true);
    expect(await status()).toBe('approved');
  });

  it('with the inline editor', async () => {
    state.userId = ADMIN;
    expect((await updateRecipeInstructions(ID, ['Fry'])).success).toBe(true);
    expect(await status()).toBe('approved');
  });
});

describe('an edit and an approval at the same time', () => {
  it('an approval during an edit does not approve the changed content', async () => {
    await seed('pending');
    state.duringEdit = () => client.exec(`UPDATE recipes SET moderation_status = 'approved'`);
    expect(await editAsOwner({ name: 'Stew' })).toBe('pending');
  });

  it('two edits at once leave the recipe pending', async () => {
    state.userId = OWNER;
    await Promise.all([
      updateRecipe(ID, { name: 'Stew' }),
      updateRecipe(ID, { name: 'Soup', description: 'Hot' }),
    ]);
    expect(await status()).toBe('pending');
  });

  it('an approval of an older version is refused; one of the current version is stored', async () => {
    await seed('pending');
    const seen = (await queued())?.content_version as string;
    await editAsOwner({ name: 'Stew' });

    state.userId = ADMIN;
    expect(await approveRecipe(ID, seen)).toMatchObject({
      success: false,
      error: expect.stringMatching(/changed after you opened it/),
    });
    expect(await status()).toBe('pending');

    const current = (await queued())?.content_version as string;
    state.userId = ADMIN;
    expect((await approveRecipe(ID, current)).success).toBe(true);
    expect(await status()).toBe('approved');
  });
});

describe('unhide from the report queue', () => {
  const act = async (action: 'hide' | 'unhide') => {
    state.userId = ADMIN;
    expect((await actOnRecipeFlag(FLAG, action)).success).toBe(true);
  };
  const report = () =>
    db()
      .insert(schema.recipeFlags)
      .values({ id: FLAG, recipe_id: ID, user_id: 'x', reason: 'spam', status: 'pending' });

  it('approves unchanged content', async () => {
    await report();
    await act('hide');
    await act('unhide');
    expect(await status()).toBe('approved');
  });

  it('sends content that changed while hidden to review', async () => {
    await report();
    await act('hide');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await editAsOwner({ name: 'Stew' })).toBe('rejected');
    await act('unhide');
    expect(await status()).toBe('pending');
  });

  it('sends a rejected edit to review, also when its owner makes it public', async () => {
    await report();
    await editAsOwner({ name: 'Stew' });
    state.userId = ADMIN;
    expect((await rejectRecipe(ID, 'Not a recipe')).success).toBe(true);
    await act('unhide');
    expect(await status()).toBe('pending');

    state.userId = OWNER;
    expect((await toggleRecipeVisibility(ID)).success).toBe(true);
    state.userId = null;
    expect((await getRecipe(ID)).success).toBe(false);
    expect((await queued())?.name).toBe('Stew');
  });

  it('sends content that was waiting when it was hidden to review', async () => {
    await report();
    await editAsOwner({ name: 'Stew' });
    await act('hide');
    await act('unhide');
    expect(await status()).toBe('pending');
  });
});
