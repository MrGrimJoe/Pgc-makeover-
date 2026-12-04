import { MEDIA_SIZE_CAPS, sizeMessage, THUMBNAIL_MAX_BYTES } from '../../shared/media-rules.ts';
import { uploadBlob } from './media-upload.ts';

/** A still from the start of the clip, so the feed can show a picture without downloading the video. Null if the phone cannot draw one. */
async function poster(file: File): Promise<{ thumb: Blob | null; width: number; height: number }> {
  const none = { thumb: null, width: 0, height: 0 };
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  try {
    return await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(none), 5000);
      const done = (v: typeof none | { thumb: Blob | null; width: number; height: number }) => { clearTimeout(timer); resolve(v); };
      video.onerror = () => done(none);
      video.onloadeddata = () => {
        const { videoWidth: w, videoHeight: h } = video;
        const scale = Math.min(1, 480 / Math.max(w, h, 1));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(w * scale));
        canvas.height = Math.max(1, Math.round(h * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) return done(none);
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((b) => done({ thumb: b && b.size <= THUMBNAIL_MAX_BYTES ? b : null, width: w, height: h }), 'image/jpeg', 0.6);
      };
      video.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Clips under this size go up as they are: re-encoding takes as long as the clip, so it is only done when it saves a lot. */
const SHRINK_OVER = 3 * 1024 * 1024;
const SHRINK_MAX_INPUT = 40 * 1024 * 1024;
const SHRINK_MAX_SECONDS = 90;

/** Re-records a big clip at 720 px and about 1.2 Mbit/s. Returns the original when this browser cannot do it with sound. */
export async function shrinkVideo(file: File): Promise<File> {
  if (file.size <= SHRINK_OVER || file.size > SHRINK_MAX_INPUT) return file;
  if (typeof MediaRecorder === 'undefined') return file;
  const type = ['video/mp4;codecs=avc1,mp4a', 'video/webm;codecs=vp9,opus', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t));
  const video = document.createElement('video') as HTMLVideoElement & { captureStream?: () => MediaStream };
  const canvas = document.createElement('canvas');
  if (!type || !video.captureStream || !canvas.captureStream) return file;
  const url = URL.createObjectURL(file);
  try {
    video.src = url;
    video.playsInline = true;
    video.volume = 0;
    await new Promise((ok, bad) => { video.onloadedmetadata = ok; video.onerror = bad; setTimeout(bad, 5000); });
    if (!(video.duration <= SHRINK_MAX_SECONDS)) return file;
    const scale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.round((video.videoWidth * scale) / 2) * 2;
    canvas.height = Math.round((video.videoHeight * scale) / 2) * 2;
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    await video.play();
    const out = canvas.captureStream(30);
    video.captureStream().getAudioTracks().forEach((t) => out.addTrack(t));
    const chunks: Blob[] = [];
    const recorder = new MediaRecorder(out, { mimeType: type, videoBitsPerSecond: 1_200_000, audioBitsPerSecond: 96_000 });
    recorder.ondataavailable = (e) => chunks.push(e.data);
    const stopped = new Promise((ok) => { recorder.onstop = ok; });
    const draw = () => { ctx.drawImage(video, 0, 0, canvas.width, canvas.height); if (!video.ended) requestAnimationFrame(draw); };
    recorder.start(1000);
    draw();
    await new Promise((ok, bad) => { video.onended = ok; setTimeout(bad, (video.duration + 10) * 1000); });
    recorder.stop();
    await stopped;
    const mime = type.split(';')[0]!;
    const small = new File(chunks, 'clip', { type: mime });
    return small.size > 0 && small.size < file.size ? small : file;
  } catch {
    return file;
  } finally {
    video.pause();
    URL.revokeObjectURL(url);
  }
}

export async function uploadVideo(picked: File) {
  const file = await shrinkVideo(picked);
  if (file.size > MEDIA_SIZE_CAPS.video) throw new Error(sizeMessage('video', file.size, file.type));
  const p = await poster(file);
  return uploadBlob(file, 'video', { width: p.width, height: p.height, thumb: p.thumb });
}
