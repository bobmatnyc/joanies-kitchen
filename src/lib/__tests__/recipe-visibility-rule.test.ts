// @vitest-environment node
/**
 * Who can see a recipe: the SQL conditions and the in-memory checks give the
 * same answer for every combination of public, status, deleted, system and
 * owner suspended.
 */
import type { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  db: undefined as unknown,
  userId: null as string | null,
  sessionFails: false,
  adminFails: false,
}));

vi.mock('@/lib/session-user', () => ({
  getSessionUserId: async () => {
    if (state.sessionFails) throw new Error('session store down');
    return state.userId;
  },
}));
vi.mock('@/lib/auth-users', () => ({
  getUserAdminFlag: async (userId: string) => {
    if (state.adminFails) throw new Error('users table down');
    return userId === 'admin';
  },
}));
vi.mock('@/lib/db', () => ({
  get db() {
    return state.db;
  },
}));

import { createVisibilityDb } from '@/app/actions/__tests__/recipe-visibility-db';
import * as schema from '@/lib/db/schema';
import {
  isPublicRecipe,
  newRecipeStatus,
  publicOrOwnRecipe,
  publicRecipe,
  publicRecipeOf,
  recipeWithOwnerState,
} from '@/lib/recipe-public';
import { recipeReviewLabel } from '@/lib/recipe-review-status';
import {
  ANONYMOUS_VIEWER,
  canViewRecipe,
  getRecipeViewer,
  isRecipeViewable,
  keepVisible,
  recipeVisibilityCondition,
} from '@/lib/recipe-visibility';

const { recipes } = schema;
const STATUSES = ['approved', 'pending', 'rejected', 'flagged', 'unknown', null];
const OWNER = { userId: 'owner', isAdmin: false };
const OTHER = { userId: 'other', isAdmin: false };
const ADMIN = { userId: 'admin', isAdmin: true };

const ROWS = STATUSES.flatMap((moderation_status) =>
  [true, false].flatMap((is_public) =>
    [true, false].flatMap((is_system_recipe) =>
      [null, new Date('2026-01-01T00:00:00Z')].map((deleted_at) => ({
        id: [
          moderation_status,
          is_public,
          is_system_recipe,
          deleted_at ? 'deleted' : 'live',
        ].join(),
        user_id: 'owner',
        name: 'Soup',
        ingredients: '[]',
        instructions: '[]',
        moderation_status,
        is_public,
        is_system_recipe,
        deleted_at,
      }))
    )
  )
) as (typeof recipes.$inferSelect)[];

const APPROVED_IDS = ['approved,true,false,live', 'approved,true,true,live'];
/** A suspended owner's site recipe stays public; every other one of theirs is hidden. */
const PUBLIC_IDS = [...APPROVED_IDS, 'suspended,approved,true,true,live'];
const LIVE_IDS = ROWS.filter((row) => !row.deleted_at).map((row) => row.id);

// #22: the same rows again for an owner whose suspension is in force.
const SUSPENDED_ROWS = ROWS.map((row) => ({
  ...row,
  id: `suspended,${row.id}`,
  user_id: 'suspended',
}));

let client: PGlite;
const db = () => state.db as typeof import('@/lib/db').db;
const idsWhere = async (condition: ReturnType<typeof recipeVisibilityCondition>) =>
  (await db().select({ id: recipes.id }).from(recipes).where(condition)).map((r) => r.id).sort();

