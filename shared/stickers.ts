/**
 * The app ships no bundled stickers: people add their own, save them from chats, or use GIPHY.
 * The catalog is kept empty so that messages sent with an old app: key still parse and show "Unavailable".
 */
export interface BundledSticker {
  readonly number: number;
  readonly file: string;
  readonly kind: 'sticker' | 'gif';
  readonly width: number;
  readonly height: number;
  readonly alt: string;
  /** Short content hash, used in the URL so a replaced file is never served from an old cache. */
  readonly v: string;
}

export interface StickerPack {
  readonly id: string;
  readonly name: string;
  readonly order: number;
  /** True for the stand-in pack that ships until the real stickers are added. */
  readonly placeholder: boolean;
  /** True for a pack of meme templates ("template": true in pack.json). Tapping one opens the text editor instead of sending it. */
  readonly template: boolean;
  readonly items: readonly BundledSticker[];
  /** Numbers that were removed. They are never reused; old messages show a placeholder. */
  readonly retired: readonly number[];
}

export const STICKER_PACKS: StickerPack[] = [];
