/** #22: edge middleware route rules and the post-sign-in redirect guard. */
import { describe, expect, it } from 'vitest';
import { decideRoute, safeCallbackPath, signInPath } from '@/lib/auth-routes';

const ANON = { userId: null, isAdmin: false };
const USER = { userId: 'u1', isAdmin: false };
const ADMIN = { userId: 'u1', isAdmin: true };

describe('decideRoute', () => {
  it.each([
    ['/admin', ANON, 'sign-in'],
    ['/admin/crawl-monitor', USER, 'home'],
    ['/admin/crawl-monitor', ADMIN, 'allow'],
    ['/recipes/new', ANON, 'sign-in'],
    ['/recipes', ANON, 'allow'],
    // #56: health probe is public.
    ['/api/health', ANON, 'allow'],
    ['/recipes', USER, 'allow'],
    // No middleware rule covers edit pages; the real edit page
    // /recipes/<slug>/edit guards itself (redirect + ownership check).
    ['/recipes/some-slug/edit', ANON, 'allow'],
    ['/recipes/edit', ANON, 'allow'],
    ['/meals/new', ANON, 'sign-in'],
    ['/recipes/new', USER, 'allow'],
    ['/api/recipes/create', ANON, 'allow'],
    ['/recipes/some-slug', ANON, 'allow'],
    ['/meals/some-slug', ANON, 'allow'],
    ['/', ANON, 'allow'],
    ['/sign-in', ANON, 'allow'],
    ['/api/auth/callback/google', ANON, 'allow'],
    ['/privacy', ANON, 'allow'],
    ['/terms', ANON, 'allow'],
  ] as const)('%s for %o → %s', (path, session, expected) => {
    expect(decideRoute(path, session)).toBe(expected);
  });
});

describe('safeCallbackPath', () => {
  it.each([
    ['/favorites', '/favorites'],
    ['/admin?x=1', '/admin?x=1'],
    ['https://evil.example', '/'],
    ['//evil.example', '/'],
    ['/\\evil.example', '/'],
    ['/\t/evil.example', '/'],
    ['//', '/'],
    ['/sign-in?callbackUrl=/sign-in', '/'],
    [undefined, '/'],
    [['/a', '/b'], '/'],
  ] as const)('%o → %s', (input, expected) => {
    expect(safeCallbackPath(input as string | string[] | undefined)).toBe(expected);
  });
});

describe('signInPath', () => {
  it.each([
    ['/search?q=a&b=c', '/sign-in?callbackUrl=%2Fsearch%3Fq%3Da%26b%3Dc'],
    ['https://evil.example/x', '/sign-in'],
    ['/', '/sign-in'],
    [null, '/sign-in'],
  ])('%o → %s', (returnTo, expected) => {
    expect(signInPath(returnTo)).toBe(expected);
  });
});
