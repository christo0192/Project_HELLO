/**
 * "Buckets" on the Candidates page toolbar: a dropdown like the other controls. Each row is a bucket (colour
 * dot, name, "from <owner>" when it is a colleague's, "New" until opened, the candidate count at the right)
 * and opens its page; the last row, after a line, is "+ New bucket". With no buckets it still opens, with
 * that row and one line saying what a bucket is. The closed button carries a small "New" mark when something
 * shared with the person has not been opened. Not drawn at all on an API without buckets.
 *
 * Keyboard: Enter or Space opens it, Tab walks the rows, Escape closes it and returns focus to the button.
 *
 * FILTER (0227): given `onFilter` (the server list can narrow by a bucket), each row is a toggle that shows
 * only that bucket's people (pressed state, and a tick, never colour alone) with a separate "Open" link to its
 * page; the closed button names the bucket the list shows. Without it (the legacy list, an older API) the rows
 * open the bucket's page as before.
 */

import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { cx } from '../design/cx';
import { BucketFormDialog } from './BucketFormDialog';
import { bucketColourCss, refreshBuckets, useBuckets } from '../../lib/buckets';
import { useAuthUserId } from '../../lib/auth';
import type { BucketColour } from '../../lib/buckets-types';

function Tick({ on }: { on: boolean }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4 shrink-0 text-ink">
      {on && <path d="M5 12.5l4.5 4.5L19 7.5" />}
    </svg>
  );
}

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

export interface BucketsMenuProps {
  className?: string;
  /** The bucket the list is filtered by (lower-case id), or null. */
  activeId?: string | null;
  /** Given: the rows filter the list (toggle; null = every candidate). Absent: the rows open the bucket page. */
  onFilter?: (id: string | null) => void;
  /**
   * The page found the active bucket missing: not in a fresh read of the list, and the server's list for it
   * is empty. Only then does the button say "not available"; a bucket it cannot name yet reads "Bucket".
   */
  activeMissing?: boolean;
}

export function BucketsMenu({ className, activeId = null, onFilter, activeMissing = false }: BucketsMenuProps) {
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
  const active = activeId ? buckets.find((b) => b.id.toLowerCase() === activeId) ?? null : null;
  const activeName = active ? active.name : activeId && activeMissing ? 'not available' : null;
  const newWords = anyNew ? ', new shared bucket' : '';
  // WCAG 2.5.3: with a bucket shown, the spoken name starts with the words on the button.
  const shownText = activeName ? `Bucket: ${activeName}` : activeId ? 'Bucket' : null;
  const name = shownText
    ? `${shownText}, ${buckets.length} ${buckets.length === 1 ? 'bucket' : 'buckets'}${newWords}`
    : `Buckets, ${buckets.length}${newWords}`;

  function choose(id: string) {
    setOpen(false);
    buttonRef.current?.focus();
    onFilter?.(id === activeId ? null : id);
  }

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
        {shownText ? (
          // The bucket the list shows, as the date controls say theirs ("Added: …").
          <span aria-hidden="true" data-buckets-active="" className="flex min-w-0 items-center gap-1.5">
            <span className="shrink-0 font-normal text-ink-tertiary">{activeName ? 'Bucket:' : 'Bucket'}</span>
            {active && <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: bucketColourCss(active.colour) }} />}
            {activeName && <span className="min-w-0 truncate">{activeName}</span>}
          </span>
        ) : (
          <span aria-hidden="true" className="shrink-0">
            Buckets
            <span className="ml-1.5 font-normal tabular-nums text-ink-tertiary">{buckets.length}</span>
          </span>
        )}
        {anyNew && !shownText && (
          // The word, not colour alone; the button's name says it too. With a bucket shown, its name has the room.
          <span aria-hidden="true" data-buckets-new="" className="shrink-0 rounded-chip bg-ink px-1 py-px text-meta font-medium text-surface">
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
          ) : onFilter ? (
            <>
              <p className="px-2.5 pb-1 pt-1.5 text-label text-ink-secondary">Choose a bucket to show only its candidates.</p>
              <ul aria-label="Buckets" className="max-h-[18rem] overflow-y-auto overscroll-contain">
                {buckets.map((bucket) => {
                  const on = bucket.id.toLowerCase() === activeId;
                  return (
                    <li key={bucket.id} className="flex min-w-0 items-center gap-1">
                      <button
                        type="button"
                        aria-pressed={on}
                        onClick={() => choose(bucket.id.toLowerCase())}
                        data-bucket-chip=""
                        className={cx(
                          'flex min-w-0 flex-1 items-center gap-2 rounded-control px-2 py-2 text-left text-sm text-ink hover:bg-ink/[0.05] [@media(pointer:coarse)]:min-h-11',
                          'focus:outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--ink)]',
                          on && 'bg-ink/[0.05]',
                        )}
                      >
                        <Tick on={on} />
                        <span aria-hidden="true" className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: bucketColourCss(bucket.colour) }} />
                        {/* The name keeps some room before "from <owner>" gives way. */}
                        <span className={cx('min-w-[4.5rem] truncate', on ? 'font-semibold' : 'font-medium')} title={bucket.name}>
                          {bucket.name}
                        </span>
                        {!bucket.mine && <span className="min-w-0 truncate text-label text-ink-secondary">from {bucket.owner_name}</span>}
                        {!bucket.mine && bucket.is_new && (
                          <span className="shrink-0 rounded-chip bg-ink px-1.5 py-px text-meta font-medium text-surface">New</span>
                        )}
                        <span className="ml-auto shrink-0 pl-2 tabular-nums text-label text-ink-secondary">
                          {bucket.size.toLocaleString()}
                          <span className="sr-only"> candidates</span>
                        </span>
                      </button>
                      <Link
                        to={`/buckets/${bucket.id}`}
                        onClick={() => setOpen(false)}
                        aria-label={`Open ${bucket.name}`}
                        className="shrink-0 rounded-control px-2 py-2 text-label font-medium text-ink-secondary underline underline-offset-2 hover:text-ink focus:outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--ink)] [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-3"
                      >
                        Open
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </>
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
