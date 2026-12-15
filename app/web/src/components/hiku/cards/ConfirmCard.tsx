/**
 * The confirmation card (design section 4, F3).
 *
 *   - Drawn ONLY from the server's card (lib/hiku/cards.ts checks it in full): the body from `preview`
 *     (`title`, `facts`, `lines`; with none of them, one neutral line), the primary button from the fixed
 *     `label` ("Go live", "Call me", "Pause calls"), the other is "Not yet". No model text appears here.
 *   - Confirm sends the card's `preview_hash`. 410: expired. 409 (already decided, hash mismatch): the
 *     chat is read again and shows the current card. 503 `audit_unavailable`: nothing was done, the card
 *     stays, the server's sentence is shown. No answer at all: "I couldn't reach the server…", then one
 *     read of the chat shows the truth.
 *   - The server's state decides. A pending card keeps its buttons even when the local countdown reaches
 *     zero (the page then reads the chat once); a click after the real expiry gets the server's 410.
 *   - `unknown` (the confirm slice: confirmed, no result yet, older than the tool's timeout) is neither a
 *     success nor a failure: a warning look with an icon and words (never colour alone), the server's
 *     sentence when it sent one, and no button (the server refuses a second attempt until the first
 *     settles). A later settle replaces it. `confirmed` (still running) keeps its in-progress line.
 *   - `already_done` (S8: the confirm found the thing already done, e.g. another admin put the job live
 *     between card and click; nothing ran) is neutral, not an error: "Already done." with the server's
 *     sentence, an icon, and no button. Only the confirm answer says so (the server stores it as failed).
 *   - The go-live previews are long: up to 13 facts and lines of ~290 characters. The lines come first,
 *     at body size, so the sentence saying who is called is read before the facts; a fact's value may
 *     wrap anywhere (ids), and on a phone a fact's label sits above its value.
 *   - Never press without the line in reach (review M1): the primary button is described by the lines
 *     block (`aria-describedby`), and when the card is taller than the visible chat area its decisive
 *     line (the first: who is called, what stops) is repeated directly above the buttons, so wherever
 *     the buttons come into view, that line is right above them. The page scrolls a newly arrived or
 *     reopened pending card so its START is in view (AskHikuPage.tsx); the heading then takes focus
 *     without scrolling.
 *   - Cards that STOP calls (`STOP_FIRST_TOOLS`) put the buttons right under the heading and the first
 *     decisive line, with the rest under "What this does": an emergency stop must be one look away. Every
 *     other card, an unknown tool included, keeps reading first (lines, facts, then the buttons).
 *   - A 500 `hiku_error` on a confirm does not say nothing was done (it may have run); its alert goes
 *     once the card is no longer pending.
 *   - A region named by its heading. The heading takes focus when the card arrives (`focusOnMount`) and
 *     again when its state leaves pending; the state line is a status.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Button, InlineNotice } from '../../design';
import { cx } from '../../design/cx';
import { HIKU_ALREADY_DONE_TEXT, HIKU_COPY, HIKU_HALT_ESCALATE_LINE } from '../../../lib/hiku/copy';
import { mmss } from '../../../lib/hiku/format';
import { confirmCardAnchor, type ConfirmCardData } from '../../../lib/hiku/cards';
import type { ActionOutcome } from '../../../lib/hiku/queries';
import type { HikuActionInfo, HikuActionState, HikuFact } from '../../../lib/hiku/types';

type ShownState = HikuActionState | 'closed';

/**
 * The tools whose card STOPS calls: the buttons come first, under the heading and the decisive line, so a
 * stop is never a long scroll away on a phone. A card that STARTS calls (`ashby.enable_mapping`,
 * `dialler.resume`, `ashby.map_ai_interview`) keeps reading first, and so does any tool not listed here
 * (the careful layout is the default).
 */
export const STOP_FIRST_TOOLS: ReadonlySet<string> = new Set(['dialler.pause_all', 'ashby.pause_mapping']);

