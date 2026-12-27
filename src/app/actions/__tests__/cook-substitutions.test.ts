// @vitest-environment node
/**
 * jk-T0s: substitutions from cooks, end to end below the browser. The actions,
 * the public read, the recipe-page section, the session reader, the admin gate,
 * the limits and the suspension are real, on in-process Postgres (PGlite) with
 * the tables of migrations 0011 and 0012. Only the Auth.js session and the AI
 * client are stubs. The full export and purge run in `src/lib/account-export`
 * and `src/lib/account-purge`.
 */
import { readFileSync } from 'node:fs';
import type { PGlite } from '@electric-sql/pglite';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  db: undefined as unknown,
  sessionUserId: null as string | null,
  askAi: vi.fn(),
}));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({
  get db() {
    return state.db;
  },
}));
vi.mock('@/auth', () => ({
  auth: async () => (state.sessionUserId ? { user: { id: state.sessionUserId } } : null),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('@/lib/ai/openrouter-server', () => ({
  getOpenRouterClient: () => ({ chat: { completions: { create: state.askAi } } }),
}));
vi.mock('@/components/substitutions/SuggestSubstitution', () => ({
  SuggestSubstitution: () => null,
}));

import {
  approveSubstitution,
  deleteSubstitution,
  editSubstitution,
  getMySubstitutions,
  getSubstitutionsForReview,
  rejectSubstitution,
  suggestSubstitution,
} from '@/app/actions/cook-substitutions';
import { liftSuspensionAction, suspendUserAction } from '@/app/actions/user-suspension';
import { CookSubstitutionsSection } from '@/components/substitutions/CookSubstitutionsSection';
import { markAccountDeleted } from '@/lib/account-deletion';
import { findCookSubstitutions } from '@/lib/cook-substitutions';
import { accounts, users } from '@/lib/db/auth-schema';
import * as schema from '@/lib/db/schema';
import { usageCounters } from '@/lib/db/usage-counters-schema';
import { userProfiles } from '@/lib/db/user-discovery-schema';
import { getSubstitutions } from '@/lib/substitutions/substitution-service';
import { createVisibilityDb } from './recipe-visibility-db';

const ADMIN = 'user_admin';
const ANA = 'user_ana';
const BO = 'user_bo';
const LINES = ['2 cups butter, softened', '3 eggs'];
const TEXT = {
  ingredient: 'Butter',
  substitute: 'Olive oil',
  ratio: '3/4 cup for 1 cup',
  note: 'Good in cakes',
};

let client: PGlite;

async function rows(query: string, params: unknown[] = []) {
  return (await client.query(query, params)).rows as Record<string, unknown>[];
}

/** Runs `action` with `userId` signed in. */
async function asUser<T>(userId: string | null, action: () => Promise<T>): Promise<T> {
  state.sessionUserId = userId;
  try {
    return await action();
  } finally {
    state.sessionUserId = null;
  }
}

/** Saves a suggestion as ANA and returns its id. */
async function suggest(text: object = TEXT): Promise<string> {
  expect(await asUser(ANA, () => suggestSubstitution(text))).toEqual({ success: true });
  const [row] = await rows('SELECT id FROM cook_substitutions ORDER BY created_at DESC LIMIT 1');
  return row.id as string;
}

/** The version of `id` that the admin's review list shows now. */
async function version(id: string): Promise<string> {
  const list = await asUser(ADMIN, () => getSubstitutionsForReview('pending'));
  return list.find((row) => row.id === id)?.version ?? '';
}

async function approve(id: string) {
  const seen = await version(id);
  expect(await asUser(ADMIN, () => approveSubstitution(id, seen))).toEqual({ success: true });
}

async function page(): Promise<string | null> {
  const element = await CookSubstitutionsSection({ slugOrId: 'cake' });
  return element && renderToStaticMarkup(element);
}

const count = async (table: string) =>
  (await rows(`SELECT count(*)::int AS n FROM ${table}`))[0].n as number;
const used = async () =>
  (await rows('SELECT coalesce(max(count), 0)::int AS n FROM usage_counters'))[0].n;

beforeAll(async () => {
  const tables = { users, accounts, userProfiles, recipes: schema.recipes, usageCounters };
  const built = await createVisibilityDb(Object.values(tables), tables, { constraints: true });
  client = built.client;
  state.db = built.db;
  // Use the migrations' own tables instead of the fixture builder's.
  await client.exec('DROP TABLE user_suspensions');
  await client.exec(readFileSync('drizzle/0011_user_suspensions.sql', 'utf8'));
  await client.exec(readFileSync('drizzle/0012_cook_substitutions.sql', 'utf8'));
});

beforeEach(async () => {
  // One counting window for the whole test.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-12T10:15:00Z') });
  vi.stubEnv('AUTH_SECRET', 'test-secret');
  vi.stubEnv('AUTH_GOOGLE_ID', 'test-id');
  vi.stubEnv('AUTH_GOOGLE_SECRET', 'test-google-secret');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  state.askAi.mockReset();
  await client.exec(`
    DELETE FROM cook_substitutions; DELETE FROM user_suspensions; DELETE FROM usage_counters;
    DELETE FROM recipes; DELETE FROM users;
    INSERT INTO users (id, email, name, is_admin) VALUES
      ('${ADMIN}', 'admin@example.test', 'Ada', true),
      ('${ANA}', 'ana@example.test', 'Ana Private', false),
      ('${BO}', 'bo@example.test', 'Bo', false);
    INSERT INTO recipes (id, slug, user_id, name, ingredients, instructions, is_public,
      moderation_status, is_system_recipe) VALUES
      ('r1', 'cake', 'system', 'Cake', '["2 cups butter, softened", "3 eggs"]', '["Bake"]',
       true, 'approved', true);
  `);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
afterAll(() => client?.close());

describe('who sees a suggestion', () => {
  it('before approval: its author and an admin, nobody else', async () => {
    const id = await suggest();

    expect(await findCookSubstitutions(LINES)).toEqual([]);
    for (const viewer of [null, BO, ANA, ADMIN]) {
      expect(await asUser(viewer, page), String(viewer)).not.toContain('Olive oil');
    }
    expect(await asUser(ANA, getMySubstitutions)).toMatchObject([
      { id, status: 'pending', ...TEXT },
    ]);
    expect(await asUser(BO, getMySubstitutions)).toEqual([]);
    expect(await asUser(null, getMySubstitutions)).toEqual([]);
    for (const viewer of [null, ANA, BO]) {
      await expect(asUser(viewer, () => getSubstitutionsForReview('pending'))).rejects.toThrow(
        'Admin access required'
      );
    }
    expect(await asUser(ADMIN, () => getSubstitutionsForReview('pending'))).toMatchObject([{ id }]);
  });

  it('after approval: everyone, with the mark and the warning and no author data', async () => {
    const id = await suggest({ ...TEXT, note: '<b>bold</b> https://spam.example' });
    await approve(id);

    expect(await findCookSubstitutions(LINES)).toEqual([
      { id, ...TEXT, note: '<b>bold</b> https://spam.example' },
    ]);
    const html = (await page()) ?? '';
    expect(html).toContain('Olive oil');
    expect(html).toContain('From a cook');
    expect(html).toContain('Allergy warning');
    expect(html).toContain('&lt;b&gt;bold&lt;/b&gt;');
    expect(html).not.toContain('<a ');
    expect(html).not.toMatch(/user_ana|ana@example|Ana Private/);
  });

  it('is shown only for the same ingredient', async () => {
    await approve(await suggest());
    expect(await findCookSubstitutions(['1 cup peanut butter', '2 eggs', '', null])).toEqual([]);
    expect(await findCookSubstitutions([])).toEqual([]);
  });

  it('is shown only for the same form of the ingredient', async () => {
    const id = await suggest({ ...TEXT, ingredient: 'Fresh ginger' });
    await approve(id);
    // The stored key names no form, so rows saved before the form counted still work.
    expect(await rows('SELECT ingredient_key FROM cook_substitutions')).toEqual([
      { ingredient_key: 'ginger' },
    ]);
    expect(await findCookSubstitutions(['1 tsp ground ginger', '1 tbsp ginger'])).toEqual([]);
    expect(await findCookSubstitutions(['1 tbsp fresh ginger, minced'])).toMatchObject([{ id }]);
  });

  it('is never sent to the AI', async () => {
    await approve(await suggest({ ...TEXT, ingredient: 'Zorblat', substitute: 'Quuxfruit' }));
    state.askAi.mockResolvedValue({
      choices: [{ message: { content: '{"substitutions":[]}' } }],
    });
    await getSubstitutions('zorblat');
    expect(state.askAi).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(state.askAi.mock.calls)).not.toMatch(/quuxfruit/i);
  });
});

describe('review', () => {
  it('a rejection hides it, and the author reads the reason', async () => {
    const id = await suggest();
    expect(await asUser(ADMIN, () => rejectSubstitution(id, ' Unsafe '))).toEqual({
      success: true,
    });
    expect(await findCookSubstitutions(LINES)).toEqual([]);
    expect(await asUser(ANA, getMySubstitutions)).toMatchObject([
      { status: 'rejected', reviewNote: 'Unsafe' },
    ]);
  });

  it('a removal after approval hides it at the next read', async () => {
    const id = await suggest();
    await approve(id);
    expect(await page()).toContain('Olive oil');
    expect(await asUser(ADMIN, () => rejectSubstitution(id, 'Complaint'))).toEqual({
      success: true,
    });
    expect(await page()).not.toContain('Olive oil');
  });

  it('an edit after approval hides it until the new text is approved', async () => {
    const id = await suggest();
    await approve(id);
    const edited = { ...TEXT, substitute: 'Peanut oil' };
    expect(await asUser(ANA, () => editSubstitution(id, edited))).toEqual({ success: true });
    expect(await findCookSubstitutions(LINES)).toEqual([]);
    await approve(id);
    expect(await findCookSubstitutions(LINES)).toEqual([{ id, ...edited }]);
  });

  it.each(['ingredient', 'substitute', 'ratio', 'note'])(
    'an approval of a text with another %s is refused',
    async (field) => {
      const id = await suggest();
      const seen = await version(id);
      await asUser(ANA, () => editSubstitution(id, { ...TEXT, [field]: 'Something else' }));
      const result = await asUser(ADMIN, () => approveSubstitution(id, seen));
      expect(result.error).toContain('Reload the page and read it again');
      expect(await rows('SELECT status FROM cook_substitutions')).toEqual([{ status: 'pending' }]);
    }
  );

  it('an open page cannot approve what another admin rejected', async () => {
    const id = await suggest();
    const seen = await version(id);
    await asUser(ADMIN, () => rejectSubstitution(id, 'Unsafe'));
    expect((await asUser(ADMIN, () => approveSubstitution(id, seen))).success).toBe(false);
    expect(await findCookSubstitutions(LINES)).toEqual([]);
  });

  it('a rejection needs a reason, and the list can be searched', async () => {
    const id = await suggest();
    expect((await asUser(ADMIN, () => rejectSubstitution(id, '  '))).success).toBe(false);
    const find = (q: string) => asUser(ADMIN, () => getSubstitutionsForReview('pending', q));
    expect(await find('olive')).toHaveLength(1);
    expect(await find('%')).toHaveLength(0);
  });
});

describe('ownership', () => {
  it.each([
    ['nobody', null],
    ['another user', BO],
  ])('refuses %s in every write', async (_label, viewer) => {
    const id = await suggest();
    const seen = await version(id);
    const before = await rows('SELECT * FROM cook_substitutions');
    const stolen = { ...TEXT, substitute: 'Stolen' };
    for (const write of [
      () => editSubstitution(id, stolen),
      () => deleteSubstitution(id),
      () => approveSubstitution(id, seen),
      () => rejectSubstitution(id, 'x'),
    ]) {
      expect((await asUser(viewer, write)).success).toBe(false);
    }
    expect(await rows('SELECT * FROM cook_substitutions')).toEqual(before);
  });

  it('the author cannot approve, and a user id or status in the form has no effect', async () => {
    const id = await suggest({ ...TEXT, user_id: BO, status: 'approved' });
    const seen = await version(id);
    expect((await asUser(ANA, () => approveSubstitution(id, seen))).success).toBe(false);
    expect(await rows('SELECT user_id, status FROM cook_substitutions')).toEqual([
      { user_id: ANA, status: 'pending' },
    ]);
  });

  it('the author deletes their own', async () => {
    const id = await suggest();
    expect(await asUser(ANA, () => deleteSubstitution(id))).toEqual({ success: true });
    expect(await count('cook_substitutions')).toBe(0);
  });
});

describe('suspension and account deletion', () => {
  it('a suspension hides approved and waiting rows and stops writes; lifting it undoes that', async () => {
    const id = await suggest();
    await approve(id);
    await suggest({ ...TEXT, ingredient: 'Eggs' });
    expect(await asUser(ADMIN, () => suspendUserAction(ANA, 'Spam'))).toEqual({ success: true });

    expect(await findCookSubstitutions(LINES)).toEqual([]);
    expect(await asUser(ADMIN, () => getSubstitutionsForReview('pending'))).toEqual([]);
    const refused = await asUser(ANA, () => suggestSubstitution(TEXT));
    expect(refused.error).toContain('your account is suspended');
    expect((await asUser(ANA, () => editSubstitution(id, TEXT))).success).toBe(false);
    expect((await asUser(ANA, () => deleteSubstitution(id))).success).toBe(false);
    expect(await count('cook_substitutions')).toBe(2);

    const [{ id: suspension }] = await rows('SELECT id FROM user_suspensions');
    await asUser(ADMIN, () => liftSuspensionAction(suspension as string, 'Mistake'));
    expect(await findCookSubstitutions(LINES)).toMatchObject([{ id }]);
  });

  it('a requested deletion hides the rows and stops writes without using the limit', async () => {
    const id = await suggest();
    await approve(id);
    await markAccountDeleted(ANA, true, new Date());
    const before = await used();

    expect(await findCookSubstitutions(LINES)).toEqual([]);
    expect((await asUser(ANA, () => suggestSubstitution(TEXT))).error).toContain(
      'scheduled for deletion'
    );
    expect((await asUser(ANA, () => editSubstitution(id, TEXT))).success).toBe(false);
    expect(await count('cook_substitutions')).toBe(1);
    expect(await used()).toBe(before);
  });

  it('the rows go with the user row', async () => {
    await suggest();
    await rows('DELETE FROM users WHERE id = $1', [ANA]);
    expect(await count('cook_substitutions')).toBe(0);
  });
});

describe('limits', () => {
  it('refuses the eleventh save in an hour, new or edited, and says when to try again', async () => {
    const id = await suggest();
    for (let i = 0; i < 8; i++) await suggest();
    expect(await asUser(ANA, () => editSubstitution(id, TEXT))).toEqual({ success: true });

    const wait = 'You have reached the limit for substitution suggestions. Try again in 45 min.';
    expect(await asUser(ANA, () => suggestSubstitution(TEXT))).toEqual({
      success: false,
      error: wait,
    });
    expect(await asUser(ANA, () => editSubstitution(id, TEXT))).toEqual({
      success: false,
      error: wait,
    });
    expect(await count('cook_substitutions')).toBe(9);
    expect(await asUser(BO, () => suggestSubstitution(TEXT))).toEqual({ success: true });
  });

  it('refuses a bad text in plain words, before it counts', async () => {
    const send = (text: unknown) => asUser(ANA, () => suggestSubstitution(text));
    expect((await send({ ...TEXT, note: 'x'.repeat(501) })).error).toContain('the limit is 500');
    expect((await send({ ...TEXT, substitute: ' ' })).error).toBe('Fill in "What to use instead".');
    expect((await send(null)).success).toBe(false);
    expect(await count('cook_substitutions')).toBe(0);
    expect(await used()).toBe(0);
  });
});

describe('when the database fails', () => {
  it('without the table, the recipe page has no section and a save changes nothing', async () => {
    await client.exec('ALTER TABLE cook_substitutions RENAME TO gone');
    try {
      expect(await page()).toBeNull();
      const result = await asUser(ANA, () => suggestSubstitution(TEXT));
      expect(result.error).toBe('Something went wrong. Nothing was changed. Please try again.');
      expect(await used()).toBe(0);
    } finally {
      await client.exec('ALTER TABLE gone RENAME TO cook_substitutions');
    }
  });

  it('refuses a save that cannot be counted', async () => {
    await client.exec('ALTER TABLE usage_counters RENAME TO gone');
    try {
      expect((await asUser(ANA, () => suggestSubstitution(TEXT))).error).toContain(
        'We cannot accept substitution suggestions right now'
      );
      expect(await count('cook_substitutions')).toBe(0);
    } finally {
      await client.exec('ALTER TABLE gone RENAME TO usage_counters');
    }
  });
});
