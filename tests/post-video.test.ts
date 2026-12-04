import { describe, it, expect } from 'vitest';
import { makeEnv, seedUser } from './_helpers.ts';
import worker from '../worker/index.ts';
import type { Env } from '../worker/types.ts';

async function seedVideo(env: Env, id: string) {
  const now = new Date().toISOString();
  await env.MEDIA_BUCKET!.put(`media_${id}`, new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));
  await env.DB.prepare("INSERT INTO media (id, owner_id, object_key, mime_type, size_bytes, created_at, expires_at, kind) VALUES (?, 'usr_a', ?, 'video/mp4', 10, ?, ?, 'video')")
    .bind(id, `media_${id}`, now, new Date(Date.now() + 864e5).toISOString()).run();
}

describe('video posts', () => {
  it('posts one video, refuses two, and serves byte ranges', async () => {
    const env = await makeEnv();
    const cookie = await seedUser(env, 'usr_a', 'anna');
    await seedVideo(env, 'med_v1');
    await seedVideo(env, 'med_v2');
    const post = (media_ids: string[]) => worker.fetch(new Request('http://localhost:3000/api/posts', { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: 'http://localhost:3000' }, body: JSON.stringify({ body: 'a clip from today', media_ids }) }), env);
    expect((await post(['med_v1', 'med_v2'])).status).toBe(400);
    expect((await post(['med_v1'])).status).toBe(201);
    const get = (range: string) => worker.fetch(new Request('http://localhost:3000/api/media/med_v1', { headers: { Cookie: cookie, Range: range } }), env);
    const part = await get('bytes=2-4');
    expect(part.status).toBe(206);
    expect(part.headers.get('Content-Range')).toBe('bytes 2-4/10');
    expect([...new Uint8Array(await part.arrayBuffer())]).toEqual([2, 3, 4]);
    expect((await get('bytes=50-')).status).toBe(416);
  });
});
