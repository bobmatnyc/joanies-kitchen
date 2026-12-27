// @vitest-environment node
/**
 * V1.1 shopping list pages: only the owner reads or writes a list, ticks are
 * stored, and new lists are counted per user. Real pages, server actions,
 * suspension read and limits against PGlite; only the Auth.js cookie is faked.
 */

import type { PGlite } from '@electric-sql/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  db: undefined as unknown,
  userId: null as string | null,
  beforeUpdate: null as (() => Promise<unknown>) | null,
}));

vi.mock('@/auth', () => ({
  auth: async () => (state.userId ? { user: { id: state.userId } } : null),
}));
vi.mock('@/lib/auth-env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-env')>()),
  isAuthConfigured: () => true,
}));
vi.mock('@/lib/auth-users', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-users')>()),
  getUserAdminFlag: async () => false,
}));
vi.mock('@/lib/db', () => ({
  get db() {
    return state.db;
  },
}));
vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (fn: unknown) => fn,
}));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import { renderToStaticMarkup } from 'react-dom/server';
import {
  generateShoppingList,
  generateShoppingListFromCollection,
  updateShoppingList,
} from '@/app/actions/meals';
import { setShoppingListItemsChecked } from '@/app/actions/shopping-lists';
import ShoppingListPage from '@/app/shopping-lists/[id]/page';
import ShoppingListsPage from '@/app/shopping-lists/page';
import { pendingDeletionRefusal } from '@/lib/account-deletion/guarded-insert';
import { users } from '@/lib/db/auth-schema';
import * as schema from '@/lib/db/schema';
import { usageCounters } from '@/lib/db/usage-counters-schema';
import { collectionRecipes, collections } from '@/lib/db/user-discovery-schema';
import { parseShoppingListItems } from '@/lib/meals/type-guards';
import { MEMBER_LIMITS } from '@/lib/rate-limit/limits';
import { createVisibilityDb } from './recipe-visibility-db';

const OWNER = 'user_owner';
const OTHER = 'user_other';
const LIST = 'cccccccc-0000-4000-8000-000000000001';
const MISSING = 'cccccccc-0000-4000-8000-000000000009';
const MEAL = '22222222-0000-4000-8000-000000000001';
const COLLECTION = '33333333-0000-4000-8000-000000000001';
const RECIPE = 'bbbbbbbb-0000-4000-8000-000000000001';
const FLOUR = { index: 0, name: 'flour' };
const MILK = { index: 1, name: 'milk' };

let client: PGlite;

const item = (name: string) => ({
  name,
  quantity: 1,
  unit: 'cup',
  category: 'other',
  checked: false,
  from_recipes: [],
});
const rows = async (query: string, params: unknown[] = []) =>
  (await client.query(query, params)).rows as Record<string, unknown>[];
const stored = async () => {
  const [row] = await rows('SELECT items FROM shopping_lists WHERE id = $1', [LIST]);
  return JSON.parse(String(row.items)).map((i: { checked: boolean }) => i.checked) as boolean[];
};
const openPage = (id = LIST) => ShoppingListPage({ params: Promise.resolve({ id }) });
const tick = (
  targets: Array<{ index: number; name: string; unit?: string }> = [FLOUR],
  checked = true
) => setShoppingListItemsChecked({ id: LIST, targets, checked });
const suspend = (userId: string) =>
  client.exec(`INSERT INTO user_suspensions (id, suspended_user_id, reason, suspended_at, suspended_by)
    VALUES ('s1', '${userId}', 'spam', now(), 'admin')`);

/** Puts one recipe with these ingredient lines in the meal and in the collection. */
const cookWith = async (lines: string[]) => {
  await rows(
    `INSERT INTO recipes (id, user_id, name, ingredients, instructions, is_public, moderation_status)
     VALUES ($1, $2, 'Soup', $3, '[]', true, 'approved')`,
    [RECIPE, OWNER, JSON.stringify(lines)]
  );
  await client.exec(`INSERT INTO meal_recipes (meal_id, recipe_id, course_category, display_order)
      VALUES ('${MEAL}', '${RECIPE}', 'main', 0);
    INSERT INTO collection_recipes (collection_id, recipe_id) VALUES ('${COLLECTION}', '${RECIPE}');`);
};

