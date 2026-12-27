import { ArrowLeft } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { ShoppingListView } from '@/components/meals/ShoppingListView';
import { signInPath } from '@/lib/auth-routes';
import { getViewerShoppingList } from '@/lib/meals/viewer-shopping-list';
import { getSessionUserId } from '@/lib/session-user';

export const dynamic = 'force-dynamic';

// Fixed text: the list's name must not reach a visitor who may not see the list.
export const metadata: Metadata = {
  title: 'Shopping List',
  robots: { index: false, follow: false },
};

interface PageProps {
  params: Promise<{ id: string }>;
}

export default async function ShoppingListPage({ params }: PageProps) {
  const { id } = await params;
  const userId = await getSessionUserId();
  // Same answer whether or not the list exists.
  if (!userId) redirect(signInPath(`/shopping-lists/${encodeURIComponent(id)}`));

  const list = await getViewerShoppingList(id, userId);
  if (!list) notFound();

  return (
    <div className="container mx-auto px-4 py-8 max-w-3xl">
      <Link
        href="/shopping-lists"
        className="inline-flex min-h-[44px] items-center gap-2 text-jk-olive hover:text-jk-clay mb-4 font-ui"
      >
        <ArrowLeft aria-hidden="true" className="w-4 h-4" />
        My shopping lists
      </Link>
      <ShoppingListView key={list.id} shoppingList={list} standalone />
    </div>
  );
}
