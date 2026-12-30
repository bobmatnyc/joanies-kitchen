/**
 * jk-T0g: which ingredients one substitutions call looks up, and how many it may hold.
 *
 * Why: each one can be a paid AI call, and signed-out callers choose the list. The
 * recipe page applies the same rule, so it does not send a list that will be refused.
 * What: client-safe; no server imports.
 * Test: `src/app/actions/__tests__/substitutions-rate-limit.test.ts`,
 * `src/components/recipe/__tests__/SubstitutionSuggestionsWrapper.test.tsx`
 */

import { MAX_SUBSTITUTION_INGREDIENTS } from '@/lib/rate-limit/limits';

/** Drops blanks and repeats (same text apart from case and spacing), keeping the first spelling. */
function withoutRepeats(ingredients: string[]): string[] {
  const distinct = new Map<string, string>();
  for (const ingredient of ingredients) {
    // Some old recipes hold objects here; a page must not fail on one.
    if (typeof ingredient !== 'string') continue;
    const key = ingredient.trim().replace(/\s+/g, ' ').toLowerCase();
    if (key && !distinct.has(key)) distinct.set(key, ingredient);
  }
  return [...distinct.values()];
}

/** The message for a list with too many different ingredients, or null when it is allowed. */
export function tooManyIngredientsMessage(ingredients: string[]): string | null {
  const count = withoutRepeats(ingredients).length;
  return count > MAX_SUBSTITUTION_INGREDIENTS
    ? `Substitutions work for up to ${MAX_SUBSTITUTION_INGREDIENTS} ingredients at a time; this list has ${count}.`
    : null;
}

/** Thrown before any lookup when a batch holds too many different ingredients. */
export class TooManyIngredientsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TooManyIngredientsError';
  }
}

/** The ingredients to look up. Throws `TooManyIngredientsError` above `MAX_SUBSTITUTION_INGREDIENTS`. */
export function distinctIngredients(ingredients: string[]): string[] {
  const message = tooManyIngredientsMessage(ingredients);
  if (message) throw new TooManyIngredientsError(message);
  return withoutRepeats(ingredients);
}
