import type { LibraryEntry } from '../components/chat/PickerPanel.tsx';

const name = (userId: string) => `dialtone-library-${userId}`;

/** Remembers the person's own and saved stickers, and warms the phone's cache with the files so they show offline. */
export function rememberLibrary(userId: string, items: LibraryEntry[]): void {
  try {
    localStorage.setItem(name(userId), JSON.stringify(items));
  } catch {
    /* storage full or blocked */
  }
  if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) {
    for (const i of items.slice(0, 60)) void fetch(`/api/media/${encodeURIComponent(i.media_id)}`).catch(() => undefined);
  }
}

export function recallLibrary(userId: string): LibraryEntry[] | null {
  try {
    const v = JSON.parse(localStorage.getItem(name(userId)) ?? 'null');
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

export function forgetLibrary(userId: string): void {
  try {
    localStorage.removeItem(name(userId));
  } catch {
    /* ignore */
  }
}
