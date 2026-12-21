/**
 * WhatsApp page, Chats tab (M052 design 6.2): every chat of both bots, newest activity first,
 * filtered by bot, status, "needs the team" and name. A row opens the chat in a side panel with the
 * whole thread (text only), Lexy's invite dates and, for admins, "Mark done" and "Send the invite
 * again". No message text in the list itself.
 *
 * M054: under the thread, the reply box (WhatsappReplyBox) with its state from
 * GET /conversations/:id/reply-state, read with the chat and again every 30 seconds while the panel
 * is open. A send, a hand back or a stale view reads both again without blanking the panel, so the
 * TA's text stays in the box.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { ApiError } from '../../lib/api-client';
import { newestSeen } from '../../lib/whatsapp-staff-reply';
import type { WhatsappStaffReplyState } from '../../lib/whatsapp-staff-reply-types';
import { formatDateTime } from '../../lib/datetime';
import {
  LEXY_STATES,
  botLabel,
  lexyRefusalLabel,
  lexyStateLabel,
  stateLabel,
  threadStateLabel,
  type WhatsappConversation,
  type WhatsappConversationListItem,
} from '../../lib/whatsapp';
import {
  Button,
  EmptyPanel,
  ErrorPanel,
  Field,
  InlineNotice,
  LoadingPanel,
  SegmentedControl,
  Combobox,
  SlideOver,
  StatusBadge,
  Switch,
  TBody,
  THead,
  Table,
  Td,
  TextField,
  Th,
  Tr,
} from '../design';
import { WhatsappMessageList } from './WhatsappMessages';
import { WhatsappReplyBox } from './WhatsappReplyBox';
import { whatsappErrorLine } from './whatsappErrors';

/** How often the reply state is read again while a chat is open (the window or a lease can change). */
const REPLY_STATE_EVERY_MS = 30_000;

type ReplyStateRead = { status: 'loading' } | { status: 'ready'; state: WhatsappStaffReplyState } | { status: 'none' } | { status: 'failed' };

function replyStateFailure(e: unknown): ReplyStateRead {
  // 404: the reply API is not there yet (or this chat is not the caller's): no box, nothing loud.
  return e instanceof ApiError && (e.status === 404 || e.status === 401 || e.status === 403) ? { status: 'none' } : { status: 'failed' };
}

type BotFilter = 'all' | 'christy' | 'lexy';
const CHRISTY_STATES = ['notice_sent', 'deferred', 'asked', 'yes', 'no', 'no_reply', 'late_yes', 'notice_failed', 'undeliverable', 'opted_out'];

type ListState =
  | { status: 'loading' }
  | { status: 'ready'; items: WhatsappConversationListItem[]; next: string | null; more: boolean }
  | { status: 'failed'; message: string };

