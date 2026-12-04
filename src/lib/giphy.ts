/**
 * GIPHY, within its developer terms: the phone calls GIPHY directly (never through our server), media is loaded from
 * the URLs exactly as returned, results are not reordered or mixed with other pictures, and neither responses nor
 * files are saved. Only a GIF's id is stored with a message or favourite.
 */
export interface GiphyGif { id: string; title: string; url: string }

const API = 'https://api.giphy.com/v1/gifs';
export const GIPHY_LIMIT_MESSAGE = 'GIPHY has reached its hourly limit. Your own GIFs still work.';

export async function giphyKey(): Promise<string | null> {
  try {
    const res = await fetch('/api/config/giphy');
    return res.ok ? (((await res.json()) as { key?: string | null }).key ?? null) : null;
  } catch {
    return null;
  }
}

async function call(path: string, params: Record<string, string>): Promise<GiphyGif[]> {
  const res = await fetch(`${API}${path}?${new URLSearchParams(params)}`, { cache: 'no-store' });
  if (res.status === 429) throw new Error(GIPHY_LIMIT_MESSAGE);
  if (!res.ok) throw new Error('GIPHY did not answer. Try again.');
  const body = (await res.json()) as { data?: Array<{ id: string; title?: string; images?: { fixed_width?: { url?: string; webp?: string } } }> };
  // The smaller moving rendition, in WebP where offered, to spare mobile data
  return (body.data ?? []).flatMap((g) => {
    const url = g.images?.fixed_width?.webp || g.images?.fixed_width?.url;
    return url ? [{ id: g.id, title: g.title || 'GIF', url }] : [];
  });
}

export function searchGiphy(key: string, query: string): Promise<GiphyGif[]> {
  const base = { api_key: key, limit: '24', rating: 'pg' };
  return query.trim() ? call('/search', { ...base, q: query.trim().slice(0, 50) }) : call('/trending', base);
}

let waiting = new Map<string, Array<{ ok: (g: GiphyGif | null) => void; bad: (e: Error) => void }>>();

/** Looks GIFs up by id. Everything asked for in the same moment (a whole chat) shares one request, to save the hourly limit. */
export function lookupGiphy(id: string): Promise<GiphyGif | null> {
  return new Promise((ok, bad) => {
    if (waiting.size === 0) {
      setTimeout(async () => {
        const batch = waiting;
        waiting = new Map();
        try {
          const key = await giphyKey();
          const ids = [...batch.keys()];
          const found: GiphyGif[] = [];
          for (let i = 0; key && i < ids.length; i += 50) found.push(...(await call('', { api_key: key, ids: ids.slice(i, i + 50).join(',') })));
          for (const [k, list] of batch) list.forEach((w) => w.ok(found.find((g) => g.id === k) ?? null));
        } catch (e) {
          for (const list of batch.values()) list.forEach((w) => w.bad(e as Error));
        }
      }, 30);
    }
    waiting.set(id, [...(waiting.get(id) ?? []), { ok, bad }]);
  });
}
