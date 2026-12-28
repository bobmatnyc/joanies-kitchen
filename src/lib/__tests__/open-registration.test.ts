// @vitest-environment node
/**
 * #22: open registration, end to end through the real Auth.js route handlers.
 *
 * SIMULATED GOOGLE: `fetch` is replaced, so no request leaves the process. The
 * fake discovery and token endpoints return an ID token for whichever fixture
 * identity the test signs in as. Auth.js, the callbacks, the adapter and the
 * favorites action are real, and run on in-process Postgres (PGlite) with the
 * production unique constraints. This cannot prove what real Google sends.
 */

import type { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const RECIPE = 'aaaaaaaa-0000-4000-8000-00000000000a';

const state = vi.hoisted(() => ({
  db: undefined as unknown,
  sessionUser: null as { id: string; name?: string | null } | null,
}));

vi.mock('@/lib/db', () => ({
  get db() {
    return state.db;
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('@/lib/session-user', () => ({
  getSessionUser: async () => state.sessionUser,
  getSessionUserId: async () => state.sessionUser?.id ?? null,
}));

import { createVisibilityDb } from '@/app/actions/__tests__/recipe-visibility-db';
import { addFavorite, getUserFavorites } from '@/app/actions/favorites';
import { accounts, users } from '@/lib/db/auth-schema';
import * as schema from '@/lib/db/schema';
import { favorites, userProfiles } from '@/lib/db/user-discovery-schema';
import { liftSuspension, suspendUser } from '@/lib/suspension';
import { ANA, Browser, CLIENT_ID, type Identity, simulatedGoogleFetch } from './simulated-google';

let client: PGlite;
let db: Awaited<ReturnType<typeof createVisibilityDb>>['db'];
const count = async (table: string) =>
  (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${table}"`)).rows[0].n;

async function signedIn(identity: Identity) {
  const browser = new Browser();
  await browser.signIn(identity);
  return (await browser.session())?.user ?? null;
}

beforeAll(async () => {
  const built = await createVisibilityDb(
    [schema.recipes, userProfiles, favorites, users, accounts],
    { ...schema, userProfiles, favorites, users, accounts },
    { constraints: true }
  );
  client = built.client;
  // The fixture builder omits composite primary keys and foreign keys; add production's.
  await client.exec(`
    ALTER TABLE accounts ADD PRIMARY KEY (provider, provider_account_id);
    ALTER TABLE accounts ADD FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
    ALTER TABLE favorites ADD FOREIGN KEY (user_id) REFERENCES user_profiles(user_id);
  `);
  // An exclusive transaction, so simultaneous sign-ins cannot interleave inside it.
  const batch = (queries: { toSQL(): { sql: string; params: unknown[] } }[]) =>
    client.transaction(async (tx) => {
      const results: unknown[] = [];
      for (const query of queries) {
        const { sql, params } = query.toSQL();
        results.push((await tx.query(sql, params)).rows);
      }
      return results;
    });
  db = Object.assign(built.db, { batch }) as unknown as typeof db;
  state.db = db;
});

beforeEach(async () => {
  vi.stubEnv('AUTH_SECRET', 'simulated-secret');
  vi.stubEnv('AUTH_GOOGLE_ID', CLIENT_ID);
  vi.stubEnv('AUTH_GOOGLE_SECRET', 'simulated-google-secret');
  vi.stubEnv('AUTH_URL', undefined);
  vi.stubEnv('AUTH_TRUST_HOST', 'true');
  vi.stubEnv('AUTH_ADMIN_EMAILS', '');
  vi.stubEnv('AUTH_OPEN_REGISTRATION', '1');
  vi.stubGlobal('fetch', vi.fn(simulatedGoogleFetch));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  state.sessionUser = null;
  await client.exec(
    'DELETE FROM user_suspensions; DELETE FROM favorites; DELETE FROM user_profiles; DELETE FROM recipes; DELETE FROM accounts; DELETE FROM users;'
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('first and returning sign-in (simulated Google)', () => {
  it('creates one ordinary user, and returns the same user next time', async () => {
    const first = await signedIn(ANA);
    expect(first).toMatchObject({ name: 'Ana Test', email: ANA.email, isAdmin: false });
    expect(await signedIn(ANA)).toMatchObject({ id: first.id });
    expect(await count('users')).toBe(1);
    expect(await count('accounts')).toBe(1);
  });

  it('keeps the user when Google reports a new email for the same account', async () => {
    const first = await signedIn(ANA);
    expect(await signedIn({ ...ANA, email: 'ana-new@example.test' })).toMatchObject({
      id: first.id,
    });
    expect(await count('users')).toBe(1);
  });

  it('signs out', async () => {
    const browser = new Browser();
    await browser.signIn(ANA);
    expect(await browser.session()).not.toBeNull();
    await browser.signOut();
    expect(await browser.session()).toBeNull();
  });

  it.each([
    ['/favorites', '/favorites'],
    ['https://evil.example/x', ''],
    ['//evil.example/x', '//evil.example/x'],
  ])('callbackUrl %s stays on this site', async (callbackUrl, expected) => {
    // A leading slash is appended to our own origin, so `//evil…` is a path here.
    expect(await new Browser().signIn(ANA, callbackUrl)).toBe(expected);
  });

  it('lets a new user save a favorite, creating the profile it needs', async () => {
    await db.insert(schema.recipes).values({
      id: RECIPE,
      user_id: 'user_owner',
      name: 'Soup',
      slug: 'soup',
      ingredients: '[]',
      instructions: '[]',
      is_public: true,
      moderation_status: 'approved' as const,
    });
    state.sessionUser = await signedIn(ANA);
    expect(await addFavorite(RECIPE)).toMatchObject({ success: true });
    expect(await getUserFavorites()).toHaveLength(1);
    expect(await count('user_profiles')).toBe(1);
  });
});

describe('one Google identity, one user (simulated Google)', () => {
  it('resolves simultaneous first sign-ins to one user', async () => {
    // Without network latency PGlite runs the sign-ins one after another and hides the race.
    const query = client.query.bind(client);
    vi.spyOn(client, 'query').mockImplementation(async (...args) => {
      const result = await query(...args);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return result as never;
    });
    for (let attempt = 0; attempt < 5; attempt++) {
      const identity = { ...ANA, sub: `race-${attempt}`, email: `race-${attempt}@example.test` };
      const sessions = await Promise.all([1, 2, 3, 4].map(() => signedIn(identity)));
      expect(new Set(sessions.map((user) => user?.id)).size).toBe(1);
      expect(sessions[0]?.id).toBeTruthy();
      expect(await count('users')).toBe(attempt + 1);
      expect(await count('accounts')).toBe(attempt + 1);
    }
    vi.mocked(client.query).mockRestore();
  });

  it.each(['Seeded@Example.TEST', 'seeded@example.test'])(
    'gives a pre-seeded user (%s) their own id and role, whatever the letter case',
    async (stored) => {
      await db.insert(users).values({ id: 'user_seeded', email: stored, is_admin: true });
      const user = await signedIn({ ...ANA, email: 'SEEDED@example.test' });
      expect(user).toMatchObject({ id: 'user_seeded', isAdmin: true });
      expect(await signedIn({ ...ANA, email: 'seeded@EXAMPLE.test' })).toMatchObject({
        id: 'user_seeded',
      });
      expect(await count('users')).toBe(1);
    }
  );
});

describe('account takeover is refused (simulated Google)', () => {
  it('refuses a different Google account that presents an existing user’s email', async () => {
    await signedIn(ANA);
    const browser = new Browser();
    expect(await browser.signIn({ ...ANA, sub: 'google-other' })).toBe(
      '/sign-in?error=OAuthAccountNotLinked'
    );
    expect(await browser.session()).toBeNull();
    expect(await count('accounts')).toBe(1);
  });

  it('does not offer that account the undo of a pending deletion', async () => {
    await signedIn(ANA);
    await db.update(users).set({ deletion_requested_at: new Date() });
    expect(await new Browser().signIn({ ...ANA, sub: 'google-other' })).toBe(
      '/sign-in?error=OAuthAccountNotLinked'
    );
    expect(await new Browser().signIn(ANA)).toMatch(/^\/account\/undo-deletion\?token=/);
    expect(await count('users')).toBe(1);
  });

  it('does not attach a second Google account to the user already signed in', async () => {
    const browser = new Browser();
    await browser.signIn(ANA);
    const other = { ...ANA, sub: 'google-bo', email: 'bo@example.test' };
    // Auth.js reports any adapter refusal as `Configuration`.
    expect(await browser.signIn(other)).toBe('/sign-in?error=Configuration');
    expect(await count('accounts')).toBe(1);
    expect(await count('users')).toBe(1);
  });
});

describe('a suspended user cannot sign in (#22, simulated Google)', () => {
  const SUSPENDED = '/sign-in?error=AccountSuspended';

  async function suspendAna(): Promise<string> {
    await db.insert(users).values({ id: 'user_admin', email: 'boss@example.test', is_admin: true });
    const { id } = await signedIn(ANA);
    const outcome = await suspendUser({ actorId: 'user_admin', userId: id, reason: 'Spam' });
    expect(outcome).toBe('suspended');
    return id;
  }

  /** What the purge leaves of the account; the purge itself has its own test. */
  const deleteAna = (id: string) => client.exec(`DELETE FROM users WHERE id = '${id}'`); // accounts follow by cascade

  it('is refused, gets no session, and can sign in again after the lift', async () => {
    const id = await suspendAna();
    const browser = new Browser();
    expect(await browser.signIn(ANA)).toBe(SUSPENDED);
    expect(await browser.session()).toBeNull();
    // By user id alone: Google reports another email and the stored hashes are gone.
    await client.exec('UPDATE user_suspensions SET google_id_hash = NULL, email_hash = NULL');
    expect(await browser.signIn({ ...ANA, email: 'ana-new@example.test' })).toBe(SUSPENDED);
    // Someone else is not affected.
    expect(await signedIn({ ...ANA, sub: 'google-bo', email: 'bo@example.test' })).toBeTruthy();

    const { rows } = await client.query<{ id: string }>('SELECT id FROM user_suspensions');
    await liftSuspension({ actorId: 'user_admin', suspensionId: rows[0].id, reason: 'Mistake' });
    expect(await signedIn(ANA)).toMatchObject({ id });
  });

  it.each([
    ['the same identity', ANA],
    [
      'the email in other letter case, new Google account',
      { ...ANA, sub: 'new', email: 'ANA@Example.TEST' },
    ],
    ['the same Google account, new email', { ...ANA, email: 'ana-new@example.test' }],
  ])('is refused after deleting the account: %s', async (_label, identity) => {
    await deleteAna(await suspendAna());
    expect(await new Browser().signIn(identity)).toBe(SUSPENDED);
    expect(await count('users')).toBe(1);
  });

  it('is refused also with a pending deletion or as a listed admin email', async () => {
    const id = await suspendAna();
    vi.stubEnv('AUTH_ADMIN_EMAILS', ANA.email);
    expect(await new Browser().signIn(ANA)).toBe(SUSPENDED);
    vi.stubEnv('AUTH_ADMIN_EMAILS', '');
    await client.exec(`UPDATE users SET deletion_requested_at = now() WHERE id = '${id}'`);
    expect(await new Browser().signIn(ANA)).toBe(SUSPENDED);
  });
});

describe('an unverified email is refused (simulated Google)', () => {
  it.each([[false], [undefined], ['true']])('email_verified = %o', async (email_verified) => {
    expect(await new Browser().signIn({ ...ANA, email_verified })).toBe(
      '/sign-in?error=EmailNotVerified'
    );
    expect(await count('users')).toBe(0);

    await signedIn(ANA); // now a returning user
    const browser = new Browser();
    expect(await browser.signIn({ ...ANA, email_verified })).toBe(
      '/sign-in?error=EmailNotVerified'
    );
    expect(await browser.session()).toBeNull();
  });
});

describe('sign-up never gives admin (simulated Google)', () => {
  it('ignores admin claims in the profile, the request and a session update', async () => {
    vi.stubEnv('AUTH_ADMIN_EMAILS', 'owner@example.test');
    const browser = new Browser();
    await browser.signIn({ ...ANA, is_admin: true, isAdmin: true, role: 'admin' });
    const csrfToken = await browser.csrf();
    const update = await browser.request('/api/auth/session', {
      csrfToken,
      data: { isAdmin: true, is_admin: true, user: { isAdmin: true } },
    });
    expect((await update.json()).user.isAdmin).toBe(false);
    expect((await browser.session()).user.isAdmin).toBe(false);
    const [row] = await db.select({ admin: users.is_admin }).from(users);
    expect(row.admin).toBe(false);
  });
});

describe('registration switched closed (simulated Google)', () => {
  it.each([undefined, '0'])('AUTH_OPEN_REGISTRATION = %o', async (value) => {
    await signedIn(ANA);
    await db.insert(users).values({ id: 'user_seeded', email: 'seeded@example.test' });
    vi.stubEnv('AUTH_OPEN_REGISTRATION', value);

    const stranger = { ...ANA, sub: 'google-new', email: 'new@example.test' };
    expect(await new Browser().signIn(stranger)).toBe('/sign-in?error=RegistrationClosed');
    expect(await count('users')).toBe(2);
    expect(await signedIn(ANA)).toMatchObject({ email: ANA.email });
    expect(
      await signedIn({ ...ANA, sub: 'google-seeded', email: 'seeded@example.test' })
    ).toMatchObject({ id: 'user_seeded' });
  });
});
