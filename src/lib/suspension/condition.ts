import { type AnyColumn, type SQL, sql } from 'drizzle-orm';

/**
 * SQL condition: this user is not suspended (#22). The table and its column are
 * written out because drizzle may rename or unqualify columns inside a subquery.
 * This file does not open the database, so `recipe-public.ts` can import it anywhere.
 * Test: `src/lib/suspension/__tests__/suspension.test.ts`
 */
export function userNotSuspended(userId: AnyColumn | string): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM "user_suspensions" WHERE "user_suspensions"."suspended_user_id" = ${userId} AND "user_suspensions"."lifted_at" IS NULL)`;
}
