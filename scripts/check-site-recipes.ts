/**
 * One-time release check, run by hand: `pnpm tsx scripts/check-site-recipes.ts`
 * with DATABASE_URL set to production. See `lib/release-checks.ts`.
 */
import { checkSiteRecipes } from './lib/release-checks';

checkSiteRecipes().then((code) => process.exit(code));
