/**
 * Shorts: a separate scroll of streamed videos. Nothing here is a video file; a short is an id plus small metadata,
 * and the phone plays it with the provider's own embedded player. Shared by the Worker (ingest, ranking, routes)
 * and the phone (page, types). Everything in this file is pure so it can be unit tested.
 */

/** Longest clip kept. The ingest job drops anything longer. */
export const SHORT_MAX_SECONDS = 60;
/** The provider lets metadata be kept for 30 days at most; after that a row is refreshed or dropped. */
export const SHORT_METADATA_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Shorts per answer from GET /api/shorts. */
export const SHORTS_PAGE_SIZE = 8;
/** A short reported by this many different people is hidden until an admin looks at it. */
export const SHORT_REPORTS_TO_HIDE = 3;
/** A short the player refused (deleted, private, not embeddable) this many times is marked unplayable. */
export const SHORT_UNPLAYABLE_TO_DROP = 2;
/** How many of the newest candidates the ranking considers per request. */
export const SHORT_CANDIDATE_POOL = 200;
/** Bounds for a stored interest weight, so one binge cannot dominate for weeks. */
export const SHORT_INTEREST_MIN = -6;
export const SHORT_INTEREST_MAX = 12;

export interface ShortTopic {
  /** Same slug as the matching feed topic where one exists, so cold-start interest can be read from the feed. */
  slug: string;
  label: string;
  /** What the ingest job asks the provider for. */
  queries: string[];
  /** Whole words that put a short in this topic when they appear in its title. */
  keywords: string[];
}

export const SHORT_TOPICS: readonly ShortTopic[] = [
  { slug: 'technology', label: 'Technology', queries: ['tech tips', 'coding for beginners'], keywords: ['tech', 'code', 'coding', 'software', 'programming', 'phone', 'laptop'] },
  { slug: 'artificial-intelligence', label: 'AI', queries: ['AI tools'], keywords: ['ai', 'chatgpt', 'machine learning'] },
  { slug: 'academics', label: 'Study', queries: ['study tips', 'exam preparation'], keywords: ['study', 'exam', 'exams', 'homework', 'notes', 'revision'] },
  { slug: 'career-jobs', label: 'Career', queries: ['internship advice', 'career tips'], keywords: ['career', 'job', 'jobs', 'internship', 'resume', 'cv', 'interview'] },
  { slug: 'campus-life', label: 'Campus life', queries: ['college life', 'university vlog'], keywords: ['campus', 'college', 'university', 'hostel', 'dorm'] },
  { slug: 'food-dining', label: 'Food', queries: ['street food', 'easy recipes'], keywords: ['food', 'recipe', 'recipes', 'cooking', 'biryani', 'snack'] },
  { slug: 'sports-fitness', label: 'Sports and fitness', queries: ['gym workout', 'football skills'], keywords: ['gym', 'workout', 'fitness', 'football', 'soccer', 'sports'] },
  { slug: 'cricket', label: 'Cricket', queries: ['cricket highlights'], keywords: ['cricket', 'psl', 'wicket', 'batting', 'bowling'] },
  { slug: 'music-arts', label: 'Music and art', queries: ['music cover', 'art timelapse'], keywords: ['music', 'song', 'cover', 'guitar', 'art', 'drawing', 'painting'] },
  { slug: 'design', label: 'Design', queries: ['graphic design tips'], keywords: ['design', 'logo', 'figma', 'photoshop'] },
  { slug: 'fashion', label: 'Fashion', queries: ['fashion tips'], keywords: ['fashion', 'outfit', 'style', 'sneakers'] },
  { slug: 'comedy', label: 'Comedy', queries: ['funny skits'], keywords: ['funny', 'comedy', 'skit', 'prank', 'meme', 'memes'] },
  { slug: 'gaming', label: 'Gaming', queries: ['gaming clips'], keywords: ['game', 'gaming', 'gameplay', 'minecraft', 'valorant', 'pubg'] },
  { slug: 'science', label: 'Science', queries: ['science experiments'], keywords: ['science', 'experiment', 'physics', 'chemistry', 'space'] },
  { slug: 'motivation', label: 'Motivation', queries: ['motivation for students'], keywords: ['motivation', 'motivational', 'mindset', 'discipline', 'habits'] },
  { slug: 'travel', label: 'Travel', queries: ['Pakistan travel'], keywords: ['travel', 'trip', 'hunza', 'northern', 'mountains'] },
];

