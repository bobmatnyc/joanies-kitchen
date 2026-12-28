/**
 * The two cookies of a session. Edge-safe, no stored state.
 *
 * Why: Auth.js renews the session token on almost every response, and responses can
 * arrive in any order. A session must begin only with a sign-in and end with a sign-out,
 * whatever order the browser receives the rest in.
 * What: starting a sign-in gives the browser a new session id. A sign-out removes the ids
 * it was sent with. No other response touches an id, and none sets an old one again.
 * The id is in the name of both cookies:
 * - `authjs.session-id.<id>` (`__Host-` on https) says that the session has not ended;
 * - `authjs.session-token.<id>` (`__Secure-` on https) holds the Auth.js token. Auth.js
 *   encrypts it with the cookie's name, so it is valid only for this id.
 * A session needs both. Two sessions never share a cookie name, so a response for one
 * cannot change another. The id begins with the time it was made, which limits its age.
 * Test: `src/lib/__tests__/sign-out-stays-out.test.ts`
 */
import type { NextRequest } from 'next/server';

const TOKEN_COOKIE = 'authjs.session-token';
const ID_COOKIE = 'authjs.session-id';
/** 8 hex digits: the time in seconds. 32 hex digits: random. */
const ID_FORMAT = /^[0-9a-f]{40}$/;
/** 400 days, the longest a browser keeps a cookie. An id is never renewed. */
const MAX_AGE = 400 * 24 * 60 * 60;
/** Auth.js accepts the answer to a started sign-in for 15 minutes. */
const SIGN_IN_AGE = 15 * 60;
/** Older ids without a token are removed. A reused id can complete a sign-in for 30 minutes. */
const GIVEN_UP_AGE = 60 * 60;
/** Clocks of two servers may differ by this many seconds. */
const CLOCK_SKEW = 60;

type CookieReader = { getAll(): { name: string; value: string }[] };

const now = () => Math.floor(Date.now() / 1000);

/** The rule by which Auth.js decides that its cookies are secure. */
function isSecure(headers: Headers): boolean {
  const url = process.env.AUTH_URL ?? process.env.NEXTAUTH_URL;
  return (url || headers.get('x-forwarded-proto') || 'https').toLowerCase().startsWith('https');
}

const tokenName = (id: string, secure: boolean) =>
  `${secure ? '__Secure-' : ''}${TOKEN_COOKIE}.${id}`;
const idName = (id: string, secure: boolean) => `${secure ? '__Host-' : ''}${ID_COOKIE}.${id}`;

function idCookie(id: string, secure: boolean, maxAge = MAX_AGE) {
  return {
    name: idName(id, secure),
    value: maxAge ? '1' : '',
    options: { httpOnly: true, sameSite: 'lax', path: '/', secure, maxAge },
  } as const;
}
type IdCookie = ReturnType<typeof idCookie>;

/** The ids the browser sent, newest first, and whether each has its token cookie. */
function readIds(cookies: CookieReader, secure: boolean) {
  const sent = cookies.getAll().filter((c) => c.value);
  const prefix = idName('', secure);
  return sent
    .filter((c) => c.name.startsWith(prefix))
    .map((c) => c.name.slice(prefix.length))
    .filter((id) => ID_FORMAT.test(id))
    .map((id) => {
      const token = tokenName(id, secure);
      return {
        id,
        age: now() - Number.parseInt(id.slice(0, 8), 16),
        // Auth.js splits a long token into `<name>.0`, `<name>.1`, ...
        hasToken: sent.some((c) => c.name === token || c.name.startsWith(`${token}.`)),
      };
    })
    .sort((a, b) => a.age - b.age);
}

const isUsable = ({ age }: { age: number }) => age >= -CLOCK_SKEW && age < MAX_AGE;

/** The Auth.js cookie options for a request: they select the session it belongs to. */
export function sessionCookies(cookies: CookieReader, headers: Headers) {
  const secure = isSecure(headers);
  const ids = readIds(cookies, secure).filter(isUsable);
  const current = ids.find((s) => s.hasToken) ?? ids[0];
  // Without an id nothing can be read, now or later: the name is used only once.
  const name = tokenName(current?.id ?? `none-${crypto.randomUUID()}`, secure);
  return { useSecureCookies: secure, cookies: { sessionToken: { name } } };
}

/**
 * Why: the id must exist before the sign-in is answered, so that a sign-out can end it.
 * What: the cookies to set when a sign-in starts. Someone who has a session keeps it, so
 * a sign-in that is given up signs nobody out. A sign-in already under way keeps its id.
 * Ids of sign-ins that can no longer complete are removed.
 * Test: `src/lib/__tests__/sign-out-stays-out.test.ts`
 */
export function startSignIn(cookies: CookieReader, headers: Headers): IdCookie[] {
  const secure = isSecure(headers);
  const ids = readIds(cookies, secure);
  if (ids.some((s) => s.hasToken && isUsable(s))) return [];

  const underWay = ids.find((s) => isUsable(s) && s.age < SIGN_IN_AGE);
  const left = ids
    .filter((s) => s.age > GIVEN_UP_AGE || !isUsable(s))
    .map((s) => idCookie(s.id, secure, 0));
  if (underWay) return left;
  const id = now().toString(16).padStart(8, '0') + crypto.randomUUID().replaceAll('-', '');
  return [...left, idCookie(id, secure)];
}

function addCookies(response: Response, cookies: IdCookie[]): Response {
  for (const { name, value, options } of cookies) {
    response.headers.append(
      'set-cookie',
      `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${options.maxAge}${options.secure ? '; Secure' : ''}`
    );
  }
  return response;
}

/**
 * True when Auth.js carried out a sign-in start or a sign-out. When it refuses or fails,
 * it sets no cookie and redirects to the sign-in page with an error, or, for a caller that
 * wants JSON, sends no Location header. The headers of that redirect cannot be changed.
 */
function isDone(response: Response, req: NextRequest): boolean {
  const location = response.headers.get('location');
  if (!location) return false;
  const { pathname, searchParams } = new URL(location, req.url);
  const isRefusal = pathname === '/sign-in' && searchParams.has('error');
  return !isRefusal || response.headers.getSetCookie().length > 0;
}

/**
 * Why: only a sign-in may begin a session and only a sign-out may end it.
 * What: runs an Auth.js route handler and adds the id cookies to its response: a new id
 * when a sign-in starts, and the removal of every id the request sent when a sign-out was
 * carried out. A refused or failed request gets the Auth.js answer unchanged. A sign-in
 * answer for a browser without an id is refused. Next passes `req` as a Proxy, which must
 * not be copied (it throws from Node 24).
 * Test: `src/lib/__tests__/sign-out-stays-out.test.ts`
 */
export async function withSessionId(
  req: NextRequest,
  handler: (req: NextRequest) => Promise<Response>
): Promise<Response> {
  const action = /^\/api\/auth\/(signin|callback|signout)(\/|$)/.exec(req.nextUrl.pathname)?.[1];

  if (action === 'callback' && !readIds(req.cookies, isSecure(req.headers)).some(isUsable)) {
    return Response.redirect(new URL('/sign-in?error=SignInNotStarted', req.url));
  }

  const response = await handler(req);
  if (req.method !== 'POST' || !isDone(response, req)) return response;
  if (action === 'signin') return addCookies(response, startSignIn(req.cookies, req.headers));
  if (action === 'signout') {
    const secure = isSecure(req.headers);
    const ids = readIds(req.cookies, secure);
    return addCookies(
      response,
      ids.map((s) => idCookie(s.id, secure, 0))
    );
  }
  return response;
}
