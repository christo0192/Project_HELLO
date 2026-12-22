/**
 * HIKU Talent Workspace — recruiter business dashboard (Lane 3).
 *
 * Every number, bar, queue row and CTA here is (a) derived from existing,
 * real API responses (nothing is fabricated) and (b) a real accessible
 * link/control that navigates to the matching, URL-addressable,
 * visibly-represented filter on the Candidates page. Deep links and browser
 * back/forward therefore work end-to-end.
 *
 *   - Pipeline figures + stages ← GET /api/candidates (viewer+), by DISPLAY
 *       status (`candidateStatusKey`: the stored status, or the phone
 *       cycle's terminal outcome). Each → /candidates?status=… (drill-down).
 *   - Completion                ← decided ÷ considered, from the same keys
 *       (see COMPLETION_EXCLUDED for who leaves the denominator).
 *   - Candidates added          ← candidates.created_at per day (all roles).
 *   - Assessments               ← GET /api/candidates/summary (server aggregate).
 *   - Prioritized work          ← GET /api/notifications (interviewer+), joined
 *                                 to candidate names from the same load (no N+1).
 *   - Recent candidates         ← GET /api/candidates (already newest-first).
 *
 * STRUCTURE. The page used to be five bands of identical cards (18 of
 * them), three charts and two donuts: 4,000px on a laptop, 15,000px on a
 * phone. It now reads top to bottom as the work does:
 *
 *   1. the four pipeline figures, largest, on one surface: the hero;
 *   2. where everyone is (stages as bars), how intake is moving, and what
 *      the assessments say, side by side;
 *   3. the screening scoreboard (its own component, one report panel);
 *   4. the things to act on: recent candidates, queued work, phone calls.
 *
 * Surface language: Logsheet (docs/design/hiku-glass-design-system.md).
 * One `GlassPanel` per logical group, hairlines inside, no card per number.
 *
 * WHO IS ASKING comes from the sign-in check (`useAuthRole`), which `ProtectedRoute`
 * finishes before any page renders, so every read starts at mount, together, and
 * each panel draws as its own answer arrives (M045 S8). The page used to ask
 * `/api/me` again and hold everything behind a full-page spinner until it answered.
 * The role decides which reads and panels exist at all: a viewer never makes the
 * interviewer-only reads.
 *
 * FAILURE STAYS WHERE IT HAPPENED. Every read fails in the panels it feeds, with
 * a Retry that re-runs that read alone. The list is the slowest read and answers
 * 503 when an assessments batch fails (#396); this page used to wait for it, then
 * throw away the panels that had already loaded.
 *
 * Each panel takes focus by script (`tabIndex={-1}`), so a Retry inside it can
 * park focus there as it unmounts (see `RetryButton`).
 */

