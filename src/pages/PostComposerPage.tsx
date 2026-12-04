import React, { useRef, useState } from 'react';
import type { MediaItem } from '../../shared/schema.ts';
import { BarChart2, Image, Pencil, Smile, X } from 'lucide-react';
import { ImageEditor } from '../components/ImageEditor.tsx';
import { fetchMediaBlob } from '../lib/media-actions.ts';
import { checkPollOptions, POLL_MAX_OPTIONS, POLL_MIN_OPTIONS, POLL_OPTION_MAX } from '../../shared/poll.ts';
import { PickerPanel } from '../components/chat/PickerPanel.tsx';
import { MediaPreview } from '../components/chat/MediaPreview.tsx';
import { StickerView } from '../components/StickerView.tsx';
import { useFocusTrap } from '../lib/focus-trap.ts';
import { browserMediaEnv, compressPhoto } from '../lib/media.ts';
import { prepareAndUpload, uploadBlob } from '../lib/media-upload.ts';
import { uploadVideo } from '../lib/video.ts';
import { invalidateFeedFor } from '../feed-pipeline/index.ts';

interface PostComposerPageProps {
  /** The signed-in person (recent stickers are remembered per person on this device). */
  currentUserId: string;
  onPostCreated: () => void;
  onCancel?: () => void;
}

