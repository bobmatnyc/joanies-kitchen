'use client';

import { type FormEvent, useId, useState, useTransition } from 'react';
import type { CookSubstitutionResult } from '@/app/actions/cook-substitutions';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  type CookSubstitutionContent,
  SUBSTITUTION_FIELDS,
} from '@/lib/cook-substitutions/content';

/**
 * The form for a new suggestion and for an edit (jk-T0s).
 *
 * What: sends the four texts to `save`. The server checks them, and its refusal
 * is shown as it is and read out. The text stays in the form after a refusal.
 * The button is never `disabled`, because that would drop the keyboard focus.
 * Test: `src/components/substitutions/__tests__/cook-substitutions-ui.test.tsx`
 */
export function SubstitutionForm({
  initial,
  submitLabel,
  save,
  onSaved,
}: {
  initial?: CookSubstitutionContent;
  submitLabel: string;
  save: (values: Record<string, unknown>) => Promise<CookSubstitutionResult>;
  onSaved?: () => void;
}) {
  const id = useId();
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [pending, startTransition] = useTransition();

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const values = Object.fromEntries(new FormData(form));
    setError('');
    setSaved(false);
    startTransition(async () => {
      let result: CookSubstitutionResult;
      try {
        result = await save(values);
      } catch {
        result = { success: false, error: 'We could not reach the server. Please try again.' };
      }
      if (!result.success) {
        setError(result.error ?? 'Something went wrong. Please try again.');
        return;
      }
      setSaved(true);
      form.reset();
      onSaved?.();
    });
  }

  return (
    <form className="space-y-4" onSubmit={handleSubmit}>
      {SUBSTITUTION_FIELDS.map(({ name, label, hint, required }) => {
        const Field = name === 'note' ? Textarea : Input;
        return (
          <div key={name} className="space-y-1">
            <Label htmlFor={`${id}-${name}`}>{label}</Label>
            <Field
              id={`${id}-${name}`}
              name={name}
              required={required}
              defaultValue={initial?.[name] ?? ''}
              aria-describedby={`${id}-${name}-hint`}
            />
            <p id={`${id}-${name}-hint`} className="text-xs text-muted-foreground">
              {hint}
            </p>
          </div>
        );
      })}
      <p className="text-sm text-muted-foreground">
        An administrator reads this before anyone else can see it. After approval, everyone can see
        it on recipes with this ingredient, marked &quot;from a cook&quot;, without your name. Do
        not write personal details.
      </p>
      <Button type="submit" aria-disabled={pending}>
        {pending ? 'Sending...' : submitLabel}
      </Button>
      <p role="alert" className="text-sm text-red-700 [overflow-wrap:anywhere]">
        {error}
      </p>
      <p role="status" className="text-sm text-green-800">
        {saved && 'Thank you. Your suggestion waits for review.'}
      </p>
    </form>
  );
}
