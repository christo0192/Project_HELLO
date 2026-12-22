/**
 * The home view (R68, R70): Hiku the character large in the middle, then a staged entrance of the
 * heading, the one plain line, the composer, the Memory and My Hiku agents buttons, "Needs you today"
 * when it has items (`extra`), and the four starters. Hiku's own points gather around it (densest near
 * the body, thinning out, never behind text), drift, part for the pointer, are drawn in while the person
 * types and shoot out when they send. On a phone the composer is in view without scrolling (the character follows the
 * window's height).
 *
 *   - The character is a labelled button ("Say hi to Hiku"): each press plays a small surprise, never the
 *     same twice in a row. Everything else about it is decoration (aria-hidden).
 *   - It breathes, blinks and looks around; looks at the pointer, and at the starter the person points at
 *     or focuses; leans in and ripples while they type; goes to sleep after a minute without activity
 *     (any movement wakes it); is worried and still while Hiku cannot take messages.
 *   - Starters fill the composer (they send nothing by themselves) and lift when pointed at or focused.
 *   - Sending makes the character shrink into the new chat's waiting row (AskHikuPage starts a View
 *     Transition; `transitionName`).
 */
import { useEffect, useRef, useState, type ComponentProps, type CSSProperties, type ReactNode, type Ref } from 'react';
import { useQuery } from '@tanstack/react-query';
import { HIKU_COPY, HIKU_STARTERS } from '../../lib/hiku/copy';
import { MINE_KEYS, mineApi } from '../../lib/hiku/mine';
import { HIKU_LISTEN_MS, HIKU_SLEEP_MS, hikuMood, nextSurprise, type HikuSurprise } from '../../lib/hiku/character';
import { HikuCharacter } from './character/HikuCharacter';
import { Composer, type ComposerKind } from './Composer';

export interface HikuHomeProps {
  text: string;
  onText: (value: string) => void;
  kind: ComposerKind;
  onKind: (kind: ComposerKind) => void;
  onSend: (text: string) => void;
  sending: boolean;
  disabledReason: string | null;
  notice?: ReactNode;
  textareaRef: Ref<HTMLTextAreaElement>;
  /** Focus the composer after a starter filled it. */
  onStarter: (prefill: string, kind: ComposerKind) => void;
  /** M047 slice M mount point: the Memory and My Hiku agents buttons, under the composer. */
  extra?: ReactNode;
  /**
   * M047 slice M mount point: "Needs you today" (and the user's agents), under the buttons. Nothing moves
   * when it loads: the starters wait for it (at most ATTENTION_WAIT_MS) and both come in together; if it
   * is later, the starters take their place and it goes below them for this visit.
   */
  attention?: ReactNode;
  /** Whether "Needs you today" is switched on (the reads switch); null until the health read answers. */
  attentionOn?: boolean | null;
  /** Whether "Your agents" can show (the user agents switch); null until the health read answers. */
  agentsOn?: boolean | null;
  /** M047 slice M mount point: the composer's "@" menu. */
  mention?: ComponentProps<typeof Composer>['mention'];
  /** M047 pasted pictures: the composer's pictures (absent: text only). */
  pictures?: ComponentProps<typeof Composer>['pictures'];
}

/** The view-transition name the character shares with the new chat's waiting row. */
export const HIKU_CHARACTER_TRANSITION = 'hiku-character';

const stage = (n: number) => ({ '--stage': n }) as CSSProperties;

/** How long the starters wait for "Needs you today" before taking their place without it. */
export const ATTENTION_WAIT_MS = 2_000;

/**
 * Where the block under the buttons ("Needs you today" and "Your agents") goes, decided once per visit:
 * `above` the starters (both settled in time, or both are switched off), `below` them (later than
 * ATTENTION_WAIT_MS), or `pending` (neither shows yet). Each part is settled when it is off or its read
 * has answered (content, nothing, or an error).
 */
export function attentionSettled(
  attentionOn: boolean | null | undefined,
  agentsOn: boolean | null | undefined,
  attentionStatus: string,
  agentsStatus: string,
): boolean {
  if (attentionOn == null || agentsOn == null) return attentionOn === false && agentsOn === false;
  return (!attentionOn || attentionStatus !== 'pending') && (!agentsOn || agentsStatus !== 'pending');
}

