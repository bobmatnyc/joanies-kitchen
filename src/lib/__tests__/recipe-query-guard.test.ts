// @vitest-environment node
/**
 * Every query on `recipes` uses the shared visibility rule (`src/lib/recipe-public.ts`).
 *
 * This test reads the source. A function that queries `recipes` must name the
 * rule. A query that must not use it (an admin tool, a write, a maintenance job)
 * is counted in EXCEPTIONS with its reason. It is a reminder, not a proof: it
 * sees that the function names the rule, not that the query applies it. The
 * PGlite tests check the results.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(__dirname, '../..');

const QUERY =
  /\.from\(\s*recipes\s*\)|Join\(\s*recipes,|query\.recipes\.|\b(?:FROM|JOIN) (?:recipes\b|\$\{recipes\})/g;
const RULE =
  /\b(?:publicRecipe|ownRecipe|publicOrOwnRecipe|publicRecipeOf|ownRecipeOf|publicOrOwnRecipeOf|recipeVisibilityCondition|canViewRecipe)\b/;

/** Files with queries that do not use the rule: how many, and why. */
const EXCEPTIONS: Record<string, [count: number, reason: string]> = {
  'app/actions/admin-content.ts': [2, 'admin only'],
  'app/actions/admin-edit.ts': [5, 'admin only'],
  'app/actions/admin-recipes.ts': [5, 'admin only'],
  'app/actions/admin.ts': [2, 'admin only'],
  'app/actions/flag-recipe.ts': [2, 'admin report queue'],
  'app/actions/hidden-comments.ts': [1, 'admin only'],
  'app/actions/hidden-reviews.ts': [1, 'admin only'],
  'app/actions/moderation.ts': [7, 'admin review queue'],
  'app/actions/meals.ts': [1, 'stored meal times'],
  'app/actions/rate-recipe.ts': [1, 'write guard after findViewableRecipe'],
  'app/actions/recipe-cloning.ts': [1, "yes or no about the caller's own rows"],
  'app/actions/recipe-discovery.ts': [3, 'the row just saved, or a match already checked'],
  'app/actions/recipes.ts': [3, 'owner or admin writes; ownership is checked on the row'],
  'lib/account-export/index.ts': [1, "the account holder's own data"],
  'lib/account-purge/blobs.ts': [2, 'account purge'],
  'lib/account-purge/statements.ts': [2, 'account purge'],
  'lib/ai/classify-recipe.ts': [1, 'admin job'],
  'lib/chef-recipe-count.ts': [3, 'row locks for a delete'],
  'lib/db/embeddings.ts': [5, 'the caller passes the condition; the rest are admin jobs'],
  'lib/meal-planning/aggregator.ts': [3, 'not used by any page or route'],
  'lib/meals/recipe-lock.ts': [1, 'row lock'],
  'lib/recipe-rating-aggregates.ts': [1, 'row lock'],
  'lib/recipes/canonical-url-conflict.ts': [1, 'duplicate check on write'],
  'lib/recipes/dedup-merge-apply.ts': [3, 'operator script'],
  'lib/recipes/dedup-merge-group.ts': [6, 'operator script'],
  'lib/recipes/dedup.ts': [1, 'duplicate check on write; the refusal names no hidden recipe'],
  'lib/services/autonomous-ingestion-store.ts': [1, 'crawl duplicate check'],
  'lib/services/image-generation.service.ts': [1, 'maintenance job'],
  'lib/services/known-url-skip.ts': [1, 'crawl duplicate check'],
  'lib/services/recipe-cleaner.service.ts': [1, 'maintenance job'],
  'lib/services/social-service.ts': [
    2,
    'no route calls these; the server actions check the viewer',
  ],
  'lib/utils/slug.ts': [2, 'unique slug'],
};

/** Files that hold the rule itself. */
const RULE_FILES = new Set(['lib/recipe-public.ts', 'lib/recipe-visibility.ts']);

function sourceFiles(): string[] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .map((file) => file.split(path.sep).join('/'))
    .filter((f) => /\.tsx?$/.test(f) && !f.includes('__tests__') && !/\.test\./.test(f));
}

const withoutComments = (code: string) =>
  code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/** Number of `recipes` queries in functions (or class methods) that never name the rule. */
function queriesWithoutRule(code: string): number {
  const source = withoutComments(code);
  const blockEnd = /^export class/m.test(source) ? /^ {2}\}$/m : /^\}/m;
  return source
    .split(blockEnd)
    .filter((block) => !RULE.test(block))
    .reduce((n, block) => n + (block.match(QUERY)?.length ?? 0), 0);
}

describe('recipe queries use the shared visibility rule', () => {
  it('finds a query that skips the rule', () => {
    const query = 'export function f() {\n  return db.select().from(recipes);\n}\n';
    expect(queriesWithoutRule(query)).toBe(1);
    expect(queriesWithoutRule(query.replace(';', '.where(publicRecipe);'))).toBe(0);
  });

  it('every query uses the rule or is a counted exception', () => {
    const found: Record<string, number> = {};
    for (const file of sourceFiles()) {
      if (RULE_FILES.has(file)) continue;
      const n = queriesWithoutRule(readFileSync(path.join(SRC, file), 'utf8'));
      if (n > 0) found[file] = n;
    }
    // A new entry here: add the rule from `recipe-public.ts` or `recipe-visibility.ts` to the query.
    expect(found).toEqual(
      Object.fromEntries(Object.entries(EXCEPTIONS).map(([file, [count]]) => [file, count]))
    );
  });

  it('no other file writes its own public condition', () => {
    const own =
      /eq\(recipes\.is_public, true\)|recipes\.is_public\} = true|\br\.is_public = true|systemRecipe\b(?=[,)])/;
    const offenders = sourceFiles().filter(
      (file) =>
        !RULE_FILES.has(file) &&
        file !== 'lib/recipes/dedup.ts' && // duplicate check on write
        own.test(withoutComments(readFileSync(path.join(SRC, file), 'utf8')))
    );
    expect(offenders).toEqual([]);
  });
});
