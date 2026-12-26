/**
 * A long web address must not widen the recipe page on a phone. jsdom has no layout, so
 * these tests pin the classes that let the text shrink and wrap; real widths need a browser.
 */
import { render, screen } from '@testing-library/react';
import type { ComponentProps, ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { RecipeContentWithEdit } from '@/components/admin/RecipeContentWithEdit';
import { SimilarRecipesWidget } from '../SimilarRecipesWidget';
import { SubstitutionSuggestions } from '../SubstitutionSuggestions';

const substitutions = vi.hoisted(() => vi.fn());

vi.mock('@/app/actions/substitutions', () => ({
  getMultipleIngredientSubstitutions: substitutions,
}));
vi.mock('@/app/actions/semantic-search', () => ({ findSimilarToRecipe: vi.fn() }));
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock('../RecipeCard', () => ({ RecipeCard: () => null }));

vi.mock('@/components/admin/AdminEditMode', () => ({
  useAdminEditMode: () => ({ editMode: false }),
}));
vi.mock('@/components/admin/ImageEditor', () => ({ ImageEditor: () => null }));
vi.mock('@/components/admin/IngredientEditor', () => ({ IngredientEditor: () => null }));
vi.mock('@/components/admin/InstructionEditor', () => ({ InstructionEditor: () => null }));

// A stable array: the component refetches when the array identity changes.
const INGREDIENTS = ['butter'];
const LONG_URL = `https://example.com/${'a'.repeat(280)}`;

describe('recipe text with a 300-character web address', () => {
  it.each([
    ['plain', LONG_URL],
    ['markdown link', `[sauce](${LONG_URL})`],
  ])('%s: the ingredient, the step and both cards can shrink and wrap', (_name, text) => {
    render(
      <RecipeContentWithEdit
        isAdmin={false}
        recipe={{ id: 'r1', name: 'Test Soup', ingredients: [text], instructions: [text] }}
      />
    );

    const [ingredient, step] = screen.getAllByText(text);
    expect(ingredient.closest('label')).toHaveClass('min-w-0', 'break-words');
    expect(step).toHaveClass('min-w-0', 'break-words');
    for (const el of [ingredient, step]) {
      expect(el.closest('[data-slot="card"]')).toHaveClass('min-w-0');
    }
  });

  it('the "Similar to" line can shrink inside its card header', () => {
    const neighbour = { id: 'n1', slug: 'n1', name: 'Test Stew', similarity: 0.9 };
    const initialResult = { success: true, recipes: [neighbour] } as unknown as ComponentProps<
      typeof SimilarRecipesWidget
    >['initialResult'];
    render(
      <SimilarRecipesWidget recipeId="r1" recipeName={LONG_URL} initialResult={initialResult} />
    );

    const textColumn = screen.getByText(`Similar to ${LONG_URL}`).parentElement;
    expect(textColumn).toHaveClass('min-w-0', 'break-words');
    // The row is a grid child of the card header, so it needs its own min-w-0.
    expect(textColumn?.parentElement).toHaveClass('min-w-0');
  });

  it('a substitution reason can shrink and wrap', async () => {
    substitutions.mockResolvedValue({
      success: true,
      data: [
        {
          ingredient: 'butter',
          source: 'static',
          substitutions: [
            { substitute_ingredient: 'oil', confidence: 'high', reason: `See ${LONG_URL}` },
          ],
        },
      ],
    });
    render(<SubstitutionSuggestions missingIngredients={INGREDIENTS} recipeName="Test Soup" />);

    expect(await screen.findByText(`See ${LONG_URL}`)).toHaveClass('min-w-0', 'break-words');
  });
});
