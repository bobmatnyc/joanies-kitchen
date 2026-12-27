import { ShoppingCart } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { signInPath } from '@/lib/auth-routes';
import { readShoppingListItems } from '@/lib/meals/type-guards';
import { getViewerShoppingLists } from '@/lib/meals/viewer-shopping-list';
import { getSessionUserId } from '@/lib/session-user';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  // #138: the root layout's title.template appends the brand.
  title: 'My Shopping Lists',
  description: 'Your saved shopping lists',
  robots: { index: false, follow: false },
};

/** "2 of 9 items ticked", or null when the stored items cannot be read. */
function progressOf(items: string): string | null {
  try {
    const stored = readShoppingListItems(items);
    if (stored.length === 0) return 'No items';
    const readable = stored.filter((item) => item !== null);
    if (readable.length === 0) return null;
    return `${readable.filter((item) => item.checked).length} of ${readable.length} items ticked`;
  } catch {
    return null;
  }
}

export default async function ShoppingListsPage() {
  const userId = await getSessionUserId();
  if (!userId) redirect(signInPath('/shopping-lists'));

  const lists = await getViewerShoppingLists(userId);

  return (
    <div className="container mx-auto px-4 py-8 max-w-3xl">
      <h1 className="text-3xl md:text-4xl font-heading text-jk-olive mb-6">My Shopping Lists</h1>

      {lists.length === 0 ? (
        <div className="text-center py-12 px-4 border border-dashed border-jk-sage/50 rounded-jk">
          <ShoppingCart aria-hidden="true" className="w-12 h-12 mx-auto mb-4 text-jk-sage" />
          <h2 className="text-xl font-heading text-jk-olive mb-2">No shopping lists yet</h2>
          <p className="text-jk-charcoal/70 font-body mb-6">
            Open a meal or a collection and choose Generate Shopping List.
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            <Button asChild className="min-h-[44px] font-ui">
              <Link href="/meals">Browse meals</Link>
            </Button>
            <Button asChild variant="outline" className="min-h-[44px] font-ui">
              <Link href="/collections">Browse collections</Link>
            </Button>
          </div>
        </div>
      ) : (
        <ul className="space-y-3">
          {lists.map((list) => {
            const details = [
              progressOf(list.items),
              list.status === 'completed' ? 'Completed' : null,
              list.created_at?.toLocaleDateString('en-US', {
                dateStyle: 'medium',
                timeZone: 'UTC',
              }),
            ].filter(Boolean);
            return (
              <li key={list.id}>
                <Link
                  href={`/shopping-lists/${list.id}`}
                  className="block min-h-[44px] rounded-jk border border-jk-sage/40 bg-white p-4 hover:border-jk-sage focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-jk-olive"
                >
                  <span className="block font-heading text-lg text-jk-olive [overflow-wrap:anywhere]">
                    {list.name}
                  </span>
                  <span className="block text-sm text-jk-charcoal/70 font-ui">
                    {details.join(' · ')}
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