import { useCallback, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { queryOptions } from '@tanstack/react-query';
import type { Candidate, CandidatesSummary, NotificationIntent } from '../types';
import { useAuthRole } from '../lib/auth';
import { hasFullAccess } from '../lib/roles';
import {
  fetchDashboardSummary,
  isShownError,
  useServerCandidateListMode,
  type DashboardSummaryAnswer,
} from '../lib/candidate-list-server';
import {
  candidateListQuery,
  dashboardIntentsQuery,
  legacySummaryQuery,
  phoneCalendarQuery,
} from '../lib/query/dashboard';
import { shownRead, usePageReads, useQueryOn } from '../lib/query/page-reads';
import { FRESH, queryKeys } from '../lib/query/keys';
import type { QueryPrefix } from '../lib/query/keys';
import {
  Button,
  buttonClass,
  ChartCard,
  EmptyPanel,
  ErrorPanel,
  GlassPanel,
  InlineNotice,
  LoadingPanel,
  PageHeader,
  RetryButton,
  ScrollArea,
  SectionHeader,
  Skeleton,
  StatusBadge,
  countTone,
} from '../components/design';
import type { FigureTone, StatusTone } from '../components/design';
import { MetricStrip } from '../components/design/MetricStrip';
import type { MetricItem } from '../components/design/MetricStrip';
import { BarList, LineChart } from '../components/charts';
import type { BarListDatum, BarTone } from '../components/charts';
import { countPerDay, formatDay, formatDayLabel, formatDayTime } from '../components/charts/dates';
import { ScreeningKpis } from '../components/dashboard/ScreeningKpis';
import { IntakeDelayBanner } from '../components/mission-control/IntakeDelayBanner';
import {
  anyPhoneProgressUnknown,
  candidateDisplayStatus,
  candidateFunnel,
  candidatesHref,
  candidateStatusMark,
  candidateStatusKey,
  candidateStatusLabel,
  CANDIDATE_STATUS_ORDER,
  recommendationLabel,
  RECOMMENDATION_ORDER,
} from '../components/talent';
// The vocabulary module only (not the calendar's barrel): the phone schedule
// names and colours each status exactly as the calendar does.
import {
  appointmentStatusTerm,
  isLiveAppointment,
} from '../components/phone-calendar/phoneVocabulary';
import { apiErrorCopy } from '../lib/api-error-copy';
import { humanizeEnum } from '../lib/humanize';
import { addIstDays, IST_TIME_ZONE, istDayStartUtcIso, istToday } from '../lib/ist-datetime';
import type { PhoneCalendarResponse } from '../types';

/**
 * Display statuses that leave the completion denominator, beside
 * `consent_declined`. Each is a phone cycle that ENDED without a screening the
 * recruiter can decide on: nobody answered every attempt, the candidate hung
 * up before consent three times in a row, the number is wrong, or the
 * candidate opted out. Counting them as "not yet decided" would hold
 * the completion figure down for people no recruiter can act on, exactly the
 * reason consent refusals were already excluded.
 *
 * `phone_failed`, `screening_abandoned` and `phone_cancelled` STAY in the
 * denominator on purpose: a failed cycle (e.g. the interview ended early, or
 * the call dropped before any question was answered) or one cancelled by HR
 * is recoverable with a rescreen, so that candidate is still in
 * consideration. They do leave "In screening": that cycle is over.
 */
const COMPLETION_EXCLUDED: ReadonlySet<string> = new Set([
  'consent_declined',
  'abandoned_no_answer',
  'abandoned_hung_up',
  'opted_out',
  'wrong_number',
]);

const INTENT_KIND_META: Record<string, { title: string; tone: StatusTone }> = {
  assessment_ready: { title: 'Screening ready for review', tone: 'success' },
  appeal_resolved: { title: 'Appeal resolved, review the outcome', tone: 'closed' },
  quota_warning: { title: 'Session quota nearing its limit', tone: 'warning' },
};

/** A recommendation's own meaning, so its bar is coloured by it, as a single candidate's verdict is. */
const RECOMMENDATION_TONE: Record<string, BarTone> = {
  advance: 'success',
  hold: 'warning',
  reject: 'closed',
};

/**
 * Rows the stage panel holds open while the list loads. An estimate: only
 * statuses somebody is in are drawn, so the real count is the data's, and each
 * row it differs by moves what is below by one row when the list lands.
 */
const STAGE_ROWS_WHILE_LOADING = 8;

/** A name that opens its record: ink, the accent on hover, never a brand utility. */
const nameLinkClass =
  'rounded-sm font-medium text-ink underline-offset-4 transition-colors duration-hover ease-out hover:text-info-text hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-ink';

/**
 * `GET /api/dashboard/summary` (server mode). It may refresh read-model rows while it answers (read
 * repair, route-registry.ts `WRITE_ON_READ_READS`), so it is read on every visit (a revisit paints the
 * held answer while that read runs) and never on focus or by a prefetch. Kept here, not in
 * lib/query/dashboard.ts, which the sidebar's prefetch registry loads with the main bundle.
 */
function serverSummaryQuery(prefix: QueryPrefix) {
  return queryOptions({
    queryKey: queryKeys.dashboardSummary(prefix, 'server'),
    queryFn: ({ signal }) => fetchDashboardSummary(signal),
    staleTime: FRESH.audited,
  });
}

/** The phone schedule's window: today and the next six IST days, as IST day starts in UTC. */
function phoneScheduleWindow(): { from: string; to: string } {
  return { from: istDayStartUtcIso(istToday()), to: istDayStartUtcIso(addIstDays(istToday(), 7)) };
}

/** A failure as plain copy, or null. */
const failureCopy = (error: Error | null): string | null => (error ? apiErrorCopy(error) : null);

export function DashboardPage() {
  // Known before any page renders: `ProtectedRoute` waits for it. Null only outside that guard.
  const role = useAuthRole();
  // Intent data and the phone schedule are role-gated: only what the caller can
  // read is asked for, so the page never makes a doomed 403 call, and a viewer
  // never makes a phone-calendar request, even transiently.
  const readsWork = hasFullAccess(role);
  /**
   * M045 S11, SERVER MODE (design 3f): ONE `/api/dashboard/summary` read gives the pipeline figures,
   * the stage bars, the assessments and the recent candidates, in place of `/api/candidates/summary`
   * and of the figures counted from the whole list; it also carries the "Candidates added" days and
   * the phone-progress flag, and the work queue's intents carry their candidates' names. So server
   * mode reads NO candidate list (`GET /api/candidates`). Legacy mode is unchanged.
   */
  const serverMode = useServerCandidateListMode();

  /**
   * M045 S14: every read goes through the tab's data cache (lib/query/dashboard.ts). A revisit inside
   * a read's fresh window paints its held answer and asks nothing; after it, the held answer stays on
   * screen while the read runs again behind it. The two reads that write when read (the server summary,
   * the audited phone calendar) are read once on every visit, as before, and never on focus. Retry and
   * Refresh still forget the answer and read again (`reset`), so each panel goes back to its loading
   * state exactly as it did. Every read still starts at mount, together, none waiting for another.
   */
  const { app, prefix, reset } = usePageReads();
  const listOptions = candidateListQuery(prefix);
  const legacySummaryOptions = legacySummaryQuery(prefix);
  const serverSummaryOptions = serverSummaryQuery(prefix);
  const intentsOptions = dashboardIntentsQuery(prefix);
  // The window is fixed when the schedule is read: at mount, and again on its Retry or Refresh.
  const [phoneWindow, setPhoneWindow] = useState(phoneScheduleWindow);
  const phoneOptions = phoneCalendarQuery(prefix, phoneWindow);

  const listRead = shownRead(useQueryOn(app, { ...listOptions, enabled: !serverMode }));
  const legacySummaryRead = shownRead(useQueryOn(app, { ...legacySummaryOptions, enabled: !serverMode }));
  const serverSummaryRead = shownRead(useQueryOn(app, { ...serverSummaryOptions, enabled: serverMode }));
  const intentsRead = shownRead(useQueryOn(app, { ...intentsOptions, enabled: readsWork }));
  const phoneRead = shownRead(useQueryOn(app, { ...phoneOptions, enabled: readsWork }));

  const candidates: Candidate[] | null = serverMode ? null : listRead.data;
  const listError = serverMode ? null : failureCopy(listRead.error);
  const summary: CandidatesSummary | null = serverMode ? null : legacySummaryRead.data;
  const dash: DashboardSummaryAnswer | null = serverMode ? serverSummaryRead.data : null;
  // The switch back (a 404) is not a failure: the mode flips and the legacy reads run instead, so
  // that read stays "loading" here until it does.
  const summaryError = serverMode
    ? serverSummaryRead.error && isShownError(serverSummaryRead.error)
      ? apiErrorCopy(serverSummaryRead.error)
      : null
    : failureCopy(legacySummaryRead.error);
  const intents: NotificationIntent[] | null = readsWork && intentsRead.data ? intentsRead.data.intents : null;
  const intentsError = readsWork ? failureCopy(intentsRead.error) : null;
  const phoneSchedule: PhoneCalendarResponse | null = readsWork ? phoneRead.data : null;
  const phoneScheduleError = readsWork ? failureCopy(phoneRead.error) : null;

  const listKey = listOptions.queryKey;
  const summaryKey = serverMode ? serverSummaryOptions.queryKey : legacySummaryOptions.queryKey;
  const intentsKey = intentsOptions.queryKey;
  const phoneKey = phoneOptions.queryKey;

  const loadList = useCallback(() => reset(listKey), [reset, listKey]);

  // Aggregate assessment metrics (viewer+, owner-scoped server-side).
  const loadSummary = useCallback(() => reset(summaryKey), [reset, summaryKey]);

  const loadIntents = useCallback(() => reset(intentsKey), [reset, intentsKey]);

  const loadPhoneSchedule = useCallback(() => {
    const next = phoneScheduleWindow();
    if (next.from === phoneWindow.from && next.to === phoneWindow.to) reset(phoneKey);
    // A new IST day: the new window is a new read, which starts by itself.
    else setPhoneWindow(next);
  }, [reset, phoneKey, phoneWindow]);

  // Refresh: every read again at once, none waiting for another, and each panel
  // draws as its own answer arrives.
  const load = useCallback(() => {
    loadSummary();
    if (!serverMode) loadList();
    if (readsWork) {
      loadIntents();
      loadPhoneSchedule();
    }
  }, [readsWork, loadIntents, loadList, loadPhoneSchedule, loadSummary, serverMode]);

  const stages = useMemo<BarListDatum[]>(
    () => {
      // Server mode: the same bars from the summary's count per display status.
      const funnel = serverMode ? (dash ? funnelFromCounts(dash.status) : null) : candidates ? candidateFunnel(candidates) : null;
      return funnel
        ? funnel.map((f) => ({
            label: f.label,
            value: f.value,
            href: candidatesHref({ statuses: [f.status] }),
            title: f.status,
            tone: candidateStatusMark(f.status),
          }))
        : [];
    },
    [candidates, serverMode, dash],
  );

  // Only outside a `ProtectedRoute` (which renders nothing until the role is
  // known): no role-gated panel is drawn on a guess.
  if (role === null) {
    return <LoadingPanel label="Loading dashboard…" />;
  }

  // Server mode: the figures come from the summary's counts, so they wait for (and fail with) it.
  const figures = serverMode
    ? dash ? figuresFromCounts(dash.status, dash.total) : null
    : candidates ? pipelineFigures(candidates) : null;
  const figuresError = serverMode ? summaryError : listError;
  const listLoading = serverMode ? dash === null && !summaryError : candidates === null && !listError;
  // Server mode: the summary's added-per-day (the same 14 UTC days, oldest first).
  const intakeTrend = serverMode
    ? (dash?.added_per_day ?? []).map((d) => ({ label: formatDayLabel(d.day), value: d.count }))
    : candidates ? countPerDay(candidates) : [];
  // A failed phone read leaves those candidates on their stored status, which
  // moves them between the figures below ("In screening" grows, completion's
  // denominator shifts). Said once, never silently.
  const phoneProgressUnknown = serverMode
    ? dash?.phone_progress_unknown === true
    : candidates !== null && anyPhoneProgressUnknown(candidates);

  /**
   * One hero figure in each state of the list. Unread is never a 0: a skeleton
   * while it loads, a dash and why once it failed, and no link either way, since
   * neither is a number anyone can drill into.
   */
  const heroFigure = (
    label: string,
    value: number | undefined,
    context: string,
    href: string,
    figureTone?: FigureTone,
  ): MetricItem =>
    value !== undefined
      ? { label, value: value.toLocaleString(), context, href, figureTone: countTone(value, figureTone) }
      : figuresError
        ? { label, value: '—', context: 'Could not load' }
        : { label, value: '', context, loading: true };

  // The hero's notice says what happened, and is the one announcement. Each
  // other panel that needs the list says so quietly, with the same Retry.
  const listFailed = listError ? (
    <ErrorPanel
      compact
      role="none"
      className="h-full min-h-40"
      message="Not available because the candidate list did not load."
      onRetry={loadList}
    />
  ) : null;
  // Server mode: the stage bars and the recent candidates come from the summary.
  const summaryFailed = serverMode && summaryError ? (
    <ErrorPanel
      compact
      role="none"
      className="h-full min-h-40"
      message="Not available because the pipeline figures did not load."
      onRetry={loadSummary}
    />
  ) : null;
  const assessmentsSummary: CandidatesSummary | null = serverMode
    ? dash
      ? { assessed_count: dash.assessed_count, average_score: dash.average_score, recommendation_distribution: dash.recommendation_distribution }
      : null
    : summary;

  return (
    <div className="pb-4">
      <PageHeader
        eyebrow="Talent workspace"
        title="Dashboard"
        // Only what is true: the pipeline figures and the stage and
        // recommendation bars are links; the screening report, the intake
        // chart and the phone counts are not.
        description="Your pipeline from live data. The pipeline figures and bars open the matching candidates."
        actions={
          <>
            <Button variant="secondary" onClick={load}>
              Refresh
            </Button>
            {role === 'admin' && (
              /*
                Session operations, recording integrity and quotas live in
                Mission Control. A real <Link> in the header (keyboard
                reachable, open-in-new-tab friendly) replaces the trailing
                paragraph that used to carry the same destination.
              */
              <Link to="/mission-control" className={buttonClass('secondary', 'md')}>
                Mission Control
                <ArrowIcon />
              </Link>
            )}
          </>
        }
      />

      <IntakeDelayBanner className="mt-6" />

      {phoneProgressUnknown && (
        <InlineNotice tone="warning" role="none" className="mt-6">
          Phone progress could not be loaded for some candidates, so they are counted by their
          stored status: a finished phone outcome (such as “No response”) may be
          counted as “In screening”. Refresh to try again.
        </InlineNotice>
      )}

      {/* The hero: the four figures a recruiter opens the page for, largest,
          on one surface. Each is a drill-down link to exactly those people. */}
      <GlassPanel padding="none" className="mt-6 overflow-hidden">
        <MetricStrip
          label="Pipeline"
          hideLabel
          headingLevel={2}
          size="hero"
          tabIndex={-1}
          // Inset: the panel clips anything outside it.
          className="focus-visible:outline-offset-[-2px]"
          items={[
            heroFigure('Candidates', figures?.total, 'In the pipeline', candidatesHref()),
            heroFigure(
              'Awaiting screening',
              figures?.awaiting,
              'New, not yet screened',
              candidatesHref({ statuses: ['new'] }),
              'info',
            ),
            heroFigure(
              'In screening',
              figures?.inScreening,
              'In process or on a call',
              candidatesHref({ statuses: ['queued', 'screening'] }),
              'info',
            ),
            heroFigure(
              'Awaiting decision',
              figures?.awaitingDecision,
              'Screened, ready to review',
              candidatesHref({ statuses: ['screened'] }),
              'success',
            ),
          ]}
        >
          {listError && (
            <div className="border-t border-glass-ring p-3">
              <InlineNotice
                tone="danger"
                role="alert"
                action={<RetryButton onRetry={loadList} />}
              >
                The candidate list did not load. {listError}
              </InlineNotice>
            </div>
          )}
        </MetricStrip>
      </GlassPanel>

      {/* Peers in a row share one bottom edge: the grid stretches each
          panel to the row's height (`ChartCard` is `h-full`), where
          `items-start` left three ragged bottoms. */}
      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-3">
        <ChartCard
          title="Pipeline by stage"
          tabIndex={-1}
          // Both lines hold their place while the list loads.
          meta={
            figures ? (
              <CompletionMeta completionPct={figures.completionPct} />
            ) : listLoading ? (
              <Skeleton width="6.5rem" height={22} className="align-middle" />
            ) : undefined
          }
          // Each stage is a link to exactly those candidates.
          description={
            figures ? (
              `${figures.decided} of ${figures.considered} decided (advanced or rejected).`
            ) : listLoading ? (
              <Skeleton width="15rem" height={12} className="max-w-full align-middle" />
            ) : undefined
          }
        >
          {/* Stage order, not size order: the pipeline is a sequence the
              reader already knows, and ranking it would scramble it. */}
          {(serverMode ? summaryFailed : listFailed) ?? (
            <BarList
              title="Pipeline by stage"
              data={stages}
              isLoading={serverMode ? dash === null : candidates === null}
              loadingRows={STAGE_ROWS_WHILE_LOADING}
              order="none"
              categoryHeader="Stage"
              valueHeader="Candidates"
              linkHint="View these candidates."
              emptyTitle="No candidates"
              emptyHint="Stages will appear here once candidates are added."
            />
          )}
        </ChartCard>

        <ChartCard title="Candidates added" description="Per day, last 14 days, all roles." tabIndex={-1}>
          {(serverMode ? summaryFailed : listFailed) ?? (
            <LineChart
              title="Candidates added per day"
              data={intakeTrend}
              unit="candidates"
              isLoading={serverMode ? dash === null : candidates === null}
              height={200}
              emptyTitle="No candidates yet"
              emptyHint="New candidates will appear here as they are added."
            />
          )}
        </ChartCard>

        <AssessmentsPanel summary={assessmentsSummary} error={summaryError} onRetry={loadSummary} />
      </div>

      {/* Screening scoreboard (0098 + /api/funnel/summary). Placed directly
          under the pipeline: this is the block the HR head opens the page
          for, so it sits above the operational queues rather than below.

          Gated on role HERE, not only by the panel's own 403 handling. The
          route is interviewer-and-above, so mounting it for a viewer renders
          a panel of skeletons, waits for the 403, then removes all of it:
          content jumping up under a cursor that may already be mid-click.
          This page's contract (see the header) is that it never makes a
          doomed call. */}
      {readsWork && <ScreeningKpis />}

      {/* The same equal-height row as the charts above. */}
      <div className="mt-8 grid grid-cols-1 gap-6 lg:grid-cols-2 xl:grid-cols-3">
        <RecentCandidates
          candidates={serverMode ? (dash?.recent ?? null) : candidates}
          total={serverMode ? dash?.total : undefined}
          unavailable={
            (serverMode ? summaryFailed : listFailed) ?? (
              // The height of a full list, so the panels under it stay put.
              <div className="grid min-h-80 place-items-center">
                <LoadingPanel compact label="Loading candidates…" />
              </div>
            )
          }
        />
        <ActionQueue
          intents={intents}
          intentsError={intentsError}
          onRetry={loadIntents}
          candidates={candidates}
          listFailed={listError !== null}
          namesOnIntents={serverMode}
          viewer={role === 'viewer'}
        />
        {readsWork && (
          <PhoneScheduleCard
            data={phoneSchedule}
            error={phoneScheduleError}
            onRetry={loadPhoneSchedule}
          />
        )}
      </div>
    </div>
  );
}

/** The figures the hero and the stage panel read off the list. */
function pipelineFigures(candidates: Candidate[]) {
  // Display keys, so "In screening" (queued + screening) stops counting a
  // candidate whose phone cycle already ended with no answer or failed.
  const byStatus = (statuses: string[]) =>
    candidates.filter((c) => statuses.includes(candidateStatusKey(c))).length;

  const decided = byStatus(['advanced', 'rejected']);
  const considered = candidates.filter(
    (c) => !COMPLETION_EXCLUDED.has(candidateStatusKey(c)),
  ).length;
  return {
    total: candidates.length,
    awaiting: byStatus(['new']),
    inScreening: byStatus(['queued', 'screening']),
    awaitingDecision: byStatus(['screened']),
    decided,
    considered,
    completionPct: considered > 0 ? Math.round((decided / considered) * 100) : 0,
  };
}

/**
 * Server mode: the same figures from the summary's count per display status (`pipelineFigures` over
 * the list). Every status is counted under exactly the key the list's rows would carry.
 */
function figuresFromCounts(counts: Record<string, number>, total: number) {
  const byStatus = (statuses: string[]) => statuses.reduce((sum, status) => sum + (counts[status] ?? 0), 0);
  const decided = byStatus(['advanced', 'rejected']);
  const excluded = Object.entries(counts).reduce((sum, [status, n]) => sum + (COMPLETION_EXCLUDED.has(status) ? n : 0), 0);
  const considered = total - excluded;
  return {
    total,
    awaiting: byStatus(['new']),
    inScreening: byStatus(['queued', 'screening']),
    awaitingDecision: byStatus(['screened']),
    decided,
    considered,
    completionPct: considered > 0 ? Math.round((decided / considered) * 100) : 0,
  };
}

/** Server mode: `candidateFunnel` from the summary's counts (stage order, unknown keys last). */
function funnelFromCounts(counts: Record<string, number>): Array<{ status: string; label: string; value: number }> {
  const known = new Set<string>(CANDIDATE_STATUS_ORDER);
  const present = Object.keys(counts).filter((status) => (counts[status] ?? 0) > 0);
  const ordered = [
    ...CANDIDATE_STATUS_ORDER.filter((status) => present.includes(status)),
    ...present.filter((status) => !known.has(status)).sort(),
  ];
  return ordered.map((status) => ({ status, label: candidateStatusLabel(status), value: counts[status] ?? 0 }));
}

function ArrowIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      className="h-3.5 w-3.5 text-ink-tertiary"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M7 17 17 7M8 7h9v9" />
    </svg>
  );
}

