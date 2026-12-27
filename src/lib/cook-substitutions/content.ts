import { TEXT_LIMITS } from '@/lib/rate-limit/limits';
import { textProblem } from '@/lib/rate-limit/text-limits';
import { normalizeIngredientName } from '@/lib/substitutions/ingredient-name';

/**
 * The text of a substitution from a cook (jk-T0s). Client-safe: no database import.
 *
 * What: the fields with their limits, the check of a submitted form, and the key
 * that matches a suggestion to an ingredient line of a recipe.
 * Test: `src/lib/cook-substitutions/__tests__/content.test.ts`
 */

/** All that the public sees. It names no author. */
export interface CookSubstitutionContent {
  ingredient: string;
  substitute: string;
  ratio: string;
  note: string | null;
}

const LIMITS = TEXT_LIMITS.substitution;

export const SUBSTITUTION_FIELDS = [
  {
    name: 'ingredient',
    label: 'Ingredient to replace',
    hint: `For example: butter. At most ${LIMITS.ingredient} characters.`,
    required: true,
  },
  {
    name: 'substitute',
    label: 'What to use instead',
    hint: `For example: olive oil. At most ${LIMITS.substitute} characters.`,
    required: true,
  },
  {
    name: 'ratio',
    label: 'Ratio',
    hint: `For example: 3/4 cup for 1 cup. At most ${LIMITS.ratio} characters.`,
    required: true,
  },
  {
    name: 'note',
    label: 'Note (optional)',
    hint: `When it works, and what changes. At most ${LIMITS.note} characters.`,
    required: false,
  },
] as const;

/** One line of plain text, without control characters or marks that reorder what is shown. */
function plainText(value: string): string {
  return value
    .replace(/\p{Bidi_Control}/gu, '')
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim();
}

/** Checks a submitted form. The input is untrusted, whatever its type says. */
export function readSubstitution(
  input: unknown
): { content: CookSubstitutionContent } | { error: string } {
  const values = (typeof input === 'object' && input !== null ? input : {}) as Record<
    string,
    unknown
  >;
  const text = { ingredient: '', substitute: '', ratio: '', note: '' };
  for (const { name, label, required } of SUBSTITUTION_FIELDS) {
    const raw = values[name];
    const value = typeof raw === 'string' ? raw.trim() : '';
    const tooLong = textProblem(`"${label}"`, value, LIMITS[name]);
    if (tooLong) return { error: tooLong.error };
    text[name] = plainText(value);
    if (required && !/[\p{L}\p{N}]/u.test(text[name])) return { error: `Fill in "${label}".` };
  }
  return { content: { ...text, note: text.note || null } };
}

/** "tomatoes" and "tomato", "eggs" and "egg" get the same key. */
function singular(word: string): string {
  return word
    .replace(/ies$/, 'y')
    .replace(/(o|x|[cs]h)es$/, '$1')
    .replace(/([^s])s$/, '$1');
}

/**
 * The `ingredient_key` column: the name without amount, unit, descriptors and
 * plural; the first part between commas that names something. It only narrows the
 * database search: "fresh ginger" and "ground ginger" share it, and
 * `ingredientKey` tells them apart when the rows are read.
 */
export function storedIngredientKey(ingredient: string): string {
  const plain = ingredient.slice(0, 300).normalize('NFC').toLowerCase();
  const parts = plain
    .replace(/\([^)]*\)/g, ' ')
    .replace(/['’]/g, '')
    .split(',')
    .map((part) =>
      normalizeIngredientName(part.replace(/[^\p{L}\p{M}\s]+/gu, ' '))
        .split(' ')
        .map(singular)
        .join(' ')
    );
  // "Cloves" alone is a unit to the normalizer; it then keeps its own text.
  return parts.find(Boolean) ?? plain.replace(/\s+/g, ' ').trim();
}

/** Words the shared normalizer drops although they name another food. */
const FORM_WORDS = new Set(
  'fresh dried frozen canned raw cooked whole ground crushed green salted'.split(' ')
);
const MEAT = /\b(beef|pork|lamb|veal|chicken|turkey|meat)\b/;

/** The form that `word` gives the food `name`, or null when the food stays the same. */
function formOf(word: string, name: string): string | null {
  if (/^cans?$/.test(word)) return 'canned';
  if (word === 'minced' && MEAT.test(name)) return 'ground';
  if (/^(shredded|grated)$/.test(word) && /\bcoconut\b/.test(name)) return 'shredded';
  if (word === 'crushed' && /\bgarlic\b/.test(name)) return null;
  return FORM_WORDS.has(word) ? word : null;
}

/**
 * Why: a recipe says "2 cups butter, softened" and a cook writes "Butter"; but a
 * substitute for fresh ginger is wrong for ground ginger.
 * What: the stored key plus the form of the food, wherever the line names it. Two
 * names match only when their keys are equal: "butter" must not match "peanut
 * butter". A name without a form matches only a name without one: "ginger"
 * matches neither "fresh ginger" nor "ground ginger". No suggestion is better
 * than a wrong one. It is never stored, so a change here needs no data repair.
 */
export function ingredientKey(ingredient: string): string {
  const name = storedIngredientKey(ingredient);
  const named = name.split(' ');
  const words =
    ingredient
      .slice(0, 300)
      .toLowerCase()
      .match(/\p{L}+/gu) ?? [];
  const forms = words
    .map((word) => formOf(word, name))
    .filter((form): form is string => form !== null && !named.includes(form));
  return [...new Set(forms)].sort().concat(name).join(' ');
}
