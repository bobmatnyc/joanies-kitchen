/**
 * jk-T0e: per-member limits on uploads and other writes, over `usage_counters`.
 *
 * Why: each write a member makes costs storage or review time, so one account
 * must have an upper bound that normal cooking never meets.
 * What: `reserveMemberUsage` takes the units of every rule in `MEMBER_LIMITS`
 * before the write. All rules hold or none is counted. Admins are exempt. When the
 * counter cannot be written the call is refused (fail closed). The key is the
 * user id, so a session and an API key of one user count together; callers pass
 * the id they read from the session or key, never one from the request.
 * Test: `src/lib/rate-limit/__tests__/member-limits.test.ts`
 */

import { adjustUnits, defaultUsageDb, reserveUnits, type UsageDb, windowStart } from './counter';
import { MEMBER_LIMITS, type MemberAction, type MemberLimit } from './limits';
import type { RateLimitRefusal } from './refusal';
import { withRetryAfter } from './retry-message';

export interface MemberUsageOptions {
  db?: UsageDb;
  now?: Date;
  /** Size of the write, for rules counted in bytes. */
  bytes?: number;
}

export interface MemberUsage {
  /** Null when the write may run. */
  refusal: RateLimitRefusal | null;
  /** Gives the units back when the write did not happen. Never throws. */
  release: () => Promise<void>;
}

const NOTHING_TO_RELEASE = async () => undefined;

/** `users.is_admin`, read from the database. A failed read counts as an ordinary member. */
export async function isAdminMember(userId: string): Promise<boolean> {
  try {
    const { getUserAdminFlag } = await import('@/lib/auth-users');
    return (await getUserAdminFlag(userId)) === true;
  } catch (error) {
    console.error('[MemberLimit] admin lookup failed; applying member limits:', error);
    return false;
  }
}

/** Seconds from `now` to the end of the window that starts at `start`; at least 1. */
export function secondsToWindowEnd(start: Date, windowSec: number, now: Date): number {
  return Math.max(1, Math.ceil((start.getTime() + windowSec * 1000 - now.getTime()) / 1000));
}

export async function reserveMemberUsage(
  action: MemberAction,
  userId: string,
  options: MemberUsageOptions = {}
): Promise<MemberUsage> {
  if (await isAdminMember(userId)) return { refusal: null, release: NOTHING_TO_RELEASE };

  const { label, rules }: MemberLimit = MEMBER_LIMITS[action];
  const key = `user:${userId}`;
  const now = options.now ?? new Date();
  const taken: Array<() => Promise<void>> = [];
  const release = async () => {
    for (const giveBack of taken.splice(0)) {
      try {
        await giveBack();
      } catch (error) {
        // Units that stay counted only make the limit stricter for this window.
        console.error(`[MemberLimit] could not release ${action}:`, error);
      }
    }
  };

  try {
    const db = options.db ?? (await defaultUsageDb());
    for (const rule of rules) {
      const amount = rule.unit === 'bytes' ? Math.ceil(options.bytes ?? 0) : 1;
      const bucket = `member:${action}:${rule.unit}:${rule.windowSec}`;
      const start = windowStart(now, rule.windowSec);
      if (!(await reserveUnits(db, bucket, key, start, amount, rule.limit))) {
        await release();
        const retryAfterSec = secondsToWindowEnd(start, rule.windowSec, now);
        return {
          refusal: {
            success: false,
            error: withRetryAfter(`You have reached the limit for ${label}.`, retryAfterSec),
            errorCode: 'RATE_LIMITED',
            retryAfterSec,
          },
          release: NOTHING_TO_RELEASE,
        };
      }
      taken.push(() => adjustUnits(db, bucket, key, start, -amount));
    }
    return { refusal: null, release };
  } catch (error) {
    // Fail closed: a write that cannot be counted does not run.
    console.error(`[MemberLimit] counter failed for ${action}; refusing:`, error);
    await release();
    return {
      refusal: {
        success: false,
        error: `We cannot accept ${label} right now. Please try again in a few minutes.`,
        errorCode: 'LIMITER_UNAVAILABLE',
      },
      release: NOTHING_TO_RELEASE,
    };
  }
}

/** Counts one write; the refusal to return, or null when the write may run. */
export async function memberLimitRefusal(
  action: MemberAction,
  userId: string
): Promise<RateLimitRefusal | null> {
  return (await reserveMemberUsage(action, userId)).refusal;
}

/** A member-limit refusal, for code that reports a refused write by throwing. */
export class MemberLimitError extends Error {
  constructor(readonly refusal: RateLimitRefusal) {
    super(refusal.error);
    this.name = 'MemberLimitError';
  }
}

/** Counts one write; throws `MemberLimitError` when it is refused. */
export async function assertMemberLimit(action: MemberAction, userId: string): Promise<void> {
  const refusal = await memberLimitRefusal(action, userId);
  if (refusal) throw new MemberLimitError(refusal);
}
