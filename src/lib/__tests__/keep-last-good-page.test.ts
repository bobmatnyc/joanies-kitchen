// @vitest-environment node
/** A loader of an hourly page throws on a database error, except during `next build`. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    select: () => {
      throw new Error('database down');
    },
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

import {
  getResourcefulRecipes,
  getTopRatedRecipes,
  getTotalRecipeCount,
} from '@/app/actions/recipes';
import sitemap from '@/app/sitemap';

const LOADERS: [string, () => Promise<unknown>][] = [
  ['getTopRatedRecipes', () => getTopRatedRecipes()],
  ['getTotalRecipeCount', () => getTotalRecipeCount()],
  ['getResourcefulRecipes', () => getResourcefulRecipes()],
  ['sitemap', () => sitemap()],
];

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each(LOADERS)('%s throws when a page rebuild has no database', async (_name, load) => {
  vi.stubEnv('NEXT_PHASE', 'phase-production-server');
  await expect(load()).rejects.toThrow('database down');
});

it.each(LOADERS)('%s answers without a database during next build', async (_name, load) => {
  vi.stubEnv('NEXT_PHASE', 'phase-production-build');
  await expect(load()).resolves.toBeDefined();
});
