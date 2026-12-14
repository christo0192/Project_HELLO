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
 *   - A region named by its heading. The heading takes focus when the card arrives (`focusOnMount`) and
 *     again when its state leaves pending; the state line is a status.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { Button, InlineNotice } from '../../design';
import { cx } from '../../design/cx';
import { HIKU_COPY } from '../../../lib/hiku/copy';
import { mmss } from '../../../lib/hiku/format';
import type { ConfirmCardData } from '../../../lib/hiku/cards';
import type { ActionOutcome } from '../../../lib/hiku/queries';
import type { HikuActionInfo, HikuActionState, HikuFact } from '../../../lib/hiku/types';

type ShownState = HikuActionState | 'closed';

export interface ConfirmCardProps {
  card: ConfirmCardData;
  /** What the page knows of this card's action (the chat read's pending card, decisions made here). */
  action: HikuActionInfo | null;
  onConfirm: () => Promise<ActionOutcome>;
  onDecline: () => Promise<ActionOutcome>;
  /** The countdown reached zero while pending: the page reads the chat once. */
  onExpired: () => void;
  focusOnMount?: boolean;
  /** Injected clock for tests. */
  now?: () => number;
}

function stateLine(state: ShownState, action: HikuActionInfo | null): string | null {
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
    case 'failed':
      return HIKU_COPY.cardFailed;
    default:
      return null;
  }
}

function Facts({ facts }: { facts: HikuFact[] }) {
  if (facts.length === 0) return null;
  return (
    <dl className="divide-y divide-line">
      {facts.map((fact, i) => (
        <div key={`${fact.label}-${i}`} className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-0.5 py-1.5 text-sm">
          <dt className="text-ink-secondary">{fact.label}</dt>
          <dd className="ml-auto text-right text-ink">{fact.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function ConfirmCard({ card, action, onConfirm, onDecline, onExpired, focusOnMount = false, now = Date.now }: ConfirmCardProps) {
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement | null>(null);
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

  useEffect(() => {
    if (focusOnMount) headingRef.current?.focus();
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
    else if (outcome.error === 'failed') setProblem({ text: HIKU_COPY.cardRequestFailed, tone: 'danger' });
  };

  const { title, facts, lines } = card.preview;
  const line = stateLine(state, action);

  return (
    <section
      role="region"
      aria-labelledby={headingId}
      data-hiku-card="confirm"
      className={cx('overflow-hidden rounded-card border', pending ? 'border-info/60' : 'border-line-strong')}
    >
      <header className={cx('border-b px-4 py-3', pending ? 'border-info/30 bg-info/[0.08]' : 'border-line bg-surface-secondary')}>
        <h3 id={headingId} ref={headingRef} tabIndex={-1} className="text-sm font-semibold text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-ink">
          {title ?? card.label}
        </h3>
        {pending && <p className="text-label text-ink-secondary">{HIKU_COPY.needsConfirmation}</p>}
      </header>

      <div className="space-y-2 px-4 py-3 text-sm text-ink">
        <Facts facts={facts} />
        {lines.map((text, i) => (
          <p key={i}>{text}</p>
        ))}
        {facts.length === 0 && lines.length === 0 && <p className="text-ink-secondary">{HIKU_COPY.cardNoDetails}</p>}
      </div>

      <footer className="space-y-2 border-t border-line bg-surface-secondary px-4 py-3">
        {pending && (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" size="sm" loading={busy === 'confirm'} disabled={busy !== null} onClick={() => void run('confirm')}>
              {card.label}
            </Button>
            <Button variant="secondary" size="sm" loading={busy === 'decline'} disabled={busy !== null} onClick={() => void run('decline')}>
              {HIKU_COPY.notYet}
            </Button>
            <span className="ml-auto text-label tabular-nums text-ink-secondary">{HIKU_COPY.expiresIn(mmss(left))}</span>
          </div>
        )}
        {/* Mounted while pending too (empty), so the new state is announced when it arrives. */}
        <p role="status" className={pending ? 'sr-only' : 'text-label text-ink-secondary'} data-hiku-card-state={state}>
          {pending ? '' : line}
        </p>
        {problem && (
          <InlineNotice tone={problem.tone} role="alert">
            {problem.text}
          </InlineNotice>
        )}
      </footer>
    </section>
  );
}
