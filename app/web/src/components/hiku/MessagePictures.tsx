/**
 * The pictures of one of the person's own messages (M047 pasted pictures): small thumbnails under the message, each
 * a button that opens the picture larger in a dialog. They come from the stored message's card, so a chat shows
 * them again when it is opened later. A picture is fetched with the page's own sign-in (lib/hiku/picture-urls.ts);
 * until it arrives a quiet placeholder says it is loading, and if it cannot be loaded a plain sentence says so.
 * Names are positions ("Picture 2 of 3"), never a file name: the server keeps none.
 */
import { useRef, useState } from 'react';
import { Dialog } from '../design';
import { cx } from '../design/cx';
import { HIKU_PICTURE_TEXT } from '../../lib/hiku/copy';
import { usePictureUrl } from '../../lib/hiku/picture-urls';
import { parsePicturesCard } from '../../lib/hiku/pictures';
import type { HikuPictureRef } from '../../lib/hiku/types';

function Thumb({ conversationId, picture, n, total }: { conversationId: string; picture: HikuPictureRef; n: number; total: number }) {
  const { state, url } = usePictureUrl(conversationId, picture.id);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  if (state === 'failed') {
    return <p className="max-w-[14rem] text-label text-ink-secondary">{HIKU_PICTURE_TEXT.notLoaded}</p>;
  }
  return (
    <>
      <button
        ref={button}
        type="button"
        disabled={state !== 'ready'}
        onClick={() => setOpen(true)}
        aria-label={HIKU_PICTURE_TEXT.openName(n, total)}
        className={cx(
          'h-24 w-24 overflow-hidden rounded-control border border-line-strong bg-surface-secondary sm:h-28 sm:w-28',
          'focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
          state === 'ready' ? 'cursor-zoom-in' : 'cursor-progress',
        )}
      >
        {url ? <img src={url} alt="" className="h-full w-full object-cover" /> : <span className="flex h-full w-full items-center justify-center px-1 text-center text-label text-ink-tertiary">{HIKU_PICTURE_TEXT.loading}</span>}
      </button>
      {url && (
        <Dialog open={open} onClose={() => setOpen(false)} title={HIKU_PICTURE_TEXT.viewTitle(n, total)} idPrefix={`hiku-picture-${picture.id}`} returnFocusRef={button}>
          <img src={url} alt={HIKU_PICTURE_TEXT.thumbnailName(n, total)} className="max-h-[70vh] w-full rounded-control object-contain" />
        </Dialog>
      )}
    </>
  );
}

export function MessagePictures({ conversationId, card }: { conversationId: string; card: unknown }) {
  const pictures = parsePicturesCard(card);
  if (pictures.length === 0) return null;
  return (
    <ul aria-label={HIKU_PICTURE_TEXT.sentGroupName} className="flex flex-wrap justify-end gap-2" data-hiku-message-pictures="">
      {pictures.map((p, i) => (
        <li key={p.id}>
          <Thumb conversationId={conversationId} picture={p} n={i + 1} total={pictures.length} />
        </li>
      ))}
    </ul>
  );
}
