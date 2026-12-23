/**
 * "Add topic": the kinds a list may hold, each with one line saying what it is for.
 *
 * Unfolds in place under its button (no floating layer, so it never covers the fields around it at 320
 * px): the first kind takes focus, Escape folds it and returns focus to the button. A list at its limit
 * keeps its button, `aria-disabled`, with the reason beside it.
 */
import { useEffect, useRef, useState } from 'react';
import { Button } from '../design';
import type { TopicKind } from '../../lib/lexy-bots';
import { KIND_HELP, KIND_LABEL } from './script-model';
import { TOUCH } from './TopicCard';

export interface AddTopicMenuProps {
  id: string;
  label: string;
  kinds: TopicKind[];
  /** Why nothing more can be added, or null. */
  limitReason: string | null;
  onAdd: (kind: TopicKind) => void;
  /** What each kind means here, where it differs from the main interview (the must-have checks). */
  help?: Partial<Record<TopicKind, string>>;
}

export function AddTopicMenu({ id, label, kinds, limitReason, onAdd, help }: AddTopicMenuProps) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const listId = `${id}-kinds`;
  const reasonId = `${id}-limit`;
  const single = kinds.length === 1;

  useEffect(() => {
    if (open) first.current?.focus();
  }, [open]);

  function press() {
    if (limitReason) return;
    if (single) {
      onAdd(kinds[0] as TopicKind);
      return;
    }
    setOpen((was) => !was);
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          ref={trigger}
          id={id}
          type="button"
          variant="secondary"
          size="sm"
          className={TOUCH}
          aria-expanded={single ? undefined : open}
          aria-controls={single ? undefined : listId}
          aria-disabled={limitReason !== null}
          aria-describedby={limitReason ? reasonId : undefined}
          onClick={press}
        >
          {label}
        </Button>
        {limitReason && (
          <span id={reasonId} className="text-meta text-ink-tertiary">
            {limitReason}
          </span>
        )}
      </div>
      {!single && open && (
        <ul
          id={listId}
          aria-label={`Kinds of ${label.replace(/^Add /, '')}`}
          className="disclosure-body flex flex-col gap-1.5"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              setOpen(false);
              trigger.current?.focus();
            }
          }}
        >
          {kinds.map((kind, index) => (
            <li key={kind}>
              <button
                ref={index === 0 ? first : undefined}
                type="button"
                className="flex w-full flex-col items-start gap-0.5 rounded-control border border-[var(--control)] bg-surface px-3 py-2 text-left transition-colors duration-hover hover:bg-surface-secondary focus:outline-none focus-visible:ring-2 focus-visible:ring-ink max-sm:min-h-11"
                onClick={() => {
                  setOpen(false);
                  onAdd(kind);
                }}
              >
                <span className="text-label font-medium text-ink">{KIND_LABEL[kind]}</span>
                <span className="text-meta text-ink-secondary">{help?.[kind] ?? KIND_HELP[kind]}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
