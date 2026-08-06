import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { getFollowStatus } from '../services/instagram.service.js';
import { loadEnv } from '../config/env.js';

function respondWith(status: number, body: unknown): void {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    }),
  );
}

describe('getFollowStatus', () => {
  beforeAll(() => {
    process.env.META_APP_SECRET ??= 'test-secret';
    process.env.META_VERIFY_TOKEN ??= 'test-token';
    process.env.INSTAGRAM_PAGE_ACCESS_TOKEN ??= 'test-access-token';
    process.env.INSTAGRAM_PAGE_ID ??= '17841400000000000';
    process.env.ADMIN_API_KEY ??= 'test-admin-key';
    process.env.DATABASE_URL ??= 'postgres://localhost:5432/test';
    loadEnv();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns true when Meta says the lead follows the account', async () => {
    respondWith(200, { id: '123', is_user_follow_business: true });
    expect(await getFollowStatus('123')).toBe(true);
  });

  it('returns false when Meta says the lead does not follow', async () => {
    respondWith(200, { id: '123', is_user_follow_business: false });
    expect(await getFollowStatus('123')).toBe(false);
  });

  // El caso que decide si el gate es seguro: si esta version de la API no
  // devuelve el campo, la respuesta es "no se sabe", nunca "no sigue". Un false
  // inventado dejaria al lead sin su recurso para siempre.
  it('returns null when the field is absent from the response', async () => {
    respondWith(200, { id: '123' });
    expect(await getFollowStatus('123')).toBeNull();
  });

  it('returns null on an API error instead of throwing', async () => {
    respondWith(400, { error: { message: 'nope' } });
    expect(await getFollowStatus('123')).toBeNull();
  });

  it('returns null when the request itself fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('timeout')));
    expect(await getFollowStatus('123')).toBeNull();
  });
});
