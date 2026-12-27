/** V1.1 shopping list: a tick stays only when it was saved, and a failure is visible. */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  setChecked: vi.fn(),
  update: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('@/app/actions/shopping-lists', () => ({ setShoppingListItemsChecked: mocks.setChecked }));
vi.mock('@/app/actions/meals', () => ({ updateShoppingList: mocks.update }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('sonner', () => ({ toast: { error: mocks.toastError, success: mocks.toastSuccess } }));

import type { ShoppingList } from '@/lib/db/schema';
import {
  createGuestShoppingList,
  deleteGuestShoppingList,
  getGuestShoppingListById,
} from '@/lib/utils/guest-meals';
import { ShoppingListView } from '../ShoppingListView';

const item = (name: string, category = 'other') => ({
  name,
  quantity: 0,
  unit: '',
  category,
  checked: false,
  from_recipes: [],
});
const listOf = (items: unknown): ShoppingList => ({
  id: 'cccccccc-0000-4000-8000-000000000001',
  user_id: 'u1',
  meal_id: null,
  name: 'Dinner - Shopping List',
  notes: null,
  items: typeof items === 'string' ? items : JSON.stringify(items),
  estimated_total_cost: null,
  estimated_cost_breakdown: null,
  status: 'draft',
  completed_at: null,
  created_at: null,
  updated_at: null,
});
const show = (items: unknown) =>
  render(<ShoppingListView shoppingList={listOf(items)} standalone />);
const showGuest = (items: unknown) => {
  const { user_id: _u, created_at: _c, updated_at: _d, id: _i, ...rest } = listOf(items);
  const guest = createGuestShoppingList(rest);
  render(<ShoppingListView shoppingList={guest as unknown as ShoppingList} />);
  return guest;
};
const box = (name: string) => screen.getByRole('checkbox', { name: new RegExp(name) });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  mocks.setChecked.mockResolvedValue({ success: true });
  localStorage.clear();
});

