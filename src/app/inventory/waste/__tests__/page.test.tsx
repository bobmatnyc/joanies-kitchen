/** V1.1 waste dashboard page: private, and plain about empty totals, costs and deleted items. */

import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WasteTotals } from '@/lib/inventory/waste-totals';

const mocks = vi.hoisted(() => ({
  sessionUserId: vi.fn(),
  getWasteTotals: vi.fn(),
  redirect: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
}));

vi.mock('@/lib/session-user', () => ({ getSessionUserId: mocks.sessionUserId }));
vi.mock('@/lib/inventory/waste-totals', () => ({ getWasteTotals: mocks.getWasteTotals }));
vi.mock('next/navigation', () => ({ redirect: mocks.redirect }));

import WastePage from '@/app/inventory/waste/page';

const none = { items: 0, itemsWithCost: 0, costUsd: 0 };
const EMPTY: WasteTotals = {
  month: { used: none, 'thrown-away': none },
  total: { used: none, 'thrown-away': none },
  recent: [],
};
const LONG_NAME = 'Supercalifragilisticexpialidocious'.repeat(4);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sessionUserId.mockResolvedValue('cook');
  mocks.getWasteTotals.mockResolvedValue(EMPTY);
});

describe('WastePage', () => {
  it('sends a signed-out or suspended visitor to sign-in and reads no totals', async () => {
    mocks.sessionUserId.mockResolvedValue(null);
    await expect(WastePage()).rejects.toThrow(
      'NEXT_REDIRECT:/sign-in?callbackUrl=%2Finventory%2Fwaste'
    );
    expect(mocks.getWasteTotals).not.toHaveBeenCalled();
  });

  it('reads the totals of the session user', async () => {
    await WastePage();
    expect(mocks.getWasteTotals).toHaveBeenCalledWith('cook', expect.any(Date));
  });

  it('explains what to do when nothing is recorded, and shows no money', async () => {
    const { container } = render(await WastePage());
    expect(screen.getByText(/Nothing recorded yet/)).toBeInTheDocument();
    expect(container.textContent).not.toContain('$');
    expect(screen.getByText(/If you delete a used item/)).toHaveTextContent('they can go down');
  });

  it('shows both totals, a cost only where one was entered, and long names that wrap', async () => {
    mocks.getWasteTotals.mockResolvedValue({
      month: { used: { ...none, items: 1 }, 'thrown-away': none },
      total: {
        used: { ...none, items: 5 },
        'thrown-away': { items: 3, itemsWithCost: 1, costUsd: 4.5 },
      },
      recent: [
        {
          id: 'a',
          kind: 'thrown-away',
          name: LONG_NAME,
          reason: 'forgot_about_it',
          at: new Date('2026-12-01T00:00:00Z'),
        },
      ],
    } satisfies WasteTotals);
    render(await WastePage());

    const month = within(screen.getByRole('region', { name: /^This month/ }));
    expect(month.getByText('1 item')).toBeInTheDocument();
    expect(month.queryByText(/\$/)).toBeNull();
    const total = within(screen.getByRole('region', { name: 'In total' }));
    expect(total.getByText('5 items')).toBeInTheDocument();
    expect(total.getByText('$4.50 (cost entered for 1 item)')).toBeInTheDocument();
    expect(screen.queryByText(/Nothing recorded yet/)).toBeNull();

    expect(screen.getByText(LONG_NAME)).toHaveClass('break-words');
    expect(screen.getByText(/Thrown away: Forgot about it/)).toHaveTextContent('Dec 1, 2026');
  });
});
