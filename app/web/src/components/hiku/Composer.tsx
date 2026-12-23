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
 *   - Pictures (M047, `pictures`): paste one (Ctrl or Cmd+V with a picture on the clipboard), drop files on the box,
 *     or use "+ Add a picture". Up to 4, shown as removable thumbnails; a message may be pictures only. Everything
 *     about them is in lib/hiku/picture-drafts.ts; the composer only passes the files up and draws the strip.
 */
import { useCallback, useId, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type Ref } from 'react';
import { cx } from '../design/cx';
import { HIKU_COPY, HIKU_PICTURE_TEXT } from '../../lib/hiku/copy';
import type { DraftPicture } from '../../lib/hiku/picture-drafts';
import { PICTURE_ACCEPT, PICTURE_MAX_COUNT } from '../../lib/hiku/pictures';
import { AttachControl, type AttachProps } from './AttachControl';
import { PictureStrip } from './PictureStrip';
// M047 slice M mount point: the "@" menu of the user's own agents.
import type { ComposerMention } from './mine/AgentMention';

export const COMPOSER_MAX_CHARS = 8_000;

export type ComposerKind = 'setup_christy' | 'setup_lexy' | null;

/** The composer's pictures (M047): the drafts and what to do with files and removals. */
export interface ComposerPictures {
  items: readonly DraftPicture[];
  onAdd: (files: File[]) => void;
  onRemove: (key: string) => void;
  /** The last refusal, shown under the thumbnails. */
  error: string | null;
  /** What a screen reader hears after an add or a remove. */
  announcement: string;
}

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
  /** M047 pasted pictures: absent, and the composer takes text only, as before. */
  pictures?: ComposerPictures;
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
  pictures,
}: ComposerProps) {
  const reasonId = useId();
  const noteId = useId();
  const hintId = useId();
  const pictureInput = useRef<HTMLInputElement | null>(null);
  const boxRef = useRef<HTMLTextAreaElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const disabled = Boolean(disabledReason);
  const readyPictures = pictures ? pictures.items.filter((p) => p.status === 'ready').length : 0;
  const preparing = pictures ? pictures.items.some((p) => p.status === 'preparing') : false;
  // A message may be pictures only; one waits while a picture is still being made ready.
  const canSend = !disabled && !sending && !preparing && (value.trim() !== '' || readyPictures > 0);
  const setBox = useCallback(
    (el: HTMLTextAreaElement | null) => {
      boxRef.current = el;
      if (typeof textareaRef === 'function') textareaRef(el);
      else if (textareaRef) (textareaRef as { current: HTMLTextAreaElement | null }).current = el;
    },
    [textareaRef],
  );

  const imageFiles = (list: FileList | null | undefined): File[] => Array.from(list ?? []).filter((f) => f.type.startsWith('image/'));
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!pictures || disabled) return;
    // A clipboard that holds text (cells copied from a spreadsheet, a Word table) pastes that text and no picture: those
    // arrive with an image of the cells next to the text. Only a clipboard with no text at all takes the picture.
    if (event.clipboardData?.getData('text/plain')) return;
    const files = imageFiles(event.clipboardData?.files);
    if (files.length === 0) return;
    pictures.onAdd(files);
    event.preventDefault();
  };
  const hasFiles = (event: DragEvent<HTMLElement>) => Array.from(event.dataTransfer?.types ?? []).includes('Files');
  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!pictures || disabled || !hasFiles(event)) return;
    event.preventDefault();
    setDragging(true);
  };
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!pictures || disabled || !hasFiles(event)) return;
    event.preventDefault();
    setDragging(false);
    pictures.onAdd(Array.from(event.dataTransfer.files));
  };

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
        onDragOver={pictures ? onDragOver : undefined}
        onDragLeave={pictures ? () => setDragging(false) : undefined}
        onDrop={pictures ? onDrop : undefined}
        className={cx(
          'relative rounded-card border border-line-strong bg-surface px-3.5 pb-3 pt-3 transition-colors focus-within:border-ink',
          disabled && 'bg-surface-secondary',
          dragging && 'border-ink bg-surface-secondary',
        )}
      >
        {mention?.popup}
        {pictures && (
          <>
            {/* Mounted from the start, so a live region is read when its text changes. */}
            <span role="status" className="sr-only" data-hiku-picture-status="">
              {pictures.announcement}
            </span>
            <PictureStrip items={pictures.items} onRemove={pictures.onRemove} onFocusBox={() => boxRef.current?.focus()} />
            {pictures.error && (
              <p role="alert" className="mb-2 text-label text-error-text" data-hiku-picture-error="">
                {pictures.error}
              </p>
            )}
            {dragging && <p className="mb-2 text-label text-ink-secondary">{HIKU_PICTURE_TEXT.dropHere}</p>}
          </>
        )}
        <textarea
          {...mention?.inputProps}
          ref={setBox}
          value={value}
          onChange={(e) => onChange(e.target.value.slice(0, COMPOSER_MAX_CHARS))}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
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
            {pictures && (
              <>
                <button
                  type="button"
                  aria-disabled={disabled || pictures.items.length >= PICTURE_MAX_COUNT || undefined}
                  aria-describedby={hintId}
                  title={HIKU_PICTURE_TEXT.attachHint}
                  onClick={() => {
                    if (!disabled && pictures.items.length < PICTURE_MAX_COUNT) pictureInput.current?.click();
                  }}
                  className={cx(
                    chipClass,
                    disabled || pictures.items.length >= PICTURE_MAX_COUNT
                      ? 'cursor-not-allowed border-line-strong bg-surface text-ink-tertiary'
                      : 'border-line-strong bg-surface text-ink-secondary hover:text-ink',
                  )}
                >
                  {HIKU_COPY.addPicture}
                </button>
                <span id={hintId} className="sr-only">
                  {HIKU_PICTURE_TEXT.attachHint}
                </span>
                <input
                  ref={pictureInput}
                  type="file"
                  hidden
                  multiple
                  accept={PICTURE_ACCEPT}
                  data-hiku-picture-input=""
                  onChange={(event) => {
                    const files = Array.from(event.target.files ?? []);
                    // Clear it, so picking the same file again fires again.
                    event.target.value = '';
                    if (files.length > 0) pictures.onAdd(files);
                  }}
                />
              </>
            )}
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
