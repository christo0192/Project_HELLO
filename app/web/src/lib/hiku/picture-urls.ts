/**
 * Ask Hiku pasted pictures (M047): a stored picture as an address an <img> can show.
 *
 * The route answers only the chat's owner and needs the page's own sign-in, so an <img src> cannot fetch it
 * (it carries no sign-in). The page fetches it with its client and keeps it as a `data:` URL (the page's content
 * policy allows images from `self` and `data:`, not `blob:`). A few dozen are kept for the tab, bounded by count and by
 * total size (lib/hiku/picture-cache.ts), and forgotten at sign-out; a picture the person just added is put there from
 * the thumbnail they saw.
 */
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { blobToDataUrl } from './pictures';
import { cachedPictureUrl, clearPictureCache, rememberPictureUrl } from './picture-cache';

const inflight = new Map<string, Promise<string>>();

const keyOf = (conversationId: string, pictureId: string) => `${conversationId}/${pictureId}`;

export function primePictureUrl(conversationId: string, pictureId: string, dataUrl: string): void {
  rememberPictureUrl(keyOf(conversationId, pictureId), dataUrl);
}

/** For tests: forget everything. */
export function resetPictureUrlsForTests(): void {
  clearPictureCache();
  inflight.clear();
}

export function loadPictureUrl(conversationId: string, pictureId: string): Promise<string> {
  const key = keyOf(conversationId, pictureId);
  const held = cachedPictureUrl(key);
  if (held) return Promise.resolve(held);
  const running = inflight.get(key);
  if (running) return running;
  const promise = api
    .hikuPicture(conversationId, pictureId)
    .then(({ blob }) => blobToDataUrl(blob))
    .then((url) => {
      rememberPictureUrl(key, url);
      return url;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
}

export type PictureUrlState = { state: 'loading'; url: null } | { state: 'ready'; url: string } | { state: 'failed'; url: null };

export function usePictureUrl(conversationId: string, pictureId: string): PictureUrlState {
  const [result, setResult] = useState<PictureUrlState>(() => {
    const held = cachedPictureUrl(keyOf(conversationId, pictureId));
    return held ? { state: 'ready', url: held } : { state: 'loading', url: null };
  });
  useEffect(() => {
    let live = true;
    const held = cachedPictureUrl(keyOf(conversationId, pictureId));
    if (held) {
      setResult({ state: 'ready', url: held });
      return undefined;
    }
    setResult({ state: 'loading', url: null });
    loadPictureUrl(conversationId, pictureId).then(
      (url) => live && setResult({ state: 'ready', url }),
      () => live && setResult({ state: 'failed', url: null }),
    );
    return () => {
      live = false;
    };
  }, [conversationId, pictureId]);
  return result;
}
