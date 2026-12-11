/**
 * AshbyWorkflowCard — a read-only Ashby screening pipeline/status card for an
 * Ashby-linked candidate.
 *
 * Where it renders: inside the NORMAL CandidateDetail Overview, and inside the
 * authenticated Ashby scoped-review Overview. Mission Control is unchanged and
 * remains the only surface with actions.
 *
 * What it is NOT:
 *   - not a control surface. There is no retry, cancel, resend, stage move, or
 *     any other button anywhere in this file — including on the error path,
 *     where a "Try again" button would be the only interactive element and
 *     would read like a workflow action.
 *   - not a second state model. Every label below maps a state the API already
 *     reports, which is in turn the raw 0029/0032 column value Mission Control
 *     reads. Unknown values fall through to their raw text with a neutral tone,
 *     never an invented label.
 *   - not a place PII, ids, or provider data can appear. The payload simply
 *     does not contain them (see `AshbyCandidateWorkflow`), and `errorCode` is
 *     re-validated here against the same sanitized-code shape before display.
 *
 * A candidate with no Ashby link renders NOTHING — not an error, not an empty
 * card. Same for an unauthorized/unknown read (404/403), which on this surface
 * can only mean the card is not applicable.
 *
 * Accessibility: the card is a labelled `section`; the async region is a
 * polite `role="status"` live region so the pipeline state is announced when it
 * arrives and when it changes; every state is conveyed by TEXT, with colour on
 * the badge as reinforcement only; the timestamp is a real `<time>` element.
 */

import { useEffect, useState } from 'react';
import { api, ApiError } from '../../api';
import type { AshbyCandidateWorkflow, AshbyCandidateWorkflowOperation } from '../../types';
import { cx, figureToneClass, StatusBadge } from '../design';
import { SurfaceCard } from '../design/candidate';
import { formatDateTime } from '../../lib/datetime';
import type { AshbyWorkflowRead } from './ashbyWorkflowRead';
import {
  ashbyIngestionTone,
  ashbyLifecycleTone,
  ashbyOperationStateTone,
  ashbyTerminalTone,
  sessionStatusLabel,
  sessionStatusTone,
} from './status';
import { humanizeEnum } from '../../lib/humanize';
import { ashbyErrorCodeLabel } from '../../lib/ashby-labels';
import { IntakeBadge, isIntakeType, PROFILE_OUTCOME_LABELS } from './ResumeReviewBadge';

/** Which scope the card reads through. Both resolve to the same projection. */
export type AshbyWorkflowSource =
  | { kind: 'candidate'; candidateId: string }
  | { kind: 'applicationLink'; applicationLinkId: string };

/** Mirrors the 0029 CHECK on `ashby_operations.error_code`. */
const SANITIZED_CODE_RE = /^[a-z0-9_.:-]{1,64}$/;

/* ── Truthful labels (raw value is the fallback) ────────────────────── */
/* Module-local on purpose: these are presentation for THIS card only. A
   second surface that needs the same wording should import the card, not
   re-render the vocabulary its own way. The tones are shared, in `status.ts`:
   a state keeps its family wherever it is printed. */

export function ashbyLifecycleLabel(lifecycle: string): string {
  switch (lifecycle) {
    case 'imported':
      return 'Imported from Ashby';
    case 'processing':
      return 'Processing';
    case 'ready':
      return 'Ready to screen';
    case 'completed':
      return 'Screening complete';
    case 'writeback_pending':
      return 'Writing results back to Ashby';
    case 'cancelled':
      return 'Cancelled';
    default:
      return humanizeEnum(lifecycle);
  }
}

export function ashbyTerminalStateLabel(terminalState: string): string {
  switch (terminalState) {
    case 'withdrawn':
      return 'Application withdrawn';
    case 'deleted':
      return 'Application deleted in Ashby';
    case 'manual_stage_cancel':
      return 'Cancelled by an administrator';
    default:
      return humanizeEnum(terminalState);
  }
}

export function ashbyIngestionLabel(state: string): string {
  switch (state) {
    case 'queued':
      return 'Queued';
    case 'fetching':
      return 'Fetching resume';
    case 'scanning':
      return 'Scanning resume';
    case 'extracting':
      return 'Extracting text';
    case 'structuring':
      return 'Structuring profile';
    case 'ready':
      return 'Ready';
    case 'failed_review':
      return 'Needs manual review';
    case 'cancelled':
      return 'Cancelled';
    default:
      return humanizeEnum(state);
  }
}

function ashbyOperationLabel(type: AshbyCandidateWorkflowOperation['type']): string {
  switch (type) {
    case 'invite_delivery':
      return 'Screening invite';
    case 'scorecard_write':
      return 'Ashby scorecard';
    default:
      return humanizeEnum(type);
  }
}

