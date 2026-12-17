/**
 * The candidate page's read-only WhatsApp panel (M050 ruling W15): Christy's WhatsApp messages with the
 * candidate before her calls, one block per application (thread), oldest message first.
 *
 * - Read only: nobody replies from HIKU in this release.
 * - Never for a shared view-only visitor (M039 rules): the panel lives on the Profile tab, which they do
 *   not get, and it also refuses itself here. Same staff access as the page's other phone data.
 * - Nothing is drawn while the read runs, and nothing at all when the candidate has no thread (most
 *   candidates): a placeholder would flash and vanish on nearly every page (the TA feedback rule, S8).
 *   A route that is not there (404) or an access refusal draws nothing; any other failure says so.
 * - Messages are text, never markup; long words wrap; each thread scrolls inside a bounded region so a
 *   hundred messages never stretch the page; only the newest WHATSAPP_MESSAGES_SHOWN are drawn.
 */
import { useEffect, useId, useMemo, useState } from 'react';
import { api } from '../../api';
import { ApiError } from '../../lib/api-client';
import { useIsSharedViewer } from '../../lib/auth';
import { formatDateTime } from '../../lib/datetime';
import {
  WHATSAPP_MESSAGES_SHOWN,
  deliveryLabel,
  laneLabel,
  stateLabel,
  type WhatsappMessage,
  type WhatsappThread,
} from '../../lib/whatsapp';
import { GlassPanel, InlineNotice, ScrollArea, SectionHeader, StatusBadge, cx } from '../design';

type State = { status: 'loading' } | { status: 'ready'; threads: WhatsappThread[] } | { status: 'failed' } | { status: 'hidden' };

export function WhatsAppPanel({ candidateId, enabled = true }: { candidateId: string; enabled?: boolean }) {
  const shared = useIsSharedViewer();
  const on = enabled && !shared;
  const [state, setState] = useState<State>({ status: 'loading' });
  const headingId = useId();

  useEffect(() => {
    if (!on) return undefined;
    const read = api.getCandidateWhatsapp;
    // An API module without the read (an older build, or a test double of `api`) shows nothing.
    if (typeof read !== 'function') {
      setState({ status: 'hidden' });
      return undefined;
    }
    const ctrl = new AbortController();
    setState({ status: 'loading' });
    Promise.resolve()
      .then(() => read(candidateId, ctrl.signal))
      .then((threads) => setState({ status: 'ready', threads }))
      .catch((error: unknown) => {
        if (ctrl.signal.aborted) return;
        const quiet = error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 404);
        setState(quiet ? { status: 'hidden' } : { status: 'failed' });
      });
    return () => ctrl.abort();
  }, [candidateId, on]);

  if (!on) return null;
  if (state.status === 'loading' || state.status === 'hidden') return null;
  if (state.status === 'ready' && state.threads.length === 0) return null;

  return (
    <GlassPanel as="section" level="ruled" padding="md" aria-labelledby={headingId} data-whatsapp-panel="">
      <SectionHeader
        title="WhatsApp"
        id={headingId}
        level={3}
        description="Christy's WhatsApp messages with the candidate before her calls. Read only."
      />
      {state.status === 'failed' && (
        <InlineNotice tone="warning" className="mt-3">
          WhatsApp messages couldn't load. Reload the page to try again.
        </InlineNotice>
      )}
      {state.status === 'ready' && (
        <div className="mt-3 space-y-6">
          {state.threads.map((thread, index) => (
            <ThreadView key={thread.id} thread={thread} number={sameTitle(state.threads, index)} />
          ))}
        </div>
      )}
    </GlassPanel>
  );
}

/** Two applications with the same job title get "(1)", "(2)" so their regions keep distinct names. */
function sameTitle(threads: readonly WhatsappThread[], index: number): number | null {
  const title = threads[index].job_title;
  const same = threads.filter((t) => t.job_title === title);
  return same.length > 1 ? same.indexOf(threads[index]) + 1 : null;
}

function byTime(a: WhatsappMessage, b: WhatsappMessage): number {
  return Date.parse(a.at) - Date.parse(b.at);
}

function ThreadView({ thread, number }: { thread: WhatsappThread; number: number | null }) {
  const titleId = useId();
  const title = `${thread.job_title || 'Job not named'}${number === null ? '' : ` (${number})`}`;
  const s = stateLabel(thread.state);
  const ordered = useMemo(() => [...thread.messages].sort(byTime), [thread.messages]);
  const hidden = Math.max(0, ordered.length - WHATSAPP_MESSAGES_SHOWN);
  const shown = hidden > 0 ? ordered.slice(hidden) : ordered;

  return (
    <div role="group" aria-labelledby={titleId} className="min-w-0">
      <div className="flex flex-wrap items-center gap-2">
        <h4 id={titleId} className="min-w-0 break-words text-label font-medium text-ink [overflow-wrap:anywhere]">
          {title}
        </h4>
        <StatusBadge tone="neutral" dot={false}>{laneLabel(thread.lane)}</StatusBadge>
        <StatusBadge tone={s.tone} wrap>{s.label}</StatusBadge>
        {thread.needs_team && <StatusBadge tone="warning" wrap>Needs the hiring team</StatusBadge>}
      </div>
      {shown.length === 0 ? (
        <p className="mt-2 text-label text-ink-secondary">No messages yet.</p>
      ) : (
        <ScrollArea
          maxHeight="24rem"
          label={`WhatsApp messages about ${title}`}
          className="mt-2 rounded-control border border-rule px-2 sm:px-3"
        >
          {hidden > 0 && (
            <p className="mb-2 text-center text-meta text-ink-tertiary">
              {hidden === 1 ? '1 older message not shown.' : `${hidden} older messages not shown.`}
            </p>
          )}
          <ol className="space-y-2" aria-label={`${shown.length} ${shown.length === 1 ? 'message' : 'messages'}`}>
            {shown.map((m) => (
              <MessageItem key={m.id} message={m} />
            ))}
          </ol>
        </ScrollArea>
      )}
    </div>
  );
}

function kindNote(m: WhatsappMessage): string | null {
  if (m.kind === 'template') return 'first message';
  if (m.kind === 'button') return 'tapped a button';
  if (m.kind === 'media') return 'voice note, picture or file';
  return null;
}

function MessageItem({ message: m }: { message: WhatsappMessage }) {
  const christy = m.from === 'christy';
  const note = kindNote(m);
  const delivery = christy ? deliveryLabel(m.status) : null;
  const text = m.text.trim() !== '' ? m.text : m.kind === 'media' ? 'Not shown here.' : 'No text.';
  return (
    <li className={cx('flex min-w-0', christy ? 'justify-end' : 'justify-start')}>
      <div
        className={cx(
          'min-w-0 max-w-[85%] rounded-control px-3 py-2',
          christy ? 'bg-field' : 'border border-rule bg-paper',
        )}
      >
        <p className="text-meta text-ink-secondary">
          <span className="font-medium text-ink">{christy ? 'Christy' : 'Candidate'}</span>
          {' · '}
          <time dateTime={m.at}>{formatDateTime(m.at)}</time>
          {note && <span>{` · ${note}`}</span>}
        </p>
        <p className="mt-1 whitespace-pre-wrap break-words text-body text-ink [overflow-wrap:anywhere]">{text}</p>
        {delivery && <p className="mt-1 text-meta text-ink-tertiary">{delivery}</p>}
      </div>
    </li>
  );
}
