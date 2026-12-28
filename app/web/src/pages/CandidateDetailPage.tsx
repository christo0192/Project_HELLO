import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { Link, useLocation, useParams, useSearchParams } from "react-router-dom";
import { api, ApiError } from "../api";
import { supabase } from "../lib/supabase";
import { cx } from "../components/design/cx";
import { buttonClass } from "../components/design/Button";
import type {
  AshbyCandidateWorkflow,
  CandidateDetail,
  MeResponse,
  PhoneRescreenReason,
  PhoneScreeningCycle,
  ReviewMark,
} from "../types";
import { LiveCallPanel } from "../components/LiveCallPanel";
import { LiveKitCallCard } from "../components/LiveKitCallCard";
import { R1Section } from "../components/r1/R1Section";
import { Combobox, EmptyPanel, StatusBadge } from "../components/design";
import { FAMILY_CLASSES, verdictFamily } from "../components/design/tones";
import {
  CandidateButton,
  CandidateErrorState,
  CandidateInput,
  CandidateLoadingState,
  SurfaceCard,
  Tag,
} from "../components/design/candidate";
import {
  AshbyWorkflowCard,
  CandidateHeader,
  CandidateProfileCard,
  CandidateShell,
  DecisionBlockedBanner,
  NotesList,
  HeaderScore,
  PhoneAttemptHistory,
  SessionsSummary,
  Tabs,
  TranscriptionSyncWorkspace,
  candidateDisplayName,
  usePhoneAttemptHistory,
} from "../components/talent";
import type { PhoneAttemptHistorySource } from "../components/talent";
import {
  candidateDisplayStatus,
  sessionStatusLabel,
} from "../components/talent";
import {
  appealCategoryLabel,
  appealStatusLabel,
  isAppealPending,
} from "../components/talent/status";
import { CandidateHeadlineFacts } from "../components/talent/CandidateHeadlineFacts";
import { IntakeBadge } from "../components/talent/ResumeReviewBadge";
import { LeadLaneBadge } from "../components/talent/LeadLaneBadge";
import { ashbyWorkflowOf, type AshbyWorkflowRead } from "../components/talent/ashbyWorkflowRead";
import { ExportReportButton } from "../components/talent/ExportReportButton";
import { HikuReviewPanel } from "../components/talent/HikuReviewPanel";
import { PhoneReviewMark } from "../components/review/PhoneReviewMark";
import { sessionsCarryReviewMark } from "../lib/review-marks";
import { nextNotReviewed, othersNotReviewed, reviewQueueFrom, withReviewMark } from "../lib/review-queue";
import { listQueryFrom, useServerCandidateListMode } from "../lib/candidate-list-server";
import { CandidateServerNextNotReviewed } from "../components/review/ServerNextNotReviewed";
import { NextNotReviewed } from "../components/review/NextNotReviewed";
import { headlineCallFacts } from "../components/talent/sessionLegs";
import { latestScreeningAssessment } from "../lib/latest-screening-assessment";
import { evidenceHoldReason, isEvidenceInsufficient } from "../lib/evidence-hold";
import { candidateTabFrom, defaultCandidateTab, hasPhoneReview, hasR1Session } from "../lib/candidate-tabs";
import type { CandidateTab } from "../lib/candidate-tabs";
import { r1ResultLine, r1ResultRound, r1RoundResultView } from "../lib/r1";
import type { R1Round } from "../lib/r1-types";
import {
  DUPLICATE_HOLD_NOTICE,
  duplicateHoldErrorMessage,
  isDuplicateApplicationHold,
} from "../lib/duplicate-hold";
import { formatDateTime } from "../lib/datetime";
import { clearReturnTo } from "../lib/return-to";
import { useAuthMe, useIsSharedViewer } from "../lib/auth";
import { TaFeedbackCard } from "../components/calibration/TaFeedbackCard";
import { WhatsAppPanel } from "../components/whatsapp/WhatsAppPanel";
import { AddToBucketOne } from "../components/buckets/AddToBucketMenu";
import { BucketFeedback } from "../components/buckets/BucketFeedback";
import { calibrationEnabledFor } from "../lib/calibration";
import { hasFullAccess } from "../lib/roles";
import { apiErrorCopy } from "../lib/api-error-copy";
import {
  PhoneSlotDialog,
  appointmentStatusTerm,
  engagementStateTermFor,
  phoneErrorMessage,
} from "../components/phone-calendar";
import { istToday } from "../lib/ist-datetime";
import type { IstDate } from "../lib/ist-datetime";
import type { PhoneSlot } from "../types";
import { isAccessRefusal } from "../lib/query/client";
import { queryKeys } from "../lib/query/keys";
import { r1Keys } from "../lib/query/r1";
import { markOld, useAppQueryClient, useQueryPrefix } from "../lib/query/scope";
import { useRolesQuery } from "../lib/query/candidate-roles";
import {
  markCandidateWritten,
  markReviewMarkWritten,
  useCandidateAppealsQuery,
  useCandidateAshbyWorkflowQuery,
  useCandidateDetailQuery,
  useCandidateNotesQuery,
  useCandidatePhoneCyclesQuery,
} from "../lib/query/candidate-detail";

/**
 * HIKU Lane 3 — CandidateDetail as one recruiter review workspace.
 *
 * Three tabs, by pipeline, Phone screening first (it is the high-priority one):
 *   - Phone screening: the single authoritative phone review workspace —
 *     session context, one recording player, synchronized transcript, and the
 *     session's scorecard (TranscriptionSyncWorkspace). This replaces the
 *     previously duplicated Sessions-tab audio, Recordings tab, and Overview
 *     scorecard.
 *   - R1 interview: Send R1, reissue, retake and cancel, and one row per round
 *     with "Open R1 review". No player: the recording is on the review page, so
 *     each page has only one.
 *   - Profile: identity/profile, live screening actions, call attempts and
 *     screening sessions, the Ashby pipeline, append-only notes, and appeals
 *     + one-time grant links.
 *
 * Preserved behavior: decision-use block banner + scorecard suppression,
 * LiveKit invite + live call panel, stakeholder report export, append-only
 * notes, appeals + fragment-only grant links, on-demand (never auto-fetched)
 * short-lived recording playback.
 *
 * THE HEADER carries who this is (name, status, role, the call facts) and ONE
 * primary action for the candidate's state, chosen from what the page
 * already offers rather than invented:
 *   - a screening to read   → "Review screening" opens the Phone screening tab
 *   - reading it, on that tab → "Open in Ashby to decide", when there is an Ashby
 *                             link and no appeal blocks decision use
 *   - nothing screened yet  → "Call candidate" opens the phone card's own
 *                             confirmation step (same request, same gates)
 *   - otherwise             → no primary; the status says what is happening
 * Export is the secondary beside it.
 *
 * On the Phone screening tab the header is compact, because the log header below
 * it carries the role and the length, and the reasoning pane carries the score.
 * It keeps a place for the rating summary (`HeaderRatings`), which the phone
 * workspace fills from the scorecard its panel is showing.
 *
 * The latest screening score sits top right of the header (HeaderScore). It is
 * the phone score. The R1 result, when there is one, is a line of its own under
 * it, so each figure names its pipeline, and neither shows while an appeal
 * blocks decision use. The compact header has no score to go under, so there
 * the R1 line stands among the facts.
 *
 * The open tab is in the URL (`?tab=phone|r1|profile`), so the Candidates
 * table's "Review & decide" lands on Phone screening and a reload keeps the
 * place. The names from before R1 had a tab, `review` and `overview`, still
 * work. With no `tab` param the page chooses (`defaultCandidateTab`).
 */

/**
 * Who is asking when no sign-in check is above the page (an embedded host or a test without the
 * provider): a viewer, so nothing that writes is offered. The API authorizes every call regardless.
 */
const VIEWER_SAFE_ME: MeResponse = { userId: "", email: null, role: "viewer", active: false };

/** Only ever a link into Ashby's own app, whatever a payload says. */
function ashbyDecisionUrl(workflow: AshbyCandidateWorkflow | null | undefined): string | null {
  const url = workflow?.ashbyProfileUrl;
  return typeof url === "string" && url.startsWith("https://app.ashbyhq.com/") ? url : null;
}

/**
 * The route's element: one page per candidate. "Next not reviewed" moves between candidates on the same
 * route, and the page's state (the loaded candidate, the session in review, a read still on its way)
 * belongs to one candidate, so a new candidate mounts a new page: it opens loading, and a late answer for
 * the candidate before can never land on it.
 */
export function CandidateDetailRoute() {
  const { id = "" } = useParams<{ id: string }>();
  return <CandidateDetailPage key={id} />;
}

/** The record's read failed in a way that must not leave its last answer on screen: refused or gone. */
function dropsTheRecord(error: unknown): boolean {
  return isAccessRefusal(error) || (error as { status?: unknown } | null)?.status === 404;
}