/* ── Completion (beside the stage bars' title) ──────────────────────── */

/**
 * Decided ÷ considered, as a small ring beside the title. The count it is
 * made of ("8 of 23 decided") is the panel's description, so the reader has
 * the fraction and the figure together. The ring is decorative; the text
 * carries the number.
 */
function CompletionMeta({ completionPct }: { completionPct: number }) {
  const r = 6;
  const c = 2 * Math.PI * r;
  return (
    <span className="inline-flex items-center gap-1.5 rounded-chip bg-surface-secondary py-0.5 pl-1 pr-2 text-meta font-medium tabular-nums text-ink-secondary">
      <svg aria-hidden="true" viewBox="0 0 16 16" className="chart-paper h-4 w-4 -rotate-90 rounded-full">
        <circle cx="8" cy="8" r={r} fill="none" strokeWidth="2.5" className="stroke-ink/[0.1]" />
        <circle
          cx="8"
          cy="8"
          r={r}
          fill="none"
          strokeWidth="2.5"
          strokeLinecap="round"
          className="stroke-info"
          strokeDasharray={`${(completionPct / 100) * c} ${c}`}
        />
      </svg>
      {completionPct}% complete
    </span>
  );
}

/* ── Assessments (server-side aggregate; truthful) ─────────────────── */