export function WhatsappConversationsTab({ canAdmin, initialNeedsTeam = false }: { canAdmin: boolean; initialNeedsTeam?: boolean }) {
  const [bot, setBot] = useState<BotFilter>('all');
  const [stateFilter, setStateFilter] = useState('');
  const [needsTeam, setNeedsTeam] = useState(initialNeedsTeam);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [list, setList] = useState<ListState>({ status: 'loading' });
  const [reload, setReload] = useState(0);
  const [openId, setOpenId] = useState<string | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    setList({ status: 'loading' });
    api
      .listWhatsappConversations(
        { bot: bot === 'all' ? undefined : bot, state: stateFilter || undefined, needsTeam, q: search },
        ctrl.signal,
      )
      .then((res) => {
        if (ctrl.signal.aborted) return;
        setList({ status: 'ready', items: Array.isArray(res?.items) ? res.items : [], next: res?.next_cursor ?? null, more: false });
      })
      .catch((e: unknown) => {
        if (!ctrl.signal.aborted) setList({ status: 'failed', message: whatsappErrorLine(e, 'load') });
      });
    return () => ctrl.abort();
  }, [bot, stateFilter, needsTeam, search, reload]);

  const loadMore = useCallback(async () => {
    if (list.status !== 'ready' || !list.next) return;
    setList({ ...list, more: true });
    try {
      const res = await api.listWhatsappConversations({
        bot: bot === 'all' ? undefined : bot,
        state: stateFilter || undefined,
        needsTeam,
        q: search,
        cursor: list.next,
      });
      setList({ status: 'ready', items: [...list.items, ...(res.items ?? [])], next: res.next_cursor ?? null, more: false });
    } catch {
      setList({ ...list, more: false });
    }
  }, [list, bot, stateFilter, needsTeam, search]);

  const states = bot === 'lexy' ? LEXY_STATES : bot === 'christy' ? CHRISTY_STATES : [];

  return (
    <div className="space-y-4">
      <form
        role="search"
        aria-label="Filter chats"
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          setSearch(query.trim());
        }}
      >
        <SegmentedControl<BotFilter>
          ariaLabel="Bot"
          value={bot}
          onChange={(next) => {
            setBot(next);
            setStateFilter('');
          }}
          options={[
            { value: 'all', label: 'Both bots' },
            { value: 'christy', label: 'Christy' },
            { value: 'lexy', label: 'Lexy' },
          ]}
        />
        {states.length > 0 && (
          <Field label="Status" className="w-56 max-w-full">
            {({ id, labelId }) => (
              <Combobox
                id={id}
                labelId={labelId}
                value={stateFilter}
                onChange={setStateFilter}
                options={[
                  { value: '', label: 'Any status' },
                  ...states.map((code) => ({ value: code, label: (bot === 'lexy' ? lexyStateLabel(code) : stateLabel(code)).label })),
                ]}
                placeholder="Any status"
                searchLabel="Search statuses"
                listLabel="Statuses"
                noun={['status', 'statuses']}
                size="sm"
                searchable={false}
                floating
              />
            )}
          </Field>
        )}
        <Field label="Candidate name" className="w-64 max-w-full">
          {({ id }) => (
            <TextField
              id={id}
              size="sm"
              type="search"
              value={query}
              maxLength={80}
              placeholder="At least 2 letters"
              onChange={(e) => {
                setQuery(e.target.value);
                if (e.target.value.trim() === '') setSearch('');
              }}
            />
          )}
        </Field>
        <Button type="submit" size="sm" variant="secondary">
          Search
        </Button>
        <Switch size="sm" checked={needsTeam} onCheckedChange={setNeedsTeam} label="Only chats that need the team" />
      </form>

      {list.status === 'loading' && <LoadingPanel label="Loading chats…" compact />}
      {list.status === 'failed' && <ErrorPanel message={list.message} onRetry={() => setReload((n) => n + 1)} compact />}
      {list.status === 'ready' && list.items.length === 0 && (
        <EmptyPanel
          compact
          title={search || stateFilter || needsTeam || bot !== 'all' ? 'No chats match these filters' : 'No WhatsApp chats yet'}
          hint={search || stateFilter || needsTeam || bot !== 'all' ? 'Clear a filter to see more.' : 'Chats appear here once Christy or Lexy has messaged a candidate.'}
        />
      )}
      {list.status === 'ready' && list.items.length > 0 && (
        <>
          <Table caption="WhatsApp chats, newest activity first" focusWhenScrolling>
            <THead>
              <Tr>
                <Th>Candidate</Th>
                <Th>Job</Th>
                <Th>Bot</Th>
                <Th>Status</Th>
                <Th>Last activity</Th>
              </Tr>
            </THead>
            <TBody>
              {list.items.map((item) => {
                const s = threadStateLabel(item.lane, item.state);
                return (
                  <Tr key={item.thread_id}>
                    <Td className="min-w-[10rem] max-w-[18rem]">
                      <button
                        type="button"
                        className="text-left font-medium text-ink underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-ink [overflow-wrap:anywhere]"
                        onClick={(e) => {
                          openerRef.current = e.currentTarget;
                          setOpenId(item.thread_id);
                        }}
                      >
                        {item.name || 'Name not on file'}
                      </button>
                    </Td>
                    <Td className="max-w-[16rem] break-words [overflow-wrap:anywhere]">{item.job_title || 'Job not named'}</Td>
                    <Td>{botLabel(item.bot)}</Td>
                    <Td>
                      <div className="flex flex-wrap gap-1">
                        <StatusBadge tone={s.tone} wrap>{s.label}</StatusBadge>
                        {item.needs_team && <StatusBadge tone="warning" wrap>Needs the team</StatusBadge>}
                      </div>
                    </Td>
                    <Td className="whitespace-nowrap">
                      {item.last_activity_at ? formatDateTime(item.last_activity_at) : 'Not yet'}
                      {item.last_from === 'candidate' && <span className="block text-meta text-ink-secondary">Candidate wrote last</span>}
                    </Td>
                  </Tr>
                );
              })}
            </TBody>
          </Table>
          {list.next && (
            <div className="flex justify-center">
              <Button variant="secondary" size="sm" onClick={() => void loadMore()} loading={list.more}>
                Show more chats
              </Button>
            </div>
          )}
        </>
      )}

      <ConversationPanel
        threadId={openId}
        onClose={() => setOpenId(null)}
        returnFocusRef={openerRef}
        canAdmin={canAdmin}
        onChanged={() => setReload((n) => n + 1)}
      />
    </div>
  );
}