beforeAll(async () => {
  const made = await createVisibilityDb([recipes], schema);
  client = made.client;
  state.db = made.db;
  await db()
    .insert(recipes)
    .values([...ROWS, ...SUSPENDED_ROWS]);
  // The owner's suspension is lifted; the other one is in force.
  await client.exec(`INSERT INTO user_suspensions (id, suspended_user_id, lifted_at) VALUES
    ('s1', 'suspended', NULL), ('s2', 'owner', now())`);
});
afterAll(async () => client?.close());
beforeEach(() => {
  state.userId = null;
  state.sessionFails = false;
  state.adminFails = false;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('who can see a recipe', () => {
  it('the public sees public, approved, live recipes, and only site ones of a suspended owner', async () => {
    expect(await idsWhere(publicRecipe)).toEqual(PUBLIC_IDS);
    expect(await idsWhere(publicOrOwnRecipe(null))).toEqual(PUBLIC_IDS);
    expect(await idsWhere(recipeVisibilityCondition(ANONYMOUS_VIEWER))).toEqual(PUBLIC_IDS);
    expect(await idsWhere(recipeVisibilityCondition(OTHER))).toEqual(PUBLIC_IDS);
  });

  it('the owner sees every state except deleted, and an admin sees everything', async () => {
    expect(await idsWhere(recipeVisibilityCondition(OWNER))).toEqual(
      [...LIVE_IDS, PUBLIC_IDS[2]].sort()
    );
    expect(await idsWhere(recipeVisibilityCondition(ADMIN))).toEqual(
      [...ROWS, ...SUSPENDED_ROWS].map((r) => r.id).sort()
    );
  });

  it('the in-memory checks agree with the SQL', async () => {
    const rows = await db().select(recipeWithOwnerState).from(recipes);
    expect(
      rows
        .filter(isPublicRecipe)
        .map((r) => r.id)
        .sort()
    ).toEqual(PUBLIC_IDS);
    for (const viewer of [ANONYMOUS_VIEWER, OTHER, OWNER, ADMIN]) {
      const inMemory = rows.filter((row) => canViewRecipe(row, viewer)).map((r) => r.id);
      expect(inMemory.sort()).toEqual(await idsWhere(recipeVisibilityCondition(viewer)));
    }
  });

  it('works in raw SQL under a table alias', async () => {
    const result = await db().execute(
      sql`SELECT r.id FROM recipes r WHERE ${publicRecipeOf(alias(recipes, 'r'))} ORDER BY r.id`
    );
    expect(result.rows.map((r) => r.id)).toEqual(PUBLIC_IDS);
  });

  it('keepVisible keeps the order and drops rows that do not match now', async () => {
    const cached = [PUBLIC_IDS[1], 'pending,true,true,live', PUBLIC_IDS[0]].map((id) => ({ id }));
    expect(await keepVisible(cached, publicRecipe)).toEqual([cached[0], cached[2]]);
  });
});

describe('the public view is the default', () => {
  it.each([
    ['no session', () => undefined],
    [
      'a session error',
      () => {
        state.sessionFails = true;
      },
    ],
    [
      'an admin lookup error',
      () => {
        state.userId = 'admin';
        state.adminFails = true;
      },
    ],
  ])('%s', async (_name, arrange) => {
    arrange();
    const viewer = await getRecipeViewer();
    expect(viewer.isAdmin).toBe(false);
    expect(await isRecipeViewable('pending,true,true,live')).toBe(false);
    expect(await isRecipeViewable(PUBLIC_IDS[0])).toBe(true);
  });
});

it('a new recipe waits for review unless an admin or the system adds it', () => {
  expect(newRecipeStatus(false)).toBe('pending');
  expect(newRecipeStatus(true)).toBe('approved');
});

it('the owner reads the review state in plain words', () => {
  expect(recipeReviewLabel(true, 'pending')?.label).toBe('Waiting for review');
  expect(recipeReviewLabel(true, 'approved')).toBeNull();
  expect(recipeReviewLabel(false, 'rejected')?.label).toBe('Not approved');
  // A private recipe does not wait for review, and an approved one is still private.
  expect(recipeReviewLabel(false, 'pending')?.label).toBe('Private');
  expect(recipeReviewLabel(false, 'approved')?.label).toBe('Private');
});

// #354: administrators read these recipes too, so no description says that only the owner does.
it.each([
  [
    true,
    'rejected',
    "This recipe was reviewed and not approved. Only you and Joanie's Kitchen administrators can see it.",
  ],
  [
    true,
    'flagged',
    "This recipe is being checked. Only you and Joanie's Kitchen administrators can see it for now.",
  ],
  [
    false,
    'pending',
    "Only you and Joanie's Kitchen administrators can see this recipe. If you make it public, it is reviewed first.",
  ],
  [false, 'approved', "Only you and Joanie's Kitchen administrators can see this recipe."],
  [
    true,
    'pending',
    "Only you and Joanie's Kitchen administrators can see this recipe until it is approved.",
  ],
])('names the administrators to the owner (public %s, %s)', (isPublic, status, description) => {
  expect(recipeReviewLabel(isPublic, status)?.description).toBe(description);
});