function AssessmentsPanel({
  summary,
  error,
  onRetry,
}: {
  summary: CandidatesSummary | null;
  error: string | null;
  onRetry: () => void;
}) {
  const dist = summary?.recommendation_distribution;
  const data: BarListDatum[] = dist
    ? RECOMMENDATION_ORDER.filter((r) => dist[r] > 0).map((r) => ({
        label: recommendationLabel(r),
        value: dist[r],
        href: candidatesHref({ recommendations: [r] }),
        tone: RECOMMENDATION_TONE[r],
      }))
    : [];
  const assessedTotal = data.reduce((s, d) => s + d.value, 0);
  const hasAvg = summary != null && summary.average_score != null;

  return (
    <ChartCard
      title="Assessments"
      description="The latest assessment of each candidate."
      tabIndex={-1}
    >
      {error ? (
        <ErrorPanel compact className="min-h-40" message={error} onRetry={onRetry} />
      ) : summary == null ? (
        <LoadingPanel compact label="Loading assessments…" />
      ) : (
        <>
          <Link
            to={candidatesHref({ assessed: true })}
            aria-label={
              hasAvg
                ? `Average assessment score ${summary.average_score} across ${summary.assessed_count} assessed candidates. View them.`
                : 'View assessed candidates.'
            }
            className="group -mx-2 block rounded-control px-2 py-1.5 transition-colors duration-hover ease-out hover:bg-ink/[0.025] focus:outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--ink)]"
          >
            <p className="text-label font-medium text-ink-secondary">Average score</p>
            {hasAvg ? (
              <p className="mt-1 text-2xl font-semibold leading-8 tabular-nums text-ink">
                {summary.average_score}
                <span className="ml-1 text-label font-normal tracking-normal text-ink-tertiary">
                  / 100 across {summary.assessed_count} assessed
                </span>
              </p>
            ) : (
              <p className="mt-1 text-label text-ink-tertiary">No assessments yet</p>
            )}
          </Link>

          <div className="mt-3 border-t border-glass-ring pt-3">
            <h3 className="mb-1 text-label font-medium text-ink-secondary">Recommendation</h3>
            {assessedTotal === 0 ? (
              <EmptyPanel
                compact
                title="No assessments yet"
                hint="Recommendation counts appear once candidates are assessed."
              />
            ) : (
              <BarList
                title="Recommendation distribution"
                data={data}
                order="none"
                categoryHeader="Recommendation"
                valueHeader="Candidates"
                linkHint="View these candidates."
              />
            )}
          </div>
        </>
      )}
    </ChartCard>
  );
}

