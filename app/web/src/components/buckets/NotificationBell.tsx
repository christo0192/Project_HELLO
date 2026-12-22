/**
 * The bucket notification bell: a button with the unread count in its name, and a popover of one line per
 * item. Drawn by the shell that owns the reads (`useBucketNotifications`): a row above the user details in the
 * side panel (and the phone drawer), the top bar on a phone, the bare shell's header for a shared viewer. It is not drawn at all when this API
 * has no notifications.
 *
 * Keyboard: Enter or Space opens it, Tab moves through the lines and "Mark all as read", Escape closes it
 * and returns focus to the bell, a press elsewhere closes it. Unread lines say "New" in words.
 */

import { useEffect, useId, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { BellIcon } from '../navigation/icons';
import { cx } from '../design/cx';
import { Button } from '../design/Button';
import { bucketTime, notificationLine, notificationTarget } from '../../lib/buckets';
import type { BellState } from '../../lib/buckets';

export interface NotificationBellProps {
  bell: BellState;
  /** Which edge of the bell the panel lines up with. */
  align?: 'left' | 'right';
  /** `row`: a full-width sidebar row (bell, the word, the count) whose list opens upward and to the right. */
  variant?: 'icon' | 'row';
  /** Called after the panel closes by a choice, so a phone drawer can fold. */
  onNavigate?: () => void;
  className?: string;
}

export function NotificationBell({ bell, align = 'left', variant = 'icon', onNavigate, className }: NotificationBellProps) {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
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

  if (bell.state !== 'ready') return null;

  const unread = bell.unread;
  const shown = unread > 9 ? '9+' : String(unread);
  const name = unread > 0 ? `Notifications, ${unread >= 99 ? '99+' : unread} unread` : 'Notifications';

  function go(event: MouseEvent<HTMLAnchorElement>, item: (typeof bell.items)[number]) {
    // A new tab or window keeps the link's own behaviour.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    setOpen(false);
    onNavigate?.();
    // A share is marked seen by opening the bucket; asking for the whole bucket here would also clear its comments.
    if (item.candidate_id) void bell.markSeen(item.bucket_id, item.candidate_id);
    // The person's name rides along, so a chat of someone no longer listed (a bucket that fills itself) can name them.
    navigate(notificationTarget(item), item.candidate_name ? { state: { candidateName: item.candidate_name } } : undefined);
  }

  return (
    <div ref={rootRef} className={cx('relative', className)}>
      {variant === 'row' ? (
        <button
          ref={buttonRef}
          type="button"
          aria-label={name}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={() => setOpen((v) => !v)}
          data-bell-row=""
          className={cx(
            'group flex h-8 w-full items-center gap-2.5 rounded-full border border-transparent px-2.5 text-sm text-ink-secondary transition-colors duration-hover ease-out lg:h-[30px] lg:px-[11px]',
            'hover:bg-ink/[0.06] hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ink',
            open && 'bg-ink/[0.06] text-ink',
          )}
        >
          <span aria-hidden="true" className="flex h-4 w-4 items-center justify-center text-ink-tertiary group-hover:text-ink-secondary lg:h-[15px] lg:w-[15px] [&>svg]:h-full [&>svg]:w-full">
            <BellIcon />
          </span>
          <span className="truncate">Notifications</span>
          {unread > 0 && (
            <span
              aria-hidden="true"
              data-bell-count=""
              className="ml-auto inline-flex min-w-[1.25rem] items-center justify-center rounded-full bg-ink px-1.5 text-meta font-semibold text-surface"
            >
              {shown}
            </span>
          )}
        </button>
      ) : (
        <button
          ref={buttonRef}
          type="button"
          aria-label={name}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={() => setOpen((v) => !v)}
          className="relative inline-flex h-8 w-8 items-center justify-center rounded-control text-ink-secondary transition-colors duration-hover hover:bg-ink/[0.05] hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-ink [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
        >
          <BellIcon className="h-[18px] w-[18px]" />
          {unread > 0 && (
            <span
              aria-hidden="true"
              data-bell-count=""
              className="absolute -right-0.5 -top-0.5 inline-flex min-w-[1.1rem] items-center justify-center rounded-full bg-ink px-1 text-meta font-semibold text-surface"
            >
              {shown}
            </span>
          )}
        </button>
      )}

      {open && (
        <div
          id={panelId}
          role="dialog"
          aria-label="Notifications"
          className={cx(
            'glass-modal absolute z-50 w-[20rem] max-w-[calc(100vw-1.5rem)] rounded-control p-1.5 text-left',
            variant === 'row'
              ? 'bottom-0 left-full ml-2 max-h-[calc((100vh-7rem)/var(--app-zoom,1))] overflow-y-auto max-lg:bottom-full max-lg:left-0 max-lg:mb-2 max-lg:ml-0'
              : cx('top-full mt-2', align === 'right' ? 'right-0' : 'left-0'),
          )}
        >
          <div className="flex items-center justify-between gap-2 px-2.5 pb-1.5 pt-1">
            <p className="text-label font-medium text-ink-secondary">
              {unread > 0 ? `${unread >= 99 ? '99+' : unread} unread` : 'Nothing new'}
            </p>
            <Button
              size="sm"
              variant="ghost"
              disabled={unread === 0}
              onClick={() => void bell.markAll()}
            >
              Mark all as read
            </Button>
          </div>
          {bell.items.length === 0 ? (
            <p className="px-2.5 py-4 text-sm text-ink-secondary">No notifications yet. Buckets shared with you and new comments show here.</p>
          ) : (
            <ul className="max-h-[22rem] overflow-y-auto overscroll-contain">
              {bell.items.map((item) => (
                <li key={item.key}>
                  <Link
                    to={notificationTarget(item)}
                    onClick={(event) => go(event, item)}
                    className="block rounded-control px-2.5 py-2 text-sm text-ink hover:bg-ink/[0.05] focus:outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--ink)]"
                  >
                    <span className={cx('block [overflow-wrap:anywhere]', item.unread ? 'font-semibold' : 'font-normal text-ink-secondary')}>
                      {item.unread && <span className="mr-1.5 rounded-chip bg-ink px-1.5 py-px text-meta font-medium text-surface">New</span>}
                      {notificationLine(item)}
                    </span>
                    <span className="mt-0.5 block text-meta text-ink-tertiary">{bucketTime(item.created_at)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