export function CandidateDetailPage() {
  const { id } = useParams<{ id: string }>();
  // M045 S14: the record through the tab's data cache (lib/query/candidate-detail.ts). A visit inside its
  // fresh window (15 s) shows the held record at once and asks nothing; after it, the held record shows
  // while it is read again behind it. Outside the cache's provider the page reads on every mount, as before.
  const queryPrefix = useQueryPrefix();
  const appQueryClient = useAppQueryClient();
  const candidateQuery = useCandidateDetailQuery(id, appQueryClient);
  const detail: CandidateDetail | null = candidateQuery.data ?? null;
  // A record whose last read was refused or answered "not found" (401, 403, or the 404 the API gives
  // someone who lost access: an owner change, a role change, a revoked shared link) is shown as the error
  // state while the page is open (see `error`) and FORGOTTEN when the page goes, so no later visit can
  // paint it. Not removed while the page still watches it: that would make it ask again at once.
  const recordCacheClient = appQueryClient.client;
  useEffect(() => {
    if (!id) return undefined;
    const key = queryKeys.candidate(queryPrefix, id);
    return () => {
      const state = recordCacheClient.getQueryState(key);
      if (state?.status === "error" && dropsTheRecord(state.error)) {
        recordCacheClient.removeQueries({ queryKey: key, exact: true });
      }
    };
  }, [id, queryPrefix, recordCacheClient]);
  // Who is asking, from the sign-in check `ProtectedRoute` finished before this page rendered (M045 S8):
  // no /api/me read of its own, so a move to the next candidate costs none. A host without the provider
  // (an embedded surface, a test) gets the viewer-safe answer the page always fell back to.
  const me = useAuthMe() ?? VIEWER_SAFE_ME;
  // M039: a candidate link is a sign-in return-to now; arriving here is its consume point.
  useEffect(clearReturnTo, []);
  // The R1 tab's own read of the rounds, for the line under the phone score: its
  // panel stays mounted, so this costs no second request. Empty until it answers.
  const [r1Rounds, setR1Rounds] = useState<R1Round[]>([]);
  // Whether that read has answered, with rounds or with a failure. Until it has, the compact header keeps
  // the R1 line's room; after, only a line to print takes any.
  const [r1RoundsRead, setR1RoundsRead] = useState(false);
  const takeR1Rounds = useCallback((rounds: R1Round[]) => {
    setR1Rounds(rounds);
    setR1RoundsRead(true);
  }, []);
  const r1RoundsFailed = useCallback(() => setR1RoundsRead(true), []);
  // 0171: the phone screening on screen (the Phone screening tab's picker), which the header's review
  // mark follows, and the mark the API answered after a press.
  const [reviewSessionId, setReviewSessionId] = useState<string | null>(null);
  const takeReviewMark = useCallback((sessionId: string, mark: ReviewMark | null) => {
    if (!id) return;
    appQueryClient.client.setQueryData<CandidateDetail | null>(queryKeys.candidate(queryPrefix, id), (current) => current && {
      ...current,
      sessions: current.sessions.map((session) => (session.id === sessionId ? { ...session, review_mark: mark } : session)),
    });
    // Design 4d: every list read, its counts, "next not reviewed" and the Dashboard are read afresh next time.
    markReviewMarkWritten(appQueryClient.client, queryPrefix);
  }, [id, appQueryClient, queryPrefix]);

  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  // A shared viewer who came from a bucket: the bucket's id (router state), only when it is a UUID.
  const fromBucket = ((state: unknown) => {
    const value = (state as { fromBucket?: unknown } | null)?.fromBucket;
    return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value) ? value : null;
  })(location.state);
  // M039: a shared viewer (organisation account, no app role) reads this page: the Phone screening and R1
  // interview tabs only, no write control, no link out of the candidate page and the R1 review.
  const shared = useIsSharedViewer();
  // Candidate buckets: the menu in the header tells the feedback block below it that a bucket changed.
  const [bucketTick, setBucketTick] = useState(0);
  const bumpBuckets = useCallback(() => setBucketTick((n) => n + 1), []);
  // A failed read shows the error state when nothing is held (as before), and also over a held record
  // when the answer is a refusal or "not found": never another person's or a removed candidate's data.
  // A failed refresh behind a held record (focus, a revisit) keeps the record, as the silent refresh did.
  const readError = candidateQuery.error;
  const error: string | null =
    readError !== null && (detail === null || dropsTheRecord(readError))
      ? // A shared viewer gets words, never a machine code (a 403 or 429 from the shared access rules).
        shared ? apiErrorCopy(readError) : readError.message
      : null;
  // M045 S11: "Next not reviewed" asks the server when the list handed over its query (server mode).
  const serverListMode = useServerCandidateListMode();
  // The tab a bare link lands on, decided ONCE per load. Re-deciding on a
  // silent refresh would yank the reader from Profile to Phone screening the
  // moment a live call finishes under them.
  // Decided from the first record this page holds (from the cache or the read), in the same render.
  const [decidedTab, setDecidedTab] = useState<CandidateTab | null>(null);
  // A host that renders the page unkeyed (no CandidateDetailRoute) moves it to another candidate in place:
  // the last candidate's rounds and tab choice go at once, as the old load cleared them, and the new
  // record (its own key) opens on the loading state.
  const [boundId, setBoundId] = useState(id);
  if (id !== boundId) {
    setBoundId(id);
    setR1Rounds([]);
    setR1RoundsRead(false);
    setDecidedTab(null);
  }
  if (detail && decidedTab === null) setDecidedTab(defaultCandidateTab(detail));
  const defaultTab: CandidateTab = decidedTab ?? "phone";
  const requestedTab: CandidateTab = candidateTabFrom(searchParams.get("tab")) ?? defaultTab;
  // A shared viewer has no Profile tab: `?tab=profile` (or a default of Profile) opens the page's other default.
  const tab: CandidateTab =
    shared && requestedTab === "profile" ? (defaultTab === "profile" ? "phone" : defaultTab) : requestedTab;
  const selectTab = useCallback(
    (next: string) => {
      setSearchParams(
        (prev) => {
          const params = new URLSearchParams(prev);
          // Explicit every way: a reload (or a refreshed default) keeps the place.
          params.set("tab", next);
          return params;
        },
        // Switching tabs is not a navigation: Back leaves the candidate. A
        // replace drops router state unless it is handed on, and the list's
        // address travels in that state.
        { replace: true, state: location.state },
      );
    },
    [setSearchParams, location.state],
  );

  // "Call candidate" in the header drives the phone card's confirmation. The
  // card knows whether a first call can be requested (phone enabled, no cycle
  // yet); it reports that up so the header never offers a call it cannot make.
  const [callAvailable, setCallAvailable] = useState(false);
  const [callRequest, setCallRequest] = useState(0);
  const headerCallRef = useRef<HTMLButtonElement | null>(null);

  // A header action that changes tab, and then has to put focus somewhere IN
  // the tab it opened:
  //   - "Review screening" focuses the Phone screening tab itself, so a keyboard
  //     user is where the content changed rather than stranded on a button that
  //     just vanished (it is hidden while that tab is open);
  //   - "Call candidate" opens the phone card's confirmation on Profile, which
  //     moves focus into the confirmation.
  //
  // Both are keyed on the TAB BEING SHOWN, not on the click: the router
  // applies a search-param change in its own (transition) render, after the
  // click's render has committed. Acting in the click's render would focus
  // the tab that was still selected, or, from `?tab=phone`, focus a button
  // inside the Profile panel while that panel is still `hidden`, where a
  // browser refuses focus and leaves it on the header button.
  const tabsRef = useRef<HTMLDivElement | null>(null);
  // The header's place for the rating summary, once it exists. See `ratingsSlot` below.
  const [ratingsSlot, setRatingsSlot] = useState<HTMLElement | null>(null);
  const [pendingTabAction, setPendingTabAction] = useState<
    { tab: CandidateTab; then: "focus-tab" | "open-call" } | null
  >(null);
  useEffect(() => {
    if (pendingTabAction === null || pendingTabAction.tab !== tab) return;
    if (pendingTabAction.then === "focus-tab") {
      tabsRef.current
        ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
        ?.focus();
    } else {
      setCallRequest((n) => n + 1);
    }
    setPendingTabAction(null);
  }, [pendingTabAction, tab]);

  // Retry: the held record goes (the loading state shows) and it is read again, the tab decided afresh.
  // A move to another candidate mounts a new page (CandidateDetailRoute). The R1 tab only reports a read
  // that worked: another person's verdict must not wait here for it. Dropping the record unmounts the
  // tab, and what it holds is marked old, so it always reads again.
  const load = useCallback(() => {
    if (!id) return;
    setR1Rounds([]);
    setR1RoundsRead(false);
    setDecidedTab(null);
    markOld(appQueryClient.client, queryKeys.candidateSub(queryPrefix, id, "r1"));
    markOld(appQueryClient.client, r1Keys.availability(queryPrefix));
    void appQueryClient.client.resetQueries({ queryKey: queryKeys.candidate(queryPrefix, id), exact: true });
  }, [id, appQueryClient, queryPrefix]);

  /**
   * The role this candidate applied for, resolved to its title.
   *
   * The detail payload carries `role_id` but not the title, and the route does
   * not join roles. `null` until it resolves, and `null` when the id is not in
   * the list — which is a real case, not only an error: an interviewer sees
   * only roles they own, so a candidate on a colleague's role resolves to
   * nothing. The badge is then simply absent, because a WRONG role on a
   * candidate page is worse than no role at all.
   */
  const roleId = detail?.candidate.role_id ?? null;
  // M045 S13: a newer API answers the title with the candidate (`role_title`, by the roles list's own
  // rule, null when this person may not see it); an older API leaves it out, and the list is read.
  const answeredRoleTitle = (detail as { role_title?: unknown } | null)?.role_title;
  // M039: the roles list is not a read a shared viewer may make, so the title is left out for them. The
  // list is the cache's shared roles read (lib/query/candidate-roles.ts, fresh 5 minutes), GUARDED there for an
  // embedded host's adapter without `listRoles`: an empty list, never a throw. A failed read: no title.
  const rolesWanted = Boolean(roleId) && !shared && answeredRoleTitle === undefined;
  const rolesQuery = useRolesQuery(rolesWanted);
  const roleTitle: string | null =
    !roleId || shared
      ? null
      : answeredRoleTitle !== undefined
        ? typeof answeredRoleTitle === "string" ? answeredRoleTitle : null
        : rolesQuery.data?.find((r) => r.id === roleId)?.title ?? null;

  // The candidate's Ashby workflow, for the Phone screening tab's log header and
  // its one action. `null` only when the read says there is no Ashby link.
  // `undefined` while it is unknown, reading or failed: the page then offers no
  // Ashby action, and the log header must not say "Not linked". Guarded as
  // `listRoles` is above. M045 S13: the Profile tab's card shows this same read (`ashbyRead`), so the
  // page asks once, not twice.
  // M045 S14: through the cache (fresh 15 s); a held answer stays over a failed refresh.
  const ashbyQuery = useCandidateAshbyWorkflowQuery(id);
  const ashbyRead: AshbyWorkflowRead = useMemo(
    () =>
      ashbyQuery.data !== undefined
        ? ashbyQuery.data ? { phase: "answered", response: ashbyQuery.data } : { phase: "unsupported" }
        : ashbyQuery.error ? { phase: "failed", error: ashbyQuery.error } : { phase: "loading" },
    [ashbyQuery.data, ashbyQuery.error],
  );
  const ashbyWorkflow: AshbyCandidateWorkflow | null | undefined = ashbyWorkflowOf(ashbyRead);

  // ONE attempt list for the page, shared by the Profile rail and the Phone
  // screening tab's call recordings. Each copy is mounted only while its tab is
  // open (one player at a time), so self-loading copies would refetch on every
  // tab switch. Asked for together with the record, so it is there one answer
  // sooner; reset whenever the candidate changes.
  const phoneAttempts = usePhoneAttemptHistory(id ?? "", Boolean(id));

  // Silent refresh: re-read the candidate (its session list feeds the Phone
  // screening tab) without unmounting the page. Used when a live call completes.
  // The record is read again in place; a failure keeps the view (see `error` above).
  const refresh = useCallback(() => {
    if (!id) return;
    void appQueryClient.client.invalidateQueries({ queryKey: queryKeys.candidate(queryPrefix, id), exact: true });
  }, [id, appQueryClient, queryPrefix]);

  if (error)
    return (
      <CandidateShell variant="inset">
        <CandidateErrorState message={error} onRetry={() => { load(); phoneAttempts.reload(); }} />
      </CandidateShell>
    );
  if (!detail)
    return (
      <CandidateShell variant="inset">
        <CandidateLoadingState label="Loading candidate…" />
      </CandidateShell>
    );

  const { candidate, sessions, assessments } = detail;
  const decisionBlocked = candidate.decision_use_blocked_at != null;
  // The list's derivation (stored status + phone progress from GET /:id), so
  // the header, the Profile field and the list row say the same words.
  // C3: the NEWEST phone assessment (the API orders by created_at desc; an R1
  // role-play result says nothing about the phone screen) was graded
  // `insufficient` (a thin call): it never rejects or advances the candidate,
  // and an Ashby card written for it since request 2A opens with a thin line, so the
  // phone card recommends a re-screen. Never while an appeal blocks decision use.
  const latestAssessment = latestScreeningAssessment(assessments, sessions);
  const rescreenRecommended = !decisionBlocked && isEvidenceInsufficient(latestAssessment);
  // An "Abandoned: dropped before screening" cycle (0125) says WHY in its
  // detail line: the held assessment's evidence reason, in words.
  const displayStatus = candidateDisplayStatus({
    ...candidate,
    evidence_reason: isEvidenceInsufficient(latestAssessment) ? latestAssessment?.evidence_reason ?? null : null,
  });

  /**
   * The header's call figures, all from ONE session: the LONGEST by what is
   * known about it, not the latest (a call that died at the consent gate
   * after nine seconds must not stand for a seven-minute screen). A phone
   * session reads "Recorded 1m 11s across 2 calls", with "on the call" only
   * when every leg's end is known; `duration_sec` is never shown for it,
   * because it leaves out a dropped leg whose end nobody observed and so
   * contradicts the recordings (M013 S02). `null` when nothing has a known
   * length, so no badge claims a zero-length call.
   */
  const headline = headlineCallFacts(sessions);

  /**
   * A phone screening to review: a completed phone session (its transcript and
   * recording) or a phone assessment. The Phone screening tab renders either;
   * without both it only says there is nothing yet, which is not worth a primary
   * action. An R1 interview is not one: it has its own tab.
   */
  const reviewable = hasPhoneReview(detail);
  // The compact header goes with the workspace, which needs a completed phone
  // session: an R1 session is not in it, so R1 alone leaves the empty state.
  const reviewing =
    tab === "phone"
    && sessions.some((session) => session.status === "completed" && session.interview_round_id == null);
  const ashbyUrl = ashbyDecisionUrl(ashbyWorkflow);

  let primaryAction: ReactNode = null;
  if (reviewable) {
    if (tab === "phone") {
      // While an appeal blocks decision use, the page invites no decision. A shared viewer decides
      // nothing and leaves for nowhere, so no Ashby link either.
      if (ashbyUrl && !decisionBlocked && !shared) {
        primaryAction = (
          <>
            <p className="text-right text-label leading-[1.125rem] text-ink-secondary">
              The decision is made in Ashby.
              <br />
              This page is the evidence.
            </p>
            <a
              href={ashbyUrl}
              target="_blank"
              rel="noreferrer"
              className={buttonClass("primary", "md")}
            >
              Open in Ashby to decide
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
          </>
        );
      }
    } else {
      primaryAction = (
        <CandidateButton
          variant="primary"
          onClick={() => {
            selectTab("phone");
            setPendingTabAction({ tab: "phone", then: "focus-tab" });
          }}
        >
          Review screening
        </CandidateButton>
      );
    }
  } else if (callAvailable && !shared) {
    primaryAction = (
      <CandidateButton
        ref={headerCallRef}
        variant="primary"
        onClick={() => {
          // The confirmation lives in the phone card on Profile, and is
          // opened once that tab is actually showing (see pendingTabAction).
          selectTab("profile");
          setPendingTabAction({ tab: "profile", then: "open-call" });
        }}
      >
        Call candidate
      </CandidateButton>
    );
  }

  // One figure per pipeline. Hidden with the phone score while an appeal blocks decision use.
  const r1Line = decisionBlocked ? null : r1ResultLine(r1Rounds);
  // A verdict, so it reads as it does on the R1 tab below it.
  const r1ResultOf = r1ResultRound(r1Rounds);
  const r1LineFamily = verdictFamily(r1ResultOf ? r1RoundResultView(r1ResultOf).recommendation : null);
  const r1LineShade = r1LineFamily ? FAMILY_CLASSES[r1LineFamily].text : "text-ink-secondary";
  // The rounds answer after this header has painted. The line would then widen the facts under it, and
  // that can wrap them or take the rating summary out of the name row, so the panes would jump. Its room
  // is kept from the first paint for anyone with an R1 session, while the read is out. 192px holds the
  // widest line there can be (with room for text drawn at 0.8, `.app-scale-80`, which runs a little wider), "R1 role-play: Borderline 100 (AI)", and 16px is its line's height: empty,
  // the span is 0px tall, so where it wraps onto a line of its own that line would grow when the words
  // arrive. Once the read has answered, only a line keeps it: a blank 192px wide would hold the summary
  // out of the name row for as long as the page is open, and an unscored round is the common case. Giving
  // it back is the one move at load; the header measures the summary's fit again on that commit.
  const r1LineInCompactHeader =
    reviewing && (r1Line !== null || (!decisionBlocked && !r1RoundsRead && hasR1Session(detail)));

  // The list hands over the address it was on, so Back returns to the same page
  // of the same filter. Only a query string is taken from router state.
  const listSearch = (location.state as { listSearch?: unknown } | null)?.listSearch;
  const backToList = typeof listSearch === "string" && listSearch.startsWith("?")
    ? `/candidates${listSearch}`
    : "/candidates";

  // "Next not reviewed" (owner-approved sample, 2026-12-10): the list the reviewer came from, as it handed
  // it over in router state (none from a bare link, and then no link). This candidate's own state is the
  // page's, so a mark made here counts at once and travels on to the next page. As on the list (the API's
  // `phoneReviewState`), a candidate is one to review only with a judged screening and no appeal blocking
  // decision use; any other one ("—" on the list) is only ever taken out of the queue, never put in.
  const handedQueue = shared ? null : reviewQueueFrom(location.state);
  const marksShown = sessionsCarryReviewMark(sessions);
  const listJudged = latestAssessment ? sessions.find((session) => session.id === latestAssessment.session_id) : undefined;
  const currentReviewable = Boolean(listJudged) && !decisionBlocked;
  const currentReviewed = Boolean(listJudged?.review_mark);
  const reviewQueue = handedQueue && marksShown
    ? withReviewMark(handedQueue, candidate.id, currentReviewable ? currentReviewed : true)
    : handedQueue;
  const nextReviewId = reviewQueue ? nextNotReviewed(reviewQueue, candidate.id) : null;
  const othersLeft = reviewQueue ? othersNotReviewed(reviewQueue, candidate.id) : { count: 0, atLeast: false };
  const listState = { listSearch: typeof listSearch === "string" ? listSearch : undefined, reviewQueue };
  // Server mode (design 3d): the list handed over its query, not its ids. A history entry that still
  // holds the id lists (pull request 551's shape) keeps the walk above; with neither there is no link, as before.
  const handedListQuery = shared || handedQueue ? null : listQueryFrom(location.state);
  const serverWalk = serverListMode && handedListQuery !== null && marksShown;

  // `type-dense`: every text on this page one step down the type scale (index.css), owner 2026-12-08.
  // The 80% look (owner, 2026-12-08) now comes from the shell the page sits in (`.app-scale-80`, index.css,
  // 2026-12-10), which caps the column where this page's own cap was. `data-page-scale` marks the column.
  return (
    <CandidateShell variant="inset" className="type-dense">
      <div data-page-scale="">
      {shared && fromBucket && (
        <Link
          to={`/buckets/${fromBucket}`}
          className="mb-3 inline-flex min-h-11 items-center gap-1 text-sm text-[var(--c-ink-secondary)] hover:text-[var(--c-ink)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)]"
        >
          ← Back to the bucket
        </Link>
      )}
      {!shared && (
        <Link
          to={backToList}
          className={cx(
            "inline-flex items-center gap-1 text-[var(--c-ink-secondary)] hover:text-[var(--c-ink)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)]",
            reviewing ? "min-h-6 text-meta" : "mb-3 min-h-11 text-sm",
          )}
        >
          ← Back to candidates
        </Link>
      )}

      <CandidateHeader
        compact={reviewing}
        onRatingsSlot={setRatingsSlot}
        title={candidateDisplayName(candidate.name)}
        description={candidate.email ?? undefined}
        // Directly under the name, above the tabs: where the candidate is
        // (status, in its token colour), which role, how long the call ran,
        // how much the candidate said. The status used to sit in the action
        // row beside the buttons, where it read as one more control.
        meta={
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <StatusBadge tone={displayStatus.tone}>
              <span title={displayStatus.title}>{displayStatus.label}</span>
            </StatusBadge>
            {/* 0171: "Mark reviewed" for the phone screening on screen, right after the status. */}
            {tab === "phone" && (
              <PhoneReviewMark
                sessions={sessions}
                sessionId={reviewSessionId}
                defaultSessionId={latestAssessment?.session_id ?? null}
                reviewerId={me.userId || null}
                canMark={!shared && hasFullAccess(me.role)}
                onChange={takeReviewMark}
              />
            )}
            {tab === "phone" && reviewQueue && marksShown && (
              <NextNotReviewed
                next={nextReviewId ? { to: `/candidates/${encodeURIComponent(nextReviewId)}?tab=phone`, state: listState } : null}
                others={othersLeft.count}
                othersAtLeast={othersLeft.atLeast}
                currentOpen={reviewQueue.open.includes(candidate.id)}
                list={{ to: backToList }}
              />
            )}
            {tab === "phone" && serverWalk && handedListQuery !== null && (
              <CandidateServerNextNotReviewed
                listQuery={handedListQuery}
                listSearch={typeof listSearch === "string" ? listSearch : undefined}
                currentId={candidate.id}
                refreshKey={`${currentReviewable}:${currentReviewed}`}
                list={{ to: backToList }}
              />
            )}
            {/* The tooltip's phone facts as visible text: why the cycle ended,
                how often the phone was reached and when, for keyboard, touch
                and screen-reader users too. */}
            {displayStatus.detail && (
              <span data-phone-status-detail="" className="text-meta text-[var(--c-ink-secondary)]">
                {displayStatus.detail}
              </span>
            )}
            {/* M017: "Resume parsing" / "Phone parsing", after the status and
                its own detail; nothing on an API without the field. */}
            <IntakeBadge value={candidate.intake_type} />
            <LeadLaneBadge lane={candidate.lead_lane} />
            {r1LineInCompactHeader && (
              <span data-header-r1-line="" className={`inline-block min-h-4 min-w-[12rem] text-meta ${r1LineShade}`}>{r1Line}</span>
            )}
            <CandidateHeadlineFacts
              // On this tab the log header prints the role and the length.
              roleTitle={reviewing ? null : roleTitle}
              callSeconds={reviewing ? null : (headline?.callSeconds ?? null)}
              recordedSeconds={reviewing ? null : (headline?.recordedSeconds ?? null)}
              recordedCalls={reviewing ? null : (headline?.recordedCalls ?? null)}
              recordedUnknownCalls={reviewing ? null : (headline?.recordedUnknownCalls ?? null)}
              // From THE SAME session as the length, or the two figures
              // describe different calls while sitting side by side. On Phone
              // screening the log header describes the SELECTED session, which need not be
              // the longest, so this figure goes with the length it belongs to.
              candidateWords={reviewing ? null : (headline?.candidateWords ?? null)}
            />
          </div>
        }
        actions={
          <>
            {!shared && <AddToBucketOne candidateId={candidate.id} onChanged={bumpBuckets} />}
            {!shared && <ExportReportButton detail={detail} roleTitle={roleTitle} role={me.role} />}
            {primaryAction}
          </>
        }
        // The score is the page's most important number: top right, under
        // the actions, hidden while an appeal blocks decision use. On Phone
        // screening the reasoning pane carries it, against the session it belongs to.
        aside={
          decisionBlocked || reviewing ? undefined : (
            <div className="flex flex-col gap-1 sm:items-end">
              <HeaderScore assessments={assessments} sessions={sessions} />
              {r1Line && <p className={`text-label ${r1LineShade}`}>{r1Line}</p>}
            </div>
          )
        }
      />

      {decisionBlocked && <DecisionBlockedBanner />}

      <BucketFeedback
        candidateId={candidate.id}
        candidateName={candidateDisplayName(candidate.name)}
        shared={shared}
        fromBucket={fromBucket}
        refreshKey={bucketTick}
      />

      <div ref={tabsRef} className="mt-6">
        <Tabs
          ariaLabel="Candidate sections"
          selectedId={tab}
          onSelect={selectTab}
          items={[
            {
              id: "phone",
              label: "Phone screening",
              panel: (
                <>
                <TranscriptionSyncWorkspace
                  sessions={sessions}
                  assessments={assessments}
                  blocked={decisionBlocked}
                  // M013 S02: a phone session lists every leg with its own player.
                  candidateId={candidate.id}
                  // The panel stays mounted when another tab opens, and the header
                  // above changes height with the tab.
                  active={tab === "phone"}
                  candidateName={candidate.name}
                  // A shared viewer cannot look the title up, so the log header drops the cell.
                  roleTitle={shared ? undefined : roleTitle}
                  ashbyWorkflow={ashbyWorkflow}
                  resumeFacts={candidate.parsed}
                  // Between a change of address and its read this page still holds the last
                  // candidate, and none of their figures may stand in the next one's header.
                  ratingsSlot={candidate.id === id ? ratingsSlot : null}
                  onSelectedSessionChange={setReviewSessionId}
                  initialSessionId={latestAssessment?.session_id ?? null}
                  // 0171: Transcript | Notes, only on an API that answers phone notes (its sessions carry
                  // review_mark). The rule of a note: no write for a viewer or a shared viewer.
                  notes={sessionsCarryReviewMark(sessions)
                    ? { reviewerId: me.userId || null, mayAdd: !shared && hasFullAccess(me.role) }
                    : undefined}
                  // Mounted only while this is the open tab (and the Profile
                  // copy only while Profile is): one player on the page at a
                  // time, and switching tabs unmounts the <audio>, so nothing
                  // keeps playing in a hidden panel. The list itself is the
                  // shared `phoneAttempts`, so remounting never refetches.
                  callRecordings={
                    tab === "phone" ? (
                      <PhoneAttemptHistory
                        candidateId={candidate.id}
                        role={me.role}
                        source={phoneAttempts}
                        title="Call recordings"
                        description="Calls that ended before a screening completed, including at the consent step. Recordings play here on request."
                      />
                    ) : null
                  }
                />
                {/* M047: Hiku's own reading of the call, below the transcript and scorecard. Admins and interviewers, and
                    read only while this tab is open (the panel stays mounted when another tab opens). */}
                <HikuReviewPanel
                  candidateId={candidate.id}
                  enabled={tab === "phone" && !shared && hasFullAccess(me.role) && candidate.id === id}
                />
                </>
              ),
            },
            {
              id: "r1",
              label: "R1 interview",
              panel: (
                // Renders nothing for a viewer until a round exists, or on a server
                // with no R1 and no round: a tab still says what is there.
                <R1Section
                  candidateId={candidate.id}
                  candidateName={candidate.name}
                  role={me.role}
                  userId={me.userId || null}
                  decisionBlocked={decisionBlocked}
                  onRoundsChange={takeR1Rounds}
                  onRoundsFailed={r1RoundsFailed}
                  empty={<EmptyPanel title="No R1 round has been sent yet." />}
                />
              ),
            },
            // M039: no Profile for a shared viewer (contact details, notes, every HR action).
            ...(shared ? [] : [{
              id: "profile",
              label: "Profile",
              panel: (
                <ProfileTab
                  candidate={candidate}
                  sessions={sessions}
                  phoneRole={me.role}
                  legacyBrowserScreening={me.legacyBrowserScreeningEnabled !== false}
                  phoneAttempts={phoneAttempts}
                  ashbyRead={ashbyRead}
                  showPhoneAttempts={tab === "profile"}
                  onSessionCompleted={refresh}
                  callInHeader={!reviewable}
                  callRequest={callRequest}
                  headerCallRef={headerCallRef}
                  onCallAvailableChange={setCallAvailable}
                  rescreenRecommendation={rescreenRecommended ? evidenceHoldReason(latestAssessment!) : null}
                />
              ),
            }]),
          ]}
        />
      </div>
      </div>
    </CandidateShell>
  );
}

