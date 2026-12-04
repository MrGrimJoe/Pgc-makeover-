/**
 *   GET  /api/shorts                 the next page of ranked, unseen shorts for this person
 *   POST /api/shorts/:id/signal      { signal: view|like|unlike|skip|report|unplayable, watch_ms? }
 *
 * The ranking lives in shared/shorts.ts. This module reads the person's interests and the current trends, asks the
 * database for a bounded pool of candidates, ranks it, and records reactions. Reactions teach the Shorts interests;
 * nothing here touches the student feed's tables except reading topic signals and trends for a cold start.
 */
import type { D1Database } from '@cloudflare/workers-types';
import type { Env } from '../types.ts';
import { authenticateRequest } from '../auth.ts';
import { jsonResponse } from '../http.ts';
import { checkRateLimit } from '../rate-limit.ts';
import { computeDecayedWeight } from '../ranking/decay.ts';
import {
  SHORT_CANDIDATE_POOL,
  SHORT_ID_RE,
  SHORT_INTEREST_MAX,
  SHORT_INTEREST_MIN,
  SHORT_REPORTS_TO_HIDE,
  SHORT_TOPIC_SLUGS,
  SHORT_UNPLAYABLE_TO_DROP,
  SHORTS_PAGE_SIZE,
  interestDelta,
  isShortSignal,
  rankShorts,
  type ShortItem,
  type ShortSignal,
  type ShortsResponse,
} from '../../shared/shorts.ts';

export const SHORTS_LIST_LIMIT = { max: 60, windowMs: 60_000 };
export const SHORTS_SIGNAL_LIMIT = { max: 240, windowMs: 60_000 };
/** A feed topic's weight counts this much towards a Shorts topic the person has not reacted to yet. */
const FEED_COLD_START_SHARE = 0.5;

/** A row as stored: `tags` is a JSON string. */
interface StoredShort {
  id: string;
  title: string;
  channel_title: string;
  duration_s: number;
  tags: string;
  published_at: string | null;
  fetched_at: string;
  likes_count: number;
  views_count: number;
  skips_count: number;
}
/** The same row with tags parsed, which is what the ranking reads. */
type ParsedShort = Omit<StoredShort, 'tags'> & { tags: string[] };

const parse = (r: StoredShort): ParsedShort => ({ ...r, tags: parseTags(r.tags) });

function parseTags(raw: string): string[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 4) : [];
  } catch {
    return [];
  }
}

function decayed(weight: number, updatedAt: string, nowMs: number): number {
  return computeDecayedWeight(weight, updatedAt, nowMs);
}

/** Short interests, plus half of what the person's feed activity says for topics they have not reacted to here. */
async function loadInterests(db: D1Database, userId: string, nowMs: number): Promise<Map<string, number>> {
  const [own, feed] = await Promise.all([
    db.prepare('SELECT topic, weight, updated_at FROM short_interests WHERE user_id = ?').bind(userId).all<{ topic: string; weight: number; updated_at: string }>(),
    db
      .prepare('SELECT t.slug, s.weight, s.updated_at FROM user_topic_signals s JOIN topics t ON t.id = s.topic_id WHERE s.user_id = ?')
      .bind(userId)
      .all<{ slug: string; weight: number; updated_at: string }>(),
  ]);
  const out = new Map<string, number>();
  for (const r of own.results || []) out.set(r.topic, decayed(r.weight, r.updated_at, nowMs));
  for (const r of feed.results || []) {
    const slug = r.slug.toLowerCase();
    if (SHORT_TOPIC_SLUGS.has(slug) && !out.has(slug)) out.set(slug, FEED_COLD_START_SHARE * decayed(r.weight, r.updated_at, nowMs));
  }
  return out;
}

async function loadTrends(db: D1Database): Promise<Map<string, number>> {
  const res = await db
    .prepare("SELECT t.slug, ts.score FROM trend_snapshots ts JOIN topics t ON t.id = ts.topic_id WHERE ts.window = '24h' ORDER BY ts.score DESC LIMIT 20")
    .all<{ slug: string; score: number }>();
  const rows = (res.results || []).filter((r) => SHORT_TOPIC_SLUGS.has(r.slug.toLowerCase()));
  const max = Math.max(0, ...rows.map((r) => Number(r.score)));
  const out = new Map<string, number>();
  if (max > 0) for (const r of rows) out.set(r.slug.toLowerCase(), Number(r.score) / max);
  return out;
}

const COLUMNS = 'id, title, channel_title, duration_s, tags, published_at, fetched_at, likes_count, views_count, skips_count';

function toItem(r: ParsedShort): ShortItem {
  return { id: r.id, title: r.title, channel_title: r.channel_title, duration_s: r.duration_s, tags: r.tags, published_at: r.published_at };
}

