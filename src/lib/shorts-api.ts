import type { ShortItem, ShortSignal, ShortsResponse } from '../../shared/shorts.ts';

export type ShortsLoad = { ok: true; data: ShortsResponse } | { ok: false; reason: 'offline' | 'error' | 'unauthorized' };

export async function loadShorts(): Promise<ShortsLoad> {
  try {
    const res = await fetch('/api/shorts', { credentials: 'same-origin' });
    if (res.status === 401) return { ok: false, reason: 'unauthorized' };
    if (!res.ok) return { ok: false, reason: 'error' };
    const data = (await res.json()) as ShortsResponse;
    if (!data || !Array.isArray(data.items)) return { ok: false, reason: 'error' };
    return { ok: true, data };
  } catch {
    return { ok: false, reason: typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'error' };
  }
}

/** Fire and forget: a lost reaction must never interrupt watching. `keepalive` lets it finish as the page closes. */
export function sendShortSignal(id: string, signal: ShortSignal, watchMs?: number): void {
  try {
    void fetch(`/api/shorts/${encodeURIComponent(id)}/signal`, {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(watchMs === undefined ? { signal } : { signal, watch_ms: watchMs }),
    }).catch(() => {});
  } catch {
    /* ignore */
  }
}

/** Adds new items without repeating ones already in the list. */
export function mergeShorts(current: readonly ShortItem[], incoming: readonly ShortItem[]): ShortItem[] {
  const seen = new Set(current.map((s) => s.id));
  return [...current, ...incoming.filter((s) => !seen.has(s.id) && seen.add(s.id))];
}