/* ── Recent candidates (API returns newest-first) ───────────────────── */

const RECENT_LIMIT = 5;

function RecentCandidates({
  candidates,
  total,
  unavailable,
}: {
  candidates: Candidate[] | null;
  /** Server mode: how many there are in all (`candidates` is then only the newest few). */
  total?: number;
  /** Shown until the list has been read: its loading or failed state, never "No candidates yet". */
  unavailable: ReactNode;
}) {
  const count = total ?? candidates?.length ?? 0;
  const recent = candidates?.slice(0, RECENT_LIMIT) ?? [];

  return (
    <GlassPanel as="section" aria-label="Recent candidates" tabIndex={-1} className="h-full">
      <SectionHeader
        title="Recent candidates"
        meta={
          count > 0 ? (
            <span className="text-label tabular-nums text-ink-tertiary">{count} total</span>
          ) : undefined
        }
        actions={
          count > recent.length ? (
            <Link to="/candidates" className={buttonClass('ghost', 'md')}>
              View all
            </Link>
          ) : undefined
        }
        className="mb-2"
      />
      {candidates === null ? (
        unavailable
      ) : count === 0 ? (
        <EmptyPanel
          compact
          title="No candidates yet"
          hint="Upload a resume from the Candidates page to start your pipeline."
          action={
            <Link to="/candidates" className={buttonClass('secondary', 'md')}>
              Go to Candidates
            </Link>
          }
        />
      ) : (
        <ul role="list" aria-label="Recent candidates, newest first" className="divide-y divide-glass-ring">
          {recent.map((candidate) => {
            const status = candidateDisplayStatus(candidate);
            const added = formatDay(candidate.created_at);
            const meta = [
              candidate.experience_years != null ? `${candidate.experience_years} yr experience` : null,
              added ? `Added ${added}` : null,
            ].filter(Boolean);
            return (
              <li key={candidate.id} className="flex items-center justify-between gap-3 py-2.5">
                <div className="min-w-0">
                  <Link to={`/candidates/${candidate.id}`} className={`block truncate text-sm ${nameLinkClass}`}>
                    {candidate.name || 'Unnamed'}
                  </Link>
                  {meta.length > 0 && (
                    <p className="truncate text-label tabular-nums text-ink-tertiary">{meta.join(' · ')}</p>
                  )}
                </div>
                <StatusBadge tone={status.tone} className="shrink-0">
                  <span title={status.title}>{status.label}</span>
                </StatusBadge>
              </li>
            );
          })}
        </ul>
      )}
    </GlassPanel>
  );
}

