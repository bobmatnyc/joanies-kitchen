/**
 * #17/#57: atomic fixed-window counter over `usage_counters`.
 *
 * Why: neon-http cannot hold a transaction open, so read-then-write would race.
 * What: one `INSERT ... ON CONFLICT DO UPDATE SET count = count + 1 RETURNING count`.
 * Test: `src/lib/rate-limit/__tests__/rate-limit.test.ts`
 */

import { and, eq, sql } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { usageCounters } from '@/lib/db/usage-counters-schema';

/** Any drizzle Postgres client: neon-http in production, PGlite in tests. */
export type UsageDb = PgDatabase<PgQueryResultHKT, Record<string, unknown>>;

/** Lazily resolves the app db; '@/lib/db' throws at import when DATABASE_URL is unset. */
export async function defaultUsageDb(): Promise<UsageDb> {
  const { db } = await import('@/lib/db');
  return db as unknown as UsageDb;
}

/** Start of the fixed window containing `now`, aligned to the epoch. */
export function windowStart(now: Date, windowSec: number): Date {
  const ms = windowSec * 1000;
  return new Date(Math.floor(now.getTime() / ms) * ms);
}

/** Midnight UTC of `now`'s day. */
export function utcDayStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/**
 * Why: every limiter and alert dedupe needs one race-free increment.
 * What: increments (bucket, key, window) and returns the new count; the first
 * caller in a window gets 1.
 * Test: `concurrent increments are atomic`
 */
export async function incrementCounter(
  db: UsageDb,
  bucket: string,
  key: string,
  start: Date
): Promise<number> {
  const rows = await db
    .insert(usageCounters)
    .values({ bucket, key, window_start: start, count: 1 })
    .onConflictDoUpdate({
      target: [usageCounters.bucket, usageCounters.key, usageCounters.window_start],
      set: { count: sql`${usageCounters.count} + 1`, updated_at: sql`now()` },
    })
    .returning({ count: usageCounters.count });
  const count = rows[0]?.count;
  if (typeof count !== 'number') throw new Error('usage_counters upsert returned no row');
  return count;
}

/**
 * jk-T0e: takes `amount` units from a window that holds `limit` units.
 *
 * Why: a weighted limit (bytes, micro-dollars) must not record units that were
 * refused, and two parallel calls must not both take the last free units.
 * What: one upsert whose UPDATE runs only while `count + amount <= limit`. Postgres
 * re-evaluates that test on the locked row, so concurrent calls queue. Returns
 * false, with nothing written, when the units do not fit.
 * Test: `parallel requests cannot both take the last unit`
 */
export async function reserveUnits(
  db: UsageDb,
  bucket: string,
  key: string,
  start: Date,
  amount: number,
  limit: number
): Promise<boolean> {
  if (amount > limit) return false;
  const rows = await db
    .insert(usageCounters)
    .values({ bucket, key, window_start: start, count: amount })
    .onConflictDoUpdate({
      target: [usageCounters.bucket, usageCounters.key, usageCounters.window_start],
      set: {
        count: sql`${usageCounters.count} + ${amount}::integer`,
        updated_at: sql`now()`,
      },
      setWhere: sql`${usageCounters.count} + ${amount}::integer <= ${limit}::integer`,
    })
    .returning({ count: usageCounters.count });
  return rows.length > 0;
}

/** jk-T0e: adds a signed `delta` to an existing window, never below zero and with no limit test. */
export async function adjustUnits(
  db: UsageDb,
  bucket: string,
  key: string,
  start: Date,
  delta: number
): Promise<void> {
  await db
    .update(usageCounters)
    .set({
      count: sql`greatest(${usageCounters.count} + ${delta}::integer, 0)`,
      updated_at: sql`now()`,
    })
    .where(
      and(
        eq(usageCounters.bucket, bucket),
        eq(usageCounters.key, key),
        eq(usageCounters.window_start, start)
      )
    );
}
