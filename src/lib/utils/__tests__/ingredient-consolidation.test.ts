// @vitest-environment node
/** Consolidation adds what can be added and never loses a quantity or a recipe (jk-T0p). */
import { describe, expect, it } from 'vitest';
import type { ShoppingListItem } from '@/lib/db/schema';
import { consolidateShoppingListItems, parseIngredientString } from '../ingredient-consolidation';

type Line = [text: string, recipe: string];

const toItem = ([text, recipe]: Line): ShoppingListItem => {
  const parsed = parseIngredientString(text);
  if (!parsed) throw new Error(`not parsed: ${text}`);
  const { name, quantity, unit, isToTaste } = parsed;
  return { name, quantity, unit, isToTaste, category: 'x', checked: false, from_recipes: [recipe] };
};
/** Sorted, so every order of the same lines must give the same result. */
const merge = (lines: Line[]) =>
  consolidateShoppingListItems(lines.map(toItem))
    .map((i) => `${i.quantity} ${i.unit} ${i.name} [${[...i.from_recipes].sort()}]`)
    .sort();
const orders = (lines: Line[]): Line[][] =>
  lines.length < 2
    ? [lines]
    : lines.flatMap((line, i) => orders(lines.filter((_, j) => j !== i)).map((o) => [line, ...o]));

describe('consolidateShoppingListItems', () => {
  it.each<[string, Line[], string[]]>([
    [
      'cups and grams',
      [
        ['2 cups flour', 'r1'],
        ['100 g flour', 'r2'],
      ],
      ['100 g flour [r2]', '2 cups flour [r1]'],
    ],
    [
      'two in cups and one in grams',
      [
        ['2 cups flour', 'r1'],
        ['100 g flour', 'r2'],
        ['1 cup flour', 'r3'],
      ],
      ['100 g flour [r2]', '3 cups flour [r1,r3]'],
    ],
    [
      'a count without a unit',
      [
        ['2 eggs', 'r1'],
        ['100 g eggs', 'r2'],
        ['3 eggs', 'r3'],
      ],
      ['100 g eggs [r2]', '5 pieces eggs [r1,r3]'],
    ],
    [
      'no quantity',
      [
        ['salt to taste', 'r1'],
        ['2 cups salt', 'r2'],
        ['salt', 'r3'],
      ],
      ['0  salt [r1]', '0  salt [r3]', '2 cups salt [r2]'],
    ],
    [
      'a measured "to taste" and a real quantity',
      [
        ['1 cup salt to taste', 'r1'],
        ['2 cups salt', 'r2'],
      ],
      ['0 cup salt [r1]', '2 cups salt [r2]'],
    ],
    [
      'singular and plural units',
      [
        ['1 clove garlic', 'r1'],
        ['3 cloves garlic', 'r2'],
      ],
      ['4 cloves garlic [r1,r2]'],
    ],
    [
      'dash and dashes',
      [
        ['1 dash bitters', 'r1'],
        ['2 dashes bitters', 'r2'],
      ],
      ['3 dashes bitters [r1,r2]'],
    ],
    [
      'one flour and another, in cups and grams',
      [
        ['1 cup flour', 'r1'],
        ['2 cups all-purpose flour', 'r2'],
        ['100 g all-purpose flour', 'r3'],
        ['1 cup all-purpose flour', 'r4'],
      ],
      ['1 cup flour [r1]', '100 g all-purpose flour [r3]', '3 cups all-purpose flour [r2,r4]'],
    ],
  ])('%s: nothing is lost in any order', (_, lines, expected) => {
    for (const order of orders(lines))
      expect(merge(order), JSON.stringify(order)).toEqual(expected);
  });

  it.each([
    ['butter', 'peanut butter'],
    ['flour', 'all-purpose flour'],
    ['onion', 'green onion'],
    ['ginger', 'ground ginger'],
    ['milk', 'coconut milk'],
    ['pepper', 'bell pepper'],
  ])('%s and %s stay two foods', (one, other) => {
    const lines: Line[] = [
      [`1 cup ${one}`, 'r1'],
      [`2 cups ${other}`, 'r2'],
    ];
    const expected = [`1 cup ${one} [r1]`, `2 cups ${other} [r2]`];
    for (const order of orders(lines)) expect(merge(order)).toEqual(expected);
  });

  it.each([
    ['onion', 'onions'],
    ['Flour', 'flour'],
    ['tomato', 'tomatoes'],
    ['olive', 'olives'],
    ['apple', 'apples'],
    ['bay leaf', 'bay leaves'],
    ['berry', 'berries'],
    ['cookie', 'cookies'],
    ['onion', 'large  onion, chopped'],
    ['onion', 'onions, large'],
  ])('%s and %s are one food', (one, other) => {
    const lines: Line[] = [
      [`1 cup ${one}`, 'r1'],
      [`2 cups ${other}`, 'r2'],
    ];
    for (const order of orders(lines)) {
      const result = consolidateShoppingListItems(order.map(toItem));
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({ quantity: 3, unit: 'cups' });
      expect([...result[0].from_recipes].sort()).toEqual(['r1', 'r2']);
    }
  });
});