export const SHORT_TOPIC_SLUGS: ReadonlySet<string> = new Set(SHORT_TOPICS.map((t) => t.slug));

export function isShortTopic(slug: unknown): slug is string {
  return typeof slug === 'string' && SHORT_TOPIC_SLUGS.has(slug);
}

/**
 * Topic slugs for a short: the topic whose query found it plus any topic whose keyword appears as a whole word in
 * the title. At most 4, the seed first. Titles are free text from strangers, so only the fixed list ever comes out.
 */
export function tagsForShort(title: string, seedSlug?: string): string[] {
  const words = new Set(title.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const out: string[] = [];
  if (seedSlug && SHORT_TOPIC_SLUGS.has(seedSlug)) out.push(seedSlug);
  for (const topic of SHORT_TOPICS) {
    if (out.length >= 4) break;
    if (!out.includes(topic.slug) && topic.keywords.some((k) => words.has(k))) out.push(topic.slug);
  }
  return out;
}

/** What the phone gets for each short. No counters, no moderation fields. */
export interface ShortItem {
  id: string;
  title: string;
  channel_title: string;
  duration_s: number;
  tags: string[];
  published_at: string | null;
}

export interface ShortsResponse {
  /** False when no provider key is set on the server: the page then shows "coming soon" instead of an error. */
  configured: boolean;
  items: ShortItem[];
}

export type ShortSignal = 'view' | 'like' | 'unlike' | 'skip' | 'report' | 'unplayable';
export const SHORT_SIGNALS: readonly ShortSignal[] = ['view', 'like', 'unlike', 'skip', 'report', 'unplayable'];

export function isShortSignal(v: unknown): v is ShortSignal {
  return typeof v === 'string' && (SHORT_SIGNALS as readonly string[]).includes(v);
}

/** Provider ids are 11 characters of letters, digits, dash and underscore; anything else is not one. */
export const SHORT_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;

// ------------------------------------------------------------------------------------------------ ranking

export const SHORT_WEIGHTS = {
  /** What the person has shown they like (decayed weights over the short's topics). */
  INTEREST: 0.45,
  /** How hot the short's topics are with students right now. */
  TREND: 0.15,
  /** Newer uploads first, slowly. */
  FRESH: 0.1,
  /** Everyone's reactions: likes against views, skips against views. */
  QUALITY: 0.2,
  /** A fixed share for things the person has not shown interest in, so the scroll does not narrow to one topic. */
  EXPLORE: 0.1,
} as const;

export interface RankCandidate {
  id: string;
  channel_title: string;
  tags: string[];
  published_at: string | null;
  fetched_at: string;
  likes_count: number;
  views_count: number;
  skips_count: number;
}

export interface RankContext {
  nowMs: number;
  /** topic slug -> current (already decayed) weight for this person. Missing means no signal. */
  interests: ReadonlyMap<string, number>;
  /** topic slug -> 0..1. */
  trends: ReadonlyMap<string, number>;
  /** Changes daily and per person, so exploration differs between people and days but not between reloads. */
  seed: string;
}

/** Small deterministic hash to a number in [0, 1). FNV-1a. */
export function unitHash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h >>> 0) / 4294967296;
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

