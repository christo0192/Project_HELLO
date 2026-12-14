/**
 * The conversation (design 8.2, 8.3): a `role="log"` polite live region (additions only) of named
 * messages ("Hiku said", "You said").
 *
 *   - Hiku's prose goes through `HikuText` and nothing else (design 5.3).
 *   - Our own words are plain text, as typed.
 *   - Cards come from the server's card data (R33), each checked in full first (lib/hiku/cards.ts): agent,
 *     test call, confirmation, report, digest, and the verify notice whose words are the server's
 *     template. A card this page cannot draw is a neutral notice; nothing throws.
 *   - Notices and errors are the server's fixed sentences, shown as they are.
 *   - A message the server did not take says "Not sent." with the reason (unless the page already says
 *     it above the composer) and a retry that re-sends it under the SAME client id.
 *   - Keys: our own message keeps its client id as the React key from optimistic to stored, so the log
 *     never announces it twice.
 */
import { useMemo } from 'react';
import { InlineNotice } from '../design';
import type { NoticeTone } from '../design';
import { cx } from '../design/cx';
import { HIKU_COPY } from '../../lib/hiku/copy';
import { actionFor, messageKey } from '../../lib/hiku/cache';
import type { HikuCachedDetail, HikuCachedMessage } from '../../lib/hiku/cache';
import { confirmCardAnchor, parseCard, type ConfirmCardData } from '../../lib/hiku/cards';
import type { ActionOutcome } from '../../lib/hiku/queries';
import { HikuAvatar } from './Avatars';
import { HikuText } from './HikuText';
import { AgentDraftCard } from './cards/AgentDraftCard';
import { ConfirmCard } from './cards/ConfirmCard';
import { DigestCard, ReportCard } from './cards/FiguresCards';
import { TestCallCard } from './cards/TestCallCard';

const VERIFY_TONE: Record<string, NoticeTone> = {
  verified: 'success',
  mismatch: 'warning',
  check_unavailable: 'warning',
  pending: 'neutral',
};

export interface MessageListProps {
  detail: HikuCachedDetail;
  /** The confirmation card that just arrived: its heading takes focus. */
  focusActionId: string | null;
  onConfirm: (card: ConfirmCardData) => Promise<ActionOutcome>;
  onDecline: (card: ConfirmCardData) => Promise<ActionOutcome>;
  onCardExpired: () => void;
  onPrefill: (text: string) => void;
  onRetrySend: (clientMessageId: string, text: string) => void;
  /** Re-send the last user message after an error reply (the error Notice's Retry). */
  onRetryLast: (() => void) | null;
  /** The sentence the page already shows above the composer (not repeated on a failed message). */
  blockText?: string | null;
}

function Neutral({ body }: { body: string | null }) {
  return (
    <InlineNotice tone="neutral" role="none">
      {body?.trim() || HIKU_COPY.unknownCard}
    </InlineNotice>
  );
}

/** The id of the first message that carries the confirmation card of this action (the link target). */
function firstCardMessageId(detail: HikuCachedDetail, actionId: string): string | null {
  for (const m of detail.messages) {
    if (m.kind !== 'card') continue;
    const parsed = parseCard(m.card);
    if (parsed?.kind === 'confirm' && parsed.card.id === actionId) return m.id;
  }
  return null;
}

/**
 * The server's notice that a confirmed action is still unresolved, as it wrote it, with a link to the card
 * it is about when that card is in the loaded conversation (no new request).
 */
function UnresolvedNotice({ body, actionId, detail }: { body: string | null; actionId: string; detail: HikuCachedDetail }) {
  const present = firstCardMessageId(detail, actionId) !== null;
  const anchor = confirmCardAnchor(actionId);
  return (
    <InlineNotice
      tone="warning"
      role="none"
      action={
        present ? (
          <a
            href={`#${anchor}`}
            onClick={(event) => {
              event.preventDefault();
              const target = document.getElementById(anchor);
              target?.scrollIntoView?.({ block: 'center' });
              target?.querySelector<HTMLElement>('h3')?.focus();
            }}
            className="text-label font-medium text-ink underline underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
          >
            {HIKU_COPY.goToCard}
          </a>
        ) : undefined
      }
    >
      {body?.trim() || HIKU_COPY.unknownCard}
    </InlineNotice>
  );
}