beforeAll(async () => {
  const tables = { ...schema, users, usageCounters, collections, collectionRecipes };
  const built = await createVisibilityDb(
    [
      users,
      schema.recipes,
      schema.meals,
      schema.mealRecipes,
      schema.shoppingLists,
      schema.ingredients,
      collections,
      collectionRecipes,
      usageCounters,
    ],
    tables,
    { constraints: true }
  );
  client = built.client;
  // Runs `beforeUpdate` once between an action's read and its write.
  state.db = new Proxy(built.db, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (key !== 'update' || !state.beforeUpdate) {
        return typeof value === 'function' ? value.bind(target) : value;
      }
      const race = state.beforeUpdate;
      state.beforeUpdate = null;
      return (table: never) => ({
        set: (values: never) => ({
          where: (condition: never) => ({
            returning: async (fields: never) => {
              await race();
              return target.update(table).set(values).where(condition).returning(fields);
            },
          }),
        }),
      });
    },
  });
});

afterAll(async () => {
  await client?.close();
});

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await client.exec(`DELETE FROM usage_counters; DELETE FROM shopping_lists; DELETE FROM meal_recipes;
    DELETE FROM collection_recipes; DELETE FROM recipes; DELETE FROM meals; DELETE FROM collections; DELETE FROM user_suspensions; DELETE FROM users;
    INSERT INTO users (id, name, email) VALUES
      ('${OWNER}', 'O', 'o@x.test'), ('${OTHER}', 'T', 't@x.test');
    INSERT INTO meals (id, user_id, name, is_public) VALUES ('${MEAL}', '${OWNER}', 'Dinner', true);
    INSERT INTO collections (id, user_id, name, slug, is_public)
      VALUES ('${COLLECTION}', '${OWNER}', 'Soups', 'soups', true);`);
  await rows(
    `INSERT INTO shopping_lists (id, user_id, meal_id, name, items, status)
     VALUES ($1, $2, $3, 'Secret feast list', $4, 'draft')`,
    [LIST, OWNER, MEAL, JSON.stringify([item('flour'), item('milk')])]
  );
  state.userId = OWNER;
});

afterEach(() => {
  vi.restoreAllMocks();
  state.beforeUpdate = null;
});

describe('/shopping-lists/[id]', () => {
  it('the owner opens the list', async () => {
    expect(renderToStaticMarkup(await openPage())).toContain('Secret feast list');
  });

  it.each([
    ["another user's list", OTHER, LIST],
    ['a missing list', OWNER, MISSING],
    ['a malformed id', OWNER, 'not-an-id'],
  ])('%s is not found', async (_, user, id) => {
    state.userId = user;
    await expect(openPage(id)).rejects.toThrow('NOT_FOUND');
  });

  it('a signed-out visitor goes to sign-in, for an existing and a missing list alike', async () => {
    state.userId = null;
    for (const id of [LIST, MISSING]) {
      await expect(openPage(id)).rejects.toThrow(
        `REDIRECT:/sign-in?callbackUrl=${encodeURIComponent(`/shopping-lists/${id}`)}`
      );
    }
  });

  it('a database failure is an error, not "not found"', async () => {
    await client.exec('ALTER TABLE shopping_lists RENAME TO shopping_lists_gone;');
    try {
      const error = await openPage().then(
        () => null,
        (e: Error) => e
      );
      expect(error).toBeInstanceOf(Error);
      expect(error?.message).not.toBe('NOT_FOUND');
    } finally {
      await client.exec('ALTER TABLE shopping_lists_gone RENAME TO shopping_lists;');
    }
  });
});

describe('/shopping-lists', () => {
  it('shows the owner their lists, each linked to its own address', async () => {
    const html = renderToStaticMarkup(await ShoppingListsPage());
    expect(html).toContain(`href="/shopping-lists/${LIST}"`);
    expect(html).toContain('0 of 2 items ticked');
  });

  it('shows another user the empty state and none of the owner lists', async () => {
    state.userId = OTHER;
    const html = renderToStaticMarkup(await ShoppingListsPage());
    expect(html).toContain('No shopping lists yet');
    expect(html).not.toContain('Secret feast list');
  });

  it('sends a signed-out visitor to sign-in', async () => {
    state.userId = null;
    await expect(ShoppingListsPage()).rejects.toThrow('REDIRECT:/sign-in');
  });
});

