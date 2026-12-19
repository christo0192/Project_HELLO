/**
 * "Buckets" on the Candidates page toolbar: a dropdown like the other controls. Each row is a bucket (colour
 * dot, name, "from <owner>" when it is a colleague's, "New" until opened, the candidate count at the right)
 * and opens its page; the last row, after a line, is "+ New bucket". With no buckets it still opens, with
 * that row and one line saying what a bucket is. The closed button carries a small "New" mark when something
 * shared with the person has not been opened. Not drawn at all on an API without buckets.
 *
 * Keyboard: Enter or Space opens it, Tab walks the rows, Escape closes it and returns focus to the button.
 */

import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { cx } from '../design/cx';
import { BucketFormDialog } from './BucketFormDialog';
import { bucketColourCss, refreshBuckets, useBuckets } from '../../lib/buckets';
import { useAuthUserId } from '../../lib/auth';
import type { BucketColour } from '../../lib/buckets-types';

function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cx('h-4 w-4 shrink-0 text-ink-tertiary transition-transform duration-150', open && 'rotate-180')}
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function BucketsMenu({ className }: { className?: string }) {
  const { state, buckets } = useBuckets();
  const owner = useAuthUserId();
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState(false);
  // The control moves along the row with the window's width: the panel opens toward the side with room.
  const [side, setSide] = useState<'left' | 'right'>('right');
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    };
    const onDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onDown, true);
    };
  }, [open]);

  if (state !== 'ready') return null;

  const anyNew = buckets.some((b) => !b.mine && b.is_new);
  const name = `Buckets, ${buckets.length}${anyNew ? ', new shared bucket' : ''}`;

  async function create(bucketName: string, colour: BucketColour) {
    await api.createBucket({ name: bucketName, colour });
    setDialog(false);
    await refreshBuckets(owner);
  }

  return (
    <div ref={rootRef} data-buckets-menu="" className={cx('relative min-w-0', className)}>
      <button
        ref={buttonRef}
        type="button"
        aria-label={name}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => {
          const box = rootRef.current?.getBoundingClientRect();
          if (box) setSide(box.left + box.width / 2 < window.innerWidth / 2 ? 'left' : 'right');
          setOpen((v) => !v);
        }}
        className={cx(
          'flex min-h-9 w-full min-w-0 items-center gap-2 rounded-control border bg-surface px-2.5 py-1 text-left text-sm font-medium text-ink',
          open ? 'border-[var(--ink)]' : 'border-[var(--control)]',
          'transition-colors duration-hover hover:bg-[var(--c-border-light)] [@media(pointer:coarse)]:min-h-11',
          'focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
        )}
      >
        <span aria-hidden="true" className="shrink-0">
          Buckets
          <span className="ml-1.5 font-normal tabular-nums text-ink-tertiary">{buckets.length}</span>
        </span>
        {anyNew && (
          // The word, not colour alone; the button's name says it too.
          <span aria-hidden="true" data-buckets-new="" className="shrink-0 rounded-chip bg-ink px-1 py-px text-[0.6875rem] font-medium leading-4 text-surface">
            New
          </span>
        )}
        <span className="ml-auto" />
        <Chevron open={open} />
      </button>

      {open && (
        <div
          id={panelId}
          data-buckets-panel=""
          className={cx(
            'glass-modal absolute top-full z-30 mt-2 w-[22rem] max-w-[calc(100vw-3.5rem)] rounded-control p-1.5 text-left',
            side === 'left' ? 'left-0' : 'right-0',
          )}
        >
          {buckets.length === 0 ? (
            <p className="px-2.5 py-2 text-label text-ink-secondary">
              A bucket is a short list of candidates you can share with a colleague. Make one, then tick candidates and add them.
            </p>
          ) : (
            <ul aria-label="Buckets" className="max-h-[18rem] overflow-y-auto overscroll-contain">
              {buckets.map((bucket) => (
                <li key={bucket.id}>
                  <Link
                    to={`/buckets/${bucket.id}`}
                    onClick={() => setOpen(false)}
                    data-bucket-chip=""
                    className="flex min-w-0 items-center gap-2 rounded-control px-2.5 py-2 text-sm text-ink hover:bg-ink/[0.05] focus:outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--ink)]"
                  >
                    <span aria-hidden="true" className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: bucketColourCss(bucket.colour) }} />
                    <span className="min-w-0 truncate font-medium" title={bucket.name}>
                      {bucket.name}
                    </span>
                    {!bucket.mine && <span className="shrink-0 text-label text-ink-secondary">from {bucket.owner_name}</span>}
                    {!bucket.mine && bucket.is_new && (
                      <span className="shrink-0 rounded-chip bg-ink px-1.5 py-px text-meta font-medium text-surface">New</span>
                    )}
                    <span className="ml-auto shrink-0 pl-2 tabular-nums text-label text-ink-secondary">
                      {bucket.size.toLocaleString()}
                      <span className="sr-only"> candidates</span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <div className="mt-1 border-t border-line-strong pt-1">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                setDialog(true);
              }}
              className="flex w-full items-center rounded-control px-2.5 py-2 text-left text-sm font-medium text-ink hover:bg-ink/[0.05] focus:outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--ink)]"
            >
              + New bucket
            </button>
          </div>
        </div>
      )}

      <BucketFormDialog
        open={dialog}
        onClose={() => setDialog(false)}
        title="New bucket"
        description="Make an empty bucket, then tick candidates in the list and add them."
        idPrefix="bucket-new-menu"
        submitLabel="Create bucket"
        returnFocusRef={buttonRef}
        onSubmit={create}
      />
    </div>
  );
}
