/**
 * Advanced Ingredient Consolidation Utilities
 *
 * Features:
 * - Unit conversion (cups ↔ tbsp, lbs ↔ oz, etc.)
 * - Matching of ingredient names after clean-up
 * - Smart consolidation of similar ingredients
 * - Price estimation integration
 */

import type { ShoppingListItem } from '@/lib/db/schema';
import {
  consolidateUsageNotes,
  extractUsageNotes,
  normalizeIngredientName as normalizeForShopping,
} from '@/lib/utils/ingredient-normalizer';

// ============================================================================
// Unit Conversion Tables
// ============================================================================

// Volume conversions (to tablespoons as base unit)
const VOLUME_TO_TBSP: Record<string, number> = {
  tbsp: 1,
  tablespoon: 1,
  tablespoons: 1,
  tsp: 1 / 3,
  teaspoon: 1 / 3,
  teaspoons: 1 / 3,
  cup: 16,
  cups: 16,
  'fl oz': 2,
  'fluid ounce': 2,
  'fluid ounces': 2,
  pint: 32,
  pints: 32,
  quart: 64,
  quarts: 64,
  gallon: 256,
  gallons: 256,
  ml: 1 / 14.787, // approximate
  milliliter: 1 / 14.787,
  milliliters: 1 / 14.787,
  liter: 67.628,
  liters: 67.628,
};

// Weight conversions (to ounces as base unit)
const WEIGHT_TO_OZ: Record<string, number> = {
  oz: 1,
  ounce: 1,
  ounces: 1,
  lb: 16,
  lbs: 16,
  pound: 16,
  pounds: 16,
  g: 1 / 28.35,
  gram: 1 / 28.35,
  grams: 1 / 28.35,
  kg: 35.274,
  kilogram: 35.274,
  kilograms: 35.274,
};

// Count-based units (pieces, items, etc.)
const COUNT_UNITS = new Set([
  'piece',
  'pieces',
  'item',
  'items',
  'whole',
  'clove',
  'cloves',
  'head',
  'heads',
  'bunch',
  'bunches',
  'slice',
  'slices',
  'can',
  'cans',
  'jar',
  'jars',
  'package',
  'packages',
  'box',
  'boxes',
]);

// ============================================================================
// Unit Conversion Functions
// ============================================================================

export function convertToBaseUnit(
  quantity: number,
  unit: string
): { baseQuantity: number; baseUnit: string } {
  const normalizedUnit = unit.toLowerCase().trim();

  // Volume conversions
  if (VOLUME_TO_TBSP[normalizedUnit]) {
    return {
      baseQuantity: quantity * VOLUME_TO_TBSP[normalizedUnit],
      baseUnit: 'tbsp',
    };
  }

  // Weight conversions
  if (WEIGHT_TO_OZ[normalizedUnit]) {
    return {
      baseQuantity: quantity * WEIGHT_TO_OZ[normalizedUnit],
      baseUnit: 'oz',
    };
  }

  // Count-based units (no conversion)
  if (COUNT_UNITS.has(normalizedUnit)) {
    return {
      baseQuantity: quantity,
      baseUnit: normalizedUnit,
    };
  }

  // Unknown unit - return as-is
  return {
    baseQuantity: quantity,
    baseUnit: unit,
  };
}

export function convertFromBaseUnit(
  baseQuantity: number,
  baseUnit: string,
  targetUnit?: string
): { quantity: number; unit: string } {
  // If no target unit specified, use smart defaults
  if (!targetUnit) {
    if (baseUnit === 'tbsp') {
      // Convert tbsp to cups if >= 16 tbsp (1 cup)
      if (baseQuantity >= 16) {
        return { quantity: baseQuantity / 16, unit: 'cups' };
      }
      return { quantity: baseQuantity, unit: 'tbsp' };
    }

    if (baseUnit === 'oz') {
      // Convert oz to lbs if >= 16 oz (1 lb)
      if (baseQuantity >= 16) {
        return { quantity: baseQuantity / 16, unit: 'lbs' };
      }
      return { quantity: baseQuantity, unit: 'oz' };
    }

    return { quantity: baseQuantity, unit: baseUnit };
  }

  const normalizedTarget = targetUnit.toLowerCase().trim();

  // Volume conversion from tbsp
  if (baseUnit === 'tbsp' && VOLUME_TO_TBSP[normalizedTarget]) {
    return {
      quantity: baseQuantity / VOLUME_TO_TBSP[normalizedTarget],
      unit: targetUnit,
    };
  }

  // Weight conversion from oz
  if (baseUnit === 'oz' && WEIGHT_TO_OZ[normalizedTarget]) {
    return {
      quantity: baseQuantity / WEIGHT_TO_OZ[normalizedTarget],
      unit: targetUnit,
    };
  }

  // No conversion possible
  return { quantity: baseQuantity, unit: baseUnit };
}