type ChatState = { status: 'loading' } | { status: 'ready'; chat: WhatsappConversation } | { status: 'failed'; message: string };

function ConversationPanel({
  threadId,
  onClose,
  returnFocusRef,
  canAdmin,
  onChanged,
}: {
  threadId: string | null;
  onClose: () => void;
  returnFocusRef: React.RefObject<HTMLElement | null>;
  canAdmin: boolean;
  onChanged: () => void;
}) {
  const [state, setState] = useState<ChatState>({ status: 'loading' });
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [againOpen, setAgainOpen] = useState(false);
  const againRef = useRef<HTMLButtonElement | null>(null);
  const [reply, setReply] = useState<ReplyStateRead>({ status: 'loading' });
  const liveThread = useRef<string | null>(threadId);
  liveThread.current = threadId;

  useEffect(() => {
    if (!threadId) return undefined;
    const ctrl = new AbortController();
    setState({ status: 'loading' });
    setReply({ status: 'loading' });
    setActionError(null);
    api
      .getWhatsappConversation(threadId, ctrl.signal)
      .then((chat) => {
        if (!ctrl.signal.aborted) setState({ status: 'ready', chat });
      })
      .catch((e: unknown) => {
        if (!ctrl.signal.aborted) setState({ status: 'failed', message: whatsappErrorLine(e, 'load') });
      });
    // Read with the chat (same AbortController); a missing function in an older bundle is a quiet "none".
    Promise.resolve()
      .then(() => api.getWhatsappReplyState(threadId, ctrl.signal))
      .then((rs) => {
        if (!ctrl.signal.aborted) setReply(rs && typeof rs === 'object' ? { status: 'ready', state: rs } : { status: 'none' });
      })
      .catch((e: unknown) => {
        if (!ctrl.signal.aborted) setReply(replyStateFailure(e));
      });
    return () => ctrl.abort();
  }, [threadId, reload]);

  const readReplyState = useCallback(async (id: string) => {
    try {
      const rs = await api.getWhatsappReplyState(id);
      if (liveThread.current === id && rs && typeof rs === 'object') setReply({ status: 'ready', state: rs });
    } catch (e) {
      if (liveThread.current === id) setReply(replyStateFailure(e));
    }
  }, []);

  // The window or a bot's lease can change while the panel is open.
  useEffect(() => {
    if (!threadId || reply.status !== 'ready') return undefined;
    const timer = window.setInterval(() => void readReplyState(threadId), REPLY_STATE_EVERY_MS);
    return () => window.clearInterval(timer);
  }, [threadId, reply.status, readReplyState]);

  /** Read the chat and the reply state again without blanking the panel (the reply box keeps its text). */
  const refreshQuietly = useCallback(async () => {
    const id = threadId;
    if (!id) return;
    const chatRead = api
      .getWhatsappConversation(id)
      .then((chat) => {
        if (liveThread.current === id) setState({ status: 'ready', chat });
      })
      .catch(() => undefined);
    await Promise.all([chatRead, readReplyState(id)]);
    onChanged();
  }, [threadId, readReplyState, onChanged]);

  async function markDone() {
    if (!threadId) return;
    setBusy(true);
    setActionError(null);
    try {
      await api.markWhatsappConversationDone(threadId);
      setReload((n) => n + 1);
      onChanged();
    } catch (e) {
      setActionError(whatsappErrorLine(e, 'done'));
    } finally {
      setBusy(false);
    }
  }

  async function inviteAgain(inviteId: string) {
    setBusy(true);
    setActionError(null);
    try {
      await api.inviteLexyAgain(inviteId);
      setAgainOpen(false);
      setReload((n) => n + 1);
      onChanged();
    } catch (e) {
      setAgainOpen(false);
      setActionError(whatsappErrorLine(e, 'again'));
    } finally {
      setBusy(false);
    }
  }

  const chat = state.status === 'ready' ? state.chat : null;
  const title = chat ? chat.thread.name || 'Name not on file' : 'WhatsApp chat';
  const s = chat ? threadStateLabel(chat.thread.lane, chat.thread.state) : null;

  return (
    <SlideOver
      open={threadId !== null}
      onClose={onClose}
      idPrefix="wa-chat"
      title={title}
      description={chat ? `${botLabel(chat.thread.bot)} · ${chat.thread.job_title || 'Job not named'}` : undefined}
      returnFocusRef={returnFocusRef}
      busy={busy}
      size="wide"
    >
      {state.status === 'loading' && <LoadingPanel label="Loading the chat…" compact />}
      {state.status === 'failed' && <ErrorPanel message={state.message} onRetry={() => setReload((n) => n + 1)} compact />}
      {chat && s && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={s.tone} wrap>{s.label}</StatusBadge>
            {chat.thread.needs_team && <StatusBadge tone="warning" wrap>Needs the team</StatusBadge>}
            {chat.thread.opted_out && <StatusBadge tone="closed" wrap>Asked not to be contacted</StatusBadge>}
          </div>
          {chat.invite && (
            <dl className="grid gap-x-6 gap-y-2 text-label sm:grid-cols-2">
              <Dated label="Invite asked for" at={chat.invite.requested_at} />
              <Dated label="Invite sent" at={chat.invite.invite_sent_at} />
              <Dated label="Booking link sent" at={chat.invite.link_sent_at} />
              <Dated label="Reminder sent" at={chat.invite.reminder_sent_at} />
              <Dated label="Interview booked" at={chat.invite.booked_at} />
              <Dated label="Closed" at={chat.invite.closed_at} />
              {chat.invite.state === 'refused' && chat.invite.refused_code && (
                <div>
                  <dt className="text-meta text-ink-secondary">Why not invited</dt>
                  <dd className="break-words text-ink [overflow-wrap:anywhere]">{lexyRefusalLabel(chat.invite.refused_code)}</dd>
                </div>
              )}
              <div>
                <dt className="text-meta text-ink-secondary">How it started</dt>
                <dd className="text-ink">
                  {chat.invite.source === 'auto_r1' ? 'Entered R1 in Ashby' : chat.invite.source === 'bulk' ? 'Invited from the WhatsApp page' : 'Invited from the candidate page'}
                </dd>
              </div>
            </dl>
          )}
          {actionError && (
            <InlineNotice tone="danger" role="alert">
              {actionError}
            </InlineNotice>
          )}
          <div className="flex flex-wrap gap-2">
            {chat.thread.candidate_id && (
              <Link
                to={`/candidates/${encodeURIComponent(chat.thread.candidate_id)}`}
                className="inline-flex h-7 items-center rounded-control border border-[var(--control)] px-2.5 text-label text-ink hover:bg-surface focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
              >
                Open the candidate page
              </Link>
            )}
            {canAdmin && chat.thread.needs_team && (
              <Button size="sm" variant="secondary" onClick={() => void markDone()} loading={busy}>
                Mark done
              </Button>
            )}
            {canAdmin && chat.invite?.can_invite_again && (
              <Button ref={againRef} size="sm" variant="secondary" onClick={() => setAgainOpen(true)} disabled={busy}>
                Send the invite again
              </Button>
            )}
          </div>
          {againOpen && chat.invite && (
            // Asked inline: a dialog on top of this side panel would fight it for focus.
            <div role="group" aria-labelledby="wa-again-title" className="rounded-control border border-rule bg-field px-3 py-3">
              <p id="wa-again-title" className="text-label font-medium text-ink">Send the invite again?</p>
              <p className="mt-1 text-meta text-ink-secondary">
                Lexy sends her WhatsApp invite to this candidate once more, within today's message limit. This can be done only once.
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button size="sm" variant="primary" onClick={() => void inviteAgain(chat.invite!.id)} loading={busy}>
                  Send again
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setAgainOpen(false);
                    againRef.current?.focus();
                  }}
                  disabled={busy}
                >
                  Cancel
                </Button>
              </div>
            </div>
          )}
          <WhatsappMessageList messages={chat.messages} label={`WhatsApp chat with ${title}`} maxHeight="60vh" />
          {reply.status === 'ready' && (
            <WhatsappReplyBox
              key={chat.thread.id}
              threadId={chat.thread.id}
              state={reply.state}
              candidateName={chat.thread.name}
              seenUntil={newestSeen(chat.messages)}
              onRefresh={refreshQuietly}
            />
          )}
          {reply.status === 'failed' && (
            <p className="text-meta text-ink-secondary">The reply box couldn't load. Close the chat and open it again.</p>
          )}
        </div>
      )}
    </SlideOver>
  );
}

function Dated({ label, at }: { label: string; at: string | null }) {
  if (!at) return null;
  return (
    <div>
      <dt className="text-meta text-ink-secondary">{label}</dt>
      <dd className="text-ink">
        <time dateTime={at}>{formatDateTime(at)}</time>
      </dd>
    </div>
  );
}
