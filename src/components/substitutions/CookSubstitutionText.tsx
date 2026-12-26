import { Badge } from '@/components/ui/badge';
import type { CookSubstitutionContent } from '@/lib/cook-substitutions/content';

/**
 * Why: every place that shows a cook's substitution must show the same text,
 * the same mark and the same allergy warning.
 * What: plain text only; React escapes it, and nothing here makes a link or markup.
 * Test: `src/components/substitutions/__tests__/cook-substitutions-ui.test.tsx`
 */
export function CookSubstitutionText({
  ingredient,
  substitute,
  ratio,
  note,
}: CookSubstitutionContent) {
  return (
    <div className="min-w-0 space-y-2 text-sm [overflow-wrap:anywhere]">
      <p className="text-base">
        Instead of <strong>{ingredient}</strong>, use <strong>{substitute}</strong>
      </p>
      <Badge variant="secondary">From a cook</Badge>
      <p>Ratio: {ratio}</p>
      {note && <p>{note}</p>}
      <p className="rounded border border-yellow-300 bg-yellow-50 p-2 text-yellow-900">
        <strong>Allergy warning:</strong> a cook wrote this, and it is not checked for allergens. If
        you cook for someone with an allergy, check every ingredient yourself.
      </p>
    </div>
  );
}
