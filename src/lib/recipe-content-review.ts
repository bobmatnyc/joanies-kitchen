import { type SQL, sql } from 'drizzle-orm';
import { type NewRecipe, type Recipe, recipes } from '@/lib/db/schema';

/**
 * The owner-editable text, images and links that the public sees. A change to one
 * of them needs a review. `cuisine`, `tags` and `nutrition_info` are here because
 * they take any text and the recipe page shows them. A new public text column
 * that an owner may write (`USER_RECIPE_FIELDS`) goes here too.
 */
export const REVIEWED_FIELDS = [
  'name',
  'description',
  'ingredients',
  'instructions',
  'image_url',
  'images',
  'video_url',
  'source',
  'cuisine',
  'tags',
  'nutrition_info',
] as const satisfies readonly (keyof NewRecipe)[];

const JSON_FIELDS: ReadonlySet<string> = new Set([
  'ingredients',
  'instructions',
  'images',
  'tags',
  'nutrition_info',
]);

/** The JSON value with object keys in order. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, entry]) => [key, sorted(entry)])
  );
}

/**
 * JSON columns compare by value: spacing and key order do not count, and every
 * empty value is equal.
 */
function normalized(field: string, value: string | null | undefined): string {
  if (!value) return '';
  if (!JSON_FIELDS.has(field)) return value;
  try {
    const json = JSON.stringify(sorted(JSON.parse(value)));
    return ['null', '""', '[]', '{}'].includes(json) ? '' : json;
  } catch {
    return value;
  }
}

/** The changes without reviewed fields that keep their stored value. */
export function withoutUnchangedContent(
  changes: Partial<NewRecipe>,
  stored: Recipe
): Partial<NewRecipe> {
  const kept = { ...changes };
  for (const field of REVIEWED_FIELDS) {
    if (!(field in kept)) continue;
    if (normalized(field, kept[field]) === normalized(field, stored[field])) delete kept[field];
  }
  return kept;
}

/**
 * Why: an approval covers the content that was reviewed, so an owner's change to
 * an approved recipe goes back to review.
 * What: the `moderation_status` for the same UPDATE as `changes`. The database
 * decides on the row it locks, so an approval that lands while the edit runs is
 * seen. Only 'approved' becomes 'pending'; every other status stays. A private
 * recipe follows the same rule, because its owner can make it public later.
 * Empty when `changes` has no reviewed field.
 * Test: `src/app/actions/__tests__/recipe-edit-review.test.ts`
 */
export function statusAfterOwnerEdit(changes: Partial<NewRecipe>): { moderation_status?: SQL } {
  const changed = REVIEWED_FIELDS.filter((field) => field in changes).map(
    (field) => sql`${recipes[field]} IS DISTINCT FROM ${changes[field] ?? null}::text`
  );
  if (changed.length === 0) return {};
  return {
    moderation_status: sql`CASE
      WHEN ${recipes.moderation_status} = 'approved' AND (${sql.join(changed, sql` OR `)})
      THEN 'pending' ELSE ${recipes.moderation_status} END`,
  };
}

/** A hash of the reviewed content. An approval names the version the reviewer read. */
export const contentVersion = sql<string>`md5(jsonb_build_array(${sql.join(
  REVIEWED_FIELDS.map((field) => sql`${recipes[field]}`),
  sql`, `
)})::text)`;

/**
 * `moderated_at` for "hide": set only when the hidden content was approved. It is
 * NULL otherwise, and "unhide" then sends the recipe to review.
 */
export function moderatedAtOnHide(now: Date): SQL {
  return sql`CASE WHEN ${recipes.moderation_status} = 'approved'
    THEN ${now.toISOString()}::timestamp END`;
}

/**
 * The status "unhide" gives: approved when the content was approved when it was
 * hidden and the row has not changed since, else pending. "Hide" keeps `is_public`
 * and a review rejection clears it, so a private recipe goes to review too. An
 * owner cannot edit a system recipe, so that one is approved.
 */
export const statusOnUnhide = sql`CASE
  WHEN ${recipes.is_system_recipe} IS TRUE
    OR (${recipes.is_public} IS TRUE AND ${recipes.updated_at} <= ${recipes.moderated_at})
  THEN 'approved' ELSE 'pending' END`;
