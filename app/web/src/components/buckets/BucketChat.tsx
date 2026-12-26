/**
 * The bucket chat for one candidate: every message shows the person's clear name, the time, the mark in
 * words and the comment as plain text (a text node, never HTML). A person marks Yes, No or Maybe, may
 * add a comment, or both. Append-only: no edit and no delete.
 *
 * One request at a time: a second press while one is in flight sends nothing. A failed post keeps what
 * was typed and says so. The thread is read again every 20 s and on focus, only while the page is visible.
 *
 * A bucket that fills itself (0228): someone who no longer matches its filters keeps their conversation, which
 * everyone with access can still read; it says so above the messages and has no composer (a post answered
 * 409 `not_matching` says the same and reads the thread again). Someone with no match and no messages is
 * "not in this bucket".
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { api } from '../../api';
import { Button } from '../design/Button';
import { TextArea } from '../design/Field';
import { InlineNotice } from '../design/Notice';
import { cx } from '../design/cx';
import { useAuthUserId } from '../../lib/auth';
import { AUTO_WORDS, MARKS, MARK_WORDS, bucketErrorWords, bucketTime, drafts, noLongerMatchesWords, nudgeBell } from '../../lib/buckets';
import type { BucketDraft } from '../../lib/buckets';
import type { BucketMark, BucketMessage } from '../../lib/buckets-types';

const POLL_MS = 20_000;
const BODY_MAX = 2000;

export interface BucketChatProps {
  bucketId: string;
  candidateId: string;
  /** Said in the heading and the composer's name. */
  candidateName: string;
  /** The owner's bucket name: shown when the chat sits on the candidate page, where several can stack. */
  bucketName?: string;
  /** Called after a message is saved, so a list that shows marks can read again. */
  onPosted?: () => void;
  /** Called when the bucket itself no longer opens (deleted, or no longer shared): the page says so its own way. */
  onBucketGone?: () => void;
  /** On the candidate page: no heading or empty line, and the composer is one line until it is used. */
  compact?: boolean;
  className?: string;
}

/** The API refuses control characters (a newline and a tab are fine). */
function withoutControlChars(text: string): string {
  return Array.from(text)
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return !((code >= 1 && code <= 8) || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127);
    })
    .join('');
}

export function MarkWord({ mark }: { mark: BucketMark }) {
  // The word is the signal; the family only says which kind it is (Yes ready, Maybe look again, No ended).
  const tone =
    mark === 'yes'
      ? 'bg-success-soft text-success-text'
      : mark === 'maybe'
        ? 'bg-warning-soft text-warning-text'
        : 'bg-closed-soft text-closed-text';
  return (
    <span className={cx('inline-flex items-center rounded-chip px-1.5 py-px text-meta font-medium', tone)}>
      {MARK_WORDS[mark]}
    </span>
  );
}

