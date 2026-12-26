/**
 * Why: Next keeps serving the last good copy of a cached page when a rebuild
 * throws. A loader that answers with an empty list replaces that copy.
 * What: throws `error` again when the server rebuilds a page. During `next build`
 * it returns, so the caller's empty answer applies and a build needs no database.
 * Test: `src/lib/__tests__/keep-last-good-page.test.ts`
 */
export function keepLastGoodPage(error: unknown): void {
  if (process.env.NEXT_PHASE !== 'phase-production-build') throw error;
}
