/**
 * The composer (F1, F2, design 8.2-8.3).
 *
 *   - Enter sends, Shift+Enter is a new line (and Enter while an input method is composing does nothing,
 *     so a Hindi or Japanese keyboard can finish its word). Focus stays in the box after sending.
 *   - At most 8,000 characters (design 3.8); an empty or blank message is not sent.
 *   - "+ Attach a JD" (AttachControl.tsx) uploads a job description into the open chat (setup slice);
 *     without `attach` (the home view: no chat yet) it is off and says why.
 *   - The Christy / Lexy chips set the kind of a NEW chat. In an existing chat they show its kind and
 *     cannot be changed.
 *   - `disabledReason` (a limit, a sign-in problem, the switch off) disables the box and says why.
 *   - Under it, always: "Hiku drafts freely. Anything that goes live waits for your confirmation."
 */
import { useId, type KeyboardEvent, type Ref } from 'react';
import { cx } from '../design/cx';
import { HIKU_COPY } from '../../lib/hiku/copy';
import { AttachControl, type AttachProps } from './AttachControl';
// M047 slice M mount point: the "@" menu of the user's own agents.
import type { ComposerMention } from './mine/AgentMention';

export const COMPOSER_MAX_CHARS = 8_000;

export type ComposerKind = 'setup_christy' | 'setup_lexy' | null;

export interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSend: (text: string) => void;
  placeholder: string;
  /** Shown above the box (the pending card note). */
  note?: string | null;
  /** Why the box is off right now (also its description). */
  disabledReason?: string | null;
  /** A send is in flight (the box stays editable; a second send waits). */
  sending?: boolean;
  kind: ComposerKind;
  onKind?: (kind: ComposerKind) => void;
  /** An existing chat: the kind chips show its kind and are fixed. */
  kindLocked?: boolean;
  textareaRef?: Ref<HTMLTextAreaElement>;
  rows?: number;
  /** The footer line under the box (the home view places it under its starter cards instead). */
  footer?: boolean;
  /** The JD upload (an open chat only). */
  attach?: AttachProps;
  /** M047 slice M: the "@" menu of the user's own agents (absent while that switch is off). */
  mention?: ComposerMention;
}

function SendIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 19V5M6 11l6-6 6 6" />
    </svg>
  );
}

const chipClass =
  'inline-flex h-7 items-center rounded-control border px-2 text-label transition-colors duration-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-1 focus-visible:ring-offset-surface';

export function Composer({
  value,
  onChange,
  onSend,
  placeholder,
  note,
  disabledReason,
  sending = false,
  kind,
  onKind,
  kindLocked = false,
  textareaRef,
  rows = 3,
  footer = true,
  attach,
  mention,
}: ComposerProps) {
  const reasonId = useId();
  const noteId = useId();
  const disabled = Boolean(disabledReason);
  const canSend = !disabled && !sending && value.trim() !== '';

  const submit = () => {
    if (!canSend) return;
    onSend(value.trim());
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // M047 slice M mount point: the "@" menu takes its own keys first (arrows, Enter, Tab, Escape).
    if (mention?.onKeyDown(event)) return;
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit();
  };

  const chip = (chipKind: Exclude<ComposerKind, null>, label: string) => {
    const pressed = kind === chipKind;
    return (
      <button
        type="button"
        aria-pressed={pressed}
        disabled={kindLocked || disabled}
        onClick={() => onKind?.(pressed ? null : chipKind)}
        className={cx(
          chipClass,
          pressed ? 'border-ink bg-surface-secondary text-ink' : 'border-line-strong bg-surface text-ink-secondary hover:text-ink',
          'disabled:cursor-default',
        )}
      >
        {label}
      </button>
    );
  };

  const describedBy = [disabledReason ? reasonId : null, note ? noteId : null].filter(Boolean).join(' ') || undefined;

  return (
    <div className="w-full">
      {note && (
        <p id={noteId} className="mb-1.5 text-label text-ink-secondary">
          {note}
        </p>
      )}
      {disabledReason && (
        // The page shows the reason once, above; here it only describes the box to a screen reader.
        <p id={reasonId} className="sr-only">
          {disabledReason}
        </p>
      )}
      <div
        className={cx(
          'relative rounded-card border border-line-strong bg-surface px-3.5 pb-3 pt-3 transition-colors focus-within:border-ink',
          disabled && 'bg-surface-secondary',
        )}
      >
        {mention?.popup}
        <textarea
          {...mention?.inputProps}
          ref={textareaRef}
          value={value}
          onChange={(e) => onChange(e.target.value.slice(0, COMPOSER_MAX_CHARS))}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          aria-label={HIKU_COPY.composerLabel}
          aria-describedby={describedBy}
          disabled={disabled}
          maxLength={COMPOSER_MAX_CHARS}
          rows={rows}
          className="block max-h-60 min-h-[3rem] w-full resize-none bg-transparent text-sm leading-6 text-ink placeholder:text-ink-tertiary focus:outline-none disabled:cursor-not-allowed"
        />
        <div className="mt-2 flex items-center gap-1.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            <AttachControl attach={attach} />
            {chip('setup_christy', HIKU_COPY.chipChristy)}
            {chip('setup_lexy', HIKU_COPY.chipLexy)}
          </div>
          <button
            type="button"
            onClick={submit}
            aria-label={HIKU_COPY.send}
            aria-disabled={!canSend || undefined}
            className={cx(
              'inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-transparent transition-colors duration-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
              // The accent circle as pictured (F1, F2) whenever the box is usable; an empty box only makes
              // the press do nothing (`aria-disabled`). A box that is off greys it out.
              disabled ? 'cursor-not-allowed bg-surface-secondary text-ink-tertiary' : 'bg-info text-surface hover:bg-info-text',
              !canSend && !disabled && 'cursor-default',
            )}
          >
            <SendIcon />
          </button>
        </div>
      </div>
      {footer && <p className="mt-2 text-center text-label text-ink-secondary">{HIKU_COPY.footer}</p>}
    </div>
  );
}
