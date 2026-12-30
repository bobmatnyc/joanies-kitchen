// @vitest-environment node
/** jk-T0g: shares of the daily AI budget over the real ledger and counters (PGlite). */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import type OpenAI from 'openai';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  db: undefined as unknown,
  dbDown: false,
  userId: 'cook' as string | null,
  admins: ['boss'],
  /** Null means no request is being served. */
  headers: new Headers() as Headers | null,
}));

vi.mock('next/headers', () => ({
  headers: async () => {
    if (!state.headers) throw new Error('`headers` was called outside a request scope.');
    return state.headers;
  },
}));
vi.mock('@/lib/session-user', () => ({ getSessionUserId: async () => state.userId }));
vi.mock('@/lib/auth-users', () => ({
  getUserAdminFlag: async (id: string) => state.admins.includes(id),
}));
vi.mock('@/lib/db', () => ({
  get db() {
    return state.db;
  },
}));
vi.mock('@/lib/rate-limit/counter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit/counter')>()),
  defaultUsageDb: async () => {
    if (state.dbDown) throw new Error('storage down');
    return state.db;
  },
}));

import { createVisibilityDb } from '@/app/actions/__tests__/recipe-visibility-db';
import { MODELS } from '@/lib/ai/openrouter';
import {
  assertWithinDailyCap,
  DAILY_COST_CAP_USD,
  DEFAULT_RUN_BUDGET_USD,
  trackCost,
  withChatCostTracking,
  withSpendingUser,
} from '@/lib/costs';
import { crawlCostEvents } from '@/lib/db/autonomous-scraper-schema';
import { usageCounters } from '@/lib/db/usage-counters-schema';
import { AI_REQUEST_LIMITS, MEMBER_AI_BUDGET, VISITOR_AI_BUDGET } from '@/lib/rate-limit/limits';
import { paidCallRefusal, refusalResponse } from '@/lib/rate-limit/refusal';
import { estimateChatCostUsd } from '../llm-usage';
import { reserveSpend } from '../member-budget';
import { resolveCost } from '../tracker';

const NOW = new Date('2026-12-26T18:00:00Z');
const DAY = '2026-12-26T00:00:00Z';
const { perUserUsd, allMembersUsd } = MEMBER_AI_BUDGET;

let client: PGlite;

const guard = (estimateUsd: number) => assertWithinDailyCap({ now: NOW, estimateUsd });
const allowed = (results: PromiseSettledResult<unknown>[]) =>
  results.filter((r) => r.status === 'fulfilled').length;

/** Counted dollars per key: a caller's key, `all` for all members, `visitors` for all visitors. */
async function counted(): Promise<Record<string, number>> {
  const { rows } = await client.query<{ key: string; count: number }>(
    `SELECT CASE bucket WHEN 'ai-spend:visitors' THEN 'visitors' ELSE key END AS key, count
     FROM usage_counters WHERE bucket LIKE 'ai-spend:%'`
  );
  return Object.fromEntries(rows.map((r) => [r.key, r.count / 1_000_000]));
}

const use = (bucket: string, key: string, usd: number) =>
  client.query(
    'INSERT INTO usage_counters (bucket, key, window_start, count) VALUES ($1, $2, $3, $4)',
    [`ai-spend:${bucket}`, key, DAY, Math.round(usd * 1_000_000)]
  );

beforeAll(async () => {
  const tables = { crawlCostEvents, usageCounters };
  const built = await createVisibilityDb(Object.values(tables), tables, { constraints: true });
  client = built.client;
  state.db = built.db;
});
afterAll(async () => {
  vi.useRealTimers();
  await client?.close();
});
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  await client.exec('DELETE FROM crawl_cost_events; DELETE FROM usage_counters;');
  Object.assign(state, { dbDown: false, userId: 'cook', headers: new Headers() });
  vi.stubEnv('CRON_SECRET', 'cron-secret');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

it('the members and visitors parts leave a whole crawl run free', () => {
  const { perVisitorUsd, allVisitorsUsd } = VISITOR_AI_BUDGET;
  expect(allMembersUsd + allVisitorsUsd + DEFAULT_RUN_BUDGET_USD).toBeLessThanOrEqual(
    DAILY_COST_CAP_USD
  );
  expect(DAILY_COST_CAP_USD).toBe(10);
  expect(perUserUsd).toBeLessThan(allMembersUsd);
  expect(perUserUsd).toBe(0.5);
  expect(allVisitorsUsd).toBeLessThan(allMembersUsd);
  expect(perVisitorUsd).toBeLessThan(allVisitorsUsd);
});

