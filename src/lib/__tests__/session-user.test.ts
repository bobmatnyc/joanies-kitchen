/**
 * #22: `getSessionUser()` / `getSessionUserId()` read the Auth.js session and
 * report signed-out when Auth.js is not configured, without reading it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ authJs: vi.fn(), isUserSuspended: vi.fn() }));
vi.mock('@/auth', () => ({ auth: mocks.authJs }));
vi.mock('@/lib/suspension/check', () => ({ isUserSuspended: mocks.isUserSuspended }));

import { getSessionUser, getSessionUserId, signedOutError } from '@/lib/session-user';

// See #22: a legacy user keeps the Clerk-era id string in `users.id`.
const LEGACY_ID = 'user_2abcDEF123ghiJKL456mnoPQR789';

function configure() {
  vi.stubEnv('AUTH_SECRET', 'test-secret');
  vi.stubEnv('AUTH_GOOGLE_ID', 'test-id');
  vi.stubEnv('AUTH_GOOGLE_SECRET', 'test-google-secret');
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  mocks.isUserSuspended.mockResolvedValue(false);
});

describe('session-user helpers', () => {
  it.each(['user_1', LEGACY_ID, 'b3f1c2d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d'])(
    'signed in: returns the exact id %s and the session user',
    async (id) => {
      configure();
      const user = { id, isAdmin: true, name: 'A' };
      mocks.authJs.mockResolvedValue({ user });
      await expect(getSessionUserId()).resolves.toBe(id);
      await expect(getSessionUser()).resolves.toBe(user);
    }
  );

  it('a suspended user reads as signed out, on the next call (#22)', async () => {
    configure();
    mocks.authJs.mockResolvedValue({ user: { id: 'user_1', isAdmin: true } });
    await expect(getSessionUserId()).resolves.toBe('user_1');
    mocks.isUserSuspended.mockResolvedValue(true);
    await expect(getSessionUserId()).resolves.toBeNull();
    expect(mocks.isUserSuspended).toHaveBeenCalledWith('user_1');
  });

  it('a failed suspension lookup refuses that request only (#22)', async () => {
    configure();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.authJs.mockResolvedValue({ user: { id: 'user_1' } });
    mocks.isUserSuspended.mockRejectedValueOnce(new Error('db down'));
    await expect(getSessionUser()).resolves.toBeNull();
    await expect(getSessionUserId()).resolves.toBe('user_1');
  });

  it('names the suspension only to the holder of the suspended session (#22)', async () => {
    configure();
    mocks.authJs.mockResolvedValue({ user: { id: 'user_1' } });
    mocks.isUserSuspended.mockResolvedValue(true);
    await expect(signedOutError()).resolves.toBe('This account is suspended.');
    mocks.isUserSuspended.mockRejectedValue(new Error('db down'));
    await expect(signedOutError()).resolves.toBe('Authentication required');
    mocks.isUserSuspended.mockClear();
    mocks.authJs.mockResolvedValue(null);
    await expect(signedOutError()).resolves.toBe('Authentication required');
    expect(mocks.isUserSuspended).not.toHaveBeenCalled();
  });

  it('signed out: no session returns null', async () => {
    configure();
    mocks.authJs.mockResolvedValue(null);
    await expect(getSessionUserId()).resolves.toBeNull();
    await expect(getSessionUser()).resolves.toBeNull();
  });

  it.each([{ user: undefined }, { user: {} }, { user: { id: '' } }, { user: { name: 'A' } }])(
    'a session with no user.id returns null (%o)',
    async (session) => {
      configure();
      mocks.authJs.mockResolvedValue(session);
      await expect(getSessionUserId()).resolves.toBeNull();
      await expect(getSessionUser()).resolves.toBeNull();
    }
  );

  it('an error thrown by Auth.js auth() propagates instead of reading as signed out', async () => {
    configure();
    mocks.authJs.mockRejectedValue(new Error('session decode failed'));
    await expect(getSessionUser()).rejects.toThrow('session decode failed');
    await expect(getSessionUserId()).rejects.toThrow('session decode failed');
  });

  it.each(['AUTH_SECRET', 'AUTH_GOOGLE_ID', 'AUTH_GOOGLE_SECRET'])(
    'auth unconfigured: returns null without reading the session when %s is unset',
    async (name) => {
      configure();
      vi.stubEnv(name, '');
      mocks.authJs.mockResolvedValue({ user: { id: 'user_1', isAdmin: true } });
      await expect(getSessionUserId()).resolves.toBeNull();
      await expect(getSessionUser()).resolves.toBeNull();
      expect(mocks.authJs).not.toHaveBeenCalled();
    }
  );
});