/* ── Prioritized work queue (real notification intents, no fabrication) ─ */

const QUEUE_LIMIT = 8;
/** Beyond this many rows the queue is bounded instead of running down the page. */
const QUEUE_SCROLL_AFTER = 5;

function ActionQueue({
  intents,
  intentsError,
  onRetry,
  candidates,
  listFailed,
  namesOnIntents = false,
  viewer,
}: {
  intents: NotificationIntent[] | null;
  intentsError: string | null;
  onRetry: () => void;
  /** Names only: null until the list is read, and the queue does not wait for it. */
  candidates: Candidate[] | null;
  /** The list is not coming: a row without a name stays that way until a Retry. */
  listFailed: boolean;
  /** Server mode: each intent carries its candidate's name (`candidate_name`); no list is read. */
  namesOnIntents?: boolean;
  viewer: boolean;
}) {
  const candidateById = useMemo(
    () => new Map((candidates ?? []).map((candidate) => [candidate.id, candidate])),
    [candidates],
  );

  const shown = intents ? intents.slice(0, QUEUE_LIMIT) : [];

  const list = (
    <ul role="list" className="divide-y divide-glass-ring">
      {shown.map((intent) => {
        const meta = INTENT_KIND_META[intent.kind] ?? {
          title: humanizeEnum(intent.kind),
          tone: 'neutral' as StatusTone,
        };
        const candidate = intent.candidate_id
          ? candidateById.get(intent.candidate_id)
          : undefined;
        return (
          <li key={intent.id} className="py-2.5">
            <div className="flex items-start justify-between gap-3">
              <p className="min-w-0 truncate text-sm">
                {namesOnIntents && intent.candidate_id && intent.candidate_name !== undefined ? (
                  <Link to={`/candidates/${intent.candidate_id}`} className={nameLinkClass}>
                    {intent.candidate_name || 'Unnamed candidate'}
                  </Link>
                ) : namesOnIntents && intent.candidate_id ? (
                  // An API that sent no name: the record is still one press away.
                  <Link to={`/candidates/${intent.candidate_id}`} className={nameLinkClass}>
                    Open candidate (name not loaded)
                  </Link>
                ) : candidate ? (
                  <Link to={`/candidates/${candidate.id}`} className={nameLinkClass}>
                    {candidate.name || 'Unnamed candidate'}
                  </Link>
                ) : intent.candidate_id && candidates === null ? (
                  // The list that would name them has not been read. That says
                  // nothing about the candidate, who may well still exist.
                  listFailed ? (
                    <Link to={`/candidates/${intent.candidate_id}`} className={nameLinkClass}>
                      Open candidate (name not loaded)
                    </Link>
                  ) : (
                    <>
                      <Skeleton width="8rem" height={12} className="align-middle" />
                      <span className="sr-only">Loading name</span>
                    </>
                  )
                ) : (
                  <span className="text-ink-secondary">
                    {intent.candidate_id ? 'Candidate no longer available' : 'Workspace-wide'}
                  </span>
                )}
              </p>
              <span className="shrink-0 text-meta tabular-nums text-ink-tertiary">
                {formatDayTime(intent.created_at) ?? 'Time unavailable'}
              </span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <StatusBadge tone={meta.tone}>
                <span title={intent.kind}>{meta.title}</span>
              </StatusBadge>
              {intent.consent_verified && (
                <StatusBadge tone="success" dot={false}>
                  Consent verified
                </StatusBadge>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );

  return (
    <GlassPanel as="section" aria-label="Action queue" tabIndex={-1} className="h-full">
      <SectionHeader title="Prioritized work" className="mb-2" />
      {viewer ? (
        <p className="py-6 text-center text-sm text-ink-tertiary">
          Action items require interviewer or admin access.
        </p>
      ) : intents === null && !intentsError ? (
        <LoadingPanel compact label="Loading action items…" />
      ) : intentsError ? (
        <ErrorPanel compact message={intentsError} onRetry={onRetry} />
      ) : shown.length === 0 ? (
        <EmptyPanel compact title="You're all caught up. No pending items." />
      ) : shown.length > QUEUE_SCROLL_AFTER ? (
        <ScrollArea maxHeight="19rem" label="Prioritized work">
          {list}
        </ScrollArea>
      ) : (
        list
      )}
    </GlassPanel>
  );
}

/* ── Phone schedule visibility ──────────────────────────────────────── */

function PhoneScheduleCard({
  data,
  error,
  onRetry,
}: {
  data: PhoneCalendarResponse | null;
  error: string | null;
  onRetry: () => void;
}) {
  const appointments = data?.appointments ?? [];
  const live = appointments.filter((appointment) => isLiveAppointment(appointment.status));
  const now = Date.now();
  const upcoming = live.filter((appointment) => Date.parse(appointment.starts_at) >= now);
  const overdue = live.filter((appointment) => Date.parse(appointment.starts_at) < now);
  const next = upcoming.slice(0, 3);

  /**
   * The API returns at most 200 rows, earliest first, and says `truncated`
   * when the week held more. Every count here is then a floor, not a total,
   * and says so ("200+"). Overdue rows come first, so that count stays exact
   * unless even the last row loaded is already in the past.
   */
  const truncated = data?.truncated === true;
  const lastLoaded = appointments.length > 0 ? appointments[appointments.length - 1] : undefined;
  const overdueCut = truncated && lastLoaded !== undefined && Date.parse(lastLoaded.starts_at) < now;
  const atLeast = (n: number, floor: boolean) => (floor ? `${n}+` : String(n));

  return (
    <GlassPanel as="section" aria-labelledby="phone-schedule-heading" tabIndex={-1} className="h-full">
      <SectionHeader
        id="phone-schedule-heading"
        title="Phone schedule"
        description="Next seven days, in IST."
        actions={
          <Link to="/phone-calendar" className={buttonClass('secondary', 'md')}>
            Open calendar
          </Link>
        }
        className="mb-3"
      />

      {error ? (
        <ErrorPanel compact message={error} onRetry={onRetry} />
      ) : data === null ? (
        <LoadingPanel compact label="Loading schedule…" />
      ) : !data.enabled ? (
        <InlineNotice tone="neutral">
          Phone screening is turned off. No appointments were loaded.
        </InlineNotice>
      ) : (
        <>
          <MetricStrip
              label="Appointments"
              hideLabel
              size="compact"
              columns={3}
              bleed
              items={[
                { label: 'Upcoming', value: atLeast(upcoming.length, truncated), figureTone: countTone(upcoming.length, 'info') },
                {
                  label: 'Overdue',
                  value: atLeast(overdue.length, overdueCut),
                  attention: overdue.length > 0,
                },
                { label: 'All', value: atLeast(data.count, truncated), context: 'Any status' },
              ]}
            />
          {truncated && (
            <InlineNotice tone="warning" className="mt-3">
              More appointments than this summary loads. A figure with + is at least that many;
              the calendar has the full week.
            </InlineNotice>
          )}
          {next.length > 0 ? (
            <ul role="list" className="mt-2 divide-y divide-glass-ring border-t border-glass-ring" aria-label="Next phone appointments">
              {next.map((appointment) => {
                const when = formatDayTime(appointment.starts_at, { timeZone: IST_TIME_ZONE });
                // The calendar's own word and colour for each status, so a
                // confirmed call reads the same here as on the calendar.
                const status = appointmentStatusTerm(appointment.status);
                return (
                  <li
                    key={appointment.id}
                    className="flex items-center justify-between gap-3 py-2.5 text-sm"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium text-ink">
                        {appointment.candidate?.name ?? 'Candidate'}
                      </p>
                      <p className="text-label tabular-nums text-ink-tertiary">
                        {when ? `${when} IST` : 'Time unavailable'}
                      </p>
                    </div>
                    <StatusBadge tone={status.tone} className="shrink-0">
                      <span title={appointment.status}>{status.label}</span>
                    </StatusBadge>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-3 text-sm text-ink-secondary">
              No upcoming appointments in the next seven days.
            </p>
          )}
        </>
      )}
    </GlassPanel>
  );
}
