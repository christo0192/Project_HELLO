/**
 * One integrity observation on the Integrity tab (M044): what was measured, where it came from, what
 * Lexy did, the camera frames kept for it, a way to watch the moment, and the reviewer's decision.
 *
 * Words. Every sentence comes from `lib/r1-integrity.ts` and describes behaviour only. Nothing here
 * says that an observation, or a decision on it, changes a status or a score: neither does.
 *
 * Colour. Neutral throughout: ink, rules and the neutral tag. No red, and nothing that reads as a verdict.
 *
 * Frames. Loaded only on a press, one signed link each (9.2), held in memory for the minutes it lives and
 * dropped when it expires, when the frames are hidden, or when the card goes. A link is never printed,
 * logged or stored. The alt text names the moment, never the person.
 *
 * An observation the API marks `excluded` (during the briefing) is collapsed to its heading and its
 * reason, and opens on a press.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { api } from '../../api';
import { Button, InlineNotice, RetryButton, TextArea, cx } from '../design';
import { Tag } from '../design/Tag';
import { formatDateTime } from '../../lib/datetime';
import { formatIstTime } from '../../lib/ist-datetime';
import {
  INTEGRITY_DECISIONS,
  INTEGRITY_DECISION_LABELS,
  INTEGRITY_NOTE_MAX,
  fusedSamePersonNote,
  integrityCardNote,
  integrityClock,
  integrityExclusionText,
  integrityFlagSec,
  integrityFlagSentence,
  integrityInterventionLines,
  integrityLine,
  integrityOriginText,
  integrityPlaySec,
  integrityReviewErrorText,
  integrityReviewUncertain,
  integrityReviewerText,
  integrityRuleName,
  integrityStillNumbers,
} from '../../lib/r1-integrity';
import type { IntegrityDecision, IntegrityFlag, IntegrityReview } from '../../lib/r1-integrity';
import { phaseLabel } from '../../lib/r1-review';
import type { R1TurnPhase } from '../../lib/r1-types';

export interface IntegrityFlagCardProps {
  roundId: string;
  sessionId: string;
  flag: IntegrityFlag;
  /** The API's word on whether this reader may decide (9.1 `can_review`). */
  canReview: boolean;
  /** Why the moment cannot be played, or null when it can. */
  playBlocked: string | null;
  /** How long the attempt's recording is, in seconds, when known: a moment past it plays its last seconds. */
  recordingSec?: number | null;
  onPlay: (sessionId: string, sec: number, estimated: boolean) => void;
  onReviewSaved: (flagId: string, review: IntegrityReview) => void;
  /** Reads the observations again (a decision save whose outcome is unknown). */
  onRefresh?: () => void;
  /** Says something through the page's one polite live region. */
  announce: (text: string) => void;
  /** The heading level of the card's title: one under its attempt's. */
  headingLevel?: 3 | 4;
}

/** Where the observation sits: its place in the recording, else its India time. */
function momentText(flag: IntegrityFlag): { shown: string; spoken: string } {
  const sec = integrityFlagSec(flag);
  if (sec !== null) {
    const clock = integrityClock(sec, flag.offset_estimated);
    return { shown: clock, spoken: flag.offset_estimated ? `about ${clock.slice(1)}` : clock };
  }
  const time = formatIstTime(flag.started_at);
  return { shown: time, spoken: time };
}

/* ── Camera frames ────────────────────────────────────────────────── */

/**
 * The frames kept for a flag are a mask of up to three stills (`evidence_frames` is how many are set), so
 * they can be any of 1, 2 and 3. When the API lists which (R31 `evidence_frame_numbers`), exactly those
 * are asked for; otherwise (an older API) all three are. Either way a 404 is dropped quietly, and the ones
 * that exist are shown in order, numbered as shown. `failed`: a still whose link could not be made;
 * `broken`: one that did not load.
 */
interface Frame {
  n: number;
  url: string | null;
  state: 'ok' | 'broken' | 'failed';
}

type Stills =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'shown'; frames: Frame[] }
  | { status: 'expired' }
  | { status: 'failed'; message: string };

/** Where focus goes once the frames change by a press: the frames, or the one button left (S6). */
type StillsFocus = 'frames' | 'button' | null;

