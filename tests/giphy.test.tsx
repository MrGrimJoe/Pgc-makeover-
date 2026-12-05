// @vitest-environment node
import './fixtures/packs.ts';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { makeEnv, seedUser } from './_helpers.ts';
import worker from '../worker/index.ts';
import { lookupGiphy, searchGiphy, GIPHY_LIMIT_MESSAGE } from '../src/lib/giphy.ts';

const url = 'https://media1.giphy.com/media/abc/200w.webp?cid=x';
const answer = (ids: string[]) => new Response(JSON.stringify({ data: ids.map((id) => ({ id, images: { fixed_width: { webp: url } } })) }));

describe('GIPHY', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('a giphy key can be posted and favourited only when GIPHY is on; the key is for signed-in people', async () => {
    for (const on of [false, true]) {
      const env = await makeEnv(on ? { GIPHY_API_KEY: 'k123' } : {});
      const cookie = await seedUser(env, 'usr_a', 'anna');
      const call = (path: string, method = 'GET', body?: unknown, c = cookie) => worker.fetch(new Request(`http://localhost:3000${path}`, { method, headers: { Cookie: c, 'Content-Type': 'application/json', Origin: 'http://localhost:3000' }, body: body ? JSON.stringify(body) : undefined }), env);
      expect((await call('/api/posts', 'POST', { body: '', sticker_key: 'giphy:abc123' })).status).toBe(on ? 201 : 400);
      expect(((await (await call('/api/config/giphy')).json()) as { key: string | null }).key).toBe(on ? 'k123' : null);
      expect((await call('/api/config/giphy', 'GET', undefined, '')).status).toBe(401);
      if (!on) continue;
      expect((await call('/api/stickers/favorites', 'POST', { sticker_key: 'giphy:abc123' })).status).toBeLessThan(300);
      expect(((await (await call('/api/stickers/favorites')).json()) as { keys: string[] }).keys).toContain('giphy:abc123');
      expect((await call(`/api/stickers/favorites/${encodeURIComponent('giphy:abc123')}`, 'DELETE')).status).toBe(200);
    }
  });

  it('lookups made together share one GIPHY request, URLs are untouched, and the hourly limit is explained', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      seen.push(String(input));
      return String(input).startsWith('/api/') ? new Response('{"key":"k"}') : answer(['a1', 'b2']);
    }));
    const [a, b] = await Promise.all([lookupGiphy('a1'), lookupGiphy('b2')]);
    expect([a?.url, b?.url]).toEqual([url, url]);
    expect(seen.filter((u) => u.startsWith('https://api.giphy.com'))).toHaveLength(1);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 429 })));
    await expect(searchGiphy('k', 'cat')).rejects.toThrow(GIPHY_LIMIT_MESSAGE);
  });
});
