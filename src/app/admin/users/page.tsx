// Force dynamic rendering for admin pages (requires authentication headers)
export const dynamic = 'force-dynamic';

import { findUsers, listSuspensions } from '@/app/actions/user-suspension';
import { SuspensionForm } from '@/components/admin/SuspensionForm';
import { Button } from '@/components/ui/button';
import { requireAdmin } from '@/lib/admin';

const day = (date: Date) => date.toISOString().slice(0, 10);

/** #22: find a user, suspend them or lift a suspension, and read the record of both. */
export default async function AdminUsersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { q } = await searchParams;
  const query = typeof q === 'string' ? q : '';
  const { userId: adminId } = await requireAdmin();
  const [found, suspensions] = await Promise.all([findUsers(query), listSuspensions()]);

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Users</h1>
        <p className="text-gray-600">
          A suspended user cannot sign in or use API keys. Their recipes, comments and profile are
          hidden, not deleted, and return when the suspension is lifted.
        </p>
      </div>

      <form className="flex gap-2">
        <input
          type="search"
          name="q"
          defaultValue={query}
          aria-label="Find a user"
          placeholder="Email, name, username or user id"
          className="w-full max-w-md rounded-md border px-3 py-2 text-sm"
        />
        <Button type="submit" size="sm">
          Find
        </Button>
      </form>

      {query && (
        <ul className="divide-y rounded-lg border bg-white">
          {found.length === 0 && <li className="p-4 text-gray-600">No user found.</li>}
          {found.map((user) => (
            <li key={user.id} className="space-y-2 p-4">
              <p className="font-medium">
                {user.email ?? user.id}
                <span className="ml-2 text-sm font-normal text-gray-600">
                  {[user.name, user.username, user.isAdmin && 'admin'].filter(Boolean).join(' · ')}
                </span>
              </p>
              {user.id === adminId ? (
                <p className="text-sm text-gray-600">This is you.</p>
              ) : user.suspensionId ? (
                <SuspensionForm lift={user.suspensionId} />
              ) : (
                <SuspensionForm suspend={user.id} />
              )}
            </li>
          ))}
        </ul>
      )}

      <section className="space-y-2">
        <h2 className="text-xl font-semibold text-gray-900">Suspensions</h2>
        <ul className="divide-y rounded-lg border bg-white">
          {suspensions.length === 0 && <li className="p-4 text-gray-600">None.</li>}
          {suspensions.map((s) => (
            <li key={s.id} className="space-y-2 p-4 text-sm">
              <p className="font-medium">{s.email ?? `Deleted account (${s.userId})`}</p>
              <p>
                Suspended {day(s.suspendedAt)} by {s.suspendedBy}: {s.reason}
              </p>
              {s.liftedAt ? (
                <p>
                  Lifted {day(s.liftedAt)} by {s.liftedBy}: {s.liftReason}
                </p>
              ) : (
                <SuspensionForm lift={s.id} />
              )}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