function useAttentionPlace(attentionOn: boolean | null | undefined, agentsOn: boolean | null | undefined): { place: 'pending' | 'above' | 'below'; settled: boolean } {
  // Reads the two queries without fetching them (the block itself fetches).
  const attention = useQuery({ queryKey: MINE_KEYS.attention, queryFn: () => mineApi.attention(), enabled: false });
  const agents = useQuery({ queryKey: MINE_KEYS.agents, queryFn: () => mineApi.agents(), enabled: false });
  const off = attentionOn === false && agentsOn === false;
  const settled = attentionSettled(attentionOn, agentsOn, attention.status, agents.status);
  const [place, setPlace] = useState<'pending' | 'above' | 'below'>(off ? 'above' : 'pending');
  useEffect(() => {
    if (place !== 'pending') return undefined;
    if (settled) {
      setPlace('above');
      return undefined;
    }
    const timer = window.setTimeout(() => setPlace((held) => (held === 'pending' ? 'below' : held)), ATTENTION_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [place, settled]);
  return { place, settled };
}

export function HikuHome({ text, onText, kind, onKind, onSend, sending, disabledReason, notice, textareaRef, onStarter, extra, attention, attentionOn, agentsOn, mention, pictures }: HikuHomeProps) {
  const { place, settled } = useAttentionPlace(attention ? attentionOn : false, attention ? agentsOn : false);
  // A starter that fills the box is not typing (no listening for it).
  const fromStarter = useRef(false);
  const [sent, setSent] = useState(0);
  const [lookAt, setLookAt] = useState<HTMLElement | null>(null);
  const [surprise, setSurprise] = useState<{ kind: HikuSurprise; n: number } | null>(null);
  const [typedAt, setTypedAt] = useState<number | null>(null);
  const [activeAt, setActiveAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  const lastText = useRef(text);

  // Typing: listening. A starter filling the box is not typing.
  useEffect(() => {
    if (text !== lastText.current && !fromStarter.current) setTypedAt(Date.now());
    fromStarter.current = false;
    lastText.current = text;
  }, [text]);

  // Any activity wakes it (passive listeners; nothing is handled).
  useEffect(() => {
    let last = 0;
    const onActivity = (): void => {
      const t = Date.now();
      if (t - last < 1_000) return;
      last = t;
      setActiveAt(t);
    };
    const opts: AddEventListenerOptions = { passive: true };
    for (const name of ['pointermove', 'pointerdown', 'keydown', 'scroll', 'focusin'] as const) window.addEventListener(name, onActivity, opts);
    return () => {
      for (const name of ['pointermove', 'pointerdown', 'keydown', 'scroll', 'focusin'] as const) window.removeEventListener(name, onActivity);
    };
  }, []);

  // One timer for the next change of mood (listening ends, sleep begins).
  useEffect(() => {
    const t = Date.now();
    const due = [activeAt + HIKU_SLEEP_MS, ...(typedAt !== null ? [typedAt + HIKU_LISTEN_MS] : [])].filter((d) => d > t);
    if (!due.length) return undefined;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(...due) - t + 20);
    return () => window.clearTimeout(timer);
  }, [activeAt, typedAt, now]);

  const mood = hikuMood({ problem: Boolean(disabledReason), waiting: sending, moment: null, typedAt, activeAt, now: Math.max(now, activeAt, typedAt ?? 0) });

  const surpriseMe = () => setSurprise((held) => ({ kind: nextSurprise(held?.kind ?? null, Math.random()), n: (held?.n ?? 0) + 1 }));

  const startersList = (
    <ul className="mt-4 grid w-full grid-cols-1 gap-3 text-left md:grid-cols-2">
      {HIKU_STARTERS.map((starter, i) => (
        <li key={starter.title} className="hiku-stage" style={stage(4 + i)}>
          <button
            type="button"
            onClick={() => {
              fromStarter.current = true;
              onStarter(starter.prefill, starter.kind);
            }}
            onPointerEnter={(e) => setLookAt(e.currentTarget)}
            onPointerLeave={() => setLookAt(null)}
            onFocus={(e) => setLookAt(e.currentTarget)}
            onBlur={() => setLookAt(null)}
            disabled={Boolean(disabledReason)}
            className="hiku-starter h-full w-full rounded-card border border-line-strong bg-surface px-4 py-3 text-left hover:bg-surface-secondary focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2 disabled:cursor-not-allowed"
          >
            <span className="block text-sm font-semibold text-ink">{starter.title}</span>
            <span className="mt-0.5 block text-label leading-5 text-ink-secondary">{starter.hint}</span>
          </button>
        </li>
      ))}
    </ul>
  );

  return (
    <div className="relative isolate min-h-full">
      <div className="relative z-[1] mx-auto flex w-full max-w-[860px] flex-col items-center px-4 pb-10 pt-6 text-center sm:px-6 md:pt-10 [@media(max-height:620px)]:pt-3">
        <button
          type="button"
          onClick={surpriseMe}
          aria-label={HIKU_COPY.characterButton}
          className="hiku-char-button hiku-stage"
          style={stage(0)}
          data-hiku-character-button=""
        >
          <HikuCharacter
            mood={mood}
            surprise={surprise}
            lookAt={lookAt}
            sent={sent}
            transitionName={HIKU_CHARACTER_TRANSITION}
          />
        </button>
        {/* Above the character's glow (its canvas reaches a little below its box). */}
        <h1 className="hiku-stage relative z-[1] mt-3 text-title text-ink" style={stage(1)}>
          {HIKU_COPY.homeHeading}
        </h1>
        <p className="hiku-stage relative z-[1] mt-2 max-w-[720px] text-sm leading-6 text-ink-secondary" style={stage(2)}>
          {HIKU_COPY.homeIntro}
        </p>
        <div className="hiku-stage mt-6 w-full text-left" style={stage(3)}>
          {notice}
          <Composer
            value={text}
            onChange={onText}
            onSend={(value) => {
              // The points shoot out as the message leaves.
              setSent((n) => n + 1);
              onSend(value);
            }}
            placeholder={HIKU_COPY.homePlaceholder}
            disabledReason={disabledReason}
            sending={sending}
            kind={kind}
            onKind={onKind}
            textareaRef={textareaRef}
            rows={3}
            footer={false}
            mention={mention}
            pictures={pictures}
          />
          {extra}
        </div>
        {/* Mounted at once (it fetches), shown only once settled: its height never changes in view. */}
        {place !== 'below' && attention && (
          <div className="w-full" hidden={!settled || place === 'pending'} data-hiku-attention-place="above">
            {attention}
          </div>
        )}
        {place !== 'pending' && startersList}

        {/* Under the starters, so it comes in with them (nothing moves when they arrive). */}
        {place !== 'pending' && (
          <p className="hiku-stage mt-8 text-label text-ink-secondary" style={stage(8)}>
            {HIKU_COPY.footer}
          </p>
        )}
        {/* Late: below everything for this visit, so when it arrives nothing above it moves. */}
        {place === 'below' && attention && (
          <div className="w-full" hidden={!settled} data-hiku-attention-place="below">
            {attention}
          </div>
        )}
      </div>
    </div>
  );
}
