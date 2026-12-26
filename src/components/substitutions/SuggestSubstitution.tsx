'use client';

import Link from 'next/link';
import { useId, useState } from 'react';
import { suggestSubstitution } from '@/app/actions/cook-substitutions';
import { SignInLink } from '@/components/auth/SignInLink';
import { Button } from '@/components/ui/button';
import { useSessionUser } from '@/lib/use-session-user';
import { SubstitutionForm } from './SubstitutionForm';

/** jk-T0s: opens the suggestion form for a signed-in user; anyone else gets a sign-in link. */
export function SuggestSubstitution() {
  const { isLoaded, user } = useSessionUser();
  const [open, setOpen] = useState(false);
  const formId = useId();

  if (!isLoaded) return null;
  if (!user) {
    return (
      <p className="text-sm">
        <SignInLink className="underline">Sign in to suggest a substitution</SignInLink>
      </p>
    );
  }
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-4">
        <Button
          type="button"
          variant="outline"
          aria-expanded={open}
          aria-controls={formId}
          onClick={() => setOpen(!open)}
        >
          Suggest a substitution
        </Button>
        <Link href="/profile/substitutions" className="text-sm underline">
          Your suggestions
        </Link>
      </div>
      <div id={formId} hidden={!open}>
        {open && <SubstitutionForm submitLabel="Send for review" save={suggestSubstitution} />}
      </div>
    </div>
  );
}
