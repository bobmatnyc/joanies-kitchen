/** #22: RequireAuth gates on useSessionUser and sends visitors to /sign-in, never straight to Google. */
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RequireAuth } from '@/components/auth/RequireAuth';

const auth = vi.hoisted(() => ({ value: { isLoaded: true, user: null as { id: string } | null } }));

vi.mock('@/lib/use-session-user', () => ({ useSessionUser: () => auth.value }));
vi.mock('next/navigation', () => ({ usePathname: () => '/discover' }));

beforeEach(() => {
  auth.value = { isLoaded: true, user: null };
});

describe('RequireAuth', () => {
  it.each([
    [true, /sign in to continue/i],
    [false, /^sign in$/i],
  ])(
    'signed out (card %s): the prompt links to /sign-in and back to this page',
    (showAsCard, name) => {
      render(
        <RequireAuth featureName="Feature" showAsCard={showAsCard}>
          <p>secret</p>
        </RequireAuth>
      );
      expect(screen.queryByText('secret')).toBeNull();
      expect(screen.getByRole('link', { name })).toHaveAttribute(
        'href',
        '/sign-in?callbackUrl=%2Fdiscover'
      );
    }
  );

  it.each([
    ['signed out', null],
    ['signed in', { id: 'u1' }],
  ])('loading (%s): renders only the pulsing lock, no children and no button', (_, user) => {
    auth.value = { isLoaded: false, user };
    const { container } = render(
      <RequireAuth featureName="Feature">
        <p>secret</p>
      </RequireAuth>
    );
    expect(screen.queryByText('secret')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(container.querySelector('.animate-pulse svg')).not.toBeNull();
  });

  it('signed in: renders the children', () => {
    auth.value = { isLoaded: true, user: { id: 'u1' } };
    render(
      <RequireAuth featureName="Feature">
        <p>secret</p>
      </RequireAuth>
    );
    expect(screen.getByText('secret')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });
});
