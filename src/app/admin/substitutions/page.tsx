// Force dynamic rendering for admin pages (requires authentication headers)
export const dynamic = 'force-dynamic';

import Link from 'next/link';
import {
  getSubstitutionsForReview,
  type SubstitutionStatus,
} from '@/app/actions/cook-substitutions';
import { SubstitutionReviewControls } from '@/components/admin/SubstitutionReviewControls';
import { CookSubstitutionText } from '@/components/substitutions/CookSubstitutionText';
import { Button } from '@/components/ui/button';

const LISTS: Record<SubstitutionStatus, string> = {
  pending: 'Waiting for review',
  approved: 'Approved',
  rejected: 'Rejected or removed',
};

/** jk-T0s: the admin reads, approves, rejects and removes substitutions from cooks. */
export default async function AdminSubstitutionsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const status: SubstitutionStatus =
    params.status === 'approved' || params.status === 'rejected' ? params.status : 'pending';
  const query = typeof params.q === 'string' ? params.q : '';
  const substitutions = await getSubstitutionsForReview(status, query);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Substitutions from cooks</h1>
        <p className="text-gray-600">
          Nobody but the author sees a suggestion before you approve it. An approval counts only for
          the text on this page. Check for common allergens before you approve.
        </p>
      </div>

      <nav aria-label="Review lists" className="flex flex-wrap gap-4 text-sm">
        {(Object.keys(LISTS) as SubstitutionStatus[]).map((name) => (
          <Link
            key={name}
            href={`/admin/substitutions?status=${name}`}
            aria-current={name === status ? 'page' : undefined}
            className={name === status ? 'font-bold' : 'underline'}
          >
            {LISTS[name]}
          </Link>
        ))}
      </nav>

      <form className="flex flex-wrap gap-2">
        <input type="hidden" name="status" value={status} />
        <input
          type="search"
          name="q"
          defaultValue={query}
          aria-label="Find in this list"
          placeholder="Ingredient or substitute"
          className="w-full max-w-md rounded-md border px-3 py-2 text-sm"
        />
        <Button type="submit" size="sm">
          Find
        </Button>
      </form>

      <h2 className="text-xl font-semibold text-gray-900">{LISTS[status]}</h2>
      {substitutions.length === 100 && (
        <p className="text-sm text-gray-600">These are the first 100. Search to find others.</p>
      )}
      <ul className="divide-y rounded-lg border bg-white">
        {substitutions.length === 0 && <li className="p-4 text-gray-600">None.</li>}
        {substitutions.map((row) => (
          <li key={row.id} className="space-y-3 p-4">
            <CookSubstitutionText
              ingredient={row.ingredient}
              substitute={row.substitute}
              ratio={row.ratio}
              note={row.note}
            />
            <p className="text-sm text-gray-600 [overflow-wrap:anywhere]">
              Sent {row.updatedAt.toISOString().slice(0, 10)}.{' '}
              {row.status === 'pending' && row.reviewedAt && 'Edited since the last decision. '}
              {row.reviewNote && `Reason: ${row.reviewNote} `}
              <Link
                href={`/admin/users?q=${encodeURIComponent(row.userId)}`}
                className="underline"
                aria-label={`Author of the substitution for ${row.ingredient}`}
              >
                Author
              </Link>
            </p>
            {row.status !== 'rejected' && (
              <SubstitutionReviewControls
                // A new text gets new controls, without the old error or reason.
                key={row.version}
                suggestionId={row.id}
                version={row.version}
                ingredient={row.ingredient}
                isPublic={row.status === 'approved'}
              />
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
