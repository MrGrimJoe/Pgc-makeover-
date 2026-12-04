/**
 * Where Shorts come from. The Worker asks the provider's official API for ids and small metadata only; it never
 * fetches, stores or re-serves a video. The phone plays each one with the provider's embedded player.
 *
 * One provider today (YouTube Data API v3). `ShortsProvider` is the seam for others, and tests use a fake.
 * Quota (YouTube): search costs 100 units, videos.list costs 1, and the default allowance is 10,000 per day.
 */
import { SHORT_MAX_SECONDS } from '../../shared/shorts.ts';

export interface ShortCandidate {
  id: string;
  title: string;
  channel_title: string;
  duration_s: number;
  published_at: string | null;
}

export interface ShortsProvider {
  readonly name: string;
  /** Candidates for a search phrase that are fit to show: embeddable, public, short enough, not blocked in `region`. */
  search(query: string, max: number): Promise<ShortCandidate[]>;
  /** Re-reads known ids. Ids that are missing from the answer are gone, private or no longer embeddable. */
  verify(ids: string[]): Promise<Map<string, ShortCandidate>>;
}

/** "PT1M5S" -> 65. Returns null for anything that is not a plain ISO 8601 time duration. */
export function parseIsoDuration(iso: string): number | null {
  const m = /^P(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)$/.exec(iso);
  if (!m || (!m[1] && !m[2] && !m[3])) return null;
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

interface YtVideo {
  id?: string;
  snippet?: { title?: string; channelTitle?: string; publishedAt?: string; liveBroadcastContent?: string };
  contentDetails?: { duration?: string; regionRestriction?: { allowed?: string[]; blocked?: string[] } };
  status?: { embeddable?: boolean; privacyStatus?: string; madeForKids?: boolean; uploadStatus?: string };
}

const MIN_SECONDS = 5;

/** Pure: decides whether a provider video is fit to show, and turns it into a candidate. */
export function toCandidate(v: YtVideo, region: string): ShortCandidate | null {
  if (!v.id || !/^[A-Za-z0-9_-]{6,20}$/.test(v.id)) return null;
  const title = v.snippet?.title?.trim();
  const channel = v.snippet?.channelTitle?.trim();
  const seconds = parseIsoDuration(v.contentDetails?.duration ?? '');
  if (!title || !channel || seconds === null) return null;
  if (seconds < MIN_SECONDS || seconds > SHORT_MAX_SECONDS) return null;
  if (v.status?.embeddable !== true || v.status?.privacyStatus !== 'public') return null;
  if (v.status?.uploadStatus && v.status.uploadStatus !== 'processed') return null;
  // Content made for children carries data-collection limits in embeds; this is a student app, so leave it out.
  if (v.status?.madeForKids === true) return null;
  if (v.snippet?.liveBroadcastContent && v.snippet.liveBroadcastContent !== 'none') return null;
  const rr = v.contentDetails?.regionRestriction;
  if (rr?.blocked?.includes(region)) return null;
  if (rr?.allowed && !rr.allowed.includes(region)) return null;
  return { id: v.id, title: title.slice(0, 200), channel_title: channel.slice(0, 100), duration_s: seconds, published_at: v.snippet?.publishedAt ?? null };
}

export interface YouTubeProviderOptions {
  apiKey: string;
  /** ISO 3166-1 alpha-2. Videos blocked there are dropped and results lean towards it. */
  region?: string;
  fetchImpl?: typeof fetch;
}

const API = 'https://www.googleapis.com/youtube/v3';

export class YouTubeProvider implements ShortsProvider {
  readonly name = 'youtube';
  private readonly region: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: YouTubeProviderOptions) {
    this.region = (opts.region || 'PK').toUpperCase();
    this.fetchImpl = opts.fetchImpl ?? ((...a) => fetch(...a));
  }

  private async get(path: string, params: Record<string, string>): Promise<unknown> {
    const url = new URL(`${API}/${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set('key', this.opts.apiKey);
    const res = await this.fetchImpl(url.toString(), { headers: { Accept: 'application/json' } });
    if (!res.ok) {
      // Never put the key (it is in the URL) into an error message
      let reason = '';
      try {
        const body = (await res.json()) as { error?: { errors?: Array<{ reason?: string }> } };
        reason = body.error?.errors?.[0]?.reason ?? '';
      } catch {
        /* not JSON */
      }
      throw new Error(`YouTube ${path} failed (${res.status}${reason ? ' ' + reason : ''})`);
    }
    return res.json();
  }

  private async details(ids: string[]): Promise<ShortCandidate[]> {
    const out: ShortCandidate[] = [];
    for (let i = 0; i < ids.length; i += 50) {
      const body = (await this.get('videos', { part: 'snippet,contentDetails,status', id: ids.slice(i, i + 50).join(',') })) as { items?: YtVideo[] };
      for (const v of body.items ?? []) {
        const c = toCandidate(v, this.region);
        if (c) out.push(c);
      }
    }
    return out;
  }

  async search(query: string, max: number): Promise<ShortCandidate[]> {
    const body = (await this.get('search', {
      part: 'id',
      type: 'video',
      q: `${query} #shorts`,
      videoDuration: 'short',
      videoEmbeddable: 'true',
      safeSearch: 'strict',
      regionCode: this.region,
      maxResults: String(Math.min(50, Math.max(1, max))),
    })) as { items?: Array<{ id?: { videoId?: string } }> };
    const ids = [...new Set((body.items ?? []).map((i) => i.id?.videoId).filter((x): x is string => !!x))];
    return ids.length ? this.details(ids) : [];
  }

  async verify(ids: string[]): Promise<Map<string, ShortCandidate>> {
    const found = ids.length ? await this.details(ids) : [];
    return new Map(found.map((c) => [c.id, c]));
  }
}
