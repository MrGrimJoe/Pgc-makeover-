// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act } from 'react';
import { ShortsPage } from '../src/pages/ShortsPage.tsx';
import { EMBED_ORIGIN } from '../src/lib/shorts-player.ts';
import axe from 'axe-core';
import { AXE_TAGS } from './_axe.ts';
import { mount, click, flush, byLabel, installFetch, json, type Mounted } from './_ui.tsx';
import type { ShortItem, ShortsResponse } from '../shared/shorts.ts';

let m: Mounted | null = null;
const restores: Array<() => void> = [];
afterEach(() => {
  m?.unmount();
  m = null;
  restores.splice(0).forEach((r) => r());
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
});

const short = (n: number): ShortItem => ({ id: `vid${String(n).padStart(8, '0')}`, title: `Short number ${n}`, channel_title: `Channel ${n}`, duration_s: 20, tags: ['comedy'], published_at: null });
const page = (n: number, configured = true): ShortsResponse => ({ configured, items: Array.from({ length: n }, (_, i) => short(i)) });

/** A stand-in for IntersectionObserver that lets a test say which short is on screen. */
let showIndex: (i: number) => void = () => {};
function fakeObserver() {
  const els: Element[] = [];
  let cb: IntersectionObserverCallback = () => {};
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = class {
    constructor(c: IntersectionObserverCallback) { cb = c; }
    observe(el: Element) { els.push(el); }
    disconnect() { els.length = 0; }
    unobserve() {}
    takeRecords() { return []; }
  };
  showIndex = (i) => {
    const target = els.find((e) => (e as HTMLElement).dataset.shortIndex === String(i));
    if (!target) throw new Error(`short ${i} is not on the page`);
    act(() => cb([{ isIntersecting: true, intersectionRatio: 1, target } as unknown as IntersectionObserverEntry], {} as IntersectionObserver));
  };
}

const iframes = () => [...document.querySelectorAll<HTMLIFrameElement>('iframe')];
type Sent = { id: string | undefined; signal?: string; watch_ms?: number };
const signals = (calls: Array<{ url: string; method: string; body: unknown }>): Sent[] => calls.filter((c) => c.method === 'POST').map((c) => ({ id: c.url.split('/')[3], ...(c.body as object) }));

