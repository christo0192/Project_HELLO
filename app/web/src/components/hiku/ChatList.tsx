/**
 * The chat list (F1-F3, design 8.2): "+ New chat", a title search on the held list (no request), and the
 * chats grouped Today / This week / Earlier, each with the server's status line. A chat is a link, so it
 * opens in a new tab as any page does; the open one carries `aria-current="page"`.
 */
import { useId, useMemo, useState, type Ref } from 'react';
import { Link } from 'react-router-dom';
import { cx } from '../design/cx';
import { OverflowMenu, Skeleton } from '../design';
import { HIKU_COPY } from '../../lib/hiku/copy';
import { groupConversations } from '../../lib/hiku/format';
import { cleanLine } from '../../lib/hiku/text';
import type { HikuConversationKind, HikuConversationSummary } from '../../lib/hiku/types';

const KIND_LINE: Partial<Record<HikuConversationKind, string>> = {
  setup_christy: 'Christy',
  setup_lexy: 'Lexy',
  report: 'Report',
};

/** The server's line, or the chat's kind when the server sent none. */
export function chatStatusLine(c: HikuConversationSummary): string | null {
  return (typeof c.status_line === 'string' ? cleanLine(c.status_line) : '') || KIND_LINE[c.kind] || null;
}

export interface ChatListProps {
  conversations: HikuConversationSummary[] | null;
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  activeId: string | null;
  onNewChat: () => void;
  onNavigate?: () => void;
  nowMs?: number;
  /** Rename or delete a chat from its row; each gets the menu button, which the dialog returns focus to. */
  onRename?: (chat: HikuConversationSummary, trigger: HTMLButtonElement) => void;
  onDelete?: (chat: HikuConversationSummary, trigger: HTMLButtonElement) => void;
  /** Reaches the search box (where focus lands after the chat that had it is deleted). */
  searchRef?: Ref<HTMLInputElement>;
}

export function ChatList({ conversations, loading, error, onRetry, activeId, onNewChat, onNavigate, nowMs, onRename, onDelete, searchRef }: ChatListProps) {
  const [query, setQuery] = useState('');
  const searchId = useId();
  const groups = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    const list = (conversations ?? []).filter((c) => c.status !== 'archived' && (!q || cleanLine(c.title).toLocaleLowerCase().includes(q)));
    return groupConversations(list, nowMs ?? Date.now());
  }, [conversations, query, nowMs]);

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-4">
      <button
        type="button"
        onClick={onNewChat}
        className="inline-flex h-10 w-full items-center justify-center rounded-control border border-transparent bg-info text-sm font-semibold text-surface transition-colors duration-hover hover:bg-info-text focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2 focus-visible:ring-offset-surface-secondary"
      >
        {HIKU_COPY.newChat}
      </button>
      <label htmlFor={searchId} className="sr-only">
        {HIKU_COPY.searchChats}
      </label>
      <input
        ref={searchRef}
        id={searchId}
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={HIKU_COPY.searchChats}
        className="h-10 w-full rounded-control border border-[var(--control)] bg-surface px-3 text-sm text-ink placeholder:text-ink-tertiary focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
      />
      <nav aria-label="Chats" className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1 pb-2">
        {loading && !conversations ? (
          <div aria-busy="true" className="space-y-3 pt-2">
            <Skeleton height={16} width="70%" />
            <Skeleton height={12} width="40%" />
            <Skeleton height={16} width="60%" />
            <Skeleton height={12} width="35%" />
          </div>
        ) : error && !conversations ? (
          <div className="space-y-2 pt-2 text-label text-ink-secondary">
            <p>{HIKU_COPY.chatReadFailed}</p>
            <button
              type="button"
              onClick={onRetry}
              className="font-medium text-ink underline underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
            >
              {HIKU_COPY.retry}
            </button>
          </div>
        ) : groups.length === 0 ? (
          <p className="pt-2 text-label text-ink-tertiary">{query.trim() ? HIKU_COPY.noChatsMatch : HIKU_COPY.noChats}</p>
        ) : (
          groups.map((group) => (
            <section key={group.label} aria-label={group.label} className="mt-4 first:mt-1">
              <h2 className="mb-1 px-2 text-label font-medium text-ink-secondary">{group.label}</h2>
              <ul className="space-y-0.5">
                {group.items.map((c) => {
                  const current = c.id === activeId;
                  const line = chatStatusLine(c);
                  const hasMenu = Boolean(onRename || onDelete);
                  const name = cleanLine(c.title);
                  return (
                    <li key={c.id} className="group relative">
                      <Link
                        to={`/ask-hiku/${encodeURIComponent(c.id)}`}
                        onClick={onNavigate}
                        aria-current={current ? 'page' : undefined}
                        className={cx(
                          'block rounded-control border py-2 pl-2.5 transition-colors duration-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ink',
                          hasMenu ? 'pr-[4.5rem]' : 'pr-2.5',
                          current ? 'border-line-strong bg-surface' : 'border-transparent hover:bg-ink/[0.05]',
                        )}
                      >
                        <span dir="auto" className={cx('block truncate text-sm text-ink', current && 'font-semibold')}>{name}</span>
                        {line && <span className={cx('block truncate text-label text-ink-secondary', current && 'font-medium')}>{line}</span>}
                      </Link>
                      {hasMenu && (
                        <div
                          className={cx(
                            'absolute right-1.5 top-1.5',
                            // Quiet until the row is pointed at or reached by keyboard; always there on the open chat and on touch.
                            !current && 'opacity-0 [&:has([aria-expanded=true])]:opacity-100 focus-within:opacity-100 group-hover:opacity-100 [@media(pointer:coarse)]:opacity-100',
                          )}
                        >
                          <OverflowMenu
                            label={`${HIKU_COPY.rowActions} for ${name}`}
                            triggerText={HIKU_COPY.rowActions}
                            align="end"
                            className="h-7 gap-1 px-2 text-label [@media(pointer:coarse)]:h-11"
                            items={[
                              ...(onRename
                                ? [{ key: 'rename', label: HIKU_COPY.renameChat, haspopup: 'dialog' as const, onSelect: (trigger: HTMLButtonElement) => onRename(c, trigger) }]
                                : []),
                              ...(onDelete
                                ? [{ key: 'delete', label: HIKU_COPY.deleteChat, haspopup: 'dialog' as const, tone: 'danger' as const, onSelect: (trigger: HTMLButtonElement) => onDelete(c, trigger) }]
                                : []),
                            ]}
                          />
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))
        )}
      </nav>
    </div>
  );
}
