import { useId } from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { WASTE_REASONS } from '@/lib/inventory/waste-reasons';
import type { OutcomeTotal, RecentOutcome, WasteTotals } from '@/lib/inventory/waste-totals';

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const monthName = new Intl.DateTimeFormat('en-US', {
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});
const dayName = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });

const itemCount = (n: number) => `${n} ${n === 1 ? 'item' : 'items'}`;

function Total({ label, total }: { label: string; total: OutcomeTotal }) {
  return (
    <div className="min-w-0">
      <dt className="text-sm text-jk-charcoal/70">{label}</dt>
      <dd className="text-2xl font-bold text-jk-clay">{itemCount(total.items)}</dd>
      {total.itemsWithCost > 0 && (
        <dd className="text-sm text-jk-charcoal/70 break-words">
          {usd.format(total.costUsd)} (cost entered for {itemCount(total.itemsWithCost)})
        </dd>
      )}
    </div>
  );
}

function Totals({ title, totals }: { title: string; totals: WasteTotals['total'] }) {
  const id = useId();
  return (
    <Card>
      <CardContent className="px-4 sm:px-6">
        <section aria-labelledby={id}>
          <h2 id={id} className="font-heading text-xl text-jk-olive mb-4">
            {title}
          </h2>
          <dl className="grid grid-cols-2 gap-4">
            <Total label="Used" total={totals.used} />
            <Total label="Thrown away" total={totals['thrown-away']} />
          </dl>
        </section>
      </CardContent>
    </Card>
  );
}

function outcomeText({ kind, reason }: RecentOutcome): string {
  if (kind === 'used') return 'Used';
  return reason ? `Thrown away: ${WASTE_REASONS[reason]}` : 'Thrown away';
}

/** The totals and latest items of `/inventory/waste`; `now` names the month. */
export function WasteDashboard({ totals, now }: { totals: WasteTotals; now: Date }) {
  const recentId = useId();
  const notesId = useId();
  const isEmpty = totals.total.used.items + totals.total['thrown-away'].items === 0;

  return (
    <div className="space-y-6">
      {isEmpty && (
        <p className="text-jk-charcoal">
          Nothing recorded yet. In your inventory, choose &quot;Mark as Used&quot; or &quot;Thrown
          away&quot; on an item, and it is counted here.
        </p>
      )}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <Totals title={`This month (${monthName.format(now)})`} totals={totals.month} />
        <Totals title="In total" totals={totals.total} />
      </div>
      {totals.recent.length > 0 && (
        <section aria-labelledby={recentId}>
          <h2 id={recentId} className="font-heading text-xl text-jk-olive mb-4">
            Latest items
          </h2>
          <ul className="divide-y divide-jk-sage/20">
            {totals.recent.map((item) => (
              <li key={item.id} className="py-3">
                <p className="font-medium text-jk-charcoal break-words">{item.name}</p>
                <p className="text-sm text-jk-charcoal/70">
                  {outcomeText(item)},{' '}
                  <time dateTime={item.at.toISOString()}>{dayName.format(item.at)}</time>
                </p>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section aria-labelledby={notesId} className="text-sm text-jk-charcoal/70">
        <h2 id={notesId} className="font-heading text-lg text-jk-olive mb-2">
          How items are counted
        </h2>
        <ul className="list-disc pl-5 space-y-1">
          <li>An item counts as used when none of it is left, whatever its size.</li>
          <li>
            If you delete a used item from your inventory, it is removed from these used totals, so
            they can go down. Thrown-away items stay counted.
          </li>
          <li>Months start and end at midnight UTC, so your local date can differ by a day.</li>
        </ul>
      </section>
    </div>
  );
}
