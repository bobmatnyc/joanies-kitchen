/**
 * Why: search and list actions are callable with any argument, so each one needs a
 * default and a maximum of its own.
 * What: the limits, and the one function that applies them.
 * Test: `src/lib/search/__tests__/result-limits.test.ts`
 */

/** Ranked search (semantic, hybrid, similar, ingredient). The site's pages ask for at most 50. */
export const MAX_SEARCH_RESULTS = 50;
export const DEFAULT_SEARCH_RESULTS = 20;
export const DEFAULT_SIMILAR_RESULTS = 10;
export const MAX_SEARCH_OFFSET = 10_000;

export const MAX_SUGGESTIONS = 20;
export const DEFAULT_SUGGESTIONS = 10;

/** Lists by rating, ingredient, user. The largest page (/recipes/zero-waste) asks for 100. */
export const MAX_LIST_RESULTS = 100;

/** The public, shared and system recipe lists, which take no limit argument. */
export const MAX_UNPAGED_RESULTS = 500;

export const MAX_PAGE = 10_000;

/** Whole number from `min` to `max`; anything that is not a finite number of at least `min` is `fallback`. */
export function boundedInt(
  value: unknown,
  { min = 1, max, fallback }: { min?: number; max: number; fallback: number }
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const whole = Math.floor(value);
  return whole < min ? fallback : Math.min(whole, max);
}

export function boundedSearchLimit(value: unknown, fallback = DEFAULT_SEARCH_RESULTS): number {
  return boundedInt(value, { max: MAX_SEARCH_RESULTS, fallback });
}

export function boundedListLimit(value: unknown, fallback: number): number {
  return boundedInt(value, { max: MAX_LIST_RESULTS, fallback });
}

export function boundedOffset(value: unknown): number {
  return boundedInt(value, { min: 0, max: MAX_SEARCH_OFFSET, fallback: 0 });
}