/* ── Live call relevance ────────────────────────────────────────────── */

/**
 * Session statuses that mean a call is set up or running: an invite waiting
 * for the candidate (`created`, `waiting`) or a conversation in progress.
 * `call_sessions.status` vocabulary: status.ts. An open phone interview that
 * waits for its next call (`between_calls`, 0269) is not running.
 */
const LIVE_SESSION_STATUSES: ReadonlySet<string> = new Set(["created", "waiting", "in_progress"]);

/**
 * Should the Live call panel be on the page at all?
 *
 * The panel used to be permanent, so every candidate page carried a large
 * "No active call" box beside the invite card, including for candidates
 * screened weeks ago. It is only worth its space while a call is live or
 * has just happened here, so it mounts when:
 *   1. the candidate's sessions already include a live one, or
 *   2. a NEW session is inserted for this candidate while the page is open
 *      (an invite created from this page, or the dialler placing the call).
 *
 * (2) is the panel's own "auto-activate on a new session" behaviour, kept by
 * watching the same Realtime INSERT it subscribes to, on a channel of our
 * own (a shared topic name would let one `removeChannel` tear down the
 * other's subscription). Once mounted it STAYS mounted for this page view:
 * the "Call ended / Scoring the conversation" state after a call, and the
 * refresh it triggers, are the panel's behaviour when a call exists.
 *
 * EVERY SUBSCRIPTION GETS ITS OWN TOPIC. realtime-js `channel(topic)` hands
 * back the EXISTING channel when one with that topic is still registered, and
 * `removeChannel` only unregisters it once the leave round-trip finishes. So
 * on a fast remount (StrictMode's mount, unmount, mount in development, or
 * leaving and re-entering the page) the second effect got the first effect's
 * channel while it was still leaving, subscribed to a dying channel, and the
 * watch never fired. A per-subscription sequence number makes each topic
 * new. The table, schema and filter are unchanged; the watch stays read-only.
 */
