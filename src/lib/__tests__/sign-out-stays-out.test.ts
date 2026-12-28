// @vitest-environment node
/**
 * A completed sign-out stays complete, whatever arrives afterwards.
 *
 * Real: the middleware, the Auth.js route handlers, `auth()`, the callbacks, the
 * adapter and `getSessionUserId`, on in-process Postgres (PGlite). Simulated:
 * Google, the browser's cookie jar, and `next/headers`, which reads the request
 * the test is serving. A response is computed at one time and received later.
 */
import type { PGlite } from '@electric-sql/pglite';
import type { NextRequest } from 'next/server';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  // Auth.js may copy the secret when a module that configures it is imported.
  process.env.AUTH_SECRET = 'simulated-secret';
  return {
    db: undefined as unknown,
    request: undefined as NextRequest | undefined,
    written: [] as { name: string; value: string; maxAge?: number }[],
  };
});

vi.mock('@/lib/db', () => ({
  get db() {
    return state.db;
  },
}));
vi.mock('next/headers', () => ({
  headers: async () => state.request?.headers,
  // As in a server action: a cookie that was set is read back, and `headers()` is unchanged.
  cookies: async () => ({
    get: (name: string) =>
      state.written.findLast((c) => c.name === name) ?? state.request?.cookies.get(name),
    getAll: () => {
      const all = new Map(state.request?.cookies.getAll().map((c) => [c.name, c]));
      for (const cookie of state.written) all.set(cookie.name, cookie);
      return [...all.values()];
    },
    set: (name: string, value: string, options?: { maxAge?: number }) =>
      state.written.push({ name, value, maxAge: options?.maxAge }),
  }),
}));

import { createVisibilityDb } from '@/app/actions/__tests__/recipe-visibility-db';
import { signIn } from '@/auth';
import { accounts, users } from '@/lib/db/auth-schema';
import * as schema from '@/lib/db/schema';
import { userProfiles } from '@/lib/db/user-discovery-schema';
import { LOCAL_STAGING_PROVIDER_ID } from '@/lib/local-staging-auth';
import { getSessionUserId } from '@/lib/session-user';
import { suspendUser } from '@/lib/suspension';
import middleware from '@/middleware';
import { ANA, Browser, CLIENT_ID, callRoute, simulatedGoogleFetch } from './simulated-google';

const BO = { ...ANA, sub: 'google-bo', email: 'bo@example.test', name: 'Bo Test' };
const DAY = 24 * 60 * 60 * 1000;
const TOKEN = /^(__Secure-)?authjs\.session-token/;
let client: PGlite;

/** Runs `fn` as server code of this request: a page, a server action or a route handler. */
async function serve<T>(request: NextRequest, fn: () => Promise<T>): Promise<T> {
  state.request = request;
  state.written = [];
  try {
    return await fn();
  } finally {
    state.request = undefined;
  }
}

/** The middleware's answer; the request also reads the session, as the pages and actions do. */
async function answer(request: NextRequest) {
  const response = (await middleware(request, {} as never)) as Response;
  const userId = await serve(request, getSessionUserId);
  return { response, userId };
}

/** Who the server accepts this browser as, asked in all three ways. */
async function acceptedAs(browser: Browser) {
  const { response, userId } = await answer(browser.build('/recipes/new'));
  return {
    page: response.headers.get('location')?.includes('/sign-in') ? 'sign-in' : 'open',
    userId,
    email: (await browser.session())?.user?.email ?? null,
  };
}
const SIGNED_OUT = { page: 'sign-in', userId: null, email: null };

/** Every kind of request that can still be in flight; each returns its finished response. */
const IN_FLIGHT: Record<string, (browser: Browser) => Promise<Response>> = {
  'a page load': async (b) =>
    (await answer(b.build('/recipes/new', { headers: { accept: 'text/html' } }))).response,
  'an RSC navigation': async (b) =>
    (await answer(b.build('/recipes/new?_rsc=1', { headers: { rsc: '1' } }))).response,
  'a server action': async (b) =>
    (
      await answer(
        b.build('/recipes/soup', { method: 'POST', headers: { 'next-action': 'a1' }, body: '[]' })
      )
    ).response,
  'a route handler': async (b) => (await answer(b.build('/api/recipes'))).response,
  'GET /api/auth/session': async (b) => {
    return callRoute(b.build('/api/auth/session'));
  },
  'POST /api/auth/session': async (b) => {
    const csrfToken = await b.csrf();
    return callRoute(
      b.build('/api/auth/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ csrfToken, data: {} }),
      })
    );
  },
};

