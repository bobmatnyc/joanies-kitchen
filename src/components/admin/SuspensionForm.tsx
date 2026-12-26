'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { liftSuspensionAction, suspendUserAction } from '@/app/actions/user-suspension';
import { Button } from '@/components/ui/button';

type Props = { suspend: string; lift?: never } | { lift: string; suspend?: never };

/** #22: suspends a user (`suspend` = user id) or lifts a suspension (`lift` = its id), with a reason. */
export function SuspensionForm({ suspend, lift }: Props) {
  const router = useRouter();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const label = suspend ? 'Suspend' : 'Lift suspension';

  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        startTransition(async () => {
          const result = suspend
            ? await suspendUserAction(suspend, reason)
            : await liftSuspensionAction(lift as string, reason);
          setError(result.error ?? null);
          if (result.success) router.refresh();
        });
      }}
    >
      <input
        aria-label={`Reason (${label})`}
        placeholder="Reason, without personal details"
        required
        maxLength={1000}
        value={reason}
        onChange={(event) => setReason(event.target.value)}
        className="min-w-64 flex-1 rounded-md border px-3 py-2 text-sm"
      />
      <Button
        type="submit"
        size="sm"
        disabled={pending}
        variant={suspend ? 'destructive' : 'outline'}
      >
        {label}
      </Button>
      {error && (
        <p role="alert" className="w-full text-sm text-red-700">
          {error}
        </p>
      )}
    </form>
  );
}
