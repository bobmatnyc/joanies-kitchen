'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ComponentProps, MouseEvent } from 'react';
import { signInPath } from '@/lib/auth-routes';

/** `/sign-in` with a way back to the page the browser shows now. For event handlers only. */
export function signInPathFromHere(): string {
  const { pathname, search, hash } = window.location;
  return signInPath(`${pathname}${search}${hash}`);
}

/**
 * Why: #22 — a new user must see the Terms and Privacy notice before the first
 * sign-in, so in-page controls open `/sign-in` and never start Google directly.
 * What: a link to `/sign-in` that returns to the current page. The query and
 * hash are unknown while rendering, so a plain click adds them.
 * Test: `src/components/auth/__tests__/RequireAuth.test.tsx`
 */
export function SignInLink(props: Omit<ComponentProps<typeof Link>, 'href' | 'onClick'>) {
  const pathname = usePathname();

  function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    const { search, hash } = window.location;
    const newTab = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
    if (newTab || (!search && !hash)) return;
    event.preventDefault();
    window.location.assign(signInPathFromHere());
  }

  return <Link {...props} href={signInPath(pathname)} onClick={handleClick} />;
}