const sets = (response: Response) =>
  response.headers.getSetCookie().filter((line) => /^[^=]+=[^;]/.test(line));

async function signedInBrowser(identity = ANA, origin?: string) {
  const browser = new Browser(origin);
  expect(await browser.signIn(identity)).toBe('/');
  expect(await acceptedAs(browser)).toMatchObject({ page: 'open', email: identity.email });
  return browser;
}

beforeAll(async () => {
  const built = await createVisibilityDb(
    [schema.recipes, userProfiles, users, accounts],
    { ...schema, userProfiles, users, accounts },
    { constraints: true }
  );
  client = built.client;
  await client.exec(
    'ALTER TABLE accounts ADD PRIMARY KEY (provider, provider_account_id); ALTER TABLE accounts ADD FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;'
  );
  state.db = built.db;
});

beforeEach(async () => {
  vi.stubEnv('AUTH_SECRET', 'simulated-secret');
  vi.stubEnv('AUTH_GOOGLE_ID', CLIENT_ID);
  vi.stubEnv('AUTH_GOOGLE_SECRET', 'simulated-google-secret');
  vi.stubEnv('AUTH_URL', undefined);
  vi.stubEnv('AUTH_TRUST_HOST', 'true');
  vi.stubEnv('AUTH_ADMIN_EMAILS', '');
  vi.stubEnv('AUTH_OPEN_REGISTRATION', '1');
  vi.stubGlobal('fetch', vi.fn(simulatedGoogleFetch));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await client.exec('DELETE FROM user_suspensions; DELETE FROM accounts; DELETE FROM users;');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(Object.entries(IN_FLIGHT))('%s answered before, received after', (_kind, send) => {
  it('a sign-out: the browser stays signed out', async () => {
    const browser = await signedInBrowser();
    const late = await send(browser);
    // The control: this response does renew the session of a signed-in browser.
    expect(sets(late).some((line) => TOKEN.test(line))).toBe(true);

    await browser.signOut();
    expect(await acceptedAs(browser)).toEqual(SIGNED_OUT);
    browser.receive(late);
    expect(await acceptedAs(browser)).toEqual(SIGNED_OUT);
    // It carries no cookie that can start a session.
    expect(sets(late).filter((line) => line.includes('session-id'))).toEqual([]);
  });

  it.each([
    ['a second account', BO],
    ['the same account', ANA],
  ])('a sign-out and a sign-in with %s: the new session stays', async (_who, next) => {
    const browser = await signedInBrowser();
    const late = await send(browser);
    await browser.signOut();
    expect(await browser.signIn(next)).toBe('/');
    const before = await acceptedAs(browser);
    browser.receive(late);
    expect(await acceptedAs(browser)).toEqual(before);
    expect(before).toMatchObject({ page: 'open', email: next.email });
    // The new session ends as completely as the first one.
    const later = await send(browser);
    await browser.signOut();
    browser.receive(later);
    expect(await acceptedAs(browser)).toEqual(SIGNED_OUT);
  });
});

describe('a completed sign-out', () => {
  it('holds over https, with the cookie names of a secure site', async () => {
    const browser = await signedInBrowser(ANA, 'https://kitchen.example.test');
    expect(browser.cookieNames().filter((n) => n.includes('session'))).toSatisfy(
      (names: string[]) => names.every((name) => /^__(Secure|Host)-/.test(name))
    );
    const late = (await answer(browser.build('/recipes/new'))).response;
    expect(sets(late).filter((l) => TOKEN.test(l) && !/; Secure/i.test(l))).toEqual([]);
    await browser.signOut();
    browser.receive(late);
    expect(await acceptedAs(browser)).toEqual(SIGNED_OUT);
  });

  it('holds when a sign-in over the old session is still in flight', async () => {
    const browser = await signedInBrowser();
    const held: Response[] = [];
    const receive = vi.spyOn(browser, 'receive').mockImplementation(function (this: Browser, r) {
      // Hold back only the answer that completes the second sign-in.
      if (sets(r).some((line) => TOKEN.test(line))) held.push(r);
      else Browser.prototype.receive.call(browser, r);
    });
    await browser.signIn(ANA);
    receive.mockRestore();
    expect(held).toHaveLength(1);
    await browser.signOut();
    browser.receive(held[0]);
    expect(await acceptedAs(browser)).toEqual(SIGNED_OUT);
  });

  it('leaves the other devices of the user signed in', async () => {
    const [phone, laptop] = [await signedInBrowser(), await signedInBrowser()];
    await phone.signOut();
    expect(await acceptedAs(phone)).toEqual(SIGNED_OUT);
    expect(await acceptedAs(laptop)).toMatchObject({ page: 'open', email: ANA.email });
  });

  it('is not caused by a sign-out request without the CSRF token', async () => {
    const browser = await signedInBrowser();
    await browser.request('/api/auth/signout', { csrfToken: 'wrong' });
    expect(await acceptedAs(browser)).toMatchObject({ page: 'open', email: ANA.email });
  });
});

/** Runs `fn`, and holds back the response that carries the session token. */
async function holdingToken(browser: Browser, fn: () => Promise<unknown>): Promise<Response> {
  const held: Response[] = [];
  const receive = vi.spyOn(browser, 'receive').mockImplementation((response) => {
    if (sets(response).some((line) => TOKEN.test(line))) held.push(response);
    else Browser.prototype.receive.call(browser, response);
  });
  await fn();
  receive.mockRestore();
  expect(held).toHaveLength(1);
  return held[0];
}

/** Runs `signIn` as the sign-in page's server action; the browser gets its cookies. */
async function signInAction(browser: Browser, provider: string) {
  await serve(browser.build('/sign-in', { method: 'POST', body: '' }), async () => {
    await signIn(provider, { redirect: false, redirectTo: '/' }).catch(() => undefined);
    const headers = new Headers();
    for (const { name, value } of state.written) headers.append('set-cookie', `${name}=${value}`);
    browser.receive(new Response(null, { headers }));
  });
}

describe('which responses begin and end a session', () => {
  const SITE = 'https://kitchen.example.test';

  it('completes a sign-in behind AUTH_URL, with the request as Next passes it', async () => {
    vi.stubEnv('AUTH_URL', SITE);
    const browser = await signedInBrowser(ANA, SITE);
    await browser.signOut();
    expect(await acceptedAs(browser)).toEqual(SIGNED_OUT);
  });

  it('refuses on https the cookies that http allows', async () => {
    const [http, https] = [await signedInBrowser(BO), new Browser(SITE)];
    http.copyTo(https);
    expect(await acceptedAs(https)).toEqual(SIGNED_OUT);
  });

  it('ends the session also when the token cookie is already gone', async () => {
    const browser = await signedInBrowser();
    const late = (await answer(browser.build('/recipes/new'))).response;
    browser.drop(TOKEN);
    await browser.signOut();
    browser.receive(late);
    expect(await acceptedAs(browser)).toEqual(SIGNED_OUT);
  });

  it('keeps the session when that sign-out has no CSRF token', async () => {
    const browser = await signedInBrowser();
    const late = (await answer(browser.build('/recipes/new'))).response;
    browser.drop(TOKEN);
    for (const headers of [{}, { 'x-auth-return-redirect': '1' }] as HeadersInit[]) {
      const init = { method: 'POST', headers, body: '' };
      browser.receive(await callRoute(browser.build('/api/auth/signout', init)));
    }
    browser.receive(late);
    expect(await acceptedAs(browser)).toMatchObject({ page: 'open', email: ANA.email });
  });

  it('does not end a later session with a second sign-out of the first', async () => {
    const browser = await signedInBrowser();
    const csrfToken = await browser.csrf();
    const signOut = () =>
      callRoute(
        browser.build('/api/auth/signout', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-auth-return-redirect': '1' },
          body: JSON.stringify({ csrfToken, callbackUrl: '/' }),
        })
      );
    const [first, second] = [await signOut(), await signOut()];
    browser.receive(first);
    expect(await acceptedAs(browser)).toEqual(SIGNED_OUT);
    await browser.signIn(BO);
    browser.receive(second);
    expect(await acceptedAs(browser)).toMatchObject({ page: 'open', email: BO.email });
  });

  it.each([
    ['the same account', ANA],
    ['a second account', BO],
  ])('ignores a sign-in answered before a sign-in and sign-out with %s', async (_who, other) => {
    const browser = new Browser();
    const late = await holdingToken(browser, () => browser.signIn(ANA));
    await browser.signIn(other);
    expect((await acceptedAs(browser)).email).toBe(other.email);
    await browser.signOut();
    browser.receive(late);
    expect(await acceptedAs(browser)).toEqual(SIGNED_OUT);
    expect(await browser.signIn(ANA)).toBe('/');
    expect((await acceptedAs(browser)).email).toBe(ANA.email);
  });

  it('is not signed out by a sign-in that is started and given up', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const browser = new Browser();
    const csrfToken = await browser.csrf();
    const start = () =>
      callRoute(
        browser.build('/api/auth/signin/google', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ csrfToken, callbackUrl: '/' }),
        })
      );
    const before = await start(); // sent before the sign-in, received after it
    await browser.signIn(ANA);
    browser.receive(before);
    expect((await acceptedAs(browser)).email).toBe(ANA.email);
    // Later than a started sign-in lasts, so only the session itself protects its id.
    vi.setSystemTime(Date.now() + 20 * 60_000);
    browser.receive(await start());
    await signInAction(browser, 'google');
    expect((await acceptedAs(browser)).email).toBe(ANA.email);
    await browser.signOut();
    expect(await acceptedAs(browser)).toEqual(SIGNED_OUT);
  });

  const idsOf = (browser: Browser) =>
    browser.cookieNames().filter((name) => name.includes('session-id'));

  it('removes the ids of sign-ins that were given up long ago', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const browser = new Browser();
    for (let i = 0; i < 12; i++) {
      await signInAction(browser, 'google');
      // Made 0, 20, 40 and 60 minutes ago.
      expect(idsOf(browser).length).toBeLessThanOrEqual(4);
      vi.setSystemTime(Date.now() + 20 * 60_000);
    }
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await signInAction(browser, 'google');
    expect(idsOf(browser)).toHaveLength(1);
    expect(await browser.signIn(ANA)).toBe('/');
    expect((await acceptedAs(browser)).email).toBe(ANA.email);
  });

  it('keeps the id of a restarted sign-in when another tab starts one later', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const browser = new Browser();
    const begin = Date.now();
    const minute = (n: number) => vi.setSystemTime(begin + n * 60_000);
    await browser.startSignIn(ANA);
    minute(14);
    const callback = await browser.startSignIn(ANA);
    minute(16);
    const csrfToken = await browser.csrf();
    const slow = await callRoute(
      browser.build('/api/auth/signin/google', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ csrfToken, callbackUrl: '/' }),
      })
    );
    minute(17);
    await browser.request(callback);
    expect((await acceptedAs(browser)).email).toBe(ANA.email);
    browser.receive(slow);
    expect((await acceptedAs(browser)).email).toBe(ANA.email);
  });

  it.each([
    ['a redirect, without a CSRF token', {}, {}],
    ['a redirect, with a wrong CSRF token', {}, { csrfToken: 'wrong' }],
    ['JSON, without a CSRF token', { 'x-auth-return-redirect': '1' }, {}],
    ['JSON, with a wrong CSRF token', { 'x-auth-return-redirect': '1' }, { csrfToken: 'wrong' }],
  ])('passes on a refused start and sets no id: %s', async (_label, headers, form) => {
    const browser = new Browser();
    await browser.csrf();
    const response = await callRoute(
      browser.build('/api/auth/signin/google', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(form),
      })
    );
    const isJson = 'x-auth-return-redirect' in headers;
    expect(response.status).toBe(isJson ? 200 : 302);
    const to = isJson ? (await response.json()).url : response.headers.get('location');
    expect(to).toBe(`${browser.origin}/sign-in?error=MissingCSRF`);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it.each([[{}], [{ 'x-auth-return-redirect': '1' }]])(
    'passes on a start that failed at Google and sets no id: %o',
    async (headers) => {
      const browser = new Browser();
      const csrfToken = await browser.csrf();
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('unreachable')));
      const response = await callRoute(
        browser.build('/api/auth/signin/google', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers } as HeadersInit,
          body: JSON.stringify({ csrfToken, callbackUrl: '/' }),
        })
      );
      const to = response.headers.get('location') ?? (await response.json()).url;
      expect(to).toContain('/sign-in?error=');
      expect(response.headers.getSetCookie()).toEqual([]);
    }
  );

  it('keeps the session when a local-staging sign-in fails', async () => {
    vi.stubEnv('LOCAL_STAGING_AUTH_BYPASS', '1');
    vi.stubEnv('LOCAL_STAGING_AUTH_EMAIL', 'nobody@example.test');
    const browser = await signedInBrowser();
    await signInAction(browser, LOCAL_STAGING_PROVIDER_ID);
    expect((await acceptedAs(browser)).email).toBe(ANA.email);
  });

  it('refuses a callback when no sign-in was started here', async () => {
    const browser = new Browser();
    vi.spyOn(browser, 'receive').mockImplementation((response) => {
      Browser.prototype.receive.call(browser, response);
      browser.drop(/session-id/);
    });
    expect(await browser.signIn(ANA)).toContain('/sign-in?error=');
    expect(browser.cookieNames().filter((name) => TOKEN.test(name))).toEqual([]);
    expect(await acceptedAs(browser)).toEqual(SIGNED_OUT);
  });

  it('ends a session 400 days after sign-in also when a client keeps its cookies', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const start = Date.now();
    const [browser, copy] = [await signedInBrowser(), new Browser()];
    browser.copyTo(copy);
    for (let day = 5; day <= 400; day += 5) {
      vi.setSystemTime(start + day * DAY - 60_000);
      copy.receive((await answer(copy.build('/recipes/new'))).response);
    }
    expect((await acceptedAs(copy)).email).toBe(ANA.email);
    vi.setSystemTime(start + 400 * DAY + 60_000);
    expect(await acceptedAs(copy)).toEqual(SIGNED_OUT);
  });
});

