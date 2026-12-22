/**
 * Ask Hiku pasted pictures (M047): uploading the composer's pictures into a chat, one after the other, and
 * remembering the result on each draft so a second try (after a refused send) does not upload them again.
 * Resolves with the stored pictures in the order the person added them; rejects with `PictureUploadError`
 * carrying the sentence to show.
 */
import { api } from '../../api';
import { pictureErrorText, type DraftPicture } from './picture-drafts';
import { primePictureUrl } from './picture-urls';
import type { HikuPictureRef } from './types';

export class PictureUploadError extends Error {
  readonly text: string;

  constructor(text: string) {
    super(text);
    this.name = 'PictureUploadError';
    this.text = text;
  }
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
