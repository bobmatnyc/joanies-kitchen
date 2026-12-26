// @vitest-environment node
/**
 * #22: suspending a user, end to end below the browser. The admin actions, the
 * session reader, the admin gate, the API key check, the undo action and the
 * public reads are real, on in-process Postgres (PGlite) with the table that
 * migration 0011 creates. Only the Auth.js session is a stub. Sign-in is covered
 * in `src/lib/__tests__/open-registration.test.ts`, the purge in
 * `src/lib/account-purge/__tests__/account-purge.test.ts`.
 */
import { readFileSync } from 'node:fs';
import type { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  db: undefined as unknown,
  sessionUserId: null as string | null,
}));
vi.mock('@/lib/db', () => ({
  get db() {
    return state.db;
  },
}));
vi.mock('@/auth', () => ({
  auth: async () => (state.sessionUserId ? { user: { id: state.sessionUserId } } : null),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

import { createVisibilityDb } from '@/app/actions/__tests__/recipe-visibility-db';
import { undoAccountDeletion } from '@/app/actions/account-deletion';
import { restoreRecipe } from '@/app/actions/admin-content';
import { getPublicCollections, getUserCollections } from '@/app/actions/collections';
import { getRecipeRatings } from '@/app/actions/rate-recipe';
import { getPublicRecipes, getRecipe } from '@/app/actions/recipes';
import { addRecipeComment, getRecipeCommentCount, getRecipeComments } from '@/app/actions/social';
import { getProfileByUsername } from '@/app/actions/user-profiles';
import {
  findUsers,
  liftSuspensionAction,
  listSuspensions,
  suspendUserAction,
} from '@/app/actions/user-suspension';
import { markAccountDeleted } from '@/lib/account-deletion';
import { insertUnlessPendingDeletion } from '@/lib/account-deletion/guarded-insert';
import { issueUndoToken } from '@/lib/account-deletion/undo-token';
import { generateApiKey } from '@/lib/api-auth/key-generator';
import { validateApiKey } from '@/lib/api-auth/key-service';
import { apiKeys, apiKeyUsage } from '@/lib/db/api-keys-schema';
import { accounts, users } from '@/lib/db/auth-schema';
import * as schema from '@/lib/db/schema';
import { collectionRecipes, collections, userProfiles } from '@/lib/db/user-discovery-schema';
import { insertProfileUnlessPendingDeletion } from '@/lib/ensure-user-profile';
import { findViewableRecipe } from '@/lib/recipe-visibility';
import { collectionService } from '@/lib/services/collection-service';
import { socialService } from '@/lib/services/social-service';
import { getSessionUserId } from '@/lib/session-user';
import { liftSuspension, suspendUser } from '@/lib/suspension';

const ADMIN = 'user_admin';
const ADMIN_2 = 'user_admin_2';
const ANA = 'user_ana';
const BO = 'user_bo';
const PUBLIC = 'aaaaaaaa-0000-4000-8000-00000000000a';
const SITE = 'aaaaaaaa-0000-4000-8000-00000000000b';
const TRASHED = 'aaaaaaaa-0000-4000-8000-00000000000c';
const BO_RECIPE = 'aaaaaaaa-0000-4000-8000-00000000000d';

let client: PGlite;

async function rows(query: string, params: unknown[] = []) {
  return (await client.query(query, params)).rows as Record<string, unknown>[];
}

/** Suspends `userId` as ADMIN, leaves no session, and returns the suspension's id. */
async function suspend(userId = ANA): Promise<string> {
  state.sessionUserId = ADMIN;
  expect(await suspendUserAction(userId, ' Spam ')).toEqual({ success: true });
  state.sessionUserId = null;
  const [row] = await rows(
    'SELECT id FROM user_suspensions WHERE suspended_user_id = $1 AND lifted_at IS NULL',
    [userId]
  );
  return row.id as string;
}

async function storeKey(userId: string): Promise<string> {
  const { key, hash, prefix } = generateApiKey('production');
  await rows(
    `INSERT INTO api_keys (user_id, name, key_hash, key_prefix, scopes, created_by)
     VALUES ($1, 'k', $2, $3, '["read:recipes"]'::jsonb, $1)`,
    [userId, hash, prefix]
  );
  return key;
}

/** Makes every query that names user_suspensions fail; undone in `afterEach`. */
const breakLookup = () => client.exec('ALTER TABLE user_suspensions RENAME TO broken');

beforeAll(async () => {
  const tables = {
    users,
    accounts,
    userProfiles,
    recipes: schema.recipes,
    recipeRatings: schema.recipeRatings,
    recipeComments: schema.recipeComments,
    collections,
    collectionRecipes,
    apiKeys,
    apiKeyUsage,
  };
  const built = await createVisibilityDb(
    Object.values(tables),
    { ...schema, ...tables },
    { constraints: true }
  );
  client = built.client;
  state.db = built.db;
  // Use the migration's own table and index instead of the fixture builder's.
  await client.exec('DROP TABLE user_suspensions');
  await client.exec(readFileSync('drizzle/0011_user_suspensions.sql', 'utf8'));
});

beforeEach(async () => {
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('AUTH_SECRET', 'test-secret');
  vi.stubEnv('AUTH_GOOGLE_ID', 'test-id');
  vi.stubEnv('AUTH_GOOGLE_SECRET', 'test-google-secret');
  vi.stubEnv('AUTH_ADMIN_EMAILS', '');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  state.sessionUserId = null;
  await client.exec(`
    DELETE FROM user_suspensions; DELETE FROM api_key_usage; DELETE FROM api_keys;
    DELETE FROM collection_recipes; DELETE FROM collections; DELETE FROM recipe_ratings;
    DELETE FROM recipe_comments; DELETE FROM recipes; DELETE FROM user_profiles;
    DELETE FROM accounts; DELETE FROM users;
    INSERT INTO users (id, email, is_admin) VALUES
      ('${ADMIN}', 'admin@example.test', true), ('${ADMIN_2}', 'admin2@example.test', true),
      ('${ANA}', 'Ana@Example.test', false), ('${BO}', 'bo@example.test', false);
    INSERT INTO accounts (user_id, type, provider, provider_account_id) VALUES
      ('${ANA}', 'oidc', 'google', 'google-ana');
    INSERT INTO user_profiles (user_id, username, display_name, is_public) VALUES
      ('${ANA}', 'ana', 'Ana', true), ('${BO}', 'bo', 'Bo', true);
    INSERT INTO recipes (id, user_id, name, ingredients, instructions, is_public,
      moderation_status, is_system_recipe) VALUES
      ('${PUBLIC}', '${ANA}', 'Soup', '[]', '[]', true, 'approved', false),
      ('${SITE}', '${ANA}', 'Site soup', '[]', '[]', true, 'approved', true),
      ('${TRASHED}', '${ANA}', 'Old soup', '[]', '[]', true, 'approved', false),
      ('${BO_RECIPE}', '${BO}', 'Stew', '[]', '[]', true, 'approved', false);
    UPDATE recipes SET deleted_at = now(), deleted_by = '${ADMIN}' WHERE id = '${TRASHED}';
    INSERT INTO recipe_comments (recipe_id, user_id, content) VALUES
      ('${BO_RECIPE}', '${ANA}', 'from ana'), ('${BO_RECIPE}', '${BO}', 'from bo');
    INSERT INTO recipe_ratings (recipe_id, user_id, rating, review) VALUES
      ('${BO_RECIPE}', '${ANA}', 1, 'from ana'), ('${BO_RECIPE}', '${BO}', 5, 'from bo');
    INSERT INTO collections (user_id, name, slug, is_public) VALUES
      ('${ANA}', 'Ana box', 'ana-box', true), ('${BO}', 'Bo box', 'bo-box', true);
  `);
});

afterEach(async () => {
  await client.exec('ALTER TABLE IF EXISTS broken RENAME TO user_suspensions');
  vi.unstubAllEnvs();
});

describe('who may suspend', () => {
  it.each([
    ['nobody', null],
    ['an ordinary user', BO],
  ])('refuses %s in every action', async (_label, sessionUserId) => {
    const id = await suspend();
    state.sessionUserId = sessionUserId;
    expect((await suspendUserAction(ADMIN_2, 'Spam')).success).toBe(false);
    expect((await liftSuspensionAction(id, 'Mistake')).success).toBe(false);
    await expect(findUsers('ana')).rejects.toThrow('Admin access required');
    await expect(listSuspensions()).rejects.toThrow('Admin access required');
    expect(await rows('SELECT 1 FROM user_suspensions WHERE lifted_at IS NULL')).toHaveLength(1);
  });

  it('refuses a suspended admin', async () => {
    await suspend(ADMIN_2);
    state.sessionUserId = ADMIN_2;
    expect((await suspendUserAction(ADMIN, 'Revenge')).success).toBe(false);
    expect(await rows('SELECT 1 FROM user_suspensions')).toHaveLength(1);
  });

  it('refuses suspending yourself, so the last admin always stays', async () => {
    state.sessionUserId = ADMIN;
    expect(await suspendUserAction(ADMIN, 'Oops')).toEqual({
      success: false,
      error: 'You cannot suspend yourself.',
    });
    expect(await rows('SELECT 1 FROM user_suspensions')).toEqual([]);
  });

  it('writes nothing when the acting admin was suspended or demoted after the gate', async () => {
    // Two admins suspend each other: the second write runs after the first one.
    const act = () => suspendUser({ actorId: ADMIN_2, userId: ADMIN, reason: 'x' });
    const id = await suspend(ADMIN_2);
    expect(await act()).toBe('not-allowed');
    await liftSuspension({ actorId: ADMIN, suspensionId: id, reason: 'x' });
    await rows('UPDATE users SET is_admin = false WHERE id = $1', [ADMIN_2]);
    expect(await act()).toBe('not-allowed');
    expect(await rows('SELECT 1 FROM user_suspensions WHERE lifted_at IS NULL')).toEqual([]);
  });

  it('lifts nothing when the acting admin was suspended or demoted after the gate', async () => {
    const id = await suspend();
    const own = await suspend(ADMIN_2);
    const lift = (suspensionId: string) =>
      liftSuspension({ actorId: ADMIN_2, suspensionId, reason: 'x' });
    const unchanged = async () => {
      expect(
        await rows('SELECT 1 FROM user_suspensions WHERE id = $1 AND lifted_at IS NULL', [id])
      ).toHaveLength(1);
      expect(await findViewableRecipe(PUBLIC, { userId: null, isAdmin: false })).toBeNull();
      expect(
        await rows('SELECT 1 FROM user_profiles WHERE user_id = $1 AND NOT is_public', [ANA])
      ).toHaveLength(1);
    };
    expect(await lift(id)).toBe('not-allowed');
    expect(await lift(own)).toBe('not-allowed');
    await unchanged();
    await liftSuspension({ actorId: ADMIN, suspensionId: own, reason: 'x' });
    await rows('UPDATE users SET is_admin = false WHERE id = $1', [ADMIN_2]);
    expect(await lift(id)).toBe('not-allowed');
    await unchanged();
    await rows('UPDATE users SET is_admin = true WHERE id = $1', [ADMIN_2]);
    expect(await lift(id)).toBe('lifted');
  });

  it.each(['', '   ', 'x'.repeat(1001)])('refuses the reason %j', async (reason) => {
    state.sessionUserId = ADMIN;
    expect((await suspendUserAction(ANA, reason)).success).toBe(false);
    expect(await rows('SELECT 1 FROM user_suspensions')).toEqual([]);
    const id = await suspend();
    state.sessionUserId = ADMIN;
    expect((await liftSuspensionAction(id, reason)).success).toBe(false);
    expect(await rows('SELECT 1 FROM user_suspensions WHERE lifted_at IS NULL')).toHaveLength(1);
  });

  it('refuses an unknown user and a second suspension', async () => {
    await suspend();
    state.sessionUserId = ADMIN;
    expect((await suspendUserAction('nobody', 'x')).error).toBe('User not found.');
    expect((await suspendUserAction(ANA, 'x')).error).toBe('This user is already suspended.');
    expect(await rows('SELECT 1 FROM user_suspensions')).toHaveLength(1);
  });
});

describe('the record', () => {
  it('holds who, when and why for both steps, and no email or Google id', async () => {
    const id = await suspend();
    const [open] = await rows('SELECT * FROM user_suspensions');
    expect(open).toMatchObject({ suspended_user_id: ANA, suspended_by: ADMIN, reason: 'Spam' });
    expect(open.suspended_at).toBeInstanceOf(Date);
    expect(open.google_id_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(open.email_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(open)).not.toMatch(/google-ana|example\.test/i);

    state.sessionUserId = ADMIN_2;
    expect(await liftSuspensionAction(id, 'Mistake')).toEqual({ success: true });
    expect((await liftSuspensionAction(id, 'Again')).success).toBe(false);
    const [lifted] = await rows('SELECT * FROM user_suspensions');
    expect(lifted).toMatchObject({
      reason: 'Spam',
      lifted_by: ADMIN_2,
      lift_reason: 'Mistake',
      google_id_hash: null,
      email_hash: null,
    });
    expect(lifted.lifted_at).toBeInstanceOf(Date);
  });

  it('goes away with the lift when the account is already deleted', async () => {
    const id = await suspend();
    const boId = await suspend(BO);
    await rows('DELETE FROM users WHERE id = $1', [ANA]);
    for (const suspensionId of [id, boId]) {
      const lift = { actorId: ADMIN, suspensionId, reason: 'x' };
      expect(await liftSuspension(lift)).toBe('lifted');
    }
    expect(await rows('SELECT id FROM user_suspensions')).toEqual([{ id: boId }]);
  });

  it('is what the admin page lists', async () => {
    const id = await suspend();
    state.sessionUserId = ADMIN;
    expect(await findUsers('ANA@')).toMatchObject([{ id: ANA, username: 'ana', suspensionId: id }]);
    expect(await findUsers('%')).toEqual([]);
    await rows('DELETE FROM users WHERE id = $1', [ANA]);
    expect(await listSuspensions()).toMatchObject([{ id, userId: ANA, email: null }]);
  });
});

describe('access', () => {
  it('ends an existing session at its next request and returns it after the lift', async () => {
    state.sessionUserId = ANA;
    expect(await getSessionUserId()).toBe(ANA);
    const id = await suspend();
    state.sessionUserId = ANA;
    expect(await getSessionUserId()).toBeNull();
    state.sessionUserId = BO;
    expect(await getSessionUserId()).toBe(BO);
    await liftSuspension({ actorId: ADMIN, suspensionId: id, reason: 'x' });
    state.sessionUserId = ANA;
    expect(await getSessionUserId()).toBe(ANA);
  });

  it('tells a suspended user why a comment is refused, and a visitor only to sign in', async () => {
    await suspend();
    state.sessionUserId = ANA;
    expect(await addRecipeComment('any-recipe', 'Hello')).toEqual({
      success: false,
      error: 'This account is suspended.',
    });
    state.sessionUserId = null;
    expect(await addRecipeComment('any-recipe', 'Hello')).toEqual({
      success: false,
      error: 'Authentication required',
    });
  });

  it('stays refused when the users row is gone', async () => {
    await suspend();
    await rows('DELETE FROM users WHERE id = $1', [ANA]);
    state.sessionUserId = ANA;
    expect(await getSessionUserId()).toBeNull();
  });

  it('refuses the API keys of the suspended user only', async () => {
    const [anaKey, boKey] = [await storeKey(ANA), await storeKey(BO)];
    expect(await validateApiKey(anaKey)).toMatchObject({ valid: true });
    const id = await suspend();
    expect(await validateApiKey(anaKey)).toMatchObject({ valid: false, reason: 'inactive' });
    expect(await validateApiKey(boKey)).toMatchObject({ valid: true });
    await liftSuspension({ actorId: ADMIN, suspensionId: id, reason: 'x' });
    expect(await validateApiKey(anaKey)).toMatchObject({ valid: true });
  });

  it('refuses the undo of a deletion while suspended', async () => {
    const requestedAt = new Date(Date.now() - 1000);
    await markAccountDeleted(ANA, false, requestedAt);
    const token = issueUndoToken({ userId: ANA, requestedAtMs: requestedAt.getTime() });
    const id = await suspend();
    expect(await undoAccountDeletion(token)).toEqual({
      success: false,
      error: 'This account is suspended.',
    });
    await liftSuspension({ actorId: ADMIN, suspensionId: id, reason: 'x' });
    expect((await undoAccountDeletion(token)).success).toBe(true);
  });
});

describe('when the suspension table cannot be read', () => {
  it('refuses sessions, keys and undo, and recovers with the database', async () => {
    const key = await storeKey(BO);
    const requestedAt = new Date(Date.now() - 1000);
    await markAccountDeleted(ANA, false, requestedAt);
    const token = issueUndoToken({ userId: ANA, requestedAtMs: requestedAt.getTime() });
    state.sessionUserId = BO;
    await breakLookup();
    expect(await getSessionUserId()).toBeNull();
    expect(await validateApiKey(key)).toMatchObject({ valid: false });
    expect((await undoAccountDeletion(token)).success).toBe(false);
    await client.exec('ALTER TABLE broken RENAME TO user_suspensions');
    expect(await getSessionUserId()).toBe(BO);
    expect(await validateApiKey(key)).toMatchObject({ valid: true });
  });

  it('a failed suspend or lift changes nothing and says so', async () => {
    const failOnProfiles = `
      CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
      CREATE TRIGGER refuse BEFORE UPDATE ON user_profiles EXECUTE FUNCTION refuse();`;
    const restore = 'DROP TRIGGER refuse ON user_profiles; DROP FUNCTION refuse;';

    state.sessionUserId = ADMIN;
    await client.exec(failOnProfiles);
    expect((await suspendUserAction(ANA, 'x')).success).toBe(false);
    await client.exec(restore);
    expect(await rows('SELECT 1 FROM user_suspensions')).toEqual([]);

    const id = await suspend();
    state.sessionUserId = ADMIN;
    await client.exec(failOnProfiles);
    expect((await liftSuspensionAction(id, 'x')).success).toBe(false);
    await client.exec(restore);
    expect(await rows('SELECT 1 FROM user_suspensions WHERE lifted_at IS NULL')).toHaveLength(1);
  });
});

describe('content', () => {
  const anonymous = { userId: null, isAdmin: false };

  /** What a signed-out visitor sees of Ana. */
  async function visible() {
    state.sessionUserId = null;
    const comments = await getRecipeComments(BO_RECIPE);
    const commentCount = await getRecipeCommentCount(BO_RECIPE);
    return {
      recipe: (await findViewableRecipe(PUBLIC, anonymous)) !== null,
      recipePage: (await getRecipe(PUBLIC)).success,
      siteRecipePage: (await getRecipe(SITE)).success,
      listedRecipes: (await getPublicRecipes()).data?.map((r) => r.id).sort(),
      profile: (await getProfileByUsername('ana')) !== null,
      comments: comments.success && comments.data.map((c) => c.content).sort(),
      commentCount: commentCount.success && commentCount.data,
      apiComments: (await socialService.getComments(BO_RECIPE)).length,
      apiCommentCount: await socialService.getCommentCount(BO_RECIPE),
      reviews: (await getRecipeRatings(BO_RECIPE)).map((r) => r.review).sort(),
      listedCollections: (await getPublicCollections()).length,
      collections: (await getUserCollections(ANA)).length,
      apiCollections: (await collectionService.findByUserId(ANA, { includePrivate: false })).length,
      apiPublicCollections: (await collectionService.findPublic()).length,
    };
  }

  const SHOWN = {
    recipe: true,
    recipePage: true,
    siteRecipePage: true,
    listedRecipes: [PUBLIC, SITE, BO_RECIPE],
    profile: true,
    comments: ['from ana', 'from bo'],
    commentCount: 2,
    apiComments: 2,
    apiCommentCount: 2,
    reviews: ['from ana', 'from bo'],
    listedCollections: 2,
    collections: 1,
    apiCollections: 1,
    apiPublicCollections: 2,
  };

  it('is hidden while suspended, not removed, and all of it returns', async () => {
    const stored = () =>
      rows(`SELECT id::text FROM recipes UNION ALL SELECT id::text FROM recipe_comments
        UNION ALL SELECT id::text FROM recipe_ratings UNION ALL SELECT id::text FROM collections
        UNION ALL SELECT id::text FROM user_profiles ORDER BY 1`);
    const before = await stored();
    expect(await visible()).toEqual(SHOWN);

    const id = await suspend();
    expect(await visible()).toEqual({
      recipe: false,
      recipePage: false,
      siteRecipePage: true,
      listedRecipes: [SITE, BO_RECIPE],
      profile: false,
      comments: ['from bo'],
      commentCount: 1,
      apiComments: 1,
      apiCommentCount: 1,
      reviews: ['from bo'],
      listedCollections: 1,
      collections: 0,
      apiCollections: 0,
      apiPublicCollections: 1,
    });
    expect(await findViewableRecipe(SITE, anonymous)).not.toBeNull();
    expect(await findViewableRecipe(BO_RECIPE, anonymous)).not.toBeNull();
    expect(await stored()).toEqual(before);

    await liftSuspension({ actorId: ADMIN, suspensionId: id, reason: 'x' });
    expect(await visible()).toEqual(SHOWN);
  });

  it('a save already running when the suspension lands publishes nothing', async () => {
    // The caller passed the session check before the suspension; the writes come after it.
    const save = (id: string, userId: string) =>
      insertUnlessPendingDeletion(
        schema.recipes,
        {
          id,
          user_id: userId,
          name: 'New',
          ingredients: '[]',
          instructions: '[]',
          is_public: true,
        },
        userId
      );
    await suspend();
    expect(await save('new-ana', ANA)).toEqual({ allowed: false, row: null });
    expect(await rows(`SELECT 1 FROM recipes WHERE id = 'new-ana'`)).toEqual([]);
    expect((await save('new-bo', BO)).allowed).toBe(true);

    await rows('DELETE FROM user_profiles WHERE user_id = $1', [ANA]);
    const profile = { user_id: ANA, username: 'ana', display_name: 'Ana', is_public: true };
    await insertProfileUnlessPendingDeletion(profile, { ignoreUserIdConflict: true });
    expect(await rows('SELECT 1 FROM user_profiles WHERE user_id = $1', [ANA])).toEqual([]);
  });

  it('writes no recipe: the visibility rule hides them on read', async () => {
    const stored = () => rows('SELECT * FROM recipes ORDER BY id');
    const before = await stored();
    const id = await suspend();
    expect(await stored()).toEqual(before);
    await liftSuspension({ actorId: ADMIN, suspensionId: id, reason: 'x' });
    expect(await stored()).toEqual(before);
  });

  it('a restored recipe of a suspended user stays hidden until the lift', async () => {
    const id = await suspend();
    state.sessionUserId = ADMIN;
    expect((await restoreRecipe(TRASHED)).success).toBe(true);
    expect(await findViewableRecipe(TRASHED, anonymous)).toBeNull();
    await liftSuspension({ actorId: ADMIN, suspensionId: id, reason: 'x' });
    expect(await findViewableRecipe(TRASHED, anonymous)).not.toBeNull();
  });

  it('a lift does not show what was hidden for another reason', async () => {
    await rows('UPDATE user_profiles SET is_public = false WHERE user_id = $1', [ANA]);
    const id = await suspend();
    await liftSuspension({ actorId: ADMIN, suspensionId: id, reason: 'x' });
    expect(await findViewableRecipe(TRASHED, anonymous)).toBeNull();
    expect(await getProfileByUsername('ana')).toBeNull();
  });
});
