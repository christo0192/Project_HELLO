/**
 * The two small dialogs behind a chat's menu: rename and delete.
 *
 *   - Rename: one labelled box holding the current name (selected on open). Enter saves, Escape or Cancel
 *     closes without saving, focus returns to the control that opened it. 1 to 80 characters after trimming
 *     (counted as the server counts them: whole characters, emoji as one).
 *   - Delete: a plain confirmation; the chat leaves the list and cannot be opened again, what Hiku did is
 *     kept. The server's own sentence is shown when it refuses (Hiku is answering, a card is waiting).
 *
 * The page owns the requests; these only collect the answer, show the busy state and say what went wrong.
 */
import { useEffect, useId, useRef, useState, type FormEvent, type RefObject } from 'react';
import { Button, Dialog, InlineNotice, controlClass } from '../design';
import { cx } from '../design/cx';
import { chatNameProblem } from '../../lib/hiku/chat-name';
import { HIKU_COPY } from '../../lib/hiku/copy';

export interface RenameChatDialogProps {
  open: boolean;
  /** The chat's name now, offered as the starting text. */
  currentTitle: string;
  onClose: () => void;
  /** Saves the name; resolves to the words to show when it did not work, or null when it did. */
  onSave: (title: string) => Promise<string | null>;
  returnFocusRef?: RefObject<HTMLElement | null>;
}

export function RenameChatDialog({ open, currentTitle, onClose, onSave, returnFocusRef }: RenameChatDialogProps) {
  const [value, setValue] = useState(currentTitle);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const inputId = useId();
  const noteId = `${inputId}-note`;

  // Each time it opens: the current name, selected, ready to type over.
  useEffect(() => {
    if (!open) return;
    setValue(currentTitle);
    setProblem(null);
    setBusy(false);
    inputRef.current?.focus();
    inputRef.current?.select();
    // Only when it opens: the name changing under an open dialog must not reset what was typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const invalid = chatNameProblem(value);
    if (invalid) {
      setProblem(invalid);
      inputRef.current?.focus();
      return;
    }
    setBusy(true);
    setProblem(null);
    const failure = await onSave(value.replace(/\s+/g, ' ').trim());
    setBusy(false);
    if (failure) {
      setProblem(failure);
      inputRef.current?.focus();
    }
  };

  return (
    <Dialog open={open} onClose={onClose} title={HIKU_COPY.renameTitle} idPrefix="hiku-rename" returnFocusRef={returnFocusRef} busy={busy}>
      <form onSubmit={(e) => void submit(e)} noValidate>
        <label htmlFor={inputId} className="form-label">
          {HIKU_COPY.renameLabel}
        </label>
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            if (problem) setProblem(null);
          }}
          disabled={busy}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={problem ? true : undefined}
          aria-describedby={noteId}
          className={cx(controlClass, 'mt-1.5 h-9')}
        />
        {problem ? (
          <p id={noteId} role="alert" className="mt-1.5 text-xs leading-5 text-error-text">
            {problem}
          </p>
        ) : (
          <p id={noteId} className="mt-1.5 text-xs leading-5 text-ink-tertiary">
            {HIKU_COPY.renameHint}
          </p>
        )}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>
            {HIKU_COPY.cancel}
          </Button>
          <Button type="submit" variant="primary" loading={busy}>
            {HIKU_COPY.renameSave}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export interface DeleteChatDialogProps {
  open: boolean;
  onClose: () => void;
  /** Deletes the chat; resolves to the words to show when it did not work, or null when it did. */
  onDelete: () => Promise<string | null>;
  returnFocusRef?: RefObject<HTMLElement | null>;
}

export function DeleteChatDialog({ open, onClose, onDelete, returnFocusRef }: DeleteChatDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setBusy(false);
      setError(null);
    }
  }, [open]);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    const failure = await onDelete();
    setBusy(false);
    if (failure) setError(failure);
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={HIKU_COPY.deleteTitle}
      description={HIKU_COPY.deleteBody}
      idPrefix="hiku-delete"
      returnFocusRef={returnFocusRef}
      busy={busy}
    >
      {error && (
        <InlineNotice tone="danger" role="alert" className="mb-3">
          {error}
        </InlineNotice>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="secondary" onClick={onClose} disabled={busy}>
          {HIKU_COPY.cancel}
        </Button>
        <Button variant="danger" loading={busy} onClick={() => void confirm()}>
          {HIKU_COPY.deleteChat}
        </Button>
      </div>
    </Dialog>
  );
}
