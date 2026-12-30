import { DrizzleAdapter } from '@auth/drizzle-adapter';
import { and, eq, notExists, type SQL, sql } from 'drizzle-orm';
import type { Adapter, AdapterAccount, AdapterUser } from 'next-auth/adapters';
import { emailMatches, normalizeEmail } from '@/lib/auth-users';
import { db } from '@/lib/db';
import { accounts, users, verificationTokens } from '@/lib/db/auth-schema';
import { isUniqueViolation } from '@/lib/utils/error-handling';

/**
 * The Auth.js database adapter, hardened for open registration — #22.
 *
 * Why: the stock Drizzle adapter fails the loser of two simultaneous first
 * sign-ins, and links any Google account Auth.js hands it. Auth.js hands it one
 * in two cases that could take over an account: a new Google account with the
 * email of an existing user, and a Google sign-in while another user's session
 * cookie is present.
 * What: the stock adapter with three methods replaced:
 * - `getUserByEmail` ignores letter case.
 * - `createUser` writes only name, email and image, never `is_admin`. When the
 *   email was taken meanwhile it returns that row instead of failing.
 * - `linkAccount` gives a user at most one account per provider. A second
 *   identity throws, which ends the sign-in; the same one is a no-op.
 * Uniqueness rests on `users_email_unique` and the `accounts` primary key.
 * Test: `src/lib/__tests__/open-registration.test.ts`
 */

const text = (value: unknown): SQL<string | null> => sql`${value ?? null}::text`;

async function linkAccount(account: AdapterAccount): Promise<void> {
  const { userId, provider, providerAccountId } = account;
  // The row lock is its own statement so the insert, which takes a new snapshot,
  // sees an account another sign-in linked while this one waited.
  await db.batch([
    db.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update'),
    db
      .insert(accounts)
      .select(
        db
          .select({
            userId: users.id,
            type: text(account.type).as('type'),
            provider: text(provider).as('provider'),
            providerAccountId: text(providerAccountId).as('provider_account_id'),
            refresh_token: text(account.refresh_token).as('refresh_token'),
            access_token: text(account.access_token).as('access_token'),
            expires_at: sql`${account.expires_at ?? null}::integer`.as('expires_at'),
            token_type: text(account.token_type).as('token_type'),
            scope: text(account.scope).as('scope'),
            id_token: text(account.id_token).as('id_token'),
            session_state: text(account.session_state).as('session_state'),
          })
          .from(users)
          .where(
            and(
              eq(users.id, userId),
              notExists(
                db
                  .select({ one: sql`1` })
                  .from(accounts)
                  .where(and(eq(accounts.userId, userId), eq(accounts.provider, provider)))
              )
            )
          )
      )
      .onConflictDoNothing(),
  ]);

  const [linked] = await db
    .select({ userId: accounts.userId })
    .from(accounts)
    .where(and(eq(accounts.provider, provider), eq(accounts.providerAccountId, providerAccountId)))
    .limit(1);
  if (linked?.userId !== userId) {
    throw new Error(`The user already has another ${provider} account; not linking a second one.`);
  }
}

export function buildAuthAdapter(): Adapter {
  const base = DrizzleAdapter(db, {
    usersTable: users,
    accountsTable: accounts,
    verificationTokensTable: verificationTokens,
  });

  async function getUserByEmail(email: string): Promise<AdapterUser | null> {
    const [row] = await db.select().from(users).where(emailMatches(email)).limit(1);
    return (row as AdapterUser | undefined) ?? null;
  }

  async function createUser(data: AdapterUser): Promise<AdapterUser> {
    const email = normalizeEmail(data.email);
    if (!email) throw new Error('A new user needs an email.');
    try {
      const [row] = await db
        .insert(users)
        .values({ name: data.name, email, image: data.image })
        .returning();
      return row as AdapterUser;
    } catch (error) {
      // A simultaneous first sign-in created the row; `linkAccount` still checks the identity.
      const existing = isUniqueViolation(error) ? await getUserByEmail(email) : null;
      if (!existing) throw error;
      return existing;
    }
  }

  return { ...base, getUserByEmail, createUser, linkAccount };
}
