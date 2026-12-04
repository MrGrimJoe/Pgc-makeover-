/**
 * Pure helpers for the Shorts page: the embed address, the messages the embedded player sends and understands, and
 * a timer that adds up how long a short was actually playing. Nothing here touches the network or the DOM.
 *
 * The video is always played by the provider's own embedded player (an iframe). Nothing is downloaded or re-hosted.
 */

/** Privacy-enhanced embed host: no cookies from the provider until the person plays something. */
export const EMBED_ORIGIN = 'https://www.youtube-nocookie.com';
export const THUMB_ORIGIN = 'https://i.ytimg.com';

export function embedUrl(id: string, pageOrigin: string): string {
  const p = new URLSearchParams({
    autoplay: '1',
    mute: '1', // phones only autoplay muted; the Sound button unmutes after a tap
    playsinline: '1',
    controls: '0',
    rel: '0',
    modestbranding: '1',
    loop: '1',
    playlist: id, // looping needs the id as a one-item playlist
    fs: '0',
    iv_load_policy: '3',
    disablekb: '1',
    enablejsapi: '1',
    origin: pageOrigin,
  });
  return `${EMBED_ORIGIN}/embed/${encodeURIComponent(id)}?${p.toString()}`;
}

export function thumbUrl(id: string): string {
  return `${THUMB_ORIGIN}/vi/${encodeURIComponent(id)}/hqdefault.jpg`;
}

/** Player states as the embed reports them. */
export const PLAYING = 1;
export const PAUSED = 2;
export const BUFFERING = 3;
export const ENDED = 0;

/** Errors that mean this video will not play for anyone here: bad id, not embeddable, removed, private, blocked. */
const FATAL_ERRORS = new Set([2, 5, 100, 101, 150, 153]);
export const isFatalPlayerError = (code: number): boolean => FATAL_ERRORS.has(code);

export type PlayerMessage = { kind: 'state'; state: number } | { kind: 'error'; code: number };

/** Reads one message from the embedded player. Anything that is not understood gives null. */
export function parsePlayerMessage(data: unknown): PlayerMessage | null {
  let m: unknown = data;
  if (typeof data === 'string') {
    try {
      m = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!m || typeof m !== 'object') return null;
  const o = m as { event?: unknown; info?: unknown };
  if (o.event === 'onStateChange' && typeof o.info === 'number') return { kind: 'state', state: o.info };
  if (o.event === 'onError' && typeof o.info === 'number') return { kind: 'error', code: o.info };
  if (o.event === 'infoDelivery' && o.info && typeof o.info === 'object') {
    const s = (o.info as { playerState?: unknown }).playerState;
    if (typeof s === 'number') return { kind: 'state', state: s };
  }
  return null;
}

/** What the page sends to the player: first "listening" (so it starts reporting), then commands. */
export const listeningMessage = (): string => JSON.stringify({ event: 'listening', id: 'pgc-short', channel: 'widget' });
export type PlayerCommand = 'playVideo' | 'pauseVideo' | 'mute' | 'unMute';
export const commandMessage = (func: PlayerCommand): string => JSON.stringify({ event: 'command', func, args: [] });

/** Adds up the time a short was really playing (not buffering, paused or off screen). */
export class WatchTimer {
  private total = 0;
  private since: number | null = null;
  constructor(private readonly now: () => number = () => Date.now()) {}

  setPlaying(playing: boolean): void {
    if (playing && this.since === null) this.since = this.now();
    if (!playing && this.since !== null) {
      this.total += this.now() - this.since;
      this.since = null;
    }
  }

  /** Milliseconds played so far, including the stretch still running. */
  ms(): number {
    return Math.round(this.total + (this.since !== null ? this.now() - this.since : 0));
  }

  reset(): void {
    this.total = 0;
    this.since = null;
  }
}

/** A short left before this long counts as a skip; after it, as a view with its watch time. */
export const SKIP_UNDER_MS = 2000;

/** The reaction to send when the person scrolls away. Time is capped at what the server accepts (10 minutes). */
export function leaveSignal(watchedMs: number, liked: boolean): { signal: 'view' | 'skip'; watch_ms: number } {
  const ms = Math.min(600_000, Math.max(0, Math.round(watchedMs)));
  return ms < SKIP_UNDER_MS && !liked ? { signal: 'skip', watch_ms: ms } : { signal: 'view', watch_ms: ms };
}