describe('a member share', () => {
  it('counts the estimate before the call and the booked cost after it', async () => {
    const ticket = await guard(0.5);
    expect(await counted()).toEqual({ 'user:cook': 0.5, all: 0.5 });
    await trackCost({ provider: 'openrouter', operation: 'chat:x', measuredUsd: 0.02, ticket });
    expect(await counted()).toEqual({ 'user:cook': 0.02, all: 0.02 });
    await ticket.settle(1); // a second correction has no effect
    expect(await counted()).toEqual({ 'user:cook': 0.02, all: 0.02 });
  });

  it('counts a cost above the estimate in full', async () => {
    await (await guard(0.1)).settle(2);
    expect(await counted()).toEqual({ 'user:cook': 2, all: 2 });
    await expect(guard(0.01)).rejects.toMatchObject({ code: 'AI_BUDGET_REACHED' });
  });

  it('refuses with the time to wait; another member can go on', async () => {
    await use('user', 'user:cook', perUserUsd);
    const error = await guard(0.01).catch((e) => e);
    expect(error).toMatchObject({ code: 'AI_BUDGET_REACHED', retryAfterSec: 6 * 3600 });
    expect(error.message).toBe("You have used today's share of AI features. Try again in 6 h.");

    const response = refusalResponse(paidCallRefusal(error) as never);
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe(String(6 * 3600));

    state.userId = 'another-cook';
    await expect(guard(0.01)).resolves.toBeDefined();
  });

  it('parallel requests cannot pass the share together', async () => {
    // The user is given here: vitest loads the real `next/headers`, not the mock, when a
    // module imports it several times at once, and code outside a request is not limited.
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => withSpendingUser('cook', () => guard(0.25)))
    );
    expect(allowed(results)).toBe(perUserUsd / 0.25);
    expect((await counted())['user:cook']).toBe(perUserUsd);
  });

  it('a session and an API key of one user share it', async () => {
    await guard(0.2);
    state.userId = null;
    await withSpendingUser('cook', () => guard(0.2));
    expect((await counted())['user:cook']).toBe(0.4);
  });
});

