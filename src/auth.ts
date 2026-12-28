import { cookies, headers } from 'next/headers';
import NextAuth from 'next-auth';
import { authConfig } from '@/auth.config';
import { buildAuthAdapter } from '@/lib/auth-adapter';
import { authorizeSignIn, refreshAdminClaim } from '@/lib/auth-callbacks';
import { LOCAL_STAGING_PROVIDER_ID } from '@/lib/local-staging-auth';
import {
  authorizeLocalStagingSignIn,
  buildAuthProviders,
  gateLocalStagingToken,
} from '@/lib/local-staging-auth-provider';
import { beginSession, sessionCookies } from '@/lib/session-cookies';

/**
 * Node-side Auth.js instance — #22.
 *
 * Why: sign-in must check the database (existing users) and the JWT
 * must carry a fresh `users.is_admin`; neither can run in edge middleware.
 * What: extends the edge-safe `authConfig` with the database adapter (users
 * and accounts only — sessions are JWTs) and the DB-backed `signIn` and
 * `jwt` callbacks. Exports the route `handlers`, `auth` and `signIn`. Sign-out
 * is only the `/api/auth/signout` endpoint, which also ends the session id
 * (`@/lib/session-cookies`). Application code should call `@/lib/session-user` or
 * `@/lib/admin`, not this module directly.
 * The config is a function so the adapter (and the lazy `db`) is built per
 * request, not at import, which keeps `next build` free of DATABASE_URL.
 * Test: `src/lib/__tests__/sign-out-stays-out.test.ts`,
 * `src/lib/__tests__/open-registration.test.ts`
 */
const nextAuth = NextAuth(async (req) => ({
  ...authConfig,
  // Server components and actions pass no request.
  cookies: sessionCookies(req?.cookies ?? (await cookies())),
  // #60 D5f: Google only unless the local-staging bypass predicate holds.
  providers: buildAuthProviders(),
  adapter: buildAuthAdapter(),
  callbacks: {
    ...authConfig.callbacks,
    // #60 D5f: the bypass provider has its own gate; every other login is unchanged.
    signIn: (params) =>
      params.account?.provider === LOCAL_STAGING_PROVIDER_ID
        ? authorizeLocalStagingSignIn(params)
        : authorizeSignIn(params),
    jwt: (params) => {
      // #60 D5f: mark bypass-minted tokens; a marked token ends its session
      // whenever the bypass is inactive (e.g. production with a shared secret).
      const token = gateLocalStagingToken(params);
      if (!token) return null;
      // The adapter returns the stored users row, whose `image` can be null for a
      // pre-seeded user; take the picture Google just sent (default scopes) instead.
      if (params.profile?.picture) token.picture = params.profile.picture;
      return refreshAdminClaim({ ...params, token });
    },
  },
}));

export const { handlers, auth } = nextAuth;

/** Starts a Google sign-in, or completes a local-staging one (#60 D5f). */
export async function signIn(
  provider: string,
  options: { redirectTo: string; redirect?: boolean }
): Promise<void> {
  if (provider === LOCAL_STAGING_PROVIDER_ID) {
    // This provider has no callback request that could begin the session.
    beginSession(await cookies(), (await headers()).get('x-forwarded-proto') ?? 'https');
  }
  await nextAuth.signIn(provider, options);
}
