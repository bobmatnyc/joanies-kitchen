/** jk-T0s: the check of a submitted text, and the key that matches it to a recipe line. */
import { describe, expect, it } from 'vitest';
import { ingredientKey, readSubstitution } from '../content';

const TEXT = { ingredient: 'Butter', substitute: 'Oil', ratio: '1:1', note: '' };

describe('readSubstitution', () => {
  it('keeps one line of text and drops control and direction marks', () => {
    const rightToLeft = String.fromCodePoint(8238);
    const nul = String.fromCodePoint(0);
    const note = ` one${nul}\n two${rightToLeft} <i>`;
    expect(readSubstitution({ ...TEXT, note })).toEqual({
      content: { ...TEXT, note: 'one two <i>' },
    });
    expect(readSubstitution(TEXT)).toEqual({ content: { ...TEXT, note: null } });
  });

  it.each([
    [{ ...TEXT, ingredient: 'x'.repeat(101) }, 'the limit is 100'],
    [{ ...TEXT, ratio: '...' }, 'Fill in "Ratio".'],
    [{ ...TEXT, ingredient: { $ne: 1 } }, 'Fill in "Ingredient to replace".'],
    ['text', 'Fill in "Ingredient to replace".'],
  ])('refuses %j', (input, message) => {
    expect(readSubstitution(input)).toEqual({ error: expect.stringContaining(message) });
  });
});

describe('ingredientKey', () => {
  it.each([
    ['2 cups butter, softened', 'Butter'],
    ['½ cup unsalted butter (1 stick, cold)', 'butter'],
    ['250g all-purpose flour', 'All purpose flour'],
    ['boneless, skinless chicken breasts', 'chicken breast'],
    ['3 large tomatoes', 'tomato'],
    ['2 ONIONS, finely chopped', 'chopped onion'],
    ['3 cloves garlic, crushed', 'minced garlic'],
    ['2 tbsp fresh ginger, peeled and grated', 'Fresh ginger'],
    ['1 tsp ginger, ground', 'ground ginger'],
    ['3 green onions, sliced', 'Green onion'],
    ['1 lb minced beef', 'ground beef'],
    ['2 cans tomatoes', 'canned tomatoes'],
  ])('%s matches %s', (line, name) => {
    expect(ingredientKey(line)).toBe(ingredientKey(name));
  });

  it.each([
    ['1 cup peanut butter', 'butter'],
    ['oat milk', 'milk'],
    ['green onions', 'onions'],
    ['fresh ginger', 'ground ginger'],
    ['fresh ginger', 'ginger'],
    ['ground ginger', 'ginger'],
    ['1 lb ground beef', 'beef'],
    ['beef, minced', 'beef'],
    ['dried basil', 'fresh basil'],
    ['basil (dried)', 'basil'],
    ['1 can tomatoes', 'tomatoes'],
    ['crushed tomatoes', 'tomatoes'],
    ['frozen spinach', 'fresh spinach'],
    ['whole milk', 'milk'],
    ['cooked rice', 'rice'],
    ['raw cashews', 'cashews'],
    ['shredded coconut', 'coconut'],
    ['salted butter', 'unsalted butter'],
  ])('%s does not match %s', (line, name) => {
    expect(ingredientKey(line)).not.toBe(ingredientKey(name));
  });

  it('gives a name that is only a unit word its own key', () => {
    expect(ingredientKey('Cloves')).toBe('cloves');
    expect(ingredientKey(' ')).toBe('');
  });
});
