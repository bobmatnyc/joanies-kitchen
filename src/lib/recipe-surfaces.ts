import { revalidatePath } from 'next/cache';
import { invalidateRecipeCaches } from '@/lib/cache';

/** Pages that list or count recipes and that Next may serve from its cache. */
const LIST_PAGES = [
  '/',
  '/recipes',
  '/shared',
  '/recipes/top-50',
  '/recipes/zero-waste',
  '/discover/chefs',
  '/sitemap.xml',
];

/**
 * Why: a recipe that stops being public must leave every cached page and search
 * at the next request.
 * What: clears the search caches of this process and revalidates each list page
 * and the recipe's own URLs. Call it after any write to `is_public`,
 * `moderation_status` or `deleted_at`. Search entries held by another process
 * are filtered when they are read (`keepVisible`).
 * Test: `src/app/actions/__tests__/recipe-visibility-paths.test.ts`
 */
export function refreshRecipeSurfaces(changed: { id: string; slug?: string | null }[]): void {
  invalidateRecipeCaches();
  for (const path of LIST_PAGES) revalidatePath(path);
  for (const { id, slug } of changed) {
    revalidatePath(`/recipes/${id}`);
    if (slug) revalidatePath(`/recipes/${slug}`);
  }
}
