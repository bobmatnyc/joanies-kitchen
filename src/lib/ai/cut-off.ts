/**
 * jk-T0g: detects an AI answer that stopped at the output limit.
 *
 * Why: such an answer holds part of a recipe, and part of a recipe must never be saved.
 * What: `assertComplete` throws `AnswerCutOffError`, whose message is for the user,
 * when the provider reports `finish_reason: "length"`.
 * Test: `src/lib/ai/__tests__/recipe-parser-limits.test.ts`
 */

export class AnswerCutOffError extends Error {
  constructor() {
    super('This recipe is too long to read in one go, so nothing was saved. Split it into parts.');
    this.name = 'AnswerCutOffError';
  }
}

export function assertComplete(response: {
  choices: Array<{ finish_reason?: string | null }>;
}): void {
  if (response.choices[0]?.finish_reason === 'length') throw new AnswerCutOffError();
}
