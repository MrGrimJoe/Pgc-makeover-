import { describe, it, expect } from 'vitest';
import {
  EMBED_ORIGIN,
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
  it('uses the privacy-enhanced host and the settings a muted, looping, controls-free short needs', () => {
    const u = new URL(embedUrl('abcdefghijk', 'https://app.example'));
    expect(u.origin).toBe(EMBED_ORIGIN);
    expect(u.pathname).toBe('/embed/abcdefghijk');
    const p = u.searchParams;
    expect(p.get('autoplay')).toBe('1');
    expect(p.get('mute')).toBe('1');
    expect(p.get('playsinline')).toBe('1');
    expect(p.get('controls')).toBe('0');
    expect(p.get('loop')).toBe('1');
    expect(p.get('playlist')).toBe('abcdefghijk');
    expect(p.get('enablejsapi')).toBe('1');
    expect(p.get('origin')).toBe('https://app.example');
  });

  it('cannot be steered somewhere else by a hostile id', () => {
    const u = new URL(embedUrl('../evil?x=1#', 'https://app.example'));
    expect(u.origin).toBe(EMBED_ORIGIN);
    expect(u.pathname.startsWith('/embed/')).toBe(true);
    expect(u.pathname.split('/')).toHaveLength(3); // /embed/<one encoded segment>, no extra path or query
    expect(u.search.includes('x=1')).toBe(false);
    expect(new URL(thumbUrl('a/b?c')).origin).toBe('https://i.ytimg.com');
  });
});

describe('messages from the player', () => {
  it('reads state changes, info deliveries and errors, as objects or JSON text', () => {
    expect(parsePlayerMessage('{"event":"onStateChange","info":1}')).toEqual({ kind: 'state', state: 1 });
    expect(parsePlayerMessage({ event: 'onStateChange', info: 2 })).toEqual({ kind: 'state', state: 2 });
    expect(parsePlayerMessage('{"event":"infoDelivery","info":{"playerState":3,"currentTime":1}}')).toEqual({ kind: 'state', state: 3 });
    expect(parsePlayerMessage('{"event":"onError","info":150}')).toEqual({ kind: 'error', code: 150 });
  });
  it('ignores everything else without throwing', () => {
    for (const junk of [null, undefined, 5, 'not json', '{"event":"x"}', '{"event":"onError","info":"150"}', '{"event":"infoDelivery","info":{}}', [], '[]']) {
      expect(parsePlayerMessage(junk)).toBeNull();
    }
  });
  it('knows which errors mean the video will not play', () => {
    for (const c of [2, 5, 100, 101, 150, 153]) expect(isFatalPlayerError(c)).toBe(true);
    for (const c of [0, 1, 3, 200]) expect(isFatalPlayerError(c)).toBe(false);
  });
  it('builds the messages the player understands', () => {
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
    now += 5000; // paused: does not count
    expect(t.ms()).toBe(3000);
    t.setPlaying(true);
    t.setPlaying(true); // a repeat does not restart the clock
    now += 1000;
    t.setPlaying(false);
    expect(t.ms()).toBe(4000);
    t.reset();
    expect(t.ms()).toBe(0);
  });
});

describe('what is sent when the person scrolls away', () => {
  it('a glance is a skip, a real watch is a view, and a like is never turned into a skip', () => {
    expect(leaveSignal(300, false)).toEqual({ signal: 'skip', watch_ms: 300 });
    expect(leaveSignal(SKIP_UNDER_MS, false)).toEqual({ signal: 'view', watch_ms: SKIP_UNDER_MS });
    expect(leaveSignal(300, true)).toEqual({ signal: 'view', watch_ms: 300 });
  });
  it('keeps the time inside what the server accepts', () => {
    expect(leaveSignal(9_999_999, false).watch_ms).toBe(600_000);
    expect(leaveSignal(-5, false).watch_ms).toBe(0);
    expect(Number.isInteger(leaveSignal(1234.7, false).watch_ms)).toBe(true);
  });
});

describe('mergeShorts', () => {
  const s = (id: string): ShortItem => ({ id, title: id, channel_title: 'c', duration_s: 20, tags: [], published_at: null });
  it('appends only what is new, and drops repeats inside the new batch too', () => {
    expect(mergeShorts([s('a'), s('b')], [s('b'), s('c'), s('c'), s('d')]).map((x) => x.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(mergeShorts([s('a')], [])).toHaveLength(1);
  });
});
