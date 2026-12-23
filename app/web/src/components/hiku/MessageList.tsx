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
import { useMemo, useRef, type ReactNode } from 'react';
import { InlineNotice } from '../design';
import type { NoticeTone } from '../design';
import { cx } from '../design/cx';
import { HIKU_COPY, HIKU_PICTURES_ONLY_BODY, HIKU_UPLOAD_TEXT } from '../../lib/hiku/copy';
import type { HikuAttachmentCard } from '../../lib/hiku/types';
import { actionFor, messageKey } from '../../lib/hiku/cache';
import type { HikuCachedDetail, HikuCachedMessage } from '../../lib/hiku/cache';
import { confirmCardAnchor, parseCard, type ConfirmCardData } from '../../lib/hiku/cards';
import type { ActionOutcome } from '../../lib/hiku/queries';
import { HikuMark, type HikuMarkMood } from './Avatars';
import { MessagePictures } from './MessagePictures';
import { parsePicturesCard } from '../../lib/hiku/pictures';
import { HikuText } from './HikuText';
import { ReplyFeedback } from './ReplyFeedback';
import { AgentDraftCard } from './cards/AgentDraftCard';
import { ConfirmCard } from './cards/ConfirmCard';
import { DigestCard } from './cards/DigestCard';
import { EmailDraftCard } from './cards/EmailDraftCard';
import { ReportCard } from './cards/ReportCard';
import { TestCallCard } from './cards/TestCallCard';
import { ChoicesCard } from './cards/ChoicesCard';
import { answerOf, choicesStateOf, parseChoicesCard, type HikuChoicesAnswerPayload } from '../../lib/hiku/choices';
// M047 slice M mount point: the memory and agent proposal cards.
import { MineCardView } from './mine/MineCards';
import { parseMineCard } from '../../lib/hiku/mine';
import { parseTableReportCard } from '../../lib/hiku/table-report';
import { TableReportCard } from './cards/TableReportCard';
import { isDocumentCard } from '../../lib/hiku/document';
import { DocumentCardView } from './cards/DocumentCard';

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
  /** The working row (R70), drawn under the newest message, outside the log (it is hidden from screen readers). */
  after?: ReactNode;
  /**
   * R70: the mark beside Hiku's newest messages is alive (breathes, blinks; a spark when a reply lands,
   * one bloom after a confirmed action, worried and still after an error). False while the working row
   * is up: it is then the one live mark.
   */
  liveMark?: boolean;
  /** Calibration slice 1: send an answer to a choices card (rejects with the sentence to show). */
  onAnswerChoices?: (payload: HikuChoicesAnswerPayload, preview: string) => Promise<void>;
  /** False while a turn runs (a choices card cannot be answered then). */
  canAnswerChoices?: boolean;
}

/** Our own message's bubble (also drawn by the page while a new chat is being made). */
export function UserBubble({ text, failed = false }: { text: string | null; failed?: boolean }) {
  return (
    <div
      className={cx(
        'max-w-[85%] whitespace-pre-wrap rounded-card border bg-surface-secondary px-4 py-2.5 text-sm leading-6 text-ink [overflow-wrap:anywhere] md:max-w-[75%]',
        failed ? 'border-error' : 'border-line-strong',
      )}
    >
      {text}
    </div>
  );
}

function Neutral({ body }: { body: string | null }) {
  return (
    <InlineNotice tone="neutral" role="none">
      {body?.trim() || HIKU_COPY.unknownCard}
    </InlineNotice>
  );
}

/**
 * The notice after a JD upload (setup slice): a file mark, the file's name and its size, all from the
 * card, then the server's sentence as given. The name is user-chosen: text only; a long one is cut on
 * screen (the full name stays in the text a screen reader reads, and in its title).
 */
function AttachmentNotice({ card, body }: { card: HikuAttachmentCard; body: string | null }) {
  const size = card.truncated ? `${HIKU_UPLOAD_TEXT.chars(card.chars)} · ${HIKU_UPLOAD_TEXT.truncated}` : HIKU_UPLOAD_TEXT.chars(card.chars);
  return (
    <div data-hiku-card="attachment" className="space-y-1.5 rounded-control border border-line-strong bg-surface-secondary px-3.5 py-2.5 text-sm text-ink">
      <p className="flex min-w-0 items-center gap-2">
        <FileIcon />
        <span className="min-w-0 truncate font-medium" title={card.filename}>
          {card.filename}
        </span>
        <span className="shrink-0 text-label text-ink-secondary">{size}</span>
      </p>
      {body?.trim() && <p className="text-label text-ink-secondary">{body}</p>}
    </div>
  );
}

function FileIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0 text-ink-secondary" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5M9 13h6M9 17h4" />
    </svg>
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
  // M047 slice M mount point: a memory or agent proposal card (checked in full) draws itself.
  const mine = useMemo(() => parseMineCard(message.card), [message.card]);
  // Ready-made reports: the server's tables, checked in full, drawn as real tables.
  const tableReport = useMemo(() => parseTableReportCard(message.card), [message.card]);
  if (mine) return <MineCardView card={mine} />;
  if (tableReport) return <TableReportCard card={tableReport} />;
  if (isDocumentCard(message.card)) return <DocumentCardView card={message.card} body={message.body} />;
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
    case 'email_draft':
      return <EmailDraftCard card={parsed.card} />;
    case 'digest':
      return <DigestCard card={parsed.card} body={message.body} />;
    case 'attachment':
      return <AttachmentNotice card={parsed.card} body={message.body} />;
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
  const choices = parseChoicesCard(message.card);
  if (choices) return <TextWithChoices message={message} props={props} card={choices} body={body} />;
  return <HikuText text={body} className="text-sm leading-6 text-ink" />;
}

