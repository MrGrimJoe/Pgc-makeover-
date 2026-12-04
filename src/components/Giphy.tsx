import React, { useEffect, useState } from 'react';
import { giphyKey, lookupGiphy, searchGiphy, type GiphyGif } from '../lib/giphy.ts';
import { usePrefersReducedMotion } from '../lib/motion.ts';

/** GIPHY's terms require this credit wherever their GIFs show. */
export const GiphyCredit: React.FC = () => <span className="block text-[0.733333rem] font-bold text-[var(--muted,#5B6577)]">Powered by GIPHY</span>;

/** One GIPHY GIF shown from its id. */
export const GiphyView: React.FC<{ id: string; size: number; className?: string }> = ({ id, size, className = '' }) => {
  const reduced = usePrefersReducedMotion();
  const [play, setPlay] = useState(false);
  const [gif, setGif] = useState<GiphyGif | null>(null);
  const [problem, setProblem] = useState('');
  const hidden = reduced && !play;
  useEffect(() => {
    if (hidden) return;
    let off = false;
    lookupGiphy(id).then(
      (g) => { if (!off) { setGif(g); setProblem(g ? '' : 'GIF unavailable'); } },
      () => { if (!off) setProblem(navigator.onLine === false ? 'GIF needs a connection' : 'GIF unavailable right now'); },
    );
    return () => { off = true; };
  }, [id, hidden]);
  return (
    <div style={{ width: size }} className={className}>
      {hidden ? (
        <button type="button" onClick={() => setPlay(true)} className="relative z-10 w-full min-h-[88px] rounded-[12px] border border-[var(--line,#E8EBF0)] bg-[var(--bg2,#F8F9FC)] text-[var(--text,#17233A)] cursor-pointer">Play GIF</button>
      ) : gif ? (
        <img src={gif.url} alt={gif.title} className="w-full rounded-[12px]" loading="lazy" />
      ) : (
        <div role="status" className="w-full min-h-[88px] flex items-center justify-center rounded-[12px] bg-[var(--bg2,#F8F9FC)] text-[0.8rem] text-[var(--muted,#5B6577)]">{problem || 'Loading GIF'}</div>
      )}
      <GiphyCredit />
    </div>
  );
};

/** Search GIPHY. Searches only when asked (not on every letter), because the free key allows few calls an hour. */
export const GiphySearch: React.FC<{ apiKey: string; onPick: (key: string) => void }> = ({ apiKey, onPick }) => {
  const [query, setQuery] = useState('');
  const [gifs, setGifs] = useState<GiphyGif[] | null>(null);
  const [error, setError] = useState('');
  const run = (q: string) => {
    setError('');
    searchGiphy(apiKey, q).then(setGifs, (e: Error) => setError(e.message));
  };
  return (
    <div className="space-y-2">
      <form onSubmit={(e) => { e.preventDefault(); e.stopPropagation(); run(query); }} className="flex gap-2">
        <input value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search GIPHY" placeholder="Search GIPHY" className="flex-1 min-w-0 min-h-[44px] px-4 rounded-full border border-[var(--line,#E8EBF0)] bg-transparent text-[1rem] text-[var(--text,#17233A)]" />
        <button type="submit" className="min-h-[44px] px-4 rounded-full border-0 bg-[var(--blue,#244C8A)] text-[var(--bg,#fff)] font-semibold cursor-pointer">Search</button>
      </form>
      <GiphyCredit />
      {error && <p role="alert" className="m-0 text-[0.866667rem] text-[var(--danger,#B23A40)]">{error}</p>}
      <ul className="grid grid-cols-3 gap-2 list-none m-0 p-0">
        {(gifs ?? []).map((g) => (
          <li key={g.id}>
            <button type="button" onClick={() => onPick(`giphy:${g.id}`)} aria-label={`Send ${g.title}`} className="w-full aspect-square p-0 border-0 rounded-[10px] overflow-hidden bg-[var(--bg2,#F8F9FC)] cursor-pointer">
              <img src={g.url} alt="" loading="lazy" className="w-full h-full object-cover" />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
};

export function useGiphyKey(wanted: boolean): string | null {
  const [key, setKey] = useState<string | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let off = false;
    void giphyKey().then((k) => { if (!off) setKey(k); });
    return () => { off = true; };
  }, [wanted]);
  return key;
}