function Stills({ roundId, flag, moment }: { roundId: string; flag: IntegrityFlag; moment: string }) {
  const [stills, setStills] = useState<Stills>({ status: 'idle' });
  const [focusTo, setFocusTo] = useState<StillsFocus>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const runRef = useRef(0);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const count = flag.evidence_frames;
  const numbers = integrityStillNumbers(flag);

  const clearTimer = () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
  };
  useEffect(
    () => () => {
      runRef.current += 1;
      clearTimer();
    },
    [],
  );

  useEffect(() => {
    if (focusTo === null || stills.status === 'loading') return;
    const box = boxRef.current;
    const target = focusTo === 'frames' ? box?.querySelector<HTMLElement>('[data-integrity-frames]') : box?.querySelector<HTMLElement>('button');
    target?.focus({ preventScroll: true });
    setFocusTo(null);
  }, [focusTo, stills]);

  const show = useCallback(() => {
    const run = (runRef.current += 1);
    clearTimer();
    setStills({ status: 'loading' });
    void Promise.allSettled(numbers.map((n) => api.getR1IntegrityFrame(roundId, flag.flag_id, n))).then((results) => {
      if (runRef.current !== run) return;
      const found = results.flatMap((result, index) =>
        result.status === 'fulfilled' ? [{ n: numbers[index], url: result.value.url, life: result.value.expiresInSec }] : [],
      );
      // A failure other than 404 may be a still that exists: shown as one that could not be, but never
      // more of them than the stills that are kept and not found.
      const room = Math.max(0, count - found.length);
      const failed = results
        .map((result, index) => ({ result, n: numbers[index] }))
        .filter(({ result }) => result.status === 'rejected' && (result.reason as { status?: unknown } | null)?.status !== 404)
        .slice(0, room)
        .map(({ n }) => n);
      if (found.length === 0) {
        setStills({
          status: 'failed',
          message: failed.length === 0 ? 'These camera frames are no longer available.' : 'The camera frames could not be loaded.',
        });
        setFocusTo('button');
        return;
      }
      const frames: Frame[] = [
        ...found.map(({ n, url }) => ({ n, url, state: 'ok' as const })),
        ...failed.map((n) => ({ n, url: null, state: 'failed' as const })),
      ].sort((a, b) => a.n - b.n);
      setStills({ status: 'shown', frames });
      setFocusTo('frames');
      // The shortest link decides: past it a frame may no longer load, so all are dropped together.
      const life = Math.max(1, Math.min(...found.map((item) => item.life)));
      timerRef.current = setTimeout(() => {
        if (runRef.current !== run) return;
        // Focus that was on the frames moves to "Show them again"; focus elsewhere is left alone.
        if (boxRef.current?.contains(document.activeElement)) setFocusTo('button');
        setStills({ status: 'expired' });
      }, life * 1000);
    });
  }, [count, flag.flag_id, numbers, roundId]);

  const hide = () => {
    runRef.current += 1;
    clearTimer();
    setStills({ status: 'idle' });
    setFocusTo('button');
  };

  if (count === 0) return <p className="text-meta text-ink-tertiary">No camera frames were kept for this moment.</p>;

  const label = count === 1 ? 'Show the camera frame' : `Show ${count} camera frames`;
  return (
    <div ref={boxRef} className="space-y-2" data-integrity-stills={stills.status}>
      {stills.status === 'shown' ? (
        <>
          {/* Numbered as shown, so "1 of 2" is true of what is on screen. */}
          <ul data-integrity-frames="" tabIndex={-1} className="flex flex-wrap gap-2 outline-none" aria-label="Camera frames">
            {stills.frames.map((frame, index) => (
              <li key={frame.n}>
                {frame.url !== null && frame.state === 'ok' ? (
                  <img
                    src={frame.url}
                    alt={`Camera frame ${index + 1} of ${stills.frames.length} at ${moment}`}
                    referrerPolicy="no-referrer"
                    className="block max-h-44 w-auto rounded-control border border-line"
                    onError={() =>
                      setStills((current) =>
                        current.status === 'shown'
                          ? { ...current, frames: current.frames.map((item) => (item.n === frame.n ? { ...item, state: 'broken' as const } : item)) }
                          : current,
                      )
                    }
                  />
                ) : (
                  <p className="rounded-control border border-dashed border-line-strong px-3 py-2 text-meta text-ink-secondary">
                    {`Frame ${index + 1} of ${stills.frames.length} could not be shown.`}
                  </p>
                )}
              </li>
            ))}
          </ul>
          <Button size="sm" variant="ghost" onClick={hide}>
            Hide camera frames
          </Button>
        </>
      ) : stills.status === 'expired' ? (
        <InlineNotice tone="neutral" role="status" action={<RetryButton onRetry={show}>Show them again</RetryButton>}>
          The links to these camera frames have expired.
        </InlineNotice>
      ) : stills.status === 'failed' ? (
        <InlineNotice tone="warning" role="alert" action={<RetryButton onRetry={show} />}>
          {stills.message}
        </InlineNotice>
      ) : (
        <Button size="sm" loading={stills.status === 'loading'} onClick={show}>
          {label}
        </Button>
      )}
    </div>
  );
}

/* ── The decision ─────────────────────────────────────────────────── */