describe('ShoppingListView', () => {
  it('saves a tick made with the keyboard and shows no error', async () => {
    show([item('saffron'), item('rosewater')]);
    box('rosewater').focus();
    await userEvent.keyboard(' ');

    expect(mocks.setChecked).toHaveBeenCalledWith({
      id: listOf([]).id,
      targets: [{ index: 1, name: 'rosewater', unit: '' }],
      checked: true,
    });
    expect(box('rosewater')).toBeChecked();
    expect(box('saffron')).not.toBeChecked();
    expect(screen.getByRole('alert')).toBeEmptyDOMElement();
  });

  it.each([
    ['is refused', () => mocks.setChecked.mockResolvedValue({ success: false, error: 'Nope.' })],
    ['cannot reach the server', () => mocks.setChecked.mockRejectedValue(new Error('offline'))],
  ])('takes the tick back and says so when the save %s', async (_, arrange) => {
    arrange();
    show([item('saffron')]);
    await userEvent.click(box('saffron'));

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Not saved: "saffron"')
    );
    expect(box('saffron')).not.toBeChecked();
    expect(screen.getByText('0 of 1 items ticked')).toBeInTheDocument();
    expect(mocks.toastError).toHaveBeenCalledOnce();
  });

  it('a failed tick does not undo another tick that was saved', async () => {
    let failFirst: (value: unknown) => void = () => undefined;
    mocks.setChecked.mockReturnValueOnce(
      new Promise((resolve) => {
        failFirst = resolve;
      })
    );
    show([item('saffron'), item('rosewater')]);
    await userEvent.click(box('saffron'));
    await userEvent.click(box('rosewater'));
    failFirst({ success: false, error: 'Nope.' });

    await waitFor(() => expect(box('saffron')).not.toBeChecked());
    expect(box('rosewater')).toBeChecked();
  });

  it('a failed Mark All leaves only the ticks that were already saved', async () => {
    mocks.setChecked.mockResolvedValue({ success: false, error: 'Nope.' });
    show([{ ...item('saffron'), checked: true }, item('rosewater')]);
    await userEvent.click(screen.getByRole('button', { name: /mark all/i }));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Not saved'));
    expect(box('saffron')).toBeChecked();
    expect(box('rosewater')).not.toBeChecked();
  });

  it('a failed Complete Shopping keeps the status and says so', async () => {
    mocks.update.mockRejectedValue(new Error('offline'));
    show([item('saffron')]);
    await userEvent.click(screen.getByRole('button', { name: 'Complete Shopping' }));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Status not saved'));
    expect(screen.getByText('Draft')).toBeInTheDocument();
  });

  it('shows an item whose category is unknown', () => {
    show([item('saffron', 'mystery')]);
    expect(box('saffron')).toBeInTheDocument();
  });

  it('tells an empty list from one that cannot be read', () => {
    const { unmount } = show([]);
    expect(screen.getByText('No items in shopping list')).toBeInTheDocument();
    unmount();
    show('{broken');
    expect(screen.getByText('The items in this list cannot be read.')).toBeInTheDocument();
  });

  it("keeps a guest's tick in this browser without calling the server", async () => {
    const guest = showGuest([item('saffron')]);
    await userEvent.click(box('saffron'));

    expect(mocks.setChecked).not.toHaveBeenCalled();
    expect(JSON.parse(getGuestShoppingListById(guest.id)?.items ?? '[]')[0].checked).toBe(true);
  });

  it('a guest list that is gone from this browser is not reported as completed', async () => {
    const guest = showGuest([item('saffron')]);
    deleteGuestShoppingList(guest.id);
    await userEvent.click(screen.getByRole('button', { name: 'Complete Shopping' }));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Status not saved'));
    expect(screen.getByText('Draft')).toBeInTheDocument();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  describe('with two items of the same name', () => {
    const cups = { ...item('saffron'), quantity: 2, unit: 'cups' };
    const grams = { ...item('saffron'), quantity: 100, unit: 'g' };

    it("a member's tick, a failed tick and Mark All each act on their own item", async () => {
      show([cups, grams]);
      await userEvent.click(box('100 g'));
      expect(mocks.setChecked).toHaveBeenLastCalledWith(
        expect.objectContaining({ targets: [{ index: 1, name: 'saffron', unit: 'g' }] })
      );
      expect(box('100 g')).toBeChecked();
      expect(box('2 cups')).not.toBeChecked();

      mocks.setChecked.mockResolvedValueOnce({ success: false, error: 'Nope.' });
      await userEvent.click(box('2 cups'));
      await waitFor(() => expect(box('2 cups')).not.toBeChecked());
      expect(box('100 g')).toBeChecked();

      await userEvent.click(screen.getByRole('button', { name: /mark all/i }));
      expect(mocks.setChecked).toHaveBeenLastCalledWith(
        expect.objectContaining({ targets: [{ index: 0, name: 'saffron', unit: 'cups' }] })
      );
      expect(screen.getByText('2 of 2 items ticked')).toBeInTheDocument();
    });

    it("a guest's tick is stored on its own item only", async () => {
      const guest = showGuest([cups, grams]);
      await userEvent.click(box('100 g'));
      expect(box('2 cups')).not.toBeChecked();
      expect(JSON.parse(getGuestShoppingListById(guest.id)?.items ?? '')).toEqual([
        cups,
        { ...grams, checked: true },
      ]);
    });
  });

  describe('with an unreadable item in the middle', () => {
    const BAD = { name: '', quantity: null, extra: 'kept' };
    const items = [item('saffron'), BAD, item('rosewater')];

    it('shows the other items, says one is missing, and saves ticks at stored positions', async () => {
      show(items);
      expect(screen.getByText('0 of 2 items ticked')).toBeInTheDocument();
      expect(screen.getByText('1 item in this list cannot be read.')).toBeInTheDocument();
      await userEvent.click(box('rosewater'));
      expect(mocks.setChecked).toHaveBeenLastCalledWith(
        expect.objectContaining({ targets: [{ index: 2, name: 'rosewater', unit: '' }] })
      );

      await userEvent.click(screen.getByRole('button', { name: /mark all/i }));
      expect(mocks.setChecked).toHaveBeenLastCalledWith(
        expect.objectContaining({ targets: [{ index: 0, name: 'saffron', unit: '' }] })
      );
      expect(screen.getByText('2 of 2 items ticked')).toBeInTheDocument();
    });

    it("a guest's tick and completion leave the unreadable item as it was", async () => {
      const guest = showGuest(items);
      await userEvent.click(box('rosewater'));
      await userEvent.click(screen.getByRole('button', { name: 'Complete Shopping' }));

      const saved = getGuestShoppingListById(guest.id);
      expect(saved?.status).toBe('completed');
      expect(JSON.parse(saved?.items ?? '')).toEqual([
        item('saffron'),
        BAD,
        { ...item('rosewater'), checked: true },
      ]);
    });
  });
});