describe('the visitors part', () => {
  const visit = (ip: string) =>
    Object.assign(state, { userId: null, headers: new Headers({ 'x-real-ip': ip }) });

  it('visitors who change address run out; members keep their whole part', async () => {
    let refusal: unknown;
    for (let i = 0; i < 60 && !refusal; i++) {
      visit(`203.0.113.${i}`);
      refusal = await guard(0.1).then(
        () => undefined,
        (e) => e
      );
    }
    expect(refusal).toMatchObject({ code: 'AI_BUDGET_REACHED', retryAfterSec: 6 * 3600 });
    for (let i = 0; i < allMembersUsd / perUserUsd; i++) {
      state.userId = `cook-${i}`;
      await expect(guard(perUserUsd), `member ${i}`).resolves.toBeDefined();
    }
    expect((refusal as Error).message).toBe(
      "Today's AI budget for visitors is used up. Try again in 6 h."
    );
  });

  it('one address cannot use the whole visitors part', async () => {
    visit('203.0.113.9');
    const results = [];
    for (let i = 0; i < 20; i++) results.push(await guard(0.05).catch((e) => e));
    expect(results.at(-1)?.message).toBe(
      "You have used today's share of AI features. Try again in 6 h."
    );
    expect(await counted()).toEqual({ 'ip:203.0.113.9': 0.25, visitors: 0.25 });
    visit('203.0.113.10');
    await expect(guard(0.05)).resolves.toBeDefined();
  });

  it('counts the booked cost after the call', async () => {
    visit('203.0.113.9');
    await (await guard(0.1)).settle(0.002);
    expect(await counted()).toEqual({ 'ip:203.0.113.9': 0.002, visitors: 0.002 });
  });

  it('parallel visitors cannot pass the part together, nor one visitor its share', async () => {
    const db = state.db as Parameters<typeof reserveSpend>[0];
    const reserve = (ip: string) => reserveSpend(db, { kind: 'visitor', key: ip }, 0.1, NOW);
    const same = await Promise.all(Array.from({ length: 10 }, () => reserve('ip:same')));
    expect(same.filter((r) => typeof r !== 'string')).toHaveLength(2);
    const many = await Promise.all(Array.from({ length: 30 }, (_, i) => reserve(`ip:${i}`)));
    expect(many.filter((r) => typeof r !== 'string')).toHaveLength(8);
    expect(many.filter((r) => r === 'visitors')).toHaveLength(22);
    const { visitors, ...callers } = await counted();
    expect(visitors).toBe(1);
    // A visitor refused by the visitors part keeps an untouched share.
    expect(Object.values(callers).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
  });

  it('refuses the call when the counter cannot be read or written', async () => {
    visit('203.0.113.9');
    await client.exec('ALTER TABLE usage_counters RENAME TO usage_counters_gone;');
    try {
      await expect(guard(0.01)).rejects.toMatchObject({ code: 'COST_GUARD_UNAVAILABLE' });
    } finally {
      await client.exec('ALTER TABLE usage_counters_gone RENAME TO usage_counters;');
    }
    // The visitor's own count is written, then the count of all visitors fails.
    await client.exec(`ALTER TABLE usage_counters
      ADD CONSTRAINT no_visitors CHECK (bucket <> 'ai-spend:visitors');`);
    try {
      await expect(guard(0.01)).rejects.toMatchObject({ code: 'COST_GUARD_UNAVAILABLE' });
    } finally {
      await client.exec('ALTER TABLE usage_counters DROP CONSTRAINT no_visitors;');
    }
    await expect(guard(0.01)).resolves.toBeDefined();
  });

  it('a visitor text over the limit is refused', async () => {
    visit('203.0.113.9');
    const call = assertWithinDailyCap({ now: NOW, estimateUsd: 0.01, inputBytes: 100_001 });
    await expect(call).rejects.toMatchObject({ code: 'AI_INPUT_TOO_LONG' });
    expect(await counted()).toEqual({});
  });
});

describe.each([
  { kind: 'visitor', key: 'ip:203.0.113.9', group: 'visitors', total: 'visitors', userId: null },
  { kind: 'member', key: 'user:cook', group: 'members', total: 'all', userId: 'cook' },
])('a refused $kind call', ({ key, group, total, userId }) => {
  /** `rule` holds for every row written while `run` runs; stored rows are not checked. */
  async function withRule(rule: string, run: () => Promise<void>) {
    await client.exec(
      `ALTER TABLE usage_counters ADD CONSTRAINT test_rule CHECK (${rule}) NOT VALID;`
    );
    try {
      await run();
    } finally {
      await client.exec('ALTER TABLE usage_counters DROP CONSTRAINT test_rule;');
    }
  }
  const groupFails = `bucket <> 'ai-spend:${group}'`;
  // The caller's count can go up from 2 cents but not back to it.
  const refundFails = `(bucket <> 'ai-spend:user' OR count > 20000)`;

  beforeEach(async () => {
    Object.assign(state, { userId, headers: new Headers({ 'x-real-ip': '203.0.113.9' }) });
    await (await guard(0.02)).settle(0.02);
  });

  it('leaves both counts as they were when only the group write fails', async () => {
    await withRule(groupFails, async () => {
      await expect(guard(0.03)).rejects.toMatchObject({ code: 'COST_GUARD_UNAVAILABLE' });
    });
    expect(await counted()).toEqual({ [key]: 0.02, [total]: 0.02 });
  });

  it('logs a failed refund and keeps the error of the group write', async () => {
    await withRule(`${groupFails} AND ${refundFails}`, async () => {
      await expect(guard(0.03)).rejects.toMatchObject({ code: 'COST_GUARD_UNAVAILABLE' });
    });
    const logged = (text: string) =>
      vi.mocked(console.error).mock.calls.find(([message]) => String(message).includes(text));
    expect(logged('could not refund')).toBeDefined();
    // The reported error is the group write (an insert), not the refund (an update).
    expect(String(logged('cost reservation failed')?.[1])).toContain('insert into');
  });

  it('a failed refund does not change a refusal for no room', async () => {
    await client.query('UPDATE usage_counters SET count = 10000000 WHERE bucket = $1', [
      `ai-spend:${group}`,
    ]);
    await withRule(refundFails, async () => {
      await expect(guard(0.03)).rejects.toMatchObject({ code: 'AI_BUDGET_REACHED' });
    });
  });
});

describe('the members part and the reserved part', () => {
  it('parallel members cannot pass the members part together', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) => withSpendingUser(`cook-${i}`, () => guard(perUserUsd)))
    );
    expect(allowed(results)).toBe(allMembersUsd / perUserUsd);
    const { all, ...users } = await counted();
    expect(all).toBe(allMembersUsd);
    // A member refused by the members part keeps an untouched share.
    expect(Object.values(users).reduce((a, b) => a + b, 0)).toBe(allMembersUsd);
  });

  it.each([
    ['the cron job', () => Object.assign(state, { userId: null, headers: cronHeaders() })],
    ['an admin', () => Object.assign(state, { userId: 'boss' })],
    ['an operator script', () => Object.assign(state, { userId: null, headers: null })],
  ])('%s still runs when the members part is used up', async (_name, become) => {
    await use('members', 'all', allMembersUsd);
    await expect(guard(0.01)).rejects.toMatchObject({ code: 'AI_BUDGET_REACHED' });
    become();
    await expect(guard(2)).resolves.toBeDefined();
    expect((await counted()).all).toBe(allMembersUsd);
  });

  it('a wrong bearer value counts as a visitor', async () => {
    const headers = new Headers({ authorization: 'Bearer wrong' });
    Object.assign(state, { userId: null, headers });
    await guard(0.1);
    expect((await counted()).visitors).toBe(0.1);
  });
});