let liveWatchSeq = 0;

function useLiveCallRelevant(
  candidateId: string,
  sessions: CandidateDetail["sessions"],
): boolean {
  const payloadLive = sessions.some(
    (session) => LIVE_SESSION_STATUSES.has(session.status) && session.between_calls !== true,
  );
  const [latched, setLatched] = useState(false);

  useEffect(() => {
    if (payloadLive) setLatched(true);
  }, [payloadLive]);

  useEffect(() => {
    liveWatchSeq += 1;
    const channel = supabase
      .channel(`candidate-live-watch:${candidateId}:${liveWatchSeq}`)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "screening_v2",
          table: "call_sessions",
          filter: `candidate_id=eq.${candidateId}`,
        },
        () => setLatched(true),
      )
      .subscribe();
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [candidateId]);

  return payloadLive || latched;
}

/* ── Profile tab ────────────────────────────────────────────────────── */

function ProfileTab({
  candidate,
  sessions,
  phoneRole,
  legacyBrowserScreening,
  phoneAttempts,
  ashbyRead,
  showPhoneAttempts,
  onSessionCompleted,
  callInHeader,
  callRequest,
  headerCallRef,
  onCallAvailableChange,
  rescreenRecommendation = null,
}: {
  candidate: CandidateDetail["candidate"];
  sessions: CandidateDetail["sessions"];
  phoneRole: MeResponse["role"];
  /**
   * PR-L: false once the API reports the legacy browser screening lane retired.
   * Hides the "Browser voice screening" card (and with it the Create invite
   * action). The Live call panel is NOT tied to this: it stays for any call
   * that is still live, which is how an already-started legacy session drains.
   */
  legacyBrowserScreening: boolean;
  /** The page's shared attempt list (see `usePhoneAttemptHistory`). */
  phoneAttempts: PhoneAttemptHistorySource;
  /** M045 S13: the page's read of the Ashby workflow, shown by the card (no second request). */
  ashbyRead: AshbyWorkflowRead;
  /** False while another tab is open: unmounts the player (see the page). */
  showPhoneAttempts: boolean;
  onSessionCompleted?: () => void;
  callInHeader: boolean;
  callRequest: number;
  headerCallRef: RefObject<HTMLButtonElement | null>;
  onCallAvailableChange: (available: boolean) => void;
  /** C3: why the latest scorecard is held for evidence, or null when it is not. */
  rescreenRecommendation?: string | null;
}) {
  // 0206: the TA feedback section is shown to a staff interviewer or admin while Calibration is on.
  const calibrationOn = calibrationEnabledFor(useAuthMe());
  const liveCallRelevant = useLiveCallRelevant(candidate.id, sessions);
  return (
    // Two columns, not one short card beside a six-card stack. The slim left
    // rail holds who the person is (profile) and the notes; the wide column
    // holds the acting surfaces and the evidence behind them, top to bottom:
    // the call cards, the phone cycle, call attempts + screening sessions, the
    // Ashby pipeline, appeals. Below `lg` it is one stack with the wide
    // column first. The rail is deliberately NOT sticky: notes grow, and a
    // sticky box taller than the viewport cannot be scrolled to its end.
    <div className="grid grid-cols-1 gap-4 sm:gap-6 lg:grid-cols-12 lg:items-start">
      <div className="order-2 space-y-4 lg:order-1 lg:col-span-4">
        <CandidateProfileCard candidate={candidate} className="p-4 sm:p-5" />

        <NotesSection candidateId={candidate.id} />
      </div>

      <div className="order-1 space-y-4 sm:space-y-6 lg:order-2 lg:col-span-8">
        {/* Both call cards are frozen components; neither is modified. The
            Live call panel joins the invite card only while a call is live
            or has just happened on this page (useLiveCallRelevant); the rest
            of the time the invite card has the row to itself. With the legacy
            lane retired (PR-L) the invite card is not rendered at all; the
            Live call panel then takes the row on its own, and the row is
            absent when nothing is live. */}
        {(legacyBrowserScreening || liveCallRelevant) && (
          <div
            className={cx(
              "grid gap-4",
              legacyBrowserScreening
                && liveCallRelevant
                && "sm:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] sm:items-start",
            )}
          >
            {legacyBrowserScreening && (
              <div className="min-w-0">
                <LiveKitCallCard
                  candidateId={candidate.id}
                  candidateName={candidate.name}
                />
              </div>
            )}
            {liveCallRelevant && (
              <div className="min-w-0">
                <LiveCallPanel
                  candidateId={candidate.id}
                  candidateName={candidate.name || undefined}
                  onSessionCompleted={onSessionCompleted}
                  betweenCallsIds={sessions.filter((s) => s.between_calls === true).map((s) => s.id)}
                />
              </div>
            )}
          </div>
        )}

        {hasFullAccess(phoneRole) && (
          <PhoneCycleCard
            candidateId={candidate.id}
            callInHeader={callInHeader}
            callRequest={callRequest}
            headerCallRef={headerCallRef}
            onCallAvailableChange={onCallAvailableChange}
            rescreenRecommendation={rescreenRecommendation}
          />
        )}

        {/* Call attempts and screening sessions: side by side from `xl`, where
            the wide column is ~700px (two ~340px cards), stacked below that.
            Equal-height cards (`h-full`) so the pair shares one bottom edge;
            each long list scrolls inside its own card (boundList), so the pair
            never stretches the column. Same edges and rhythm as its siblings. */}
        <div
          data-overview-evidence=""
          className="grid grid-cols-1 gap-4 sm:gap-6 xl:grid-cols-2 xl:items-stretch"
        >
          {showPhoneAttempts && (
            <div className="min-w-0 [&>*]:h-full">
              <PhoneAttemptHistory
                candidateId={candidate.id}
                role={phoneRole}
                source={phoneAttempts}
                className="h-full p-4 sm:p-5"
              />
            </div>
          )}
          <div className="min-w-0 [&>*]:h-full">
            <SessionsSummary sessions={sessions} className="h-full p-4 sm:p-5" />
          </div>
        </div>

        {/* M050: Christy's WhatsApp messages before her calls, read only. Renders nothing for a
            candidate with no WhatsApp thread, and never for a shared viewer (no Profile tab). */}
        <WhatsAppPanel candidateId={candidate.id} />

        {/* Read-only Ashby pipeline status. Renders nothing for a candidate
            with no Ashby application link. */}
        <AshbyWorkflowCard source={{ kind: "candidate", candidateId: candidate.id }} read={ashbyRead} />

        {/* 0206: the TA's decision and reasons from Ashby, next to our bot's verdict. Only for a staff
            interviewer or admin while the Calibration page is on; nothing at all without a covered
            application. */}
        <TaFeedbackCard candidateId={candidate.id} enabled={calibrationOn} />

        <AppealsSection candidateId={candidate.id} sessions={sessions} />
      </div>
    </div>
  );
}