/** How many of a stop card's lines lead (shown above its buttons): the first, or the escalation line and the next. */
export function leadLineCount(lines: readonly string[]): number {
  return lines[0] === HIKU_HALT_ESCALATE_LINE && lines.length > 1 ? 2 : Math.min(1, lines.length);
}

export interface ConfirmCardProps {
  card: ConfirmCardData;
  /** What the page knows of this card's action (the chat read's pending card, decisions made here). */
  action: HikuActionInfo | null;
  onConfirm: () => Promise<ActionOutcome>;
  onDecline: () => Promise<ActionOutcome>;
  /** The countdown reached zero while pending: the page reads the chat once. */
  onExpired: () => void;
  focusOnMount?: boolean;
  /** Carry the card's anchor id (only the first card of an action does, so ids stay unique). */
  anchor?: boolean;
  /** Injected clock for tests. */
  now?: () => number;
}

function stateLine(state: ShownState, action: HikuActionInfo | null, code: string | null): string | null {
  switch (state) {
    case 'closed':
      return HIKU_COPY.cardClosed;
    case 'confirmed':
      return HIKU_COPY.cardConfirmed;
    case 'executed':
      return HIKU_COPY.cardExecuted;
    case 'declined':
      return action?.decided_by === 'new_message' ? HIKU_COPY.cardDeclinedByMessage : HIKU_COPY.cardDeclined;
    case 'expired':
      return HIKU_COPY.cardExpired;
    case 'superseded':
      return HIKU_COPY.cardSuperseded;
    case 'unknown':
      return action?.message?.trim() || HIKU_COPY.cardUnknown;
    case 'already_done': {
      const sentence = action?.message?.trim() || (code ? HIKU_ALREADY_DONE_TEXT[code] : '') || '';
      return sentence ? `${HIKU_COPY.alreadyDone} ${sentence}` : HIKU_COPY.alreadyDone;
    }
    case 'failed':
      return HIKU_COPY.cardFailed;
    default:
      return null;
  }
}

/** A clock with a question: "not known yet" (decorative; the words say it). */
function UnknownIcon() {
  return (
    <svg viewBox="0 0 24 24" className="mt-0.5 h-4 w-4 shrink-0 text-warning-text" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M9.6 9.3a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2.2-2.4 3.6" />
      <path d="M12 17h.01" />
    </svg>
  );
}

/** A tick in a circle: "already done" (decorative; the words say it). */
function DoneIcon() {
  return (
    <svg viewBox="0 0 24 24" className="mt-0.5 h-4 w-4 shrink-0 text-ink-secondary" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="m8.5 12.5 2.5 2.5 4.5-5" />
    </svg>
  );
}

