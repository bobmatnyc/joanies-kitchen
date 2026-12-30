// @vitest-environment node
/**
 * V1.1 waste dashboard: recording an item as used or thrown away, and the
 * totals read back from it, over PGlite.
 *
 * PGlite has one connection, so two calls never hold row locks at the same
 * time. The double-submission tests interleave the calls between statements,
 * which is where the former read-then-write code counted twice.
 */

import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const ME = 'cook';
const OTHER = 'neighbour';
const MILK = '22222222-0000-4000-8000-000000000001';
const EGGS = '22222222-0000-4000-8000-000000000002';
const ITEM = '11111111-0000-4000-8000-000000000001';
const ITEM_2 = '11111111-0000-4000-8000-000000000002';
const NOW = new Date('2026-12-26T10:15:00Z');

const state = vi.hoisted(() => ({ db: undefined as unknown, userId: null as string | null }));

vi.mock('@/lib/session-user', () => ({
  getSessionUserId: async () => state.userId,
  getSessionUser: async () => (state.userId ? { id: state.userId } : null),
}));
vi.mock('@/lib/auth-users', () => ({ getUserAdminFlag: async () => false }));
vi.mock('@/lib/db', () => ({
  get db() {
    return state.db;
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

import {
  deleteInventoryItem,
  getUserInventory,
  markItemAsUsed,
  markItemAsWasted,
  updateInventoryItem,
} from '@/app/actions/inventory';
import { users } from '@/lib/db/auth-schema';
import { ingredients } from '@/lib/db/ingredients-schema';
import { inventoryItems, inventoryUsageLog, wasteTracking } from '@/lib/db/inventory-schema';
import { usageCounters } from '@/lib/db/usage-counters-schema';
import { getWasteTotals, monthRange } from '@/lib/inventory/waste-totals';
import { createVisibilityDb } from './recipe-visibility-db';

let client: PGlite;
let db: Awaited<ReturnType<typeof createVisibilityDb>>['db'];

const addItem = (over: Partial<typeof inventoryItems.$inferInsert> = {}) =>
  db.insert(inventoryItems).values({
    id: ITEM,
    user_id: ME,
    ingredient_id: MILK,
    storage_location: 'fridge',
    quantity: '2',
    unit: 'litres',
    acquisition_date: new Date('2026-12-20T00:00:00Z'),
    ...over,
  });

const thrownAwayAt = (wasted_at: string, over: Partial<typeof wasteTracking.$inferInsert> = {}) =>
  db.insert(wasteTracking).values({
    user_id: ME,
    ingredient_id: MILK,
    outcome: 'expired',
    wasted_at: new Date(wasted_at),
    ...over,
  });

/** [used, thrown away] item counts of `userId`, this month and in total. */
async function counts(userId = ME) {
  const { month, total } = await getWasteTotals(userId, NOW);
  return {
    month: [month.used.items, month['thrown-away'].items],
    total: [total.used.items, total['thrown-away'].items],
  };
}

const NOTHING = { month: [0, 0], total: [0, 0] };
const ONE_USED = { month: [1, 0], total: [1, 0] };
const ONE_THROWN_AWAY = { month: [0, 1], total: [0, 1] };

beforeAll(async () => {
  const tables = {
    users,
    ingredients,
    inventoryItems,
    inventoryUsageLog,
    wasteTracking,
    usageCounters,
  };
  const built = await createVisibilityDb(Object.values(tables), tables, { constraints: true });
  client = built.client;
  db = built.db;
  state.db = built.db;
  // The two rules of `inventory-schema.ts` that decide what a deleted item takes with it.
  await client.exec(`
    ALTER TABLE inventory_usage_log ADD FOREIGN KEY (inventory_item_id)
      REFERENCES inventory_items(id) ON DELETE CASCADE;
    ALTER TABLE waste_tracking ADD FOREIGN KEY (inventory_item_id)
      REFERENCES inventory_items(id) ON DELETE SET NULL;
  `);
  await db.insert(ingredients).values([
    { id: MILK, name: 'milk', display_name: 'Milk' },
    { id: EGGS, name: 'eggs', display_name: 'Eggs' },
  ]);
});

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await client.exec(
    'DELETE FROM waste_tracking; DELETE FROM inventory_items; DELETE FROM usage_counters; DELETE FROM users; DELETE FROM user_suspensions;'
  );
  state.userId = ME;
});

afterAll(async () => {
  vi.useRealTimers();
  await client?.close();
});

describe('each action changes its own total by one item', () => {
  it('used', async () => {
    await addItem({ quantity: '12', unit: 'pieces' });
    expect(await markItemAsUsed(ITEM, 12)).toEqual({
      success: true,
      data: { remaining_quantity: 0 },
    });
    expect(await counts()).toEqual(ONE_USED);
  });

  it('thrown away, with the reason and the days owned', async () => {
    await addItem();
    expect(await markItemAsWasted(ITEM, 'spoiled')).toEqual({
      success: true,
      data: { days_owned: 6 },
    });
    expect(await counts()).toEqual(ONE_THROWN_AWAY);
    const { recent } = await getWasteTotals(ME, NOW);
    expect(recent).toMatchObject([
      { kind: 'thrown-away', name: 'Milk', reason: 'spoiled', at: NOW },
    ]);
  });

  it('a part-used item counts only when it is finished or thrown away', async () => {
    await addItem();
    await markItemAsUsed(ITEM, 1);
    expect(await counts()).toEqual(NOTHING);
    await markItemAsWasted(ITEM, 'expired');
    expect(await counts()).toEqual(ONE_THROWN_AWAY);
  });

  it('an item finished in two uses counts once', async () => {
    await addItem();
    await markItemAsUsed(ITEM, 1);
    await markItemAsUsed(ITEM, 1);
    expect(await counts()).toEqual(ONE_USED);
  });

  it('an item closed through the API as composted is thrown away', async () => {
    await addItem();
    await markItemAsUsed(ITEM, 2, 'composted');
    expect(await counts()).toEqual(ONE_THROWN_AWAY);
  });

  it('the inventory list no longer offers a recorded item from its cache', async () => {
    await addItem();
    await getUserInventory();
    await markItemAsUsed(ITEM, 2);
    expect(await getUserInventory()).toMatchObject({ data: [{ id: ITEM, status: 'used' }] });
  });
});

describe('cost', () => {
  it('sums only the items with a cost, and says how many', async () => {
    await addItem({ cost_usd: '3.50' });
    await addItem({ id: ITEM_2, ingredient_id: EGGS });
    await markItemAsWasted(ITEM, 'expired');
    await markItemAsWasted(ITEM_2, 'expired');
    const { total } = await getWasteTotals(ME, NOW);
    expect(total['thrown-away']).toEqual({ items: 2, itemsWithCost: 1, costUsd: 3.5 });
    expect(total.used).toEqual({ items: 0, itemsWithCost: 0, costUsd: 0 });
  });
});

describe('double submission counts once', () => {
  const cases = [
    {
      name: 'used twice',
      second: () => markItemAsUsed(ITEM, 2),
      first: () => markItemAsUsed(ITEM, 2),
    },
    {
      name: 'thrown away twice',
      first: () => markItemAsWasted(ITEM, 'expired'),
      second: () => markItemAsWasted(ITEM, 'expired'),
    },
    {
      name: 'used and thrown away',
      first: () => markItemAsUsed(ITEM, 2),
      second: () => markItemAsWasted(ITEM, 'expired'),
    },
  ];
  for (const { name, first, second } of cases) {
    it(name, async () => {
      await addItem();
      const results = await Promise.all([first(), second()]);
      expect(results.filter((r) => r.success)).toHaveLength(1);
      expect(results.find((r) => !r.success)).toMatchObject({
        error: 'This item is already recorded as used or thrown away',
      });
      const { total } = await counts();
      expect(total[0] + total[1]).toBe(1);
    });
  }

  it('a recorded item cannot be reopened, and no update can close one', async () => {
    await addItem();
    expect(await updateInventoryItem(ITEM, { status: 'wasted' as never })).toMatchObject({
      success: false,
    });
    await markItemAsWasted(ITEM, 'expired');
    expect(await updateInventoryItem(ITEM, { status: 'fresh' })).toMatchObject({ success: false });
    expect(await counts()).toEqual(ONE_THROWN_AWAY);
  });
});

describe('ownership', () => {
  it("another user's item answers as a missing one and nothing is written", async () => {
    await addItem({ user_id: OTHER });
    for (const result of [await markItemAsUsed(ITEM, 2), await markItemAsWasted(ITEM, 'other')]) {
      expect(result).toEqual({ success: false, error: 'Inventory item not found' });
    }
    expect(await counts()).toEqual(NOTHING);
    expect(await counts(OTHER)).toEqual(NOTHING);
    expect(await db.select().from(inventoryItems)).toMatchObject([
      { status: 'fresh', quantity: '2.00' },
    ]);
  });

  it("a user's totals and latest items hold only their own", async () => {
    await addItem({ user_id: OTHER });
    state.userId = OTHER;
    await markItemAsUsed(ITEM, 2);
    await thrownAwayAt('2026-12-02T00:00:00Z', { user_id: OTHER });
    expect(await counts(OTHER)).toEqual({ month: [1, 1], total: [1, 1] });
    expect(await counts()).toEqual(NOTHING);
    expect((await getWasteTotals(ME, NOW)).recent).toEqual([]);
  });

  it('a signed-out caller is refused', async () => {
    await addItem();
    state.userId = null;
    expect(await markItemAsWasted(ITEM, 'other')).toEqual({
      success: false,
      error: 'Authentication required',
    });
    expect(await counts()).toEqual(NOTHING);
  });

  // The session read already refuses a suspended user; this is a save that started before it.
  it.each([
    [
      'suspended',
      `INSERT INTO user_suspensions (id, suspended_user_id, reason, suspended_at, suspended_by)
       VALUES ('s1', '${ME}', 'spam', now(), 'admin')`,
    ],
    [
      'waiting for deletion',
      `INSERT INTO users (id, deletion_requested_at) VALUES ('${ME}', now())`,
    ],
  ])('an account that is %s cannot write', async (_name, insert) => {
    await addItem();
    await client.exec(insert);
    expect(await markItemAsUsed(ITEM, 2)).toMatchObject({ success: false });
    expect(await markItemAsWasted(ITEM, 'other')).toMatchObject({ success: false });
    expect(await counts()).toEqual(NOTHING);
    expect(await db.select().from(inventoryItems)).toMatchObject([{ status: 'fresh' }]);
  });
});

describe('a refused or failed save changes no total', () => {
  it.each([
    ['inventory_usage_log', () => markItemAsUsed(ITEM, 2)],
    ['waste_tracking', () => markItemAsWasted(ITEM, 'expired')],
  ])('the %s row cannot be written: the item keeps its status', async (table, save) => {
    await addItem();
    await client.exec(`
      CREATE FUNCTION refuse_log() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'storage down'; END; $$ LANGUAGE plpgsql;
      CREATE TRIGGER refuse_log BEFORE INSERT ON ${table}
        FOR EACH ROW EXECUTE FUNCTION refuse_log();
    `);
    try {
      expect(await save()).toMatchObject({
        success: false,
        error: expect.stringMatching(/^Failed to mark item/),
      });
    } finally {
      await client.exec(`DROP TRIGGER refuse_log ON ${table}; DROP FUNCTION refuse_log();`);
    }
    expect(await db.select().from(inventoryItems)).toMatchObject([
      { status: 'fresh', quantity: '2.00' },
    ]);
    expect(await counts()).toEqual(NOTHING);
    // The unit of the member limit was given back, and the same item can be saved now.
    const used = await client.query<{ n: number }>(
      'SELECT max(count)::int AS n FROM usage_counters'
    );
    expect(used.rows[0].n).toBe(0);
    expect(await save()).toMatchObject({ success: true });
  });

  it('over the member limit', async () => {
    await addItem();
    await client.query(
      `INSERT INTO usage_counters (bucket, key, window_start, count)
       VALUES ('member:inventory-record:count:3600', $1, '2026-12-26T10:00:00Z', 200)`,
      [`user:${ME}`]
    );
    expect(await markItemAsWasted(ITEM, 'expired')).toMatchObject({ errorCode: 'RATE_LIMITED' });
    expect(await counts()).toEqual(NOTHING);
  });

  it('a note over the text limit', async () => {
    await addItem();
    expect(await markItemAsWasted(ITEM, 'expired', 'x'.repeat(1_001))).toMatchObject({
      errorCode: 'TEXT_TOO_LONG',
    });
    expect(await counts()).toEqual(NOTHING);
  });
});

describe('deleting an inventory item', () => {
  it('removes a used item from the totals and keeps a thrown-away one', async () => {
    await addItem();
    await addItem({ id: ITEM_2, ingredient_id: EGGS });
    await markItemAsUsed(ITEM, 2);
    await markItemAsWasted(ITEM_2, 'expired');
    expect(await counts()).toEqual({ month: [1, 1], total: [1, 1] });
    await deleteInventoryItem(ITEM);
    await deleteInventoryItem(ITEM_2);
    expect(await counts()).toEqual(ONE_THROWN_AWAY);
  });
});

describe('month boundaries (UTC)', () => {
  it.each([
    ['2026-12-26T10:15:00Z', '2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z'],
    ['2028-02-29T23:59:59Z', '2028-02-01T00:00:00.000Z', '2028-03-01T00:00:00.000Z'],
    // Still January in New York.
    ['2027-02-01T03:00:00Z', '2027-02-01T00:00:00.000Z', '2027-03-01T00:00:00.000Z'],
  ])('%s is in the month from %s to %s', (now, start, end) => {
    const range = monthRange(new Date(now));
    expect([range.start.toISOString(), range.end.toISOString()]).toEqual([start, end]);
  });

  it('the first instant is inside; the last of the month before and the next month are not', async () => {
    await thrownAwayAt('2026-11-30T23:59:59.999Z');
    await thrownAwayAt('2026-12-01T00:00:00.000Z');
    await thrownAwayAt('2026-12-31T23:59:59.999Z');
    await thrownAwayAt('2027-01-01T00:00:00.000Z');
    expect(await counts()).toEqual({ month: [0, 2], total: [0, 4] });
  });

  it('a used item belongs to the month of its last use', async () => {
    await addItem();
    vi.setSystemTime(new Date('2026-11-30T23:00:00Z'));
    await markItemAsUsed(ITEM, 1);
    vi.setSystemTime(NOW);
    await markItemAsUsed(ITEM, 1);
    expect(await counts()).toEqual(ONE_USED);
  });
});