export async function listShorts(env: Env, userId: string, nowMs = Date.now()): Promise<ShortsResponse> {
  const nowIso = new Date(nowMs).toISOString();
  const [fresh, interests, trends] = await Promise.all([
    env.DB
      .prepare(
        `SELECT ${COLUMNS} FROM shorts s
         WHERE s.status = 'active' AND s.expires_at > ?
           AND NOT EXISTS (SELECT 1 FROM short_signals g WHERE g.short_id = s.id AND g.user_id = ?)
         ORDER BY s.fetched_at DESC LIMIT ?`,
      )
      .bind(nowIso, userId, SHORT_CANDIDATE_POOL)
      .all<StoredShort>(),
    loadInterests(env.DB, userId, nowMs),
    loadTrends(env.DB),
  ]);
  const pool = (fresh.results || []).map(parse);
  const day = nowIso.slice(0, 10);
  let items = rankShorts(pool, { nowMs, interests, trends, seed: `${userId}:${day}` }, SHORTS_PAGE_SIZE);

  // A small pool runs dry fast. Fill the page with shorts the person already watched (never ones they skipped,
  // reported or could not play), the longest ago first, so the section is not empty while the pool is thin.
  if (items.length < SHORTS_PAGE_SIZE) {
    const again = await env.DB
      .prepare(
        `SELECT ${COLUMNS} FROM shorts s JOIN short_signals g ON g.short_id = s.id AND g.user_id = ?
         WHERE s.status = 'active' AND s.expires_at > ? AND g.skipped = 0 AND g.reported = 0 AND g.unplayable = 0
         ORDER BY g.seen_at ASC LIMIT ?`,
      )
      .bind(userId, nowIso, SHORTS_PAGE_SIZE - items.length)
      .all<StoredShort>();
    items = [...items, ...(again.results || []).map(parse)];
  }
  return { configured: items.length > 0 || Boolean(env.YOUTUBE_API_KEY), items: items.map(toItem) };
}

export interface SignalInput {
  signal: ShortSignal;
  watchMs: number;
}

/** Records one reaction. Returns false when the short does not exist. */
export async function recordSignal(env: Env, userId: string, shortId: string, input: SignalInput, nowMs = Date.now()): Promise<boolean> {
  const db = env.DB;
  const short = await db.prepare('SELECT id, tags, duration_s, status, reports_count, unplayable_count FROM shorts WHERE id = ?').bind(shortId).first<{
    id: string;
    tags: string;
    duration_s: number;
    status: string;
    reports_count: number;
    unplayable_count: number;
  }>();
  if (!short) return false;
  const prev = await db
    .prepare('SELECT watch_ms, liked, skipped, reported, unplayable FROM short_signals WHERE user_id = ? AND short_id = ?')
    .bind(userId, shortId)
    .first<{ watch_ms: number; liked: number; skipped: number; reported: number; unplayable: number }>();
  const nowIso = new Date(nowMs).toISOString();
  const { signal } = input;

  const next = {
    watch_ms: Math.max(prev?.watch_ms ?? 0, input.watchMs),
    liked: signal === 'like' ? 1 : signal === 'unlike' ? 0 : prev?.liked ?? 0,
    skipped: signal === 'skip' ? 1 : prev?.skipped ?? 0,
    reported: signal === 'report' ? 1 : prev?.reported ?? 0,
    unplayable: signal === 'unplayable' ? 1 : prev?.unplayable ?? 0,
  };

  // Shared counters change only when this person's own flag changes, so repeating a call cannot move them
  const dViews = prev ? 0 : 1;
  const dLikes = next.liked - (prev?.liked ?? 0);
  const dSkips = next.skipped - (prev?.skipped ?? 0);
  const dReports = next.reported - (prev?.reported ?? 0);
  const dUnplayable = next.unplayable - (prev?.unplayable ?? 0);
  const reports = short.reports_count + dReports;
  const unplayable = short.unplayable_count + dUnplayable;
  let status = short.status;
  if (status === 'active' && reports >= SHORT_REPORTS_TO_HIDE) status = 'hidden';
  if (status === 'active' && unplayable >= SHORT_UNPLAYABLE_TO_DROP) status = 'unplayable';

  const stmts = [
    db
      .prepare(
        `INSERT INTO short_signals (user_id, short_id, seen_at, watch_ms, liked, skipped, reported, unplayable) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, short_id) DO UPDATE SET watch_ms = excluded.watch_ms, liked = excluded.liked, skipped = excluded.skipped, reported = excluded.reported, unplayable = excluded.unplayable`,
      )
      .bind(userId, shortId, nowIso, next.watch_ms, next.liked, next.skipped, next.reported, next.unplayable),
    db
      .prepare('UPDATE shorts SET views_count = views_count + ?, likes_count = MAX(0, likes_count + ?), skips_count = skips_count + ?, reports_count = reports_count + ?, unplayable_count = unplayable_count + ?, status = ? WHERE id = ?')
      .bind(dViews, dLikes, dSkips, dReports, dUnplayable, status, shortId),
  ];

  // What the person is into: a view counts once per extra watched share, so only the difference is added
  let delta = interestDelta(signal, next.watch_ms, short.duration_s);
  if (signal === 'view') delta -= interestDelta('view', prev?.watch_ms ?? 0, short.duration_s);
  if (signal === 'skip' && (prev?.skipped ?? 0) === 1) delta = 0;
  if (signal === 'report' && (prev?.reported ?? 0) === 1) delta = 0;
  if (signal === 'like' && (prev?.liked ?? 0) === 1) delta = 0;
  if (signal === 'unlike' && (prev?.liked ?? 0) === 0) delta = 0;
  const tags = parseTags(short.tags).filter((t) => SHORT_TOPIC_SLUGS.has(t));
  if (delta !== 0 && tags.length > 0) {
    const cur = await db
      .prepare(`SELECT topic, weight, updated_at FROM short_interests WHERE user_id = ? AND topic IN (${tags.map(() => '?').join(',')})`)
      .bind(userId, ...tags)
      .all<{ topic: string; weight: number; updated_at: string }>();
    const have = new Map((cur.results || []).map((r) => [r.topic, r]));
    const binds: unknown[] = [];
    for (const t of tags) {
      const row = have.get(t);
      const base = row ? decayed(row.weight, row.updated_at, nowMs) : 0;
      binds.push(userId, t, Math.max(SHORT_INTEREST_MIN, Math.min(SHORT_INTEREST_MAX, base + delta)), nowIso);
    }
    stmts.push(
      db
        .prepare(
          `INSERT INTO short_interests (user_id, topic, weight, updated_at) VALUES ${tags.map(() => '(?, ?, ?, ?)').join(', ')}
           ON CONFLICT(user_id, topic) DO UPDATE SET weight = excluded.weight, updated_at = excluded.updated_at`,
        )
        .bind(...binds),
    );
  }
  await db.batch(stmts);
  return true;
}

