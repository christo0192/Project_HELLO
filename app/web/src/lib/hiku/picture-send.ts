/**
 * Ask Hiku pasted pictures (M047): uploading the composer's pictures into a chat, one after the other, and
 * remembering the result on each draft so a second try (after a refused send) does not upload them again.
 * Resolves with the stored pictures in the order the person added them; rejects with `PictureUploadError`
 * carrying the sentence to show.
 */
import { api } from '../../api';
import { pictureErrorText, type DraftPicture } from './picture-drafts';
import { HIKU_PICTURE_TEXT } from './copy';
import { loadPictureUrl, primePictureUrl } from './picture-urls';
import type { HikuPictureRef } from './types';

/** A `data:<type>;base64,<bytes>` URL as a Blob, without a request (the page's content policy does not allow fetching data: URLs). */
export function dataUrlToBlob(url: string): Blob {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/.exec(url);
  if (!match) throw new Error('not_a_data_url');
  const binary = atob(match[2]);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: match[1] });
}

export class PictureUploadError extends Error {
  readonly text: string;

  constructor(text: string) {
    super(text);
    this.name = 'PictureUploadError';
    this.text = text;
  }
}

/**
 * Send an earlier message's pictures again (Retry after an error reply): each is fetched (the browser still holds it, or
 * the server answers) and uploaded into this chat as a new picture, so the earlier message keeps its own. A picture that
 * is gone (a candidate erasure removed it) stops the whole send with "This picture is no longer available."
 */
export async function reuploadPictures(conversationId: string, refs: readonly HikuPictureRef[]): Promise<HikuPictureRef[]> {
  const out: HikuPictureRef[] = [];
  for (const ref of refs) {
    let blob: Blob;
    try {
      const url = await loadPictureUrl(conversationId, ref.id);
      blob = dataUrlToBlob(url);
    } catch {
      throw new PictureUploadError(HIKU_PICTURE_TEXT.gone);
    }
    const file = new File([blob], ref.mime === 'image/jpeg' ? 'picture.jpg' : ref.mime === 'image/webp' ? 'picture.webp' : 'picture.png', { type: ref.mime });
    try {
      const { picture } = await api.hikuUploadPicture(conversationId, file);
      out.push(picture);
    } catch (error) {
      throw new PictureUploadError(pictureErrorText(error));
    }
  }
  return out;
}

export async function uploadDraftPictures(
  conversationId: string,
  drafts: readonly DraftPicture[],
  markUploaded: (key: string, conversationId: string, ref: HikuPictureRef) => void,
): Promise<HikuPictureRef[]> {
  const refs: HikuPictureRef[] = [];
  for (const draft of drafts) {
    if (draft.uploaded && draft.uploaded.conversationId === conversationId) {
      refs.push(draft.uploaded.ref);
      continue;
    }
    if (!draft.file) throw new PictureUploadError(pictureErrorText(null));
    try {
      const { picture } = await api.hikuUploadPicture(conversationId, draft.file);
      markUploaded(draft.key, conversationId, picture);
      // The thumbnail in the transcript is the one the person just saw: no second download.
      if (draft.previewUrl) primePictureUrl(conversationId, picture.id, draft.previewUrl);
      refs.push(picture);
    } catch (error) {
      throw new PictureUploadError(pictureErrorText(error));
    }
  }
  return refs;
}
