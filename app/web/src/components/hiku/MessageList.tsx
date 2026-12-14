/**
 * The conversation (design 8.2, 8.3): a `role="log"` polite live region (additions only) of named
 * messages ("Hiku said", "You said").
 *
 *   - Hiku's prose goes through `HikuText` and nothing else (design 5.3).
 *   - Our own words are plain text, as typed.
 *   - Cards come from the server's card data (R33): agent, test call, confirmation, report, digest, and
 *     the verify notice whose words are the server's template.
 *   - Notices and errors are the server's fixed sentences, shown as they are.
 *   - A message the server did not take says "Not sent." with the reason and a retry that re-sends it
 *     under the SAME client id (stored once on the server).
 */
import { InlineNotice } from '../design';
import type { NoticeTone } from '../design';
import { cx } from '../design/cx';
import { HIKU_COPY } from '../../lib/hiku/copy';
import { actionFor } from '../../lib/hiku/cache';
import type { HikuCachedDetail, HikuCachedMessage } from '../../lib/hiku/cache';
import type { ActionOutcome } from '../../lib/hiku/queries';
import type { HikuCard, HikuConfirmCard } from '../../lib/hiku/types';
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
  onConfirm: (card: HikuConfirmCard, digestOptIn: boolean | undefined) => Promise<ActionOutcome>;
  onDecline: (card: HikuConfirmCard) => Promise<ActionOutcome>;
  onCardExpired: () => void;
  onPrefill: (text: string) => void;
  onRetrySend: (clientMessageId: string, text: string) => void;
  /** Re-send the last user message after an error reply (the error Notice's Retry). */
  onRetryLast: (() => void) | null;
}

/** A card whose fields are not what this page draws: shown as a neutral notice instead of failing. */
function UnknownCard({ body }: { body: string | null }) {
  return (
    <InlineNotice tone="neutral" role="none">
      {body?.trim() || HIKU_COPY.unknownCard}
    </InlineNotice>
  );
}

const isText = (v: unknown) => typeof v === 'string';

/** The least each card needs before it is drawn (the API's card bodies are not all settled yet). */
function drawable(card: HikuCard): boolean {
  const c = card as unknown as Record<string, unknown>;
  switch (card.type) {
    case 'confirm':
      return isText(c.pending_action_id) && isText(c.label) && isText(c.preview_hash) && isText(c.expires_at);
    case 'agent_draft':
      return isText(c.agent_name) && isText(c.subtitle) && Array.isArray(c.questions) && typeof c.question_count === 'number';
    case 'test_call':
      return isText(c.candidate_id) && isText(c.subtitle) && Array.isArray(c.metrics);
    case 'report':
      return isText(c.report_id) && isText(c.title) && Array.isArray(c.metrics);
    case 'digest':
      return isText(c.date_label) && Array.isArray(c.metrics);
    default:
      return false;
  }
}

function CardView({ card, body, props }: { card: HikuCard; body: string | null; props: MessageListProps }) {
  if (!drawable(card)) return <UnknownCard body={body} />;
  switch (card.type) {
    case 'confirm':
      return (
        <ConfirmCard
          card={card}
          action={actionFor(props.detail, card.pending_action_id)}
          onConfirm={(digest) => props.onConfirm(card, digest)}
          onDecline={() => props.onDecline(card)}
          onExpired={props.onCardExpired}
          focusOnMount={props.focusActionId === card.pending_action_id}
        />
      );
    case 'agent_draft':
      return <AgentDraftCard card={card} onPrefill={props.onPrefill} />;
    case 'test_call':
      return <TestCallCard card={card} onPrefill={props.onPrefill} />;
    case 'report':
      return <ReportCard card={card} />;
    case 'digest':
      return <DigestCard card={card} />;
    default:
      return <UnknownCard body={body} />;
  }
}

function HikuBody({ message, props, isLast }: { message: HikuCachedMessage; props: MessageListProps; isLast: boolean }) {
  const body = message.body ?? '';
  if (message.kind === 'card') return message.card ? <CardView card={message.card} body={message.body} props={props} /> : <UnknownCard body={message.body} />;
  if (message.kind === 'notice' || message.author === 'system') {
    const tone = message.card?.type === 'verify' ? (VERIFY_TONE[message.card.status] ?? 'neutral') : 'neutral';
    return (
      <InlineNotice tone={tone} role="none">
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
          return (
            <article key={message.client_message_id ?? message.id} aria-label="You said" className="flex flex-col items-end gap-1.5">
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
                    {HIKU_COPY.notSent} {message.local?.error}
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
          <article key={message.id} aria-label="Hiku said" className="flex gap-3">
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
