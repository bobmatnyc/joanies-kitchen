'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { deleteSubstitution, editSubstitution } from '@/app/actions/cook-substitutions';
import { Button } from '@/components/ui/button';
import type { CookSubstitutionContent } from '@/lib/cook-substitutions/content';
import { SubstitutionForm } from './SubstitutionForm';

/** jk-T0s: edit and delete for one of the user's own suggestions. */
export function OwnSubstitutionControls({
  id,
  content,
}: {
  id: string;
  content: CookSubstitutionContent;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState('');
  const [pending, startTransition] = useTransition();

  function handleDelete() {
    if (pending || !window.confirm('Delete this suggestion? You cannot undo this.')) return;
    startTransition(async () => {
      try {
        const result = await deleteSubstitution(id);
        setError(result.error ?? '');
        if (result.success) router.refresh();
      } catch {
        setError('We could not reach the server. Please try again.');
      }
    });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-expanded={editing}
          aria-label={`Edit the substitution for ${content.ingredient}`}
          onClick={() => setEditing(!editing)}
        >
          Edit
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-disabled={pending}
          aria-label={`Delete the substitution for ${content.ingredient}`}
          onClick={handleDelete}
        >
          Delete
        </Button>
      </div>
      <p role="alert" className="text-sm text-red-700">
        {error}
      </p>
      {editing && (
        <SubstitutionForm
          initial={content}
          submitLabel="Save and send for review"
          save={(values) => editSubstitution(id, values)}
          onSaved={() => router.refresh()}
        />
      )}
    </div>
  );
}
