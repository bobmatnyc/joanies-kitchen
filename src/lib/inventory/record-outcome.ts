/**
 * V1.1 waste dashboard: records that an inventory item was used or thrown away.
 *
 * Why: the log row and the item's new status were two statements, so a double
 * click logged twice and a failure between them left a total without its item.
 * neon-http has no interactive transaction, so both writes share one statement.
 * What: `recordUsed` and `recordThrownAway` update the item only while it is
 * still open, is the user's own, and the account is neither suspended nor
 * waiting for deletion; the log row is inserted from that update. A second,
 * simultaneous call waits for the row lock, finds the item closed and writes
 * nothing. Both throw on a DB error, and then nothing is written.
 * Test: `src/app/actions/__tests__/inventory-waste.test.ts`
 */

import { and, eq, type SQL, sql } from 'drizzle-orm';
import { authorNotPendingDeletion } from '@/lib/account-deletion';
import { pendingDeletionRefusal } from '@/lib/account-deletion/guarded-insert';
import { db } from '@/lib/db';
import {
  type InventoryStatus,
  inventoryItems,
  type UsageAction,
  type WasteOutcome,
} from '@/lib/db/inventory-schema';
import { TEXT_LIMITS } from '@/lib/rate-limit/limits';
import { reserveMemberUsage } from '@/lib/rate-limit/member-limits';
import { textProblem } from '@/lib/rate-limit/text-limits';
import { userNotSuspended } from '@/lib/suspension/check';

/** An item in one of these states is recorded; it cannot be recorded or reopened. */
export const CLOSED_STATUSES: InventoryStatus[] = ['used', 'wasted'];

export const ITEM_NOT_FOUND = 'Inventory item not found';
export const ITEM_ALREADY_RECORDED = 'This item is already recorded as used or thrown away';

interface ItemRef {
  itemId: string;
  userId: string;
  notes?: string | null;
}

export interface UsedInput extends ItemRef {
  quantity: number;
  action: UsageAction;
  recipeId?: string | null;
}

export interface ThrownAwayInput extends ItemRef {
  outcome: WasteOutcome;
  /** Replaces the cost stored on the item. */
  costUsd?: number | null;
  weightOz?: number | null;
}

type Row = Record<string, unknown>;

/** The item, only while it is open, the user's own, and the account may write. */
function openOwnItem({ itemId, userId }: ItemRef): SQL {
  return sql`id = ${itemId}::uuid AND user_id = ${userId}
    AND status NOT IN ('used', 'wasted')
    AND ${authorNotPendingDeletion(userId)} AND ${userNotSuspended(userId)}`;
}

/** Why the statement matched no item. */
async function refusalReason({ itemId, userId }: ItemRef) {
  const [item] = await db
    .select({ status: inventoryItems.status })
    .from(inventoryItems)
    .where(and(eq(inventoryItems.id, itemId), eq(inventoryItems.user_id, userId)))
    .limit(1);
  if (!item) return { success: false as const, error: ITEM_NOT_FOUND };
  if (CLOSED_STATUSES.includes(item.status)) {
    return { success: false as const, error: ITEM_ALREADY_RECORDED };
  }
  return pendingDeletionRefusal('update your inventory');
}

/** Applies the text and member limits, runs `statement`, and gives the unit back if it wrote nothing. */
async function record(input: ItemRef, statement: SQL) {
  const tooLong = textProblem('note', input.notes, TEXT_LIMITS.inventoryNote);
  if (tooLong) return tooLong;

  const usage = await reserveMemberUsage('inventory-record', input.userId);
  if (usage.refusal) return usage.refusal;

  try {
    const { rows } = await db.execute(statement);
    const row = (rows as Row[])[0];
    if (row) return { success: true as const, row };
  } catch (error) {
    await usage.release();
    throw error;
  }
  await usage.release();
  return refusalReason(input);
}

/** Takes `quantity` off the item; the item is closed as used when nothing is left. */
export async function recordUsed(input: UsedInput) {
  const now = new Date().toISOString();
  const used = sql`${String(input.quantity)}::numeric`;
  const result = await record(
    input,
    sql`
    WITH changed AS (
      UPDATE inventory_items SET
        quantity = GREATEST(ROUND(quantity - ${used}, 2), 0),
        status = CASE WHEN ROUND(quantity - ${used}, 2) <= 0
          THEN 'used'::inventory_status ELSE status END,
        updated_at = ${now}::timestamp
      WHERE ${openOwnItem(input)}
      RETURNING id, unit, quantity
    ), logged AS (
      INSERT INTO inventory_usage_log
        (inventory_item_id, recipe_id, action, quantity_used, unit, notes, used_at)
      SELECT id, ${input.recipeId ?? null}::text, ${input.action}::usage_action, ${used}, unit,
        ${input.notes || null}::text, ${now}::timestamp
      FROM changed
    )
    SELECT quantity FROM changed`
  );
  if (!result.success) return result;
  return { success: true as const, data: { remaining_quantity: Number(result.row.quantity) } };
}

/** Closes the item as wasted, with the reason. */
export async function recordThrownAway(input: ThrownAwayInput) {
  const now = new Date().toISOString();
  const cost = input.costUsd == null ? null : String(input.costUsd);
  const weight = input.weightOz == null ? null : String(input.weightOz);
  const result = await record(
    input,
    sql`
    WITH changed AS (
      UPDATE inventory_items SET status = 'wasted', updated_at = ${now}::timestamp
      WHERE ${openOwnItem(input)}
      RETURNING id, user_id, ingredient_id, cost_usd,
        FLOOR(EXTRACT(EPOCH FROM ${now}::timestamp - acquisition_date) / 86400)::int AS days_owned
    ), logged AS (
      INSERT INTO waste_tracking
        (user_id, ingredient_id, inventory_item_id, outcome, cost_usd, weight_oz, days_owned,
          notes, wasted_at)
      SELECT user_id, ingredient_id, id, ${input.outcome}::waste_outcome,
        COALESCE(${cost}::numeric, cost_usd), ${weight}::numeric, days_owned,
        ${input.notes || null}::text, ${now}::timestamp
      FROM changed
    )
    SELECT days_owned FROM changed`
  );
  if (!result.success) return result;
  return { success: true as const, data: { days_owned: Number(result.row.days_owned) } };
}
