/**
 * jk-T0g: who a paid call is for.
 *
 * Why: members have one part of the daily AI budget and signed-out visitors a smaller
 * one; the daily crawl, admins and operator scripts use the rest. Paid calls sit deep inside
 * shared code, so the caller is resolved where the money is spent and a new
 * call site cannot forget to say who it is.
 * What: `currentSpender` reads, in order: the user an API route authenticated
 * (`withSpendingUser`), the cron bearer secret, then the session. An admin and the
 * cron job are `reserved`. Any other user is a `member`, keyed by user id; a
 * signed-out caller is a `visitor`, keyed by IP. Code outside any request (an operator script) is `reserved`.
 * A caller that cannot be identified counts as a visitor, never as `reserved`.
 * Test: `src/lib/costs/__tests__/member-budget.test.ts`
 */

import { AsyncLocalStorage } from 'node:async_hooks';

export type Spender = { kind: 'reserved' } | { kind: 'member' | 'visitor'; key: string };

const RESERVED: Spender = { kind: 'reserved' };
const spendingUser = new AsyncLocalStorage<string>();

/** Runs `fn` with `userId`, as authenticated by the caller, as the user who spends. */
export function withSpendingUser<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  return spendingUser.run(userId, fn);
}

/** Next.js throws this from `headers()` when no request is being served. */
function isOutsideRequest(error: unknown): boolean {
  return error instanceof Error && error.message.includes('outside a request scope');
}

async function spenderForUser(userId: string): Promise<Spender> {
  const { isAdminMember } = await import('@/lib/rate-limit/member-limits');
  return (await isAdminMember(userId)) ? RESERVED : { kind: 'member', key: `user:${userId}` };
}

export async function currentSpender(): Promise<Spender> {
  const authenticatedUser = spendingUser.getStore();
  if (authenticatedUser) return spenderForUser(authenticatedUser);

  let requestHeaders: Pick<Headers, 'get'> = new Headers();
  try {
    const { headers } = await import('next/headers');
    requestHeaders = await headers();
  } catch (error) {
    if (isOutsideRequest(error)) return RESERVED;
    console.error('[Spender] request headers are not readable; counting a visitor:', error);
  }

  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && requestHeaders.get('authorization') === `Bearer ${cronSecret}`) return RESERVED;

  const { getSessionUserId } = await import('@/lib/session-user');
  const userId = await getSessionUserId();
  if (userId) return spenderForUser(userId);

  const { rateLimitKey } = await import('@/lib/rate-limit');
  return { kind: 'visitor', key: rateLimitKey(null, requestHeaders) };
}