/**
 * The booking advisory, preserved word for word.
 *
 * It is a truth claim — booking a slot promises nothing, admission does —
 * so it stays in the DOM in full and is read in full by a screen reader. It
 * is only laid out as one 12px line and carried in `title`, so the operator
 * can read the whole sentence on hover without a paragraph of chrome above
 * every picker.
 */
const SLOT_ADVISORY_NEW =
  "Choose an IST slot. Availability is advisory; a call still needs an open calling window and a free line.";
const SLOT_ADVISORY_EXISTING =
  "Choose an IST slot. Availability is advisory; a call still needs an open calling window and a free line.";

function cycleLabel(cycle: PhoneScreeningCycle): string {
  return cycle.cycle_number == null ? "Screening cycle" : `Screening cycle ${cycle.cycle_number}`;
}

const RESCREEN_REASONS: Array<{ value: PhoneRescreenReason; label: string }> = [
  { value: "candidate_requested", label: "Candidate requested another screen" },
  { value: "incomplete_screening", label: "Screening was incomplete" },
  { value: "technical_issue", label: "Technical issue" },
  { value: "role_changed", label: "Role changed" },
  { value: "quality_review", label: "Quality review" },
];

/** "63807 29078", "063807…" or "+91 63807…" as the "+91…" form the server takes; anything else as typed. */
function indianMobile(typed: string): string {
  const digits = typed.replace(/[\s().-]/g, "");
  const local = /^(?:\+?91|0)?([6-9]\d{9})$/.exec(digits);
  return local ? `+91${local[1]}` : typed.trim();
}

