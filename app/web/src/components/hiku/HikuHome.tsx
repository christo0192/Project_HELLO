/**
 * The home view (R68, R70): Hiku the character large in the middle, then a staged entrance of the
 * heading, the one plain line, the composer, the Memory and My Hiku agents buttons, "Needs you today"
 * when it has items (`extra`), and the four starters, over a very light field of points that moves away
 * from the pointer. On a phone the composer is in view without scrolling (the character follows the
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
import { HIKU_COPY, HIKU_STARTERS } from '../../lib/hiku/copy';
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
  /** M047 slice M mount point: the Memory and My Hiku agents buttons and "Needs you today", under the composer. */
  extra?: ReactNode;
  /** M047 slice M mount point: the composer's "@" menu. */
  mention?: ComponentProps<typeof Composer>['mention'];
}

/** The view-transition name the character shares with the new chat's waiting row. */
export const HIKU_CHARACTER_TRANSITION = 'hiku-character';

const stage = (n: number) => ({ '--stage': n }) as CSSProperties;

export function HikuHome({ text, onText, kind, onKind, onSend, sending, disabledReason, notice, textareaRef, onStarter, extra, mention }: HikuHomeProps) {
  const fieldRef = useRef<HTMLCanvasElement | null>(null);
  const [lookAt, setLookAt] = useState<HTMLElement | null>(null);
  const [surprise, setSurprise] = useState<{ kind: HikuSurprise; n: number } | null>(null);
  const [typedAt, setTypedAt] = useState<number | null>(null);
  const [activeAt, setActiveAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  const lastText = useRef(text);

  // Typing: listening. A starter filling the box is not typing.
  useEffect(() => {
    if (text !== lastText.current && text.length > lastText.current.length - 1) setTypedAt(Date.now());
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

  return (
    <div className="relative isolate min-h-full">
      <canvas ref={fieldRef} className="hiku-field" aria-hidden="true" data-hiku-field="" />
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
            size="clamp(96px, 22vh, 176px)"
            surprise={surprise}
            lookAt={lookAt}
            field={fieldRef}
            transitionName={HIKU_CHARACTER_TRANSITION}
          />
        </button>
        <h1 className="hiku-stage mt-3 text-title text-ink" style={stage(1)}>
          {HIKU_COPY.homeHeading}
        </h1>
        <p className="hiku-stage mt-2 max-w-[720px] text-sm leading-6 text-ink-secondary" style={stage(2)}>
          {HIKU_COPY.homeIntro}
        </p>
        <div className="hiku-stage mt-6 w-full text-left" style={stage(3)}>
          {notice}
          <Composer
            value={text}
            onChange={onText}
            onSend={onSend}
            placeholder={HIKU_COPY.homePlaceholder}
            disabledReason={disabledReason}
            sending={sending}
            kind={kind}
            onKind={onKind}
            textareaRef={textareaRef}
            rows={3}
            footer={false}
            mention={mention}
          />
          {extra}
        </div>
        <ul className="mt-4 grid w-full grid-cols-1 gap-3 text-left md:grid-cols-2">
          {HIKU_STARTERS.map((starter, i) => (
            <li key={starter.title} className="hiku-stage" style={stage(4 + i)}>
              <button
                type="button"
                onClick={() => onStarter(starter.prefill, starter.kind)}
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
        <p className="hiku-stage mt-8 text-label text-ink-secondary" style={stage(8)}>
          {HIKU_COPY.footer}
        </p>
      </div>
    </div>
  );
}
