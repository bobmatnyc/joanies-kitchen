/** jk-T0f: length limits on member text. */

import { describe, expect, it } from 'vitest';
import { TEXT_LIMITS } from '../limits';
import { isTextRefusal, recipeTextProblem, textProblem } from '../text-limits';

const LIMIT = TEXT_LIMITS.recipe.instructions;

describe('recipeTextProblem', () => {
  it('accepts the limit and names the field and both lengths one character over it', () => {
    expect(recipeTextProblem({ instructions: 'x'.repeat(LIMIT) })).toBeNull();
    const refusal = recipeTextProblem({ instructions: 'x'.repeat(LIMIT + 1) });
    expect(refusal?.error).toBe(
      'Too long: instructions has 50,001 characters; the limit is 50,000.'
    );
    expect(isTextRefusal(refusal as object)).toBe(true);
  });

  it('keeps a stored recipe over the limit editable up to its stored length', () => {
    const stored = { instructions: 'x'.repeat(LIMIT + 100) };
    expect(recipeTextProblem({ name: 'New name', ...stored }, stored)).toBeNull();
    expect(recipeTextProblem({ instructions: 'x'.repeat(LIMIT + 50) }, stored)).toBeNull();
    expect(recipeTextProblem({ instructions: 'x'.repeat(LIMIT + 101) }, stored)).not.toBeNull();
  });

  it('limits every other text column, and values that are not strings', () => {
    expect(recipeTextProblem({ submission_notes: 'x'.repeat(10_001) })).not.toBeNull();
    expect(recipeTextProblem({ images: Array(1000).fill('https://a.example/') })).not.toBeNull();
    expect(recipeTextProblem({ servings: 4, is_public: true, created_at: new Date() })).toBeNull();
    expect(recipeTextProblem({ description: null, tags: undefined })).toBeNull();
  });
});

it('textProblem checks one text', () => {
  expect(textProblem('comment', 'Lovely', TEXT_LIMITS.comment)).toBeNull();
  expect(textProblem('comment', 'x'.repeat(5001), TEXT_LIMITS.comment)).not.toBeNull();
});
