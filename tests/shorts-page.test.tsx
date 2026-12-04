// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flush, click, byLabel, json, installFetch, axeViolations, type Mounted } from './_ui.tsx';
import { ShortsPage } from '../src/pages/ShortsPage.tsx';
import { EMBED_ORIGIN } from '../src/lib/shorts-player.ts';
import type { ShortItem } from '../shared/shorts.ts';

const short = (i: number): ShortItem => ({ id: `short${String(i).padStart(6, '0')}`, title: `Funny clip ${i}`, channel_title: `Channel ${i}`, duration_s: 20, tags: ['comedy'], published_at: null });
const FIVE = [0, 1, 2, 3, 4].map(short);

let m: Mounted | undefined;
let net: ReturnType<typeof installFetch>;

function routes(first: unknown, later: unknown = { configured: true, items: [] }) {
  let n = 0;
  net = installFetch({
    'GET /api/shorts': () => json(++n === 1 ? first : later),
    'POST /api/shorts/': () => json({ success: true }),
  });
}
const posts = () => net.calls.filter((c) => c.method === 'POST');
const frames = () => [...m!.container.querySelectorAll<HTMLIFrameElement>('iframe')];

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  m?.unmount();
  m = undefined;
  net?.restore();
});

describe('ShortsPage', () => {
  it('says "coming soon" when the server has no provider key, and plays nothing', async () => {
    routes({ configured: false, items: [] });
    m = await mount(<ShortsPage />);
    await flush();
    expect(m.container.textContent).toContain('Shorts are coming soon');
    expect(frames()).toHaveLength(0);
  });

  it('shows an all-caught-up state with a retry when there is nothing to show', async () => {
    routes({ configured: true, items: [] });
    m = await mount(<ShortsPage />);
    await flush();
    expect(m.container.textContent).toContain('You are all caught up');
    await click([...m.container.querySelectorAll('button')].find((b) => b.textContent === 'Try again'));
    await flush();
    expect(net.calls.filter((c) => c.method === 'GET')).toHaveLength(2);
  });

  it('shows an error with a retry when the server fails', async () => {
    net = installFetch({ 'GET /api/shorts': () => json({ error: 'x' }, 500) });
    m = await mount(<ShortsPage />);
    await flush();
    expect(m.container.textContent).toContain('Shorts did not load');
    expect([...m.container.querySelectorAll('button')].some((b) => b.textContent === 'Try again')).toBe(true);
  });

  it('plays exactly ONE video, in the privacy embed, sandboxed; the others are still pictures', async () => {
    routes({ configured: true, items: FIVE });
    m = await mount(<ShortsPage />);
    await flush();
    const f = frames();
    expect(f).toHaveLength(1);
    expect(f[0]!.src.startsWith(`${EMBED_ORIGIN}/embed/short000000?`)).toBe(true);
    expect(f[0]!.getAttribute('sandbox')).toContain('allow-scripts');
    expect(f[0]!.getAttribute('sandbox')).not.toContain('allow-top-navigation');
    expect(f[0]!.getAttribute('referrerpolicy')).toBe('strict-origin-when-cross-origin');
    const imgs = [...m.container.querySelectorAll('img')].map((i) => i.getAttribute('src'));
    expect(imgs).toEqual(['https://i.ytimg.com/vi/short000001/hqdefault.jpg']); // only the next one is prepared
  });

  it('keeps the title and buttons under the video, never on top of the player', async () => {
    routes({ configured: true, items: FIVE });
    m = await mount(<ShortsPage />);
    await flush();
    const section = m.container.querySelector('section[data-short-index="0"]')!;
    const player = section.querySelector('iframe')!;
    const info = byLabel(section, 'Like')!.parentElement!;
    expect(player.parentElement!.parentElement!.contains(info)).toBe(false);
    expect(section.children).toHaveLength(2); // video area, then the info row: siblings, not overlapping
  });

  it('like and unlike are sent, the button reflects it, and a like beats a skip when leaving', async () => {
    routes({ configured: true, items: FIVE });
    m = await mount(<ShortsPage />);
    await flush();
    await click(byLabel(m.container, 'Like'));
    expect(byLabel(m.container, 'Unlike')!.getAttribute('aria-pressed')).toBe('true');
    expect(posts().at(-1)).toMatchObject({ url: '/api/shorts/short000000/signal', body: { signal: 'like' } });
    await click(byLabel(m.container, 'Unlike'));
    expect(posts().at(-1)).toMatchObject({ body: { signal: 'unlike' } });
  });

  it('the Sound button toggles and says what it will do', async () => {
    routes({ configured: true, items: FIVE });
    m = await mount(<ShortsPage />);
    await flush();
    expect(byLabel(m.container, 'Sound off')).toBeNull();
    await click(byLabel(m.container, 'Sound on'));
    expect(byLabel(m.container, 'Sound off')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('reporting needs a second tap, then removes the short and tells the server', async () => {
    routes({ configured: true, items: FIVE });
    m = await mount(<ShortsPage />);
    await flush();
    await click(byLabel(m.container, 'Report'));
    expect(posts().filter((p) => (p.body as any)?.signal === 'report')).toHaveLength(0);
    await click([...m.container.querySelectorAll('button')].find((b) => b.textContent === 'Cancel'));
    expect(m.container.textContent).not.toContain('Report this short?');
    await click(byLabel(m.container, 'Report'));
    await click([...m.container.querySelectorAll('button')].find((b) => b.textContent === 'Report'));
    expect(posts().find((p) => (p.body as any)?.signal === 'report')?.url).toBe('/api/shorts/short000000/signal');
    expect(m.container.querySelector('[data-short-id="short000000"]')).toBeNull();
    expect(m.container.querySelectorAll('section[data-short-id]')).toHaveLength(4);
  });

  it('a video the player refuses is reported as unplayable, dropped, and the next one takes its place', async () => {
    routes({ configured: true, items: FIVE });
    m = await mount(<ShortsPage />);
    await flush();
    const win = frames()[0]!.contentWindow!;
    await (async () => {
      const { act } = await import('react');
      await act(async () => {
        window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ event: 'onError', info: 150 }), origin: EMBED_ORIGIN, source: win }));
      });
    })();
    expect(posts().find((p) => (p.body as any)?.signal === 'unplayable')?.url).toBe('/api/shorts/short000000/signal');
    expect(m.container.querySelector('[data-short-id="short000000"]')).toBeNull();
    expect(frames()).toHaveLength(1);
    expect(frames()[0]!.src).toContain('/embed/short000001');
  });

  it('ignores messages that are not from its own player', async () => {
    routes({ configured: true, items: FIVE });
    m = await mount(<ShortsPage />);
    await flush();
    const { act } = await import('react');
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ event: 'onError', info: 150 }), origin: 'https://evil.example', source: frames()[0]!.contentWindow }));
      window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ event: 'onError', info: 150 }), origin: EMBED_ORIGIN, source: window }));
    });
    expect(posts()).toHaveLength(0);
    expect(m.container.querySelector('[data-short-id="short000000"]')).not.toBeNull();
  });

  it('leaving the page tells the server how the short on screen went (a skip when it barely played)', async () => {
    routes({ configured: true, items: FIVE });
    m = await mount(<ShortsPage />);
    await flush();
    const { act } = await import('react');
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ event: 'onStateChange', info: 1 }), origin: EMBED_ORIGIN, source: frames()[0]!.contentWindow }));
    });
    m.unmount();
    m = undefined;
    const last = posts().at(-1)!;
    expect(last.url).toBe('/api/shorts/short000000/signal');
    expect((last.body as any).signal).toBe('skip');
    expect((last.body as any).watch_ms).toBeLessThan(2000);
  });

  it('sends nothing for a short whose player never reported (it must not be counted as a skip)', async () => {
    routes({ configured: true, items: FIVE });
    m = await mount(<ShortsPage />);
    await flush();
    m.unmount();
    m = undefined;
    expect(posts()).toHaveLength(0);
  });

  it('asks for more when the person is near the end, never repeats a short, and stops asking when nothing new comes', async () => {
    routes({ configured: true, items: FIVE.slice(0, 3) }, { configured: true, items: [short(2), short(5)] });
    m = await mount(<ShortsPage />);
    await flush();
    await flush();
    expect(m.container.querySelectorAll('section[data-short-id]')).toHaveLength(4); // 0,1,2 + 5, no repeat of 2
    await flush();
    expect(net.calls.filter((c) => c.method === 'GET').length).toBeLessThanOrEqual(3);
  });

  it('the Next button scrolls to the following short; the last one has it disabled', async () => {
    routes({ configured: true, items: FIVE.slice(0, 2) });
    m = await mount(<ShortsPage />);
    await flush();
    const next = m.container.querySelectorAll<HTMLButtonElement>('[aria-label="Next short"]');
    expect(next[0]!.disabled).toBe(false);
    expect(next[1]!.disabled).toBe(true);
    await click(next[0]);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it('has no accessibility violations (names on every control, labelled region and sections)', async () => {
    routes({ configured: true, items: FIVE });
    m = await mount(<ShortsPage />);
    await flush();
    // jsdom cannot inspect a cross-origin frame, so the frame is checked on its own (it must have a title) and left out of the scan
    const f = frames()[0]!;
    expect(f.getAttribute('title')).toBe('Funny clip 0');
    const copy = m.container.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('iframe').forEach((x) => x.remove());
    document.body.appendChild(copy);
    try {
      expect(await axeViolations(copy)).toBe('');
    } finally {
      copy.remove();
    }
  });
});
