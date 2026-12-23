/**
 * One of the four blocks of the Questions tab (Introduction, Must-have checks, Main interview, Closing):
 * a heading that is itself the Fold / Open button (`aria-expanded`), a one-line description, and its content.
 */
import type { ReactNode } from 'react';
import { GlassPanel, cx } from '../design';
import { useEditor } from './editor-context';

export interface BlockShellProps {
  blockKey: string;
  title: string;
  description: string;
  /** A short line beside the title (a time, a count). */
  meta?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}

export function BlockShell({ blockKey, title, description, meta, actions, children }: BlockShellProps) {
  const { isOpen, setOpen } = useEditor();
  const key = `block:${blockKey}`;
  const open = isOpen(key);
  const headingId = `lexy-block-${blockKey}-heading`;
  const bodyId = `lexy-block-${blockKey}-body`;
  return (
    <GlassPanel level="ruled" as="section" aria-labelledby={headingId}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          {/* The heading IS the fold control (the disclosure pattern): its name is the block's name,
              its state is `aria-expanded`, and the word beside it says the same to the eye. */}
          <h2 id={headingId} className="text-section text-ink">
            <button
              type="button"
              aria-expanded={open}
              aria-controls={bodyId}
              onClick={() => setOpen(key, !open)}
              className={cx(
                'inline-flex min-h-9 items-center gap-2 rounded-control text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-ink max-sm:min-h-11',
              )}
            >
              <span>{title}</span>
              <span aria-hidden="true" className="text-label font-normal text-ink-secondary">
                {open ? 'Fold' : 'Open'}
              </span>
            </button>
          </h2>
          {meta && <p className="mt-0.5 text-meta tabular-nums text-ink-secondary">{meta}</p>}
          <p className="mt-1 max-w-[70ch] text-label text-ink-secondary">{description}</p>
        </div>
        {open && actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      <div id={bodyId} hidden={!open} className={cx('mt-4', open && 'disclosure-body')}>
        {children}
      </div>
    </GlassPanel>
  );
}
