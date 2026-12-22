/**
 * The pictures waiting in the composer (M047 pasted pictures): one thumbnail each, in the order they will be
 * seen, with a Remove button named for its place ("Remove picture 2 of 3"). A picture still being made ready
 * shows a quiet placeholder and says so. Keyboard: every Remove is a real button in the tab order; after one is
 * removed, focus goes to the next Remove, else the previous, else the box (`onFocusBox`), so it never falls to
 * the page. Colours are theme tokens only.
 */
import { useRef } from 'react';
import { cx } from '../design/cx';
import { HIKU_PICTURE_TEXT } from '../../lib/hiku/copy';
import type { DraftPicture } from '../../lib/hiku/picture-drafts';

export function PictureStrip({
  items,
  onRemove,
  onFocusBox,
}: {
  items: readonly DraftPicture[];
  onRemove: (key: string) => void;
  onFocusBox: () => void;
}) {
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  if (items.length === 0) return null;
  const remove = (key: string, index: number) => {
    const neighbour = items[index + 1] ?? items[index - 1] ?? null;
    onRemove(key);
    requestAnimationFrame(() => {
      const next = neighbour ? buttons.current.get(neighbour.key) : null;
      if (next) next.focus();
      else onFocusBox();
    });
  };
  return (
    <ul aria-label={HIKU_PICTURE_TEXT.groupName} className="mb-2 flex flex-wrap gap-2" data-hiku-picture-strip="">
      {items.map((item, i) => (
        <li key={item.key} className="relative h-16 w-16 shrink-0 overflow-hidden rounded-control border border-line-strong bg-surface-secondary">
          {item.previewUrl ? (
            <img src={item.previewUrl} alt={HIKU_PICTURE_TEXT.thumbnailName(i + 1, items.length)} className="h-full w-full object-cover" />
          ) : (
            <span className="flex h-full w-full items-center justify-center px-1 text-center text-label text-ink-tertiary">{HIKU_PICTURE_TEXT.preparing}</span>
          )}
          <button
            ref={(el) => {
              if (el) buttons.current.set(item.key, el);
              else buttons.current.delete(item.key);
            }}
            type="button"
            onClick={() => remove(item.key, i)}
            aria-label={HIKU_PICTURE_TEXT.removeName(i + 1, items.length)}
            className={cx(
              'absolute right-0.5 top-0.5 inline-flex h-6 w-6 items-center justify-center rounded-full bg-ink/70 text-surface',
              'transition-colors duration-hover hover:bg-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-surface focus-visible:ring-offset-1 focus-visible:ring-offset-ink',
              '[@media(pointer:coarse)]:h-8 [@media(pointer:coarse)]:w-8',
            )}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" aria-hidden="true" className="h-3 w-3">
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </li>
      ))}
    </ul>
  );
}