export function scoreShort(c: RankCandidate, ctx: RankContext): number {
  // Interest: the strongest matching topic counts most, the rest add a little. Scaled so +6 is "clearly into it".
  const weights = c.tags.map((t) => ctx.interests.get(t) ?? 0).sort((a, b) => b - a);
  const interest = clamp(((weights[0] ?? 0) + 0.25 * weights.slice(1).reduce((a, b) => a + b, 0)) / 6, -1, 1);

  const trend = c.tags.reduce((m, t) => Math.max(m, ctx.trends.get(t) ?? 0), 0);

  const publishedMs = Date.parse(c.published_at ?? c.fetched_at);
  const ageDays = Number.isFinite(publishedMs) ? Math.max(0, (ctx.nowMs - publishedMs) / 86_400_000) : 30;
  const fresh = Math.pow(0.5, ageDays / 30); // a month-old short keeps half its freshness

  // Quality: smoothed so one like on one view is not "100% loved". 5 pseudo-views of neutral reaction.
  const views = c.views_count + 5;
  const quality = clamp((c.likes_count - 1.5 * c.skips_count) / views + 0.5, 0, 1);

  // Exploration only helps topics the person has no signal for, so it never fights what they like.
  const known = c.tags.some((t) => (ctx.interests.get(t) ?? 0) > 1);
  const explore = known ? 0 : unitHash(`${ctx.seed}:${c.id}`);

  return (
    SHORT_WEIGHTS.INTEREST * interest +
    SHORT_WEIGHTS.TREND * trend +
    SHORT_WEIGHTS.FRESH * fresh +
    SHORT_WEIGHTS.QUALITY * quality +
    SHORT_WEIGHTS.EXPLORE * explore
  );
}

/**
 * Best first, with variety: never more than `maxPerChannel` from one channel and never the same lead topic more
 * than `maxPerTopic` times in a page. Items that would break a limit are skipped, not dropped from the pool: if the
 * page is not full after one pass the topic limit is relaxed first, then the channel limit, in score order.
 */
export function rankShorts<T extends RankCandidate>(
  candidates: readonly T[],
  ctx: RankContext,
  limit: number,
  opts: { maxPerChannel?: number; maxPerTopic?: number } = {},
): T[] {
  const maxPerChannel = opts.maxPerChannel ?? 2;
  const maxPerTopic = opts.maxPerTopic ?? 3;
  const scored = candidates
    .map((c) => ({ c, s: scoreShort(c, ctx) }))
    .sort((a, b) => b.s - a.s || (a.c.id < b.c.id ? -1 : 1));
  const picked: T[] = [];
  const left: T[] = [];
  const perChannel = new Map<string, number>();
  const perTopic = new Map<string, number>();
  for (const { c } of scored) {
    const lead = c.tags[0] ?? '_';
    if (picked.length < limit && (perChannel.get(c.channel_title) ?? 0) < maxPerChannel && (perTopic.get(lead) ?? 0) < maxPerTopic) {
      picked.push(c);
      perChannel.set(c.channel_title, (perChannel.get(c.channel_title) ?? 0) + 1);
      perTopic.set(lead, (perTopic.get(lead) ?? 0) + 1);
    } else {
      left.push(c);
    }
  }
  // Page not full: relax the topic limit first (still honouring the channel limit), and only then both.
  for (const c of left) {
    if (picked.length >= limit) break;
    if ((perChannel.get(c.channel_title) ?? 0) < maxPerChannel) {
      picked.push(c);
      perChannel.set(c.channel_title, (perChannel.get(c.channel_title) ?? 0) + 1);
    }
  }
  for (const c of left) {
    if (picked.length >= limit) break;
    if (!picked.includes(c)) picked.push(c);
  }
  return picked;
}

/** The interest change for one reaction. Watching to the end counts a little, a like a lot, a skip pushes down. */
export function interestDelta(signal: ShortSignal, watchMs: number, durationS: number): number {
  switch (signal) {
    case 'like':
      return 3;
    case 'unlike':
      return -3;
    case 'skip':
      return watchMs < 2000 ? -1.5 : -0.5;
    case 'report':
      return -4;
    case 'view': {
      const share = durationS > 0 ? watchMs / (durationS * 1000) : 0;
      return share >= 0.8 ? 1 : share >= 0.4 ? 0.4 : 0;
    }
    default:
      return 0;
  }
}
