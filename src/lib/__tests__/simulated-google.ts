/**
 * SIMULATED GOOGLE and a browser for tests that sign in through the real Auth.js
 * route handlers. `fetch` is replaced by `simulatedGoogleFetch`, so no request
 * leaves the process: the fake discovery and token endpoints return an ID token
 * for whichever fixture identity the test signs in as.
 */
import { generateKeyPairSync, sign } from 'node:crypto';
import { NextRequest } from 'next/server';
import { expect } from 'vitest';
import { GET, POST } from '@/app/api/auth/[...nextauth]/route';

export const ORIGIN = 'http://localhost:3002';
export const CLIENT_ID = 'simulated-client';

export interface Identity {
  sub: string;
  email: string;
  email_verified?: unknown;
  name?: string;
  [claim: string]: unknown;
}
export const ANA: Identity = {
  sub: 'google-ana',
  email: 'ana@example.test',
  email_verified: true,
  name: 'Ana Test',
  picture: 'https://example.test/ana.png',
};

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const identities = new Map<string, Identity>();

function simulatedIdToken(identity: Identity): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const body = `${encode({ alg: 'RS256', kid: 'k1' })}.${encode({
    iss: 'https://accounts.google.com',
    aud: CLIENT_ID,
    iat: now,
    exp: now + 600,
    ...identity,
  })}`;
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url')}`;
}

export async function simulatedGoogleFetch(input: RequestInfo | URL, init?: RequestInit) {
  const url = input instanceof Request ? input.url : String(input);
  if (url.endsWith('/.well-known/openid-configuration')) {
    return Response.json({
      issuer: 'https://accounts.google.com',
      authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
      token_endpoint: 'https://oauth2.googleapis.com/token',
      userinfo_endpoint: 'https://openidconnect.googleapis.com/v1/userinfo',
      jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
      code_challenge_methods_supported: ['S256'],
    });
  }
  if (url === 'https://www.googleapis.com/oauth2/v3/certs') {
    return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }] });
  }
  if (url === 'https://oauth2.googleapis.com/token') {
    const code = new URLSearchParams(String(init?.body)).get('code') ?? '';
    const identity = identities.get(code);
    if (!identity) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    return Response.json({
      access_token: 'simulated-access',
      token_type: 'Bearer',
      expires_in: 600,
      scope: 'openid email profile',
      id_token: simulatedIdToken(identity),
    });
  }
  throw new Error(`Unexpected request in the Google simulation: ${url}`);
}

/**
 * A request as Next gives it to a route handler: a Proxy (`proxyNextRequest` in
 * next/dist/server/route-modules/app-route/module.js), not a plain NextRequest.
 */
export function asRouteRequest(request: NextRequest): NextRequest {
  return new Proxy(request, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** Runs the real /api/auth handler for this request. */
export const callRoute = (request: NextRequest): Promise<Response> =>
  (request.method === 'POST' ? POST : GET)(asRouteRequest(request));

/** A browser: keeps cookies between requests to the real /api/auth handlers. */
export class Browser {
  private cookies = new Map<string, { value: string; expires: number }>();

  constructor(readonly origin = ORIGIN) {}

  /** The request this browser sends now, with the cookies it holds now. */
  build(path: string, init: { method?: string; headers?: HeadersInit; body?: string } = {}) {
    const headers = new Headers(init.headers);
    const url = new URL(path, this.origin);
    headers.set('host', url.host);
    headers.set('x-forwarded-proto', url.protocol.replace(':', ''));
    headers.set(
      'cookie',
      this.cookieNames()
        .map((k) => `${k}=${this.cookies.get(k)?.value}`)
        .join('; ')
    );
    return new NextRequest(url, { ...init, headers });
  }

  /** Names of the cookies that have not expired. */
  cookieNames(): string[] {
    return [...this.cookies].filter(([, c]) => c.expires > Date.now()).map(([name]) => name);
  }

  /** Deletes the cookies whose name matches. */
  drop(name: RegExp): void {
    for (const key of [...this.cookies.keys()]) if (name.test(key)) this.cookies.delete(key);
  }

  /** Gives `other` the values of these cookies, without their expiry dates. */
  copyTo(other: Browser): void {
    for (const name of this.cookieNames()) {
      const value = this.cookies.get(name)?.value ?? '';
      other.cookies.set(name, { value, expires: Infinity });
    }
  }

  /** What a browser does when a response arrives, however late that is. */
  receive(response: Response): void {
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const at = pair.indexOf('=');
      const [name, value] = [pair.slice(0, at), pair.slice(at + 1)];
      // As a browser does: such a name needs these attributes, or the cookie is refused.
      if (/^__(Secure|Host)-/.test(name) && !/; secure/i.test(line)) continue;
      if (name.startsWith('__Host-') && !/; path=\/(;|$)/i.test(line)) continue;
      const maxAge = /max-age=(-?\d+)/i.exec(line)?.[1];
      const until = /expires=([^;]+)/i.exec(line)?.[1];
      const expires = maxAge
        ? Date.now() + Number(maxAge) * 1000
        : until
          ? Date.parse(until)
          : Infinity;
      if (value === '' || expires <= Date.now()) this.cookies.delete(name);
      else this.cookies.set(name, { value, expires });
    }
  }

  async request(path: string, form?: Record<string, unknown>) {
    const response = await callRoute(
      this.build(path, {
        method: form ? 'POST' : 'GET',
        headers: { 'content-type': 'application/json' },
        body: form && JSON.stringify(form),
      })
    );
    this.receive(response);
    return response;
  }

  async csrf(): Promise<string> {
    return (await (await this.request('/api/auth/csrf')).json()).csrfToken;
  }

  /** Starts a sign-in; returns the callback path that Google sends the browser to. */
  async startSignIn(identity: Identity, callbackUrl = '/'): Promise<string> {
    const code = `code-${identities.size}`;
    identities.set(code, identity);
    const start = await this.request('/api/auth/signin/google', {
      csrfToken: await this.csrf(),
      callbackUrl,
    });
    const google = new URL(start.headers.get('location') ?? '');
    expect(google.origin).toBe('https://accounts.google.com');
    const query = new URLSearchParams({ code });
    const returned = google.searchParams.get('state');
    if (returned) query.set('state', returned);
    return `/api/auth/callback/google?${query}`;
  }

  /** Runs the whole simulated Google sign-in; returns where the browser ends up. */
  async signIn(identity: Identity, callbackUrl = '/'): Promise<string> {
    const end = await this.request(await this.startSignIn(identity, callbackUrl));
    return (end.headers.get('location') ?? '').replace(this.origin, '');
  }

  async signOut() {
    return this.request('/api/auth/signout', { csrfToken: await this.csrf() });
  }

  async session() {
    return (await this.request('/api/auth/session')).json();
  }
}
