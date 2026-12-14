/**
 * The progress panel (F2, F3, design 8.2): the five setup steps in the state the server computed (`done`,
 * `not_started`, or `unknown`, which is drawn neutral and never as an error), then "What Hiku has done" with
 * IST times and the server's labels. The step names are the approved pictures' (F2). The step in hand is
 * the first not-started one (steps not known yet are skipped). `<nav aria-label="Setup progress">` with an
 * ordered list and `aria-current="step"` on the step in hand (design 8.3). Setup slice: the server's short
 * line under each step (`progress_detail`) and "Open in Agents" when the chat has an agent (`role_id`), both
 * only when the API sends them.
 */
import { useId } from 'react';
import { Link } from 'react-router-dom';
import { Skeleton, buttonClass } from '../design';
import { cx } from '../design/cx';
import { HIKU_COPY } from '../../lib/hiku/copy';
import { clampLabel, istTime } from '../../lib/hiku/format';
import type { HikuProgressKey, HikuProgressResponse, HikuProgressValue } from '../../lib/hiku/types';

/** F2's step names, in order. */
export const PROGRESS_STEPS: ReadonlyArray<readonly [HikuProgressKey, string]> = [
  ['role_and_jd', 'Role and JD'],
  ['questions', 'Questions'],
  ['scorecard', 'Scorecard'],
  ['test_call', 'Test call'],
  ['go_live', 'Go live in Ashby'],
];

type StepState = 'done' | 'current' | 'todo' | 'unknown';

/** The shown state of each step: the first not-started one is the step in hand. */
export function stepStates(progress: Record<HikuProgressKey, HikuProgressValue> | undefined): StepState[] {
  let currentTaken = false;
  return PROGRESS_STEPS.map(([key]) => {
    const value = progress?.[key] ?? 'unknown';
    if (value === 'done') return 'done';
    // Not known yet: drawn neutral; it does not hold back the step in hand.
    if (value === 'unknown') return 'unknown';
    if (!currentTaken) {
      currentTaken = true;
      return 'current';
    }
    return 'todo';
  });
}

function Check({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}

/** NEW: what a screen reader hears for each step's state. */
const STEP_STATE: Record<StepState, string> = { done: 'done', current: 'next', todo: 'not started', unknown: 'not known yet' };

export function ProgressPanel({ progress, loading }: { progress: HikuProgressResponse | null; loading: boolean }) {
  const logHeadingId = useId();
  const states = stepStates(progress?.progress);
  // Setup slice: the server's short line per step ("7 saved"), cleaned; absent on an older API.
  const details = Object.fromEntries(
    PROGRESS_STEPS.map(([key]) => {
      const raw = progress?.progress_detail?.[key];
      return [key, typeof raw === 'string' && raw.trim() ? clampLabel(raw) : null];
    }),
  ) as Record<HikuProgressKey, string | null>;
  const roleId = typeof progress?.role_id === 'string' && progress.role_id ? progress.role_id : null;
  return (
    <div className="space-y-6">
      <nav aria-label={HIKU_COPY.progressHeading}>
        <h2 className="text-section text-ink">{HIKU_COPY.progressHeading}</h2>
        <p className="mt-0.5 text-label text-ink-secondary">{HIKU_COPY.progressIntro}</p>
        {roleId && (
          <Link to="/roles" className={cx(buttonClass('secondary', 'sm'), 'mt-3')}>
            {HIKU_COPY.openInAgents}
          </Link>
        )}
        {loading && !progress ? (
          <div aria-busy="true" className="mt-4 space-y-4">
            {[0, 1, 2, 3, 4].map((i) => (
              <Skeleton key={i} height={36} />
            ))}
          </div>
        ) : (
          <ol className="mt-3 divide-y divide-line">
            {PROGRESS_STEPS.map(([key, label], i) => {
              const state = states[i];
              return (
              <li key={key} aria-current={state === 'current' ? 'step' : undefined} className="flex items-start gap-3 py-3">
                <span
                  aria-hidden="true"
                  className={cx(
                    'mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-label font-semibold',
                    state === 'done' && 'bg-success text-surface',
                    state === 'current' && 'bg-info text-surface',
                    state === 'todo' && 'border-2 border-ink text-ink',
                    state === 'unknown' && 'border-2 border-dashed border-ink-muted text-ink-secondary',
                  )}
                >
                  {state === 'done' ? <Check className="h-3.5 w-3.5" /> : i + 1}
                </span>
                <span className="min-w-0">
                  <span className="block text-sm font-semibold text-ink">
                    {label}
                    <span className="sr-only">, {STEP_STATE[state]}</span>
                  </span>
                  {details[key] && <span className="block text-label text-ink-secondary">{details[key]}</span>}
                </span>
              </li>
              );
            })}
          </ol>
        )}
      </nav>

      <section aria-labelledby={logHeadingId}>
        <h2 id={logHeadingId} className="text-section text-ink">
          {HIKU_COPY.actionLogHeading}
        </h2>
        {(progress?.actions ?? []).length > 0 && (
          <ul className="mt-2 space-y-1.5">
            {(progress?.actions ?? []).map((a) => (
              <li key={a.id} className="flex items-baseline justify-between gap-4 text-sm">
                <time dateTime={a.started_at} className="shrink-0 tabular-nums text-ink-secondary">
                  {istTime(a.started_at)}
                </time>
                <span className={cx('min-w-0 text-right', a.state === 'failed' || a.state === 'refused' ? 'text-error-text' : 'text-ink')}>
                  {clampLabel(a.label ?? a.tool)}
                </span>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-3 text-label text-ink-secondary">{HIKU_COPY.actionLogFooter}</p>
      </section>
    </div>
  );
}
