import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { toast } from '@/lib/toast';
import { RecipeUploadWizard } from '../RecipeUploadWizard';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/app/actions/recipes', () => ({
  createRecipe: vi.fn().mockResolvedValue({ success: true, data: { id: 'r-1' } }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/use-session-user', () => ({ useSessionUser: () => ({ user: { id: 'u-1' } }) }));
vi.mock('../ImageUploader', () => ({ ImageUploader: () => <div /> }));
vi.mock('../DraftResumeDialog', () => ({
  DraftResumeDialog: ({ onResume }: { onResume: () => void }) => (
    <button type="button" onClick={onResume}>
      resume
    </button>
  ),
}));
// A stored draft at the last step lets the test submit without walking through the wizard.
vi.mock('@/hooks/useRecipeDraftAutoSave', () => {
  const draft = {
    step: 'review',
    savedAt: '2026-01-15T12:00:00Z',
    data: {
      name: 'Soup',
      description: 'Warm',
      cuisine: '',
      difficulty: 'easy',
      prep_time: 5,
      cook_time: 10,
      servings: 2,
      ingredients: ['water'],
      instructions: ['boil'],
      images: [],
      tags: [],
      isPublic: false,
    },
  };
  return {
    formatSavedTime: () => 'earlier',
    useAutoSaveEffect: vi.fn(),
    useRecipeDraftAutoSave: () => ({
      saveDraft: vi.fn(),
      loadDraft: () => draft,
      clearDraft: vi.fn(),
      hasDraft: true,
      lastSaved: null,
      isSaving: false,
      saveError: null,
    }),
  };
});
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  }
);

it('says that administrators can also see a saved private recipe (#354)', async () => {
  render(<RecipeUploadWizard onComplete={vi.fn()} />);
  fireEvent.click(screen.getByText('resume'));
  fireEvent.click(screen.getByRole('button', { name: 'Submit Recipe' }));
  await waitFor(() =>
    expect(toast.success).toHaveBeenCalledWith(
      "Recipe saved. Only you and Joanie's Kitchen administrators can see it."
    )
  );
});
