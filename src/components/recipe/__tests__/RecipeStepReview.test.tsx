import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { RecipeStepReview } from '../RecipeStepReview';
import type { RecipeFormData } from '../RecipeUploadWizard';

// The wizard is imported for its type only; the switch measures with ResizeObserver, which jsdom lacks.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  }
);

const PRIVATE_RECIPE = {
  name: 'Soup',
  description: '',
  prep_time: 5,
  cook_time: 10,
  servings: 2,
  ingredients: ['water'],
  instructions: ['boil'],
  images: [],
  tags: [],
  isPublic: false,
} as unknown as RecipeFormData;

it('says that administrators can also see a private recipe (#354)', () => {
  render(
    <RecipeStepReview formData={PRIVATE_RECIPE} updateFormData={vi.fn()} onEditStep={vi.fn()} />
  );
  expect(screen.getByText('Private Recipe').nextSibling).toHaveTextContent(
    /^Only you and Joanie's Kitchen administrators can see this recipe\.$/
  );
});
