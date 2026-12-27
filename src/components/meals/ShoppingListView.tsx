'use client';

import { CheckCircle2, DollarSign, Loader2, Package } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useId, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { updateShoppingList } from '@/app/actions/meals';
import { setShoppingListItemsChecked } from '@/app/actions/shopping-lists';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import type { ShoppingList } from '@/lib/db/schema';
import {
  readShoppingListItems,
  type ShoppingListItem,
  type ShoppingListStatus,
} from '@/lib/meals/type-guards';
import { getGuestShoppingListById, updateGuestShoppingList } from '@/lib/utils/guest-meals';
import { formatQuantity } from '@/lib/utils/quantity-formatter';
import { convertToRetailPackaging } from '@/lib/utils/retail-packaging';

interface ShoppingListViewProps {
  shoppingList: ShoppingList;
  /** True on the list's own page, where the list name is the page heading. */
  standalone?: boolean;
}

type ItemTarget = { index: number; name: string; unit: string };

const NETWORK_ERROR = 'Check your connection and try again.';
const GUEST_LIST_GONE = 'This list is no longer in this browser.';

/** Copies only the target items; every other item, readable or not, stays as it is. */
function withChecks<T extends object | null>(items: T[], targets: ItemTarget[], checked: boolean) {
  const indexes = new Set(targets.map((t) => t.index));
  return items.map((item, index) => (item && indexes.has(index) ? { ...item, checked } : item));
}

/** Null when saved; otherwise the reason to show. A guest's list is kept in this browser. */
async function saveChecks(
  list: ShoppingList,
  targets: ItemTarget[],
  checked: boolean
): Promise<string | null> {
  try {
    if (!('user_id' in list)) {
      const stored = getGuestShoppingListById((list as ShoppingList).id);
      if (!stored) return GUEST_LIST_GONE;
      const items = withChecks(JSON.parse(stored.items), targets, checked);
      updateGuestShoppingList(stored.id, { items: JSON.stringify(items) });
      return null;
    }
    const result = await setShoppingListItemsChecked({ id: list.id, targets, checked });
    return result.success ? null : reasonFor(result.error);
  } catch (error) {
    console.error('Failed to save shopping list items:', error);
    return NETWORK_ERROR;
  }
}

function reasonFor(error: string | undefined): string {
  if (error === 'Unauthorized') return 'Sign in again to save changes.';
  return error || 'Please try again.';
}

const STATUS_CONFIG = {
  draft: { label: 'Draft', color: 'bg-gray-100 text-gray-800' },
  active: { label: 'Active', color: 'bg-blue-100 text-blue-800' },
  shopping: { label: 'Shopping', color: 'bg-yellow-100 text-yellow-800' },
  completed: { label: 'Completed', color: 'bg-green-100 text-green-800' },
  archived: { label: 'Archived', color: 'bg-gray-100 text-gray-600' },
};

const CATEGORY_ORDER = [
  'proteins',
  'vegetables',
  'fruits',
  'dairy',
  'grains',
  'condiments',
  'spices',
  'other',
];

const CATEGORY_LABELS: Record<string, string> = {
  proteins: 'Proteins',
  vegetables: 'Vegetables',
  fruits: 'Fruits',
  dairy: 'Dairy',
  grains: 'Grains & Breads',
  condiments: 'Condiments & Oils',
  spices: 'Spices & Herbs',
  other: 'Other Items',
};

const CATEGORY_ICONS: Record<string, string> = {
  proteins: '🥩',
  vegetables: '🥬',
  fruits: '🍎',
  dairy: '🥛',
  grains: '🌾',
  condiments: '🧂',
  spices: '🌿',
  other: '📦',
};

/** The items at their stored positions (null for an unreadable one), or null for no readable list. */
function readItems(list: ShoppingList): Array<ShoppingListItem | null> | null {
  try {
    return readShoppingListItems(list.items);
  } catch (error) {
    console.error('Failed to parse shopping list items:', error);
    return null;
  }
}

/**
 * Why: a tick must mean "saved". What: shows a tick at once, saves it, and takes
 * it back with a visible message when the save fails. An item whose save is
 * still running ignores further clicks, so the result always matches the store.
 * Test: `src/components/meals/__tests__/ShoppingListView.test.tsx`
 */
