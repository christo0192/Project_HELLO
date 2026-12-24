/**
 * The Priority assistant (M059): a small pop-up chat on the Candidates page. The person types a request; the
 * assistant reads every TA-pending candidate they may see, sorts them into High, Medium and Low for that request,
 * and saves three buckets on their account. It changes nothing else.
 *
 * - One floating button at the bottom-right corner, never a row of controls on the page. Drawn only when
 *   `GET /api/ta-pending-agent` answers `enabled: true`; a 404, a 403 or any failure draws nothing.
 * - The button is a terracotta pill with a slowly breathing glow, a spark and the pending count, which pops
 *   when the number changes (owner request, 2026-12-23). The motion lives in index.css (`assistant-*`), on
 *   opacity and transform only, and stops under reduced motion. The pill's box never moves: only its face lifts.
 * - One request at a time. A run is read every 2 s, only while the panel is open, the run is active and the
 *   page is visible. A run already going (another tab, a reload) is picked up from `running_run_id`.
 * - Everything the model or the person wrote (request, title, names, reasons, notes) is a plain text node.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { api } from '../../api';
import { useAuthUserId } from '../../lib/auth';
import { refreshBuckets } from '../../lib/buckets';
import type { TaPendingAgentRun, TaPendingAgentStatus } from '../../lib/ta-pending-agent-types';
import { Button } from '../design/Button';
import { Field, TextArea } from '../design/Field';
import { InlineNotice } from '../design/Notice';
import { cx } from '../design/cx';
import {
  ACTIVE,
  ASSISTANT_INTRO,
  BAND_WORDS,
  BANDS,
  COUNTER_FROM,
  KEEP_EXCHANGES,
  POLL_MS,
  REQUEST_MAX,
  REQUEST_MIN,
  assistantExamples,
  filtersLine,
  progressWords,
  runErrorWords,
  startErrorWords,
} from './priority-assistant-words';

interface Exchange {
  runId: string;
  /** What the person asked; null until the run's first read when it was picked up from elsewhere. */
  request: string | null;
  run: TaPendingAgentRun | null;
  /** Said instead of the run (the run is gone from the server). */
  failure: string | null;
}

function isActive(ex: Exchange): boolean {
  return ex.failure === null && (ex.run === null || ACTIVE.has(ex.run.status));
}

export interface PriorityAssistantProps {
  /** Opens one of the person's buckets the way the Candidates page does. */
  onOpenBucket: (bucketId: string) => void;
}

