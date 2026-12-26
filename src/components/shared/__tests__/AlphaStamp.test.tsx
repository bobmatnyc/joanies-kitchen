import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BETA_LAUNCH_DATE } from '@/config/beta';
import { AlphaStamp } from '../AlphaStamp';

// #62: AlphaStamp must show the G16 beta date.
describe('AlphaStamp', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('renders the G16 beta launch date in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(BETA_LAUNCH_DATE).toBe('2027-02-01');
    render(<AlphaStamp />);
    expect(screen.getByText('BETA LAUNCH 2/1/27')).toBeTruthy();
  });

  it('is one bar in page flow that assistive technology reads once', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { container } = render(<AlphaStamp />);
    expect(container).toHaveTextContent(/^ALPHA - BETA LAUNCH 2\/1\/27$/);
    expect(container.querySelector('[aria-hidden], [aria-label]')).toBeNull();
    // Out-of-flow positioning is what let the old stamp cover the menu; `hidden` hid it on phones.
    for (const el of container.querySelectorAll('*')) {
      for (const cls of ['fixed', 'absolute', 'sticky', 'hidden']) {
        expect(el).not.toHaveClass(cls);
      }
    }
  });
});