export function ashbyOperationStateLabel(state: string): string {
  switch (state) {
    case 'pending':
      return 'Pending';
    case 'running':
      return 'In progress';
    case 'succeeded':
      return 'Succeeded';
    case 'failed':
      return 'Failed';
    case 'blocked':
      return 'Blocked';
    case 'cancelled':
      return 'Cancelled';
    default:
      return humanizeEnum(state);
  }
}

/* ── Presentational card ────────────────────────────────────────────── */

const HEADING_ID = 'ashby-workflow-heading';

export interface AshbyWorkflowCardViewProps {
  workflow: AshbyCandidateWorkflow;
}

/** The rendered card for a known workflow. Pure — no fetching, no actions. */
export function AshbyWorkflowCardView({ workflow }: AshbyWorkflowCardViewProps) {
  const errorCodeOf = (op: AshbyCandidateWorkflowOperation): string | null =>
    op.errorCode && SANITIZED_CODE_RE.test(op.errorCode) ? op.errorCode : null;
  // M017. Both fields are absent on an older API, which keeps the card as it
  // was. The outcome is a code, so it passes the same shape check.
  const phoneParsing = workflow.intakeType === 'phone_parsing';
  const profileOutcome =
    workflow.profileOutcome && SANITIZED_CODE_RE.test(workflow.profileOutcome)
      ? workflow.profileOutcome
      : null;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={HEADING_ID} className="text-section text-ink">
          Ashby screening pipeline
        </h2>
        <StatusBadge tone={ashbyLifecycleTone(workflow.lifecycle)}>
          {ashbyLifecycleLabel(workflow.lifecycle)}
        </StatusBadge>
      </div>

      {workflow.terminalState && (
        <p className={cx('mt-2 text-sm', figureToneClass(ashbyTerminalTone()))}>
          {ashbyTerminalStateLabel(workflow.terminalState)}
        </p>
      )}

      <dl className="glass-sunken mt-3 space-y-2 p-3 text-sm">
        {isIntakeType(workflow.intakeType) && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <dt className="text-ink-secondary">Intake</dt>
            <dd>
              <IntakeBadge value={workflow.intakeType} />
            </dd>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <dt className="text-ink-secondary">Resume ingestion</dt>
          <dd>
            {phoneParsing ? (
              // The link's ingestion row never moves again: the harmless
              // `queued` row of an application with no resume ("Queued" would
              // read as stuck), or the `failed_review` of a resume that could
              // not be read and fell back to phone parsing.
              <span className="text-ink-tertiary">
                {workflow.ingestionState === 'failed_review'
                  ? 'Resume unreadable, switched to phone parsing'
                  : 'No resume (phone parsing)'}
              </span>
            ) : workflow.ingestionState ? (
              <StatusBadge tone={ashbyIngestionTone(workflow.ingestionState)}>
                {ashbyIngestionLabel(workflow.ingestionState)}
              </StatusBadge>
            ) : (
              <span className="text-ink-tertiary">Not started</span>
            )}
          </dd>
        </div>

        {profileOutcome && (
          <div className="flex flex-wrap items-start justify-between gap-2">
            <dt className="text-ink-secondary">Phone parsing check</dt>
            {/* In words; the exact code stays one hover away for support. */}
            <dd className="text-right text-ink" title={profileOutcome}>
              {humanizeEnum(profileOutcome, PROFILE_OUTCOME_LABELS)}
            </dd>
          </div>
        )}

        {workflow.operations.map((op) => {
          const code = errorCodeOf(op);
          return (
            <div key={op.type} className="flex flex-wrap items-start justify-between gap-2">
              <dt className="text-ink-secondary">{ashbyOperationLabel(op.type)}</dt>
              <dd className="text-right">
                <StatusBadge tone={ashbyOperationStateTone(op.state)}>
                  {ashbyOperationStateLabel(op.state)}
                </StatusBadge>
                {code && (
                  // In words; the exact code stays one hover away for support.
                  <p className="mt-1 text-xs text-ink-tertiary" title={code}>
                    {ashbyErrorCodeLabel(code)}
                  </p>
                )}
              </dd>
            </div>
          );
        })}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <dt className="text-ink-secondary">Screening session</dt>
          <dd>
            {workflow.sessionStatus ? (
              <StatusBadge tone={sessionStatusTone(workflow.sessionStatus)}>
                {sessionStatusLabel(workflow.sessionStatus)}
              </StatusBadge>
            ) : (
              <span className="text-ink-tertiary">Not started</span>
            )}
          </dd>
        </div>
      </dl>

      {workflow.updatedAt && (
        // Only rendered when there is a real timestamp: `<time datetime="">`
        // is invalid HTML and would announce as an empty machine-readable date.
        <p className="mt-3 text-xs text-ink-tertiary">
          Updated{' '}
          <time dateTime={workflow.updatedAt}>{formatDateTime(workflow.updatedAt)}</time>
        </p>
      )}
      <p className="mt-1 text-xs text-ink-tertiary">
        Read-only status. Screening actions live in Ashby Live Jobs.
      </p>
    </>
  );
}

