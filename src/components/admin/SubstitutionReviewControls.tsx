'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import {
  approveSubstitution,
  type CookSubstitutionResult,
  rejectSubstitution,
} from '@/app/actions/cook-substitutions';
import { Button } from '@/components/ui/button';

/**
 * jk-T0s: approve, reject or remove one suggestion. `version` is the text shown
 * beside these controls; the server refuses an approval of any other text.
 */
export function SubstitutionReviewControls({
  suggestionId,
  version,
  ingredient,
  isPublic,
}: {
  suggestionId: string;
  version: string;
  ingredient: string;
  isPublic: boolean;
}) {
  const router = useRouter();
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [pending, startTransition] = useTransition();
  const rejectLabel = isPublic ? 'Remove' : 'Reject';

  function run(action: () => Promise<CookSubstitutionResult>) {
    if (pending) return;
    startTransition(async () => {
      try {
        const result = await action();
        setError(result.error ?? '');
        if (result.success) router.refresh();
      } catch {
        setError('We could not reach the server. Please try again.');
      }
    });
  }

  return (
    <div className="space-y-2">
      {!isPublic && (
        <Button
          type="button"
          size="sm"
          aria-disabled={pending}
          aria-label={`Approve the substitution for ${ingredient}`}
          onClick={() => run(() => approveSubstitution(suggestionId, version))}
        >
          Approve
        </Button>
      )}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          run(() => rejectSubstitution(suggestionId, reason));
        }}
      >
        <input
          aria-label={`Reason to ${rejectLabel.toLowerCase()} the substitution for ${ingredient}. The author reads it.`}
          placeholder="Reason (the author reads it)"
          required
          maxLength={1000}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          className="w-full min-w-0 rounded-md border px-3 py-2 text-sm sm:w-auto sm:flex-1"
        />
        <Button type="submit" size="sm" variant="destructive" aria-disabled={pending}>
          {rejectLabel}
        </Button>
      </form>
      <p role="alert" className="text-sm text-red-700">
        {error}
      </p>
    </div>
  );
}
