/**
 * V1.1 waste dashboard: one user's used and thrown-away totals.
 *
 * Why: units cannot be added (2 eggs and 1 litre), so the totals count items.
 * What: each closed item is in exactly one total. "Used" is an item with nothing
 * left, dated by its last usage entry; an item whose last entry is `trashed` or
 * `composted` (REST API only) is thrown away. Each `waste_tracking` row is one
 * thrown-away item. A part-used item that is still open is in neither total.
 * Deleting an item cascades to its usage log, so it leaves the used total;
 * its `waste_tracking` row stays, so the thrown-away total does not change.
 * Test: `src/app/actions/__tests__/inventory-waste.test.ts`
 */

import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import type { WasteOutcome } from '@/lib/db/inventory-schema';

export type OutcomeKind = 'used' | 'thrown-away';

export interface OutcomeTotal {
  items: number;
  /** Items with a cost entered; `costUsd` covers only these. */
  itemsWithCost: number;
  costUsd: number;
}

export interface RecentOutcome {
  id: string;
  kind: OutcomeKind;
  name: string;
  /** Null for a used item, and for one closed through the REST API. */
  reason: WasteOutcome | null;
  at: Date;
}

export interface WasteTotals {
  month: Record<OutcomeKind, OutcomeTotal>;
  total: Record<OutcomeKind, OutcomeTotal>;
  /** Newest first. */
  recent: RecentOutcome[];
}

const RECENT_ITEMS = 20;

/** The UTC calendar month of `now`: `start` is included, `end` is the start of the next month. */
export function monthRange(now: Date): { start: Date; end: Date } {
  const [year, month] = [now.getUTCFullYear(), now.getUTCMonth()];
  return { start: new Date(Date.UTC(year, month, 1)), end: new Date(Date.UTC(year, month + 1, 1)) };
}

/** Every closed item of one user, once each. */
function outcomesOf(userId: string) {
  return sql`
    SELECT id::text AS id, ingredient_id, cost_usd, closed_at, NULL::text AS reason,
      CASE WHEN action IN ('trashed', 'composted') THEN 'thrown-away' ELSE 'used' END AS kind
    FROM (
      SELECT DISTINCT ON (i.id) i.id, i.ingredient_id, i.cost_usd, l.used_at AS closed_at, l.action
      FROM inventory_items i JOIN inventory_usage_log l ON l.inventory_item_id = i.id
      WHERE i.user_id = ${userId} AND i.status = 'used'
      ORDER BY i.id, l.used_at DESC
    ) finished
    UNION ALL
    SELECT id::text, ingredient_id, cost_usd, wasted_at, outcome::text, 'thrown-away'
    FROM waste_tracking WHERE user_id = ${userId}`;
}

type Row = Record<string, unknown>;

/** Reads the totals of `userId`, which the caller takes from the session. Throws on a DB error. */
export async function getWasteTotals(userId: string, now = new Date()): Promise<WasteTotals> {
  const { start, end } = monthRange(now);
  const inMonth = sql`closed_at >= ${start.toISOString()}::timestamp
    AND closed_at < ${end.toISOString()}::timestamp`;
  const [totals, recent] = await Promise.all([
    db.execute(sql`
      WITH outcomes AS (${outcomesOf(userId)})
      SELECT kind,
        COUNT(*) AS items, COUNT(cost_usd) AS items_with_cost, SUM(cost_usd) AS cost_usd,
        COUNT(*) FILTER (WHERE ${inMonth}) AS month_items,
        COUNT(cost_usd) FILTER (WHERE ${inMonth}) AS month_items_with_cost,
        SUM(cost_usd) FILTER (WHERE ${inMonth}) AS month_cost_usd
      FROM outcomes GROUP BY kind`),
    db.execute(sql`
      WITH outcomes AS (${outcomesOf(userId)})
      SELECT o.id, o.kind, o.reason, g.display_name AS name, EXTRACT(EPOCH FROM o.closed_at) AS closed_epoch
      FROM outcomes o JOIN ingredients g ON g.id = o.ingredient_id
      ORDER BY o.closed_at DESC, o.id LIMIT ${RECENT_ITEMS}`),
  ]);

  const byKind = (kind: OutcomeKind, prefix: string): OutcomeTotal => {
    const row = (totals.rows as Row[]).find((r) => r.kind === kind) ?? {};
    return {
      items: Number(row[`${prefix}items`] ?? 0),
      itemsWithCost: Number(row[`${prefix}items_with_cost`] ?? 0),
      costUsd: Number(row[`${prefix}cost_usd`] ?? 0),
    };
  };
  return {
    month: { used: byKind('used', 'month_'), 'thrown-away': byKind('thrown-away', 'month_') },
    total: { used: byKind('used', ''), 'thrown-away': byKind('thrown-away', '') },
    recent: (recent.rows as Row[]).map((row) => ({
      id: String(row.id),
      kind: row.kind as OutcomeKind,
      name: String(row.name),
      reason: row.reason as WasteOutcome | null,
      at: new Date(Number(row.closed_epoch) * 1000),
    })),
  };
}