describe('setShoppingListItemsChecked', () => {
  it('stores a tick, and the page and the overview read it back', async () => {
    expect(await tick()).toEqual({ success: true });
    expect(await stored()).toEqual([true, false]);
    expect(renderToStaticMarkup(await openPage())).toContain('1 of 2 items ticked');
    expect(renderToStaticMarkup(await ShoppingListsPage())).toContain('1 of 2 items ticked');

    expect(await tick([FLOUR], false)).toEqual({ success: true });
    expect(await stored()).toEqual([false, false]);
  });

  it('keeps a tick another tab saves between the read and the write', async () => {
    state.beforeUpdate = () => tick([MILK]);
    expect(await tick([FLOUR])).toEqual({ success: true });
    expect(await stored()).toEqual([true, true]);
  });

  it('refuses a position that now holds another item', async () => {
    expect(await tick([{ index: 1, name: 'flour' }])).toMatchObject({ success: false });
    expect(await stored()).toEqual([false, false]);
  });

  describe('with two items of the same name', () => {
    const cups = { ...item('flour'), quantity: 2, unit: 'cups' };
    const grams = { ...item('flour'), quantity: 100, unit: 'g' };
    const store = (items: unknown[]) =>
      rows('UPDATE shopping_lists SET items = $1', [JSON.stringify(items)]);
    const itemsNow = async () =>
      JSON.parse(String((await rows('SELECT items FROM shopping_lists'))[0].items));

    it('ticks only the one at the position', async () => {
      await store([cups, grams]);
      expect(await tick([{ index: 1, name: 'flour', unit: 'g' }])).toEqual({ success: true });
      expect(await itemsNow()).toEqual([cups, { ...grams, checked: true }]);
    });

    it('refuses the tick when the two have changed places', async () => {
      await store([grams, cups]);
      expect(await tick([{ index: 1, name: 'flour', unit: 'g' }])).toMatchObject({
        success: false,
      });
      expect(await itemsNow()).toEqual([grams, cups]);
    });
  });

  it.each([
    ['another user', OTHER, 'Shopping list not found'],
    ['a signed-out visitor', null, 'Unauthorized'],
  ])('%s writes nothing', async (_, user, error) => {
    state.userId = user;
    expect(await tick()).toMatchObject({ success: false, error });
    expect(await updateShoppingList(LIST, { name: 'Taken' })).toMatchObject({
      success: false,
      error,
    });
    expect(await rows('SELECT name FROM shopping_lists')).toEqual([{ name: 'Secret feast list' }]);
    expect(await stored()).toEqual([false, false]);
  });

  it('a database error is a refusal with a fixed message', async () => {
    await client.exec('ALTER TABLE shopping_lists RENAME TO shopping_lists_gone;');
    try {
      expect(await tick()).toEqual({ success: false, error: 'Please try again.' });
    } finally {
      await client.exec('ALTER TABLE shopping_lists_gone RENAME TO shopping_lists;');
    }
    expect(await stored()).toEqual([false, false]);
  });

  it('gives up as busy when another write lands before each of five attempts', async () => {
    let writes = 0;
    const race = async () => {
      writes++;
      state.beforeUpdate = race;
      await rows('UPDATE shopping_lists SET items = $1', [
        JSON.stringify([item('flour'), { ...item('milk'), quantity: writes + 1 }]),
      ]);
    };
    state.beforeUpdate = race;
    expect(await tick()).toEqual({
      success: false,
      error: 'The list is busy. Please try again.',
    });
    expect(writes).toBe(5);
    expect(await stored()).toEqual([false, false]);
  });

  it('a suspended owner writes nothing', async () => {
    await suspend(OWNER);
    expect(await tick()).toMatchObject({ success: false, error: 'Unauthorized' });
    expect(await stored()).toEqual([false, false]);
  });

  it.each([
    ['a tick', () => tick()],
    ['a list update', () => updateShoppingList(LIST, { status: 'completed' })],
  ])('a suspension that lands during %s stops the write', async (_, write) => {
    state.beforeUpdate = () => suspend(OWNER);
    expect(await write()).toMatchObject({ success: false });
    expect(await rows('SELECT status FROM shopping_lists')).toEqual([{ status: 'draft' }]);
    expect(await stored()).toEqual([false, false]);
  });
});

describe('a stored list with an unreadable item in the middle', () => {
  const BAD = { name: 'cream', quantity: null, checked: false, extra: 'kept' };
  const itemsNow = async () =>
    JSON.parse(String((await rows('SELECT items FROM shopping_lists'))[0].items));

  beforeEach(async () => {
    await rows('UPDATE shopping_lists SET items = $1', [
      JSON.stringify([item('flour'), BAD, item('milk')]),
    ]);
  });

  it('shows the readable items on the page and counts them in the overview', async () => {
    const html = renderToStaticMarkup(await openPage());
    expect(html).toContain('flour');
    expect(html).toContain('milk');
    expect(html).toContain('0 of 2 items ticked');
    expect(renderToStaticMarkup(await ShoppingListsPage())).toContain('0 of 2 items ticked');
  });

  it('a tick and a completion leave the unreadable item as it was', async () => {
    expect(await tick([{ index: 2, name: 'milk' }])).toEqual({ success: true });
    expect(await updateShoppingList(LIST, { status: 'completed' })).toMatchObject({
      success: true,
    });
    expect(await itemsNow()).toEqual([item('flour'), BAD, { ...item('milk'), checked: true }]);
  });
});