/** Calibration slice 1: a reply that ends with choices; their state comes from the messages after it. */
function TextWithChoices({ message, props, card, body }: { message: HikuCachedMessage; props: MessageListProps; card: NonNullable<ReturnType<typeof parseChoicesCard>>; body: string }) {
  const messages = props.detail.messages;
  const at = messages.findIndex((m) => messageKey(m) === messageKey(message));
  const after = at >= 0 ? messages.slice(at + 1) : [];
  const state = choicesStateOf(message.id, after);
  const answerMessage = state === 'answered' ? after.find((m) => m.author === 'user') : undefined;
  return (
    <>
      {body.trim() !== '' && <HikuText text={body} className="text-sm leading-6 text-ink" />}
      <ChoicesCard
        key={message.id}
        messageId={message.id}
        card={card}
        state={state}
        answer={answerMessage ? answerOf(answerMessage.card) : null}
        canSend={props.canAnswerChoices !== false && props.onAnswerChoices !== undefined}
        onAnswer={props.onAnswerChoices ?? (async () => undefined)}
      />
    </>
  );
}

/**
 * The live mark's mood for the newest run of Hiku messages, honestly:
 *   - worried after an error reply, or when a confirmation card in the run failed or has an unclear
 *     outcome;
 *   - idle when the newest message is a notice or the system's, or a card that expired or was superseded;
 *   - a bloom when a confirmed action in the run went through, a spark when a text or a normal card
 *     arrived while the chat was open; else idle.
 */
export function newestRunMood(detail: HikuCachedDetail, run: HikuCachedMessage[], arrived: boolean): HikuMarkMood {
  const last = run[run.length - 1];
  if (!last) return 'idle';
  if (last.kind === 'error') return 'worried';
  let executed = false;
  for (const m of run) {
    const parsed = m.kind === 'card' ? parseCard(m.card) : null;
    if (parsed?.kind !== 'confirm') continue;
    const state = actionFor(detail, parsed.card.id)?.state ?? parsed.card.state;
    if (state === 'failed' || state === 'unknown') return 'worried';
    if (state === 'executed') executed = true;
  }
  if (last.kind === 'notice' || last.author === 'system') return 'idle';
  if (last.kind === 'card') {
    const parsed = parseCard(last.card);
    if (parsed?.kind === 'confirm') {
      const state = actionFor(detail, parsed.card.id)?.state ?? parsed.card.state;
      if (state === 'expired' || state === 'superseded') return 'idle';
    }
  }
  if (!arrived) return 'idle';
  if (executed) return 'success';
  return last.kind === 'text' || last.kind === 'card' ? 'found' : 'idle';
}

export function MessageList(props: MessageListProps) {
  const { detail } = props;
  const messages = detail.messages;
  // What was here when the chat opened: only what arrives later comes in softly (the page keys this
  // list by chat, so another chat starts again).
  const initial = useRef<Set<string> | null>(null);
  if (initial.current === null) initial.current = new Set(messages.map(messageKey));
  const arrived = (m: HikuCachedMessage) => m.author !== 'user' && !initial.current!.has(messageKey(m));
  // The newest run of Hiku messages (when the newest message is Hiku's): its mark is the live one.
  let runStart = messages.length;
  while (runStart > 0 && messages[runStart - 1].author !== 'user') runStart -= 1;
  const run = messages.slice(runStart);
  const runMood = run.length ? newestRunMood(detail, run, run.some(arrived)) : 'idle';
  return (
    <div className="space-y-5">
      <div role="log" aria-live="polite" aria-relevant="additions" aria-label="Conversation with Hiku" className="space-y-5">
        {messages.map((message, i) => {
          const isLast = i === messages.length - 1;
          if (message.author === 'user') {
            const failed = message.local?.state === 'failed';
            const reason = message.local?.error && message.local.error !== props.blockText ? message.local.error : null;
            return (
              <article key={messageKey(message)} aria-label="You said" className="flex flex-col items-end gap-1.5">
                {/* M047 pasted pictures: a message of pictures only has no bubble; its pictures show under it. */}
                {!(parsePicturesCard(message.card).length > 0 && message.body === HIKU_PICTURES_ONLY_BODY) && <UserBubble text={message.body} failed={failed} />}
                <MessagePictures conversationId={detail.conversation.id} card={message.card} />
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
          const live = showMark && i === runStart && props.liveMark === true;
          return (
            <article key={messageKey(message)} aria-label="Hiku said" data-hiku-message-id={message.id} className="flex gap-3">
              <span className="w-7 shrink-0">
                {showMark && (live ? <HikuMark mood={runMood} animate={runMood !== 'worried'} live /> : <HikuMark />)}
              </span>
              <div className={cx('min-w-0 flex-1 pt-0.5', arrived(message) && 'hiku-reply-in')}>
                <HikuBody message={message} props={props} isLast={isLast} />
                <ReplyFeedback detail={detail} message={message} />
              </div>
            </article>
          );
        })}
      </div>
      {props.after}
    </div>
  );
}
