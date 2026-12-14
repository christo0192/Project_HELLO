/**
 * "+ Attach a JD" in the composer (setup slice, design 3.7): a real button that opens the file picker
 * (PDF, Word .docx or plain text). Checks before any request happen in the page (lib/hiku/upload.ts).
 *
 *   - Off (`aria-disabled`, still focusable so its reason is read) while a reply runs, when the chat is
 *     archived, or when it already holds 3 files; the reason is the button's description and its title.
 *   - While a file uploads: a busy line with the file's name, and a Cancel button.
 *   - No chat yet (the home view): off, with "Send your first message, then attach the job description."
 *   - The file input itself is `hidden` (out of the tab order and the accessibility tree); the button is
 *     the one control.
 */
import { useId, useRef } from 'react';
import { ButtonSpinner } from '../design';
import { cx } from '../design/cx';
import { HIKU_COPY, HIKU_UPLOAD_TEXT } from '../../lib/hiku/copy';
import { UPLOAD_ACCEPT } from '../../lib/hiku/upload';

export interface AttachProps {
  /** A file was picked. */
  onFile: (file: File) => void;
  /** Why attaching is off right now, or null. */
  disabledReason?: string | null;
  /** The name of the file uploading now, or null. */
  uploading?: string | null;
  onCancel?: () => void;
}

const chipClass =
  'inline-flex h-7 items-center rounded-control border px-2 text-label transition-colors duration-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-1 focus-visible:ring-offset-surface';

export function AttachControl({ attach }: { attach?: AttachProps }) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const reasonId = useId();

  if (attach?.uploading) {
    return (
      <span className="inline-flex max-w-full items-center gap-1.5">
        <span role="status" className="inline-flex min-w-0 items-center gap-1.5 text-label text-ink-secondary">
          <ButtonSpinner className="h-3.5 w-3.5 shrink-0" />
          <span className="max-w-[9rem] truncate sm:max-w-[14rem]" title={attach.uploading}>
            {HIKU_UPLOAD_TEXT.uploading(attach.uploading)}
          </span>
        </span>
        <button
          type="button"
          onClick={attach.onCancel}
          className={cx(chipClass, 'shrink-0 whitespace-nowrap border-line-strong bg-surface text-ink hover:bg-surface-secondary')}
        >
          {HIKU_UPLOAD_TEXT.cancel}
        </button>
      </span>
    );
  }

  const reason = attach ? (attach.disabledReason ?? null) : HIKU_UPLOAD_TEXT.startFirst;
  const off = reason !== null;
  return (
    <>
      <button
        type="button"
        aria-disabled={off || undefined}
        aria-describedby={off ? reasonId : undefined}
        title={reason ?? undefined}
        onClick={() => {
          if (!off) inputRef.current?.click();
        }}
        className={cx(
          chipClass,
          off ? 'cursor-not-allowed border-line-strong bg-surface text-ink-tertiary' : 'border-line-strong bg-surface text-ink-secondary hover:text-ink',
        )}
      >
        {HIKU_COPY.attachJd}
      </button>
      {off && (
        <span id={reasonId} className="sr-only">
          {reason}
        </span>
      )}
      {attach && (
        <input
          ref={inputRef}
          type="file"
          hidden
          accept={UPLOAD_ACCEPT}
          data-hiku-attach-input=""
          onChange={(event) => {
            const file = event.target.files?.[0];
            // Clear it, so picking the same file again (after a refusal) fires again.
            event.target.value = '';
            if (file) attach.onFile(file);
          }}
        />
      )}
    </>
  );
}
