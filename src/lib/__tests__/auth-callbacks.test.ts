/**
 * #22: the Auth.js signIn gate and the JWT admin refresh fail closed.
 * Every deny case here passes only while its guard in auth-callbacks.ts exists.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findSignInUser: vi.fn(),
  getUserAdminFlag: vi.fn(),
  grantUserAdmin: vi.fn(),
  isSignInSuspended: vi.fn(),
  isUserSuspended: vi.fn(),
}));

vi.mock('@/lib/suspension/check', () => ({
  isSignInSuspended: mocks.isSignInSuspended,
  isUserSuspended: mocks.isUserSuspended,
}));

vi.mock('@/lib/auth-users', async () => ({
  normalizeEmail: (e: string | null | undefined) => e?.trim().toLowerCase() || null,
  // #103: pending deletion is covered against PGlite in account-deletion.test.ts.
  findSignInUser: mocks.findSignInUser,
  getUserAdminFlag: mocks.getUserAdminFlag,
  grantUserAdmin: mocks.grantUserAdmin,
  getUserSessionState: async (id: string) => {
    const flag = await mocks.getUserAdminFlag(id);
    return flag === null ? null : { isAdmin: flag === true, deletionPending: false };
  },
}));

import { ADMIN_CLAIM_TTL_MS, authorizeSignIn, refreshAdminClaim } from '@/lib/auth-callbacks';

const GOOGLE = { provider: 'google', type: 'oidc', providerAccountId: 'g-1' } as const;
const SEEDED = 'seeded@example.test';
const CLOSED = '/sign-in?error=RegistrationClosed';
const UNVERIFIED = '/sign-in?error=EmailNotVerified';

function signInWith(
  overrides: { email?: string | null; verified?: boolean; provider?: string } = {}
) {
  const email = overrides.email === undefined ? SEEDED : overrides.email;
  return authorizeSignIn({
    user: { id: 'g-1', email },
    account: { ...GOOGLE, provider: overrides.provider ?? 'google' },
    profile: { email, email_verified: overrides.verified ?? true },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  // #22: never inherit a real admin list from the host environment.
  vi.stubEnv('AUTH_ADMIN_EMAILS', '');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubEnv('AUTH_OPEN_REGISTRATION', '');
  mocks.isSignInSuspended.mockResolvedValue(false);
  mocks.isUserSuspended.mockResolvedValue(false);
  mocks.findSignInUser.mockImplementation(async (_googleId: string, email: string) =>
    email === SEEDED
      ? { userId: 'user_seeded', deletionRequestedAt: null, match: 'unlinked' }
      : null
  );
});

describe('authorizeSignIn', () => {
  it('admits a verified Google login whose email is pre-seeded', async () => {
    await expect(signInWith()).resolves.toBe(true);
    expect(mocks.findSignInUser).toHaveBeenCalledWith('g-1', SEEDED);
  });

  it('matches the seeded email case-insensitively', async () => {
    await expect(signInWith({ email: '  Seeded@Example.TEST ' })).resolves.toBe(true);
  });

  it('denies an unknown email while registration is closed (the default)', async () => {
    await expect(signInWith({ email: 'stranger@example.test' })).resolves.toBe(CLOSED);
  });

  it('admits an unknown email while registration is open, but not on a DB error', async () => {
    vi.stubEnv('AUTH_OPEN_REGISTRATION', '1');
    await expect(signInWith({ email: 'stranger@example.test' })).resolves.toBe(true);
    mocks.findSignInUser.mockRejectedValue(new Error('db down'));
    await expect(signInWith({ email: 'stranger@example.test' })).resolves.toBe(false);
  });

  it('denies when the user lookup throws (DB error)', async () => {
    mocks.findSignInUser.mockRejectedValue(new Error('db down'));
    await expect(signInWith()).resolves.toBe(false);
  });

  it.each([
    ['missing', null],
    ['blank', '   '],
  ])('denies a %s email without querying', async (_label, email) => {
    await expect(signInWith({ email })).resolves.toBe(false);
    expect(mocks.findSignInUser).not.toHaveBeenCalled();
  });

  it('denies an email Google has not verified', async () => {
    await expect(signInWith({ verified: false })).resolves.toBe(UNVERIFIED);
    expect(mocks.findSignInUser).not.toHaveBeenCalled();
  });

  it('denies any provider other than Google', async () => {
    await expect(signInWith({ provider: 'github' })).resolves.toBe(false);
    expect(mocks.findSignInUser).not.toHaveBeenCalled();
  });
});

describe('suspension (#22)', () => {
  const ADMIN = 'listed-admin@example.test';

  it.each([
    ['an existing user', SEEDED],
    ['a new user', 'stranger@example.test'],
    ['an email in AUTH_ADMIN_EMAILS', ADMIN],
  ])('refuses %s who is suspended', async (_label, email) => {
    vi.stubEnv('AUTH_OPEN_REGISTRATION', '1');
    vi.stubEnv('AUTH_ADMIN_EMAILS', ADMIN);
    await expect(signInWith({ email })).resolves.toBe(true);
    mocks.isSignInSuspended.mockResolvedValue(true);
    await expect(signInWith({ email })).resolves.toBe('/sign-in?error=AccountSuspended');
  });

  it('denies sign-in when the suspension lookup fails', async () => {
    mocks.isSignInSuspended.mockRejectedValue(new Error('db down'));
    await expect(signInWith()).resolves.toBe(false);
  });

  it('ends the session at the next refresh, but keeps it when the lookup fails', async () => {
    mocks.getUserAdminFlag.mockResolvedValue(true);
    const token = () => ({ sub: 'user_1', isAdmin: true, adminCheckedAt: 0 });
    const now = ADMIN_CLAIM_TTL_MS;
    mocks.isUserSuspended.mockRejectedValueOnce(new Error('db down'));
    await expect(refreshAdminClaim({ token: token(), now })).resolves.toMatchObject({
      sub: 'user_1',
      isAdmin: false,
    });
    mocks.isUserSuspended.mockResolvedValue(true);
    await expect(refreshAdminClaim({ token: token(), now })).resolves.toBeNull();
  });
});

describe('refreshAdminClaim', () => {
  const NOW = 10_000_000;

  it('copies is_admin into the token at sign-in', async () => {
    mocks.getUserAdminFlag.mockResolvedValue(true);
    const token = await refreshAdminClaim({ token: {}, user: { id: 'user_1' }, now: NOW });
    expect(token).toMatchObject({ sub: 'user_1', isAdmin: true, adminCheckedAt: NOW });
  });

  it('re-reads is_admin once the 5-minute TTL has passed', async () => {
    mocks.getUserAdminFlag.mockResolvedValue(false);
    const fresh = { sub: 'user_1', isAdmin: true, adminCheckedAt: NOW - ADMIN_CLAIM_TTL_MS + 1 };
    await expect(refreshAdminClaim({ token: { ...fresh }, now: NOW })).resolves.toMatchObject({
      isAdmin: true,
    });
    expect(mocks.getUserAdminFlag).not.toHaveBeenCalled();

    const stale = { ...fresh, adminCheckedAt: NOW - ADMIN_CLAIM_TTL_MS };
    await expect(refreshAdminClaim({ token: stale, now: NOW })).resolves.toMatchObject({
      isAdmin: false,
      adminCheckedAt: NOW,
    });
    expect(mocks.getUserAdminFlag).toHaveBeenCalledWith('user_1');
  });

  it('clears isAdmin and keeps the stale timestamp when the refresh fails', async () => {
    mocks.getUserAdminFlag.mockRejectedValue(new Error('db down'));
    const token = await refreshAdminClaim({
      token: { sub: 'user_1', isAdmin: true, adminCheckedAt: 1 },
      now: NOW,
    });
    expect(token).toMatchObject({ isAdmin: false, adminCheckedAt: 1 });
  });

  it('ends the session when the user row no longer exists', async () => {
    mocks.getUserAdminFlag.mockResolvedValue(null);
    await expect(
      refreshAdminClaim({ token: { sub: 'user_gone', isAdmin: true, adminCheckedAt: 0 }, now: NOW })
    ).resolves.toBeNull();
  });
});

describe('AUTH_ADMIN_EMAILS (#22 A06)', () => {
  const LISTED = 'listed-admin@example.test';
  const NOW = 10_000_000;

  beforeEach(() => {
    vi.stubEnv('AUTH_ADMIN_EMAILS', ` ${LISTED.toUpperCase()} , other@example.test`);
    mocks.grantUserAdmin.mockResolvedValue(undefined);
  });

  it('admits a verified listed email that has no seeded row', async () => {
    await expect(signInWith({ email: LISTED })).resolves.toBe(true);
  });

  it('denies a listed email Google has not verified', async () => {
    await expect(signInWith({ email: LISTED, verified: false })).resolves.toBe(UNVERIFIED);
  });

  it('denies a listed email from a non-Google provider', async () => {
    await expect(signInWith({ email: LISTED, provider: 'github' })).resolves.toBe(false);
  });

  it('still denies an unlisted, unseeded email and a DB error for an unlisted email', async () => {
    await expect(signInWith({ email: 'stranger@example.test' })).resolves.toBe(CLOSED);
    mocks.findSignInUser.mockRejectedValue(new Error('db down'));
    await expect(signInWith({ email: 'stranger@example.test' })).resolves.toBe(false);
  });

  it('grants nothing when the variable is unset', async () => {
    vi.stubEnv('AUTH_ADMIN_EMAILS', undefined);
    await expect(signInWith({ email: LISTED })).resolves.toBe(CLOSED);
    mocks.getUserAdminFlag.mockResolvedValue(false);
    const token = await refreshAdminClaim({
      token: {},
      user: { id: 'u1', email: LISTED },
      now: NOW,
    });
    expect(mocks.grantUserAdmin).not.toHaveBeenCalled();
    expect(token).toMatchObject({ isAdmin: false });
  });

  it('writes is_admin = true at sign-in, then reads it back from the DB', async () => {
    mocks.getUserAdminFlag.mockResolvedValue(true);
    const token = await refreshAdminClaim({
      token: {},
      user: { id: 'u1', email: LISTED },
      now: NOW,
    });
    expect(mocks.grantUserAdmin).toHaveBeenCalledWith('u1');
    expect(mocks.getUserAdminFlag).toHaveBeenCalledWith('u1');
    expect(token).toMatchObject({ sub: 'u1', isAdmin: true, adminCheckedAt: NOW });
  });

  it('clears isAdmin and leaves the check stale when the admin grant fails', async () => {
    mocks.grantUserAdmin.mockRejectedValue(new Error('db down'));
    mocks.getUserAdminFlag.mockResolvedValue(true);
    const token = await refreshAdminClaim({
      token: { isAdmin: true },
      user: { id: 'u1', email: LISTED },
      now: NOW,
    });
    expect(token).toMatchObject({ sub: 'u1', isAdmin: false, adminCheckedAt: 0 });
    expect(mocks.getUserAdminFlag).not.toHaveBeenCalled();
  });
});
