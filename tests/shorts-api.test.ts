import { describe, it, expect, beforeEach, vi } from 'vitest';
import { makeEnv, call } from './_helpers.ts';
import { clearRateLimits } from '../worker/rate-limit.ts';
import { parseIsoDuration, toCandidate, YouTubeProvider, type ShortCandidate, type ShortsProvider } from '../worker/shorts/provider.ts';
import { POOL_TARGET_PER_TOPIC, RECHECK_AFTER_MS, deleteExpiredShorts, runShortsIngest } from '../worker/shorts/ingest.ts';
import { SHORT_METADATA_TTL_MS, SHORT_TOPICS, SHORTS_PAGE_SIZE } from '../shared/shorts.ts';
import type { Env } from '../worker/types.ts';
import worker from '../worker/index.ts';

const iso = (ms = Date.now()) => new Date(ms).toISOString();

async function addUser(env: Env, id: string): Promise<string> {
  await env.DB.prepare('INSERT INTO users (id, provider_subject, created_at, status) VALUES (?, ?, ?, ?)').bind(id, `sub_${id}`, iso(), 'active').run();
  await env.DB.prepare('INSERT INTO profiles (user_id, username, username_normalized, display_name, bio, class_id) VALUES (?, ?, ?, ?, ?, ?)').bind(id, id, id, id, 'bio', 'cls_2026').run();
  await env.DB.prepare('INSERT INTO user_settings (user_id, dm_policy) VALUES (?, ?)').bind(id, 'everyone').run();
  await env.DB.prepare('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)').bind(`sess_${id}`, id, iso(Date.now() + 86_400_000)).run();
  return `session_id=sess_${id}`;
}