describe.each([
  ['a meal', () => generateShoppingList({ mealId: MEAL })],
  ['a collection', () => generateShoppingListFromCollection({ mealId: COLLECTION })],
])('a new list from %s', (_, generate) => {
  it('belongs to the caller and opens at its own address', async () => {
    state.userId = OTHER;
    const result = await generate();
    if (!result.success || !('data' in result) || !result.data) throw new Error('no list made');
    expect(result.data.user_id).toBe(OTHER);
    await expect(openPage(result.data.id)).resolves.toBeTruthy();
  });

  it('is refused over the member limit', async () => {
    const hourly = MEMBER_LIMITS['shopping-list'].rules[1].limit;
    for (let i = 0; i < hourly; i++) expect((await generate()).success).toBe(true);
    expect(await generate()).toMatchObject({ success: false, errorCode: 'RATE_LIMITED' });
    expect(await rows('SELECT count(*)::int AS n FROM shopping_lists')).toEqual([
      { n: hourly + 1 },
    ]);
  });

  it('is refused for a suspended user', async () => {
    await suspend(OWNER);
    expect(await generate()).toMatchObject({ success: false });
    expect(await rows('SELECT count(*)::int AS n FROM shopping_lists')).toEqual([{ n: 1 }]);
  });

  it('can be read when lines have no name or an impossible quantity', async () => {
    await cookWith([
      'salt',
      '(for the sauce)',
      '1/0 cup milk',
      '2 cups milk',
      'to taste',
      '1 cup (optional)',
      ' ',
    ]);
    const result = await generate();
    if (!result.success || !('data' in result) || !result.data) throw new Error('no list made');

    const items = parseShoppingListItems(String(result.data.items));
    expect(items.map(({ name, quantity, unit }) => [name, quantity, unit])).toEqual([
      ['salt', 0, ''],
      ['milk', 2, 'cups'],
      ['(for the sauce)', 0, ''],
      ['to taste', 0, ''],
      ['1 cup (optional)', 0, ''],
    ]);
  });

  it('keeps one ingredient in cups and in grams as two items, and both open', async () => {
    await cookWith(['2 cups flour', '100 g flour', '1 cup flour', '2 eggs', 'salt to taste']);
    const result = await generate();
    if (!result.success || !('data' in result) || !result.data) throw new Error('no list made');

    const items = parseShoppingListItems(String(result.data.items));
    expect(items.map((i) => [i.name, i.quantity, i.unit, i.from_recipes])).toEqual([
      ['flour', 3, 'cups', [RECIPE]],
      ['flour', 100, 'g', [RECIPE]],
      ['eggs', 2, 'pieces', [RECIPE]],
      ['salt', 0, '', [RECIPE]],
    ]);
    expect(renderToStaticMarkup(await openPage(result.data.id))).toContain('0 of 4 items ticked');
  });

  it('leaves out both items of a name that is not bought', async () => {
    await cookWith(['2 cups water', '100 g water', '1 cup milk']);
    await rows(
      `INSERT INTO ingredients (name, display_name, category, is_purchaseable)
       VALUES ('water', 'Water', 'other', false)`
    );
    try {
      const result = await generate();
      if (!result.success || !('data' in result) || !result.data) throw new Error('no list made');
      const items = parseShoppingListItems(String(result.data.items));
      expect(items.map((i) => i.name)).toEqual(['milk']);
    } finally {
      await client.exec('DELETE FROM ingredients;');
    }
  });

  it('stores quantity 0 for "1/0 cup milk"', async () => {
    await cookWith(['1/0 cup milk']);
    const result = await generate();
    if (!result.success || !('data' in result) || !result.data) throw new Error('no list made');
    expect(parseShoppingListItems(String(result.data.items))).toMatchObject([
      { name: 'milk', quantity: 0, unit: 'cup' },
    ]);
  });

  it('is refused for an account pending deletion, and does not use up the limit', async () => {
    await rows('UPDATE users SET deletion_requested_at = now() WHERE id = $1', [OWNER]);
    expect(await generate()).toEqual(pendingDeletionRefusal('generate shopping lists'));
    expect(await rows('SELECT count(*)::int AS n FROM shopping_lists')).toEqual([{ n: 1 }]);
    const counts = await rows('SELECT * FROM usage_counters');
    expect(counts.filter((c) => Number(c.count) > 0)).toEqual([]);
  });
});