describe('how long a session lasts', () => {
  /** A page visit: the middleware renews the session. */
  const visit = async (browser: Browser) =>
    browser.receive((await answer(browser.build('/recipes/new'))).response);

  it('goes on with a visit every six days, and ends after seven days without one', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const browser = await signedInBrowser();
    for (let day = 6; day <= 60; day += 6) {
      vi.setSystemTime(Date.now() + 6 * DAY);
      expect((await acceptedAs(browser)).email).toBe(ANA.email);
      await visit(browser);
    }
    vi.setSystemTime(Date.now() + 7 * DAY + 60_000);
    expect(await acceptedAs(browser)).toEqual(SIGNED_OUT);
    expect(await browser.signIn(ANA)).toBe('/');
    expect((await acceptedAs(browser)).email).toBe(ANA.email);
  });

  it('asks for a new sign-in after 400 days, also of a daily visitor', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const start = Date.now();
    const browser = await signedInBrowser();
    for (let day = 5; day <= 395; day += 5) {
      vi.setSystemTime(start + day * DAY);
      await visit(browser);
    }
    expect((await acceptedAs(browser)).email).toBe(ANA.email);
    vi.setSystemTime(start + 400 * DAY + 60_000);
    expect(await acceptedAs(browser)).toEqual(SIGNED_OUT);
  });
});

