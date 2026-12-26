/** jk-T0s: the form, the shown text and the review controls. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ user: null as { id: string } | null }));
const actions = vi.hoisted(() => ({
  suggestSubstitution: vi.fn(),
  approveSubstitution: vi.fn(),
  rejectSubstitution: vi.fn(),
}));
const refresh = vi.hoisted(() => vi.fn());
vi.mock('@/lib/use-session-user', () => ({
  useSessionUser: () => ({ isLoaded: true, user: auth.user }),
}));
vi.mock('@/app/actions/cook-substitutions', () => actions);
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh }),
  usePathname: () => '/recipes/cake',
}));

import { SubstitutionReviewControls } from '@/components/admin/SubstitutionReviewControls';
import { CookSubstitutionText } from '../CookSubstitutionText';
import { SuggestSubstitution } from '../SuggestSubstitution';

beforeEach(() => {
  auth.user = { id: 'u1' };
  refresh.mockReset();
  for (const action of Object.values(actions)) action.mockReset();
});

function fillForm() {
  fireEvent.click(screen.getByRole('button', { name: 'Suggest a substitution' }));
  for (const [label, value] of [
    ['Ingredient to replace', 'Butter'],
    ['What to use instead', 'Olive oil'],
    ['Ratio', '1:1'],
    ['Note (optional)', 'Fine'],
  ]) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
  fireEvent.click(screen.getByRole('button', { name: 'Send for review' }));
}

describe('SuggestSubstitution', () => {
  it('gives a signed-out visitor a sign-in link and no form', () => {
    auth.user = null;
    render(<SuggestSubstitution />);
    expect(screen.getByRole('link', { name: /sign in to suggest/i })).toHaveAttribute(
      'href',
      '/sign-in?callbackUrl=%2Frecipes%2Fcake'
    );
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('announces a refusal in the words of the server and keeps the text', async () => {
    actions.suggestSubstitution.mockResolvedValue({ success: false, error: 'Limit reached.' });
    render(<SuggestSubstitution />);
    fillForm();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Limit reached.'));
    expect(screen.getByLabelText('What to use instead')).toHaveValue('Olive oil');
  });

  it('sends the four texts, then says that the suggestion waits for review', async () => {
    actions.suggestSubstitution.mockResolvedValue({ success: true });
    render(<SuggestSubstitution />);
    fillForm();
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('waits for review'));
    expect(actions.suggestSubstitution).toHaveBeenCalledWith({
      ingredient: 'Butter',
      substitute: 'Olive oil',
      ratio: '1:1',
      note: 'Fine',
    });
    expect(screen.getByLabelText('What to use instead')).toHaveValue('');
  });

  it('shows a message when the server cannot be reached', async () => {
    actions.suggestSubstitution.mockRejectedValue(new Error('offline'));
    render(<SuggestSubstitution />);
    fillForm();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Please try again'));
  });
});

it('CookSubstitutionText shows markup as text, breaks long words and warns about allergies', () => {
  const { container } = render(
    <CookSubstitutionText
      ingredient={'x'.repeat(100)}
      substitute="<img src=x onerror=alert(1)>"
      ratio="1:1"
      note={null}
    />
  );
  expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
  expect(container.querySelector('img')).toBeNull();
  expect(container.firstElementChild).toHaveClass('[overflow-wrap:anywhere]');
  expect(screen.getByText('From a cook')).toBeInTheDocument();
  expect(screen.getByText('Allergy warning:')).toBeInTheDocument();
});

describe('SubstitutionReviewControls', () => {
  it('approves the version it was given and shows a refusal', async () => {
    actions.approveSubstitution.mockResolvedValue({ success: false, error: 'It changed.' });
    render(
      <SubstitutionReviewControls
        suggestionId="s1"
        version="v1"
        ingredient="Butter"
        isPublic={false}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /^Approve/ }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('It changed.'));
    expect(actions.approveSubstitution).toHaveBeenCalledWith('s1', 'v1');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('removes a public one with a reason', async () => {
    actions.rejectSubstitution.mockResolvedValue({ success: true });
    render(
      <SubstitutionReviewControls suggestionId="s1" version="v1" ingredient="Butter" isPublic />
    );
    expect(screen.queryByRole('button', { name: /^Approve/ })).toBeNull();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Unsafe' } });
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(actions.rejectSubstitution).toHaveBeenCalledWith('s1', 'Unsafe');
  });
});
