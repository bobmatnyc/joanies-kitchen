// @vitest-environment node
/** jk-T0e: per-member limits over a real Postgres upsert (PGlite). */

import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ admins: new Set<string>(), adminLookupFails: false }));
vi.mock('@/lib/auth-users', () => ({
  getUserAdminFlag: async (id: string) => {
    if (state.adminLookupFails) throw new Error('lookup failed');
    return state.admins.has(id);
  },
}));

import { createVisibilityDb } from '@/app/actions/__tests__/recipe-visibility-db';
import { usageCounters } from '@/lib/db/usage-counters-schema';
import { adjustUnits, reserveUnits, type UsageDb } from '../counter';
import { MEMBER_LIMITS, type MemberLimit } from '../limits';
import { reserveMemberUsage } from '../member-limits';
import { withRetryAfter } from '../retry-message';

const NOW = new Date('2026-12-26T10:15:00Z');
const DAY = new Date('2026-12-26T00:00:00Z');
const HOURLY = 60;
const MB = 1024 * 1024;

let client: PGlite;
let db: UsageDb;

beforeAll(async () => {
  const built = await createVisibilityDb([usageCounters], { usageCounters }, { constraints: true });
  client = built.client;
  db = built.db as unknown as UsageDb;
});
afterAll(async () => {
  await client?.close();
});
beforeEach(async () => {
  await client.exec('DELETE FROM "usage_counters";');
  state.admins.clear();
  state.adminLookupFails = false;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

async function counts(): Promise<Record<string, number>> {
  const { rows } = await client.query<{ bucket: string; count: number }>(
    'SELECT bucket, count FROM usage_counters'
  );
  return Object.fromEntries(rows.map((r) => [r.bucket, r.count]));
}

const upload = (userId: string, bytes = 1, now = NOW) =>
  reserveMemberUsage('image-upload', userId, { db, now, bytes });

describe('reserveUnits', () => {
  it('parallel requests cannot both take the last unit', async () => {
    expect(await reserveUnits(db, 'b', 'k', DAY, 9, 10)).toBe(true);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => reserveUnits(db, 'b', 'k', DAY, 1, 10))
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await counts()).toEqual({ b: 10 });
  });

  it('a refused amount is not counted, so a smaller one still fits', async () => {
    await reserveUnits(db, 'b', 'k', DAY, 8, 10);
    expect(await reserveUnits(db, 'b', 'k', DAY, 3, 10)).toBe(false);
    expect(await reserveUnits(db, 'b', 'k', DAY, 2, 10)).toBe(true);
    expect(await reserveUnits(db, 'b', 'other', DAY, 11, 10)).toBe(false);
  });

  it('adjustUnits never goes below zero', async () => {
    await reserveUnits(db, 'b', 'k', DAY, 3, 10);
    await adjustUnits(db, 'b', 'k', DAY, -5);
    expect(await counts()).toEqual({ b: 0 });
  });
});

describe('reserveMemberUsage', () => {
  it('refuses the call after the hourly limit, names the wait, and counts no refused unit', async () => {
    for (let i = 0; i < HOURLY; i++) expect((await upload('u1')).refusal).toBeNull();
    const { refusal } = await upload('u1');
    expect(refusal).toEqual({
      success: false,
      error: 'You have reached the limit for image uploads. Try again in 45 min.',
      errorCode: 'RATE_LIMITED',
      retryAfterSec: 45 * 60,
    });
    expect(await counts()).toEqual({
      'member:image-upload:count:86400': HOURLY,
      'member:image-upload:bytes:86400': HOURLY,
      'member:image-upload:count:3600': HOURLY,
    });
    expect((await upload('u2')).refusal).toBeNull();
    expect((await upload('u1', 1, new Date('2026-12-26T11:00:00Z'))).refusal).toBeNull();
  });

  it('parallel requests cannot both pass on the last free unit', async () => {
    for (let i = 0; i < HOURLY - 1; i++) await upload('u1');
    const results = await Promise.all(Array.from({ length: 5 }, () => upload('u1')));
    expect(results.filter((r) => r.refusal === null)).toHaveLength(1);
  });

  it('limits the bytes per day', async () => {
    expect((await upload('u1', 299 * MB)).refusal).toBeNull();
    expect((await upload('u1', 2 * MB)).refusal).toMatchObject({
      errorCode: 'RATE_LIMITED',
      retryAfterSec: 13.75 * 3600,
    });
    expect((await upload('u1', MB)).refusal).toBeNull();
  });

  it('release gives every unit back', async () => {
    await (await upload('u1', 5)).release();
    expect(new Set(Object.values(await counts()))).toEqual(new Set([0]));
  });

  it('does not count an admin', async () => {
    state.admins.add('boss');
    for (let i = 0; i <= HOURLY; i++) expect((await upload('boss')).refusal).toBeNull();
    expect(await counts()).toEqual({});
  });

  it('a failed admin lookup applies the member limit', async () => {
    state.adminLookupFails = true;
    expect((await upload('boss')).refusal).toBeNull();
    expect(await counts()).toHaveProperty('member:image-upload:count:3600', 1);
  });

  it('refuses when the counter cannot be written', async () => {
    const broken = {
      insert: () => {
        throw new Error('storage down');
      },
    } as unknown as UsageDb;
    const { refusal } = await reserveMemberUsage('image-upload', 'u1', { db: broken, bytes: 1 });
    expect(refusal).toEqual({
      success: false,
      error: 'We cannot accept image uploads right now. Please try again in a few minutes.',
      errorCode: 'LIMITER_UNAVAILABLE',
    });
  });
});

it('every member limit lists its longest window first', () => {
  for (const { rules } of Object.values(MEMBER_LIMITS) as MemberLimit[]) {
    const windows = rules.map((r) => r.windowSec);
    expect(windows).toEqual([...windows].sort((a, b) => b - a));
  }
});

it('withRetryAfter adds the wait once', () => {
  const once = withRetryAfter('Limit reached.', 120);
  expect(once).toBe('Limit reached. Try again in 2 min.');
  expect(withRetryAfter(once, 120)).toBe(once);
});
