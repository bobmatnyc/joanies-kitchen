import Link from 'next/link';
import { redirect } from 'next/navigation';
import { WasteDashboard } from '@/components/inventory/WasteDashboard';
import { signInPath } from '@/lib/auth-routes';
import { getWasteTotals } from '@/lib/inventory/waste-totals';
import { getSessionUserId } from '@/lib/session-user';

/** Private: the user id comes only from the session. A failed read goes to the error page, never to zeros. */
export default async function WastePage() {
  const userId = await getSessionUserId();
  if (!userId) redirect(signInPath('/inventory/waste'));

  const now = new Date();
  const totals = await getWasteTotals(userId, now);

  return (
    <div className="container mx-auto px-4 py-8 max-w-4xl">
      <Link href="/inventory" className="underline">
        Back to my inventory
      </Link>
      <h1 className="text-3xl md:text-4xl font-heading text-jk-olive mt-4 mb-2">
        Used and thrown away
      </h1>
      <p className="text-jk-charcoal/70 font-body mb-8">
        What happened to the food in your inventory. Only you can see this page.
      </p>
      <WasteDashboard totals={totals} now={now} />
    </div>
  );
}

export const metadata = {
  // #138: the root layout's title.template appends the brand.
  title: 'Used and Thrown Away',
  description: 'Your used and thrown-away food, this month and in total',
};