const LIST_ROUTE = '/api/shorts';
const SIGNAL_ROUTE = /^\/api\/shorts\/([^/]+)\/signal$/;

export async function handleShortsRoutes(request: Request, env: Env, pathname: string): Promise<Response | null> {
  const isList = pathname === LIST_ROUTE && request.method === 'GET';
  const signalMatch = SIGNAL_ROUTE.exec(pathname);
  if (!isList && !(signalMatch && request.method === 'POST')) return null;

  const auth = await authenticateRequest(request, env.DB);
  if (!auth) return jsonResponse({ error: 'Unauthorized' }, 401);

  if (isList) {
    const rate = await checkRateLimit(env.DB, `shorts:list:${auth.user.id}`, SHORTS_LIST_LIMIT.max, SHORTS_LIST_LIMIT.windowMs);
    if (!rate.allowed) return jsonResponse({ error: 'Too many requests. Try again shortly.' }, 429, { 'Retry-After': String(rate.retryAfterSeconds) });
    const body = await listShorts(env, auth.user.id);
    return jsonResponse(body, 200, { 'Cache-Control': 'private, no-store' });
  }

  const shortId = signalMatch![1]!;
  if (!SHORT_ID_RE.test(shortId)) return jsonResponse({ error: 'Invalid short id' }, 400);
  const rate = await checkRateLimit(env.DB, `shorts:signal:${auth.user.id}`, SHORTS_SIGNAL_LIMIT.max, SHORTS_SIGNAL_LIMIT.windowMs);
  if (!rate.allowed) return jsonResponse({ error: 'Too many requests. Try again shortly.' }, 429, { 'Retry-After': String(rate.retryAfterSeconds) });

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON' }, 400);
  }
  const b = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (!isShortSignal(b.signal)) return jsonResponse({ error: 'Validation failed: signal' }, 400);
  let watchMs = 0;
  if (b.watch_ms !== undefined) {
    if (typeof b.watch_ms !== 'number' || !Number.isInteger(b.watch_ms) || b.watch_ms < 0 || b.watch_ms > 600_000) {
      return jsonResponse({ error: 'Validation failed: watch_ms' }, 400);
    }
    watchMs = b.watch_ms;
  }
  const ok = await recordSignal(env, auth.user.id, shortId, { signal: b.signal, watchMs });
  if (!ok) return jsonResponse({ error: 'Short not found' }, 404);
  return jsonResponse({ success: true });
}
