// @vitest-environment node
/** jk-T0g: the output limit of a recipe parse, and an answer that stops at it. */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const create = vi.hoisted(() => vi.fn());
vi.mock('server-only', () => ({}));
vi.mock('@/lib/ai/openrouter-server', () => ({
  getOpenRouterClient: () => ({ chat: { completions: { create } } }),
}));

import { parseRecipeFromImage, parseRecipeWithAI } from '../recipe-parser';

const RECIPE = { name: 'Soup', ingredients: ['1 onion'], instructions: ['Cook'] };
const answer = (finish_reason: string) => ({
  choices: [{ finish_reason, message: { content: JSON.stringify(RECIPE) } }],
});

beforeEach(() => {
  create.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe.each([
  ['parseRecipeWithAI', () => parseRecipeWithAI({ text: 'Soup' })],
  ['parseRecipeFromImage', () => parseRecipeFromImage('https://a.example/soup.jpg')],
])('%s', (_name, parse) => {
  it('sends the recipe output limit and returns a complete answer', async () => {
    create.mockResolvedValue(answer('stop'));
    await expect(parse()).resolves.toMatchObject(RECIPE);
    expect(create.mock.lastCall?.[0]).toMatchObject({ max_tokens: 8192 });
  });

  it('reports an answer that stopped at the limit, even when its JSON is valid', async () => {
    create.mockResolvedValue(answer('length'));
    await expect(parse()).rejects.toThrow(/^This recipe is too long to read in one go/);
  });
});