function Facts({ facts }: { facts: HikuFact[] }) {
  if (facts.length === 0) return null;
  return (
    <dl className="divide-y divide-line">
      {facts.map((fact, i) => (
        <div key={`${fact.label}-${i}`} className="grid gap-x-6 gap-y-0.5 py-1.5 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <dt className="text-label text-ink-secondary">{fact.label}</dt>
          <dd className="min-w-0 text-sm text-ink [overflow-wrap:anywhere]">{fact.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * Whether the card is taller than the chat area it scrolls in (`[data-hiku-scroller]`, else the window):
 * then the decisive line is repeated above the buttons. Measured again as either changes size.
 */
function useTallerThanView(ref: RefObject<HTMLElement | null>, enabled: boolean): boolean {
  const [tall, setTall] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!enabled || !el) return undefined;
    const box = el.closest<HTMLElement>('[data-hiku-scroller]');
    const measure = () => {
      const room = box ? box.clientHeight : window.innerHeight;
      setTall(room > 0 && el.getBoundingClientRect().height > room);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (box) observer.observe(box);
    return () => observer.disconnect();
  }, [ref, enabled]);
  return enabled && tall;
}

export function ConfirmCard({ card, action, onConfirm, onDecline, onExpired, focusOnMount = false, anchor = true, now = Date.now }: ConfirmCardProps) {
  const headingId = useId();
  const linesId = useId();
  const moreId = useId();
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const [busy, setBusy] = useState<'confirm' | 'decline' | null>(null);
  const [problem, setProblem] = useState<{ text: string; tone: 'danger' | 'warning' } | null>(null);
  const expiresMs = Date.parse(action?.expires_at ?? card.expires_at);
  const [left, setLeft] = useState(() => expiresMs - now());

  // The server's word: the page's knowledge of the action, else the card's own state; neither means the
  // chat no longer names this card as pending.
  const state: ShownState = action?.state ?? card.state ?? 'closed';
  const pending = state === 'pending';
  const expiredAsked = useRef(false);
  const wasPending = useRef(pending);

  // The page has already brought the card's start into view: focus must not scroll it away again.
  useEffect(() => {
    if (focusOnMount) headingRef.current?.focus({ preventScroll: true });
  }, [focusOnMount]);

  // Leaving pending (a decision, an expiry, a re-read): focus the heading so the new state is found.
  useEffect(() => {
    if (wasPending.current && !pending) headingRef.current?.focus();
    wasPending.current = pending;
  }, [pending]);

  useEffect(() => {
    if (!pending) return undefined;
    const tick = () => {
      const remaining = expiresMs - now();
      setLeft(remaining);
      if (remaining <= 0 && !expiredAsked.current) {
        expiredAsked.current = true;
        onExpired();
      }
    };
    tick();
    const timer = setInterval(tick, 1_000);
    return () => clearInterval(timer);
  }, [pending, expiresMs, now, onExpired]);

  const run = async (which: 'confirm' | 'decline') => {
    if (busy || !pending) return;
    setBusy(which);
    setProblem(null);
    const outcome = which === 'confirm' ? await onConfirm() : await onDecline();
    setBusy(null);
    if (outcome.ok) return;
    if (outcome.error === 'unreachable') setProblem({ text: HIKU_COPY.cardUnreachable, tone: 'warning' });
    else if (outcome.error === 'audit_unavailable') setProblem({ text: outcome.message ?? HIKU_COPY.cardRequestFailed, tone: 'warning' });
    else if (outcome.error === 'hiku_error') setProblem({ text: which === 'confirm' ? HIKU_COPY.cardHikuErrorConfirm : HIKU_COPY.cardHikuError, tone: 'danger' });
    else if (outcome.error === 'failed') setProblem({ text: HIKU_COPY.cardRequestFailed, tone: 'danger' });
  };

  const { title, facts, lines } = card.preview;
  const line = stateLine(state, action, card.code);
  const unknown = state === 'unknown';
  const done = state === 'already_done';
  const stopFirst = STOP_FIRST_TOOLS.has(card.tool);
  // A stop card's decisive line already sits right above its buttons: no repeat.
  const tall = useTallerThanView(sectionRef, pending && lines.length > 0 && !stopFirst);
  const lead = stopFirst ? lines.slice(0, leadLineCount(lines)) : lines;
  const more = stopFirst ? lines.slice(lead.length) : [];
  const describedBy = [lead.length > 0 ? linesId : null, more.length > 0 ? moreId : null].filter(Boolean).join(' ') || undefined;

  const actions = pending ? (
    // The repeat and the buttons share one box with no gap between them: the line's box ends where
    // the buttons begin, so no scroll position shows the buttons whole without some of the line.
    <div data-hiku-card-actions="">
      {tall && (
        // A repeat for the eye (the button's description already carries the lines): aria-hidden.
        <p aria-hidden="true" data-hiku-card-repeat="" className="pb-2 text-sm font-medium leading-6 text-ink [overflow-wrap:anywhere]">
          {lines[0]}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          size="sm"
          loading={busy === 'confirm'}
          disabled={busy !== null}
          aria-describedby={describedBy}
          onClick={() => void run('confirm')}
        >
          {card.label}
        </Button>
        <Button variant="secondary" size="sm" loading={busy === 'decline'} disabled={busy !== null} onClick={() => void run('decline')}>
          {HIKU_COPY.notYet}
        </Button>
        <span className="ml-auto text-label tabular-nums text-ink-secondary">{HIKU_COPY.expiresIn(mmss(left))}</span>
      </div>
    </div>
  ) : null;
  const problemNotice =
    problem && pending ? (
      <InlineNotice tone={problem.tone} role="alert">
        {problem.text}
      </InlineNotice>
    ) : null;

  return (
    <section
      ref={sectionRef}
      role="region"
      id={anchor ? confirmCardAnchor(card.id) : undefined}
      aria-labelledby={headingId}
      data-hiku-card="confirm"
      data-hiku-card-state={state}
      data-hiku-card-layout={stopFirst ? 'stop-first' : 'reading-first'}
      className={cx('overflow-hidden rounded-card border', pending ? 'border-info/60' : unknown ? 'border-warning' : 'border-line-strong')}
    >
      <header
        className={cx(
          'border-b px-4 py-3',
          pending ? 'border-info/30 bg-info/[0.08]' : unknown ? 'border-warning bg-warning-soft' : 'border-line bg-surface-secondary',
        )}
      >
        <h3 id={headingId} ref={headingRef} tabIndex={-1} className="text-sm font-semibold text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-ink">
          {title ?? card.label}
        </h3>
        {pending && <p className="text-label text-ink-secondary">{HIKU_COPY.needsConfirmation}</p>}
      </header>

      <div className="space-y-3 px-4 py-3">
        {/* On a stop card the decisive lines and the buttons touch (no gap): wherever the buttons are whole in
            view, some of those lines are too. */}
        <div data-hiku-card-lead="">
          {lead.length > 0 && (
            <div
              id={linesId}
              data-hiku-card-lines=""
              className={cx('space-y-2 text-sm leading-6 text-ink [overflow-wrap:anywhere]', stopFirst && pending && 'pb-3')}
            >
              {lead.map((text, i) => (
                <p key={i}>{text}</p>
              ))}
            </div>
          )}
          {stopFirst && actions}
        </div>
        {stopFirst && problemNotice}
        {stopFirst && (more.length > 0 || facts.length > 0) && (
          <div className="space-y-3 border-t border-line pt-3">
            <h4 className="text-label font-medium text-ink-secondary">{HIKU_COPY.whatThisDoes}</h4>
            {more.length > 0 && (
              <div id={moreId} data-hiku-card-more-lines="" className="space-y-2 text-sm leading-6 text-ink [overflow-wrap:anywhere]">
                {more.map((text, i) => (
                  <p key={i}>{text}</p>
                ))}
              </div>
            )}
            <Facts facts={facts} />
          </div>
        )}
        {!stopFirst && <Facts facts={facts} />}
        {facts.length === 0 && lines.length === 0 && <p className="text-sm text-ink-secondary">{HIKU_COPY.cardNoDetails}</p>}
      </div>

      {/* On a pending stop card the buttons are up top: the footer holds only the (empty) status line. */}
      <footer className={stopFirst && pending ? 'sr-only' : 'space-y-2 border-t border-line bg-surface-secondary px-4 py-3'}>
        {!stopFirst && actions}
        {/* Mounted while pending too (empty), so the new state is announced when it arrives. */}
        <p
          role="status"
          className={pending ? 'sr-only' : cx('text-label', unknown || done ? 'flex items-start gap-2 font-medium text-ink' : 'text-ink-secondary')}
          data-hiku-card-line={state}
        >
          {unknown && <UnknownIcon />}
          {done && <DoneIcon />}
          {pending ? '' : line}
        </p>
        {!stopFirst && problemNotice}
      </footer>
    </section>
  );
}