async function addShort(env: Env, id: string, o: { tags?: string[]; channel?: string; status?: string; fetchedAgoMs?: number; title?: string; likes?: number; views?: number } = {}) {
  const fetched = iso(Date.now() - (o.fetchedAgoMs ?? 1000));
  await env.DB
    .prepare('INSERT INTO shorts (id, title, channel_title, duration_s, tags, published_at, fetched_at, expires_at, status, likes_count, views_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, o.title ?? `Short ${id}`, o.channel ?? `chan_${id}`, 30, JSON.stringify(o.tags ?? ['comedy']), fetched, fetched, iso(Date.now() + SHORT_METADATA_TTL_MS), o.status ?? 'active', o.likes ?? 0, o.views ?? 0)
    .run();
}

const vid = (id: string, o: Record<string, unknown> = {}) => ({
  id,
  snippet: { title: `Title ${id}`, channelTitle: `Chan ${id}`, publishedAt: '2026-11-20T10:00:00Z', liveBroadcastContent: 'none' },
  contentDetails: { duration: 'PT30S' },
  status: { embeddable: true, privacyStatus: 'public', madeForKids: false, uploadStatus: 'processed' },
  ...o,
});

describe('provider: what is fit to show', () => {
  it('parses ISO durations and rejects anything else', () => {
    expect(parseIsoDuration('PT45S')).toBe(45);
    expect(parseIsoDuration('PT1M5S')).toBe(65);
    expect(parseIsoDuration('PT1H')).toBe(3600);
    expect(parseIsoDuration('P1D')).toBeNull();
    expect(parseIsoDuration('PT')).toBeNull();
    expect(parseIsoDuration('abc')).toBeNull();
    expect(parseIsoDuration('')).toBeNull();
  });

  it('keeps a normal public, embeddable short', () => {
    expect(toCandidate(vid('abcdefghijk'), 'PK')).toMatchObject({ id: 'abcdefghijk', duration_s: 30, channel_title: 'Chan abcdefghijk' });
  });

  it.each([
    ['not embeddable', { status: { embeddable: false, privacyStatus: 'public' } }],
    ['private', { status: { embeddable: true, privacyStatus: 'private' } }],
    ['made for kids', { status: { embeddable: true, privacyStatus: 'public', madeForKids: true } }],
    ['still processing', { status: { embeddable: true, privacyStatus: 'public', uploadStatus: 'uploaded' } }],
    ['live', { snippet: { title: 't', channelTitle: 'c', liveBroadcastContent: 'live' } }],
    ['too long', { contentDetails: { duration: 'PT2M' } }],
    ['too short', { contentDetails: { duration: 'PT2S' } }],
    ['no duration', { contentDetails: {} }],
    ['blocked in the region', { contentDetails: { duration: 'PT30S', regionRestriction: { blocked: ['PK'] } } }],
    ['allowed only elsewhere', { contentDetails: { duration: 'PT30S', regionRestriction: { allowed: ['US'] } } }],
  ])('drops a video that is %s', (_name, patch) => {
    expect(toCandidate(vid('abcdefghijk', patch), 'PK')).toBeNull();
  });

  it('drops a video with a bad id or no title', () => {
    expect(toCandidate(vid('x'), 'PK')).toBeNull();
    expect(toCandidate(vid('abc def ghi'), 'PK')).toBeNull();
    expect(toCandidate(vid('abcdefghijk', { snippet: { title: ' ', channelTitle: 'c' } }), 'PK')).toBeNull();
  });
});

describe('YouTubeProvider (fake network)', () => {
  it('searches for short, embeddable, safe results near the region, then reads their details in one call', async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const u = new URL(String(input));
      urls.push(u.toString());
      if (u.pathname.endsWith('/search')) return new Response(JSON.stringify({ items: [{ id: { videoId: 'aaaaaaaaaaa' } }, { id: { videoId: 'bbbbbbbbbbb' } }, { id: {} }] }));
      return new Response(JSON.stringify({ items: [vid('aaaaaaaaaaa'), vid('bbbbbbbbbbb', { status: { embeddable: false, privacyStatus: 'public' } })] }));
    }) as unknown as typeof fetch;
    const p = new YouTubeProvider({ apiKey: 'KEY', region: 'pk', fetchImpl });
    const out = await p.search('study tips', 25);
    expect(out.map((c) => c.id)).toEqual(['aaaaaaaaaaa']);
    const search = new URL(urls[0]!);
    expect(search.searchParams.get('q')).toBe('study tips #shorts');
    expect(search.searchParams.get('videoDuration')).toBe('short');
    expect(search.searchParams.get('videoEmbeddable')).toBe('true');
    expect(search.searchParams.get('safeSearch')).toBe('strict');
    expect(search.searchParams.get('regionCode')).toBe('PK');
    expect(search.searchParams.get('key')).toBe('KEY');
    expect(urls).toHaveLength(2);
    expect(new URL(urls[1]!).searchParams.get('id')).toBe('aaaaaaaaaaa,bbbbbbbbbbb');
  });

  it('asks for details in chunks of 50 and makes no details call when search found nothing', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      calls.push(new URL(String(input)).pathname);
      return new Response(JSON.stringify({ items: [] }));
    }) as typeof fetch;
    const p = new YouTubeProvider({ apiKey: 'K', fetchImpl });
    expect(await p.search('x', 10)).toEqual([]);
    expect(calls).toEqual(['/youtube/v3/search']);
    calls.length = 0;
    await p.verify(Array.from({ length: 120 }, (_, i) => `id${String(i).padStart(8, '0')}`));
    expect(calls).toEqual(['/youtube/v3/videos', '/youtube/v3/videos', '/youtube/v3/videos']);
    calls.length = 0;
    expect((await p.verify([])).size).toBe(0);
    expect(calls).toEqual([]);
  });

  it('an API failure becomes an error that never contains the key', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ error: { errors: [{ reason: 'quotaExceeded' }] } }), { status: 403 })) as typeof fetch;
    const p = new YouTubeProvider({ apiKey: 'SECRETKEY123', fetchImpl });
    const err = await p.search('x', 5).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('403');
    expect((err as Error).message).toContain('quotaExceeded');
    expect((err as Error).message).not.toContain('SECRETKEY123');
  });
});

