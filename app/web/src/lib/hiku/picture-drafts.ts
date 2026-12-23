/**
 * Ask Hiku pasted pictures (M047): the pictures waiting in the composer, before the message is sent.
 *
 * Each added file is made ready in the browser (lib/hiku/pictures.ts), shown as a thumbnail the person can
 * remove, and uploaded only when they send (uploads are kept on the draft, so a failed send does not upload the
 * same picture twice). At most 4. A refusal is a plain sentence in `error`, never a throw.
 */
import { useCallback, useRef, useState } from 'react';
import { ApiError } from '../api-client';
import { HIKU_PICTURE_TEXT } from './copy';
import { blobToDataUrl, isPictureType, PICTURE_MAX_COUNT, preparePicture, type PictureCodec } from './pictures';
import type { HikuPictureRef } from './types';

export interface DraftPicture {
  key: string;
  status: 'preparing' | 'ready';
  /** The made-ready file (null while preparing). */
  file: File | null;
  /** A `data:` URL of it for the thumbnail (null while preparing). */
  previewUrl: string | null;
  width: number;
  height: number;
  /** Where it was uploaded, once it was: sending into another chat uploads it again. */
  uploaded: { conversationId: string; ref: HikuPictureRef } | null;
}

export interface PictureDrafts {
  items: DraftPicture[];
  /** The last refusal, in the server's words where the server has them; null when none. */
  error: string | null;
  /** What a screen reader hears when something was added or removed. */
  announcement: string;
  /** True while any picture is still being made ready. */
  busy: boolean;
  /** The pictures ready to send, in order. */
  ready: () => DraftPicture[];
  add: (files: readonly File[]) => void;
  remove: (key: string) => void;
  clear: () => void;
  setError: (text: string | null) => void;
  /** Forget where the pictures were uploaded: the next send uploads them again (after the server refused them). */
  forgetUploads: () => void;
  markUploaded: (key: string, conversationId: string, ref: HikuPictureRef) => void;
}

let counter = 0;

export function usePictureDrafts(codec?: PictureCodec): PictureDrafts {
  const [items, setItems] = useState<DraftPicture[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const latest = useRef<DraftPicture[]>([]);
  const write = useCallback((next: DraftPicture[]) => {
    latest.current = next;
    setItems(next);
  }, []);

  const add = useCallback(
    (files: readonly File[]) => {
      if (files.length === 0) return;
      setError(null);
      const picked: File[] = [];
      for (const f of files) {
        if (!isPictureType(f.type) || f.size === 0) {
          setError(HIKU_PICTURE_TEXT.unsupported);
          continue;
        }
        picked.push(f);
      }
      const room = PICTURE_MAX_COUNT - latest.current.length;
      const taken = picked.slice(0, Math.max(0, room));
      if (picked.length > taken.length) setError(HIKU_PICTURE_TEXT.tooMany);
      if (taken.length === 0) return;
      const fresh: DraftPicture[] = taken.map(() => ({ key: `pic-${(counter += 1)}`, status: 'preparing', file: null, previewUrl: null, width: 0, height: 0, uploaded: null }));
      write([...latest.current, ...fresh]);
      taken.forEach(async (file, i) => {
        const key = fresh[i].key;
        const prepared = await preparePicture(file, codec);
        if (!latest.current.some((d) => d.key === key)) return; // removed meanwhile
        if (!prepared.ok) {
          write(latest.current.filter((d) => d.key !== key));
          setError(prepared.text);
          return;
        }
        let previewUrl: string | null = null;
        try {
          previewUrl = await blobToDataUrl(prepared.file);
        } catch {
          previewUrl = null;
        }
        if (!latest.current.some((d) => d.key === key)) return;
        const next = latest.current.map((d) => (d.key === key ? { ...d, status: 'ready' as const, file: prepared.file, previewUrl, width: prepared.width, height: prepared.height } : d));
        write(next);
        setAnnouncement(HIKU_PICTURE_TEXT.added(next.findIndex((d) => d.key === key) + 1, next.length));
      });
    },
    [codec, write],
  );

  const remove = useCallback(
    (key: string) => {
      write(latest.current.filter((d) => d.key !== key));
      setError(null);
      setAnnouncement(HIKU_PICTURE_TEXT.removed);
    },
    [write],
  );

  const clear = useCallback(() => {
    write([]);
    setError(null);
  }, [write]);

  const markUploaded = useCallback(
    (key: string, conversationId: string, ref: HikuPictureRef) => {
      write(latest.current.map((d) => (d.key === key ? { ...d, uploaded: { conversationId, ref } } : d)));
    },
    [write],
  );

  const forgetUploads = useCallback(() => {
    write(latest.current.map((d) => (d.uploaded ? { ...d, uploaded: null } : d)));
  }, [write]);

  const ready = useCallback(() => latest.current.filter((d) => d.status === 'ready' && d.file), []);

  return { items, error, announcement, busy: items.some((d) => d.status === 'preparing'), ready, add, remove, clear, setError, forgetUploads, markUploaded };
}

/** The refusals of a message that named pictures: the same send can never succeed, so it is dropped, not left to Retry. */
export function refusesPictures(error: unknown): boolean {
  return error instanceof ApiError && (error.code === 'picture_not_found' || error.code === 'pictures_too_large' || error.code === 'pictures_unavailable');
}

/** The sentence for a refused or failed picture upload (the route's codes). */
export function pictureErrorText(error: unknown): string {
  if (!(error instanceof ApiError)) return HIKU_PICTURE_TEXT.failed;
  if (error.status === 429) return HIKU_PICTURE_TEXT.tooManyRequests;
  if (error.status === 404) return HIKU_PICTURE_TEXT.unavailable;
  switch (error.code) {
    case 'conversation_archived':
      return HIKU_PICTURE_TEXT.archived;
    case 'picture_limit':
      return HIKU_PICTURE_TEXT.tooManyWaiting;
    case 'picture_too_large':
      return HIKU_PICTURE_TEXT.tooLarge;
    case 'invalid_request':
    case 'unsupported_picture':
      return HIKU_PICTURE_TEXT.unsupported;
    case 'not_clean':
      return error.reason === 'infected' ? HIKU_PICTURE_TEXT.infected : HIKU_PICTURE_TEXT.notScanned;
    case 'pictures_unavailable':
      return HIKU_PICTURE_TEXT.unavailable;
    case 'picture_dimensions':
      return error.message.trim() !== '' && !/^\d{3}\b/.test(error.message) ? error.message.trim() : HIKU_PICTURE_TEXT.failed;
    default:
      return error.status === 413 ? HIKU_PICTURE_TEXT.tooLarge : HIKU_PICTURE_TEXT.failed;
  }
}
