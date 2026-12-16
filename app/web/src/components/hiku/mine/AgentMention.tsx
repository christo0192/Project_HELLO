/**
 * The composer's "@" menu (design M3): type "@" (and part of a name) to pick one of your own agents.
 *
 *   - Arrow Down / Up move through the list, Enter (or Tab) picks, Escape closes it and leaves the text as
 *     typed; the list closes on its own when the "@word" is gone.
 *   - For a screen reader the box keeps its textbox role (a textarea allows no other) with
 *     `aria-autocomplete="list"`, `aria-controls` the listbox and `aria-activedescendant` the active option
 *     while the list is open; a polite line says how many match and that Enter picks.
 *   - Picking removes the "@word" from the text and hands the agent to the page (one agent per message; it
 *     stays on for the chat until removed). Names are text only.
 */
import { useId, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { cx } from '../../design/cx';
import { MINE_COPY, type MyAgent } from '../../../lib/hiku/mine';
import { AgentSwatch } from './MyAgentsPanel';

/** The "@word" at the end of the text, or null. */
export function mentionQuery(value: string): string | null {
  const m = /(?:^|\s)@([^\s@]{0,40})$/.exec(value);
  return m ? m[1] : null;
}

export interface ComposerMention {
  /** True when the key was the menu's (the composer then does nothing more with it). */
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  popup: ReactNode;
  inputProps: Record<string, string | boolean | undefined>;
}

export function useAgentMention(input: { value: string; onChange: (v: string) => void; agents: readonly MyAgent[]; onPick: (agent: MyAgent) => void }): ComposerMention | undefined {
  const listId = useId();
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const query = mentionQuery(input.value);
  const matches = useMemo(() => {
    if (query === null) return [];
    const q = query.toLowerCase();
    return input.agents.filter((a) => !a.archived && (q === '' || a.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(q)))).slice(0, 8);
  }, [query, input.agents]);
  const open = query !== null && dismissed !== input.value && input.agents.some((a) => !a.archived);
  const index = Math.min(active, Math.max(0, matches.length - 1));

  if (input.agents.length === 0) return undefined;

  const pick = (agent: MyAgent) => {
    input.onChange(input.value.replace(/(^|\s)@[^\s@]{0,40}$/, '$1'));
    setActive(0);
    input.onPick(agent);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!open || event.nativeEvent.isComposing) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (matches.length > 0) setActive((index + (event.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length);
      return true;
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey && matches.length > 0) {
      event.preventDefault();
      pick(matches[index]);
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      setDismissed(input.value);
      return true;
    }
    return false;
  };

  const optionId = (i: number) => `${listId}-o${i}`;
  const popup = open ? (
    <div className="glass-modal combobox-panel absolute bottom-full left-0 z-20 mb-2 w-full max-w-sm rounded-control p-1.5" data-hiku-mention="">
      <p className="sr-only" role="status">
        {matches.length === 0 ? MINE_COPY.mentionEmpty : MINE_COPY.mentionCount(matches.length)}
      </p>
      {matches.length === 0 ? (
        <p className="px-2 py-1.5 text-label text-ink-secondary">{MINE_COPY.mentionEmpty}</p>
      ) : (
        <ul id={listId} role="listbox" aria-label={MINE_COPY.mentionLabel}>
          {matches.map((a, i) => (
            <li
              key={a.id}
              id={optionId(i)}
              role="option"
              aria-selected={i === index}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(a);
              }}
              onMouseEnter={() => setActive(i)}
              className={cx('flex min-h-11 cursor-pointer items-center gap-2 rounded-control px-2 py-1.5 text-sm text-ink', i === index && 'bg-surface-secondary')}
            >
              <AgentSwatch agent={a} />
              <span className="min-w-0 flex-1 truncate">{a.name}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  ) : null;

  return {
    onKeyDown,
    popup,
    inputProps: {
      'aria-autocomplete': 'list',
      'aria-controls': open && matches.length > 0 ? listId : undefined,
      'aria-activedescendant': open && matches.length > 0 ? optionId(index) : undefined,
    },
  };
}
