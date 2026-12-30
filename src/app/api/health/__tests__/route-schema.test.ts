// @vitest-environment node
/** /api/health answers 503 while a table that every recipe query reads is missing. */
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@/lib/db', () => ({
  get db() {
    return state.db;
  },
}));

import { GET } from '../route';

const client = new PGlite();
state.db = drizzle(client);

beforeEach(() => {
  for (const name of ['AUTH_SECRET', 'AUTH_GOOGLE_ID', 'AUTH_GOOGLE_SECRET']) {
    vi.stubEnv(name, 'set');
  }
});
afterEach(() => vi.unstubAllEnvs());
afterAll(() => client.close());

it('is 503 without naming the table, and 200 when it exists, also empty', async () => {
  const missing = await GET();
  expect(missing.status).toBe(503);
  expect(await missing.text()).not.toMatch(/suspen|relation/i);

  await client.exec('CREATE TABLE user_suspensions (id text)');
  expect((await GET()).status).toBe(200);
});
