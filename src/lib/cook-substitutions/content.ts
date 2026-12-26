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
 * Why: a recipe says "2 cups butter, softened" and a cook writes "Butter".
 * What: the name without amount, unit, preparation and plural; the first part
 * between commas that names something. Two names match only when their keys are
 * equal: "butter" must not match "peanut butter", nor "milk" match "oat milk".
 */
export function ingredientKey(ingredient: string): string {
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
