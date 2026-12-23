/**
 * HIKU Session Detail — the read-only record of one screening (Lane 3).
 *
 * Uses the existing `GET /api/screening/:id` contract
 * (`SessionDetail = { session, transcript, assessment }`):
 *
 *   - Scorecard: rendered from the returned `assessment` via <Scorecard>,
 *     which handles both generations (legacy dimensions and role-scorecard
 *     v2). It comes first: the verdict is what a recruiter opened this for.
 *   - Transcript: speaker turns only — the API contract has no timestamps,
 *     so none are fabricated.
 *   - Recording: authorized short-lived player/download via
 *     `GET /api/recordings/:id/download` — fetched ONLY on an explicit click,
 *     refreshed on expiry, errors handled inline. The signed URL appears in
 *     the DOM only as the media href while active and is never logged.
 *
 * NAMING. The page is named by what it is (whose screening, for which role),
 * never by its id. The session payload carries only `candidate_id` and
 * `role_id`, so the page also reads the candidate (for the name) and the
 * role (for the title). Both reads are enrichment: if either fails, the page
 * still renders, named from what it does know. The session id stays one
 * hover away in the details list, shortened, for support.
 *
 * There is deliberately NO composer here: this is a review view, not a
 * live-screening console.
 *
 * An R1 session is not shown here. Its home is the review page, so the address
 * redirects to the recording of that attempt, and nothing of this page is drawn
 * on the way. The read behind this page is for admins and interviewers, so a viewer stops at
 * its error, as they always have; the candidate page links them straight there.
 *
 * CACHE (M045 S14, lib/query/sessions.ts). The three reads go through the browser data cache. A revisit
 * whose session, candidate and role are all held paints the page at once, already named, and reads again
 * behind it (each read only once it is older than its fresh window); otherwise the page loads as before.
 * A failed read shows the error and Retry, as before.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { QueryKey } from '@tanstack/react-query';
import { Link, Navigate, useParams } from 'react-router-dom';
import { api, ApiError } from '../api';
import type { CandidateDetail, Role, Session, SessionDetail } from '../types';
import { FRESH } from '../lib/query/keys';
import type { QueryPrefix } from '../lib/query/keys';
import { forgetAnswer, heldAnswer, readAgain, readOnVisit } from '../lib/query/r1';
import { useAppQueryClient, useQueryPrefix } from '../lib/query/scope';
import type { AppQueryClient } from '../lib/query/scope';
import { sessionKeys } from '../lib/query/sessions';
import {
  buttonClass,
  EmptyPanel,
  ErrorPanel,
  GlassPanel,
  LoadingPanel,
  PageHeader,
  ScrollArea,
  SectionHeader,
  StatusBadge,
} from '../components/design';
import { RecordingCard, TranscriptList } from '../components/talent';
import {
  formatDurationSec,
  sessionStatusLabel,
  sessionStatusTone,
} from '../components/talent';
import { unknownLengthWords } from '../components/talent/sessionLegs';
import { Scorecard } from '../components/Scorecard';
import { BackIcon } from '../components/session/BackIcon';
import { formatSessionWhen } from '../components/session/format';
import { plainErrorText } from '../lib/api-error-copy';
import { shortId } from '../lib/humanize';
import { r1SessionHref } from '../lib/r1-review';
import { sessionModeLabel } from '../lib/session-mode';

/** What the page knows about the session beyond its own payload. */
interface SessionContext {
  candidateName: string | null;
  roleTitle: string | null;
  /**
   * M013 S02: this session's recorded roll-up, from the candidate read (the
   * session payload does not carry it). null = unknown.
   */
  recordedSeconds: number | null;
  recordedCalls: number | null;
  /** Calls with audio of unknown length, left out of `recordedSeconds`. */
  recordedUnknownCalls: number | null;
  /**
   * M013 S02: the SAME connected facts as the candidate header, from the same
   * roll-up: true when every answered call's end is known exactly, false when
   * any call's end was not observed or was only detected by our reconciler
   * (approximate), null when unknown (no answered call, or the read failed).
   */
  connectedComplete: boolean | null;
  /** Connected seconds (>= 0), only when `connectedComplete` is true. */
  connectedSeconds: number | null;
  /**
   * WHY connected time is not known, from the SAME roll-up (never from SQL
   * `duration_unobserved_legs`, which is computed only when a session first
   * completes): calls whose end nobody observed, calls whose end only our
   * reconciler detected (approximate), calls still in progress.
   */
  connectedUnobservedCalls: number;
  connectedDetectedCalls: number;
  connectedOpenCalls: number;
}