function PhoneCycleCard({
  candidateId,
  callInHeader = false,
  callRequest = 0,
  headerCallRef,
  onCallAvailableChange,
  rescreenRecommendation = null,
}: {
  candidateId: string;
  /**
   * The page header is offering "Call candidate" (nothing to review yet), so
   * this card does not repeat the button: one call action on the page.
   */
  callInHeader?: boolean;
  /** Incremented by the header's "Call candidate": open the confirmation. */
  callRequest?: number;
  /** The header button, so a cancelled confirmation returns focus to it. */
  headerCallRef?: RefObject<HTMLButtonElement | null>;
  /** Whether a first call can be requested right now (enabled, no cycle). */
  onCallAvailableChange?: (available: boolean) => void;
  /**
   * C3: the latest scorecard is a thin call (too little interview evidence);
   * this is the plain-language reason. The card then recommends a re-screen with reason
   * `technical_issue` through the existing HR request — never automatically.
   */
  rescreenRecommendation?: string | null;
}) {
  const headingId = useId();
  // M045 S14: the cycle history through the cache. The read is AUDITED (a row per read), so it is read on
  // every visit as before, one audit row per real view, and never on focus; the last history shows while
  // it reads. The error state is the last read's, as before: shown once a read has failed and none is out.
  const queryPrefix = useQueryPrefix();
  const appQueryClient = useAppQueryClient();
  const cyclesQuery = useCandidatePhoneCyclesQuery(candidateId);
  const data = cyclesQuery.data ?? null;
  const error: string | null = cyclesQuery.isError && !cyclesQuery.isFetching ? cyclesQuery.error.message : null;
  // Starts empty on purpose: a preselected reason recorded every hasty re-screen
  // as "Candidate requested another screen".
  const [reason, setReason] = useState<PhoneRescreenReason | "">("");
  const [confirming, setConfirming] = useState(false);
  const confirmTriggerRef = useRef<HTMLButtonElement | null>(null);
  const confirmDialogRef = useRef<HTMLDivElement | null>(null);
  // Whichever control opened the confirmation (this card's trigger or the
  // header's), so Escape and Cancel hand focus back to the same place.
  const confirmReturnRef = useRef<HTMLElement | null>(null);
  const closeConfirm = useCallback(() => {
    setConfirming(false);
    (confirmReturnRef.current ?? confirmTriggerRef.current)?.focus();
  }, []);
  // A non-modal inline dialog still owes keyboard users the basics: focus
  // moves in when it opens, Escape closes it, and focus returns to the
  // control that opened it.
  useEffect(() => {
    if (!confirming) return;
    const dialog = confirmDialogRef.current;
    dialog?.querySelector<HTMLElement>("button")?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeConfirm();
      }
    };
    dialog?.addEventListener("keydown", onKeyDown);
    return () => dialog?.removeEventListener("keydown", onKeyDown);
  }, [confirming, closeConfirm]);
  const [requesting, setRequesting] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [phone, setPhone] = useState("");
  const [slotDate, setSlotDate] = useState<IstDate>(() => istToday());
  const [selectedSlot, setSelectedSlot] = useState<PhoneSlot | null>(null);
  // The slot grid is ~26 rows; it lives behind a button so the page stays
  // about the candidate until someone actually decides to book.
  const [slotDialogOpen, setSlotDialogOpen] = useState(false);
  // Captured explicitly rather than read from document.activeElement: Safari
  // and Firefox do not focus a button on mouse click, so the heuristic would
  // hand focus back to <body>. Mirrors `confirmTriggerRef` above.
  // ONE ref, because only ONE trigger is ever mounted: the two live in
  // opposite arms of a single ternary. Selecting between two refs on a
  // different predicate (`current?.appointment`) left `.current` null in the
  // most ordinary state — a cycle requested with nothing booked yet — so focus
  // returned nowhere, which is the exact failure the ref exists to prevent.
  const slotTriggerRef = useRef<HTMLButtonElement | null>(null);

  const [savingAppointment, setSavingAppointment] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  // A disabled phone deployment is a truthful empty state, while a transient projection failure remains
  // visibly retryable (Retry reads again).
  const refetchCycles = cyclesQuery.refetch;
  const load = useCallback(() => {
    void refetchCycles();
  }, [refetchCycles]);
  // After a write here: the card reads again as before, and (design 4d) the record and every list read
  // are marked stale for the next visit.
  const markWritten = useCallback(() => {
    markCandidateWritten(appQueryClient.client, queryPrefix, candidateId);
  }, [appQueryClient, queryPrefix, candidateId]);
  const reloadAfterWrite = useCallback(() => {
    load();
    markWritten();
  }, [load, markWritten]);

  const current = data?.cycles.find((cycle) => cycle.cycle_number === data.current_cycle)
    ?? data?.cycles[0]
    ?? null;

  // Close when booking stops being offered. A refetch can turn the cycle
  // terminal while the dialog is open; leaving it up means confirming would
  // POST a schedule for a cycle that no longer accepts one. Keyed on the same
  // predicate that renders the triggers — an unmount-only cleanup would be a
  // no-op on an already-dead component, which is not the case it guards.
  const canSchedule = data
    ? data.cycles.length === 0 || !current || current.terminal_at === null
    : false;
  useEffect(() => {
    if (canSchedule) return;
    setSlotDialogOpen(false);
    setSelectedSlot(null);
  }, [canSchedule]);
  // They got in touch after their calls were over and asked for no call yet:
  // nothing dials that round, so the team can still start one.
  const waitingForCallRequest = current?.state === "eligible" && current.terminal_at === null
    && current.state_reason === "inbound_waiting";
  const canRescreen = current != null
    && (waitingForCallRequest || (current.terminal_at != null
      && ["completed", "failed", "abandoned_no_answer", "cancelled", "wrong_number"].includes(current.state)));
  const requiresVerification = current?.state === "wrong_number";
  // M017: cancelled after a second identity mismatch on an Ashby number.
  // Re-screen stays available, with the verify box above it.
  const identityUnconfirmed = current?.state === "cancelled"
    && current.state_reason === "identity_unconfirmed";
  // A first call that cannot start because there is no usable number (none in
  // Ashby, or another candidate already has it). No reason at all means a saved
  // number is still being checked; the box stays, so a check that failed can be
  // asked for again.
  const numberMissing = current?.state === "pending_prereqs" && current.terminal_at === null
    && (current.state_reason === "phone_invalid" || current.state_reason === null);
  const numberBeingChecked = numberMissing && current?.state_reason === null;
  // C8 (0114): held as a same-role duplicate application; never dialled
  // until a recruiter releases it.
  const duplicateHold = isDuplicateApplicationHold(current);

  // A first call can be requested: the deployment is on and no cycle exists.
  const callAvailable = data !== null && data.enabled && data.cycles.length === 0;
  useEffect(() => {
    onCallAvailableChange?.(callAvailable);
  }, [callAvailable, onCallAvailableChange]);
  const showCardCallTrigger = !(callInHeader && callAvailable);

  // The header's "Call candidate" opens THIS card's confirmation step. The
  // ref starts at the current count so mounting never opens it by itself.
  const handledCallRequest = useRef(callRequest);
  useEffect(() => {
    if (callRequest === handledCallRequest.current) return;
    handledCallRequest.current = callRequest;
    if (!callAvailable) return;
    confirmReturnRef.current = headerCallRef?.current ?? null;
    setMessage(null);
    if (confirming) {
      // Already open: just bring focus back into it.
      confirmDialogRef.current?.querySelector<HTMLElement>("button")?.focus();
    } else {
      setConfirming(true);
    }
  }, [callRequest, callAvailable, confirming, headerCallRef]);

  async function requestInitialCall() {
    setRequesting(true);
    setMessage(null);
    try {
      const result = await api.requestCandidatePhoneCall(candidateId);
      setConfirming(false);
      setMessage(result.status === "already_requested"
        ? "A phone screening is already queued or in progress."
        : "Phone screening requested. It will be called in an open calling window when capacity allows. No time is promised.");
      reloadAfterWrite();
    } catch (e) {
      // The answer may be lost after the write was done, so the next visit asks again.
      markWritten();
      if (e instanceof ApiError && duplicateHoldErrorMessage(e.message)) {
        // The request created (or adopted) the engagement and ensure HELD it,
        // so close the confirmation and re-read: the card then shows the hold
        // and its Release action.
        setConfirming(false);
        setMessage(duplicateHoldErrorMessage(e.message));
        reloadAfterWrite();
      } else if (e instanceof ApiError && e.message === "not_phone_screened") {
        // A public R1 booking import is never phone-screened, so the refusal
        // is permanent: close the confirmation and say why. No re-read, as
        // nothing on the card changed.
        setConfirming(false);
        setMessage(phoneErrorMessage(e));
      } else {
        setMessage(e instanceof ApiError ? e.message : "The phone screening could not be requested.");
      }
    } finally {
      setRequesting(false);
    }
  }

  async function releaseDuplicateHold() {
    setReleasing(true);
    setMessage(null);
    try {
      const result = await api.releaseCandidatePhoneDuplicateHold(candidateId);
      setMessage(result.prerequisite_status === "eligible" || result.prerequisite_status === "scheduled_next_window"
        ? "Hold released. The screening will be called in an open calling window when capacity allows. No time is promised."
        : "Hold released. The screening is still waiting on another prerequisite before it can be called.");
      reloadAfterWrite();
    } catch (e) {
      markWritten();
      setMessage(e instanceof ApiError
        ? duplicateHoldErrorMessage(e.message) ?? e.message
        : "The hold could not be released.");
    } finally {
      setReleasing(false);
    }
  }

  async function requestRescreen(override?: PhoneRescreenReason) {
    const chosen = override ?? reason;
    if (!chosen) return;
    setRequesting(true);
    setMessage(null);
    try {
      const requestId = `ui-${crypto.randomUUID()}`;
      const result = await api.requestPhoneRescreen(candidateId, { request_id: requestId, reason: chosen });
      setMessage(result.status === "already_requested"
        ? "That re-screen request was already accepted."
        : `Re-screen cycle ${result.cycle_number ?? ""} requested. It will be called in an open calling window when capacity allows. No time is promised.`);
      reloadAfterWrite();
    } catch (e) {
      markWritten();
      setMessage(e instanceof ApiError ? e.message : "The re-screen request could not be created.");
    } finally {
      setRequesting(false);
    }
  }

  async function saveAppointment() {
    if (!selectedSlot) return;
    setSavingAppointment(true);
    setMessage(null);
    try {
      if (current?.appointment?.appointment_id && current.appointment.version != null) {
        await api.rescheduleCandidatePhoneAppointment(candidateId, current.appointment.appointment_id, {
          starts_at: selectedSlot.starts_at,
          ends_at: selectedSlot.ends_at,
          version: current.appointment.version,
        });
        setMessage("Appointment moved. The previous slot has been superseded.");
      } else {
        const result = await api.scheduleCandidatePhoneAppointment(candidateId, {
          starts_at: selectedSlot.starts_at,
          ends_at: selectedSlot.ends_at,
        });
        setMessage(result.prereqs_pending
          ? "Appointment booked, but prerequisites are still pending; no dial is promised until admission re-checks them."
          : "Appointment booked. The call still needs an open calling window and a free line.");
      }
      setSelectedSlot(null);
      // Close only on success: a failed save must keep the dialog open with
      // the grid in place, or the operator loses their context and has to
      // rediscover the slot they were trying to book.
      setSlotDialogOpen(false);
      reloadAfterWrite();
    } catch (e) {
      markWritten();
      if (e instanceof ApiError && e.message === "not_phone_screened") {
        // The same permanent refusal as the phone request: no slot can ever
        // be booked for a public R1 booking import, so the grid is no use.
        // Close it, or the words land behind the modal; nothing to re-read.
        setSelectedSlot(null);
        setSlotDialogOpen(false);
        setMessage(phoneErrorMessage(e));
        return;
      }
      setMessage(e instanceof ApiError
        ? duplicateHoldErrorMessage(e.message) ?? e.message
        : "The appointment could not be saved.");
    } finally {
      setSavingAppointment(false);
    }
  }

  async function cancelAppointment() {
    const appointment = current?.appointment;
    if (!appointment?.appointment_id || appointment.version == null) return;
    setSavingAppointment(true);
    setMessage(null);
    try {
      await api.cancelCandidatePhoneAppointment(candidateId, appointment.appointment_id, {
        reason: "hr_cancelled",
        version: appointment.version,
      });
      setMessage("Appointment cancelled.");
      setSelectedSlot(null);
      reloadAfterWrite();
    } catch (e) {
      markWritten();
      setMessage(e instanceof ApiError ? e.message : "The appointment could not be cancelled.");
    } finally {
      setSavingAppointment(false);
    }
  }

  async function verifyNumber() {
    setVerifying(true);
    setMessage(null);
    try {
      const result = await api.verifyCandidatePhone(candidateId, { phone_e164: indianMobile(phone) });
      setPhone("");
      setMessage(result.rechecking
        ? "Number saved. HIKU is checking the application in Ashby again. Christy calls only if every calling rule allows it. Refresh in a minute to see the result."
        : "Replacement number verified. Request a re-screen when ready.");
      reloadAfterWrite();
    } catch (e) {
      markWritten();
      setMessage(e instanceof ApiError && e.message === "candidate_name_missing"
        ? "This candidate has no name yet, and Christy confirms the name first. Add the name in Ashby, then save the number."
        : e instanceof ApiError ? e.message : "The number could not be verified.");
    } finally {
      setVerifying(false);
    }
  }

  const verifyNumberCard = (
    <SurfaceCard level="sunken" className="mt-4 p-3">
      {identityUnconfirmed && (
        // M017 (ADR-0018): a second wrong person on an unverified Ashby
        // number cleared it. A re-screen without a verified number waits
        // on phone_invalid, so verify first, then re-screen below.
        <p className="mb-2 text-sm text-ink-secondary">
          The Ashby number reached the wrong person twice and was cleared. Verify the right number, then request a re-screen.
        </p>
      )}
      {numberMissing && (
        <p className="mb-2 text-sm text-ink-secondary">
          {numberBeingChecked
            ? "A saved number is being checked. If this does not change in a few minutes, see whether the person has moved on in Ashby, or save the number again."
            : "Christy can’t call yet: the Ashby profile has no usable number, or another candidate already has it. Save a number only if you are sure it is this person’s."}
        </p>
      )}
      <div className="grid gap-x-3 gap-y-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
        <div className="min-w-0">
          <label htmlFor={`${headingId}-phone`} className="block text-label font-medium text-ink-secondary">
            {numberMissing
              ? "Candidate’s Indian mobile"
              : identityUnconfirmed ? "Verify the candidate’s Indian mobile" : "Verify replacement Indian mobile"}
          </label>
          <CandidateInput
            id={`${headingId}-phone`}
            value={phone}
            onChange={(event) => setPhone(event.target.value)}
            placeholder="+91…"
            inputMode="tel"
            autoComplete="off"
            className="mt-1 block w-full"
          />
        </div>
        <CandidateButton variant="secondary" onClick={() => void verifyNumber()} loading={verifying} disabled={!phone.trim()}>
          {numberMissing ? "Save number" : "Verify number"}
        </CandidateButton>
      </div>
    </SurfaceCard>
  );

  return (
    <>
    <SurfaceCard as="section" labelledBy={headingId} className="p-4 sm:p-5">
      <h2 id={headingId} className="text-section text-ink">
        Phone screening cycles
      </h2>
      <p className="mt-0.5 text-label text-ink-tertiary">
        A request never dials on its own. Every call still needs an open calling window and a free line.
      </p>
      {error ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-ink-secondary">Phone cycle history unavailable.</p>
          <CandidateButton variant="secondary" size="md" onClick={load}>Retry</CandidateButton>
        </div>
      ) : data === null ? (
        <p className="mt-3 text-sm text-ink-tertiary">Loading cycle history…</p>
      ) : !data.enabled ? (
        <p className="mt-3 text-sm text-ink-secondary">Phone screening is turned off.</p>
      ) : data.cycles.length === 0 ? (
        <>
          <p className="mt-3 text-sm text-ink-secondary">No phone screening yet.</p>
          {/* One row: the call (primary, unless the page header is already
              offering it) and booking a slot for later (secondary). Booking
              used to be a second primary button alone in its own tinted
              well, which gave this card two equal-weight calls to action. */}
          <div className="mt-3 flex flex-wrap gap-2">
            {showCardCallTrigger && (
              <CandidateButton
                ref={confirmTriggerRef}
                variant="primary"
                onClick={() => {
                  confirmReturnRef.current = confirmTriggerRef.current;
                  setMessage(null);
                  setConfirming(true);
                }}
                disabled={requesting}
              >
                Call candidate
              </CandidateButton>
            )}
            <CandidateButton
              ref={slotTriggerRef}
              variant="secondary"
              onClick={() => setSlotDialogOpen(true)}
              disabled={savingAppointment}
            >
              Book a slot
            </CandidateButton>
          </div>
          {confirming && (
            <div
              ref={confirmDialogRef}
              role="dialog"
              aria-labelledby={`${headingId}-confirm`}
              // Non-modal on purpose: nothing outside is hidden, so no
              // `aria-modal`. The same sunken material a `SurfaceCard
              // level="sunken"` paints, applied directly so `role` stays on
              // the well itself.
              className="glass-sunken mt-4 p-4"
            >
              <h3 id={`${headingId}-confirm`} className="text-label font-medium text-ink">Confirm phone screening</h3>
              <p className="mt-1 text-sm text-ink-secondary">
                Request one phone screening for this candidate? The system will call only if every safety gate passes.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <CandidateButton variant="primary" onClick={() => void requestInitialCall()} loading={requesting}>
                  Confirm call
                </CandidateButton>
                <CandidateButton variant="secondary" onClick={closeConfirm} disabled={requesting}>
                  Cancel
                </CandidateButton>
              </div>
            </div>
          )}
        </>
      ) : (
        <>
          <ul className="mt-3 divide-y divide-line" aria-label="Phone screening cycle history">
            {data.cycles.map((cycle) => (
              <li key={`${cycle.cycle_number}-${cycle.created_at}`} className="py-2 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-ink">{cycleLabel(cycle)}</span>
                  <StatusBadge tone={engagementStateTermFor(cycle.state, cycle.state_reason).tone}>
                    <span title={cycle.state}>{cycle.state === "unknown" ? "Unknown" : engagementStateTermFor(cycle.state, cycle.state_reason).label}</span>
                  </StatusBadge>
                </div>
                <p className="mt-1 text-xs text-ink-tertiary">
                  {cycle.has_assessment ? "Assessment recorded" : cycle.has_session ? "Session recorded" : "No session yet"}
                  {cycle.appointment && (
                    // The appointment's status in words ("Appointment
                    // fulfilled"), with the stored value one hover away.
                    <span title={cycle.appointment.status ?? undefined}>
                      {` · ${
                        cycle.appointment.status
                          ? `Appointment ${appointmentStatusTerm(cycle.appointment.status).label.toLowerCase()}`
                          : "Appointment"
                      }`}
                    </span>
                  )}
                </p>
                {cycle.whatsapp_said_no && (
                  <p className="mt-1 text-sm text-ink-secondary">
                    They said on WhatsApp that they are not interested.
                  </p>
                )}
                {cycle.whatsapp_hold && (
                  <p className="mt-1 text-sm text-ink-secondary">
                    {cycle.whatsapp_hold === "stop"
                      ? "Call paused: we asked them on WhatsApp if we should stop all calls and messages."
                      : "Call paused: we asked them on WhatsApp if they are still interested."}
                  </p>
                )}
              </li>
            ))}
          </ul>

          {numberMissing && verifyNumberCard}
          {duplicateHold && (
            // C8 (0114): a same-role duplicate application. The other record
            // is never named. Releasing is a deliberate, audited action.
            <SurfaceCard level="sunken" className="mt-4 p-3">
              <p className="text-label font-medium text-warning-text">Held: duplicate application</p>
              <p className="mt-1 text-sm text-ink-secondary">{DUPLICATE_HOLD_NOTICE}</p>
              <CandidateButton
                variant="secondary"
                className="mt-2.5"
                onClick={() => void releaseDuplicateHold()}
                loading={releasing}
              >
                Release hold
              </CandidateButton>
            </SurfaceCard>
          )}

          {current?.state === "opted_out" ? (
            <p className="mt-3 text-sm text-ink">
              Re-screening is unavailable because the candidate opted out. Renewed consent requires separate governance.
            </p>
          ) : canRescreen && requiresVerification ? (
            verifyNumberCard
          ) : canRescreen ? (
            <>
            {identityUnconfirmed && verifyNumberCard}
            {rescreenRecommendation && (
              // C3: the newest scorecard is a thin call (too little interview evidence).
              // One click asks for the existing HR re-screen with reason
              // technical_issue; all call gates still decide when it runs.
              <SurfaceCard level="sunken" className="mt-4 p-3">
                <p className="text-label font-medium text-warning-text">Rescreen recommended</p>
                <p className="mt-1 text-sm text-ink-secondary">
                  {rescreenRecommendation} It did not reject or advance the candidate. Ashby scorecards written for thin calls since December 2026 open with a &ldquo;Thin call&rdquo; line.
                </p>
                <CandidateButton
                  variant="secondary"
                  className="mt-2.5"
                  onClick={() => void requestRescreen("technical_issue")}
                  loading={requesting}
                >
                  Rescreen recommended
                </CandidateButton>
              </SurfaceCard>
            )}
            <SurfaceCard level="sunken" className="mt-4 p-3">
              <div className="grid gap-x-3 gap-y-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
                <div className="min-w-0">
                  <label
                    id={`${headingId}-reason-label`}
                    htmlFor={`${headingId}-reason`}
                    className="block text-label font-medium text-ink-secondary"
                  >
                    Reason for new cycle
                  </label>
                  <Combobox
                    id={`${headingId}-reason`}
                    labelId={`${headingId}-reason-label`}
                    size="md"
                    searchable={false}
                    value={reason}
                    onChange={(value) => setReason(value as PhoneRescreenReason)}
                    options={RESCREEN_REASONS.map((item) => ({ value: item.value, label: item.label }))}
                    placeholder="Choose a reason"
                    searchLabel="Reason for new cycle"
                    listLabel="Reasons for a new cycle"
                    className="mt-1"
                  />
                </div>
                {/* Secondary: the page header owns the one filled action
                    (after a completed cycle that is "Review screening"), so a
                    second filled button here would compete with it. */}
                <CandidateButton variant="secondary" onClick={() => void requestRescreen()} loading={requesting} disabled={!reason}>
                  Request re-screen
                </CandidateButton>
              </div>
            </SurfaceCard>
            </>
          ) : current?.terminal_at ? (
            <p className="mt-3 text-sm text-ink-secondary">This screening cycle has finished, and no new cycle can be started from it.</p>
          ) : null}

          {(!current || current.terminal_at === null) && (
            <SurfaceCard level="sunken" className="mt-4 p-3">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <h3 className="text-label font-medium text-ink-secondary">
                  {current?.appointment ? "Move appointment" : "Schedule a slot"}
                </h3>
                {current?.appointment && (
                  <p className="text-label text-ink-secondary">
                    Current slot: {current.appointment.starts_at ? formatDateTime(current.appointment.starts_at) : "time unavailable"}
                  </p>
                )}
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                <CandidateButton
                  ref={slotTriggerRef}
                  // Secondary: the header owns the page's one primary action.
                  variant="secondary"
                  onClick={() => setSlotDialogOpen(true)}
                  // Without this, clicking "Cancel appointment" and then this
                  // opens the dialog with `saving` already true — and every
                  // exit (Esc, backdrop, Cancel) is gated on !saving, so the
                  // operator is locked in until an unrelated request returns.
                  disabled={savingAppointment}
                >
                  {current?.appointment ? "Move appointment" : "Book a slot"}
                </CandidateButton>
                {/* Destructive, and not the point of this row: quiet until
                    hovered, never a second filled button beside "Move". */}
                {current?.appointment && (
                  <CandidateButton variant="danger-quiet" onClick={() => void cancelAppointment()} loading={savingAppointment}>
                    Cancel appointment
                  </CandidateButton>
                )}
              </div>
            </SurfaceCard>
          )}
        </>
      )}
      {message && <p role="status" className="mt-3 text-sm text-ink-secondary">{message}</p>}
    </SurfaceCard>

    {/* ONE dialog for both branches, mounted OUTSIDE the SurfaceCard above.
        `SurfaceCard level="base"` applies `.glass`, which sets
        `backdrop-filter` and therefore becomes the containing block for any
        `position: fixed` descendant — a "full-viewport" overlay declared
        inside it would clamp to the card. Here it has no filtered ancestor,
        so it covers the viewport with no portal and no event-scoping games.

        The two call sites were mutually exclusive arms of one ternary and
        already shared `slotDialogOpen`/`slotDate`/`selectedSlot`, so a single
        instance is the same behaviour with one fewer way to render two
        dialogs at once. */}
    <PhoneSlotDialog
      open={slotDialogOpen}
      onClose={() => { setSlotDialogOpen(false); setSelectedSlot(null); }}
      title={current?.appointment ? "Move appointment" : "Book a slot"}
      confirmLabel={current?.appointment ? "Move appointment" : "Book slot"}
      advisory={(data?.cycles.length ?? 0) === 0 ? SLOT_ADVISORY_NEW : SLOT_ADVISORY_EXISTING}
      date={slotDate}
      onDateChange={(date) => { setSlotDate(date); setSelectedSlot(null); }}
      selected={selectedSlot}
      onSelect={setSelectedSlot}
      onConfirm={() => void saveAppointment()}
      saving={savingAppointment}
      idPrefix={`${headingId}-slot`}
      returnFocusRef={slotTriggerRef}
    />
    </>
  );
}

