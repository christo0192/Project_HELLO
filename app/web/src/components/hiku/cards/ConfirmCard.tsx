/**
 * The confirmation card (design section 4, F3; test-call wording design 2.3).
 *
 *   - Rendered ONLY from the server's `preview`; the primary button's label is the server's fixed
 *     `label` ("Go live", "Call me", "Pause calls"), the other is "Not yet". No model text appears here.
 *   - Confirm sends the card's `preview_hash` (design 4.3). 409 (already decided): the chat is read
 *     once for the true state. 410: the card shows it expired. A request that failed says so and can be
 *     pressed again (confirmation is single use on the server, so a repeat is safe).
 *   - While pending it counts down to `expires_at`; at expiry it shows expired and the chat is read once.
 *   - The go-live card carries the morning digest checkbox, UNCHECKED (ruling R2, Q7).
 *   - A region named by its heading; `focusOnMount` moves focus to the heading (a card that just arrived).
 */
import { useEffect, useId, useRef, useState } from 'react';
import { Button, InlineNotice } from '../../design';
import { cx } from '../../design/cx';
import { HIKU_COPY } from '../../../lib/hiku/copy';
import { mmss } from '../../../lib/hiku/format';
import type { ActionOutcome } from '../../../lib/hiku/queries';
import type { HikuActionInfo, HikuActionState, HikuConfirmCard as Card, HikuFact } from '../../../lib/hiku/types';

/** NEW: a confirm or decline request that did not go through. */
export const CARD_REQUEST_FAILED = 'That did not go through. Try again.';

export interface ConfirmCardProps {
  card: Card;
  action: HikuActionInfo | null;
  onConfirm: (digestOptIn: boolean | undefined) => Promise<ActionOutcome>;
  onDecline: () => Promise<ActionOutcome>;
  /** The countdown reached zero while pending. */
  onExpired: () => void;
  focusOnMount?: boolean;
  /** Injected clock for tests. */
  now?: () => number;
}

type ShownState = HikuActionState | 'closed';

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

/** Only well-formed {label, value} string pairs from the preview are shown. */
function validFacts(raw: unknown): HikuFact[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((f): f is HikuFact => Boolean(f) && typeof f.label === 'string' && typeof f.value === 'string');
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
  const digestId = useId();
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const [busy, setBusy] = useState<'confirm' | 'decline' | null>(null);
  const [requestFailed, setRequestFailed] = useState(false);
  const [localState, setLocalState] = useState<ShownState | null>(null);
  const [digest, setDigest] = useState(false);
  const expiresMs = Date.parse(action?.expires_at ?? card.expires_at);
  const [left, setLeft] = useState(() => expiresMs - now());

  // No known action: the chat's read named another card (or none) as pending, so this one is not waiting.
  const state: ShownState = action
    ? action.state !== 'pending'
      ? action.state
      : (localState ?? 'pending')
    : (localState ?? (expiresMs <= now() ? 'expired' : 'closed'));
  const pending = state === 'pending';
  const expiredFired = useRef(false);

  useEffect(() => {
    if (focusOnMount) headingRef.current?.focus();
  }, [focusOnMount]);

  useEffect(() => {
    if (!pending) return undefined;
    const tick = () => {
      const remaining = expiresMs - now();
      setLeft(remaining);
      if (remaining <= 0 && !expiredFired.current) {
        expiredFired.current = true;
        setLocalState('expired');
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
    setRequestFailed(false);
    const outcome = which === 'confirm' ? await onConfirm(card.preview.kind === 'go_live' ? digest : undefined) : await onDecline();
    setBusy(null);
    if (outcome.error === 'expired') setLocalState('expired');
    else if (outcome.error === 'failed') setRequestFailed(true);
  };

  const preview = card.preview ?? {};
  const isTestCall = preview.kind === 'test_call' && typeof preview.job === 'string' && typeof preview.stage === 'string';
  const textOr = (value: unknown, fallback: string) => (typeof value === 'string' && value.trim() ? value : fallback);
  const title = isTestCall
    ? HIKU_COPY.testCallTitle
    : preview.kind === 'go_live'
      ? textOr(preview.title, HIKU_COPY.goLiveTitle)
      : textOr((preview as { title?: unknown }).title, card.label);
  const facts = validFacts((preview as { facts?: unknown }).facts);
  const lines = Array.isArray((preview as { lines?: unknown }).lines)
    ? ((preview as { lines: unknown[] }).lines.filter((l) => typeof l === 'string') as string[])
    : [];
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
          {title}
        </h3>
        {pending && !isTestCall && <p className="text-label text-ink-secondary">{HIKU_COPY.needsConfirmation}</p>}
      </header>

      <div className="space-y-2 px-4 py-3 text-sm text-ink">
        {isTestCall ? (
          <>
            <p>
              This turns the mapping for {preview.job} on for up to 10 minutes so Christy can call you. Right now you are the only
              person in the {preview.stage} stage. I&apos;ll switch the mapping back off as soon as your call starts, or after 10
              minutes if it doesn&apos;t.
            </p>
            <p>
              What could still go wrong: if someone moves another candidate into {preview.stage} in the next few minutes, they could
              be called by this agent before you have approved it. I check every 5 seconds and switch the mapping off the moment I
              see anyone else, but a call that starts in between would go ahead.
            </p>
            <Facts facts={facts} />
          </>
        ) : (
          <>
            <Facts facts={facts} />
            {lines.map((text, i) => (
              <p key={i}>{text}</p>
            ))}
          </>
        )}
      </div>

      <footer className="space-y-2 border-t border-line bg-surface-secondary px-4 py-3">
        {pending ? (
          <>
            {preview.kind === 'go_live' && (
              <div className="flex items-start gap-2 text-label text-ink">
                <input
                  id={digestId}
                  type="checkbox"
                  checked={digest}
                  onChange={(e) => setDigest(e.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 accent-[rgb(var(--ink-rgb))] focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2"
                />
                <label htmlFor={digestId}>{HIKU_COPY.digestOptIn}</label>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="primary" size="sm" loading={busy === 'confirm'} disabled={busy !== null} onClick={() => void run('confirm')}>
                {card.label}
              </Button>
              <Button variant="secondary" size="sm" loading={busy === 'decline'} disabled={busy !== null} onClick={() => void run('decline')}>
                {HIKU_COPY.notYet}
              </Button>
              <span className="ml-auto text-label tabular-nums text-ink-secondary">{HIKU_COPY.expiresIn(mmss(left))}</span>
            </div>
            {requestFailed && (
              <InlineNotice tone="danger" role="alert">
                {CARD_REQUEST_FAILED}
              </InlineNotice>
            )}
          </>
        ) : (
          <p className="text-label text-ink-secondary" data-hiku-card-state={state}>
            {line}
          </p>
        )}
      </footer>
    </section>
  );
}
