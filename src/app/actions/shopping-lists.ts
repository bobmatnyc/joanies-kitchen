'use server';

import { and, eq } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { db } from '@/lib/db';
import { shoppingLists } from '@/lib/db/schema';
import { sessionRequiredRefusal } from '@/lib/meals/session-required';
import { shoppingListIdSchema } from '@/lib/meals/validation';
import { getSessionUserId } from '@/lib/session-user';
import { userNotSuspended } from '@/lib/suspension/check';

const itemChecksSchema = z.object({
  id: shoppingListIdSchema.shape.id,
  /**
   * Name and unit guard the position: a list replaced elsewhere must not get a tick on
   * another item, and two items can share a name. A page opened before `unit` was added omits it.
   */
  targets: z
    .array(
      z.object({
        index: z.number().int().nonnegative(),
        name: z.string(),
        unit: z.string().optional(),
      })
    )
    .min(1)
    .max(2_000),
  checked: z.boolean(),
});

const MAX_ATTEMPTS = 5;

/**
 * Why: `items` is one JSON column. Saving the whole list from the browser lets
 * two tabs or two quick ticks overwrite each other.
 * What: ticks or unticks the named items of the caller's own list. The write
 * lands only when `items` is still the text that was read; otherwise it reads
 * again. Another user's list answers the same "not found" as a missing one.
 * Signed-out and suspended callers (#22) write nothing.
 * Test: `src/app/actions/__tests__/shopping-list-page.test.ts`
 */
export async function setShoppingListItemsChecked(input: unknown) {
  try {
    const userId = await getSessionUserId();
    if (!userId) return sessionRequiredRefusal();

    const parsed = itemChecksSchema.safeParse(input);
    if (!parsed.success) return { success: false as const, error: 'Invalid shopping list change' };
    const { id, targets, checked } = parsed.data;
    const own = and(eq(shoppingLists.id, id), eq(shoppingLists.user_id, userId));

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const [list] = await db.select({ items: shoppingLists.items }).from(shoppingLists).where(own);
      if (!list) return { success: false as const, error: 'Shopping list not found' };

      const items: Array<{ name?: unknown; unit?: unknown; checked?: unknown }> = JSON.parse(
        list.items
      );
      const moved = targets.some(
        ({ index, name, unit }) =>
          items[index]?.name !== name || (unit !== undefined && items[index].unit !== unit)
      );
      if (moved) {
        return {
          success: false as const,
          error: 'This list has changed. Reload the page and try again.',
        };
      }
      for (const { index } of targets) items[index].checked = checked;

      const [saved] = await db
        .update(shoppingLists)
        .set({ items: JSON.stringify(items), updated_at: new Date() })
        .where(and(own, eq(shoppingLists.items, list.items), userNotSuspended(userId)))
        .returning({ id: shoppingLists.id });
      if (saved) {
        // Also drops the browser's cached copy, so going back shows the saved ticks.
        revalidatePath('/shopping-lists');
        revalidatePath(`/shopping-lists/${id}`);
        return { success: true as const };
      }
    }
    return { success: false as const, error: 'The list is busy. Please try again.' };
  } catch (error) {
    console.error('Failed to save shopping list items:', error);
    return { success: false as const, error: 'Please try again.' };
  }
}