export function ShoppingListView({ shoppingList, standalone = false }: ShoppingListViewProps) {
  const router = useRouter();
  const idPrefix = useId();
  const [stored] = useState(() => readItems(shoppingList));
  // Indexes are stored positions, so a tick lands on the right item.
  const [storedItems, setItems] = useState(stored ?? []);
  const items = useMemo(() => storedItems.filter((item) => item !== null), [storedItems]);
  const unreadableCount = storedItems.length - items.length;
  const unreadable = stored === null || (unreadableCount > 0 && items.length === 0);
  const [status, setStatus] = useState<ShoppingListStatus>(shoppingList.status);
  const [isUpdating, setIsUpdating] = useState(false);
  const [isMarkingAll, setIsMarkingAll] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const saving = useRef(new Set<number>());

  const Title = standalone ? 'h1' : 'h3';
  const CategoryTitle = standalone ? 'h2' : 'h4';
  const statusConfig = STATUS_CONFIG[status] || STATUS_CONFIG.draft;

  // Group items by category (memoized to avoid recalculation on every render)
  const itemsByCategory = useMemo(() => {
    return items.reduce(
      (acc, item) => {
        // An unknown category (the API accepts any text) still has to be shown.
        const category = CATEGORY_ORDER.includes(item.category) ? item.category : 'other';
        if (!acc[category]) {
          acc[category] = [];
        }
        acc[category].push(item);
        return acc;
      },
      {} as Record<string, ShoppingListItem[]>
    );
  }, [items]);

  // Calculate totals (memoized)
  const totalItems = items.length;
  const checkedItems = useMemo(() => items.filter((item) => item.checked).length, [items]);
  const progress = totalItems > 0 ? (checkedItems / totalItems) * 100 : 0;
  const estimatedTotal = useMemo(
    () => items.reduce((sum, item) => sum + (item.estimated_price || 0), 0),
    [items]
  );

  const fail = (message: string) => {
    setSaveError(message);
    toast.error(message);
  };

  /** Returns true when every change was saved. */
  const setChecked = async (indexes: number[], checked: boolean): Promise<boolean> => {
    const targets = indexes.flatMap((index) => {
      const item = storedItems[index];
      if (!item || saving.current.has(index) || item.checked === checked) return [];
      return [{ index, name: item.name, unit: item.unit }];
    });
    if (targets.length === 0) return false;

    for (const { index } of targets) saving.current.add(index);
    setSaveError(null);
    setItems((current) => withChecks(current, targets, checked));

    const problem = await saveChecks(shoppingList, targets, checked);

    for (const { index } of targets) saving.current.delete(index);
    if (problem === null) return true;
    setItems((current) => withChecks(current, targets, !checked));
    const what = targets.length === 1 ? `"${targets[0].name}"` : `${targets.length} items`;
    fail(`Not saved: ${what}. ${problem}`);
    return false;
  };

  const handleMarkAllCompleted = async () => {
    setIsMarkingAll(true);
    if (
      await setChecked(
        storedItems.map((_, index) => index),
        true
      )
    ) {
      toast.success('All items marked as completed');
    }
    setIsMarkingAll(false);
  };

  const handleComplete = async () => {
    setIsUpdating(true);
    setSaveError(null);
    let problem: string | null = null;
    try {
      if (!('user_id' in shoppingList)) {
        const { id } = shoppingList as ShoppingList;
        if (!updateGuestShoppingList(id, { status: 'completed' })) problem = GUEST_LIST_GONE;
      } else {
        const result = await updateShoppingList(shoppingList.id, { status: 'completed' });
        if (!result.success) problem = reasonFor(result.error);
      }
    } catch (error) {
      console.error('Failed to update shopping list status:', error);
      problem = NETWORK_ERROR;
    }
    if (problem === null) {
      setStatus('completed');
      toast.success('Shopping completed');
      router.refresh();
    } else {
      fail(`Status not saved. ${problem}`);
    }
    setIsUpdating(false);
  };

  return (
    <Card className="border-jk-sage">
      <CardHeader>
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
          <div className="flex-1 min-w-0 space-y-2 [overflow-wrap:anywhere]">
            <Title className="font-heading font-semibold text-jk-olive text-2xl">
              {shoppingList.name}
            </Title>
            {shoppingList.notes && (
              <p className="text-sm text-jk-charcoal/70 font-body">{shoppingList.notes}</p>
            )}
          </div>
          <Badge variant="outline" className={`${statusConfig.color} font-ui`}>
            {statusConfig.label}
          </Badge>
        </div>

        {/* Progress bar */}
        <div className="space-y-2 pt-4">
          <div className="flex items-center justify-between text-sm font-ui">
            <span className="text-jk-charcoal/70">
              {checkedItems} of {totalItems} items ticked
            </span>
            <span className="text-jk-olive font-semibold">{progress.toFixed(0)}%</span>
          </div>
          <div aria-hidden="true" className="w-full h-2 bg-jk-sage/20 rounded-full overflow-hidden">
            <div
              className="h-full bg-jk-sage transition-all duration-300"
              style={{ width: `${progress}%` }}
            />
          </div>
        </div>

        {/* Total estimate */}
        {estimatedTotal > 0 && (
          <div className="flex items-center gap-2 pt-2 text-jk-charcoal/70">
            <DollarSign className="w-4 h-4 text-jk-clay" />
            <span className="font-ui text-sm">
              Estimated Total: <span className="font-semibold">${estimatedTotal.toFixed(2)}</span>
            </span>
          </div>
        )}
      </CardHeader>

      <CardContent className="space-y-6 px-4 sm:px-6">
        {/* The live region is always present, so screen readers announce a failure. */}
        <div role="alert">
          {saveError && (
            <p className="rounded-jk border border-red-300 bg-red-50 p-3 text-sm text-red-800 font-body [overflow-wrap:anywhere]">
              {saveError}
            </p>
          )}
        </div>

        {/* Action buttons */}
        <div className="flex flex-col sm:flex-row gap-2">
          <Button
            variant="outline"
            onClick={handleMarkAllCompleted}
            disabled={isMarkingAll || checkedItems === totalItems}
            className="min-h-[44px] touch-manipulation border-jk-sage text-jk-olive hover:bg-jk-sage/10 font-ui"
          >
            {isMarkingAll ? (
              <>
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                Marking...
              </>
            ) : (
              <>
                <CheckCircle2 className="w-4 h-4 mr-2" />
                Mark All Completed
              </>
            )}
          </Button>

          {status !== 'completed' && (
            <Button
              variant="outline"
              onClick={handleComplete}
              disabled={isUpdating}
              className="min-h-[44px] touch-manipulation border-jk-clay text-jk-clay hover:bg-jk-clay/10 font-ui"
            >
              Complete Shopping
            </Button>
          )}
        </div>

        {/* Shopping list items by category */}
        <div className="space-y-6">
          {CATEGORY_ORDER.map((category) => {
            const categoryItems = itemsByCategory[category];
            if (!categoryItems || categoryItems.length === 0) return null;

            const categoryChecked = categoryItems.filter((item) => item.checked).length;
            const categoryTotal = categoryItems.length;

            return (
              <div key={category} className="space-y-3">
                <div className="flex items-center justify-between">
                  <CategoryTitle className="font-heading text-lg text-jk-olive flex items-center gap-2">
                    <span aria-hidden="true">{CATEGORY_ICONS[category]}</span>
                    {CATEGORY_LABELS[category]}
                  </CategoryTitle>
                  <span className="text-xs text-jk-charcoal/60 font-ui">
                    {categoryChecked}/{categoryTotal}
                  </span>
                </div>

                <div className="space-y-2">
                  {categoryItems.map((item) => {
                    const globalIndex = storedItems.indexOf(item);
                    return (
                      <label
                        key={globalIndex}
                        htmlFor={`${idPrefix}-${globalIndex}`}
                        className={`flex items-start gap-2 p-2 rounded-jk border border-jk-sage/30 hover:border-jk-sage/60 transition-colors cursor-pointer min-h-[44px] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-jk-olive ${
                          item.checked ? 'bg-jk-sage/5' : 'bg-white'
                        }`}
                      >
                        <Checkbox
                          id={`${idPrefix}-${globalIndex}`}
                          checked={item.checked}
                          onCheckedChange={(next) => {
                            void setChecked([globalIndex], next === true);
                          }}
                        />
                        <div className="flex-1 min-w-0 [overflow-wrap:anywhere]">
                          <div
                            className={`font-body ${
                              item.checked ? 'line-through text-jk-charcoal/50' : 'text-jk-charcoal'
                            }`}
                          >
                            {item.isToTaste ? (
                              <>
                                <span className="font-semibold">{item.name}</span>
                                <span className="text-jk-charcoal/60 text-sm ml-1">(to taste)</span>
                              </>
                            ) : (
                              (() => {
                                const retailPackage =
                                  item.quantity > 0
                                    ? convertToRetailPackaging(item.name, item.quantity, item.unit)
                                    : null;

                                if (retailPackage) {
                                  return (
                                    <>
                                      <span className="font-semibold">
                                        {retailPackage.quantity} {retailPackage.unit}
                                        {retailPackage.quantity > 1 ? 's' : ''}{' '}
                                      </span>
                                      {item.name}
                                      <span className="text-jk-charcoal/60 text-sm ml-1">
                                        (need {formatQuantity(retailPackage.originalQuantity)}{' '}
                                        {retailPackage.originalUnit})
                                      </span>
                                    </>
                                  );
                                }

                                return (
                                  <>
                                    {item.quantity > 0 && (
                                      <span className="font-semibold">
                                        {formatQuantity(item.quantity)} {item.unit}{' '}
                                      </span>
                                    )}
                                    {item.name}
                                  </>
                                );
                              })()
                            )}
                          </div>
                          {item.estimated_price && (
                            <div className="text-xs text-jk-charcoal/60 mt-1 font-ui">
                              ${item.estimated_price.toFixed(2)}
                            </div>
                          )}
                          {item.notes && (
                            <div className="text-xs text-jk-charcoal/60 mt-1 italic font-body">
                              {item.notes}
                            </div>
                          )}
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>

        {unreadableCount > 0 && !unreadable && (
          <p className="text-sm text-red-800 font-body">
            {unreadableCount === 1 ? '1 item' : `${unreadableCount} items`} in this list cannot be
            read.
          </p>
        )}

        {/* Empty state */}
        {unreadable && (
          <p className="text-center py-12 text-red-800 font-body">
            The items in this list cannot be read.
          </p>
        )}
        {totalItems === 0 && !unreadable && (
          <div className="text-center py-12 text-jk-charcoal/60">
            <Package className="w-12 h-12 mx-auto mb-4 text-jk-sage" />
            <p className="font-body">No items in shopping list</p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
