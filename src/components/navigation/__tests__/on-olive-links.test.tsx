/**
 * The header Sign In link and the footer legal links must be readable on olive (4.5:1).
 * The rule and palette are read from globals.css; jsdom does not apply the built stylesheet.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { DesktopNav } from '@/components/navigation/DesktopNav';
import { MobileNav } from '@/components/navigation/MobileNav';

vi.mock('next/link', () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock('next/navigation', () => ({ usePathname: () => '/' }));
vi.mock('next-auth/react', () => ({ signOut: vi.fn() }));
vi.mock('@/lib/use-session-user', () => ({
  useSessionUser: () => ({ isLoaded: true, user: null }),
}));

const read = (file: string) => readFileSync(path.resolve(process.cwd(), 'src/app', file), 'utf8');
const css = read('globals.css');

function luminance(name: string): number {
  const hex = css.match(new RegExp(`--jk-${name}: #([0-9a-f]{6})`))?.[1];
  if (!hex) throw new Error(`no palette colour ${name}`);
  const [r, g, b] = [0, 2, 4]
    .map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
}

describe('links on olive', () => {
  it.each(['.on-olive a', '.on-olive a:hover', '.on-olive a:visited', '.on-olive a:focus-visible'])(
    '%s uses a palette colour with at least 4.5:1 on olive',
    (selector) => {
      const rule = css.split('}').find((block) =>
        block
          .split('{')[0]
          .split(/,|\*\//)
          .some((part) => part.trim() === selector)
      );
      const colour = rule?.match(/var\(--jk-(\w+)\)/)?.[1];
      expect(colour).toBeDefined();
      expect(contrast(colour as string, 'olive')).toBeGreaterThanOrEqual(4.5);
    }
  );

  it('the desktop Sign In link is inside .on-olive', () => {
    render(<DesktopNav />);
    expect(screen.getByRole('link', { name: 'Sign In' }).closest('.on-olive')).not.toBeNull();
  });

  it('the menu Sign In link is inside .on-olive', () => {
    render(<MobileNav />);
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation menu' }));
    expect(screen.getByRole('link', { name: 'Sign In' }).closest('.on-olive')).not.toBeNull();
  });

  it('the footer legal links are inside .on-olive', () => {
    // The root layout renders <html>, so its source is checked instead of a render.
    expect(read('layout.tsx')).toMatch(/aria-label="Legal"\s+className="on-olive /);
  });
});
