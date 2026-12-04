import { describe, it, expect } from 'vitest';
import {
  EMBED_ORIGIN,
  PLAYING,
  SKIP_UNDER_MS,
  WatchTimer,
  commandMessage,
  embedUrl,
  isFatalPlayerError,
  leaveSignal,
  listeningMessage,
  parsePlayerMessage,
  thumbUrl,
} from '../src/lib/shorts-player.ts';
import { mergeShorts } from '../src/lib/shorts-api.ts';
import type { ShortItem } from '../shared/shorts.ts';

describe('embed address', () => {
  it('uses the privacy-enhanced host, starts muted, plays inline, and allows the page to control it', () => {
    const u = new URL(embedUrl('abcdefghijk', 'https://app.example'));
    expect(u.origin).toBe(EMBED_ORIGIN);
    expect(u.pathname).toBe('/embed/abcdefghijk');
    expect(u.searchParams.get('autoplay')).toBe('1');
    expect(u.searchParams.get('mute')).toBe('1');
    expect(u.searchParams.get('playsinline')).toBe('1');
    expect(u.searchParams.get('enablejsapi')).toBe('1');
    expect(u.searchParams.get('origin')).toBe('https://app.example');
    expect(u.searchParams.get('loop')).toBe('1');
    expect(u.searchParams.get('playlist')).toBe('abcdefghijk');
  });

  it('cannot be turned into another address by a hostile id', () => {
    const u = new URL(embedUrl('../../evil?x=1#', 'https://app.example'));
    expect(u.origin).toBe(EMBED_ORIGIN);
    // the whole id stays inside ONE path segment (its slashes and dots are encoded), so it cannot climb out of /embed/
    expect(u.pathname.split('/')).toHaveLength(3);
    expect(u.pathname.startsWith('/embed/')).toBe(true);
    expect(u.search).not.toContain('x=1');
    expect(u.hash).toBe('');
    expect(new URL(thumbUrl('a/b?c')).origin).toBe('https://i.ytimg.com');
  });
});

describe('messages from the embedded player', () => {
  it('reads state changes in every shape the player uses', () => {
    expect(parsePlayerMessage(JSON.stringify({ event: 'onStateChange', info: 1 }))).toEqual({ kind: 'state', state: PLAYING });
    expect(parsePlayerMessage({ event: 'onStateChange', info: 2 })).toEqual({ kind: 'state', state: 2 });
    expect(parsePlayerMessage(JSON.stringify({ event: 'infoDelivery', info: { playerState: 3, currentTime: 1 } }))).toEqual({ kind: 'state', state: 3 });
  });
  it('reads errors', () => {
    expect(parsePlayerMessage(JSON.stringify({ event: 'onError', info: 150 }))).toEqual({ kind: 'error', code: 150 });
  });
  it('ignores everything else without throwing', () => {
    for (const junk of ['not json', '', '{}', 'null', '5', null, undefined, 42, [], { event: 'onStateChange', info: 'x' }, { event: 'infoDelivery', info: null }, { event: 'infoDelivery', info: { playerState: 'x' } }, { event: 'other', info: 1 }]) {
      expect(parsePlayerMessage(junk)).toBeNull();
    }
  });
  it('treats only the codes that mean "will not play" as fatal', () => {
    for (const c of [2, 5, 100, 101, 150, 153]) expect(isFatalPlayerError(c)).toBe(true);
    for (const c of [0, 1, 3, 99, 200]) expect(isFatalPlayerError(c)).toBe(false);
  });
  it('builds the messages the player expects', () => {
    expect(JSON.parse(listeningMessage())).toMatchObject({ event: 'listening', channel: 'widget' });
    expect(JSON.parse(commandMessage('unMute'))).toEqual({ event: 'command', func: 'unMute', args: [] });
  });
});

describe('WatchTimer', () => {
  it('adds up only the time spent playing', () => {
    let now = 1000;
    const t = new WatchTimer(() => now);
    expect(t.ms()).toBe(0);
    t.setPlaying(true);
    now += 3000;
    expect(t.ms()).toBe(3000); // still running
    t.setPlaying(false);
    now += 10_000; // paused or off screen
    expect(t.ms()).toBe(3000);
    t.setPlaying(true);
    t.setPlaying(true); // a repeated "playing" must not restart the clock
    now += 2000;
    t.setPlaying(false);
    t.setPlaying(false);
    expect(t.ms()).toBe(5000);
    t.reset();
    expect(t.ms()).toBe(0);
  });
});

describe('what leaving a short tells the server', () => {
  it('a quick flick past is a skip, a real watch is a view', () => {
    expect(leaveSignal(300, false)).toEqual({ signal: 'skip', watch_ms: 300 });
    expect(leaveSignal(SKIP_UNDER_MS, false)).toEqual({ signal: 'view', watch_ms: SKIP_UNDER_MS });
    expect(leaveSignal(12_345.6, false)).toEqual({ signal: 'view', watch_ms: 12_346 });
  });
  it('a short the person liked is never counted as a skip', () => {
    expect(leaveSignal(100, true).signal).toBe('view');
  });
  it('stays inside what the server accepts', () => {
    expect(leaveSignal(99_999_999, false).watch_ms).toBe(600_000);
    expect(leaveSignal(-5, false).watch_ms).toBe(0);
  });
});

describe('mergeShorts', () => {
  const s = (id: string): ShortItem => ({ id, title: id, channel_title: 'c', duration_s: 10, tags: [], published_at: null });
  it('adds new shorts at the end and never repeats one', () => {
    expect(mergeShorts([s('a'), s('b')], [s('b'), s('c'), s('c')]).map((x) => x.id)).toEqual(['a', 'b', 'c']);
    expect(mergeShorts([], []).length).toBe(0);
  });
});