function Decision({
  roundId,
  flag,
  canReview,
  onSaved,
  onUncertain,
  announce,
}: {
  roundId: string;
  flag: IntegrityFlag;
  canReview: boolean;
  onSaved: (flagId: string, review: IntegrityReview) => void;
  /** A save whose outcome is unknown (a server error, no answer): the page reads the decisions again. */
  onUncertain: () => void;
  announce: (text: string) => void;
}) {
  const uid = useId().replace(/:/g, '');
  const latest = flag.review;
  const [decision, setDecision] = useState<IntegrityDecision | null>(latest?.decision ?? null);
  const [note, setNote] = useState(latest?.note ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  // The fieldset is disabled while a save is out, which drops focus from Save: it is put back on the
  // choice that was saved, or on Save after a failure (S6).
  const [focusAfter, setFocusAfter] = useState<'choice' | 'save' | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const noteId = `integrity-note-${uid}`;
  const countId = `${noteId}-count`;
  const reasonId = `${noteId}-reason`;

  const unchanged = latest !== null && decision === latest.decision && note === latest.note;

  useEffect(() => {
    if (focusAfter === null || saving) return;
    const form = formRef.current;
    const target =
      focusAfter === 'choice'
        ? form?.querySelector<HTMLElement>('input[type="radio"]:checked')
        : form?.querySelector<HTMLButtonElement>('button[type="submit"]:not(:disabled)');
    target?.focus({ preventScroll: true });
    setFocusAfter(null);
  }, [focusAfter, saving]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canReview || saving || decision === null || unchanged) return;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const review = await api.saveR1IntegrityReview(roundId, flag.flag_id, { decision, note: note.slice(0, INTEGRITY_NOTE_MAX) });
      onSaved(flag.flag_id, review);
      setDecision(review.decision);
      setNote(review.note);
      setSaved(true);
      setFocusAfter('choice');
      announce(`Decision saved: ${INTEGRITY_DECISION_LABELS[review.decision]}.`);
    } catch (failure) {
      setError(integrityReviewErrorText(failure));
      setFocusAfter('save');
      // Whether it was recorded is not known: the latest decision is read again rather than guessed.
      if (integrityReviewUncertain(failure)) onUncertain();
    } finally {
      setSaving(false);
    }
  }

  return (
    <form ref={formRef} onSubmit={(event) => void submit(event)} noValidate className="space-y-3 border-t border-line pt-3">
      <fieldset disabled={!canReview || saving} aria-describedby={canReview ? undefined : reasonId} className="space-y-2">
        <legend className="form-label">Your decision</legend>
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          {INTEGRITY_DECISIONS.map((value) => (
            <label key={value} className="inline-flex min-h-[28px] items-center gap-2 text-sm text-ink">
              <input
                type="radio"
                name={`integrity-decision-${uid}`}
                value={value}
                checked={decision === value}
                onChange={() => {
                  setDecision(value);
                  setSaved(false);
                  setError(null);
                }}
                className="h-4 w-4 accent-[var(--ink)]"
              />
              {INTEGRITY_DECISION_LABELS[value]}
            </label>
          ))}
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={noteId} className="form-label">
            Note (optional)
          </label>
          <TextArea
            id={noteId}
            value={note}
            maxLength={INTEGRITY_NOTE_MAX}
            aria-describedby={countId}
            onChange={(event) => {
              setNote(event.target.value.slice(0, INTEGRITY_NOTE_MAX));
              setSaved(false);
              setError(null);
            }}
            className="min-h-16"
          />
          <p id={countId} className="text-xs tabular-nums leading-5 text-ink-tertiary">
            {note.length} / {INTEGRITY_NOTE_MAX} characters
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" size="sm" variant="secondary" loading={saving} disabled={decision === null || unchanged}>
            Save decision
          </Button>
          {saved && <span className="text-meta text-ink-secondary">Saved.</span>}
        </div>
      </fieldset>
      {!canReview && (
        <p id={reasonId} className="text-meta text-ink-secondary">
          Only interviewers and admins can record a decision.
        </p>
      )}
      {error && (
        <InlineNotice tone="warning" role="alert">
          {error}
        </InlineNotice>
      )}
      <p className="text-meta text-ink-secondary" data-integrity-latest="">
        {latest
          ? `Latest decision: ${INTEGRITY_DECISION_LABELS[latest.decision]}, by ${integrityReviewerText(latest.reviewer_label)}, ${formatDateTime(latest.at)}.`
          : 'No decision yet.'}
      </p>
      {latest && latest.note && <p className="whitespace-pre-wrap text-meta text-ink-secondary">Note: {latest.note}</p>}
    </form>
  );
}

/* ── The card ─────────────────────────────────────────────────────── */