// ============================================================================
// Ingredient Name Normalization
// ============================================================================

const QUALIFIERS = [
  'fresh',
  'frozen',
  'organic',
  'raw',
  'cooked',
  'chopped',
  'diced',
  'minced',
  'sliced',
  'grated',
  'shredded',
  'ground',
  'whole',
  'large',
  'medium',
  'small',
  'extra',
  'super',
  'about',
  'approximately',
  'or to taste',
];

function removeWords(text: string, words: string[]): string {
  return words.reduce((rest, word) => rest.replace(new RegExp(`\\b${word}\\b`, 'gi'), ''), text);
}

/**
 * Normalize ingredient name for matching
 * - Remove adjectives (fresh, organic, chopped, etc.)
 * - Singularize (onions → onion)
 * - Lowercase and trim
 */
export function normalizeIngredientName(name: string): string {
  let normalized = name.toLowerCase().trim();

  // Remove common adjectives and qualifiers
  normalized = removeWords(normalized, QUALIFIERS);

  // Normalize whitespace
  normalized = normalized.replace(/\s+/g, ' ').trim();

  // Simple singularization (not perfect but good enough)
  if (normalized.endsWith('ies')) {
    normalized = `${normalized.slice(0, -3)}y`;
  } else if (normalized.endsWith('es')) {
    normalized = normalized.slice(0, -2);
  } else if (normalized.endsWith('s') && !normalized.endsWith('ss')) {
    normalized = normalized.slice(0, -1);
  }

  return normalized;
}

// ============================================================================
// Shopping List Consolidation
// ============================================================================

export interface ParsedIngredient {
  quantity: number;
  unit: string;
  name: string;
  original: string;
  isToTaste?: boolean;
}

/**
 * Parse ingredient string into components
 * Supports formats:
 * - "2 cups milk"
 * - "1/2 tsp salt"
 * - "3-4 cloves garlic"
 * - "salt and pepper to taste"
 */
export function parseIngredientString(ingredient: string): ParsedIngredient | null {
  const trimmed = ingredient.trim();

  // Check for "to taste" or similar qualifiers FIRST
  const toTastePattern = /\b(to taste|as needed|for seasoning|if desired|to season)\b/i;
  const isToTaste = toTastePattern.test(trimmed);

  // Strip the qualifier from the text for further parsing
  let text = trimmed;
  if (isToTaste) {
    text = text.replace(toTastePattern, '').trim();
    // Clean up any trailing commas or "and"
    text = text.replace(/,?\s*and?\s*$/, '').trim();
  }

  // Pattern 1: "quantity unit name" (e.g., "2 cups milk")
  const pattern1 = /^(\d+(?:\.\d+)?|\d+\/\d+|\d+-\d+)\s+([a-zA-Z]+)\s+(.+)$/;
  const match1 = text.match(pattern1);
  if (match1) {
    const [, qtyStr, unit, name] = match1;
    const quantity = parseQuantity(qtyStr);
    return {
      quantity: isToTaste ? 0 : quantity,
      unit: unit.toLowerCase(),
      name: name.trim(),
      original: ingredient,
      isToTaste,
    };
  }

  // Pattern 2: "quantity name" (e.g., "2 onions")
  const pattern2 = /^(\d+(?:\.\d+)?|\d+\/\d+|\d+-\d+)\s+(.+)$/;
  const match2 = text.match(pattern2);
  if (match2) {
    const [, qtyStr, name] = match2;
    const quantity = parseQuantity(qtyStr);
    return {
      quantity: isToTaste ? 0 : quantity,
      unit: 'pieces',
      name: name.trim(),
      original: ingredient,
      isToTaste,
    };
  }

  // Pattern 3: No quantity (e.g., "salt to taste")
  return {
    quantity: 0,
    unit: '',
    name: text,
    original: ingredient,
    isToTaste,
  };
}

function parseQuantity(qtyStr: string): number {
  // Handle fractions (e.g., "1/2")
  if (qtyStr.includes('/')) {
    const [num, den] = qtyStr.split('/').map(Number);
    return num / den;
  }

  // Handle ranges (e.g., "3-4") - take average
  if (qtyStr.includes('-')) {
    const [min, max] = qtyStr.split('-').map(Number);
    return (min + max) / 2;
  }

  return parseFloat(qtyStr);
}

