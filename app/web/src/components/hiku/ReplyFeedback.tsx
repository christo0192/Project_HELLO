/**
 * The thumbs under a Hiku reply (owner's item "4"): helpful / not helpful, one rating per reply, pressing the
 * same one again takes it back, and "not helpful" offers an optional note ("What was wrong?").
 *
 * Mounted by MessageList with one line under each Hiku text reply; it draws nothing for any other message and
 * nothing while the reply's turn is still being written (lib/hiku/feedback.ts).
 *
 * Accessibility: two real buttons in a labelled group, `aria-pressed`, labels that name the action, a visible
 * focus ring, 28px targets. The sentence that says where a rating goes is read with the buttons (the group AND
 * each button are described by it) and is in plain sight under the newest reply and beside the note box; under an
 * older reply it is drawn as soon as the control is hovered or focused, and at all times on a device that has no
 * hover (so a sighted person on a long thread never rates without having seen it). The control is a
 * quiet `aria-live="off"` island inside the conversation's live log, so a new reply does not read its buttons
 * out; what a press did is said once, politely, in its own status.
 */
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Button, controlClass } from '../design';
import { cx } from '../design/cx';
import type { HikuCachedDetail, HikuCachedMessage } from '../../lib/hiku/cache';
import { HIKU_FEEDBACK_TEXT } from '../../lib/hiku/copy';
import { isRateableReply, isReplyBeingWritten, newestRateableId, useReplyRating } from '../../lib/hiku/feedback';

export interface ReplyFeedbackProps {
  detail: HikuCachedDetail;
  message: HikuCachedMessage;
}

function Thumb({ down, filled }: { down?: boolean; filled: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={cx('h-4 w-4', down && '-scale-y-100')}
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M7 10v11" />
      <path d="M15 5.9 14 10h5.8a2 2 0 0 1 1.9 2.6l-2 7A2 2 0 0 1 17.8 21H7V10l4.2-7.4A1 1 0 0 1 12 2.1a2.4 2.4 0 0 1 3 3.8Z" />
    </svg>
  );
}

const thumbClass = (pressed: boolean, busy: boolean) =>
  cx(
    'inline-flex h-7 w-7 items-center justify-center rounded-control border transition-colors duration-hover ease-out',
    'focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
    pressed ? 'border-line-strong bg-surface-secondary text-ink' : 'border-transparent text-ink-tertiary hover:bg-ink/[0.05] hover:text-ink',
    busy && 'cursor-wait opacity-70',
  );

export function ReplyFeedback({ detail, message }: ReplyFeedbackProps) {
  if (!isRateableReply(message) || isReplyBeingWritten(detail, message)) return null;
  return <ReplyFeedbackControls detail={detail} message={message} />;
}

function ReplyFeedbackControls({ detail, message }: ReplyFeedbackProps) {
  const rating = useReplyRating(detail.conversation.id, message);
  const { value, busy, noteOpen, noteBusy, said, error } = rating;
  const disclosureId = useId();
  const noteId = useId();
  const noteHintId = useId();
  const showDisclosure = newestRateableId(detail) === message.id;
  const notHelpfulRef = useRef<HTMLButtonElement | null>(null);
  const noteRef = useRef<HTMLTextAreaElement | null>(null);
  const [draft, setDraft] = useState('');

  // The box opens empty and takes focus; closing it hands focus back to the button that opened it.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (noteOpen && !wasOpen.current) {
      setDraft('');
      // Never take focus from where the person has gone (the composer, say) while the save was on its way:
      // only from the button that was pressed, or from nowhere.
      const at = document.activeElement;
      if (at === null || at === document.body || at === notHelpfulRef.current) noteRef.current?.focus();
    }
    if (!noteOpen && wasOpen.current && document.activeElement === document.body) notHelpfulRef.current?.focus();
    wasOpen.current = noteOpen;
  }, [noteOpen]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    rating.saveNote(draft);
  };

  return (
    <div aria-live="off" data-hiku-feedback={message.id} className="group/fb mt-1.5 space-y-1.5">
      <div role="group" aria-label={HIKU_FEEDBACK_TEXT.groupLabel} aria-describedby={disclosureId} className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="inline-flex items-center gap-0.5">
          <button
            type="button"
            aria-pressed={value === 'up'}
            aria-label={HIKU_FEEDBACK_TEXT.helpfulLabel}
            aria-describedby={disclosureId}
            aria-disabled={busy || undefined}
            title={HIKU_FEEDBACK_TEXT.helpfulTip}
            onClick={() => rating.press('up')}
            className={thumbClass(value === 'up', busy)}
          >
            <Thumb filled={value === 'up'} />
          </button>
          <button
            ref={notHelpfulRef}
            type="button"
            aria-pressed={value === 'down'}
            aria-label={HIKU_FEEDBACK_TEXT.notHelpfulLabel}
            aria-describedby={disclosureId}
            aria-disabled={busy || undefined}
            title={HIKU_FEEDBACK_TEXT.notHelpfulTip}
            onClick={() => rating.press('down')}
            className={thumbClass(value === 'down', busy)}
          >
            <Thumb down filled={value === 'down'} />
          </button>
        </span>
        <span
          id={disclosureId}
          data-hiku-disclosure={showDisclosure ? 'always' : 'on-hover-or-focus'}
          className={
            showDisclosure
              ? 'text-label text-ink-tertiary'
              : // Older replies: read with the buttons always, and drawn as soon as the control is hovered or focused
                // (or at all times on a device with no hover, where a tap may not focus anything).
                'sr-only text-label text-ink-tertiary group-hover/fb:not-sr-only group-focus-within/fb:not-sr-only [@media(hover:none)]:not-sr-only'
          }
        >
          {HIKU_FEEDBACK_TEXT.disclosure}
        </span>
        <span role="status" className="text-label text-ink-secondary">
          {said}
        </span>
      </div>
      {error && (
        <p role="alert" className="text-label text-error-text">
          {error}
        </p>
      )}
      {noteOpen && (
        <form onSubmit={submit} className="max-w-md space-y-1.5" noValidate>
          <label htmlFor={noteId} className="form-label">
            {HIKU_FEEDBACK_TEXT.noteLabel}
          </label>
          <textarea
            ref={noteRef}
            id={noteId}
            rows={2}
            maxLength={HIKU_FEEDBACK_TEXT.noteMax}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                rating.skipNote();
              }
            }}
            disabled={noteBusy}
            aria-describedby={noteHintId}
            className={cx(controlClass, 'block w-full resize-y py-2 text-sm leading-5')}
          />
          <p id={noteHintId} className="text-label text-ink-tertiary">
            {HIKU_FEEDBACK_TEXT.noteHint} {HIKU_FEEDBACK_TEXT.disclosure}
          </p>
          <div className="flex gap-2">
            <Button type="submit" variant="secondary" size="sm" loading={noteBusy}>
              {HIKU_FEEDBACK_TEXT.noteSave}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={rating.skipNote} disabled={noteBusy}>
              {HIKU_FEEDBACK_TEXT.noteSkip}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
