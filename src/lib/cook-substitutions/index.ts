import { and, desc, eq, inArray, type SQL, sql } from 'drizzle-orm';
import { authorNotPendingDeletion } from '@/lib/account-deletion';
import { db } from '@/lib/db';
import { cookSubstitutions } from '@/lib/db/user-discovery-schema';
import { userNotSuspended } from '@/lib/suspension/check';
import { type CookSubstitutionContent, ingredientKey, storedIngredientKey } from './content';

/**
 * Substitutions from cooks (jk-T0s): who may see one.
 *
 * Why: a user's text is public only while an admin's approval of it stands and
 * its author is active.
 * What: `authorActive` hides the rows of a suspended author and of an account
 * that waits for deletion; nothing is written, so they return with the author.
 * No result is cached. The AI suggestions (`src/lib/substitutions/`) never read
 * this table.
 * Test: `src/app/actions/__tests__/cook-substitutions.test.ts`
 */

/** The author is not suspended and has no pending account deletion. */
export const authorActive = and(
  userNotSuspended(cookSubstitutions.user_id),
  authorNotPendingDeletion(cookSubstitutions.user_id)
) as SQL;

export const contentColumns = {
  ingredient: cookSubstitutions.ingredient,
  substitute: cookSubstitutions.substitute,
  ratio: cookSubstitutions.ratio,
  note: cookSubstitutions.note,
};

/** A hash of the text. An approval names the version that the admin read. */
export const substitutionVersion = sql<string>`md5(jsonb_build_array(${sql.join(
  Object.values(contentColumns).map((column) => sql`${column}`),
  sql`, `
)})::text)`;

export type PublicCookSubstitution = CookSubstitutionContent & { id: string };

/** The newest suggestions shown on one recipe page. */
const MAX_SHOWN = 30;

/** The public suggestions for a recipe's ingredient lines. Throws on DB error. */
export async function findCookSubstitutions(
  ingredientLines: unknown[]
): Promise<PublicCookSubstitution[]> {
  const lines = ingredientLines.filter((line): line is string => typeof line === 'string');
  const keys = new Set(lines.map(ingredientKey).filter(Boolean));
  if (keys.size === 0) return [];
  const candidates = await db
    .select({ id: cookSubstitutions.id, ...contentColumns })
    .from(cookSubstitutions)
    .where(
      and(
        eq(cookSubstitutions.status, 'approved'),
        inArray(cookSubstitutions.ingredient_key, [...new Set(lines.map(storedIngredientKey))]),
        authorActive
      )
    )
    .orderBy(desc(cookSubstitutions.reviewed_at));
  // The stored key also finds other forms of the food, so the limit comes last.
  return candidates.filter((row) => keys.has(ingredientKey(row.ingredient))).slice(0, MAX_SHOWN);
}
