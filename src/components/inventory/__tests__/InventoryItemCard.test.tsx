/** V1.1 waste dashboard: the "Thrown away" button and what the card does with a save's answer. */

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  deleteInventoryItem: vi.fn(),
  markItemAsUsed: vi.fn(),
  markItemAsWasted: vi.fn(),
  updateInventoryItem: vi.fn(),
}));
const toast = vi.hoisted(() => vi.fn());

vi.mock('@/app/actions/inventory', () => actions);
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast }) }));

// Radix Popover measures with ResizeObserver, which jsdom lacks.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  }
);

import { InventoryItemCard } from '../InventoryItemCard';

const NAME = 'Extra-long-grain-basmati-rice-from-the-farmers-market-with-saffron';
const item = {
  id: 'item-1',
  ingredient_id: 'ing-1',
  storage_location: 'pantry' as const,
  status: 'fresh' as const,
  quantity: '2.00',
  unit: 'kg',
  expiry_date: null,
  notes: null,
  ingredient: { id: 'ing-1', name: 'rice', display_name: NAME, category: null },
};

const thrownAway = () => screen.getByRole('button', { name: 'Thrown away' });
const used = () => screen.getByRole('button', { name: 'Mark as Used' });

beforeEach(() => {
  vi.clearAllMocks();
  actions.markItemAsWasted.mockResolvedValue({ success: true, data: { days_owned: 1 } });
  actions.markItemAsUsed.mockResolvedValue({ success: true, data: { remaining_quantity: 0 } });
});

describe('InventoryItemCard: thrown away', () => {
  it('asks for the reason and saves it, by keyboard alone', async () => {
    const user = userEvent.setup();
    const onUpdate = vi.fn();
    render(<InventoryItemCard item={item} onUpdate={onUpdate} />);

    thrownAway().focus();
    await user.keyboard('{Enter}');
    expect(
      await screen.findByRole('dialog', { name: `Why was ${NAME} thrown away?` })
    ).toBeVisible();
    expect(actions.markItemAsWasted).not.toHaveBeenCalled();

    screen.getByRole('button', { name: 'Went bad early' }).focus();
    await user.keyboard('{Enter}');

    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(actions.markItemAsWasted.mock.calls).toEqual([['item-1', 'spoiled']]);
    // Recorded: both buttons stay off before the list has reloaded.
    await waitFor(() => expect(thrownAway()).toBeDisabled());
    expect(used()).toBeDisabled();
    await waitFor(() => expect(screen.getByRole('heading', { name: NAME })).toHaveFocus());
  });

  it('shows a refused save as an error and stays usable', async () => {
    actions.markItemAsWasted.mockResolvedValue({ success: false, error: 'Storage is down' });
    render(<InventoryItemCard item={item} />);
    fireEvent.click(thrownAway());
    fireEvent.click(await screen.findByRole('button', { name: 'Past its date' }));

    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        title: 'Not saved',
        description: 'Storage is down',
        variant: 'destructive',
      })
    );
    expect(toast).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(thrownAway()).toBeEnabled());
  });
});

describe('InventoryItemCard: used', () => {
  it('a double click sends one save', async () => {
    render(<InventoryItemCard item={item} />);
    // One native event batch: React has not rendered the disabled button in between.
    const button = used();
    button.click();
    button.click();
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(actions.markItemAsUsed.mock.calls).toEqual([['item-1', 2, 'cooked']]);
  });

  it('shows a lost connection as an error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    actions.markItemAsUsed.mockRejectedValue(new Error('offline'));
    render(<InventoryItemCard item={item} />);
    fireEvent.click(used());
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' }))
    );
    await waitFor(() => expect(used()).toBeEnabled());
  });
});
