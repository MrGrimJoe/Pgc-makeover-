import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Flag, Heart, Volume2, VolumeX, ChevronDown, LayoutGrid } from 'lucide-react';
import type { ShortItem } from '../../shared/shorts.ts';
import { loadShorts, mergeShorts, sendShortSignal } from '../lib/shorts-api.ts';
import { WatchTimer, leaveSignal, thumbUrl } from '../lib/shorts-player.ts';
import { ShortPlayer } from '../components/ShortPlayer.tsx';
import { useLayout } from '../lib/layout.ts';
import { usePrefersReducedMotion } from '../lib/motion.ts';

type Status = 'loading' | 'ready' | 'empty' | 'unconfigured' | 'offline' | 'error';

/** Fetch more when this few shorts are left ahead of the one on screen. */
const LOW_AHEAD = 3;
/** Height of the title and button row under each video. */
const INFO_H = 'h-[84px]';

/**
 * Shorts: a separate scroll of streamed videos, ranked for this person by the server. Never mixed into the student
 * feed. Exactly one video plays at a time, in the provider's own embedded player with nothing drawn over it (the
 * title and buttons sit under the video, not on it). Nothing is stored: the server holds ids and metadata only.
 */
export const ShortsPage: React.FC<{ frames?: boolean }> = ({ frames = false }) => {
  // Frames: several shorts side by side as stills. Tapping one opens the player there; only one video ever plays.
  const [browsing, setBrowsing] = useState(frames);
  const openAt = useRef(0);
  const layout = useLayout();
  const reduceMotion = usePrefersReducedMotion();
  const [items, setItems] = useState<ShortItem[]>([]);
  const [status, setStatus] = useState<Status>('loading');
  const [active, setActive] = useState(0);
  const [muted, setMuted] = useState(true);
  const [liked, setLiked] = useState<ReadonlySet<string>>(new Set());
  const [askReport, setAskReport] = useState<string | null>(null);
  const [exhausted, setExhausted] = useState(false);
  const [notice, setNotice] = useState('');

  const scroller = useRef<HTMLDivElement>(null);
  const timers = useRef(new Map<string, WatchTimer>());
  const activeId = useRef<string | null>(null);
  const loadingMore = useRef(false);
  const likedRef = useRef(liked);
  likedRef.current = liked;
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const timerFor = (id: string): WatchTimer => {
    let t = timers.current.get(id);
    if (!t) timers.current.set(id, (t = new WatchTimer()));
    return t;
  };

  /** Tells the server what happened to the short the person is leaving (or leaving the page with). */
  const flush = useCallback((id: string | null) => {
    if (!id) return;
    // A short whose player never reported anything (blocked embed, no connection) sends nothing: it must not be
    // counted as a skip, which would teach the algorithm a dislike the person never expressed.
    const t = timers.current.get(id);
    if (!t) return;
    t.setPlaying(false);
    const s = leaveSignal(t.ms(), likedRef.current.has(id));
    sendShortSignal(id, s.signal, s.watch_ms);
  }, []);

  // First page
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const r = await loadShorts();
      if (cancelled) return;
      if (!r.ok) return setStatus(r.reason === 'offline' ? 'offline' : 'error');
      if (!r.data.configured) return setStatus('unconfigured');
      setItems(r.data.items);
      setStatus(r.data.items.length ? 'ready' : 'empty');
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // More, when the person gets near the end
  useEffect(() => {
    if (status !== 'ready' || exhausted || loadingMore.current) return;
    if (items.length - active > LOW_AHEAD) return;
    loadingMore.current = true;
    (async () => {
      const r = await loadShorts();
      loadingMore.current = false;
      if (!r.ok) return;
      const merged = mergeShorts(itemsRef.current, r.data.items);
      if (merged.length === itemsRef.current.length) setExhausted(true);
      else setItems(merged);
    })();
  }, [active, items.length, status, exhausted]);

  // Which short is on screen: the one that is at least 60% visible
  useEffect(() => {
    const root = scroller.current;
    if (status !== 'ready' || browsing || !root) return;
    if (openAt.current > 0) {
      root.querySelector<HTMLElement>(`[data-short-index="${openAt.current}"]`)?.scrollIntoView?.({ block: 'start' });
      openAt.current = 0;
    }
    const els = Array.from(root.querySelectorAll<HTMLElement>('[data-short-index]'));
    if (typeof IntersectionObserver === 'undefined') {
      setActive((a) => Math.min(a, Math.max(0, els.length - 1)));
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) if (e.isIntersecting && e.intersectionRatio >= 0.6) setActive(Number((e.target as HTMLElement).dataset.shortIndex));
      },
      { root, threshold: [0.6] },
    );
    els.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [status, items.length, browsing]);

  // Leaving one short for another: report the one that was left
  const current = browsing ? undefined : items[active];
  useEffect(() => {
    const id = current?.id ?? null;
    if (activeId.current && activeId.current !== id) flush(activeId.current);
    activeId.current = id;
    setAskReport(null);
  }, [current?.id, flush]);

  // A note ("not available", "thanks") fades after a few seconds
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(''), 4000);
    return () => clearTimeout(t);
  }, [notice]);

  // Leaving the page, or the app going to the background, reports the one on screen
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') flush(activeId.current);
    };
    document.addEventListener('visibilitychange', onHide);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      flush(activeId.current);
    };
  }, [flush]);

  const scrollToIndex = (i: number) => {
    const el = scroller.current?.querySelector<HTMLElement>(`[data-short-index="${i}"]`);
    el?.scrollIntoView?.({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
  };

  /** Takes a short out of the list (cannot be played, or reported) and lands on the one that moves into its place. */
  const removeShort = (id: string) => {
    timers.current.delete(id);
    if (activeId.current === id) activeId.current = null;
    setItems((list) => {
      const next = list.filter((s) => s.id !== id);
      if (next.length === 0) setStatus('empty');
      return next;
    });
  };

  const onUnplayable = useCallback((id: string) => {
    sendShortSignal(id, 'unplayable');
    removeShort(id);
    setNotice('That video is not available. Moving on.');
  }, []);

  const toggleLike = (id: string) => {
    const nowLiked = !liked.has(id);
    setLiked((s) => {
      const n = new Set(s);
      if (nowLiked) n.add(id);
      else n.delete(id);
      return n;
    });
    sendShortSignal(id, nowLiked ? 'like' : 'unlike', timerFor(id).ms());
  };

  const confirmReport = (id: string) => {
    sendShortSignal(id, 'report');
    removeShort(id);
    setAskReport(null);
    setNotice('Thanks. We will not show you that one again.');
  };

  const grid = browsing && status === 'ready';
  const open = (i: number) => {
    openAt.current = i;
    setActive(i);
    setBrowsing(false);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'j') {
      e.preventDefault();
      scrollToIndex(Math.min(items.length - 1, active + 1));
    } else if (e.key === 'ArrowUp' || e.key === 'k') {
      e.preventDefault();
      scrollToIndex(Math.max(0, active - 1));
    }
  };

  // Phone: the 48 px app bar above and 64 px of room for the tab bar below. Wider screens: the whole window.
  const height = layout === 'phone' ? 'h-[calc(100dvh-112px)]' : 'h-[100dvh]';

  if (status === 'loading') {
    return (
      <div className={`${height} flex items-center justify-center text-[var(--muted,#5B6577)]`} role="status">
        Loading Shorts…
      </div>
    );
  }
  if (status !== 'ready') {
    const message =
      status === 'unconfigured'
        ? { title: 'Shorts are coming soon', body: 'This section is not switched on yet.' }
        : status === 'offline'
          ? { title: 'You are offline', body: 'Shorts need a connection. Try again when you are back online.' }
          : status === 'error'
            ? { title: 'Shorts did not load', body: 'Something went wrong on our side.' }
            : { title: 'You are all caught up', body: 'New shorts arrive through the day. Check back soon.' };
    return (
      <div className={`${height} flex flex-col items-center justify-center text-center px-8 gap-3`}>
        <h2 className="text-[1.2rem] font-semibold text-[var(--text,#17233A)]">{message.title}</h2>
        <p className="text-[0.933333rem] text-[var(--muted,#5B6577)]">{message.body}</p>
        {(status === 'error' || status === 'offline' || status === 'empty') && (
          <button
            type="button"
            onClick={() => {
              setStatus('loading');
              setExhausted(false);
              setActive(0);
              void loadShorts().then((r) => {
                if (!r.ok) return setStatus(r.reason === 'offline' ? 'offline' : 'error');
                if (!r.data.configured) return setStatus('unconfigured');
                setItems(r.data.items);
                setStatus(r.data.items.length ? 'ready' : 'empty');
              });
            }}
            className="min-h-[44px] px-5 rounded-full bg-[var(--blue,#244C8A)] text-white font-semibold cursor-pointer border-0"
          >
            Try again
          </button>
        )}
      </div>
    );
  }

  if (grid) {
    return (
      <div className={`${height} overflow-y-auto p-2`}>
        <ul className="grid grid-cols-2 tablet:grid-cols-3 gap-2 list-none m-0 p-0">
          {items.map((s, i) => (
            <li key={s.id}>
              <button type="button" onClick={() => open(i)} aria-label={`Play ${s.title}`} className="short-tile">
                <img src={thumbUrl(s.id)} alt="" loading="lazy" decoding="async" />
                <span className="short-tile-text">{s.title}</span>
              </button>
            </li>
          ))}
        </ul>
        {!exhausted && (
          <button type="button" onClick={() => setActive(items.length - 1)} className="w-full min-h-[44px] mt-2 bg-transparent border-0 font-semibold text-[var(--blue,#244C8A)] cursor-pointer">Show more</button>
        )}
      </div>
    );
  }

  return (
    <div className="relative bg-black">
      <div className="sr-only" role="status" aria-live="polite">
        {notice}
      </div>
      {notice && (
        <div className="absolute top-2 left-1/2 -translate-x-1/2 z-10 px-3 py-1.5 rounded-full bg-[var(--bg,#fff)] text-[var(--text,#17233A)] text-[0.8rem] shadow" aria-hidden="true">
          {notice}
        </div>
      )}
      <div
        ref={scroller}
        tabIndex={0}
        role="region"
        aria-label="Shorts"
        onKeyDown={onKeyDown}
        className={`${height} overflow-y-scroll snap-y snap-mandatory overscroll-y-contain bg-[var(--bg,#fff)] outline-none`}
        style={{ scrollbarWidth: 'none' }}
      >
        {items.map((s, i) => {
          const isActive = i === active;
          const isLiked = liked.has(s.id);
          return (
            <section
              key={s.id}
              data-short-index={i}
              data-short-id={s.id}
              aria-label={`Short ${i + 1} of ${items.length}: ${s.title}`}
              className="h-full snap-start snap-always flex flex-col bg-[var(--bg,#fff)]"
            >
              <div className="relative flex-1 min-h-0 bg-black flex justify-center">
                <div className="relative h-full aspect-[9/16] max-w-full bg-black">
                  {isActive ? (
                    <ShortPlayer
                      id={s.id}
                      title={s.title}
                      muted={muted}
                      onPlaying={(p) => timerFor(s.id).setPlaying(p)}
                      onUnplayable={() => onUnplayable(s.id)}
                    />
                  ) : (
                    Math.abs(i - active) <= 1 && <img src={thumbUrl(s.id)} alt="" loading="lazy" className="absolute inset-0 w-full h-full object-cover" />
                  )}
                </div>
              </div>

              <div className={`${INFO_H} shrink-0 flex items-center gap-2 px-3 bg-[var(--bg,#fff)] border-t border-[var(--line,#E8EBF0)]`}>
                {askReport === s.id ? (
                  <div className="flex-1 flex items-center gap-2" role="group" aria-label="Report this short">
                    <span className="flex-1 text-[0.866667rem] text-[var(--text,#17233A)]">Report this short?</span>
                    <button type="button" onClick={() => confirmReport(s.id)} className="min-h-[44px] px-4 rounded-full bg-[var(--danger,#B42318)] text-white font-semibold cursor-pointer border-0">
                      Report
                    </button>
                    <button type="button" onClick={() => setAskReport(null)} className="min-h-[44px] px-4 rounded-full bg-transparent text-[var(--text,#17233A)] border border-[var(--line,#E8EBF0)] cursor-pointer">
                      Cancel
                    </button>
                  </div>
                ) : (
                  <>
                    {frames && (
                      <button type="button" onClick={() => setBrowsing(true)} aria-label="Back to all shorts" className="w-[44px] h-[44px] flex items-center justify-center bg-transparent border-0 cursor-pointer text-[var(--text,#17233A)]">
                        <LayoutGrid className="w-5 h-5" aria-hidden="true" />
                      </button>
                    )}
                    <div className="flex-1 min-w-0">
                      <p className="text-[0.933333rem] font-semibold text-[var(--text,#17233A)] truncate">{s.title}</p>
                      <p className="text-[0.8rem] text-[var(--muted,#5B6577)] truncate">{s.channel_title}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => toggleLike(s.id)}
                      aria-label={isLiked ? 'Unlike' : 'Like'}
                      aria-pressed={isLiked}
                      className="w-[44px] h-[44px] flex items-center justify-center bg-transparent border-0 cursor-pointer text-[var(--text,#17233A)]"
                    >
                      <Heart className="w-6 h-6" fill={isLiked ? 'currentColor' : 'none'} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setMuted((m) => !m)}
                      aria-label={muted ? 'Sound on' : 'Sound off'}
                      aria-pressed={!muted}
                      className="w-[44px] h-[44px] flex items-center justify-center bg-transparent border-0 cursor-pointer text-[var(--text,#17233A)]"
                    >
                      {muted ? <VolumeX className="w-6 h-6" aria-hidden="true" /> : <Volume2 className="w-6 h-6" aria-hidden="true" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => setAskReport(s.id)}
                      aria-label="Report"
                      className="w-[44px] h-[44px] flex items-center justify-center bg-transparent border-0 cursor-pointer text-[var(--muted,#5B6577)]"
                    >
                      <Flag className="w-5 h-5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => scrollToIndex(Math.min(items.length - 1, i + 1))}
                      aria-label="Next short"
                      disabled={i >= items.length - 1}
                      className="w-[44px] h-[44px] flex items-center justify-center bg-transparent border-0 cursor-pointer text-[var(--text,#17233A)] disabled:opacity-30"
                    >
                      <ChevronDown className="w-6 h-6" aria-hidden="true" />
                    </button>
                  </>
                )}
              </div>
            </section>
          );
        })}
        {exhausted && (
          <section className="h-full snap-start flex flex-col items-center justify-center text-center px-8 gap-2 bg-[var(--bg,#fff)]" aria-label="End of Shorts">
            <h2 className="text-[1.2rem] font-semibold text-[var(--text,#17233A)]">You are all caught up</h2>
            <p className="text-[0.933333rem] text-[var(--muted,#5B6577)]">New shorts arrive through the day.</p>
          </section>
        )}
      </div>
    </div>
  );
};