/* ── Append-only notes ──────────────────────────────────────────────── */

function NotesSection({ candidateId }: { candidateId: string }) {
  const headingId = useId();
  // M045 S14: through the cache (fresh 15 s, never read again on focus). The typed note is the input's
  // own state: no refresh of the list ever touches it.
  const queryPrefix = useQueryPrefix();
  const appQueryClient = useAppQueryClient();
  const notesQuery = useCandidateNotesQuery(candidateId, appQueryClient);
  const notes = notesQuery.data ? (notesQuery.data.notes ?? null) : null;
  const [noteText, setNoteText] = useState("");
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  /** When the list was last read again on purpose (after an add): its failure is shown, as before. */
  const [reloadedAt, setReloadedAt] = useState(0);
  // A failed read is shown when no list is held, or when the read asked for after an add failed; a failed
  // refresh behind a held list (focus, a revisit) keeps the list.
  const err: string | null =
    notesQuery.isError && !notesQuery.isFetching
      && (notesQuery.data === undefined || (reloadedAt > 0 && notesQuery.errorUpdatedAt >= reloadedAt))
      ? notesQuery.error.message
      : null;

  const load = useCallback(() => {
    setReloadedAt(Date.now());
    void appQueryClient.client.invalidateQueries({
      queryKey: queryKeys.candidateSub(queryPrefix, candidateId, "notes"),
      exact: true,
    });
  }, [appQueryClient, queryPrefix, candidateId]);

  async function add() {
    if (!noteText.trim()) return;
    setSaving(true);
    setMsg(null);
    try {
      await api.addNote(candidateId, noteText.trim());
      setNoteText("");
      // Design 4d: the notes are read again, nothing else.
      load();
    } catch (e) {
      setMsg(e instanceof ApiError ? e.message : "Failed to add note.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <SurfaceCard as="section" labelledBy={headingId} className="p-4 sm:p-5">
      <h2 id={headingId} className="text-section text-ink">
        Notes
      </h2>
      <p className="mb-3 mt-0.5 text-label text-ink-tertiary">
        Recruiter notes, appended in order.
      </p>
      <SurfaceCard level="sunken" className="p-3">
        <NotesList notes={notes} error={err} />
      </SurfaceCard>
      <div className="mt-3 flex flex-wrap gap-2">
        <label htmlFor="note-input" className="sr-only">
          Add a note
        </label>
        <CandidateInput
          id="note-input"
          value={noteText}
          onChange={(e) => setNoteText(e.target.value)}
          maxLength={2000}
          placeholder="Add a note…"
          className="min-w-0 flex-1"
        />
        <CandidateButton
          variant="secondary"
          onClick={() => void add()}
          loading={saving}
          disabled={!noteText.trim()}
        >
          Add
        </CandidateButton>
      </div>
      {msg && <p className="mt-2 max-w-prose text-xs text-ink-secondary">{msg}</p>}
    </SurfaceCard>
  );
}

/* ── Appeals + one-time grant link ──────────────────────────────────── */

function AppealsSection({
  candidateId,
  sessions,
}: {
  candidateId: string;
  sessions: CandidateDetail["sessions"];
}) {
  const headingId = useId();
  // M045 S14: through the cache (fresh 15 s, never read again on focus). A failed read is shown when no
  // list is held; a failed refresh behind a held list keeps it.
  const appealsQuery = useCandidateAppealsQuery(candidateId);
  const appeals = appealsQuery.data ? (appealsQuery.data.appeals ?? null) : null;
  const err: string | null = appealsQuery.isError && appealsQuery.data === undefined ? appealsQuery.error.message : null;
  const [expiryHours, setExpiryHours] = useState(24);
  const [selectedSession, setSelectedSession] = useState(sessions[0]?.id ?? "");
  const [issuing, setIssuing] = useState(false);
  const [grantLink, setGrantLink] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  async function issueGrant() {
    if (!selectedSession) return;
    setIssuing(true);
    setMsg(null);
    setGrantLink(null);
    try {
      const res = await api.issueAppealGrant(candidateId, selectedSession, expiryHours);
      const link = `${window.location.origin}/appeal#${res.appeal_grant_token}`;
      setGrantLink(link);
      setMsg(
        `Grant issued. It expires ${formatDateTime(res.expires_at)}. ` +
          "Send this one-time link to the candidate.",
      );
    } catch (e) {
      setMsg(e instanceof ApiError ? e.message : "Failed to issue appeal grant.");
    } finally {
      setIssuing(false);
    }
  }

  return (
    <SurfaceCard as="section" labelledBy={headingId} className="p-4 sm:p-5">
      <h2 id={headingId} className="text-section text-ink">
        Appeals
      </h2>
      <p className="mb-3 mt-0.5 text-label text-ink-tertiary">
        Open and resolved appeals for this candidate.
      </p>
      {err ? (
        <p className="text-sm text-error-text">{err}</p>
      ) : appeals === null ? (
        <p className="text-sm text-ink-tertiary">Loading appeals…</p>
      ) : appeals.length === 0 ? (
        <p className="text-sm text-ink-secondary">No appeals.</p>
      ) : (
        <ul className="divide-y divide-line">
          {appeals.map((a) => (
            <li key={a.id} className="py-2 text-sm">
              <div className="flex items-center justify-between gap-2">
                <p className="font-medium text-ink" title={`Category: ${a.category}`}>
                  {appealCategoryLabel(a.category)}
                </p>
                {/* Words, not the stored enum ("Under review", never
                    `under_review`). A pending appeal is unresolved (something
                    to act on), a grant is ready, and a denial is closed: it is
                    resolved, with no judgement implied. */}
                <Tag
                  tone={
                    isAppealPending(a.status)
                      ? "unresolved"
                      : a.status === "granted"
                        ? "ready"
                        : "closed"
                  }
                  srPrefix="Appeal status:"
                >
                  <span title={a.status}>{appealStatusLabel(a.status)}</span>
                </Tag>
              </div>
              <p className="mt-0.5 max-w-prose whitespace-pre-wrap leading-relaxed text-ink-secondary">
                {a.description}
              </p>
              <p className="mt-0.5 text-xs text-ink-tertiary">
                {formatDateTime(a.created_at)}
              </p>
            </li>
          ))}
        </ul>
      )}

      <SurfaceCard level="sunken" className="mt-4 p-3">
        <h3 className="text-label font-medium text-ink">Issue appeal grant</h3>
        <p className="mt-0.5 text-xs leading-snug text-ink-tertiary">
          Creates a one-time link the candidate opens to file an appeal. The
          link is shown once and expires after the hours you set.
        </p>
        {/* One row: choose the session, state the expiry, issue. Same ids,
            same labels, same call. */}
        <div className="mt-3 grid gap-x-3 gap-y-2 sm:grid-cols-[minmax(0,1fr)_8rem_auto] sm:items-end">
          <div className="min-w-0">
            <label
              id="appeal-session-label"
              htmlFor="appeal-session"
              className="block text-label font-medium text-ink-secondary"
            >
              Session
            </label>
            {/* Named by when it happened and how it ended, never by a uuid
                prefix (the option VALUE is still the id). */}
            <Combobox
              id="appeal-session"
              labelId="appeal-session-label"
              size="md"
              searchable={sessions.length > 6}
              value={selectedSession}
              onChange={setSelectedSession}
              options={sessions.map((s) => ({
                value: s.id,
                label: `${formatDateTime(s.created_at)} · ${sessionStatusLabel(s.status)}`,
              }))}
              placeholder="No sessions"
              searchLabel="Search sessions"
              listLabel="Sessions"
              noun={['session', 'sessions']}
              disabled={sessions.length === 0}
              className="mt-1"
            />
          </div>
          <div className="min-w-0">
            <label htmlFor="appeal-expiry" className="block text-label font-medium text-ink-secondary">
              Hours valid (1–72)
            </label>
            <CandidateInput
              id="appeal-expiry"
              type="number"
              min={1}
              max={72}
              value={expiryHours}
              onChange={(e) => setExpiryHours(Number(e.target.value))}
              className="mt-1 block w-full"
            />
          </div>
          <CandidateButton
            variant="secondary"
            onClick={() => void issueGrant()}
            loading={issuing}
            disabled={!selectedSession}
          >
            Issue one-time appeal grant
          </CandidateButton>
        </div>
        {msg && <p className="mt-2 max-w-prose text-xs text-ink-secondary">{msg}</p>}
        {grantLink && (
          <div className="mt-2 rounded-control border border-[var(--c-border)] bg-[var(--c-surface)] p-3">
            <p className="text-xs font-semibold text-ink-secondary">One-time link (shown once)</p>
            <code className="block break-all text-xs text-ink-secondary">{grantLink}</code>
            <p className="mt-1 max-w-prose text-xs leading-relaxed text-ink-tertiary">
              Contains a secret token. Share it only with the candidate; the
              app never stores it.
            </p>
          </div>
        )}
      </SurfaceCard>
    </SurfaceCard>
  );
}
