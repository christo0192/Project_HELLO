/**
 * The booking panel's candidate type-ahead, in server mode (M045 S11, design 3g): instead of reading
 * every candidate to fill one dropdown, it asks `/api/candidates/pick` for the names that match what is
 * typed (at least 3 characters in one word, 250 ms after the typing stops; a newer question cancels the
 * one in flight, and an older answer never replaces a newer one).
 *
 * KEYBOARD AND SCREEN READERS (WAI-ARIA APG, "editable combobox with list autocomplete"): the text
 * field is the `role="combobox"`; ArrowDown / ArrowUp move the active option (`aria-activedescendant`,
 * options are never focused), Enter picks it, Escape closes the list (a second Escape clears the
 * text), Tab leaves. One polite live region says what the search is doing ("Searching…", how many
 * match, none, or why it could not). As in the legacy picker, the email is searched but never printed.
 */
import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { apiErrorCopy } from '../../lib/api-error-copy';
import {
  fetchCandidatePick,
  isShownError,
  pickable,
  PICK_LIMIT,
  type CandidatePickRow,
} from '../../lib/candidate-list-server';
import { candidateDisplayStatus, candidateStatusLabel } from '../talent/status';
import type { Candidate } from '../../types';
import { cx } from '../design/cx';
import { FLOATING_LIST_SURFACE } from '../design/Combobox';
import { CandidateInput } from '../design/CandidateControls';

/** How long typing settles before the names are asked for. */
export const PICK_DEBOUNCE_MS = 250;

export interface CandidatePickerProps {
  /** The text field's id: the visible label's `htmlFor` points here. */
  id: string;
  /** The visible label's id. */
  labelId: string;
  /** The candidate picked, or null. */
  value: CandidatePickRow | null;
  onChange: (next: CandidatePickRow | null) => void;
  className?: string;
}

type Search =
  | { state: 'idle' }
  | { state: 'searching' }
  | { state: 'done'; rows: CandidatePickRow[] }
  | { state: 'error'; message: string };

/**
 * The status line, as the legacy panel words it (`candidateDisplayStatus(...).label`, "(dialed N)"
 * included), from the pick's own status and phone fields; an older API that sends only the status key
 * gets that key's label.
 */
const statusOf = (row: CandidatePickRow): string | null => {
  if (row.status !== undefined) {
    return candidateDisplayStatus({
      status: row.status,
      phone_state: (row.phone_state ?? null) as Candidate['phone_state'],
      phone_state_reason: row.phone_state_reason ?? null,
      dial_count: row.dial_count ?? null,
    }).label;
  }
  return row.status_key ? candidateStatusLabel(row.status_key) : null;
};

