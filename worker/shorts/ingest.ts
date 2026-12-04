/**
 * The hourly Shorts job: ask the provider about ONE topic (the one asked longest ago, skipping topics whose pool is
 * already full), store ids and metadata, re-check a slice of old rows, and delete rows past their keep-until date.
 * One search is 100 provider units, so at most 24 a day is about 2,400 of the default 10,000.
 *
 * Only metadata is stored. No video is downloaded, copied or served from here.
 */
import type { D1Database } from '@cloudflare/workers-types';
import type { Env } from '../types.ts';
import { assessSpam, SPAM_SCORE_THRESHOLD } from '../content/spam.ts';
import { SHORT_METADATA_TTL_MS, SHORT_TOPICS, tagsForShort } from '../../shared/shorts.ts';
import { YouTubeProvider, type ShortCandidate, type ShortsProvider } from './provider.ts';

/** A topic with this many playable shorts waiting is skipped, so the quota goes where the pool is thin. */
export const POOL_TARGET_PER_TOPIC = 60;
export const SEARCH_RESULTS = 25;
/** Rows older than this get re-checked (deleted, made private, no longer embeddable). */
export const RECHECK_AFTER_MS = 20 * 24 * 60 * 60 * 1000;
export const RECHECK_BATCH = 50;
const ROWS_PER_STATEMENT = 10; // 10 columns bound per row, D1 allows 100 bound parameters

export function providerFromEnv(env: Env, fetchImpl?: typeof fetch): ShortsProvider | null {
  if (!env.YOUTUBE_API_KEY) return null;
  return new YouTubeProvider({ apiKey: env.YOUTUBE_API_KEY, region: env.SHORTS_REGION, fetchImpl });
}

export interface IngestResult {
  ran: boolean;
  topic?: string;
  query?: string;
  added?: number;
  refreshed?: number;
  gone?: number;
  deleted?: number;
  reason?: string;
}

async function pickTopic(db: D1Database, nowMs: number): Promise<{ slug: string; query: string } | null> {
  const logs = await db.prepare('SELECT topic, last_run_at FROM shorts_ingest_log').all<{ topic: string; last_run_at: string }>();
  const lastRun = new Map((logs.results || []).map((r) => [r.topic, r.last_run_at]));
  const pool = await db
    .prepare("SELECT tags FROM shorts WHERE status = 'active'")
    .all<{ tags: string }>();
  const counts = new Map<string, number>();
  for (const r of pool.results || []) {
    try {
      const lead = (JSON.parse(r.tags) as string[])[0];
      if (lead) counts.set(lead, (counts.get(lead) ?? 0) + 1);
    } catch {
      /* ignore a bad row */
    }
  }
  const open = SHORT_TOPICS.filter((t) => (counts.get(t.slug) ?? 0) < POOL_TARGET_PER_TOPIC);
  if (open.length === 0) return null;
  // Never asked first, then the one asked longest ago
  open.sort((a, b) => (lastRun.get(a.slug) ?? '').localeCompare(lastRun.get(b.slug) ?? ''));
  const topic = open[0]!;
  // Topics with two phrases alternate by the hour, so both get used over time
  const query = topic.queries[Math.floor(nowMs / 3_600_000) % topic.queries.length]!;
  return { slug: topic.slug, query };
}