class FakeProvider implements ShortsProvider {
  readonly name = 'fake';
  searches: string[] = [];
  verifies: string[][] = [];
  results: ShortCandidate[] = [];
  alive = new Set<string>();
  async search(query: string) {
    this.searches.push(query);
    return this.results;
  }
  async verify(ids: string[]) {
    this.verifies.push(ids);
    return new Map(ids.filter((i) => this.alive.has(i)).map((i) => [i, { id: i, title: `Fresh ${i}`, channel_title: 'c', duration_s: 20, published_at: null } as ShortCandidate]));
  }
}
const found = (n: number, prefix = 'vid'): ShortCandidate[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${prefix}${String(i).padStart(7, '0')}`, title: `Nice short ${i}`, channel_title: `Chan ${i}`, duration_s: 25, published_at: '2026-11-20T00:00:00Z' }));

describe('ingest job', () => {
  let env: Env;
  beforeEach(async () => {
    clearRateLimits();
    env = await makeEnv();
  });

  it('does nothing without a provider key', async () => {
    const r = await runShortsIngest(env);
    expect(r).toEqual({ ran: false, reason: 'no provider key set' });
    expect(Number((await env.DB.prepare('SELECT COUNT(*) AS c FROM shorts').first<{ c: number }>())?.c)).toBe(0);
  });

  it('stores ids and metadata only, tagged from the fixed topic list, and logs the topic it asked about', async () => {
    const p = new FakeProvider();
    p.results = [{ id: 'abcdefghijk', title: 'Funny cricket moments', channel_title: 'CC', duration_s: 20, published_at: null }];
    const r = await runShortsIngest(env, { provider: p, nowMs: Date.parse('2026-12-03T10:00:00Z') });
    expect(r).toMatchObject({ ran: true, added: 1 });
    const row = await env.DB.prepare('SELECT * FROM shorts').first<Record<string, unknown>>();
    expect(row).toMatchObject({ id: 'abcdefghijk', source: 'youtube', status: 'active', duration_s: 20 });
    expect(Object.keys(row!).sort()).toEqual(
      ['channel_title', 'duration_s', 'expires_at', 'fetched_at', 'id', 'likes_count', 'published_at', 'reports_count', 'skips_count', 'source', 'status', 'tags', 'title', 'unplayable_count', 'views_count'].sort(),
    ); // no URL, no file, no blob column: nothing to store a video in
    const tags = JSON.parse(String(row!.tags)) as string[];
    expect(tags[0]).toBe(r.topic);
    expect(tags).toContain('cricket');
    expect(Date.parse(String(row!.expires_at)) - Date.parse(String(row!.fetched_at))).toBe(SHORT_METADATA_TTL_MS);
    const log = await env.DB.prepare('SELECT topic, last_added FROM shorts_ingest_log').first<{ topic: string; last_added: number }>();
    expect(log).toEqual({ topic: r.topic, last_added: 1 });
  });

  it('asks about one topic per run and rotates through all of them before repeating', async () => {
    const p = new FakeProvider();
    const seen: string[] = [];
    for (let i = 0; i < SHORT_TOPICS.length; i++) {
      const r = await runShortsIngest(env, { provider: p, nowMs: Date.parse('2026-12-03T10:00:00Z') + i * 3_600_000 });
      seen.push(r.topic!);
    }
    expect(new Set(seen).size).toBe(SHORT_TOPICS.length);
    expect(p.searches).toHaveLength(SHORT_TOPICS.length);
    const again = await runShortsIngest(env, { provider: p, nowMs: Date.parse('2026-12-04T10:00:00Z') });
    expect(again.topic).toBe(seen[0]);
  });

  it('skips duplicates and spam-like titles', async () => {
    const p = new FakeProvider();
    p.results = [...found(3), { id: 'spamspamspa', title: 'CLICK HERE!!! FREE MONEY!!! http://x.co http://y.co', channel_title: 's', duration_s: 20, published_at: null }];
    expect((await runShortsIngest(env, { provider: p })).added).toBe(3);
    const second = await runShortsIngest(env, { provider: p });
    expect(second.added).toBe(0);
    expect(Number((await env.DB.prepare('SELECT COUNT(*) AS c FROM shorts').first<{ c: number }>())?.c)).toBe(3);
  });

  it('skips a topic whose pool is already full, so the quota goes where it is thin', async () => {
    const t = SHORT_TOPICS[0]!;
    for (let i = 0; i < POOL_TARGET_PER_TOPIC; i++) await addShort(env, `full${String(i).padStart(7, '0')}`, { tags: [t.slug] });
    const p = new FakeProvider();
    const r = await runShortsIngest(env, { provider: p });
    expect(r.topic).not.toBe(t.slug);
  });

  it('re-checks old rows: still playable gets a new keep-until date, gone becomes unplayable', async () => {
    await addShort(env, 'oldalive0001', { fetchedAgoMs: RECHECK_AFTER_MS + 86_400_000 });
    await addShort(env, 'olddead00001', { fetchedAgoMs: RECHECK_AFTER_MS + 86_400_000 });
    await addShort(env, 'newrecent001', { fetchedAgoMs: 1000 });
    const p = new FakeProvider();
    p.alive = new Set(['oldalive0001']);
    const r = await runShortsIngest(env, { provider: p });
    expect(r).toMatchObject({ refreshed: 1, gone: 1 });
    expect([...p.verifies[0]!].sort()).toEqual(['oldalive0001', 'olddead00001']);
    const rows = await env.DB.prepare('SELECT id, status, title FROM shorts ORDER BY id').all<{ id: string; status: string; title: string }>();
    const by = Object.fromEntries((rows.results || []).map((x) => [x.id, x]));
    expect(by['oldalive0001']).toMatchObject({ status: 'active', title: 'Fresh oldalive0001' });
    expect(by['olddead00001']!.status).toBe('unplayable');
    expect(by['newrecent001']!.status).toBe('active');
  });

  it('deletes rows past their keep-until date together with the signals for them', async () => {
    const uid = 'usr_a';
    await addUser(env, uid);
    await addShort(env, 'expired00001');
    await env.DB.prepare('UPDATE shorts SET expires_at = ? WHERE id = ?').bind(iso(Date.now() - 1000), 'expired00001').run();
    await addShort(env, 'keep00000001');
    await env.DB.prepare('INSERT INTO short_signals (user_id, short_id, seen_at) VALUES (?, ?, ?)').bind(uid, 'expired00001', iso()).run();
    expect(await deleteExpiredShorts(env.DB)).toBe(1);
    expect(Number((await env.DB.prepare('SELECT COUNT(*) AS c FROM short_signals').first<{ c: number }>())?.c)).toBe(0);
    expect(Number((await env.DB.prepare('SELECT COUNT(*) AS c FROM shorts').first<{ c: number }>())?.c)).toBe(1);
  });
});

describe('GET /api/shorts and signals', () => {
  let env: Env;
  let cookie: string;
  const list = (c = cookie) => call(env, 'GET', '/api/shorts', { cookie: c });
  const signal = (id: string, body: unknown, c = cookie) => call(env, 'POST', `/api/shorts/${id}/signal`, { cookie: c, json: body });
  const row = (id: string) => env.DB.prepare('SELECT * FROM shorts WHERE id = ?').bind(id).first<Record<string, any>>();

  beforeEach(async () => {
    clearRateLimits();
    env = await makeEnv();
    cookie = await addUser(env, 'usr_a');
  });

  it('needs a signed-in person', async () => {
    expect((await call(env, 'GET', '/api/shorts')).status).toBe(401);
    expect((await call(env, 'POST', '/api/shorts/abcdefghijk/signal', { json: { signal: 'view' } })).status).toBe(401);
  });

  it('says "not configured" when there is no key and nothing stored, and is configured once a key is set', async () => {
    const r = await list();
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ configured: false, items: [] });
    env.YOUTUBE_API_KEY = 'k';
    expect((await list()).json).toEqual({ configured: true, items: [] });
  });

  it('returns a page of ranked shorts with only the fields the phone needs, never private or counters', async () => {
    for (let i = 0; i < 12; i++) await addShort(env, `s${String(i).padStart(10, '0')}`, { channel: `c${i}` });
    const r = await list();
    expect(r.json.configured).toBe(true);
    expect(r.json.items).toHaveLength(SHORTS_PAGE_SIZE);
    expect(Object.keys(r.json.items[0]).sort()).toEqual(['channel_title', 'duration_s', 'id', 'published_at', 'tags', 'title']);
    expect(r.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('never returns hidden or unplayable shorts or ones past their keep-until date', async () => {
    await addShort(env, 'good00000001');
    await addShort(env, 'hidden000001', { status: 'hidden' });
    await addShort(env, 'unplay000001', { status: 'unplayable' });
    await addShort(env, 'expired00001');
    await env.DB.prepare('UPDATE shorts SET expires_at = ? WHERE id = ?').bind(iso(Date.now() - 1000), 'expired00001').run();
    expect((await list()).json.items.map((i: any) => i.id)).toEqual(['good00000001']);
  });

  it('ranks by what the person likes: after liking gaming shorts, gaming comes first', async () => {
    for (let i = 0; i < 4; i++) await addShort(env, `game${String(i).padStart(7, '0')}`, { tags: ['gaming'], channel: `g${i}` });
    for (let i = 0; i < 4; i++) await addShort(env, `cook${String(i).padStart(7, '0')}`, { tags: ['food-dining'], channel: `f${i}` });
    // first, like two gaming shorts (they leave the unseen pool), then ask again
    await signal('game0000000', { signal: 'like', watch_ms: 20000 });
    await signal('game0000001', { signal: 'like', watch_ms: 20000 });
    const ids = (await list()).json.items.map((i: any) => i.id) as string[];
    expect(ids.slice(0, 2).every((x) => x.startsWith('game'))).toBe(true);
    // the shorts already reacted to are not in the first part of the page
    expect(ids.slice(0, 4)).not.toContain('game0000000');
  });

  it('a person who skips a topic early sees less of it', async () => {
    for (let i = 0; i < 4; i++) await addShort(env, `game${String(i).padStart(7, '0')}`, { tags: ['gaming'], channel: `g${i}` });
    for (let i = 0; i < 4; i++) await addShort(env, `cook${String(i).padStart(7, '0')}`, { tags: ['food-dining'], channel: `f${i}` });
    await signal('game0000000', { signal: 'skip', watch_ms: 300 });
    await signal('game0000001', { signal: 'skip', watch_ms: 300 });
    const ids = (await list()).json.items.map((i: any) => i.id) as string[];
    expect(ids.slice(0, 3).every((x) => x.startsWith('cook'))).toBe(true);
  });

  it('starts from the feed: a topic the person already reads about ranks higher before any Shorts reaction', async () => {
    await env.DB.prepare('INSERT INTO topics (id, slug, display_name) VALUES (?, ?, ?)').bind('top_s', 'sports-fitness', 'Sports & Fitness').run();
    await env.DB.prepare('INSERT INTO user_topic_signals (user_id, topic_id, weight, updated_at) VALUES (?, ?, ?, ?)').bind('usr_a', 'top_s', 14, iso()).run();
    for (let i = 0; i < 6; i++) await addShort(env, `fit${String(i).padStart(8, '0')}`, { tags: ['sports-fitness'], channel: `s${i}`, fetchedAgoMs: 5 * 86_400_000 });
    for (let i = 0; i < 6; i++) await addShort(env, `fun${String(i).padStart(8, '0')}`, { tags: ['comedy'], channel: `k${i}`, fetchedAgoMs: 1000 });
    const ids = (await list()).json.items.map((i: any) => i.id) as string[];
    expect(ids.slice(0, 3).every((x) => x.startsWith('fit'))).toBe(true);
  });

  it('refills a thin pool with shorts already watched (never skipped or reported ones), oldest watched first', async () => {
    await addShort(env, 'watched00001');
    await addShort(env, 'watched00002');
    await addShort(env, 'skipped00001');
    await signal('watched00001', { signal: 'view', watch_ms: 20000 });
    await signal('watched00002', { signal: 'view', watch_ms: 20000 });
    await signal('skipped00001', { signal: 'skip', watch_ms: 100 });
    const ids = (await list()).json.items.map((i: any) => i.id) as string[];
    expect(ids).toEqual(['watched00001', 'watched00002']);
  });

  describe('signals', () => {
    beforeEach(async () => {
      await addShort(env, 'target000001', { tags: ['gaming', 'comedy'] });
    });

    it('counts a first view once, and a repeated view does not count again', async () => {
      expect((await signal('target000001', { signal: 'view', watch_ms: 5000 })).status).toBe(200);
      await signal('target000001', { signal: 'view', watch_ms: 9000 });
      expect((await row('target000001'))!.views_count).toBe(1);
      expect((await env.DB.prepare('SELECT watch_ms FROM short_signals').first<any>()).watch_ms).toBe(9000);
    });

    it('like, unlike, skip and report change the shared counters once per person', async () => {
      await signal('target000001', { signal: 'like' });
      await signal('target000001', { signal: 'like' });
      expect((await row('target000001'))!.likes_count).toBe(1);
      await signal('target000001', { signal: 'unlike' });
      await signal('target000001', { signal: 'unlike' });
      expect((await row('target000001'))!.likes_count).toBe(0);
      await signal('target000001', { signal: 'skip', watch_ms: 100 });
      await signal('target000001', { signal: 'skip', watch_ms: 100 });
      expect((await row('target000001'))!.skips_count).toBe(1);
      await signal('target000001', { signal: 'report' });
      await signal('target000001', { signal: 'report' });
      expect((await row('target000001'))!.reports_count).toBe(1);
    });

    it('teaches interests on every tag, and repeating a like does not teach twice', async () => {
      await signal('target000001', { signal: 'like' });
      await signal('target000001', { signal: 'like' });
      const rows = await env.DB.prepare('SELECT topic, weight FROM short_interests ORDER BY topic').all<{ topic: string; weight: number }>();
      expect(rows.results).toEqual([
        { topic: 'comedy', weight: 3 },
        { topic: 'gaming', weight: 3 },
      ]);
    });

    it('keeps interest inside its bounds however much someone binges', async () => {
      for (let i = 0; i < 6; i++) {
        await addShort(env, `bing${String(i).padStart(7, '0')}`, { tags: ['gaming'] });
        await signal(`bing${String(i).padStart(7, '0')}`, { signal: 'like' });
      }
      const w = (await env.DB.prepare("SELECT weight FROM short_interests WHERE topic = 'gaming'").first<{ weight: number }>())!.weight;
      expect(w).toBeLessThanOrEqual(12);
      expect(w).toBeGreaterThan(10);
    });

    it('three different people reporting hides a short; one person reporting three times does not', async () => {
      for (let i = 0; i < 3; i++) await signal('target000001', { signal: 'report' });
      expect((await row('target000001'))!.status).toBe('active');
      const c2 = await addUser(env, 'usr_b');
      const c3 = await addUser(env, 'usr_c');
      await signal('target000001', { signal: 'report' }, c2);
      expect((await row('target000001'))!.status).toBe('active');
      await signal('target000001', { signal: 'report' }, c3);
      expect((await row('target000001'))!.status).toBe('hidden');
      expect((await list(c2)).json.items).toEqual([]);
    });

    it('two different people who cannot play a short retire it; one person alone cannot', async () => {
      await signal('target000001', { signal: 'unplayable' });
      await signal('target000001', { signal: 'unplayable' });
      expect((await row('target000001'))!.status).toBe('active');
      await signal('target000001', { signal: 'unplayable' }, await addUser(env, 'usr_b'));
      expect((await row('target000001'))!.status).toBe('unplayable');
    });

    it('validates the id, the signal and the watch time, and answers 404 for an unknown short', async () => {
      expect((await call(env, 'POST', '/api/shorts/bad%20id/signal', { cookie, json: { signal: 'view' } })).status).toBe(400);
      expect((await signal('target000001', { signal: 'nope' })).status).toBe(400);
      expect((await signal('target000001', {})).status).toBe(400);
      expect((await signal('target000001', { signal: 'view', watch_ms: -1 })).status).toBe(400);
      expect((await signal('target000001', { signal: 'view', watch_ms: 1.5 })).status).toBe(400);
      expect((await signal('target000001', { signal: 'view', watch_ms: '5' })).status).toBe(400);
      expect((await signal('target000001', { signal: 'view', watch_ms: 9_999_999 })).status).toBe(400);
      expect((await call(env, 'POST', '/api/shorts/target000001/signal', { cookie, raw: '{bad' })).status).toBe(400);
      expect((await signal('nosuchshort1', { signal: 'view' })).status).toBe(404);
      expect(Number((await env.DB.prepare('SELECT COUNT(*) AS c FROM short_signals').first<any>()).c)).toBe(0);
    });

    it('is rate limited', async () => {
      let last = 200;
      for (let i = 0; i < 245; i++) last = (await signal('target000001', { signal: 'view', watch_ms: 1 })).status;
      expect(last).toBe(429);
      clearRateLimits();
      let listLast = 200;
      for (let i = 0; i < 62; i++) listLast = (await list()).status;
      expect(listLast).toBe(429);
    });

    it('removing an account removes its signals and interests', async () => {
      await signal('target000001', { signal: 'like' });
      await env.DB.prepare('PRAGMA foreign_keys = ON').run();
      await env.DB.prepare('DELETE FROM users WHERE id = ?').bind('usr_a').run();
      expect(Number((await env.DB.prepare('SELECT COUNT(*) AS c FROM short_signals').first<any>()).c)).toBe(0);
      expect(Number((await env.DB.prepare('SELECT COUNT(*) AS c FROM short_interests').first<any>()).c)).toBe(0);
    });
  });
});

describe('the scheduled job', () => {
  it('runs the Shorts ingest, and a failing provider does not stop the other jobs', async () => {
    const env = await makeEnv({ YOUTUBE_API_KEY: 'k' });
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 500 }));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(worker.scheduled({} as never, env, {} as never)).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalled();
    expect(err.mock.calls.some((c) => String(c[0]).includes('[cron] shorts failed'))).toBe(true);
    spy.mockRestore();
    err.mockRestore();
  });
});