function CardView({ message, props }: { message: HikuCachedMessage; props: MessageListProps }) {
  const parsed = useMemo(() => parseCard(message.card), [message.card]);
  if (!parsed) return <Neutral body={message.body} />;
  switch (parsed.kind) {
    case 'confirm':
      return (
        <ConfirmCard
          card={parsed.card}
          action={actionFor(props.detail, parsed.card.id)}
          onConfirm={() => props.onConfirm(parsed.card)}
          onDecline={() => props.onDecline(parsed.card)}
          onExpired={props.onCardExpired}
          focusOnMount={props.focusActionId === parsed.card.id}
          anchor={firstCardMessageId(props.detail, parsed.card.id) === message.id}
        />
      );
    case 'agent_draft':
      return <AgentDraftCard card={parsed.card} onPrefill={props.onPrefill} />;
    case 'test_call':
      return <TestCallCard card={parsed.card} onPrefill={props.onPrefill} />;
    case 'report':
      return <ReportCard card={parsed.card} />;
    case 'digest':
      return <DigestCard card={parsed.card} />;
    case 'unresolved':
      return <UnresolvedNotice body={message.body} actionId={parsed.card.pending_action_id} detail={props.detail} />;
    case 'verify':
      return (
        <InlineNotice tone={VERIFY_TONE[parsed.card.status] ?? 'neutral'} role="none">
          {message.body}
        </InlineNotice>
      );
    default:
      return <Neutral body={message.body} />;
  }
}

function HikuBody({ message, props, isLast }: { message: HikuCachedMessage; props: MessageListProps; isLast: boolean }) {
  const body = message.body ?? '';
  if (message.kind === 'card') return message.card ? <CardView message={message} props={props} /> : <Neutral body={message.body} />;
  if (message.kind === 'notice' || message.author === 'system') {
    if (message.card) return <CardView message={message} props={props} />;
    return (
      <InlineNotice tone="neutral" role="none">
        {body}
      </InlineNotice>
    );
  }
  if (message.kind === 'error') {
    return (
      <InlineNotice
        tone="danger"
        role="none"
        action={
          isLast && props.onRetryLast ? (
            <button
              type="button"
              onClick={props.onRetryLast}
              className="text-label font-medium text-ink underline underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
            >
              {HIKU_COPY.retry}
            </button>
          ) : undefined
        }
      >
        {body}
      </InlineNotice>
    );
  }
  return <HikuText text={body} className="text-sm leading-6 text-ink" />;
}

export function MessageList(props: MessageListProps) {
  const { detail } = props;
  const messages = detail.messages;
  return (
    <div role="log" aria-live="polite" aria-relevant="additions" aria-label="Conversation with Hiku" className="space-y-5">
      {messages.map((message, i) => {
        const isLast = i === messages.length - 1;
        if (message.author === 'user') {
          const failed = message.local?.state === 'failed';
          const reason = message.local?.error && message.local.error !== props.blockText ? message.local.error : null;
          return (
            <article key={messageKey(message)} aria-label="You said" className="flex flex-col items-end gap-1.5">
              <div
                className={cx(
                  'max-w-[85%] whitespace-pre-wrap rounded-card border bg-surface-secondary px-4 py-2.5 text-sm leading-6 text-ink [overflow-wrap:anywhere] md:max-w-[75%]',
                  failed ? 'border-error' : 'border-line-strong',
                )}
              >
                {message.body}
              </div>
              {failed && (
                <p className="flex flex-wrap items-center justify-end gap-2 text-label text-error-text">
                  <span>
                    {HIKU_COPY.notSent}
                    {reason ? ` ${reason}` : ''}
                  </span>
                  <button
                    type="button"
                    onClick={() => props.onRetrySend(message.client_message_id ?? '', message.body ?? '')}
                    className="font-medium text-ink underline underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
                  >
                    {HIKU_COPY.retry}
                  </button>
                </p>
              )}
            </article>
          );
        }
        // Hiku's mark once per run of Hiku messages (F2: a card under its sentence has none).
        const prev = messages[i - 1];
        const showMark = !prev || prev.author === 'user';
        return (
          <article key={messageKey(message)} aria-label="Hiku said" className="flex gap-3">
            <span className="w-7 shrink-0">{showMark && <HikuAvatar />}</span>
            <div className="min-w-0 flex-1 pt-0.5">
              <HikuBody message={message} props={props} isLast={isLast} />
            </div>
          </article>
        );
      })}
    </div>
  );
}
