import { findVisibleRecipe } from '@/app/recipes/[slug]/recipe-access';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { findCookSubstitutions, type PublicCookSubstitution } from '@/lib/cook-substitutions';
import { parseRecipe } from '@/lib/utils/recipe-utils';
import { CookSubstitutionText } from './CookSubstitutionText';
import { SuggestSubstitution } from './SuggestSubstitution';

/**
 * Why: approved substitutions from cooks belong beside the built-in and AI ones,
 * but must not depend on them, on a paid call or on a cached page.
 * What: server component, rendered per request under "Smart Substitutions". It
 * shows the public suggestions for the recipe's ingredients and the form for a
 * new one. When the recipe is not readable or the read fails, it renders nothing
 * and the rest of the page is not affected.
 * Test: `src/app/actions/__tests__/cook-substitutions.test.ts`,
 * `src/components/substitutions/__tests__/cook-substitutions-ui.test.tsx`
 */
export async function CookSubstitutionsSection({ slugOrId }: { slugOrId: string }) {
  let substitutions: PublicCookSubstitution[];
  try {
    const recipe = await findVisibleRecipe(slugOrId);
    if (!recipe) return null;
    substitutions = await findCookSubstitutions(parseRecipe(recipe).ingredients);
  } catch (error) {
    console.error('[cook-substitutions] could not load for a recipe page:', error);
    return null;
  }

  return (
    <Card className="mb-8 border-2 border-jk-sage">
      <CardHeader>
        <h2 className="text-lg font-semibold">Substitutions from cooks</h2>
      </CardHeader>
      <CardContent className="space-y-6">
        {substitutions.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            There are no substitutions from cooks for these ingredients yet.
          </p>
        ) : (
          <ul className="space-y-4">
            {substitutions.map(({ id, ...content }) => (
              <li key={id} className="rounded-lg border bg-white p-4">
                <CookSubstitutionText {...content} />
              </li>
            ))}
          </ul>
        )}
        <SuggestSubstitution />
      </CardContent>
    </Card>
  );
}
