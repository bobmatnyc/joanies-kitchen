import { isNull } from 'drizzle-orm';
import {
  boolean,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

/**
 * Auth.js (NextAuth v5) tables — #22.
 *
 * Why: auth runs on Auth.js with JWT sessions; the Drizzle adapter
 * needs `users` and `accounts` to link a Google login to an app user id.
 * What: `users.id` is text so the one real pre-existing Clerk id keeps every
 * row that references it attached; new rows get a UUID. `is_admin` is the
 * single source of truth for admin access. There is no `sessions` table —
 * sessions are JWTs. Created by migration 0023 (additive only).
 */

// #22: id is text, not uuid — seeded rows reuse their old Clerk user id.
export const users = pgTable('users', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: text('name'),
  email: text('email').unique(),
  emailVerified: timestamp('email_verified', { mode: 'date' }),
  image: text('image'),
  // #22: the source of truth for admin; the JWT carries a copy as a UI hint.
  is_admin: boolean('is_admin').default(false).notNull(),
  created_at: timestamp('created_at').defaultNow().notNull(),
  // #103: set when the user requests account deletion; null = active. The
  // 30-day grace period and the purge (S5) run from this timestamp.
  deletion_requested_at: timestamp('deletion_requested_at'),
  // #103: the user's choice at request time — true keeps public recipes as
  // "deleted user" at purge; false/null deletes them.
  deletion_keep_recipes: boolean('deletion_keep_recipes'),
});

export const accounts = pgTable(
  'accounts',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    provider: text('provider').notNull(),
    providerAccountId: text('provider_account_id').notNull(),
    refresh_token: text('refresh_token'),
    access_token: text('access_token'),
    expires_at: integer('expires_at'),
    token_type: text('token_type'),
    scope: text('scope'),
    id_token: text('id_token'),
    session_state: text('session_state'),
  },
  (table) => [primaryKey({ columns: [table.provider, table.providerAccountId] })]
);

export const verificationTokens = pgTable(
  'verification_tokens',
  {
    identifier: text('identifier').notNull(),
    token: text('token').notNull(),
    expires: timestamp('expires', { mode: 'date' }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.identifier, table.token] })]
);

/**
 * #22: one row per suspension; in force while `lifted_at` is null.
 *
 * Why: open registration needs a way to stop a user. The row has no foreign key
 * to `users`, so it stays in force after the suspended account is deleted.
 * What: who, when and why for both steps, and SHA-256 hashes of the Google
 * account id and email (`identityHash`), kept only while it is in force.
 * The column is `suspended_user_id`, not `user_id`, so that a subquery cannot
 * confuse it with the outer table's `user_id`.
 */
export const userSuspensions = pgTable(
  'user_suspensions',
  {
    id: text('id').primaryKey(),
    suspended_user_id: text('suspended_user_id').notNull(),
    reason: text('reason').notNull(),
    suspended_at: timestamp('suspended_at').notNull(),
    suspended_by: text('suspended_by').notNull(),
    lifted_at: timestamp('lifted_at'),
    lifted_by: text('lifted_by'),
    lift_reason: text('lift_reason'),
    google_id_hash: text('google_id_hash'),
    email_hash: text('email_hash'),
  },
  (table) => [
    uniqueIndex('user_suspensions_in_force_unique')
      .on(table.suspended_user_id)
      .where(isNull(table.lifted_at)),
  ]
);

export type AuthUser = typeof users.$inferSelect;
