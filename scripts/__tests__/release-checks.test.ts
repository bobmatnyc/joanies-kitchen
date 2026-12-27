// @vitest-environment node
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkReleaseSchema, checkSiteRecipes, type RunQuery } from '../lib/release-checks';

const client = new PGlite();
const query: RunQuery = async (text) => (await client.query<Record<string, unknown>>(text)).rows;
const failing: RunQuery = async () => {
  throw new Error('connect postgres://user:secret@host/db failed');
};

let lines: string[];
const log = (line: string) => void lines.push(line);

beforeEach(async () => {
  lines = [];
  await client.exec(`DROP TABLE IF EXISTS user_suspensions;
    DROP TABLE IF EXISTS cook_substitutions; DROP TABLE IF EXISTS recipes;
    CREATE TABLE recipes (is_system_recipe boolean, is_public boolean,
      moderation_status text, deleted_at timestamp);`);
});
afterAll(() => client.close());

describe('checkReleaseSchema', () => {
  it.each([undefined, '', 'preview', 'development'])(
    'makes no query when VERCEL_ENV is %j',
    async (vercelEnv) => {
      const spy = vi.fn(failing);
      expect(await checkReleaseSchema(vercelEnv, spy, log)).toBe(0);
      expect(spy).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['user_suspensions', 'cook_substitutions'],
    ['cook_substitutions', 'user_suspensions'],
  ])('fails a production build until %s and %s both exist', async (first, second) => {
    expect(await checkReleaseSchema('production', query, log)).toBe(1);
    await client.exec(`CREATE TABLE ${first} (id text)`);
    expect(await checkReleaseSchema('production', query, log)).toBe(1);
    await client.exec(`CREATE TABLE ${second} (id text)`);
    expect(await checkReleaseSchema('production', query, log)).toBe(0);
  });

  it('fails a production build on an error and prints no detail', async () => {
    expect(await checkReleaseSchema('production', failing, log)).toBe(1);
    expect(lines.join()).not.toMatch(/secret|postgres:/);
  });

  it('fails a production build without DATABASE_URL', async () => {
    vi.stubEnv('DATABASE_URL', '');
    expect(await checkReleaseSchema('production', undefined, log)).toBe(1);
    vi.unstubAllEnvs();
  });
});

describe('checkSiteRecipes', () => {
  it('counts live site recipes that are not public and approved', async () => {
    await client.exec(`INSERT INTO recipes VALUES
      (true, true, 'approved', NULL), (false, false, 'pending', NULL),
      (true, false, 'rejected', now())`);
    expect(await checkSiteRecipes(query, log)).toBe(0);
    await client.exec(`INSERT INTO recipes VALUES
      (true, NULL, 'approved', NULL), (true, true, 'pending', NULL), (true, true, NULL, NULL)`);
    expect(await checkSiteRecipes(query, log)).toBe(1);
    expect(lines.join()).toContain('not public and approved: 3');
  });

  it('fails on an error and prints no detail', async () => {
    expect(await checkSiteRecipes(failing, log)).toBe(1);
    expect(lines.join()).not.toMatch(/secret|postgres:/);
  });
});
