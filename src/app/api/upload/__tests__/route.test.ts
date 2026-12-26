// @vitest-environment node
/** jk-T0e: size, content type and per-user limits of POST /api/upload, over PGlite counters. */

import type { PGlite } from '@electric-sql/pglite';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  usageDb: undefined as unknown,
  dbDown: false,
  userId: 'cook-1' as string | null,
}));
const put = vi.hoisted(() => vi.fn());

vi.mock('@vercel/blob', () => ({ put }));
vi.mock('@/lib/session-user', () => ({ getSessionUserId: async () => state.userId }));
vi.mock('@/lib/auth-users', () => ({ getUserAdminFlag: async () => false }));
vi.mock('@/lib/rate-limit/counter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit/counter')>()),
  defaultUsageDb: async () => {
    if (state.dbDown) throw new Error('storage down');
    return state.usageDb;
  },
}));

import { createVisibilityDb } from '@/app/actions/__tests__/recipe-visibility-db';
import { usageCounters } from '@/lib/db/usage-counters-schema';
import { POST } from '../route';

const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const WEBP = [...Buffer.from('RIFF\x01\x02\x03\x04WEBP', 'latin1')];
const MAX = 5 * 1024 * 1024;

let client: PGlite;

function post(bytes: number[] | Uint8Array, type = 'image/jpeg', name = 'dinner.jpg') {
  const form = new FormData();
  form.append('file', new File([new Uint8Array(bytes)], name, { type }));
  // A client-supplied id must have no effect.
  form.append('userId', 'someone-else');
  return POST(new NextRequest('http://localhost/api/upload', { method: 'POST', body: form }));
}

beforeAll(async () => {
  const built = await createVisibilityDb([usageCounters], { usageCounters }, { constraints: true });
  client = built.client;
  state.usageDb = built.db;
});
afterAll(async () => {
  vi.useRealTimers();
  await client?.close();
});
beforeEach(async () => {
  // Fixed clock: a run over an hour boundary would reset the window mid-test.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-26T10:15:00Z') });
  await client.exec('DELETE FROM "usage_counters";');
  state.dbDown = false;
  state.userId = 'cook-1';
  put.mockReset().mockImplementation(async (path: string) => ({ url: `https://blob/${path}` }));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('POST /api/upload', () => {
  it.each([
    ['image/jpeg', JPEG, 'jpg'],
    ['image/png', PNG, 'png'],
    ['image/webp', WEBP, 'webp'],
  ])('stores %s with the extension of its content', async (type, bytes, extension) => {
    const response = await post(bytes, type, 'page.html');
    expect(response.status).toBe(200);
    expect(put.mock.calls[0][0]).toMatch(new RegExp(`^recipe-images/\\d+-\\w+\\.${extension}$`));
    expect(put.mock.calls[0][2]).toEqual({ access: 'public', contentType: type });
  });

  it('stores a PNG that is named .jpg as a PNG', async () => {
    expect((await post(PNG, 'image/jpeg')).status).toBe(200);
    expect(put.mock.calls[0][2]).toMatchObject({ contentType: 'image/png' });
  });

  it('answers 415 when the content is not an image, and counts nothing', async () => {
    const response = await post([...Buffer.from('<html></html>')]);
    expect(response.status).toBe(415);
    expect(put).not.toHaveBeenCalled();
    expect((await client.query('SELECT 1 FROM usage_counters')).rows).toEqual([]);
  });

  it('answers 413 for a file over 5 MB', async () => {
    const bytes = new Uint8Array(MAX + 1);
    bytes.set(JPEG);
    expect((await post(bytes)).status).toBe(413);
    expect(put).not.toHaveBeenCalled();
  });

  it('stops reading a body of undeclared length at the limit', async () => {
    let sent = 0;
    const chunk = new Uint8Array(1024 * 1024);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent++;
        if (sent > 50) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const response = await POST(
      new NextRequest('http://localhost/api/upload', {
        method: 'POST',
        body,
        headers: { 'content-type': 'multipart/form-data; boundary=x' },
        duplex: 'half',
      } as ConstructorParameters<typeof NextRequest>[1])
    );
    expect(response.status).toBe(413);
    expect(sent).toBeLessThan(10);
  });

  it('answers 401 when signed out', async () => {
    state.userId = null;
    expect((await post(JPEG)).status).toBe(401);
  });

  it('answers 429 with Retry-After after 60 uploads in an hour', async () => {
    for (let i = 0; i < 60; i++) expect((await post(JPEG)).status).toBe(200);
    const response = await post(JPEG);
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe(String(45 * 60));
    expect((await response.json()).error).toContain('Try again in 45 min.');
    expect(put).toHaveBeenCalledTimes(60);
    state.userId = 'cook-2';
    expect((await post(JPEG)).status).toBe(200);
  });

  it('answers 503 and stores nothing when the limit cannot be checked', async () => {
    state.dbDown = true;
    const response = await post(JPEG);
    expect(response.status).toBe(503);
    expect((await response.json()).error).toMatch(/right now/);
    expect(put).not.toHaveBeenCalled();
  });

  it('gives the units back when the store fails', async () => {
    put.mockRejectedValueOnce(new Error('blob store error'));
    expect((await post(JPEG)).status).toBe(500);
    const { rows } = await client.query<{ count: number }>('SELECT count FROM usage_counters');
    expect(rows.map((r) => r.count)).toEqual([0, 0, 0]);
  });
});
