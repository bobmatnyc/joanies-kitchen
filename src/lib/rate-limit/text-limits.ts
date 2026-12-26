/**
 * jk-T0f: length limits on the text members write.
 *
 * Why: the count limits bound how often a member writes, not how much.
 * What: `textProblem` checks one text, `recipeTextProblem` every text column of a
 * recipe write; each returns the refusal, or null. A stored text that is already
 * longer than its limit may be saved again at up to its stored length, so its
 * recipe or comment stays editable.
 * Test: `src/lib/rate-limit/__tests__/text-limits.test.ts`
 */

import { DEFAULT_RECIPE_TEXT_LIMIT, TEXT_LIMITS } from './limits';

export interface TextRefusal {
  success: false;
  error: string;
  errorCode: 'TEXT_TOO_LONG';
}

function lengthOf(value: unknown): number {
  if (value === null || value === undefined) return 0;
  return typeof value === 'string' ? value.length : (JSON.stringify(value)?.length ?? 0);
}

export function textProblem(
  label: string,
  value: unknown,
  limit: number,
  stored?: unknown
): TextRefusal | null {
  const length = lengthOf(value);
  if (length <= Math.max(limit, lengthOf(stored))) return null;
  const count = (n: number) => n.toLocaleString('en-US');
  return {
    success: false,
    error: `Too long: ${label} has ${count(length)} characters; the limit is ${count(limit)}.`,
    errorCode: 'TEXT_TOO_LONG',
  };
}

/** Checks each column of a recipe write; `stored` is the recipe it edits or copies. */
export function recipeTextProblem(values: object, stored?: object): TextRefusal | null {
  const limits: Record<string, number> = TEXT_LIMITS.recipe;
  const before = (stored ?? {}) as Record<string, unknown>;
  for (const [column, value] of Object.entries(values)) {
    if (typeof value === 'number' || typeof value === 'boolean' || value instanceof Date) continue;
    const limit = limits[column] ?? DEFAULT_RECIPE_TEXT_LIMIT;
    const problem = textProblem(column.replaceAll('_', ' '), value, limit, before[column]);
    if (problem) return problem;
  }
  return null;
}

export function isTextRefusal(result: object): result is TextRefusal {
  return 'errorCode' in result && result.errorCode === 'TEXT_TOO_LONG';
}