export function BucketChat({ bucketId, candidateId, candidateName, bucketName, onPosted, onBucketGone, compact = false, className }: BucketChatProps) {
  const [messages, setMessages] = useState<BucketMessage[] | null>(null);
  const [canPost, setCanPost] = useState(false);
  /** False: this person no longer matches the bucket's filters (a bucket that fills itself). */
  const [matches, setMatches] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const person = useAuthUserId();
  const key = `${person}:${bucketId}:${candidateId}`;
  const [mark, setMarkState] = useState<BucketMark | null>(() => drafts.get(key)?.mark ?? null);
  const [body, setBodyState] = useState(() => drafts.get(key)?.body ?? '');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [open, setOpen] = useState(() => drafts.has(key));
  const sendingRef = useRef(false);
  const logRef = useRef<HTMLDivElement | null>(null);
  const goneRef = useRef(onBucketGone);
  goneRef.current = onBucketGone;
  const headingId = useId();
  const commentId = useId();

  const [heldKey, setHeldKey] = useState(key);
  if (heldKey !== key) {
    // Another candidate or bucket: nothing of the last conversation stays; each keeps its own draft.
    setHeldKey(key);
    setMessages(null);
    setCanPost(false);
    setMatches(true);
    setLoadError(null);
    setMarkState(drafts.get(key)?.mark ?? null);
    setBodyState(drafts.get(key)?.body ?? '');
    setSendError(null);
    setOpen(drafts.has(key));
  }

  function keepDraft(next: BucketDraft) {
    setMarkState(next.mark);
    setBodyState(next.body);
    if (next.mark === null && next.body === '') drafts.delete(key);
    else drafts.set(key, next);
  }

  // The last conversation the bell was told about.
  const told = useRef('');
  const read = useCallback(async () => {
    try {
      const answer = await api.getBucketThread(bucketId, candidateId);
      const next = Array.isArray(answer.messages) ? answer.messages : [];
      // The same conversation again keeps the held one, so nothing is redrawn.
      setMessages((held) => (held !== null && JSON.stringify(held) === JSON.stringify(next) ? held : next));
      setCanPost(answer.can_post === true);
      setMatches(answer.matches !== false);
      setLoadError(null);
      // Reading a thread marks its notifications seen on the server: the bell reads again, unless this
      // read brought nothing new and so had nothing to mark.
      const words = JSON.stringify([bucketId, candidateId, answer]);
      if (words !== told.current) {
        told.current = words;
        nudgeBell();
      }
    } catch (error) {
      const status = (error as { status?: unknown } | null)?.status;
      if (status !== 404) {
        setLoadError(bucketErrorWords(error, 'The conversation could not be loaded.'));
        return;
      }
      // "Not in this bucket" only while the bucket itself still opens; one that went is said as a bucket that went.
      let opens = true;
      try {
        await api.getBucket(bucketId);
      } catch (check) {
        const checkStatus = (check as { status?: unknown } | null)?.status;
        opens = !(checkStatus === 404 || checkStatus === 403);
      }
      if (opens) {
        setLoadError(AUTO_WORDS.notInBucket);
      } else {
        setLoadError(AUTO_WORDS.bucketGone);
        goneRef.current?.();
      }
    }
  }, [bucketId, candidateId]);

  useEffect(() => {
    let live = true;
    const run = () => {
      if (live) void read();
    };
    run();
    const again = () => {
      if (document.visibilityState === 'visible') run();
    };
    const timer = window.setInterval(again, POLL_MS);
    window.addEventListener('focus', again);
    return () => {
      live = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', again);
    };
  }, [read]);

  // A new message brings the newest into view, inside the list only.
  const lastId = messages?.[messages.length - 1]?.id;
  useEffect(() => {
    const list = logRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [lastId]);

  async function send() {
    // The API refuses control characters (a newline and a tab are fine): drop them before sending.
    const text = withoutControlChars(body).trim();
    if (sendingRef.current || (mark === null && text === '')) return;
    sendingRef.current = true;
    setSending(true);
    setSendError(null);
    try {
      const sent = await api.postBucketMessage(bucketId, candidateId, {
        ...(mark ? { mark } : {}),
        ...(text ? { body: text } : {}),
      });
      setMessages((held) => [...(held ?? []).filter((m) => m.id !== sent.message.id), sent.message]);
      keepDraft({ mark: null, body: '' });
      setOpen(false);
      onPosted?.();
      void read();
    } catch (error) {
      const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
      if (code === 'not_matching' || message === 'not_matching') {
        // They stopped matching since the thread was read: say so in place of the composer, and read again.
        setMatches(false);
        void read();
      } else {
        setSendError(bucketErrorWords(error, 'Your message was not sent.'));
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  const empty = messages !== null && messages.length === 0;

  const marksBlock = (
          <div role="group" aria-label={`Your mark for ${candidateName}`} className="flex flex-wrap gap-1.5">
            {MARKS.map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={mark === m}
                disabled={sending}
                onClick={() => keepDraft({ mark: mark === m ? null : m, body })}
                className={cx(
                  'h-8 min-w-[4.25rem] rounded-control border px-3 text-label font-medium transition-colors duration-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:cursor-not-allowed disabled:opacity-50',
                  mark === m
                    ? 'border-ink bg-ink text-surface'
                    : 'border-[var(--control)] bg-surface text-ink hover:bg-surface-secondary',
                )}
              >
                {MARK_WORDS[m]}
              </button>
            ))}
          </div>
  );

  const commentBlock = (
          <div>
            <label htmlFor={commentId} className={compact && !open ? 'sr-only' : 'form-label'}>
              {compact && !open ? 'Add your view' : 'Comment (optional)'}
            </label>
            <TextArea
              id={commentId}
              value={body}
              maxLength={BODY_MAX}
              rows={compact && !open ? 1 : 3}
              disabled={sending}
              placeholder={compact ? 'Add your view' : 'Write a comment for your colleagues'}
              onFocus={() => setOpen(true)}
              onClick={() => setOpen(true)}
              onChange={(event) => keepDraft({ mark, body: event.target.value })}
              className={cx(compact ? '' : 'mt-1.5', compact && !open ? '!h-9 !min-h-0 resize-none overflow-hidden' : '!min-h-[4.5rem]')}
            />
          </div>
  );


  return (
    <section aria-labelledby={headingId} className={cx('flex min-h-0 flex-col', className)}>
      <h3 id={headingId} className={compact ? 'sr-only' : 'text-sm font-semibold text-ink'}>
        {bucketName ? `${bucketName}: ${candidateName}` : candidateName}
      </h3>

      {loadError && (
        <InlineNotice tone="warning" role="alert" className="mt-2">
          {loadError}
        </InlineNotice>
      )}

      {!matches && (
        <p data-bucket-no-match="" role="status" className="mt-2 rounded-control bg-surface-secondary px-3 py-2 text-sm text-ink">
          {noLongerMatchesWords(candidateName)}
        </p>
      )}

      {!matches && body.trim() !== '' && (
        // What was typed and not sent stays readable (and can be copied); it cannot be sent here any more.
        <div data-bucket-kept="" className="mt-2">
          <label htmlFor={commentId} className="form-label">
            {AUTO_WORDS.keptText}
          </label>
          <TextArea id={commentId} value={body} readOnly rows={3} className="mt-1.5 !min-h-[4.5rem]" />
        </div>
      )}

      {messages === null && !loadError && <p className="mt-3 text-sm text-ink-secondary">Loading the conversation…</p>}

      {empty && !compact && <p className="mt-3 text-sm text-ink-secondary">No marks or comments yet.{canPost && matches ? ' Be the first.' : ''}</p>}

      {messages !== null && messages.length > 0 && (
        // The log is a wrapper, so the messages stay a real list (an <ol> given role="log" orphans its <li>s).
        <div
          ref={logRef}
          role="log"
          aria-label={`Conversation about ${candidateName}`}
          className="mt-3 max-h-[26rem] min-h-0 overflow-y-auto overscroll-contain pr-1"
        >
          <ol className="space-y-3">
            {messages.map((m) => (
              <li key={m.id} data-bucket-message="" className="min-w-0">
                <p className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="text-sm font-semibold text-ink">{m.author_name}</span>
                  {m.mine && <span className="text-meta text-ink-tertiary">(you)</span>}
                  <time dateTime={m.created_at} className="text-meta text-ink-tertiary">
                    {bucketTime(m.created_at)}
                  </time>
                  {m.mark && <MarkWord mark={m.mark} />}
                </p>
                {m.body && <p className="mt-0.5 whitespace-pre-wrap [overflow-wrap:anywhere] text-sm text-ink">{m.body}</p>}
              </li>
            ))}
          </ol>
        </div>
      )}

      {canPost && matches && (
        <form
          className={cx('space-y-2.5', compact ? 'mt-3' : 'mt-4 border-t border-line-strong pt-3')}
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          {compact ? null : marksBlock}
          {commentBlock}
          {compact && open ? marksBlock : null}
          {sendError && (
            <InlineNotice tone="danger" role="alert">
              {sendError} What you typed is still here.
            </InlineNotice>
          )}
          {(!compact || open) && (
            <Button type="submit" variant="primary" size="md" loading={sending} disabled={mark === null && body.trim() === ''}>
              Send
            </Button>
          )}
        </form>
      )}
      {messages !== null && !canPost && matches && !loadError && (
        <p className="mt-3 text-label text-ink-tertiary">You can read this conversation but not add to it.</p>
      )}
    </section>
  );
}