describe('Shorts page', () => {
  beforeEach(() => fakeObserver());

  async function open(response: ShortsResponse, extra: Parameters<typeof installFetch>[0] = {}) {
    const f = installFetch({ 'GET /api/shorts': () => json(response), 'POST /api/shorts/': () => json({ success: true }), ...extra });
    restores.push(f.restore);
    m = await mount(<ShortsPage />);
    await flush();
    return f;
  }

  it('shows a loading note, then the first short', async () => {
    let release: (r: Response) => void = () => {};
    const f = installFetch({ 'GET /api/shorts': () => new Promise<Response>((res) => { release = res; }) });
    restores.push(f.restore);
    m = await mount(<ShortsPage />);
    expect(m.container.textContent).toContain('Loading Shorts');
    expect(iframes()).toHaveLength(0);
    await act(async () => { release(json(page(3))); });
    await flush();
    expect(m.container.querySelectorAll('section[data-short-id]')).toHaveLength(3);
  });

  it('plays exactly one video, in the official privacy-enhanced embed, with nothing drawn over it', async () => {
    await open(page(4));
    const frames = iframes();
    expect(frames).toHaveLength(1);
    const src = new URL(frames[0]!.src);
    expect(src.origin).toBe(EMBED_ORIGIN);
    expect(src.pathname).toBe('/embed/vid00000000');
    expect(frames[0]!.getAttribute('sandbox')).toContain('allow-scripts');
    expect(frames[0]!.getAttribute('referrerpolicy')).toBe('strict-origin-when-cross-origin');
    expect(frames[0]!.title).toBe('Short number 0');
    // the player's box holds only the iframe: no buttons or text on top of it
    const box = frames[0]!.parentElement!;
    expect(box.querySelectorAll('button, p, span, h2')).toHaveLength(0);
    expect(box.children).toHaveLength(1);
    // the others are stills
    expect(m!.container.querySelectorAll('img')).toHaveLength(1); // next one only, not the whole list
    expect(m!.container.querySelector('img')!.getAttribute('src')).toMatch(/^https:\/\/i\.ytimg\.com\/vi\/vid00000001\//);
  });

  it('moves the single player to the short that scrolls into view, and tells the server how the first went', async () => {
    const f = await open(page(4));
    await act(async () => { window.dispatchEvent(new MessageEvent('message', { data: '{"event":"onStateChange","info":1}', origin: EMBED_ORIGIN, source: iframes()[0]!.contentWindow })); });
    await act(async () => { window.dispatchEvent(new MessageEvent('message', { data: '{"event":"onStateChange","info":2}', origin: EMBED_ORIGIN, source: iframes()[0]!.contentWindow })); });
    showIndex(1);
    await flush();
    expect(iframes()).toHaveLength(1);
    expect(new URL(iframes()[0]!.src).pathname).toBe('/embed/vid00000001');
    // it played for ~0 ms, so leaving it is a skip (positive control for the "never reported" test below)
    expect(signals(f.calls)).toEqual([{ id: 'vid00000000', signal: 'skip', watch_ms: expect.any(Number) }]);
  });

  it('a short whose player never reported anything sends nothing when scrolled past (not a skip)', async () => {
    const f = await open(page(4));
    showIndex(1);
    await flush();
    expect(new URL(iframes()[0]!.src).pathname).toBe('/embed/vid00000001');
    expect(signals(f.calls)).toEqual([]);
  });

  it('a like and an unlike are sent, the button shows its state', async () => {
    const f = await open(page(2));
    const like = byLabel(m!.container, 'Like')!;
    await click(like);
    expect(signals(f.calls)).toContainEqual(expect.objectContaining({ id: 'vid00000000', signal: 'like' }));
    const unlike = byLabel(m!.container, 'Unlike')!;
    expect(unlike.getAttribute('aria-pressed')).toBe('true');
    await click(unlike);
    expect(signals(f.calls)).toContainEqual(expect.objectContaining({ id: 'vid00000000', signal: 'unlike' }));
  });

  it('sound starts off and the button turns it on and off', async () => {
    await open(page(1));
    const on = byLabel(m!.container, 'Sound on')!;
    expect(on.getAttribute('aria-pressed')).toBe('false');
    await click(on);
    expect(byLabel(m!.container, 'Sound off')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('asks before reporting, can be cancelled, and a confirmed report removes the short', async () => {
    const f = await open(page(3));
    await click(byLabel(m!.container, 'Report'));
    expect(m!.container.textContent).toContain('Report this short?');
    expect(signals(f.calls).filter((s) => s.signal === 'report')).toHaveLength(0);
    await click([...m!.container.querySelectorAll('button')].find((b) => b.textContent === 'Cancel'));
    expect(m!.container.textContent).not.toContain('Report this short?');

    await click(byLabel(m!.container, 'Report'));
    await click([...m!.container.querySelectorAll('button')].find((b) => b.textContent === 'Report' && b.getAttribute('aria-label') === null));
    expect(signals(f.calls)).toContainEqual({ id: 'vid00000000', signal: 'report' });
    expect(m!.container.querySelectorAll('section[data-short-id]')).toHaveLength(2);
    expect(m!.container.querySelector('[data-short-id="vid00000000"]')).toBeNull();
  });

  describe('the embedded player talking to the page', () => {
    const fromPlayer = async (data: unknown, origin = EMBED_ORIGIN, source?: Window | null) => {
      const frame = iframes()[0]!;
      await act(async () => {
        window.dispatchEvent(new MessageEvent('message', { data, origin, source: source === undefined ? frame.contentWindow : source }));
      });
    };

    it('a video the player refuses is reported as unplayable and removed, with a note', async () => {
      const f = await open(page(3));
      await fromPlayer('{"event":"onError","info":150}');
      expect(signals(f.calls)).toContainEqual({ id: 'vid00000000', signal: 'unplayable' });
      expect(m!.container.querySelector('[data-short-id="vid00000000"]')).toBeNull();
      expect(m!.container.textContent).toContain('not available');
    });

    it('ignores messages from another origin or another window, and non-fatal errors', async () => {
      const f = await open(page(3));
      await fromPlayer('{"event":"onError","info":150}', 'https://evil.example');
      await fromPlayer('{"event":"onError","info":150}', EMBED_ORIGIN, window);
      await fromPlayer('{"event":"onError","info":3}');
      await fromPlayer('garbage');
      expect(signals(f.calls)).toEqual([]);
      expect(m!.container.querySelectorAll('section[data-short-id]')).toHaveLength(3);
    });

    it('counts the time actually played and sends it when the person scrolls on', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(1_000_000);
      const f = await open(page(3));
      await fromPlayer('{"event":"onStateChange","info":1}');
      vi.setSystemTime(1_007_000);
      await fromPlayer('{"event":"onStateChange","info":2}');
      vi.useRealTimers();
      showIndex(1);
      await flush();
      expect(signals(f.calls)).toEqual([{ id: 'vid00000000', signal: 'view', watch_ms: 7000 }]);
    });
  });

  it('asks for more when the person gets near the end, and shows each short once', async () => {
    let calls = 0;
    const f = installFetch({
      'GET /api/shorts': () => json(calls++ === 0 ? page(3) : { configured: true, items: [short(2), short(3), short(4)] }),
      'POST /api/shorts/': () => json({ success: true }),
    });
    restores.push(f.restore);
    m = await mount(<ShortsPage />);
    await flush();
    await flush();
    expect(f.calls.filter((c) => c.method === 'GET')).toHaveLength(2);
    expect([...m.container.querySelectorAll('section[data-short-id]')].map((s) => (s as HTMLElement).dataset.shortId)).toEqual(
      ['vid00000000', 'vid00000001', 'vid00000002', 'vid00000003', 'vid00000004'],
    );
  });

  it('when nothing new comes back it says so instead of asking forever', async () => {
    const f = await open(page(2));
    await flush();
    await flush();
    expect(f.calls.filter((c) => c.method === 'GET').length).toBeLessThanOrEqual(2);
    expect(m!.container.textContent).toContain('all caught up');
  });

  it('sends what happened to the short on screen when the page is left', async () => {
    const f = await open(page(2));
    await act(async () => { window.dispatchEvent(new MessageEvent('message', { data: '{"event":"onStateChange","info":1}', origin: EMBED_ORIGIN, source: iframes()[0]!.contentWindow })); });
    m!.unmount();
    m = null;
    expect(signals(f.calls)).toEqual([{ id: 'vid00000000', signal: 'skip', watch_ms: expect.any(Number) }]);
  });

  it('has no accessibility violations and labelled controls', async () => {
    await open(page(3));
    // axe cannot look inside a cross-origin iframe in jsdom, so the player's own frame is left out of the audit
    const results = await axe.run({ include: [m!.container], exclude: [['iframe']] }, { runOnly: { type: 'tag', values: AXE_TAGS }, rules: { region: { enabled: false } }, iframes: false });
    expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
    for (const label of ['Like', 'Sound on', 'Report', 'Next short']) expect(byLabel(m!.container, label)).not.toBeNull();
  });

  it('works from the keyboard: arrow down moves on', async () => {
    await open(page(3));
    const region = m!.container.querySelector<HTMLElement>('[aria-label="Shorts"]')!;
    const scroll = vi.fn();
    (Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = scroll;
    await act(async () => { region.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    expect(scroll).toHaveBeenCalledTimes(1);
  });
});

describe('Shorts page states', () => {
  const states = async (r: () => Response | Promise<Response>) => {
    const f = installFetch({ 'GET /api/shorts': r });
    restores.push(f.restore);
    m = await mount(<ShortsPage />);
    await flush();
  };

  it('not switched on: "coming soon", no player and no retry button', async () => {
    await states(() => json({ configured: false, items: [] }));
    expect(m!.container.textContent).toContain('coming soon');
    expect(iframes()).toHaveLength(0);
    expect(m!.container.querySelector('button')).toBeNull();
  });

  it('nothing left to show: caught up, with a try again button that asks again', async () => {
    let n = 0;
    await states(() => json(n++ === 0 ? { configured: true, items: [] } : page(1)));
    expect(m!.container.textContent).toContain('all caught up');
    await click(m!.container.querySelector('button'));
    await flush();
    expect(iframes()).toHaveLength(1);
  });

  it('a server error shows a message and a way to retry', async () => {
    await states(() => json({ error: 'x' }, 500));
    expect(m!.container.textContent).toContain('did not load');
    expect(m!.container.querySelector('button')).not.toBeNull();
  });

  it('being offline says so', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const f = installFetch({});
    restores.push(f.restore);
    globalThis.fetch = (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch;
    m = await mount(<ShortsPage />);
    await flush();
    expect(m.container.textContent).toContain('offline');
  });

  it('a signed-out answer (401) is an error state, not a crash', async () => {
    await states(() => json({ error: 'Unauthorized' }, 401));
    expect(m!.container.textContent).toContain('did not load');
  });
});