/* ── Fetching container ─────────────────────────────────────────────── */

export interface AshbyWorkflowCardProps {
  source: AshbyWorkflowSource;
  /**
   * M045 S13: the read the candidate page already made of this same candidate's workflow. Given, the
   * card shows that read and makes no request of its own (the page and this card used to ask twice).
   */
  read?: AshbyWorkflowRead;
}

type LoadState =
  | { phase: 'loading' }
  | { phase: 'absent' }
  | { phase: 'ready'; workflow: AshbyCandidateWorkflow }
  | { phase: 'error'; message: string };

const ERROR_MESSAGE = 'Ashby screening status is unavailable right now.';

/** A failed read on this surface: 404/403 is "not applicable", anything else the sanitized message. */
function failedState(e: unknown): LoadState {
  const status = e instanceof ApiError ? e.status : undefined;
  return status === 404 || status === 403 ? { phase: 'absent' } : { phase: 'error', message: ERROR_MESSAGE };
}

/** A read made by the page, read exactly as the card reads its own. */
function stateOfRead(read: AshbyWorkflowRead): LoadState {
  if (read.phase === 'loading') return { phase: 'loading' };
  if (read.phase === 'answered') {
    return read.response.workflow ? { phase: 'ready', workflow: read.response.workflow } : { phase: 'absent' };
  }
  // An adapter without the read: the card's own call would throw a TypeError, which reads as an error.
  if (read.phase === 'unsupported') return { phase: 'error', message: ERROR_MESSAGE };
  return failedState(read.error);
}

export function AshbyWorkflowCard({ source, read }: AshbyWorkflowCardProps) {
  const key = source.kind === 'candidate' ? source.candidateId : source.applicationLinkId;
  const [ownState, setState] = useState<LoadState>({ phase: 'loading' });
  const handedRead = read !== undefined;

  useEffect(() => {
    // The page's read is shown instead (see `read`): no second request.
    if (handedRead) return;
    let cancelled = false;
    setState({ phase: 'loading' });
    // Started inside a promise so that even a SYNCHRONOUS throw from the API
    // layer degrades to this card's own sanitized error state. A status card
    // must never be able to take down the Overview it is embedded in.
    Promise.resolve()
      .then(() =>
        source.kind === 'candidate'
          ? api.getCandidateAshbyWorkflow(source.candidateId)
          : api.getAshbyScopedReviewWorkflow(source.applicationLinkId),
      )
      .then((r) => {
        if (cancelled) return;
        setState(r.workflow ? { phase: 'ready', workflow: r.workflow } : { phase: 'absent' });
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        // 404/403 on this surface means "not applicable", never an incident to
        // report next to the candidate's profile — and reporting it would also
        // be the only way to tell a missing candidate from an unowned one.
        // Anything else — including a non-ApiError thrown by the API layer —
        // is reported as the same sanitized, detail-free message.
        setState(failedState(e));
      });
    return () => {
      cancelled = true;
    };
    // `key` re-runs the effect when the scoped identifier changes; `source.kind`
    // is fixed per call site.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, source.kind, handedRead]);

  const state = read !== undefined ? stateOfRead(read) : ownState;

  // A non-Ashby candidate contributes nothing to the Overview at all.
  if (state.phase === 'absent') return null;

  return (
    <SurfaceCard className="p-4 sm:p-5">
      <section aria-labelledby={HEADING_ID} aria-busy={state.phase === 'loading'}>
        {/* ONE live region, mounted for every phase and never replaced. A
            region inserted at the moment its content arrives is announced
            inconsistently across screen readers; swapping the children of a
            region that already exists is what actually gets announced. */}
        <div role="status" aria-live="polite">
          {state.phase === 'ready' ? (
            <AshbyWorkflowCardView workflow={state.workflow} />
          ) : (
            <>
              <h2 id={HEADING_ID} className="text-section text-ink">
                Ashby screening pipeline
              </h2>
              <p className="mt-2 text-sm text-ink-tertiary">
                {state.phase === 'loading' ? 'Loading Ashby screening status…' : state.message}
              </p>
            </>
          )}
        </div>
      </section>
    </SurfaceCard>
  );
}
