/**
 * The two cookies of a session. Edge-safe, no stored state.
 *
 * Why: Auth.js renews the session token on almost every response, and responses can
 * arrive in any order. A session must begin only with a sign-in and end with a sign-out,
 * whatever order the browser receives the rest in.
 * What: a sign-in gives the browser a random session id in its own cookie. No other
 * response sets that cookie, and a sign-out removes it. The token cookie carries the id
 * in its name, which Auth.js also uses as the encryption salt, so a token is read only
 * next to the id it was issued for. Tokens of an ended session are ignored and cannot
 * overwrite the token of a later one. No readable id means signed out.
 * Test: `src/lib/__tests__/sign-out-stays-out.test.ts`
 */
import { NextRequest } from 'next/server';

const TOKEN_COOKIE = 'authjs.session-token';
const ID_COOKIE = 'authjs.session-id';
/** Browsers accept this prefix only on a secure cookie. */
const SECURE = '__Secure-';
/** 400 days, the longest a browser keeps a cookie. The id is never renewed. */
const ID_MAX_AGE = 400 * 24 * 60 * 60;

type CookieReader = { get(name: string): { value: string } | undefined };

interface SessionId {
  prefix: typeof SECURE | '';
  id: string;
}

function readSessionId(cookies: CookieReader): SessionId | null {
  for (const prefix of [SECURE, ''] as const) {
    const id = cookies.get(`${prefix}${ID_COOKIE}`)?.value;
    if (id && /^[0-9a-f]{32}$/.test(id)) return { prefix, id };
  }
  return null;
}

/** `protocol` is the request's own; AUTH_URL wins, as it does in Auth.js. */
function newSessionId(protocol: string): SessionId {
  const url = process.env.AUTH_URL ?? process.env.NEXTAUTH_URL ?? protocol;
  return {
    prefix: url.startsWith('https') ? SECURE : '',
    id: crypto.randomUUID().replaceAll('-', ''),
  };
}

const tokenName = ({ prefix, id }: SessionId) => `${prefix}${TOKEN_COOKIE}.${id}`;

function idCookie({ prefix, id }: SessionId) {
  return {
    name: `${prefix}${ID_COOKIE}`,
    value: id,
    options: {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: prefix === SECURE,
      maxAge: ID_MAX_AGE,
    },
  } as const;
}

/** The Auth.js `cookies` option for a request with these cookies. */
export function sessionCookies(cookies: CookieReader) {
  const session = readSessionId(cookies);
  // Without an id the name matches no cookie that is ever set, so there is no session.
  return { sessionToken: { name: session ? tokenName(session) : `${TOKEN_COOKIE}.none` } };
}

/** The value of the token cookie (or its first part) in a response; undefined if untouched. */
function tokenInResponse(response: Response, session: SessionId): string | undefined {
  const name = tokenName(session);
  const values = response.headers
    .getSetCookie()
    .filter((line) => line.startsWith(`${name}=`) || line.startsWith(`${name}.`))
    .map((line) => line.slice(line.indexOf('=') + 1).split(';')[0]);
  return values.find(Boolean) ?? values[0];
}

function setIdCookie(response: Response, session: SessionId, remove = false): void {
  const { name, value, options } = idCookie(session);
  response.headers.append(
    'set-cookie',
    `${name}=${remove ? '' : value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${remove ? 0 : options.maxAge}${options.secure ? '; Secure' : ''}`
  );
}

/**
 * Why: only the sign-in and sign-out endpoints may begin and end a session.
 * What: runs an Auth.js route handler. A sign-in callback without a current session gets
 * a new id, which the response sets when the sign-in succeeds. A sign-in over a current
 * session keeps its id and does not set it again, so it cannot outlive a sign-out.
 * A successful sign-out removes the id. Every other endpoint is passed through.
 * Test: `src/lib/__tests__/sign-out-stays-out.test.ts`
 */
export async function withSessionId(
  req: NextRequest,
  handler: (req: NextRequest) => Promise<Response>
): Promise<Response> {
  const action = /^\/api\/auth\/(callback|signout)(\/|$)/.exec(req.nextUrl.pathname)?.[1];
  const current = readSessionId(req.cookies);

  if (action === 'signout' && current) {
    const response = await handler(req);
    // Auth.js removes the token only after it has checked the CSRF token.
    if (tokenInResponse(response, current) === '') setIdCookie(response, current, true);
    return response;
  }

  if (action === 'callback') {
    const name = current && tokenName(current);
    if (name && req.cookies.getAll().some((c) => c.name.startsWith(name))) return handler(req);

    const session = newSessionId(req.nextUrl.protocol);
    const request = new NextRequest(req);
    request.cookies.set(idCookie(session).name, session.id);
    const response = await handler(request);
    if (tokenInResponse(response, session)) setIdCookie(response, session);
    return response;
  }

  return handler(req);
}

/** For a sign-in that a server action completes: gives the browser a new session id. */
export function beginSession(
  jar: { set(name: string, value: string, options: object): unknown },
  protocol: string
): void {
  const { name, value, options } = idCookie(newSessionId(protocol));
  jar.set(name, value, options);
}