function cronHeaders() {
  return new Headers({ authorization: 'Bearer cron-secret' });
}

describe('withChatCostTracking for a member', () => {
  const body = { model: 'openai/gpt-4o', messages: [], max_tokens: 1000 } as const;
  const tracked = (create: () => Promise<unknown>) =>
    withChatCostTracking(
      { chat: { completions: { create } } } as unknown as OpenAI,
      'openrouter'
    ).chat.completions.create({ ...body, messages: [] });

  it('replaces the estimate with the measured cost', async () => {
    let during: Record<string, number> = {};
    await tracked(async () => {
      during = await counted();
      return { usage: { cost: 0.004, prompt_tokens: 1, completion_tokens: 1 } };
    });
    expect(during['user:cook']).toBe(0.01125); // 1,000 output and 500 overhead tokens
    expect((await counted())['user:cook']).toBe(0.004);
  });

  it('gives the estimate back on a 4xx, and keeps it on a 5xx or a timeout', async () => {
    const refused = Object.assign(new Error('bad request'), { status: 400 });
    await expect(tracked(() => Promise.reject(refused))).rejects.toBe(refused);
    expect((await counted())['user:cook']).toBe(0);
    for (const failure of [
      Object.assign(new Error('gateway timeout'), { status: 504 }),
      new Error('timeout'),
    ]) {
      await expect(tracked(() => Promise.reject(failure))).rejects.toBe(failure);
    }
    expect((await counted())['user:cook']).toBe(0.0225);
  });

  it('sends the output limit that it reserves', async () => {
    const create = vi.fn(async () => ({ usage: { cost: 0 } }));
    const chat = { completions: { create } };
    const { completions } = withChatCostTracking({ chat } as unknown as OpenAI, 'openrouter').chat;
    await completions.create({ model: 'openai/gpt-4o', messages: [] });
    expect(create.mock.lastCall?.at(0)).toMatchObject({ max_tokens: 4096 });
    await completions.create({ model: 'openai/gpt-4o', messages: [], max_tokens: 700 });
    expect(create.mock.lastCall?.at(0)).toMatchObject({ max_tokens: 700 });
    await completions.create({ model: 'openai/gpt-4o', messages: [], max_completion_tokens: 9 });
    expect(create.mock.lastCall?.at(0)).not.toHaveProperty('max_tokens');
  });

  it('refuses a member text over the limit before any count; an admin may send it', async () => {
    const create = vi.fn(async () => ({ usage: { cost: 0 } }));
    const chat = { completions: { create } };
    const { completions } = withChatCostTracking({ chat } as unknown as OpenAI, 'openrouter').chat;
    // Three bytes per character: 100,002 bytes.
    const content = '水'.repeat(33_334);
    const request = { model: 'openai/gpt-4o', messages: [{ role: 'user' as const, content }] };
    await expect(completions.create(request)).rejects.toMatchObject({
      code: 'AI_INPUT_TOO_LONG',
      message: 'This text is too long for the AI to read. Shorten it, or paste only the recipe.',
    });
    expect(create).not.toHaveBeenCalled();
    expect(await counted()).toEqual({});
    state.userId = 'boss';
    await completions.create(request);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('makes no provider call when the cost cannot be reserved', async () => {
    const create = vi.fn();
    await client.exec('ALTER TABLE usage_counters RENAME TO usage_counters_gone;');
    try {
      const error = await tracked(create).catch((e) => e);
      expect(error).toMatchObject({ code: 'COST_GUARD_UNAVAILABLE' });
      expect(error.message).toMatch(/^AI features are not available right now/);
    } finally {
      await client.exec('ALTER TABLE usage_counters_gone RENAME TO usage_counters;');
    }
    state.dbDown = true;
    await expect(tracked(create)).rejects.toMatchObject({ code: 'COST_GUARD_UNAVAILABLE' });
    expect(create).not.toHaveBeenCalled();
  });
});

it('estimateChatCostUsd prices the prompt and the maximum output', () => {
  const model = 'anthropic/claude-sonnet-4.5';
  const usd = (body: object) => estimateChatCostUsd('openrouter', { model, ...body });
  const prompt = (content: unknown) => [{ role: 'user', content }];
  // (3,000 + 500 overhead) x $3 + 1,000 x $15, per million.
  expect(usd({ messages: prompt('x'.repeat(3000)), max_tokens: 1000 })).toBeCloseTo(0.0255, 6);
  // One token per UTF-8 byte: 3 for a Chinese character, 4 for an emoji.
  expect(usd({ messages: prompt('水'.repeat(1000)), max_tokens: 1000 })).toBeCloseTo(0.0255, 6);
  expect(usd({ messages: prompt('🍲'.repeat(750)), max_tokens: 1000 })).toBeCloseTo(0.0255, 6);
  // No maximum set: the 4,096 that are sent. A photo is priced, not its URL length.
  const photo = prompt([{ type: 'image_url', image_url: { url: 'data:' } }]);
  expect(usd({ messages: photo })).toBeCloseTo(0.06894, 6);
  // An unlisted model is priced as the most expensive listed one.
  expect(usd({ model: 'new/model', messages: [], max_tokens: 1000 })).toBeCloseTo(0.0165, 6);
});

it('the largest request of each member feature fits a fresh member share', () => {
  const content = 'x'.repeat(AI_REQUEST_LIMITS.maxInputBytes);
  const usd = (model: string, max_tokens: number) =>
    estimateChatCostUsd('openrouter', { model, max_tokens, messages: [{ content }] });
  const { recipeOutputTokens } = AI_REQUEST_LIMITS;
  // Recipe import from text or a URL; a URL also holds one page scrape, 5 credits.
  const scrape = resolveCost({ provider: 'firecrawl', operation: 'scrape', units: 5 }).usd;
  const importUsd = usd(MODELS.CLAUDE_SONNET_4_5, recipeOutputTokens);
  expect(importUsd).toBeCloseTo(0.4244, 4);
  expect(importUsd + scrape).toBeLessThan(perUserUsd);
  // Recipe generation: any model a member can choose, listed price or not.
  for (const model of Object.values(MODELS)) expect(usd(model, 2000), model).toBeLessThan(0.35);
});

describe('every paid call site', () => {
  const src = path.resolve(__dirname, '../../..');
  const sources = (readdirSync(src, { recursive: true }) as string[])
    .filter((f) => /\.tsx?$/.test(f) && !f.includes('__tests__') && !f.startsWith('lib/costs/'))
    .map((file) => ({ file, text: readFileSync(path.join(src, file), 'utf8') }));

  it('hands its ticket to the ledger', () => {
    const guarded = sources.filter(({ text }) => text.includes('await assertWithinDailyCap('));
    expect(guarded.length).toBeGreaterThan(8);
    for (const { file, text } of guarded) {
      const guards = text.match(/await assertWithinDailyCap\(/g)?.length;
      expect(text.match(/const ticket = await assertWithinDailyCap\(/g)?.length, file).toBe(guards);
      expect(text.match(/\bticket(?:,| \})/g)?.length, file).toBeGreaterThanOrEqual(guards ?? 0);
    }
  });

  it('runs behind the guard', () => {
    const paid =
      /fetch\(\s*'https:\/\/api\.|new (?:OpenAI|Anthropic|FirecrawlApp|Firecrawl)\(|r\.jina\.ai/;
    const guard = /assertWithinDailyCap|withChatCostTracking/;
    const unguarded = sources
      .filter(({ text }) => paid.test(text) && !guard.test(text))
      .map(({ file }) => file);
    // Not called by any page, action or route, and it sends no API key.
    expect(unguarded).toEqual(['lib/ai/meal-pairing-system.ts']);
  });
});