async function store(db: D1Database, topicSlug: string, found: ShortCandidate[], nowMs: number): Promise<number> {
  const rows = found.filter((c) => assessSpam(c.title).score < SPAM_SCORE_THRESHOLD);
  if (rows.length === 0) return 0;
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + SHORT_METADATA_TTL_MS).toISOString();
  const existing = new Set<string>();
  for (let i = 0; i < rows.length; i += 90) {
    const chunk = rows.slice(i, i + 90);
    const r = await db.prepare(`SELECT id FROM shorts WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk.map((c) => c.id)).all<{ id: string }>();
    for (const x of r.results || []) existing.add(x.id);
  }
  const fresh = rows.filter((c) => !existing.has(c.id));
  const stmts: ReturnType<D1Database['prepare']>[] = [];
  for (let i = 0; i < fresh.length; i += ROWS_PER_STATEMENT) {
    const chunk = fresh.slice(i, i + ROWS_PER_STATEMENT);
    const binds: unknown[] = [];
    for (const c of chunk) {
      binds.push(c.id, 'youtube', c.title, c.channel_title, c.duration_s, JSON.stringify(tagsForShort(c.title, topicSlug)), c.published_at, nowIso, expiresIso, 'active');
    }
    stmts.push(
      db
        .prepare(`INSERT OR IGNORE INTO shorts (id, source, title, channel_title, duration_s, tags, published_at, fetched_at, expires_at, status) VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`)
        .bind(...binds),
    );
  }
  if (stmts.length) await db.batch(stmts);
  return fresh.length;
}

/** Re-reads old rows: still playable gets a fresh keep-until date, gone gets marked unplayable. */
async function recheck(db: D1Database, provider: ShortsProvider, nowMs: number): Promise<{ refreshed: number; gone: number }> {
  const cutoff = new Date(nowMs - RECHECK_AFTER_MS).toISOString();
  const old = await db
    .prepare("SELECT id FROM shorts WHERE status = 'active' AND fetched_at < ? ORDER BY fetched_at ASC LIMIT ?")
    .bind(cutoff, RECHECK_BATCH)
    .all<{ id: string }>();
  const ids = (old.results || []).map((r) => r.id);
  if (ids.length === 0) return { refreshed: 0, gone: 0 };
  const still = await provider.verify(ids);
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + SHORT_METADATA_TTL_MS).toISOString();
  const stmts = ids.map((id) => {
    const c = still.get(id);
    return c
      ? db.prepare('UPDATE shorts SET title = ?, channel_title = ?, duration_s = ?, fetched_at = ?, expires_at = ? WHERE id = ?').bind(c.title, c.channel_title, c.duration_s, nowIso, expiresIso, id)
      : db.prepare("UPDATE shorts SET status = 'unplayable' WHERE id = ?").bind(id);
  });
  await db.batch(stmts);
  return { refreshed: still.size, gone: ids.length - still.size };
}

/** Rows past their keep-until date go, and so do the people's signals for them (foreign key cascade). */
export async function deleteExpiredShorts(db: D1Database, nowMs = Date.now()): Promise<number> {
  const res = await db.prepare('DELETE FROM shorts WHERE expires_at <= ?').bind(new Date(nowMs).toISOString()).run();
  return res.meta?.changes ?? 0;
}

export async function runShortsIngest(env: Env, opts: { provider?: ShortsProvider | null; nowMs?: number } = {}): Promise<IngestResult> {
  const provider = opts.provider === undefined ? providerFromEnv(env) : opts.provider;
  if (!provider) return { ran: false, reason: 'no provider key set' };
  const nowMs = opts.nowMs ?? Date.now();
  const deleted = await deleteExpiredShorts(env.DB, nowMs);

  const pick = await pickTopic(env.DB, nowMs);
  let added = 0;
  if (pick) {
    const found = await provider.search(pick.query, SEARCH_RESULTS);
    added = await store(env.DB, pick.slug, found, nowMs);
    await env.DB
      .prepare('INSERT INTO shorts_ingest_log (topic, last_run_at, last_added) VALUES (?, ?, ?) ON CONFLICT(topic) DO UPDATE SET last_run_at = excluded.last_run_at, last_added = excluded.last_added')
      .bind(pick.slug, new Date(nowMs).toISOString(), added)
      .run();
  }
  const { refreshed, gone } = await recheck(env.DB, provider, nowMs);
  return { ran: true, topic: pick?.slug, query: pick?.query, added, refreshed, gone, deleted, reason: pick ? undefined : 'every topic pool is full' };
}
