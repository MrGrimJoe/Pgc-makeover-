import React, { useCallback, useEffect, useRef } from 'react';
import {
  EMBED_ORIGIN,
  PLAYING,
  commandMessage,
  embedUrl,
  isFatalPlayerError,
  listeningMessage,
  parsePlayerMessage,
} from '../lib/shorts-player.ts';

interface ShortPlayerProps {
  id: string;
  title: string;
  muted: boolean;
  /** True while the video is really playing (not buffering or paused). */
  onPlaying: (playing: boolean) => void;
  /** The embed refused this video (removed, private, not embeddable here). */
  onUnplayable: () => void;
}

/**
 * The provider's own embedded player, nothing drawn over it. The page mounts exactly one of these (the short on
 * screen); every other short shows a still picture, so a scroll never loads more than one video at a time.
 */
export const ShortPlayer: React.FC<ShortPlayerProps> = ({ id, title, muted, onPlaying, onUnplayable }) => {
  const frame = useRef<HTMLIFrameElement>(null);
  const mutedRef = useRef(muted);
  mutedRef.current = muted;

  const send = useCallback((message: string) => {
    frame.current?.contentWindow?.postMessage(message, EMBED_ORIGIN);
  }, []);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== EMBED_ORIGIN || e.source !== frame.current?.contentWindow) return;
      const m = parsePlayerMessage(e.data);
      if (!m) return;
      if (m.kind === 'error') {
        if (isFatalPlayerError(m.code)) onUnplayable();
        return;
      }
      onPlaying(m.state === PLAYING);
      // The embed always starts muted; apply the person's choice once it is running
      send(commandMessage(mutedRef.current ? 'mute' : 'unMute'));
    };
    window.addEventListener('message', onMessage);
    // No "stopped playing" call here: the page stops its own timer when the person leaves. Only a real message from the
    // player ever starts a watch timer, so a short whose player never reported anything is not counted as a skip.
    return () => window.removeEventListener('message', onMessage);
  }, [onPlaying, onUnplayable, send]);

  useEffect(() => {
    send(commandMessage(muted ? 'mute' : 'unMute'));
  }, [muted, send]);

  return (
    <iframe
      ref={frame}
      title={title}
      src={embedUrl(id, window.location.origin)}
      className="absolute inset-0 w-full h-full border-0 bg-black"
      allow="autoplay; encrypted-media; picture-in-picture"
      referrerPolicy="strict-origin-when-cross-origin"
      sandbox="allow-scripts allow-same-origin allow-presentation"
      data-testid="short-iframe"
      onLoad={() => send(listeningMessage())}
    />
  );
};