export function CandidatePicker({ id, labelId, value, onChange, className }: CandidatePickerProps) {
  const listId = `${id}-list`;
  const hintId = `${id}-hint`;
  const optionId = (index: number) => `${id}-option-${index}`;
  const liveId = useId();
  const [text, setText] = useState(value?.name ?? '');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [search, setSearch] = useState<Search>({ state: 'idle' });
  const [retry, setRetry] = useState(0);
  const generation = useRef(0);

  // The picked candidate cleared from outside (after a booking): the field clears with it.
  useEffect(() => {
    if (value === null) setText((current) => (open ? current : ''));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const query = text.trim();
  // Asked whatever has focus, so a failure and its Try again stay put when the keyboard moves on.
  const asking = value === null && pickable(query);

  useEffect(() => {
    if (!asking) {
      generation.current += 1;
      setSearch({ state: 'idle' });
      return undefined;
    }
    const mine = ++generation.current;
    const controller = new AbortController();
    setSearch({ state: 'searching' });
    const timer = window.setTimeout(() => {
      fetchCandidatePick(query, controller.signal)
        .then((rows) => {
          if (mine !== generation.current) return;
          setSearch({ state: 'done', rows });
          setActive(rows.length > 0 ? 0 : -1);
        })
        .catch((error: unknown) => {
          if (mine !== generation.current || !isShownError(error)) return;
          setSearch({ state: 'error', message: `Candidates couldn't be searched. ${apiErrorCopy(error)}` });
        });
    }, PICK_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [asking, query, retry]);

  const rows = search.state === 'done' ? search.rows : [];
  const listShown = open && value === null && search.state === 'done' && rows.length > 0;

  const pick = (row: CandidatePickRow) => {
    onChange(row);
    setText(row.name ?? 'Candidate');
    setOpen(false);
    setActive(-1);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!open) setOpen(true);
      if (rows.length > 0) setActive((at) => (at + 1) % rows.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (rows.length > 0) setActive((at) => (at <= 0 ? rows.length - 1 : at - 1));
    } else if (event.key === 'Enter') {
      // Never submits a surrounding form while choosing.
      if (listShown && active >= 0 && rows[active]) {
        event.preventDefault();
        pick(rows[active]!);
      }
    } else if (event.key === 'Escape') {
      if (listShown) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      } else if (text) {
        event.preventDefault();
        event.stopPropagation();
        setText('');
        onChange(null);
      }
    }
  };

  const live =
    value !== null
      ? ''
      : query === ''
        ? ''
        : !pickable(query)
          ? 'Type at least 3 letters of a name or email.'
          : search.state === 'searching'
            ? 'Searching…'
            : search.state === 'error'
              ? search.message
              : search.state === 'done'
                ? search.rows.length === 0
                  ? `No candidate matches “${query}”.`
                  : search.rows.length >= PICK_LIMIT
                    ? `Showing the first ${PICK_LIMIT} matches. Type more to narrow them.`
                    : `${search.rows.length} ${search.rows.length === 1 ? 'candidate matches' : 'candidates match'}.`
                : '';

  return (
    <div className={cx('relative min-w-0', className)}>
      <CandidateInput
        id={id}
        type="text"
        role="combobox"
        aria-labelledby={labelId}
        aria-describedby={hintId}
        aria-autocomplete="list"
        aria-expanded={listShown}
        aria-controls={listId}
        aria-activedescendant={listShown && active >= 0 ? optionId(active) : undefined}
        autoComplete="off"
        spellCheck={false}
        value={text}
        placeholder="Search by name or email"
        onChange={(event) => {
          setText(event.target.value);
          setOpen(true);
          setActive(-1);
          if (value !== null) onChange(null);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
        className="w-full"
      />
      <p id={hintId} className="mt-1 text-xs text-ink-tertiary">
        Type at least 3 letters of a name or email.
      </p>
      <ul
        id={listId}
        role="listbox"
        aria-labelledby={labelId}
        hidden={!listShown}
        // The design system's floating-list surface (Combobox.tsx), so its shadow stays where it is kept.
        className={cx(FLOATING_LIST_SURFACE, 'mt-1 max-h-72 overflow-y-auto overscroll-contain rounded-control p-1.5')}
      >
        {rows.map((row, index) => {
          const status = statusOf(row);
          return (
            <li
              key={row.id}
              id={optionId(index)}
              role="option"
              aria-selected={index === active}
              // Keeps focus in the field: the click picks, the field keeps the keyboard.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => pick(row)}
              onMouseEnter={() => setActive(index)}
              className={cx(
                'flex cursor-pointer flex-col rounded-control px-2.5 py-2',
                index === active ? 'bg-ink/[0.06]' : undefined,
              )}
            >
              <span className="truncate text-sm font-medium text-ink">{row.name ?? 'Candidate'}</span>
              {status && <span className="truncate text-xs text-ink-tertiary">{status}</span>}
            </li>
          );
        })}
      </ul>
      {search.state === 'error' && (
        <button
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setRetry((n) => n + 1)}
          // A 24px target at least, as the page's other small text buttons.
          className="mt-1 inline-flex min-h-6 items-center rounded px-1.5 py-0.5 text-xs font-medium text-ink underline underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)]"
        >
          Try again
        </button>
      )}
      <p id={liveId} aria-live="polite" aria-atomic="true" className="sr-only">
        {live}
      </p>
    </div>
  );
}