/** One spelling for singular and plural, for comparing only: "dashes" gives "dash", "berries" "berry". */
function singularKey(text: string): string {
  return text
    .replace(/ies?$/, 'y')
    .replace(/(?<=lea|loa|hal)ves$/, 'f')
    .replace(/(?<=o|x|z|ss|ch|sh)es$|(?<!s)s$/, '');
}

/** Two items can be added when these are equal: "dash" and "dashes", "cup" and "tbsp". */
function additionKey(item: ShoppingListItem): string {
  const { baseUnit } = convertToBaseUnit(item.quantity, item.unit);
  // A "to taste" item is shown without a quantity, so it must not absorb a measured one.
  return `${singularKey(baseUnit.toLowerCase().trim())}|${item.isToTaste === true}`;
}

// Ground ginger and ginger are different foods, so "ground" stays in the compared name.
const LIST_QUALIFIERS = QUALIFIERS.filter((word) => word !== 'ground');

/** Two items are the same food when these are equal: "Onions" and "large onion". */
function nameKey(name: string): string {
  const cleaned = removeWords(name.toLowerCase(), LIST_QUALIFIERS)
    .replace(/\s+/g, ' ')
    .replace(/^[\s,]+|[\s,]+$/g, '');
  // A name made only of qualifiers must not equal every other such name.
  return singularKey(cleaned || name.toLowerCase().trim());
}

/**
 * Why: a shopping list shows one line per ingredient, and must lose no quantity
 * and no recipe, and must not turn one food into another.
 * What: adds up items whose cleaned names are equal and whose units can be
 * added, and joins their recipes and usage notes. Everything else stays
 * separate: "butter" and "peanut butter", and also "2 cups flour" and "100 g
 * flour", so a name can occur more than once in the result.
 * Test: `src/lib/utils/__tests__/ingredient-consolidation.test.ts`
 */
export function consolidateShoppingListItems(items: ShoppingListItem[]): ShoppingListItem[] {
  const entries = new Map<string, { usageNotes: (string | null)[]; item: ShoppingListItem }>();

  for (const item of items) {
    // Use the new normalization that handles usage notes
    const name = normalizeForShopping(item.name);
    const usageNote = extractUsageNotes(item.name);
    const key = `${nameKey(name)}|${additionKey(item)}`;
    const match = entries.get(key);

    if (!match) {
      entries.set(key, {
        usageNotes: [usageNote],
        item: { ...item, name, notes: usageNote || item.notes },
      });
      continue;
    }

    const existing = match.item;
    const a = convertToBaseUnit(existing.quantity, existing.unit);
    const b = convertToBaseUnit(item.quantity, item.unit);
    // The longer spelling is the plural: "1 clove" and "3 cloves" are "4 cloves".
    const baseUnit = b.baseUnit.length > a.baseUnit.length ? b.baseUnit : a.baseUnit;
    match.usageNotes.push(usageNote);
    match.item = {
      ...existing,
      name,
      ...convertFromBaseUnit(a.baseQuantity + b.baseQuantity, baseUnit),
      from_recipes: [...new Set([...existing.from_recipes, ...item.from_recipes])],
      estimated_price: (existing.estimated_price || 0) + (item.estimated_price || 0),
      notes: consolidateUsageNotes(match.usageNotes) || existing.notes,
    };
  }

  return Array.from(entries.values(), (entry) => entry.item);
}

/**
 * Group shopping list items by category with smart ordering
 */
export function groupAndSortByCategory(
  items: ShoppingListItem[]
): Record<string, ShoppingListItem[]> {
  const CATEGORY_ORDER = [
    'produce',
    'proteins',
    'dairy',
    'grains',
    'condiments',
    'spices',
    'beverages',
    'other',
  ];

  const grouped = items.reduce(
    (acc, item) => {
      const category = item.category || 'other';
      if (!acc[category]) {
        acc[category] = [];
      }
      acc[category].push(item);
      return acc;
    },
    {} as Record<string, ShoppingListItem[]>
  );

  // Sort items within each category alphabetically
  for (const category in grouped) {
    grouped[category].sort((a, b) => a.name.localeCompare(b.name));
  }

  // Return ordered categories
  const ordered: Record<string, ShoppingListItem[]> = {};
  for (const category of CATEGORY_ORDER) {
    if (grouped[category]) {
      ordered[category] = grouped[category];
    }
  }

  // Add any remaining categories not in the order
  for (const category in grouped) {
    if (!ordered[category]) {
      ordered[category] = grouped[category];
    }
  }

  return ordered;
}