describe('the rest of the session rules', () => {
  it.each([
    ['missing', null],
    ['malformed', 'x'],
    [
      'another session',
      Math.floor(Date.now() / 1000)
        .toString(16)
        .padEnd(40, '0'),
    ],
  ])('counts as signed out when the session id is %s', async (_label, value) => {
    const browser = await signedInBrowser();
    browser.drop(/session-id/);
    if (value) {
      const headers = { 'set-cookie': `authjs.session-id.${value}=1; Path=/` };
      browser.receive(new Response(null, { headers }));
    }
    expect(await acceptedAs(browser)).toEqual(SIGNED_OUT);
  });

  it('ends the session of a suspended user, and a late response does not bring it back', async () => {
    await client.exec(
      "INSERT INTO users (id, email, is_admin) VALUES ('user_admin', 'boss@example.test', true)"
    );
    const browser = await signedInBrowser();
    const late = (await answer(browser.build('/recipes/new'))).response;
    const { userId } = await acceptedAs(browser);
    await suspendUser({ actorId: 'user_admin', userId: userId ?? '', reason: 'Spam' });
    browser.receive(late);
    expect((await acceptedAs(browser)).userId).toBeNull();
    expect(await browser.signIn(ANA)).toBe('/sign-in?error=AccountSuspended');
  });

  it('ends the session of a deleted account at the next re-read', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const browser = await signedInBrowser();
    await client.exec('UPDATE users SET deletion_requested_at = now()');
    vi.setSystemTime(Date.now() + 6 * 60_000);
    expect(await browser.session()).toBeNull();
    expect(await acceptedAs(browser)).toEqual(SIGNED_OUT);
  });

  it('gives and takes admin pages with the next session refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const browser = await signedInBrowser();
    const admin = async () => (await answer(browser.build('/admin'))).response.status;
    for (const [flag, status] of [
      [true, 200],
      [false, 307],
    ] as const) {
      await client.exec(`UPDATE users SET is_admin = ${flag}`);
      vi.setSystemTime(Date.now() + 6 * 60_000);
      await browser.session();
      expect(await admin()).toBe(status);
    }
  });

  it('signs in through the local-staging server action', async () => {
    vi.stubEnv('LOCAL_STAGING_AUTH_BYPASS', '1');
    vi.stubEnv('LOCAL_STAGING_AUTH_EMAIL', 'staging@example.test');
    await client.exec("INSERT INTO users (id, email) VALUES ('user_s', 'staging@example.test')");
    const browser = new Browser();
    await signInAction(browser, LOCAL_STAGING_PROVIDER_ID);
    expect(await acceptedAs(browser)).toMatchObject({ page: 'open', userId: 'user_s' });
  });
});
