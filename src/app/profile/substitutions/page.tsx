import { redirect } from 'next/navigation';
import { getMySubstitutions, type SubstitutionStatus } from '@/app/actions/cook-substitutions';
import { CookSubstitutionText } from '@/components/substitutions/CookSubstitutionText';
import { OwnSubstitutionControls } from '@/components/substitutions/OwnSubstitutionControls';
import { SuggestSubstitution } from '@/components/substitutions/SuggestSubstitution';
import { signInPath } from '@/lib/auth-routes';
import { getSessionUserId } from '@/lib/session-user';

export const dynamic = 'force-dynamic';

const STATUS: Record<SubstitutionStatus, string> = {
  pending: 'Waiting for review. Only you and the administrators can see it.',
  approved: 'Approved. Everyone can see it, without your name.',
  rejected: 'Not shown to others.',
};

/** jk-T0s: the user's own suggestions with their review state, and edit and delete. */
export default async function MySubstitutionsPage() {
  if (!(await getSessionUserId())) redirect(signInPath('/profile/substitutions'));
  const substitutions = await getMySubstitutions();

  return (
    <main className="container mx-auto max-w-2xl space-y-6 px-4 py-8">
      <div>
        <h1 className="mb-2 font-heading text-3xl text-jk-olive">My Substitutions</h1>
        <p className="text-sm text-muted-foreground">
          An edit goes back to review, and others cannot see the suggestion until it is approved
          again.
        </p>
      </div>
      <SuggestSubstitution />
      {substitutions.length === 0 ? (
        <p>You have no suggestions yet.</p>
      ) : (
        <ul className="space-y-4">
          {substitutions.map(({ id, status, reviewNote, ...content }) => (
            <li key={id} className="space-y-4 rounded-lg border bg-white p-4">
              <p className="text-sm font-medium [overflow-wrap:anywhere]">
                {STATUS[status]}
                {status === 'rejected' && reviewNote && ` Reason: ${reviewNote}`}
              </p>
              <CookSubstitutionText {...content} />
              <OwnSubstitutionControls id={id} content={content} />
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}

export const metadata = {
  // #138: the root layout's title.template appends the brand.
  title: 'My Substitutions',
  description: 'The ingredient substitutions you suggested',
};