export function IntegrityFlagCard({
  roundId,
  sessionId,
  flag,
  canReview,
  playBlocked,
  recordingSec = null,
  onPlay,
  onReviewSaved,
  onRefresh,
  announce,
  headingLevel = 3,
}: IntegrityFlagCardProps) {
  const uid = useId().replace(/:/g, '');
  const headingId = `integrity-flag-${uid}`;
  const detailsId = `${headingId}-details`;
  const [open, setOpen] = useState(!flag.excluded);
  const moment = momentText(flag);
  const exclusion = integrityExclusionText(flag);
  const fused = fusedSamePersonNote(flag);
  const card = integrityCardNote(flag);
  const phase = phaseLabel(flag.phase as R1TurnPhase | null);
  const playSec = integrityPlaySec(flag, recordingSec);
  const flagSec = integrityFlagSec(flag);
  const pastEnd = flagSec !== null && recordingSec !== null && recordingSec > 0 && flagSec > recordingSec;
  const Heading = headingLevel === 4 ? 'h4' : 'h3';
  const spokenLines = flag.interventions.filter((item) => item.outcome === 'spoken');
  const line = spokenLines.length > 0 ? integrityLine(flag.rule_id) : null;

  return (
    <article
      aria-labelledby={headingId}
      data-integrity-flag={flag.flag_id}
      data-excluded={flag.excluded ? '' : undefined}
      className={cx('rounded-control border border-line px-4 py-3', flag.excluded && 'border-dashed')}
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <Heading id={headingId} className="text-sm font-semibold text-ink">
          {/* One text for assistive technology: "about 12:03," reads as a pause, never as a symbol. */}
          <span aria-hidden="true" className="font-mono tabular-nums">
            {moment.shown}
          </span>
          <span className="sr-only">{moment.spoken},</span>
          <span aria-hidden="true"> · </span>
          {integrityRuleName(flag.rule_id)}
        </Heading>
        {flag.calibrating && <Tag tone="neutral">Calibrating</Tag>}
        {fused && <Tag tone="neutral">{fused.short}</Tag>}
      </div>

      {exclusion && <p className="mt-1 text-meta text-ink-secondary">{exclusion}</p>}
      {flag.excluded && (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={detailsId}
          onClick={() => setOpen((value) => !value)}
          className="mt-1 text-meta text-ink underline underline-offset-2 focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ink)]"
        >
          {open ? 'Hide details' : 'Show details'}
        </button>
      )}

      <div id={detailsId} hidden={!open} className="mt-2 space-y-3">
        <div className="space-y-1">
          <p className="text-sm text-ink">{integrityFlagSentence(flag)}</p>
          {fused && <p className="text-sm text-ink-secondary">{fused.sentence}</p>}
          {card && <p className="text-sm text-ink-secondary">{card}</p>}
          <p className="text-meta text-ink-secondary">
            {integrityOriginText(flag)}
            {phase && ` Phase: ${phase}.`}
          </p>
        </div>

        {flag.rule_id !== 'candidate_unclear' && (
          <div className="space-y-1" data-integrity-lexy="">
            {flag.interventions.length === 0 ? (
              <p className="text-sm text-ink-secondary">Lexy did not speak about this.</p>
            ) : (
              <>
                {flag.interventions.map((intervention, index) => (
                  <ul key={index} className="space-y-0.5 text-sm text-ink-secondary">
                    {integrityInterventionLines(flag, intervention).map((text) => (
                      <li key={text}>{text}</li>
                    ))}
                  </ul>
                ))}
                {line && <p className="text-sm text-ink-secondary">Her line: “{line}”</p>}
              </>
            )}
          </div>
        )}

        <Stills roundId={roundId} flag={flag} moment={moment.spoken} />

        <div className="flex flex-wrap items-center gap-3">
          {playSec !== null && playBlocked === null ? (
            <>
              {/* The words on the button are its name (WCAG 2.5.3): "about", not a symbol read aloud. */}
              <Button size="sm" variant="secondary" onClick={() => onPlay(sessionId, playSec, flag.offset_estimated)}>
                Play from {flag.offset_estimated ? 'about ' : ''}
                {integrityClock(playSec, false)}
              </Button>
              {pastEnd && <p className="text-meta text-ink-tertiary">This moment is after the end of the recording, so Play starts at its last seconds.</p>}
            </>
          ) : (
            <p className="text-meta text-ink-tertiary">{playSec === null ? 'This moment is not placed on the recording.' : playBlocked}</p>
          )}
        </div>

        <Decision
          roundId={roundId}
          flag={flag}
          canReview={canReview}
          onSaved={onReviewSaved}
          onUncertain={onRefresh ?? (() => undefined)}
          announce={announce}
        />
      </div>
    </article>
  );
}