export function PriorityAssistant({ onOpenBucket }: PriorityAssistantProps) {
  const owner = useAuthUserId();
  const [status, setStatus] = useState<TaPendingAgentStatus | null>(null);
  const [open, setOpen] = useState(false);
  const [exchanges, setExchanges] = useState<Exchange[]>([]);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState !== 'hidden');
  const launcherRef = useRef<HTMLButtonElement>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const mounted = useRef(true);
  const read = useRef(false);
  // The count pops when the number changes, never on first paint: the last number shown, and a counter that
  // remounts the chip (so its one-shot animation plays again) each time the number moves.
  const pending = status?.pending ?? null;
  const [shownPending, setShownPending] = useState<number | null>(null);
  const [popTick, setPopTick] = useState(0);
  if (pending !== null && pending !== shownPending) {
    setShownPending(pending);
    if (shownPending !== null) setPopTick((tick) => tick + 1);
  }
  const rawId = useId().replace(/:/g, '-');
  const panelId = `priority-assistant-${rawId}`;
  const examplesId = `${panelId}-examples`;
  const countId = `${panelId}-count`;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const attach = useCallback((runId: string, request: string | null) => {
    setExchanges((held) =>
      held.some((e) => e.runId === runId)
        ? held
        : [...held, { runId, request, run: null, failure: null }].slice(-KEEP_EXCHANGES),
    );
  }, []);

  const readStatus = useCallback(async () => {
    try {
      const answer = await Promise.resolve().then(() => api.getTaPendingAgent());
      if (!mounted.current) return;
      if (answer?.enabled !== true) {
        setStatus(null);
        return;
      }
      setStatus({
        enabled: true,
        pending: Math.max(0, Number(answer.pending) || 0),
        running_run_id: typeof answer.running_run_id === 'string' ? answer.running_run_id : null,
        accent: answer.accent === 'audio' || answer.accent === 'transcript' ? answer.accent : 'off',
      });
      if (typeof answer.running_run_id === 'string' && answer.running_run_id !== '') attach(answer.running_run_id, null);
    } catch (error) {
      if (!mounted.current) return;
      // Not on this API, or not for this person: nothing is drawn. A blip keeps what was held.
      const code = (error as { status?: unknown } | null)?.status;
      const off = typeof code !== 'number' || code === 404 || code === 403;
      setStatus((held) => (off || !read.current ? null : held));
    }
  }, [attach]);

  // Read on load, and again each time the panel opens (a run started in another tab is picked up).
  useEffect(() => {
    if (!open && read.current) return;
    void readStatus().finally(() => {
      read.current = true;
    });
  }, [open, readStatus]);

  useEffect(() => {
    const onVisibility = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const active = exchanges.find(isActive) ?? null;
  const activeId = active?.runId ?? null;

  // Read the active run every 2 s, only while the panel is open and the page is visible.
  useEffect(() => {
    if (!open || !visible || activeId === null) return undefined;
    let live = true;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const run = await Promise.resolve().then(() => api.getTaPendingAgentRun(activeId));
        if (!live) return;
        setExchanges((held) =>
          held.map((e) => (e.runId === activeId ? { ...e, run, request: e.request ?? (typeof run.request === 'string' ? run.request : null) } : e)),
        );
        if (ACTIVE.has(run.status)) {
          timer = window.setTimeout(() => void tick(), POLL_MS);
          return;
        }
        if (run.status === 'done') {
          void refreshBuckets(owner);
          void readStatus();
        }
      } catch (error) {
        if (!live) return;
        if ((error as { status?: unknown } | null)?.status === 404) {
          // The run is gone (kept 30 minutes, or the server restarted). It may have finished and saved its buckets.
          void refreshBuckets(owner);
          void readStatus();
          setExchanges((held) => held.map((e) => (e.runId === activeId ? { ...e, failure: runErrorWords('gone') } : e)));
          return;
        }
        timer = window.setTimeout(() => void tick(), POLL_MS);
      }
    };
    void tick();
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [open, visible, activeId, owner, readStatus]);

  useEffect(() => {
    if (open) boxRef.current?.focus();
  }, [open]);

  const close = useCallback(() => {
    setOpen(false);
    launcherRef.current?.focus();
  }, []);

  const text = draft.trim();
  const canSend = !sending && activeId === null && text.length >= REQUEST_MIN && text.length <= REQUEST_MAX;

  const send = async () => {
    if (!canSend) return;
    setSending(true);
    setNotice(null);
    try {
      const answer = await Promise.resolve().then(() => api.startTaPendingAgentRun(text));
      if (!mounted.current) return;
      if (typeof answer?.run_id !== 'string') throw new Error('invalid_answer');
      attach(answer.run_id, text);
      setDraft('');
    } catch (error) {
      if (!mounted.current) return;
      const { code, message, body } = (error ?? {}) as { code?: unknown; message?: unknown; body?: unknown };
      if (code === 'run_in_progress' || message === 'run_in_progress') {
        const runId = (body as { run_id?: unknown } | null)?.run_id;
        if (typeof runId === 'string' && runId !== '') attach(runId, null);
        else void readStatus();
        setNotice('You already have a sort running. It is shown above.');
      } else {
        setNotice(startErrorWords(error));
      }
    } finally {
      if (mounted.current) setSending(false);
    }
  };

  const cancel = async () => {
    if (activeId === null || cancelling) return;
    setCancelling(true);
    try {
      await Promise.resolve().then(() => api.cancelTaPendingAgentRun(activeId));
    } catch {
      /* the next read says what happened */
    } finally {
      if (mounted.current) setCancelling(false);
    }
  };

  const onBoxKey = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void send();
  };

  const onPanelKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    close();
  };

  const fillExample = (example: string) => {
    setDraft(example);
    boxRef.current?.focus();
  };

  // What a screen reader is told when the newest sort ends (its progress line, the other live region, has gone).
  const last = exchanges.length > 0 ? exchanges[exchanges.length - 1] : undefined;
  const announcement = !last
    ? ''
    : last.failure !== null
      ? last.failure
      : last.run?.status === 'failed'
        ? runErrorWords(last.run.error)
        : last.run?.status === 'done' && last.run.result
          ? `Sort finished. ${last.run.result.buckets.map((b) => `${b.band} ${b.count}`).join(', ')}.`
          : '';

  if (!status) return null;
  // The accent example joins only when the server listens to the call (named as the list it replaces, so the
  // examples markup below is untouched).
  const ASSISTANT_EXAMPLES = assistantExamples(status.accent);

  return (
    <>
      {/* Room under the page's last line, drawn only while the launcher is: the document is what scrolls (the
          sheet grows with the page), so at the bottom the list's last row and its pagination scroll clear of the
          launcher. 4rem = its 2.25rem height, its 1rem offset and a 0.75rem gap; the page's own bottom padding
          adds to it, and covers the glow and the 2px lift. */}
      <div aria-hidden="true" data-assistant-room="" className="h-16 shrink-0" />
      {/* One lasting polite region: the outcome of a sort is announced when its progress line goes away. */}
      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
      <div className="fixed bottom-4 right-4 z-40">
        {/* The box is the click target and keeps still; the face inside it lifts on hover. Focus is the app's
            own 2px ink outline, drawn on the box above every layer, so no glow can cover it. The transparent
            border is the edge forced colours paint. */}
        <button
          ref={launcherRef}
          type="button"
          aria-label="Priority assistant: sort TA-pending candidates"
          aria-describedby={countId}
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={() => (open ? close() : setOpen(true))}
          className="assistant-launcher inline-flex h-9 select-none items-center whitespace-nowrap rounded-full border border-transparent text-sm font-medium text-surface"
        >
          <span className="assistant-launcher__body relative isolate inline-flex h-full items-center gap-2 rounded-full pl-3 pr-1.5">
            {/* Behind the fill: the breathing glow, and the stronger glow hover and focus fade in. */}
            <span aria-hidden="true" className="assistant-launcher__glow absolute inset-0 -z-20 rounded-full" />
            <span aria-hidden="true" className="assistant-launcher__lift absolute inset-0 -z-20 rounded-full" />
            {/* The fill: the deepened terracotta, where white is 5.5:1. */}
            <span aria-hidden="true" className="assistant-launcher__fill absolute inset-0 -z-10 rounded-full bg-info-text" />
            <SparkIcon className="h-4 w-4 shrink-0" />
            <span>Priority assistant</span>
            <span
              key={popTick}
              id={countId}
              className={cx(
                'assistant-launcher__count rounded-full bg-surface px-2 py-0.5 text-meta font-medium text-info-text',
                popTick > 0 && 'assistant-launcher__count--pop',
              )}
            >
              {status.pending} pending
            </span>
          </span>
        </button>
      </div>

      {open && (
        <div
          id={panelId}
          role="dialog"
          aria-label="Priority assistant"
          onKeyDown={onPanelKey}
          className={cx(
            'glass-modal fixed inset-x-0 bottom-0 z-40 flex flex-col',
            'max-h-[min(35rem,calc(100dvh/var(--app-zoom,1)_-_1rem))]',
            // Above the launcher (4rem up), so on a short window the panel's top, with Close, stays on screen.
            'sm:inset-x-auto sm:bottom-16 sm:right-4 sm:w-[23.75rem] sm:max-h-[min(35rem,calc(100dvh/var(--app-zoom,1)_-_5rem))]',
          )}
        >
          <div className="flex items-center justify-between gap-3 border-b border-[var(--rule-2)] px-4 py-2.5">
            <h2 className="text-sm font-semibold text-ink">Priority assistant</h2>
            <Button variant="ghost" size="sm" onClick={close}>
              Close
            </Button>
          </div>

          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 py-3">
            <p className="text-sm text-ink-secondary">{ASSISTANT_INTRO}</p>
            {exchanges.map((ex) => (
              <ExchangeView
                key={ex.runId}
                exchange={ex}
                active={ex.runId === activeId}
                cancelling={cancelling}
                onCancel={() => void cancel()}
                onOpenBucket={onOpenBucket}
              />
            ))}
          </div>

          <div className="space-y-2 border-t border-[var(--rule-2)] px-4 py-3">
            {/* Only on the empty state: once a request is in, the conversation takes this room (a short window
                squeezed it to about 130px with the examples left under it). */}
            {exchanges.length === 0 && (
              <div role="group" aria-labelledby={examplesId} className="flex flex-wrap items-center gap-1.5">
                <span id={examplesId} className="text-meta text-ink-tertiary">
                  Examples
                </span>
                {ASSISTANT_EXAMPLES.map((example) => (
                  <button
                    key={example}
                    type="button"
                    onClick={() => fillExample(example)}
                    className="rounded-chip border border-[var(--rule-2)] bg-surface px-2 py-0.5 text-left text-label text-ink-secondary hover:bg-surface-secondary hover:text-ink"
                  >
                    {example}
                  </button>
                ))}
              </div>
            )}
            <Field
              label="Your request"
              hint={draft.length >= COUNTER_FROM ? `${draft.length} of 1,000 characters` : 'Enter sends. Shift and Enter starts a new line.'}
            >
              {({ id, describedBy }) => (
                <TextArea
                  ref={boxRef}
                  id={id}
                  aria-describedby={describedBy}
                  rows={3}
                  maxLength={REQUEST_MAX}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={onBoxKey}
                  className="!min-h-[4.5rem]"
                />
              )}
            </Field>
            {notice && (
              <InlineNotice tone="warning" role="alert">
                {notice}
              </InlineNotice>
            )}
            <div className="flex justify-end">
              <Button variant="primary" size="sm" onClick={() => void send()} disabled={!canSend} loading={sending}>
                Send
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/** A small spark: one four-point star and a smaller one. Decorative; the button has its own name. */
function SparkIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
      <path d="M10 2.5c.4 3.9 2.6 6.1 6.5 6.5-3.9.4-6.1 2.6-6.5 6.5-.4-3.9-2.6-6.1-6.5-6.5 3.9-.4 6.1-2.6 6.5-6.5z" />
      <path d="M18 13.5c.25 2.1 1.4 3.25 3.5 3.5-2.1.25-3.25 1.4-3.5 3.5-.25-2.1-1.4-3.25-3.5-3.5 2.1-.25 3.25-1.4 3.5-3.5z" />
    </svg>
  );
}

function ExchangeView({
  exchange,
  active,
  cancelling,
  onCancel,
  onOpenBucket,
}: {
  exchange: Exchange;
  active: boolean;
  cancelling: boolean;
  onCancel: () => void;
  onOpenBucket: (bucketId: string) => void;
}) {
  const { run, request, failure } = exchange;
  const looked = filtersLine(run);
  return (
    <div className="space-y-2">
      {request !== null && (
        <p className="ml-8 whitespace-pre-wrap rounded-control bg-surface-secondary px-3 py-2 text-sm text-ink [overflow-wrap:anywhere]">
          <span className="sr-only">You asked: </span>
          {request}
        </p>
      )}
      {failure !== null || run?.status === 'failed' ? (
        <InlineNotice tone="warning">{failure ?? runErrorWords(run?.error)}</InlineNotice>
      ) : active ? (
        <Progress run={run} looked={looked} cancelling={cancelling} onCancel={onCancel} />
      ) : run?.status === 'done' ? (
        <Answer run={run} looked={looked} onOpenBucket={onOpenBucket} />
      ) : null}
    </div>
  );
}

function Progress({
  run,
  looked,
  cancelling,
  onCancel,
}: {
  run: TaPendingAgentRun | null;
  looked: string | null;
  cancelling: boolean;
  onCancel: () => void;
}) {
  const total = run && run.total > 0 ? run.total : 0;
  const done = run ? Math.min(Math.max(0, run.done), total) : 0;
  const pct = total > 0 ? Math.round((done / total) * 100) : run?.status === 'saving' ? 100 : 0;
  return (
    <div className="mr-4 space-y-2 rounded-control border border-[var(--rule-2)] px-3 py-2">
      <p aria-live="polite" className="text-sm text-ink">
        {progressWords(run)}
      </p>
      <div
        role="progressbar"
        aria-label="Sort progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        className="h-1.5 overflow-hidden rounded-full bg-surface-secondary"
      >
        <div className="h-full bg-[var(--ink)]" style={{ width: `${pct}%` }} />
      </div>
      {looked && <p className="text-meta text-ink-tertiary [overflow-wrap:anywhere]">{looked}</p>}
      <div className="flex justify-end">
        <Button variant="secondary" size="sm" onClick={onCancel} loading={cancelling} disabled={cancelling}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function leftOutLines(left: { no_transcript?: number; model_failed?: number; over_cap?: number; no_accent_result?: number } | undefined): string[] {
  const n = (v: unknown) => Math.max(0, Number(v) || 0);
  const lines: string[] = [];
  const noTranscript = n(left?.no_transcript);
  const failed = n(left?.model_failed);
  const overCap = n(left?.over_cap);
  const noAccent = n(left?.no_accent_result);
  if (noTranscript > 0) lines.push(`${noTranscript} had no transcript`);
  if (failed > 0) lines.push(`${failed} could not be read`);
  if (overCap > 0) lines.push(`${overCap} ${overCap === 1 ? 'was' : 'were'} over the 150 limit`);
  if (noAccent > 0) lines.push(`${noAccent} had no accent result yet`);
  return lines;
}

function Answer({
  run,
  looked,
  onOpenBucket,
}: {
  run: TaPendingAgentRun;
  looked: string | null;
  onOpenBucket: (bucketId: string) => void;
}) {
  const result = run.result;
  const rows = Array.isArray(result?.rows) ? result.rows : [];
  const buckets = Array.isArray(result?.buckets) ? result.buckets : [];
  const note = typeof result?.note === 'string' && result.note !== '' ? result.note : null;
  const overrode = Math.max(0, Number(result?.overrode_ai) || 0);
  const left = leftOutLines(result?.left_out);
  return (
    <div className="mr-4 space-y-2 rounded-control border border-[var(--rule-2)] px-3 py-2 text-sm text-ink">
      {run.title && <p className="font-medium [overflow-wrap:anywhere]">{run.title}</p>}
      {looked && <p className="text-meta text-ink-tertiary [overflow-wrap:anywhere]">{looked}</p>}
      {note !== null ? (
        <p className="[overflow-wrap:anywhere]">{note}</p>
      ) : (
        <>
          <ul aria-label="Buckets made" className="flex flex-wrap gap-x-3 gap-y-1">
            {BANDS.map((band) => {
              const bucket = buckets.find((b) => b?.band === band);
              const count = Math.max(0, Number(bucket?.count) || 0);
              const id = bucket && typeof bucket.bucket_id === 'string' && bucket.bucket_id !== '' ? bucket.bucket_id : null;
              return (
                <li key={band}>
                  {id !== null && count > 0 ? (
                    <button
                      type="button"
                      className="textlink text-sm text-ink"
                      title={bucket?.name}
                      onClick={() => onOpenBucket(id)}
                    >
                      {BAND_WORDS[band]} {count}
                      <span className="sr-only"> candidates, open the bucket</span>
                    </button>
                  ) : (
                    <span className="text-ink-secondary">
                      {BAND_WORDS[band]} {count}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
          {overrode > 0 && <p className="text-ink-secondary">Disagreed with the AI recommendation on {overrode}</p>}
          {left.length > 0 && (
            <ul aria-label="Left out" className="text-meta text-ink-secondary">
              {left.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
        </>
      )}
      {run.accent_lens && run.accent_note && (
        <InlineNotice tone="info" role="none">
          {run.accent_note}
        </InlineNotice>
      )}
      {rows.length > 0 && (
        <details>
          <summary className="cursor-pointer text-sm text-ink-secondary hover:text-ink">Why</summary>
          <div className="mt-2 space-y-2">
            {BANDS.map((band) => {
              const inBand = rows.filter((r) => r?.band === band);
              if (inBand.length === 0) return null;
              return (
                <section key={band} aria-label={BAND_WORDS[band]}>
                  <h3 className="text-meta font-medium text-ink-secondary">{BAND_WORDS[band]}</h3>
                  <ul className="mt-1 space-y-1">
                    {inBand.map((row) => (
                      <li key={row.candidate_id} className="text-sm text-ink [overflow-wrap:anywhere]">
                        <span className="font-medium">{row.name}</span>
                        {`: ${row.reason}`}
                        {row.overrode_ai && (
                          <span className="ml-1.5 inline-block rounded-chip border border-[var(--rule-2)] px-1 text-meta text-ink-tertiary">
                            disagrees with AI
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              );
            })}
          </div>
        </details>
      )}
    </div>
  );
}