export const PostComposerPage: React.FC<PostComposerPageProps> = ({
  currentUserId,
  onPostCreated,
  onCancel,
}) => {
  const [body, setBody] = useState('');
  const [mediaList, setMediaList] = useState<MediaItem[]>([]);
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // A post carries photos OR one sticker/GIF (polls join them later), never a mix
  const [stickerKey, setStickerKey] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [addFiles, setAddFiles] = useState<File[] | null>(null);
  const [libraryKey, setLibraryKey] = useState(0);
  // A photo being given text: the upload it replaces (null for a finished template that is only being added)
  const [editTarget, setEditTarget] = useState<{ id: string; blob: Blob } | null>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  useFocusTrap(sheetRef, () => setPickerOpen(false), pickerOpen);
  // null = no poll; otherwise the option texts being typed
  const [pollOptions, setPollOptions] = useState<string[] | null>(null);
  const hasVideo = mediaList.some((m) => m.kind === 'video');
  const photoPickerDisabled = hasVideo || mediaList.length >= 4 || uploading || !!stickerKey || pollOptions !== null;
  const pollCheck = pollOptions ? checkPollOptions(pollOptions) : null;
  const pollReady = !pollOptions || (pollCheck?.ok ?? false);

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    if (mediaList.length + files.length > 4) {
      setError('Maximum 4 images allowed.');
      return;
    }

    const picked = Array.from(files);
    if (picked.some((f) => f.type.startsWith('video/')) && (picked.length > 1 || mediaList.length > 0)) {
      setError('A video is posted on its own.');
      e.target.value = '';
      return;
    }

    setUploading(true);
    setError(null);

    try {
      const env = browserMediaEnv();
      for (let i = 0; i < files.length; i++) {
        const file = files[i]!;
        if (file.type.startsWith('video/')) {
          const video = await uploadVideo(file);
          setMediaList((prev) => [...prev, video]);
          continue;
        }
        // Scaled to 1600 px and re-encoded on the phone before upload: saves data, drops EXIF
        const prepared = await compressPhoto(file, env);
        const mediaItem = await uploadBlob(prepared.blob, 'photo', { width: prepared.width, height: prepared.height, thumb: prepared.thumb });
        setMediaList((prev) => [...prev, mediaItem]);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setUploading(false);
      e.target.value = '';
    }
  };

  /** Compresses and uploads one finished picture (for example an edited template) and adds it to the post. */
  const addPhotoFile = async (file: File, replaceId?: string) => {
    setUploading(true);
    setError(null);
    try {
      const prepared = await compressPhoto(file, browserMediaEnv());
      const item = await uploadBlob(prepared.blob, 'photo', { width: prepared.width, height: prepared.height, thumb: prepared.thumb });
      setMediaList((prev) => (replaceId ? prev.map((m) => (m.id === replaceId ? item : m)) : prev.length < 4 ? [...prev, item] : prev));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setUploading(false);
    }
  };

  const handleRemoveMedia = (mediaId: string) => {
    setMediaList((prev) => prev.filter((m) => m.id !== mediaId));
  };

  // A picture, meme or sticker can be posted on its own; a poll needs its question (the text)
  const canPost = !submitting && !uploading && pollReady && (!!body.trim() || (pollOptions === null && (mediaList.length > 0 || !!stickerKey)));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canPost) return;

    setSubmitting(true);
    setError(null);

    try {
      const res = await fetch('/api/posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          body: body.trim(),
          media_ids: mediaList.map((m) => m.id),
          ...(stickerKey ? { sticker_key: stickerKey } : {}),
          ...(pollOptions && pollCheck?.ok ? { poll: { options: pollCheck.options } } : {}),
        }),
      });

      if (!res.ok) {
        const errData = (await res.json()) as { error?: string };
        throw new Error(errData.error || 'Failed to publish post');
      }

      setBody('');
      setMediaList([]);
      setStickerKey(null);
      setPollOptions(null);
      await invalidateFeedFor(currentUserId); // the feed asks the server for the newest posts the next time it opens
      onPostCreated();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="w-full max-w-content mx-auto min-h-screen bg-[var(--bg,#fff)] flex flex-col">
      {/* Top bar 48px: Cancel (muted) left, "New post" centered, Post (blue) right */}
      <div className="min-h-[48px] px-4 flex items-center justify-between border-b border-[var(--line,#E8EBF0)] font-semibold">
        <button
          type="button"
          onClick={onCancel || onPostCreated}
          className="text-[1rem] font-normal text-[var(--muted,#5B6577)] hover:text-[var(--text,#17233A)] cursor-pointer min-h-[44px] flex items-center bg-transparent border-0 p-0"
        >
          Cancel
        </button>

        <span className="text-[1rem] font-semibold text-[var(--text,#17233A)]">
          New post
        </span>

        <button
          type="button"
          onClick={handleSubmit}
          disabled={!canPost}
          className="text-[1rem] font-semibold text-[var(--blue,#244C8A)] disabled:opacity-40 cursor-pointer min-h-[44px] min-w-[44px] justify-end flex items-center bg-transparent border-0 p-0"
        >
          {submitting ? 'Posting...' : 'Post'}
        </button>
      </div>

      {error && (
        <div role="alert" className="m-4 p-2.5 rounded-[8px] bg-[var(--bg2,#F8F9FC)] border border-[var(--danger,#B23A40)] text-[var(--danger,#B23A40)] text-[0.866667rem]">
          {error}
        </div>
      )}

      {/* Borderless 17px textarea, min height 150px, 16px padding */}
      <textarea
        value={body}
        onChange={(e) => setBody(e.target.value)}
        placeholder="What's happening? Use #topics so classmates can find it"
        aria-label="What's happening? Use #topics so classmates can find it"
        maxLength={1000}
        autoFocus
        className="w-full border-0 outline-none resize-none bg-transparent text-[var(--text,#17233A)] text-[1.133333rem] p-4 min-h-[150px] leading-relaxed"
      />

      {/* Image thumbnails 72px square, 8px radius, in a row */}
      {mediaList.length > 0 && (
        <div className="flex gap-2 px-4 py-2 overflow-x-auto">
          {mediaList.map((m) => (
            <div
              key={m.id}
              className="relative w-[72px] h-[72px] rounded-[8px] overflow-hidden bg-[var(--bg2,#F8F9FC)] border border-[var(--line,#E8EBF0)] shrink-0"
            >
              <img
                src={`/api/media/${m.id}`}
                alt="Upload preview"
                className="w-full h-full object-cover"
              />
              <button
                type="button"
                onClick={() => void fetchMediaBlob(m.id).then((blob) => setEditTarget({ id: m.id, blob })).catch((e: Error) => setError(e.message))}
                aria-label="Add text to image"
                className="absolute bottom-0 left-0 w-[44px] h-[44px] min-w-[44px] min-h-[44px] flex items-end justify-start text-white cursor-pointer"
              >
                <span className="m-1 p-1 rounded-full bg-[#17233A]/70 flex items-center justify-center"><Pencil className="w-3 h-3" aria-hidden="true" /></span>
              </button>
              <button
                type="button"
                onClick={() => handleRemoveMedia(m.id)}
                aria-label="Remove image"
                className="absolute top-0 right-0 w-[44px] h-[44px] min-w-[44px] min-h-[44px] flex items-center justify-center text-white cursor-pointer"
              >
                <span className="p-1 rounded-full bg-[#17233A]/70 hover:bg-[var(--danger,#B23A40)] transition-colors flex items-center justify-center">
                  <X className="w-3 h-3 stroke-[2]" />
                </span>
              </button>
            </div>
          ))}
        </div>
      )}

      {stickerKey && (
        <div className="flex items-center gap-2 px-4 py-2">
          <StickerView stickerKey={stickerKey} size={96} />
          <button type="button" onClick={() => setStickerKey(null)} aria-label="Remove sticker" className="min-h-[44px] px-3 rounded-full border border-[var(--line,#E8EBF0)] bg-[var(--bg,#fff)] text-[0.866667rem] text-[var(--text,#17233A)] cursor-pointer">Remove</button>
        </div>
      )}

      {/* Image attach icon button */}
      <div className="px-4 py-1 flex items-center gap-2">
        {/* A real button (aria-label is not allowed on <label>): focusable, Enter/Space work,
            and disabled is a true disabled state rather than a pointer-events hack. */}
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={photoPickerDisabled}
          title="Add photo or video"
          aria-label="Add photo"
          className="w-[44px] h-[44px] flex items-center justify-center text-[var(--blue,#244C8A)] hover:opacity-80 cursor-pointer transition-opacity bg-transparent border-0 p-0 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <Image className="w-6 h-6 stroke-[1.7]" aria-hidden="true" />
        </button>
        {/* Hidden native input, driven by the button above. Not focusable or exposed on its own. */}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp,video/mp4,video/webm"
          multiple
          onChange={handleFileSelect}
          tabIndex={-1}
          aria-hidden="true"
          className="hidden"
        />
        <button
          type="button"
          onClick={() => setPickerOpen(true)}
          disabled={mediaList.length > 0 || uploading || pollOptions !== null}
          title="Add sticker or GIF"
          aria-label="Add sticker or GIF"
          className="w-[44px] h-[44px] flex items-center justify-center text-[var(--blue,#244C8A)] hover:opacity-80 cursor-pointer transition-opacity bg-transparent border-0 p-0 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <Smile className="w-6 h-6 stroke-[1.7]" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => setPollOptions(['', ''])}
          disabled={mediaList.length > 0 || uploading || !!stickerKey || pollOptions !== null}
          title="Add poll"
          aria-label="Add poll"
          className="w-[44px] h-[44px] flex items-center justify-center text-[var(--blue,#244C8A)] hover:opacity-80 cursor-pointer transition-opacity bg-transparent border-0 p-0 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <BarChart2 className="w-6 h-6 stroke-[1.7]" aria-hidden="true" />
        </button>
        {uploading && <span className="text-[0.866667rem] text-[var(--muted,#5B6577)]">Uploading...</span>}
      </div>

      {pollOptions && (
        <fieldset className="mx-4 mb-2 p-3 rounded-[12px] border border-[var(--line,#E8EBF0)]">
          <legend className="px-1 text-[0.866667rem] font-medium text-[var(--muted,#5B6577)]">Poll options</legend>
          <div className="flex flex-col gap-2">
            {pollOptions.map((text, i) => (
              <div key={i} className="flex items-center gap-2">
                <input
                  type="text"
                  value={text}
                  maxLength={POLL_OPTION_MAX}
                  onChange={(e) => setPollOptions((prev) => (prev ? prev.map((t, j) => (j === i ? e.target.value : t)) : prev))}
                  aria-label={`Poll option ${i + 1}`}
                  placeholder={`Option ${i + 1}`}
                  className="flex-1 min-h-[44px] px-3 rounded-[8px] border border-[var(--line,#E8EBF0)] bg-transparent text-[1rem] text-[var(--text,#17233A)]"
                />
                {pollOptions.length > POLL_MIN_OPTIONS && (
                  <button
                    type="button"
                    onClick={() => setPollOptions((prev) => (prev ? prev.filter((_, j) => j !== i) : prev))}
                    aria-label={`Remove poll option ${i + 1}`}
                    className="w-[44px] h-[44px] flex items-center justify-center bg-transparent border-0 text-[var(--muted,#5B6577)] cursor-pointer"
                  >
                    <X className="w-4 h-4" aria-hidden="true" />
                  </button>
                )}
              </div>
            ))}
          </div>
          <div className="mt-2 flex items-center justify-between">
            <button
              type="button"
              onClick={() => setPollOptions((prev) => (prev ? [...prev, ''] : prev))}
              disabled={pollOptions.length >= POLL_MAX_OPTIONS}
              className="min-h-[44px] px-3 bg-transparent border-0 text-[0.933333rem] font-semibold text-[var(--blue,#244C8A)] disabled:opacity-40 cursor-pointer"
            >
              Add option
            </button>
            <button
              type="button"
              onClick={() => setPollOptions(null)}
              className="min-h-[44px] px-3 bg-transparent border-0 text-[0.933333rem] text-[var(--danger,#B23A40)] cursor-pointer"
            >
              Remove poll
            </button>
          </div>
          {pollCheck && !pollCheck.ok && pollOptions.some((t) => t.trim()) && (
            <p role="status" className="mt-1 text-[0.8rem] text-[var(--muted,#5B6577)]">{pollCheck.error}</p>
          )}
          <p className="mt-1 text-[0.8rem] text-[var(--muted,#5B6577)]">The poll closes when the post disappears. Results show after someone votes.</p>
        </fieldset>
      )}

      {/* Subtle-background note with 12px radius, 13px muted text and an 8px yellow dot */}
      <div className="m-4 p-3 rounded-[12px] bg-[var(--bg2,#F8F9FC)] text-[0.866667rem] text-[var(--muted,#5B6577)] flex items-center">
        <i className="inline-block w-2 h-2 rounded-full bg-[var(--yellow,#F2C94C)] mr-1.5 shrink-0" />
        <span>Disappears in 7 days, or 14 if 3 classmates engage.</span>
      </div>

      {pickerOpen && (
        <div className="fixed inset-0 pl-[var(--nav-w,0px)] z-50 flex items-end justify-center bg-black/50" onClick={() => setPickerOpen(false)}>
          <div ref={sheetRef} role="dialog" aria-modal="true" aria-label="Choose a sticker or GIF" tabIndex={-1} onClick={(e) => e.stopPropagation()} className="w-full max-w-content h-[60vh] bg-[var(--bg,#fff)] rounded-t-[16px] flex flex-col pb-[env(safe-area-inset-bottom,0px)]">
            <div className="flex-1 min-h-0">
              <PickerPanel userId={currentUserId} reloadKey={libraryKey} onPick={(key) => { setStickerKey(key); setPickerOpen(false); }} onAddFiles={(files) => setAddFiles(files)} onTemplateEdited={(file) => { setPickerOpen(false); void addPhotoFile(file); }} />
            </div>
            <button type="button" onClick={() => setPickerOpen(false)} className="min-h-[44px] bg-transparent border-0 text-[0.933333rem] font-semibold text-[var(--muted,#5B6577)] cursor-pointer">Close</button>
          </div>
        </div>
      )}
      {editTarget && (
        <ImageEditor
          source={editTarget.blob}
          doneLabel="Use this picture"
          onCancel={() => setEditTarget(null)}
          onDone={async ({ file }) => {
            const id = editTarget.id;
            setEditTarget(null);
            await addPhotoFile(file, id);
          }}
        />
      )}
      {addFiles && (
        <MediaPreview
          files={addFiles}
          mode="library"
          onCancel={() => setAddFiles(null)}
          onConfirm={async (items) => {
            for (const item of items) {
              const uploaded = await prepareAndUpload(item);
              const r = await fetch('/api/stickers/library', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ media_id: uploaded.id }) });
              if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error || 'Could not add it.');
            }
            setAddFiles(null);
            setLibraryKey((k) => k + 1);
          }}
        />
      )}
    </div>
  );
};
