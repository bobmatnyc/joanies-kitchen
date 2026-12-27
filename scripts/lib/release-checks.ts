import { neon } from '@neondatabase/serverless';

/**
 * Release checks (jk-T0h). Both only read, and neither prints a connection value
 * or a driver error, which can carry one.
 * Test: `scripts/__tests__/release-checks.test.ts`
 */

export type RunQuery = (text: string) => Promise<Record<string, unknown>[]>;
type Log = (line: string) => void;

const TIMEOUT_MS = 10_000;

/** Runs one query on DATABASE_URL, the app's own setting. Throws when it is unset or slow. */
export const queryDatabase: RunQuery = async (text) => {
  const sql = neon(process.env.DATABASE_URL ?? '', {
    fetchOptions: { signal: AbortSignal.timeout(TIMEOUT_MS) },
  });
  return (await sql.query(text)) as Record<string, unknown>[];
};

/** The tables whose migrations must be applied before the code that needs them. */
export const SCHEMA_QUERY = `SELECT to_regclass('user_suspensions') IS NOT NULL
  AND to_regclass('cook_substitutions') IS NOT NULL AS ready`;

/**
 * Why: a page built while a table is missing is stored empty, and the build
 * still passes (`src/lib/keep-last-good-page.ts`).
 * What: the exit code. Vercel sets `VERCEL_ENV=production` for a production
 * build only; any other build passes without a query. In production, a missing
 * migration or any error answers 1.
 */
export async function checkReleaseSchema(
  vercelEnv: string | undefined,
  query: RunQuery = queryDatabase,
  log: Log = console.log
): Promise<number> {
  if (vercelEnv !== 'production') {
    log('[check-release-schema] skipped: not a production build');
    return 0;
  }
  try {
    const [row] = await query(SCHEMA_QUERY);
    if (row?.ready === true) {
      log('[check-release-schema] OK');
      return 0;
    }
    log('[check-release-schema] FAIL: apply the migrations in drizzle/README.md, then build again');
  } catch {
    log('[check-release-schema] FAIL: the database did not answer (details not shown)');
  }
  return 1;
}

export const SITE_RECIPE_QUERY = `SELECT count(*)::int AS n FROM recipes
  WHERE is_system_recipe IS TRUE AND deleted_at IS NULL
    AND (is_public IS NOT TRUE OR moderation_status IS DISTINCT FROM 'approved')`;

/**
 * Why: the visibility rule shows a site recipe only when it is public and approved.
 * What: prints how many live site recipes are not, and answers 1 when there are
 * any. It is run by hand once, before the first release with the rule. It is not
 * a build step, because an admin can later reject or hide a site recipe.
 */
export async function checkSiteRecipes(
  query: RunQuery = queryDatabase,
  log: Log = console.log
): Promise<number> {
  try {
    const [row] = await query(SITE_RECIPE_QUERY);
    if (typeof row?.n !== 'number') throw new Error('no count');
    log(`[check-site-recipes] live site recipes that are not public and approved: ${row.n}`);
    log(`[check-site-recipes] ${row.n === 0 ? 'OK' : 'FAIL: review them before the release'}`);
    return row.n === 0 ? 0 : 1;
  } catch {
    log('[check-site-recipes] FAIL: the database did not answer (details not shown)');
    return 1;
  }
}
