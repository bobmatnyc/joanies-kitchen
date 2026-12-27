/**
 * jk-T0g: fair shares of the daily AI budget.
 *
 * Why: `crawl_cost_events` is written after a call, so a check against it alone
 * lets parallel calls pass together. One member must not use the whole day's
 * budget, and members together must leave the part the crawl and admins need.
 * Signed-out visitors can change address at will, so all of them share a separate,
 * smaller part and cannot use the members' one.
 * What: `reserveSpend` takes a call's estimated cost from the caller's own share and
 * from the members' or the visitors' part before the call, in micro-dollars in `usage_counters`.
 * `settle` replaces the estimate with the booked cost afterwards. A call that is
 * never settled keeps its estimate, which only makes the share stricter.
 * Test: `src/lib/costs/__tests__/member-budget.test.ts`
 */

import { adjustUnits, reserveUnits, type UsageDb, utcDayStart } from '@/lib/rate-limit/counter';
import { MEMBER_AI_BUDGET, VISITOR_AI_BUDGET } from '@/lib/rate-limit/limits';
import type { Spender } from './spender';

const MICROS_PER_USD = 1_000_000;
const USER_BUCKET = 'ai-spend:user';
const GROUP_KEY = 'all';

/** The shared part each kind of caller draws on, and one caller's share of it. */
const GROUPS = {
  member: {
    bucket: 'ai-spend:members',
    perCallerUsd: MEMBER_AI_BUDGET.perUserUsd,
    totalUsd: MEMBER_AI_BUDGET.allMembersUsd,
    refusal: 'members',
  },
  visitor: {
    bucket: 'ai-spend:visitors',
    perCallerUsd: VISITOR_AI_BUDGET.perVisitorUsd,
    totalUsd: VISITOR_AI_BUDGET.allVisitorsUsd,
    refusal: 'visitors',
  },
} as const;

export interface SpendReservation {
  /** Replaces the estimate with the real cost. The first call counts. Never throws. */
  settle: (actualUsd: number) => Promise<void>;
}

/** Which budget had no room: the caller's own share, or the part all members or all visitors use. */
export type BudgetRefusal = 'user' | 'members' | 'visitors';

/** Rounded up, and at least one unit, so every paid call is counted. */
function toMicros(usd: number): number {
  // The slack keeps float noise from adding a unit, as in `roundUpToLedgerUsd`.
  return Math.max(1, Math.ceil(usd * MICROS_PER_USD - 1e-6));
}

const NOT_COUNTED: SpendReservation = { settle: async () => undefined };

/** Throws only when the counters cannot be written; the caller then blocks the paid call. */
export async function reserveSpend(
  db: UsageDb,
  spender: Spender,
  estimateUsd: number,
  now: Date
): Promise<SpendReservation | BudgetRefusal> {
  if (spender.kind === 'reserved') return NOT_COUNTED;

  const day = utcDayStart(now);
  const estimate = toMicros(estimateUsd);
  const group = GROUPS[spender.kind];
  const userLimit = toMicros(group.perCallerUsd);
  const groupLimit = toMicros(group.totalUsd);
  /** Never throws, so a failed refund does not replace the reason for the refusal. */
  const refundCaller = async () => {
    try {
      await adjustUnits(db, USER_BUCKET, spender.key, day, -estimate);
    } catch (error) {
      console.error('[MemberBudget] could not refund a refused cost:', error);
    }
  };

  if (!(await reserveUnits(db, USER_BUCKET, spender.key, day, estimate, userLimit))) return 'user';
  let inGroup = false;
  try {
    inGroup = await reserveUnits(db, group.bucket, GROUP_KEY, day, estimate, groupLimit);
  } finally {
    // The call will not run, whether the group had no room or its write threw.
    if (!inGroup) await refundCaller();
  }
  if (!inGroup) return group.refusal;

  let settled = false;
  return {
    settle: async (actualUsd) => {
      if (settled) return;
      settled = true;
      const actual = Number.isFinite(actualUsd) && actualUsd > 0 ? toMicros(actualUsd) : 0;
      const delta = actual - estimate;
      if (delta === 0) return;
      try {
        await adjustUnits(db, USER_BUCKET, spender.key, day, delta);
        await adjustUnits(db, group.bucket, GROUP_KEY, day, delta);
      } catch (error) {
        console.error('[MemberBudget] could not correct a reserved cost:', error);
      }
    },
  };
}
