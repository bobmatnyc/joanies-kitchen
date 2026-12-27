/**
 * Typed refusal results shared by every rate-limited paid action.
 *
 * Why: each paid entry point must refuse with the same codes as #82
 * (`RATE_LIMITED` + `retryAfterSec`, `LIMITER_UNAVAILABLE`) and keep the
 * cost-ceiling code (`COST_CAP_REACHED`, `COST_GUARD_UNAVAILABLE`) typed.
 * What: `refusalFor` maps a limiter verdict to a refusal or null;
 * `rateLimitRefusal` checks the caller's bucket first; `paidCallRefusal` maps a
 * thrown cost-ceiling error; `refusalResponse` renders a refusal as 429/503.
 * Test: `src/app/actions/__tests__/paid-paths-rate-limit.test.ts`
 */

import { NextResponse } from 'next/server';
import { isPaidCallBlocked, type PaidCallBlockedCode } from '@/lib/costs';
import { enforceRateLimit, type RateLimitBucket, type RateLimitResult } from './index';

export type RateLimitRefusal =
  | { success: false; error: string; errorCode: 'RATE_LIMITED'; retryAfterSec: number }
  | { success: false; error: string; errorCode: 'LIMITER_UNAVAILABLE' };

export interface PaidCallRefusal {
  success: false;
  error: string;
  errorCode: PaidCallBlockedCode;
  /** jk-T0g: set with `AI_BUDGET_REACHED` and `COST_CAP_REACHED`. */
  retryAfterSec?: number;
}

/** Null when the verdict allows the call; otherwise the refusal to return. */
export function refusalFor(verdict: RateLimitResult, feature: string): RateLimitRefusal | null {
  if (verdict.allowed) return null;
  if (verdict.reason === 'unavailable') {
    return {
      success: false,
      error: `${feature} is temporarily unavailable`,
      errorCode: 'LIMITER_UNAVAILABLE',
    };
  }
  return {
    success: false,
    error: `Too many ${feature} requests; try again later`,
    errorCode: 'RATE_LIMITED',
    retryAfterSec: verdict.retryAfterSec,
  };
}

/** True when a server action's result is a limiter refusal, so a route can answer 429 or 503. */
export function isRateLimitRefusal(result: object): result is RateLimitRefusal {
  const code = 'errorCode' in result ? result.errorCode : undefined;
  return code === 'RATE_LIMITED' || code === 'LIMITER_UNAVAILABLE';
}

/** Counts one call against the caller's bucket; a refusal means no paid call may run. */
export async function rateLimitRefusal(
  bucket: RateLimitBucket,
  userId: string | null,
  feature: string
): Promise<RateLimitRefusal | null> {
  return refusalFor(await enforceRateLimit(bucket, userId), feature);
}

/** The cost-ceiling refusal with its typed code, or null for any other error. */
export function paidCallRefusal(error: unknown): PaidCallRefusal | null {
  if (!isPaidCallBlocked(error)) return null;
  return {
    success: false,
    error: error.message,
    errorCode: error.code,
    ...(error.retryAfterSec ? { retryAfterSec: error.retryAfterSec } : {}),
  };
}

/** API routes: 429 with Retry-After over a limit or an AI share, 503 for an outage (as `/api/search/semantic`). */
export function refusalResponse(refusal: RateLimitRefusal | PaidCallRefusal): NextResponse {
  const body = { ...refusal, details: refusal.error };
  if (refusal.errorCode === 'RATE_LIMITED' || refusal.errorCode === 'AI_BUDGET_REACHED') {
    return NextResponse.json(body, {
      status: 429,
      headers: { 'Retry-After': String(refusal.retryAfterSec ?? 3600) },
    });
  }
  const status = refusal.errorCode === 'AI_INPUT_TOO_LONG' ? 413 : 503;
  return NextResponse.json(body, { status });
}