function nonBlank(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** The candidate read, through the cache (the Candidate page's own key and answer). */
function readCandidate(cache: AppQueryClient, prefix: QueryPrefix, candidateId: string): Promise<CandidateDetail> {
  return readOnVisit(cache, sessionKeys.candidate(prefix, candidateId), () => api.getCandidate(candidateId), FRESH.candidate);
}

/**
 * A read this person may not make (401, 403) or of something that is gone (404). Read from the error's
 * `status`, as the R1 review page does.
 */
function refusedOrGone(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 401 || status === 403 || status === 404;
}

/**
 * Forget what a revisit would paint for this session (its transcript and scorecard), and any refused
 * read's own answer, so a session that was erased, or that this person may no longer see, is never
 * painted from memory again. Outside the provider nothing is held, so nothing is forgotten.
 */
function forgetSession(cache: AppQueryClient, sessionKey: QueryKey, refusedKeys: readonly QueryKey[] = []): void {
  forgetAnswer(cache, sessionKey);
  for (const key of refusedKeys) forgetAnswer(cache, key);
}

/**
 * Read the candidate's name and the role's title. Never rejects: each read
 * is settled on its own, and a failure only means the page names itself
 * from less. (`Promise.resolve().then` so a synchronous throw is caught too.)
 * A refused or missing candidate or role forgets the held session and that read's held answer.
 */
async function readContext(session: Session, cache: AppQueryClient, prefix: QueryPrefix, sessionKey: QueryKey): Promise<SessionContext> {
  const candidateKey = session.candidate_id ? sessionKeys.candidate(prefix, session.candidate_id) : null;
  const roleKey = session.role_id ? sessionKeys.role(prefix, session.role_id) : null;
  const [candidate, role] = await Promise.allSettled([
    session.candidate_id
      ? Promise.resolve().then(() => readCandidate(cache, prefix, session.candidate_id))
      : Promise.resolve(null),
    session.role_id
      ? Promise.resolve().then(() =>
          readOnVisit(cache, sessionKeys.role(prefix, session.role_id as string), () => api.getRole(session.role_id as string), FRESH.roles),
        )
      : Promise.resolve(null),
  ]);
  const refusedKeys: QueryKey[] = [];
  if (candidateKey && candidate.status === 'rejected' && refusedOrGone(candidate.reason)) refusedKeys.push(candidateKey);
  if (roleKey && role.status === 'rejected' && refusedOrGone(role.reason)) refusedKeys.push(roleKey);
  if (refusedKeys.length > 0) forgetSession(cache, sessionKey, refusedKeys);
  return contextFrom(session, candidate, role);
}

/** The page's context from the two reads' outcomes. */
function contextFrom(
  session: Session,
  candidate: PromiseSettledResult<CandidateDetail | null>,
  role: PromiseSettledResult<Role | null>,
): SessionContext {
  const rolled = candidate.status === 'fulfilled'
    ? candidate.value?.sessions?.find((s) => s?.id === session.id) ?? null
    : null;
  const recordedSeconds = positiveOrNull(rolled?.recorded_total_sec);
  const connectedComplete = typeof rolled?.connected_complete === 'boolean' ? rolled.connected_complete : null;
  return {
    candidateName: candidate.status === 'fulfilled' ? nonBlank(candidate.value?.candidate?.name) : null,
    roleTitle: role.status === 'fulfilled' ? nonBlank(role.value?.title) : null,
    recordedSeconds,
    recordedCalls: recordedSeconds !== null ? positiveOrNull(rolled?.recorded_legs) : null,
    recordedUnknownCalls: recordedSeconds !== null ? positiveOrNull(rolled?.recorded_unknown_legs) : null,
    connectedComplete,
    connectedSeconds: connectedComplete === true ? nonNegativeOrNull(rolled?.connected_total_sec) : null,
    connectedUnobservedCalls: countOrZero(rolled?.connected_unobserved_legs),
    connectedDetectedCalls: countOrZero(rolled?.connected_detected_legs),
    connectedOpenCalls: countOrZero(rolled?.connected_open_legs),
  };
}

/** A held answer as a settled read, or null when it is needed and not held. */
function heldRead<T>(cache: AppQueryClient, key: QueryKey | null): PromiseSettledResult<T | null> | null {
  if (key === null) return { status: 'fulfilled', value: null };
  const value = heldAnswer<T>(cache, key);
  return value === undefined ? null : { status: 'fulfilled', value };
}

/**
 * What a revisit can paint at once: the session with its candidate and role all held from an earlier
 * visit (or the R1 review it redirects to). Null when any of them is not held: the page loads as before.
 */
function heldView(
  cache: AppQueryClient,
  prefix: QueryPrefix,
  sessionId: string,
): { detail: SessionDetail; context: SessionContext } | { r1Home: string } | null {
  const detail = heldAnswer<SessionDetail>(cache, sessionKeys.session(prefix, sessionId));
  if (!detail) return null;
  const { session } = detail;
  if (session.interview_round_id != null) {
    const candidate = heldAnswer<CandidateDetail>(cache, sessionKeys.candidate(prefix, session.candidate_id));
    return candidate ? { r1Home: r1SessionHref(session, candidate.sessions ?? []) } : null;
  }
  const candidate = heldRead<CandidateDetail>(cache, session.candidate_id ? sessionKeys.candidate(prefix, session.candidate_id) : null);
  const role = heldRead<Role>(cache, session.role_id ? sessionKeys.role(prefix, session.role_id) : null);
  if (candidate === null || role === null) return null;
  return { detail, context: contextFrom(session, candidate, role) };
}

function positiveOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function nonNegativeOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function countOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0;
}

/** Session statuses after which no call can still be in progress. */
const SESSION_ENDED_STATUSES = new Set(['completed', 'failed', 'expired', 'cancelled', 'abandoned', 'deleted']);

/** "5m 3s"; a complete total under a second reads "Under 1s", never a bare 0s. */
function connectedTimeText(seconds: number): string {
  return seconds < 1 ? 'Under 1s' : formatDurationSec(seconds);
}

/**
 * The value shown when connected time is NOT complete, with its reason taken
 * from the roll-up's counts. Calls still in progress (and nothing else
 * unknown) read "Call in progress", not "Not known": the call simply has not
 * ended. Otherwise "Not known (…)" names every reason that applies, e.g.
 * 9f60523d: "Not known (1 call's end not observed; 1 call's end time
 * approximate)".
 */
function incompleteConnectedText(
  context: SessionContext,
  sessionEnded: boolean,
): { value: string; note: string | null } {
  const unobserved = context.connectedUnobservedCalls;
  const detected = context.connectedDetectedCalls;
  const open = context.connectedOpenCalls;
  // A leg with no end on a session that has already ended is not "in
  // progress": its end was simply never recorded.
  if (sessionEnded && open > 0) {
    const reasons: string[] = [];
    const notRecorded = unobserved + open;
    reasons.push(notRecorded === 1 ? "1 call's end not observed" : `${notRecorded} calls' ends not observed`);
    if (detected > 0) {
      reasons.push(detected === 1 ? "1 call's end time approximate" : `${detected} calls' end times approximate`);
    }
    return { value: 'Not known', note: `(${reasons.join('; ')})` };
  }
  if (open > 0 && unobserved === 0 && detected === 0) {
    return { value: open === 1 ? 'Call in progress' : `${open} calls in progress`, note: null };
  }
  const reasons: string[] = [];
  if (unobserved > 0) {
    reasons.push(unobserved === 1 ? "1 call's end not observed" : `${unobserved} calls' ends not observed`);
  }
  if (detected > 0) {
    reasons.push(detected === 1 ? "1 call's end time approximate" : `${detected} calls' end times approximate`);
  }
  if (open > 0) {
    reasons.push(open === 1 ? '1 call in progress' : `${open} calls in progress`);
  }
  return { value: 'Not known', note: `(${reasons.length > 0 ? reasons.join('; ') : "a call's end time is uncertain"})` };
}

/** "Meera Iyer’s screening", else the role, else the mode. Never an id. */
function pageTitle(session: Session, context: SessionContext): string {
  if (context.candidateName) return `${context.candidateName}’s screening`;
  if (context.roleTitle) return `${context.roleTitle} screening`;
  const mode = sessionModeLabel(session.mode);
  return mode === 'Screening' ? 'Screening' : `${mode} screening`;
}

/** Role · mode · when, leaving out whatever the title already says or is unknown. */
function pageMeta(session: Session, context: SessionContext): string {
  const mode = sessionModeLabel(session.mode);
  return [
    context.candidateName ? context.roleTitle : null,
    mode === 'Screening' ? null : mode,
    formatSessionWhen(session.started_at ?? session.created_at),
  ]
    .filter(Boolean)
    .join(' · ');
}

export function SessionDetailPage() {
  const { sessionId } = useParams<{ sessionId: string }>();
  const cache = useAppQueryClient();
  const prefix = useQueryPrefix();
  // M045 S14: a revisit with everything held paints at once (and still reads behind it).
  const [held] = useState(() => (sessionId ? heldView(cache, prefix, sessionId) : null));
  const [detail, setDetail] = useState<SessionDetail | null>(held && 'detail' in held ? held.detail : null);
  const [context, setContext] = useState<SessionContext | null>(held && 'context' in held ? held.context : null);
  const [error, setError] = useState<string | null>(null);
  const [r1Home, setR1Home] = useState<string | null>(held && 'r1Home' in held ? held.r1Home : null);
  // A retry (or a new id) supersedes any read still in flight.
  const generation = useRef(0);
  /** Whose page is on screen: a read for it keeps it there; a Retry or another id loads as before. */
  const shownFor = useRef<string | null>(held !== null ? (sessionId ?? null) : null);

  const load = useCallback((again: boolean) => {
    if (!sessionId) return;
    const current = ++generation.current;
    setError(null);
    if (again || shownFor.current !== sessionId) {
      shownFor.current = null;
      setDetail(null);
      setContext(null);
    }
    const sessionKey = sessionKeys.session(prefix, sessionId);
    const readSession = () => api.getSession(sessionId);
    (again ? readAgain(cache, sessionKey, readSession, FRESH.candidate) : readOnVisit(cache, sessionKey, readSession, FRESH.candidate))
      .then(async (data) => {
        if (data.session.interview_round_id != null) {
          // Only for the attempt's place: without it the review chooses the attempt.
          const candidate = await Promise.resolve()
            .then(() => readCandidate(cache, prefix, data.session.candidate_id))
            .catch((e: unknown) => {
              if (refusedOrGone(e)) forgetSession(cache, sessionKey, [sessionKeys.candidate(prefix, data.session.candidate_id)]);
              return null;
            });
          if (current === generation.current) setR1Home(r1SessionHref(data.session, candidate?.sessions ?? []));
          return;
        }
        const ctx = await readContext(data.session, cache, prefix, sessionKey);
        if (current !== generation.current) return;
        // One commit: the heading renders once, already named, instead of
        // flashing a fallback title and then swapping it.
        shownFor.current = sessionId;
        setDetail(data);
        setContext(ctx);
      })
      .catch((e: ApiError) => {
        // Refused or gone: never painted from memory again (before anything else, a superseded read too).
        if (refusedOrGone(e)) forgetSession(cache, sessionKey);
        if (current !== generation.current) return;
        setError(`This screening couldn't load. ${plainErrorText(e?.message ?? '')}`);
      });
  }, [sessionId, cache, prefix]);

  useEffect(() => load(false), [load]);

  if (r1Home) return <Navigate to={r1Home} replace />;
  if (error) return <ErrorPanel message={error} onRetry={() => load(true)} />;
  if (!detail || !context) return <LoadingPanel label="Loading session…" />;

  const { session, transcript, assessment } = detail;
  const completed = session.status === 'completed';
  const gateOnlyTranscript = transcript.length > 0 && transcript.every((line) => line.is_gate === true);
  const meta = pageMeta(session, context);
  const words = typeof session.candidate_words === 'number' ? session.candidate_words : null;
  const phone = session.mode === 'live';
  // null = no "Connected time" row (no answered call, an unreadable roll-up,
  // or a complete roll-up with no total).
  const connected = context.connectedComplete === true
    ? (context.connectedSeconds !== null ? { value: connectedTimeText(context.connectedSeconds), note: null } : null)
    : context.connectedComplete === false
      ? incompleteConnectedText(context, SESSION_ENDED_STATUSES.has(session.status))
      : null;

  return (
    <div className="space-y-6">
      <PageHeader
        title={pageTitle(session, context)}
        description={meta || undefined}
        actions={
          <Link to={`/candidates/${session.candidate_id}`} className={buttonClass('ghost', 'md', '-ml-3 sm:-mr-3 sm:ml-0')}>
            <BackIcon />
            Back to candidate
          </Link>
        }
      />

      {/* One sheet, split by one rule: the verdict and its evidence on the left,
          the call on the right. */}
      <div className="grid grid-cols-1 gap-6 border-t border-line-strong lg:grid-cols-12 lg:items-start lg:gap-0">
        {/* Scorecard: the verdict first, then the evidence it rests on. */}
        <GlassPanel level="ruled" className="border-t-0 lg:col-span-7 lg:pr-6">
          <SectionHeader title="Scorecard" />
          <div className="mt-5">
            {assessment ? (
              <Scorecard assessment={assessment} />
            ) : (
              <EmptyPanel
                compact
                title="No scorecard yet"
                hint={
                  completed
                    ? 'Scoring may still be running. Check back in a minute.'
                    : 'This session has not completed, so it has not been scored.'
                }
              />
            )}
          </div>
        </GlassPanel>

        <div className="space-y-6 lg:col-span-5 lg:border-l lg:border-line-strong lg:pl-6">
          {/* Details + recording: one surface, one logical group (the call).
              The recording section brings its own hairline above it. */}
          <GlassPanel level="ruled" className="border-t-0">
            <SectionHeader title="Details" />
            <dl className="mt-2 divide-y divide-glass-ring">
              <DetailRow label="Status">
                <StatusBadge tone={sessionStatusTone(session.status)}>
                  {sessionStatusLabel(session.status)}
                </StatusBadge>
              </DetailRow>
              {phone ? (
                <>
                  {/* Connected time comes from the SAME per-call roll-up as
                      the candidate header, never from `duration_sec`: SQL
                      counts a call end our reconciler only DETECTED (up to a
                      reconcile interval after the hang-up) as exact, and
                      would state that lag as call time (review round 2). A
                      call whose end is not known exactly makes it "Not
                      known", with the reason from the same roll-up (review
                      round 3); a call that has not ended reads "Call in
                      progress"; a call only the timeout closed is never
                      counted as minutes nobody was on the line. */}
                  {connected !== null && (
                    <DetailRow label="Connected time">
                      <span data-session-connected="">
                        {connected.value}
                        {connected.note && (
                          <span className="text-ink-secondary">
                            {' '}
                            {connected.note}
                          </span>
                        )}
                      </span>
                    </DetailRow>
                  )}
                  {context.recordedSeconds !== null && (
                    <DetailRow label="Recorded">
                      <span data-session-recorded="">
                        {context.recordedUnknownCalls !== null ? 'At least ' : ''}
                        {formatDurationSec(context.recordedSeconds)}
                        {context.recordedCalls !== null && context.recordedCalls > 1
                          ? ` across ${context.recordedCalls} calls`
                          : ''}
                        {unknownLengthWords(context.recordedUnknownCalls)}
                      </span>
                    </DetailRow>
                  )}
                </>
              ) : (
                session.duration_sec != null && (
                  <DetailRow label="Duration">{formatDurationSec(session.duration_sec)}</DetailRow>
                )
              )}
              {words != null && (
                <DetailRow label="Candidate words">{words.toLocaleString('en-IN')}</DetailRow>
              )}
              <DetailRow label="Reference">
                <span title={session.id} className="text-label text-ink-secondary">
                  {shortId(session.id)}
                </span>
              </DetailRow>
            </dl>
            <div className="mt-4">
              {completed ? (
                <RecordingCard sessionId={session.id} title="Recording" />
              ) : (
                <p className="text-sm text-ink-tertiary">
                  Recording access is available once the session completes.
                </p>
              )}
            </div>
          </GlassPanel>

          <GlassPanel level="ruled">
            <SectionHeader
              title={gateOnlyTranscript ? 'Pre-interview gate transcript' : 'Transcript'}
              description={`${transcript.length} speaker turn${transcript.length === 1 ? '' : 's'}`}
            />
            {gateOnlyTranscript && (
              <p className="glass-sunken mt-3 px-3.5 py-2.5 text-label text-ink-secondary">
                This is the identity and recording-consent exchange before the interview. No screening
                interview was recorded in this session.
              </p>
            )}
            {/* `TranscriptList` already exposes a region named "Transcript";
                this scroll region needs a distinct name (axe landmark-unique). */}
            <ScrollArea maxHeight="32rem" label="Session transcript" className="mt-2">
              <TranscriptList transcript={transcript} />
            </ScrollArea>
          </GlassPanel>
        </div>
      </div>
    </div>
  );
}

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-11 items-center justify-between gap-4 py-2">
      <dt className="text-label text-ink-tertiary">{label}</dt>
      <dd className="text-right text-sm tabular-nums text-ink">{children}</dd>
    </div>
  );
}
