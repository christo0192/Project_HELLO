/**
 * Candidates — recruiter pipeline list with URL-addressable drill-down filters.
 *
 * The dashboard links here with `?status=…&role=…`; those filters are parsed
 * from the URL (via `useSearchParams`) so deep links and browser back/forward
 * work, and are shown as removable chips. Status is filtered client-side (the
 * list API only filters by role); role is passed to the API. Every row's name
 * is a real keyboard-reachable link to the candidate workspace, and a
 * "Next action" column makes the obvious next step explicit.
 *
 * A candidate imported from Ashby exists before its resume is parsed: its
 * `name`/`email`/`phone` are null and its status is `queued`. Such a row is
 * titled with the shared neutral `CANDIDATE_SHELL_TITLE` rather than a
 * fabricated identity, and carries the sanitized `resume_review` badge that
 * says how far its resume got — and nothing more.
 *
 * INTAKE (M017, `?intake=`): each row whose API reports an `intake_type`
 * says "Resume parsing" or "Phone parsing" under its status, and an
 * "Intake:" facet beside "Resume:" filters by it. A phone-parsing candidate
 * has no resume, so it never carries the resume badge. A row without the
 * field (an older API) renders exactly as before.
 *
 * Surfaces: one glass panel per logical block — the upload form (a disclosure,
 * CLOSED by default since candidates arrive from Ashby rather than by hand),
 * the per-role pipeline chart, the filter bar, the table — floating on the
 * shell ground. In the filter bar THE BAR IS THE FILTER: its legend entries
 * are the toggles, so there is one surface carrying both the figures and the
 * controls rather than a chart stacked on top of a chip row saying the same
 * numbers. The list is paginated at ten
 * rows so it never runs off the page, and the filter contract
 * (`parseCandidateFilters` / `buildCandidateSearch` / `matchesCandidateFilters`)
 * is untouched: the chips, the counts and "Clear all" drive the same URL.
 *
 * GROUPS AND DATES (owner, 2026-12-16). The Active / Paused box is gone: an old
 * `?ashby=` link opens the full list and the page takes the key out of the address.
 * The colour bar splits the view into eight groups (In process, Select, Borderline,
 * Reject, No response, Disconnected, Advanced, Hired: candidate-group.ts), its
 * entries are the group filter (`?group=`), and its numbers add up to the total
 * printed above it. Two dropdowns beside the job filter narrow by Date added
 * (`?added=`) and Scorecard date (`?scored=`), India days (candidateDates.ts).
 * Both list modes show the same groups, counts and filters: the server list reads
 * them from the API, the legacy list works them out from its rows.
 *
 * LEAD TYPE (owner, 2026-12-17, `?lead=warm|cold`). Warm leads (Hello Christy) and cold leads (New Lead),
 * one at a time: a control above the colour bar with every count, the Filters panel's "Lead type", a chip,
 * and a "Warm" / "Cold" label on every row that has a lane. Scope, like the job: the bar and every count
 * re-base on it.
 *
 * SEARCH (`?q=`) is the fifth URL dimension. It matches name, email and —
 * only when the row carries one, i.e. only for a role the API lets see it —
 * phone digits (`matchesCandidateSearch`). It runs client-side over the rows
 * already loaded, so it can never widen what the server returned, and the
 * query is never sent to the API or logged. The input writes the URL after a
 * short debounce with REPLACE (one history entry per search, not one per
 * keystroke), so Back from a candidate returns to the searched list. The box
 * lives in the candidate-list panel header, next to the rows it filters.
 */

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ComponentProps, RefObject } from "react";
import { Link, useLocation, useNavigate, useNavigationType, useSearchParams } from "react-router-dom";
import type { NavigateOptions } from "react-router-dom";
import { api, ApiError } from "../api";
import {
  candidatesCarryJobId,
  jobFilterOptions,
  roleFilterOptions,
  shouldResetRoleFilter,
} from "../lib/mapped-roles";
import type { Candidate, CandidateAshbyJob, Role } from "../types";
import type { CandidateFilters, CandidateListView, CandidateSortKey } from "../components/talent";
import { CandidateButton, CandidateInput } from "../components/design/candidate";
import {
  Button,
  buttonClass,
  Combobox,
  EmptyPanel,
  ErrorPanel,
  Field,
  GlassPanel,
  InlineNotice,
  LoadingPanel,
  Pagination,
  RetryButton,
  SegmentedControl,
  StatusBadge,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
  usePagination,
} from "../components/design";
import {
  CandidateHeader,
  CandidateShell,
  RolePipelinePanel,
} from "../components/talent";
import {
  anyPhoneProgressUnknown,
  buildCandidateSearch,
  candidateDisplayStatus,
  candidateNextAction,
  hasActiveFilters,
  matchesCandidateFilters,
  matchesCandidateSearch,
  normalizeCandidateQuery,
  CANDIDATE_QUERY_MAX,
  normalizeStatus,
  parseCandidateFilters,
  recommendationLabel,
  RECOMMENDATION_ORDER,
  applyCandidateListView,
  candidateDisplayName,
  candidateListName,
  candidateAddedAt,
  DEFAULT_CANDIDATE_VIEW,
  EMPTY_CANDIDATE_FILTERS,
  FIRST_SORT_DIR,
  formatWaiting,
  isInFlightShell,
  orderCandidates,
  parseCandidateListView,
  ResumeReviewBadge,
  resumeReviewLabel,
  RESUME_REVIEW_ORDER,
} from "../components/talent";
import { BucketsMenu } from "../components/buckets/BucketsMenu";
import { BucketCheckbox, SelectionBar } from "../components/buckets/SelectionBar";
import { useBucketSelection } from "../lib/bucket-selection";
import { bucketFiltersAddress, refreshBuckets, useBucketEntry, useBucketKind, useBucketName, useBucketsReady, useBucketsState } from "../lib/buckets";
import { candidateFilterWords, filterWordsLine, type FilterWordId } from "../components/talent/candidateFilterWords";
import {
  IntakeBadge,
  INTAKE_TYPE_ORDER,
  intakeTypeLabel,
} from "../components/talent/ResumeReviewBadge";
import type { PipelineTone } from "../components/talent";
import { CandidateGroupBar } from "../components/talent/CandidateGroupBar";
import { LeadLaneBadge } from "../components/talent/LeadLaneBadge";
import { TaPriorityChip } from "../components/talent/TaPriorityChip";
import { PriorityAssistant } from "../components/ta-pending-agent/PriorityAssistant";
import {
  CANDIDATE_GROUP_LABEL,
  CANDIDATE_GROUP_MARK,
  CANDIDATE_GROUP_ORDER,
  DISCONNECTED_SUB_ORDER,
  candidateGroupTone,
  candidateRowGroup,
  countGroups,
  disconnectedSubLabel,
  groupCountsFromServer,
  orderedSubs,
  toggleGroup,
  type CandidateGroup,
  type GroupCounts,
} from "../components/talent/candidateGroupView";
import { dateChoiceOf, type DateChoice, type DateFilter } from "../components/talent/candidateDates";
import { DateFilterSelect, DateRangeFields } from "../components/talent/DateFilterControl";
import { apiErrorCopy } from "../lib/api-error-copy";
import { formatDateTime } from "../lib/datetime";
import { formatRecentDay } from "../components/charts/dates";
import { VerdictMark } from "../components/session/VerdictMark";
import { CandidateFiltersButton } from "../components/talent/CandidateFiltersPanel";
import type { RubricGroupProps } from "../components/talent/CandidateFiltersPanel";
import {
  formatWeightPct,
  offeredRubricMetrics,
  pruneRubricSelection,
  removeRubricMetric,
  rowsCarryRubric,
  rubricLevelCounts,
  RUBRIC_NOTES,
  rubricScoredCount,
  rubricScopeOf,
  earlierDefinitionCount,
  toggleRubricLevel,
  type RubricLevel,
  type RubricSelection,
} from "../components/talent/rubricFilter";
import {
  LEAD_LANE_LABEL,
  LEAD_LANE_ORDER,
  LEAD_UNAVAILABLE_NOTE,
  leadLaneCounts,
  panelFilterCount,
  rowsCarryLeadLane,
  rowsCarryTaDecision,
  rowsCarryTaPriority,
  removeTaDecisionChoice,
  STATUS_FILTER_ORDER,
  TA_ORDER,
  TA_PRIORITY_BUCKET_REASON,
  TA_PRIORITY_OPTION_LABEL,
  TA_PRIORITY_ORDER,
  TA_PRIORITY_UNAVAILABLE_NOTE,
  TA_UNAVAILABLE_NOTE,
  taDecisionCounts,
  taDecisionLabel,
  taDecisionTotals,
  toggleTaDecisionChoice,
  toggleTaPriorityChoice,
} from "../components/talent/candidateFilters";
import { ReviewStateCell } from "../components/review/ReviewStateCell";
import { useReviewColumn } from "../components/review/useReviewColumn";
import { reviewQueueOf, type ReviewQueue } from "../lib/review-queue";
import { REVIEW_WORDS, rowsCarryReviewState } from "../lib/review-marks";
import type { ReviewFilter } from "../lib/review-marks";
import { useAuthRole, useAuthUserId } from "../lib/auth";
import { IntakeDelayBanner } from "../components/mission-control/IntakeDelayBanner";
import type { PageSize, PaginationState } from "../components/design/Pagination";
import {
  LIST_OFFSET_CAP,
  listQueryForState,
  serverFilterParams,
  serverListParams,
  serverRubricFits,
  useBucketFilterRefused,
  useServerCandidateListMode,
  useServerGroupCapability,
  useServerRubricCapability,
  useUnsupportedListQuery,
} from "../lib/candidate-list-server";
import { offeredServerRubricMetrics, serverRubricCounts } from "../components/talent/rubricServer";
import { useServerCandidateList } from "../lib/useServerCandidateList";
import { areaKeys, queryKeys } from "../lib/query/keys";
import { useAppQueryClient, useQueryPrefix } from "../lib/query/scope";
import { isAccessRefusal } from "../lib/query/client";
import { ROW_PREFETCH_DELAY_MS, usePrefetchIntent } from "../lib/query/intent";
import { useRolesQuery } from "../lib/query/candidate-roles";
import {
  markCandidateAdded,
  useAshbyJobsQuery,
  useCandidateListQuery,
  useCandidateRowPrefetch,
} from "../lib/query/candidates";

/**
 * This bar takes verdict colour: Reject is closed, never crimson. A row's own verdict
 * takes the same family, through `VerdictMark`.
 */
const RECOMMENDATION_BAR_TONE: Record<string, PipelineTone> = {
  advance: "ready",
  hold: "unresolved",
  reject: "closed",
};

/**
 * The role a candidate's row belongs to.
 *
 * ONE role per row, because that is what the row IS: `candidates.role_id` is a
 * single FK and a row is one Ashby APPLICATION, so a person who applied to two
 * roles is two rows carrying one role each. Rendering a list here would imply
 * a many-to-many the data cannot express, and would make the row's
 * "Review" ambiguous about which application it reviews.
 *
 * Three distinct states, deliberately not collapsed into one:
 *   - no role on the candidate          → "No role"
 *   - roles not fetched yet, or failed  → "—"   (we do not know)
 *   - fetched, and the id is absent     → "Unknown role" (deleted/out of scope)
 * The middle case used to render as "Unknown role" for EVERY row whenever the
 * candidates request won its race with the roles request — a confident claim
 * that every candidate's role had been deleted.
 */
function RoleCell({
  roleId,
  title,
  rolesLoaded,
}: {
  roleId: string | null;
  title: string | undefined;
  rolesLoaded: boolean;
}) {
  if (!roleId) {
    return <span className="text-[var(--c-ink-secondary)]">No role</span>;
  }
  if (title) {
    // No `data-` attribute carrying the raw uuid: it would confirm the id of a
    // role the viewer may have no scope to see.
    return <span className="text-label text-[var(--c-ink)]">{title}</span>;
  }
  return (
    <span className="text-[var(--c-ink-secondary)]">{rolesLoaded ? "Unknown role" : "—"}</span>
  );
}

/**
 * Skills as ONE quiet line of text, not a wrap of outlined chips.
 *
 * Four chips per row broke onto two lines on most rows and made the skills
 * the loudest thing in a table whose job is status and next step. The first
 * two read as a list; the rest are a count; the whole list is the `title`
 * and, in full, on the candidate's profile, so the ellipsis hides nothing.
 */
function SkillsCell({ skills }: { skills: string[] }) {
  if (skills.length === 0) {
    return <span className="text-[var(--c-ink-secondary)]">—</span>;
  }
  const shown = skills.slice(0, 2);
  const more = skills.length - shown.length;
  return (
    <span
      className="flex w-[6.5rem] items-baseline gap-1.5 text-label"
      title={skills.join(", ")}
    >
      <span className="min-w-0 truncate text-[var(--c-ink)]">{shown.join(", ")}</span>
      {more > 0 && (
        <span className="shrink-0 tabular-nums text-[var(--c-ink-secondary)]">+{more}</span>
      )}
    </span>
  );
}

/**
 * Ten-pixel cell padding instead of the table's default sixteen, and none on the
 * outer edges, so the first column starts on the sheet's own margin with the
 * filters above it. Nine columns at sixteen a side spent 288px on gutters, which
 * is what pushed the table past its panel at 1366. A descendant selector, so it
 * wins over the cell's own padding without touching the shared `Table`.
 */
const TABLE_DENSITY =
  "[&_td]:px-2.5 [&_th]:px-2.5 [&_td:first-child]:pl-0 [&_th:first-child]:pl-0 [&_td:last-child]:pr-0 [&_th:last-child]:pr-0";

/**
 * The Date column's own padding: four pixels a side instead of ten, so the
 * gutters either side of it are 14px rather than 20px. With the two-digit
 * year this is what lets the table fit its panel at 1060 (the narrowest width
 * that shows the Review column) with a margin, when every row carries a year.
 * Important, to beat TABLE_DENSITY's descendant selector.
 */
const DATE_CELL_PADDING = "!px-1";

/**
 * A column the list can be ordered by. The button is the header's text, and
 * `aria-sort` sits on the header cell, where a screen reader looks for it.
 */
function SortHeader({
  label,
  sortKey,
  description,
  view,
  onSort,
  className,
}: {
  label: string;
  sortKey: CandidateSortKey;
  /** What the order is by, for a reader who cannot see the column. */
  description: string;
  view: CandidateListView;
  onSort: (key: CandidateSortKey) => void;
  className?: string;
}) {
  const active = view.sort === sortKey;
  return (
    <Th aria-sort={active ? (view.dir === "asc" ? "ascending" : "descending") : "none"} className={className}>
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className="form-label inline-flex items-center gap-1 rounded-evidence hover:text-[var(--c-ink)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)]"
      >
        {label}
        <span className="sr-only">, {description}</span>
        <span aria-hidden="true" className="w-2 text-center">
          {active ? (view.dir === "asc" ? "↑" : "↓") : ""}
        </span>
      </button>
    </Th>
  );
}

/**
 * The next step as something to CLICK when there is one, and a dash when
 * there is not.
 *
 * An actionable step ("Start screening", "Review") is a link styled
 * as a secondary button, to the page where the step happens: the Review tab
 * for a decision, the candidate's Overview (where the call and invite live)
 * for a screening. Every other state is waiting on the system ("Queued for
 * screening") or settled ("Rejected"), which the Status column beside it
 * already says; repeating it here made this a column of grey sentences
 * around the few buttons that matter. The words stay for screen readers and
 * on hover.
 *
 * The link's accessible name carries the candidate ("Review, Meera Iyer"): a
 * column of identical "Review" links is ambiguous out of the row's context,
 * which is how a screen reader's links list presents it.
 */
function NextActionCell({
  candidateId,
  candidateName,
  status,
  next,
  linkState,
  prefetch,
}: {
  /** Warms the candidate's page on hover or focus (see `CandidateLink`). */
  prefetch?: () => Promise<unknown>;
  candidateId: string;
  candidateName: string;
  status: string | null | undefined;
  next: { label: string; emphasis: boolean };
  /**
   * Router state for the record: the list's address (so its Back link can return to it) and, for its
   * "Next not reviewed", the list's order and not-reviewed rows (legacy) or the list's query (server).
   */
  linkState: { listSearch: string; reviewQueue?: ReviewQueue | null; listQuery?: string };
}) {
  if (next.emphasis) {
    // `status` is the DISPLAY key (candidateStatusKey), the same one the
    // badge and `next` were derived from.
    const isReview = normalizeStatus(status) === "screened";
    return (
      <CandidateLink
        warm={prefetch}
        to={`/candidates/${candidateId}${isReview ? "?tab=phone" : ""}`}
        state={linkState}
        // The compact size with a 36px floor (`min-h-9`, the design
        // system's control minimum): the md size's wider padding alone would
        // push this column, and so the table, past its panel.
        className={buttonClass("secondary", "sm", "min-h-9")}
      >
        <span>{next.label}</span>
        <span className="sr-only">, {candidateName}</span>
      </CandidateLink>
    );
  }
  return (
    <span className="text-[var(--c-ink-secondary)]" title={next.label}>
      <span aria-hidden="true">—</span>
      <span className="sr-only">{next.label}</span>
    </span>
  );
}

/** Stable empties, so the memos keyed on them do not run on every render before an answer. */
const NO_ROLES: Role[] = [];
const NO_JOBS: CandidateAshbyJob[] = [];

/**
 * A link to a candidate's page that warms it (M045 S14, design 4c): after 300 ms of hover or keyboard
 * focus (`ROW_PREFETCH_DELAY_MS`: a pointer crossing the list reads nothing), the record
 * (`GET /api/candidates/:id`, unaudited) and the page's chunk, through the prefetch guard (at most four
 * reads in flight, none on touch or under saveData). Otherwise exactly the `Link` it was.
 */
function CandidateLink({
  warm,
  ...props
}: Omit<ComponentProps<typeof Link>, "prefetch"> & { warm?: () => Promise<unknown> }) {
  const intent = usePrefetchIntent(warm, ROW_PREFETCH_DELAY_MS);
  return <Link {...props} {...(warm ? intent : {})} />;
}

export function CandidatesPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const listSearch = location.search;
  const navigationType = useNavigationType();
  const filters = parseCandidateFilters(searchParams);
  const filterKey = buildCandidateSearch(filters).toString();
  const { roleId, jobId: urlJobId } = filters;
  const view = parseCandidateListView(searchParams);
  /**
   * M045 S11: the server-side list (design 3d), when `/api/me` says the API runs it and this tab has
   * not fallen back to the legacy list. Every legacy code path below stays as it was; where a value
   * comes from the server instead, its declaration says so.
   */
  const serverSession = useServerCandidateListMode();
  /**
   * A query the server answered 422 `unsupported_filter` for (a filter it cannot apply yet) is shown
   * from the legacy list, that query only: the next one asks the server again.
   */
  const serverUnsupported = useUnsupportedListQuery(filterKey);
  /**
   * EVERY WRITE TO THE URL GOES THROUGH `writeSearch`, and builds on the URL last asked for.
   *
   * The router applies a navigation inside a transition, so for a moment after a change `searchParams`
   * still holds the URL before it. The Filters panel stays open while ticks apply, and a change built on
   * that old URL would drop the one before it (two quick ticks, or a tick then a sort, a page, a search
   * commit, a reset). So the URL last asked for is kept until the router has caught up, and every writer
   * starts from it. It is let go on the next committed navigation (in a layout effect, never during
   * render, so a render React throws away cannot touch it) unless that is one of this page's own URLs on
   * the way to the one asked for: the one asked for has landed, or Back / Forward (POP) or a link took
   * the page somewhere else, and then the committed URL wins. A navigation is told by the location
   * OBJECT, not its key or its URL: Back to the entry the tick left from has the same URL and key as
   * before, but is a new location.
   */
  const committedRef = useRef(searchParams);
  const locationRef = useRef(location);
  const askedRef = useRef<{ next: string; via: Set<string>; from: typeof location } | null>(null);
  useLayoutEffect(() => {
    committedRef.current = searchParams;
    locationRef.current = location;
    const asked = askedRef.current;
    if (!asked || location === asked.from) return;
    const now = searchParams.toString();
    const onTheWay = navigationType !== "POP" && now !== asked.next && asked.via.has(now);
    if (!onTheWay) askedRef.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location]);
  const writeSearch = useCallback(
    (build: (base: URLSearchParams) => URLSearchParams, options?: NavigateOptions) => {
      const asked = askedRef.current;
      const committedNow = committedRef.current.toString();
      const base = asked ? new URLSearchParams(asked.next) : new URLSearchParams(committedNow);
      const next = build(base);
      const via = new Set(asked ? asked.via : []);
      via.add(committedNow);
      via.add(base.toString());
      askedRef.current = { next: next.toString(), via, from: asked ? asked.from : locationRef.current };
      setSearchParams(next, options);
    },
    [setSearchParams],
  );
  /**
   * A filter's URL, from a base URL. A new filter is a new list, so the page goes back to 1; the rows per
   * page and the sort are the reader's own and carry over.
   */
  const withFilters = (
    base: URLSearchParams,
    change: Partial<CandidateFilters> | ((current: CandidateFilters) => Partial<CandidateFilters>),
  ): URLSearchParams => {
    const current = parseCandidateFilters(base);
    const next = { ...current, ...(typeof change === "function" ? change(current) : change) };
    // 0183: the rubric ticks belong to the job's agent, so another job (or none) clears them.
    if (next.jobId !== current.jobId) next.rubric = [];
    return applyCandidateListView(buildCandidateSearch(next), { ...parseCandidateListView(base), page: 1 });
  };

  /**
   * The search box. `draft` is what is typed; the URL (`filters.query`) is
   * what filters the list. `committed` remembers the last value THIS input
   * wrote, so the URL→input sync below only fires for changes from outside
   * (Back/Forward, the chip's ×, "Clear all") — otherwise committing
   * "jane " (normalized to "jane") would eat the trailing space being typed.
   */
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [draft, setDraft] = useState(filters.query);
  const committed = useRef(filters.query);
  useEffect(() => {
    if (filters.query !== committed.current) {
      committed.current = filters.query;
      setDraft(filters.query);
    }
  }, [filters.query]);
  // input → URL, debounced, REPLACING the entry: one history entry per
  // search rather than one per keystroke.
  useEffect(() => {
    const next = normalizeCandidateQuery(draft);
    if (next === filters.query) return;
    const t = window.setTimeout(() => {
      committed.current = next;
      writeSearch((base) => withFilters(base, { query: next }), { replace: true });
    }, serverSession ? SERVER_SEARCH_COMMIT_MS : SEARCH_COMMIT_MS);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, filterKey, writeSearch, serverSession]);

  // M045 S14: the page's reads go through the tab's data cache (lib/query/candidates.ts, roles.ts). A visit
  // inside a read's fresh window shows the held answer at once and asks nothing.
  const queryPrefix = useQueryPrefix();
  const appQueryClient = useAppQueryClient();
  /** A row's prefetch of its candidate's page (none outside the cache's provider). */
  const rowPrefetch = useCandidateRowPrefetch();

  const uploadPanelId = useId();
  /**
   * CLOSED by default (owner request 2026-09-22). Uploading a resume by hand
   * is the rare path — candidates arrive from Ashby — and an always-open form
   * pushed the pipeline itself below the fold, which is the thing a recruiter
   * opens this page to read.
   *
   * It stays a real disclosure: the header button owns `aria-expanded`, and
   * the empty state's "Upload a resume" is a button that OPENS the panel
   * rather than prose pointing at a form that is not on screen.
   */
  const [uploadOpen, setUploadOpen] = useState(false);
  const uploadPanelRef = useRef<HTMLElement | null>(null);
  /**
   * Focus is moved ONLY for the far-away trigger.
   *
   * The empty state's button sits below the whole filter bar while the panel
   * is mounted near the top, so opening from there without moving focus leaves
   * a keyboard user shift-tabbing backwards past a dozen controls. The HEADER
   * button sits directly above the panel, where APG is explicit that a
   * disclosure should NOT move focus — doing so makes collapsing it again
   * require tabbing back.
   */
  const [focusPanelOnOpen, setFocusPanelOnOpen] = useState(false);
  const openUpload = useCallback((moveFocus: boolean) => {
    setFocusPanelOnOpen(moveFocus);
    setUploadOpen((open) => !open);
  }, []);
  /**
   * An EFFECT, not a `requestAnimationFrame` inside the state updater.
   *
   * Updaters must be pure: React invokes them during render, replays them on
   * rebase, and double-invokes them under StrictMode — each pass scheduling
   * another frame that yanks focus back. rAF also fires BEFORE paint, so if
   * the commit landed a frame later it focused a still-`hidden` element and
   * silently did nothing. Effects run after commit, so the panel is visible
   * and focusable by definition.
   */
  useEffect(() => {
    if (uploadOpen && focusPanelOnOpen) uploadPanelRef.current?.focus();
  }, [uploadOpen, focusPanelOnOpen]);

  /**
   * `null` until the roles request settles, so the Role column can tell
   * "not loaded yet" from "role not in the list".
   *
   * Previously this was `[]` in both cases and the two fetches race: whenever
   * candidates arrived first (or `listRoles` failed), `roleById` was
   * empty and EVERY row rendered "Unknown role" — a positive claim that each
   * candidate's role had been deleted. Harmless while roles only fed a
   * dropdown; load-bearing now that a column asserts from it.
   */
  // The cache's shared roles read (fresh 5 minutes). `rolesLoaded` ONLY on success: a failed read must
  // never read as "loaded with no roles", which put every row back to "Unknown role" — the precise claim
  // ("every candidate's role was deleted") this state was added to prevent. A failure means we do not
  // know, and "—" is what not knowing looks like.
  const rolesQuery = useRolesQuery();
  const roles: Role[] = rolesQuery.data ?? NO_ROLES;
  const rolesLoaded = rolesQuery.data !== undefined;
  /** The Role column shows a dash for "we do not know"; this says why (hidden while a Retry is out). */
  const rolesFailed = rolesQuery.isError && !rolesQuery.isFetching && !rolesLoaded;
  const refetchRoles = rolesQuery.refetch;
  const loadRoles = useCallback(() => {
    void refetchRoles();
  }, [refetchRoles]);

  /**
   * The Ashby jobs the dropdown lists (owner request 2026-12-07): every
   * non-archived job mapping, by its saved name. Read once; choosing a job
   * filters the rows already loaded, so it never refetches the list.
   *
   * `jobsFailed` covers every way the read cannot answer, an API older than
   * the route (404) included: the page then keeps its ROLE dropdown exactly as
   * before. The call sits inside the promise chain so even a synchronous throw
   * lands in the fallback rather than breaking the page.
   */
  // Through the cache (fresh 5 minutes): exactly the API's answer, its shape checked here.
  const jobsQuery = useAshbyJobsQuery();
  const jobsBody = jobsQuery.data;
  const jobsWellFormed = jobsBody != null && Array.isArray(jobsBody.jobs);
  const jobs: CandidateAshbyJob[] = jobsWellFormed ? jobsBody.jobs : NO_JOBS;
  const jobsLoaded = jobsWellFormed;
  const jobsFailed = !jobsWellFormed && (jobsQuery.isError || jobsBody !== undefined);

  /**
   * THE RUBRIC FILTER IN SERVER MODE (S11b). The server applies the rubric ticks and counts the Rubric
   * group (`/facets` `rubric`), so a rubric view (a chosen job whose agent has a rubric, per the jobs
   * read) stays on the server. It is the legacy list's only when the server cannot answer it:
   *   - an API that does not count ratings (its counts answers carry no `rubric` field: the capability
   *     follows every counts answer), or one that refuses `rubric` (422, the per-query store below);
   *   - the counts read for THIS address failed (the group cannot be drawn from the rows' read): the
   *     legacy list for that query, whose own ratings read then decides "unavailable".
   * Ticks with no such job are not a rubric view: they are never sent, and are dropped as legacy drops
   * them once the jobs read has answered.
   */
  const serverRubric = useServerRubricCapability();
  const urlRubricJob = filters.jobId !== null ? jobs.find((job) => job.id === filters.jobId) : undefined;
  const rubricView = (urlRubricJob?.rubric_metrics?.length ?? 0) > 0;
  // Ticks beyond the server's bounds (50 choices, 2,048 characters, after dropping keys the agent does
  // not have): that query is the legacy list's, which applies every tick as on main.
  const rubricBeyondServer =
    rubricView && !serverRubricFits(pruneRubricSelection(filters.rubric ?? [], urlRubricJob?.rubric_metrics ?? []));
  /** The rubric view whose counts read failed (that query only: the next one asks the server again). */
  const [rubricCountsFailedFor, setRubricCountsFailedFor] = useState<string | null>(null);
  const rubricNeedsLegacy = rubricView && (serverRubric === "no" || rubricBeyondServer || rubricCountsFailedFor === filterKey);
  /**
   * Whether the server counts the candidate groups (2026-12-16). An API older than them answers its
   * counts without `group`: the page then shows the legacy list, which works the groups out itself, so
   * both modes show the same bar.
   */
  const serverGroups = useServerGroupCapability();
  /** This query's mode: the server list, unless it cannot answer this query (422, a rubric view, no groups). */
  const serverMode = serverSession && !serverUnsupported && !rubricNeedsLegacy && serverGroups !== "no";
  // Candidate buckets: the strip, the row checkboxes and the bar exist only when this API has them. The
  // selection lives here, not in the address: it survives page turns and filter changes (both list modes).
  const bucketsOn = useBucketsReady();
  const bucketSelection = useBucketSelection();

  // The whole list, in legacy mode only (server mode reads one page and the counts below).
  // In a server session the legacy list serves only some views (a rubric view, a query the server
  // refused): once it is held for this role it is reused between them, as the legacy page reuses it
  // between filter changes, and reloaded on what reloads it there (a role change, Retry, an upload, a
  // failed read). Outside a server session this is exactly the legacy effect.
  // M045 S14: one cached read per role (fresh 30 s, never read again on focus): a role held from
  // before shows at once; another role opens on the loading state as before. Off in server mode, where
  // a list held for this role is still returned (as the held list was).
  // In a server session the legacy list serves only some views (a rubric view, a query the server
  // refused): once read for this role during this visit it is reused between them, as the held list
  // was, and read again only on what reloads it (a role change, Retry, an upload, a failed read).
  const listVisitStart = useRef(Date.now());
  const listHeldThisVisit = useRef<{ key: string; at: number } | null>(null);
  const listKeyNow = roleId ?? "";
  const listHeld = serverSession && listHeldThisVisit.current?.key === listKeyNow;
  const listQuery = useCandidateListQuery(roleId ?? null, !serverMode && !listHeld, appQueryClient);
  if (
    serverSession && listQuery.data !== undefined && !listQuery.isError
    && listQuery.dataUpdatedAt >= listVisitStart.current && listHeldThisVisit.current?.key !== listKeyNow
  ) {
    listHeldThisVisit.current = { key: listKeyNow, at: listQuery.dataUpdatedAt };
  }
  const rawCandidates: Candidate[] | null = listQuery.data ?? null;
  // A failed read is shown when no list is held for this role, or over a held one when it is a refusal; a
  // failed refresh behind a held list (focus, a revisit) keeps the list.
  const listReadError = listQuery.error;
  const error: string | null =
    listReadError !== null && (listQuery.data === undefined || isAccessRefusal(listReadError))
      ? `The candidate list couldn't load. ${apiErrorCopy(listReadError)}`
      : null;
  /** True once a candidate load has succeeded; keeps the list panel header mounted across reloads. */
  const [everLoaded, setEverLoaded] = useState(false);
  if (rawCandidates !== null && !serverMode && !everLoaded) setEverLoaded(true);
  /** Read this role's list again from nothing (the loading state shows), as a Retry always did. */
  const reloadLegacyList = useCallback(() => {
    listHeldThisVisit.current = null;
    void appQueryClient.client.resetQueries({ queryKey: queryKeys.candidateList(queryPrefix, roleId ?? null), exact: true });
  }, [appQueryClient, queryPrefix, roleId]);

  // Every mutation rebuilds the full filter set from the current URL so no
  // dimension (status / recommendation / resume review / intake / assessed /
  // role) is dropped.
  // Built on the URL last asked for (see `writeSearch`), not the one of the last render.
  const applyFilters = useCallback(
    (next: Partial<CandidateFilters> | ((current: CandidateFilters) => Partial<CandidateFilters>)) =>
      writeSearch((base) => withFilters(base, next)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [writeSearch],
  );

  const toggleFromList = (list: string[], value: string) =>
    list.includes(value) ? list.filter((v) => v !== value) : [...list, value];

  const toggleRecommendation = useCallback(
    (rec: string) =>
      applyFilters((current) => ({ recommendations: toggleFromList(current.recommendations, rec) })),
    [applyFilters],
  );

  const toggleResumeReview = useCallback(
    (value: string) =>
      applyFilters((current) => ({ resumeReview: toggleFromList(current.resumeReview, value) })),
    [applyFilters],
  );

  const toggleIntakeType = useCallback(
    (value: string) =>
      applyFilters((current) => ({ intakeType: toggleFromList(current.intakeType, value) })),
    [applyFilters],
  );

  // A chip's × REMOVES, never toggles: a second press on it (a double click, or one made before the
  // first has landed) must not put the filter back.
  const removeStatus = useCallback(
    (status: string) => applyFilters((current) => ({ statuses: current.statuses.filter((v) => v !== status) })),
    [applyFilters],
  );
  const removeRecommendation = useCallback(
    (rec: string) =>
      applyFilters((current) => ({ recommendations: current.recommendations.filter((v) => v !== rec) })),
    [applyFilters],
  );
  const removeResumeReview = useCallback(
    (value: string) =>
      applyFilters((current) => ({ resumeReview: current.resumeReview.filter((v) => v !== value) })),
    [applyFilters],
  );
  const removeIntakeType = useCallback(
    (value: string) =>
      applyFilters((current) => ({ intakeType: current.intakeType.filter((v) => v !== value) })),
    [applyFilters],
  );
  // 0198: the TA decision ticks, nested under AI recommendation. 0244: unticking (or removing) "TA pending"
  // also clears the review priorities, which only ever narrow it.
  const toggleTaDecision = useCallback(
    (value: string) => {
      if (!(TA_ORDER as readonly string[]).includes(value)) return;
      applyFilters((current) => toggleTaDecisionChoice(current, value as (typeof TA_ORDER)[number]));
    },
    [applyFilters],
  );
  const removeTaDecision = useCallback(
    (value: string) => applyFilters((current) => removeTaDecisionChoice(current, value)),
    [applyFilters],
  );
  // 0244 (M058): the review priority ticks, nested under "TA pending". Ticking one also ticks "TA pending".
  const toggleTaPriority = useCallback(
    (value: string) => {
      if (!(TA_PRIORITY_ORDER as readonly string[]).includes(value)) return;
      applyFilters((current) => toggleTaPriorityChoice(current, value as (typeof TA_PRIORITY_ORDER)[number]));
    },
    [applyFilters],
  );
  const removeTaPriority = useCallback(
    (value: string) => applyFilters((current) => ({ taPriorities: (current.taPriorities ?? []).filter((v) => v !== value) })),
    [applyFilters],
  );

  // THE GROUP FILTER (owner, 2026-12-16): the colour bar's entries and the Filters panel's Status ticks.
  const toggleGroupFilter = useCallback(
    (group: string) =>
      applyFilters((current) =>
        toggleGroup({ groups: current.groups ?? [], statuses: current.statuses }, group as CandidateGroup, isSubStatusKey),
      ),
    [applyFilters],
  );
  /** A Disconnected sub-status: on or off, with Disconnected kept chosen. */
  const toggleSubStatus = useCallback(
    (sub: string) =>
      applyFilters((current) => {
        const groups = current.groups ?? [];
        const statuses = toggleFromList(current.statuses, sub);
        // Turning a reason ON chooses Disconnected too; turning one off leaves the groups as they are.
        const on = statuses.includes(sub);
        return {
          statuses,
          groups: !on || groups.includes("disconnected") ? groups : CANDIDATE_GROUP_ORDER.filter((g) => g === "disconnected" || groups.includes(g)),
        };
      }),
    [applyFilters],
  );
  const removeGroup = useCallback(
    (group: CandidateGroup) =>
      applyFilters((current) => {
        const groups = (current.groups ?? []).filter((g) => g !== group);
        return { groups, statuses: groups.includes("disconnected") ? current.statuses : current.statuses.filter((s) => !isSubStatusKey(s)) };
      }),
    [applyFilters],
  );

  // THE DATE FILTERS. "Custom range" opens the two day fields; the range applies once both are set.
  const [customOpen, setCustomOpen] = useState<{ added: boolean; scored: boolean }>({ added: false, scored: false });
  const setDateChoice = useCallback(
    (which: "added" | "scored", choice: DateChoice) => {
      if (choice === "custom") {
        setCustomOpen((was) => ({ ...was, [which]: true }));
        return;
      }
      setCustomOpen((was) => ({ ...was, [which]: false }));
      applyFilters({ [which]: choice === "any" ? null : ({ kind: "preset", preset: choice } as DateFilter) });
    },
    [applyFilters],
  );
  const applyDateRange = useCallback(
    (which: "added" | "scored", range: { from: string; to: string }) =>
      applyFilters({ [which]: { kind: "range", from: range.from, to: range.to } as DateFilter }),
    [applyFilters],
  );
  const removeDate = useCallback(
    (which: "added" | "scored") => {
      setCustomOpen((was) => ({ ...was, [which]: false }));
      applyFilters({ [which]: null });
    },
    [applyFilters],
  );

  const setRole = useCallback(
    (nextRole: string) => applyFilters({ roleId: nextRole || null }),
    [applyFilters],
  );

  // 0171: Reviewed / Not reviewed, on each candidate's latest phone screening. AND-ed with every other filter.
  const setReview = useCallback(
    (next: ReviewFilter) => applyFilters({ review: next === "all" ? null : next }),
    [applyFilters],
  );

  // The Filters panel (owner-approved picture "Filter A"): its row, and its Clear all, which clears what
  // the panel holds. The "Active filters" line's Clear all still clears every filter, as before.
  const filterRowRef = useRef<HTMLDivElement>(null);
  const clearPanelFilters = useCallback(
    () => applyFilters({ groups: [], statuses: [], recommendations: [], intakeType: [], resumeReview: [], rubric: [], taDecisions: [], taPriorities: [], lead: null }),
    [applyFilters],
  );

  /**
   * Where the keyboard should be after a chip or "Clear all" on the Active filters line goes: a chip's
   * remove button (by name) or, null, the Filters button. A cleared role reloads the list and takes the
   * whole row away for a moment; focus would fall to the page. This puts it back once the row is drawn
   * again. `undefined`: nothing to keep.
   */
  const focusWantRef = useRef<{ name: string | null; reloads: boolean; sawReload: boolean } | undefined>(undefined);
  /** `reloads`: the change takes the role off, so the list reloads and the row goes away for a moment. */
  const keepFocus = useCallback((name: string | null, reloads = false) => {
    focusWantRef.current = { name, reloads, sawReload: false };
  }, []);

  // Picking a job clears any `?role=` (the dropdown no longer offers roles);
  // "All jobs" clears both.
  const setJob = useCallback(
    (nextJob: string) => applyFilters({ jobId: nextJob || null, roleId: null }),
    [applyFilters],
  );

  // The role filter lists only the roles the server flags `has_ashby_mapping`
  // (a live, paused or drift Ashby job mapping), by role title (owner
  // decision, M008), or every role on an API older than the flag. A role in
  // the URL that is not offered falls back to "All roles" once the roles have
  // loaded: REPLACING the history entry, so Back does not return to a filter
  // the control cannot show. No listed roles hides the control, as on the
  // Dashboard.
  const roleById = useMemo(() => {
    const byId = new Map<string, Role>();
    for (const r of roles) byId.set(r.id, r);
    return byId;
  }, [roles]);
  // THE ACTIVE / PAUSED BOX IS GONE (owner, 2026-12-16). `parseCandidateFilters` no longer reads `ashby`,
  // so an old link opens the full list; the key is taken out of the address (REPLACE, keeping the page,
  // its size and sort), so the address says what the page shows.
  const staleAshbyParam = searchParams.has("ashby");
  useEffect(() => {
    if (!staleAshbyParam) return;
    writeSearch(
      (base) => applyCandidateListView(buildCandidateSearch(parseCandidateFilters(base)), parseCandidateListView(base)),
      { replace: true },
    );
  }, [staleAshbyParam, writeSearch]);

  // THE ASHBY JOB DROPDOWN (owner request 2026-12-07). One role can be mapped
  // to several Ashby jobs, so the dropdown lists JOBS and filters the loaded
  // rows on their own `ashby_job_id`, client-side, where the Active / Paused
  // scope is applied: every figure, strip, chip and the table re-base on the
  // job as they re-base on a role. `?role=` links keep working (server-side
  // load, "Role:" chip); the role is just no longer offered here.
  //
  // FALLBACK, no regression: the web and the API deploy separately. When the
  // jobs read fails, or the loaded rows do not carry `ashby_job_id`, the ROLE
  // dropdown is shown exactly as before and a `job` in the URL is dropped
  // (REPLACE) once that is known. The "rows lack it" verdict is kept across a
  // reload, so the control does not flip while a role reloads the list.
  // Server mode: every row carries `ashby_job_id`.
  const rowsLackJobIdNow = serverSession
    ? false
    : rawCandidates && rawCandidates.length > 0 ? !candidatesCarryJobId(rawCandidates) : null;
  const rowsLackJobIdRef = useRef(false);
  if (rowsLackJobIdNow !== null) rowsLackJobIdRef.current = rowsLackJobIdNow;
  const rowsLackJobId = rowsLackJobIdNow ?? rowsLackJobIdRef.current;
  const jobsSettled = jobsLoaded || jobsFailed;
  const jobOptions = useMemo(() => jobFilterOptions(jobs, roles), [jobs, roles]);
  /**
   * The job dropdown can answer: jobs read, at least one job to offer, rows
   * carry the id. An EMPTY job list is role mode too: an interviewer is shown
   * only the mappings they own, and mappings are made by admins, so theirs can
   * be empty while their roles are mapped. They keep the role dropdown they
   * had rather than losing the control altogether.
   */
  const jobMode = jobsLoaded && jobOptions.length > 0 && !rowsLackJobId;
  /** Show today's role dropdown instead. Neither shows until the jobs read settles. */
  const roleMode = jobsSettled && !jobMode;
  /**
   * The EFFECTIVE job: what the URL asked for, if the job filter can answer it
   * AND the job is one of the options. An unknown job (archived since the link
   * was made, or another owner's) filters nothing while the effect below drops
   * it, so the page never paints an empty list for a job it cannot name.
   */
  const selectedJob = jobMode && urlJobId ? jobOptions.find((option) => option.id === urlJobId) : undefined;
  const jobId = selectedJob ? urlJobId : null;
  // A deep link with `?job=` waits for the jobs read rather than flashing the
  // unscoped set, then either applies or is dropped.
  const awaitingJobs = urlJobId !== null && !jobsSettled;
  const dropUnusableJob = urlJobId !== null && roleMode;
  useEffect(() => {
    if (!dropUnusableJob) return;
    writeSearch((base) => withFilters(base, { jobId: null }), { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dropUnusableJob, filterKey, writeSearch]);
  // A job not among the options falls back to "All jobs": only once the jobs
  // have loaded, never because the read failed.
  const resetJob = jobMode && shouldResetRoleFilter(urlJobId, jobsLoaded, jobOptions);
  useEffect(() => {
    if (!resetJob) return;
    writeSearch((base) => withFilters(base, { jobId: null }), { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetJob, filterKey, writeSearch]);
  /**
   * M045 S11, SERVER MODE: one page of rows (`/api/candidates/page`) and every count
   * (`/api/candidates/facets`), asked in parallel from the URL's filters and view. The job is the one
   * the page applies (`jobId`: a job in the URL waits for the jobs read, an unknown one is dropped as
   * above). `sf` / `sp` are the latest answers, kept while a newer read is out.
   */
  // Who is asking: the user AND the role (an admin who becomes an interviewer keeps no admin-scope
  // anchors, counts or Rubric groups).
  const serverUserId = useAuthUserId();
  const serverUserRole = useAuthRole();
  const serverUserKey = serverUserId === null ? null : `${serverUserId}|${serverUserRole ?? ""}`;
  // The Rubric group's key: its counts depend only on the scope, role, job and job state (S11b).
  const appliedRubricJob = jobId !== null ? jobs.find((job) => job.id === jobId) : undefined;
  const appliedRubricMetrics = appliedRubricJob?.rubric_metrics ?? [];
  const rubricGroupKey =
    appliedRubricMetrics.length > 0
      ? `${serverUserKey ?? ""}|${filters.roleId ?? ""}|${jobId}|`
      : null;
  // The ticks sent: only with an applied job whose jobs entry carries its agent's metrics, and only the
  // keys that agent has (so a link with unknown keys never meets the server's bounds); none otherwise,
  // so the server never narrows by ticks the page cannot show (legacy does not narrow either).
  // 0227: the bucket is sent only where the server list can apply it (server mode, not refused in this tab);
  // the server checks the reader's access itself.
  const bucketFilterRefused = useBucketFilterRefused();
  const bucketFilterOn = serverMode && !bucketFilterRefused;
  // 0228: a bucket that fills itself has no members, so as the list's bucket it is an empty list under its
  // name: it is never sent (a link to one is turned into its filters or its page, below). Until a fresh read of
  // the person's buckets says what a link's bucket is, the list waits (bounded: `useBucketKind`).
  const bucketsState = useBucketsState();
  const bucketEntry = useBucketEntry(filters.bucket ?? null);
  const bucketKind = useBucketKind(filters.bucket ?? null);
  const bucketFillsItself = bucketKind === "auto";
  const bucketKindPending = bucketFilterOn && (filters.bucket ?? null) !== null && (bucketKind === "pending" || bucketFillsItself);
  const serverFilters: CandidateFilters = {
    ...filters,
    bucket: bucketFilterOn && !bucketKindPending ? filters.bucket ?? null : null,
    jobId,
    rubric: rubricGroupKey !== null ? pruneRubricSelection(filters.rubric ?? [], appliedRubricMetrics) : [],
  };
  const serverFilterQuery = serverFilterParams(serverFilters).toString();
  const server = useServerCandidateList({
    enabled: serverSession && !rubricNeedsLegacy && !awaitingJobs && serverGroups !== "no" && !bucketKindPending,
    filterQuery: serverFilterQuery,
    view,
    userKey: serverUserKey,
    unsupportedKey: filterKey,
    rubricGroupKey,
  });
  const sf = serverMode ? server.facets.answer : null;
  const sp = serverMode ? server.page.answer : null;
  /** The counts for the URL as it is now (not the last one's), for what is announced. */
  const sfCurrent = sf && server.facets.answerKey === server.facetsKey ? sf : null;
  // S11b: a rubric view whose counts read failed is shown from the legacy list (that query only), so
  // the Rubric group is never drawn without counts while the rows are narrowed by its ticks.
  // Only a failure of the read for THIS address counts (an error kept on screen from another view does not).
  const rubricCountsFailed =
    serverMode && rubricView && server.facets.error !== null && server.facets.errorKey === server.facetsKey && !server.facets.loading;
  useEffect(() => {
    if (rubricCountsFailed) setRubricCountsFailedFor(filterKey);
  }, [rubricCountsFailed, filterKey]);
  /**
   * Server mode's "no candidates at all" (legacy: the role's load came back empty): nothing in the
   * caller's scope for this role (`job_state.all` counts owner, role and job, before Active / Paused).
   * With a job chosen the role may still hold candidates, so that is "nothing matches" instead. Before
   * the counts answer, an unfiltered empty page says the same.
   */
  const serverRawEmpty = sf
    ? sf.job_state.all === 0 && jobId === null && !filters.lead && !filters.bucket
    : sp !== null && sp.total === 0 && !hasActiveFilters({ ...filters, roleId: null });

  /**
   * 0218, THE LEAD TYPE (owner, 2026-12-17): warm (Hello Christy) or cold (New Lead) leads. Scope, like the
   * job: every count below re-bases on it. Shown and applied only while the lanes can be read (server mode:
   * the counts answer carries `lead`; legacy: every loaded row carries `lead_lane`). Without them a `lead` in
   * the address keeps its chip, a line says it does not apply, and the list is not narrowed by it.
   */
  const leadAvailable = serverMode ? sf !== null && sf.lead !== undefined : rawCandidates !== null && rowsCarryLeadLane(rawCandidates);
  const leadWaiting = (serverMode ? sf !== null : (rawCandidates?.length ?? 0) > 0) && !leadAvailable && Boolean(filters.lead);
  const lead = leadAvailable ? (filters.lead ?? null) : null;

  /** The loaded rows inside the chosen job (all of them with none). Client-side only. */
  const jobScoped = useMemo(() => {
    if (!rawCandidates) return null;
    return jobId ? rawCandidates.filter((c) => c.ashby_job_id === jobId) : rawCandidates;
  }, [rawCandidates, jobId]);


  /** Candidates inside the chosen job and lead type; the rest of the page reads this. */
  const candidates = useMemo(() => {
    // Server mode loads no list: everything below that reads it reads the server's answers instead.
    if (serverMode || !jobScoped || awaitingJobs) return null;
    return lead ? jobScoped.filter((c) => c.lead_lane === lead) : jobScoped;
  }, [serverMode, jobScoped, awaitingJobs, lead]);

  /**
   * THE RUBRIC FILTER (0183, owner-approved picture "Variant A, pick a job first"). Needs both halves
   * from the API: every loaded row carries `rubric` and every job carries `rubric_metrics`. Then, with no
   * job chosen, a quiet line; with a job whose agent has no rubric, another; with one that has, its
   * metrics. A rating counts only on the agent's own rubric and under the metric's current definition
   * (rubricFilter.ts); counts, offered metrics and matching all read the same loaded set (`candidates`).
   *
   * A link's ticks are pruned (by REPLACE) only when the data IS present and a key is genuinely not
   * offered for the job. While the ratings cannot be read (a failed read, an older API) the URL is left
   * alone, no rubric filter applies, and the panel and the chips area say so: a filter the user set is
   * never dropped while the list quietly widens.
   */
  // Server mode (S11b): everything but the group's counts comes from the jobs read and the URL; the
  // counts come from the Rubric group held for THIS job's key (never from another address's counts
  // answer: Back / Forward and a job change cannot prune ticks against the wrong group). With no group
  // held yet for a rubric job, the group is not drawn and no tick is pruned, as legacy before its data.
  const serverRubricGroup = serverMode ? server.rubricGroup : null;
  // The counts answer for THIS address says the job has no Rubric group although the jobs read gives its
  // agent metrics (the two reads disagree): the ratings are "unavailable", as legacy says when they fail.
  const serverRubricRefused = serverMode && rubricGroupKey !== null && sfCurrent !== null && sfCurrent.rubric === null;
  const rubricRowsPresent = serverMode ? !serverRubricRefused : rawCandidates !== null && rowsCarryRubric(rawCandidates);
  const rubricJobsPresent = jobsLoaded && jobs.every((job) => Array.isArray(job.rubric_metrics));
  const rubricDataPresent = jobMode && rubricRowsPresent && rubricJobsPresent;
  const rubricSettled = serverMode
    ? jobMode && jobsSettled && (rubricGroupKey === null || serverRubricGroup !== null || serverRubricRefused)
    : jobMode && jobsSettled && rawCandidates !== null && candidates !== null;
  const rubricUnavailable = rubricSettled && !rubricDataPresent;
  const rubricJob = rubricDataPresent && selectedJob ? jobs.find((job) => job.id === selectedJob.id) : undefined;
  const rubricRoleId = rubricJob?.role_id && (rubricJob.rubric_metrics?.length ?? 0) > 0 ? rubricJob.role_id : null;
  const rubricMetrics = useMemo(
    () => {
      if (!rubricRoleId || !rubricJob?.rubric_metrics) return [];
      // Server mode: the group decides which retired metrics are offered; before it, every metric of the
      // agent, so a link's ticks keep their chips (names from the jobs read) while the group is out.
      if (serverMode) return serverRubricGroup ? offeredServerRubricMetrics(rubricJob.rubric_metrics, serverRubricGroup) : rubricJob.rubric_metrics;
      return offeredRubricMetrics(rubricJob.rubric_metrics, candidates ?? [], rubricRoleId);
    },
    [rubricRoleId, rubricJob, candidates, serverMode, serverRubricGroup],
  );
  /** Current definitions of EVERY metric of the job's agent (retired ones: their newest version's). */
  const rubricScope = useMemo(
    () => (rubricRoleId && rubricJob?.rubric_metrics ? rubricScopeOf(rubricRoleId, rubricJob.rubric_metrics) : null),
    [rubricRoleId, rubricJob],
  );
  const rubric: RubricSelection = useMemo(
    () => (rubricScope ? pruneRubricSelection(filters.rubric ?? [], rubricMetrics) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rubricScope, rubricMetrics, filterKey],
  );
  // Only with the data in hand: a key the job does not offer (or a link with no job) is dropped.
  const dropUnusableRubric = rubricSettled && rubricDataPresent && (filters.rubric?.length ?? 0) !== rubric.length;
  useEffect(() => {
    if (!dropUnusableRubric) return;
    writeSearch((base) => withFilters(base, { rubric }), { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dropUnusableRubric, filterKey, writeSearch]);
  const toggleRubric = useCallback(
    (key: string, level: RubricLevel) =>
      applyFilters((current) => ({
        rubric: toggleRubricLevel(current.rubric ?? [], key, level, rubricMetrics.map((m) => m.key)),
      })),
    [applyFilters, rubricMetrics],
  );
  const removeRubric = useCallback(
    (key: string) => applyFilters((current) => ({ rubric: removeRubricMetric(current.rubric ?? [], key) })),
    [applyFilters],
  );
  /** The filters as they apply: the rubric ticks the chosen job can offer, and no others. */
  const appliedFilters: CandidateFilters = { ...filters, rubric };
  /**
   * 0198, THE TA DECISION FILTER. It applies only while the rows carry `ta_decision` (legacy: every loaded
   * row; server mode: the counts answer carries the TA group). Without it (the server has it switched off,
   * an older API, the decisions could not be read) a `ta` in the address is kept, never pruned: its chips
   * stay, a line says it is not available right now, and the list is not narrowed by it (the rubric's
   * rule: a filter the user set is never dropped while the list quietly widens). In a server session a
   * server that does not take `ta` answers 422, and that query is the legacy list's, with the same rule.
   */
  const taSettled = serverMode ? sf !== null : rawCandidates !== null && rawCandidates.length > 0;
  const taAvailable = serverMode ? sf !== null && sf.ta_decision !== undefined : rawCandidates !== null && rowsCarryTaDecision(rawCandidates);
  const taTicksWaiting = taSettled && !taAvailable && (filters.taDecisions?.length ?? 0) > 0;
  /**
   * 0244 (M058), THE REVIEW PRIORITY FILTER. It narrows TA pending to the ticked bands, and applies only
   * while the rows carry `ta_priority` (on every row or on none: legacy, every loaded row; server mode, the
   * page's rows, or a page answered for a query that carries `priority`, since a server that cannot apply it
   * answers 422 and that query is the legacy list's). Otherwise a `priority` in the address is kept with its
   * chips, a line says it does not apply, and the list is not narrowed by it.
   */
  const priorityChosen = (filters.taPriorities?.length ?? 0) > 0;
  const priorityAvailable = serverMode
    ? sp !== null && (priorityChosen || rowsCarryTaPriority(sp.rows))
    : rawCandidates !== null && rowsCarryTaPriority(rawCandidates);
  const prioritySettled = serverMode ? sp !== null : rawCandidates !== null && rawCandidates.length > 0;
  const priorityWaiting = prioritySettled && !priorityAvailable && priorityChosen;
  /**
   * The Scorecard date filter needs the rows' `scorecard_at` (legacy: every loaded row carries the field;
   * server mode: the server applies it, and one that cannot answers 422, which is the legacy list's).
   * Without it a `scored` in the address is kept with its chip, said not to apply, and not applied.
   */
  const scoredAvailable = serverMode || (rawCandidates !== null && rawCandidates.length > 0 && rawCandidates.every((c) => "scorecard_at" in c));
  const scoredWaiting = !serverMode && rawCandidates !== null && rawCandidates.length > 0 && !scoredAvailable && Boolean(filters.scored);
  // `now`: the date presets are read with the clock at the time the rows are filtered.
  const rubricContext = { rubricScope, taAvailable, priorityAvailable, scoredAvailable, now: Date.now() };
  /** A link's ticks that cannot be applied right now: said beside the chips, never dropped. */
  const rubricTicksWaiting = rubricUnavailable && (filters.rubric?.length ?? 0) > 0;
  // The dropdown lists ALL mapped roles.
  const roleOptions = useMemo(() => roleFilterOptions(roles), [roles]);
  const resetRole = shouldResetRoleFilter(roleId, rolesLoaded, roleOptions);
  useEffect(() => {
    if (!resetRole) return;
    writeSearch((base) => withFilters(base, { roleId: null }), { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetRole, filterKey, writeSearch]);

  // Every filter off, the review choice too (it is not in EMPTY_CANDIDATE_FILTERS, so this is built from
  // nothing, not merged onto the base); the rows per page and the sort are kept.
  /** A bucket just chosen in the dropdown, until the server has answered for it (0227, below). */
  const bucketChosenRef = useRef<string | null>(null);
  const clearFilters = useCallback(
    () => {
      bucketChosenRef.current = null;
      writeSearch((base) =>
        applyCandidateListView(buildCandidateSearch(EMPTY_CANDIDATE_FILTERS), { ...parseCandidateListView(base), page: 1 }),
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [writeSearch],
  );

  /**
   * 0227, A BUCKET AS A FILTER (owner: "make this as well"). `?bucket=<id>` narrows the list with every other
   * filter, on the server only: the counts, the colour bar and the walk all take it. Choosing a bucket in the
   * Buckets dropdown filters in place; its "Open" link still goes to the bucket page. Where the list cannot be
   * narrowed by it, the page never shows a wider list under its name:
   *   - the whole tab cannot (the legacy list, an API or database before 0227 that answers 422, an API without
   *     the groups): the bucket is dropped from the address (no error), and a bucket just chosen opens its page;
   *   - this query alone cannot (a rubric view the server cannot count, another filter it refuses): the chip
   *     goes, the bucket stays in the address and applies again with the server list.
   * Whether the bucket applies is the server's call (it checks access); the person's bucket list only names
   * it, so a failed read of that list never drops the filter. One the reader cannot open (deleted, no longer
   * shared) is an empty list from the server: "not available" is said only after a fresh read of the list
   * still lacks it and the server's list for it is empty.
   */
  const navigate = useNavigate();
  const bucket = filters.bucket ?? null;
  const bucketName = useBucketName(bucket);
  // Not shown (no chip, no "Bucket" in the dropdown) until it is known not to fill itself.
  const bucketShown = bucketFilterOn && !bucketKindPending ? bucket : null;
  const bucketNeverHere = bucketFilterRefused || !serverSession || serverGroups === "no";
  useEffect(() => {
    if (!bucket || bucketFilterOn) return;
    // A bucket that fills itself is turned into its filters or its page (below); one not known yet waits.
    if (bucketFillsItself || bucketKind === "pending") return;
    const chosen = bucketChosenRef.current === bucket;
    if (!chosen && !bucketNeverHere) return;
    bucketChosenRef.current = null;
    writeSearch((base) => withFilters(base, { bucket: null }), { replace: true });
    if (chosen) navigate(`/buckets/${bucket}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bucket, bucketFilterOn, bucketNeverHere, bucketFillsItself, bucketKind]);
  /**
   * 0228, A LINK TO A BUCKET THAT FILLS ITSELF (`?bucket=<its id>`): never an empty list under its name. Its
   * owner gets its saved filters in place of the address; a colleague (who does not see the filters) gets its
   * page, as does an owner whose filters cannot be read (the page says why).
   */
  const bucketNowRef = useRef(bucket);
  bucketNowRef.current = bucket;
  const autoLinkRef = useRef<string | null>(null);
  const bucketOwned = bucketEntry?.mine === true;
  useEffect(() => {
    if (!bucket || !bucketFillsItself || autoLinkRef.current === bucket) return;
    autoLinkRef.current = bucket;
    bucketChosenRef.current = null;
    if (!bucketOwned) {
      navigate(`/buckets/${bucket}`, { replace: true });
      return;
    }
    void bucketFiltersAddress(bucket).then((address) => {
      if (bucketNowRef.current !== bucket) return;
      navigate(address !== null ? `/candidates?${address}` : `/buckets/${bucket}`, { replace: true });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bucket, bucketFillsItself, bucketOwned]);
  // Once the server has answered for the bucket chosen, it is an ordinary filter: a later switch to the
  // legacy list drops it like any other and never opens the bucket page unasked.
  const bucketPageNow = serverMode && server.page.answerKey === server.pageKey ? server.page.answer : null;
  const bucketAnswered = bucketShown !== null && bucketPageNow !== null;
  useEffect(() => {
    if (bucketAnswered && bucketChosenRef.current === bucketShown) bucketChosenRef.current = null;
  }, [bucketAnswered, bucketShown]);
  // A malformed `?bucket=` is never sent; it leaves the address too.
  const rawBucketParam = searchParams.get("bucket");
  useEffect(() => {
    if (rawBucketParam === null || bucket !== null) return;
    writeSearch(
      (base) => {
        const next = new URLSearchParams(base);
        next.delete("bucket");
        return next;
      },
      { replace: true },
    );
  }, [rawBucketParam, bucket, writeSearch]);
  // Not in the person's list: read the list again once (a bucket made or shared a moment ago) before saying so.
  const bucketUnnamed = bucketShown !== null && bucketsState === "ready" && bucketName === null;
  const [bucketRecheckedFor, setBucketRecheckedFor] = useState<string | null>(null);
  useEffect(() => {
    if (!bucketUnnamed || bucketShown === null || bucketRecheckedFor === bucketShown) return undefined;
    let live = true;
    const id = bucketShown;
    void refreshBuckets(serverUserId).finally(() => {
      if (live) setBucketRecheckedFor(id);
    });
    return () => {
      live = false;
    };
  }, [bucketUnnamed, bucketShown, bucketRecheckedFor, serverUserId]);
  const bucketMissing = bucketUnnamed && bucketRecheckedFor === bucketShown && bucketPageNow !== null && bucketPageNow.total === 0;
  const chooseBucket = useCallback(
    (id: string | null) => {
      bucketChosenRef.current = id;
      applyFilters({ bucket: id });
    },
    [applyFilters],
  );
  /** A bucket the Priority assistant made: filtered in place where the list can take a bucket, else its page. */
  const openAssistantBucket = useCallback(
    (id: string) => {
      if (bucketFilterOn) chooseBucket(id);
      else navigate(`/buckets/${encodeURIComponent(id)}`);
    },
    [bucketFilterOn, chooseBucket, navigate],
  );
  const removeBucket = useCallback(() => {
    bucketChosenRef.current = null;
    applyFilters({ bucket: null });
  }, [applyFilters]);

  /** Clear the search now (no debounce) and keep the cursor in the box. */
  const clearSearch = useCallback(() => {
    setDraft("");
    committed.current = "";
    if (filters.query) {
      writeSearch((base) => withFilters(base, { query: "" }), { replace: true });
    }
    searchInputRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, writeSearch]);

  // 0171: the review filter shows only when the API answered review states for the rows (an older API, or
  // a failed marks read, leaves them off); a `review` in the URL then filters nothing.
  // Server mode: the read model carries every row's review state, so the filter is there whenever the
  // scope holds a candidate (legacy: whenever the loaded rows carry it).
  const reviewAvailable = serverMode
    ? (sf !== null ? !serverRawEmpty : sp !== null && sp.rows.length > 0) &&
      (sp === null || sp.rows.length === 0 || rowsCarryReviewState(sp.rows))
    : rawCandidates ? rowsCarryReviewState(rawCandidates) : false;
  const review = reviewAvailable ? (filters.review ?? null) : null;
  const reviewerId = useAuthUserId();
  // Each row's review state: its own Review column on a wide window, a line under the Status badge on a
  // narrower one (`useReviewColumn` says why). Neither when the API answered no states.
  const reviewWide = useReviewColumn();
  const reviewColumn = reviewAvailable && reviewWide;
  const reviewLine = reviewAvailable && !reviewWide;
  const visible = useMemo(
    () =>
      (candidates ?? []).filter(
        (c) => matchesCandidateFilters(c, { ...appliedFilters, review }, rubricContext) && matchesCandidateSearch(c, filters.query),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [candidates, filterKey, review, rubric, rubricScope, taAvailable, priorityAvailable, scoredAvailable],
  );
  /**
   * Per-choice counts for the review control: over the rows every OTHER filter and the search let through,
   * with the same predicate, so a choice's number is exactly the rows it shows.
   */
  const reviewCounts = useMemo(() => {
    // Server mode: the same rule, counted by the server.
    if (serverMode) return reviewAvailable && sf ? sf.review : null;
    if (!reviewAvailable || !candidates) return null;
    const base = candidates.filter(
      (c) => matchesCandidateFilters(c, { ...appliedFilters, review: null }, rubricContext) && matchesCandidateSearch(c, filters.query),
    );
    return {
      all: base.length,
      not_reviewed: base.filter((c) => c.review_state === "not_reviewed").length,
      reviewed: base.filter((c) => c.review_state === "reviewed").length,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candidates, filterKey, reviewAvailable, rubric, rubricScope, serverMode, sf, taAvailable, priorityAvailable, scoredAvailable]);
  /**
   * Server mode, a search matching more than 50,000 candidates: the server counts the first 50,000, so
   * the counts that follow the search are floors. The Review choices then show no number, and the
   * figures that do show say "+".
   */
  const searchCapped = serverMode && sf !== null && sf.search_capped;
  /**
   * Server mode, the counts have not answered (their read failed): the controls stay, with no numbers
   * (the notice below says why and offers Try again). Legacy never draws a control without its rows.
   */
  const countsUnknown = serverMode && sf === null;
  /**
   * Server mode, the counts on screen answer an earlier address than the one now asked (a newer read is
   * out): the heading, the strip and the filter row are marked busy until they catch up. The heading's
   * "N of M" is composed from ONE counts answer only, never from the rows' read.
   */
  const facetsStale = serverMode && sf !== null && server.facets.answerKey !== server.facetsKey;

  /**
   * Phone is searchable only where the payload carries it: the list API nulls
   * `phone_e164` for every role that may not see it, so the placeholder never
   * advertises a search this viewer cannot run.
   */
  const phoneSearchable = useMemo(
    () => (serverMode ? sf?.phone_searchable === true : (candidates ?? []).some((c) => Boolean(c.phone_e164))),
    [candidates, serverMode, sf],
  );

  /**
   * The result count for a screen reader: ALWAYS mounted (a live region
   * announces reliably only if it exists before its text changes) and
   * DEBOUNCED, so typing "sarah" is one announcement, not five. It says the
   * count only and never echoes the query.
   */
  const [searchAnnouncement, setSearchAnnouncement] = useState("");
  // Said after a search AND after any filter change (a tick in the Filters panel, a chip, a Clear all):
  // the list changes out of sight of a screen reader either way. Not on first load.
  const firstFilterKey = useRef(filterKey);
  const [filtersChanged, setFiltersChanged] = useState(false);
  useEffect(() => {
    if (filterKey !== firstFilterKey.current) setFiltersChanged(true);
  }, [filterKey]);
  // Server mode: once the counts for THIS URL have answered (not the last URL's, still on screen).
  const searchResultCount = serverMode
    ? sfCurrent && (filters.query || filtersChanged) ? sfCurrent.visible : null
    : candidates && (filters.query || filtersChanged) ? visible.length : null;
  const searchResultCapped = serverMode && sfCurrent !== null && sfCurrent.search_capped;
  useEffect(() => {
    if (searchResultCount === null) {
      setSearchAnnouncement("");
      return;
    }
    const next =
      searchResultCount === 0
        ? "No candidates match"
        : searchResultCapped
          ? `More than ${searchResultCount.toLocaleString()} candidates match`
          : `${searchResultCount} ${searchResultCount === 1 ? "candidate matches" : "candidates match"}`;
    // Emptied first, so the same count after a different filter is still announced.
    setSearchAnnouncement("");
    const t = window.setTimeout(() => setSearchAnnouncement(next), 400);
    return () => window.clearTimeout(t);
  }, [searchResultCount, filterKey, searchResultCapped]);

  // Puts the keyboard back where a chip or "Clear all" left it (see `keepFocus`), once the row is drawn
  // again after a reload. Runs after every commit; done when the URL asked for has landed, the list is
  // drawn and focus is on something real.
  useLayoutEffect(() => {
    const want = focusWantRef.current;
    if (want === undefined) return;
    // Server mode keeps the row drawn while a newer read is out: there is no reload to wait for.
    const drawn = serverMode ? sf !== null : candidates !== null;
    if (!drawn) want.sawReload = true;
    // The list is keyed by the URL's role (M045 S14), so once the URL asked for has landed, `candidates`
    // is that role's list: a role held in the cache draws at once with no reload to wait for.
    const settled = drawn && askedRef.current === null;
    const active = document.activeElement;
    const lost = !active || active === document.body || active === document.documentElement;
    if (lost) {
      const chip = want.name
        ? Array.from(document.querySelectorAll<HTMLElement>("[data-active-filters] [data-chip-remove]")).find(
            (el) => el.getAttribute("aria-label") === want.name,
          )
        : undefined;
      const target = chip ?? filterRowRef.current?.querySelector<HTMLElement>("[data-filters-button]") ?? null;
      target?.focus();
      if (target && settled) focusWantRef.current = undefined;
      return;
    }
    if (settled) focusWantRef.current = undefined;
  });

  /**
   * The order the view asks for. Asking for the arrivals, by filter or search, is
   * asking to see them where the API put them.
   */
  const ordered = useMemo(
    () =>
      orderCandidates(visible, view, {
        keepArrivals: filters.arriving || filters.resumeReview.length > 0 || filters.query !== "",
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [visible, view.sort, view.dir, filterKey],
  );

  // "Next not reviewed" on a candidate's page walks this list in this order (all pages, the filters as they
  // are). Handed over in router state; none when the rows do not carry review states.
  const reviewQueue = useMemo(
    () => (!serverMode && reviewAvailable ? reviewQueueOf(ordered) : null),
    [ordered, reviewAvailable, serverMode],
  );
  /**
   * The record's router state. Legacy: the list's order and not-reviewed rows (pull request 551). Server mode: the
   * list's query instead (design 3d, at most 2 KB), from which the record asks the server for the next
   * one; none when the list shows no review states, as legacy hands no queue then.
   */
  const serverListQuery = serverMode && reviewAvailable ? listQueryForState(`?${serverListParams(serverFilters, view).toString()}`) : null;
  const linkState = serverMode
    ? { listSearch, ...(serverListQuery !== null ? { listQuery: serverListQuery } : {}) }
    : { listSearch, reviewQueue };

  /**
   * The page and its size live in the URL, with REPLACE: a page is a place in
   * one list, not a step to go Back through, and Back from a candidate returns
   * here. A new page starts at the top of the table.
   */
  const tableTopRef = useRef<HTMLDivElement | null>(null);
  const writePage = (next: { page: number; pageSize: PageSize }) => {
    writeSearch(
      (base) =>
        applyCandidateListView(buildCandidateSearch(parseCandidateFilters(base)), {
          ...parseCandidateListView(base),
          page: next.page,
          size: next.pageSize,
        }),
      { replace: true },
    );
    tableTopRef.current?.scrollIntoView?.({ block: "start" });
  };
  const legacyPage = usePagination(ordered, 10, undefined, {
    page: view.page,
    pageSize: view.size,
    onChange: writePage,
  });
  /**
   * Server mode's pager: the server's page, in the same shape. Page numbers to row 2,000, then each
   * Next reads the page after the last row shown (the reads keep those anchors): `has_more` says one
   * more page follows, so Next stays on past the numbered pages.
   */
  const serverPageShown = serverMode ? server.page.effectivePage : view.page;
  const serverRows = sp?.rows ?? [];
  const serverPageCount = sp
    ? Math.max(1, Math.ceil((sp.total ?? 0) / view.size), serverPageShown + (sp.has_more ? 1 : 0))
    : 1;
  const serverFrom = serverRows.length > 0 ? (serverPageShown - 1) * view.size + 1 : 0;
  const serverPager: PaginationState<Candidate> = {
    page: serverPageShown,
    pageSize: view.size,
    pageCount: serverPageCount,
    total: sp?.total ?? 0,
    from: serverFrom,
    to: serverRows.length > 0 ? serverFrom + serverRows.length - 1 : 0,
    items: serverRows,
    setPage: (next) => writePage({ page: Math.max(1, next), pageSize: view.size }),
    setPageSize: (size) => writePage({ page: 1, pageSize: size }),
  };
  const page = serverMode ? serverPager : legacyPage;
  /**
   * Server mode: when the read for this address settled on another page (past the end, or past row
   * 2,000 with no way to reach that page after a reload), the address is rewritten to the page shown
   * (REPLACE), so the pager and the address always agree and Next always moves.
   */
  const settledPage =
    serverMode && server.page.answerKey === server.pageKey && !server.page.loading ? server.page.effectivePage : null;
  useEffect(() => {
    if (settledPage === null || settledPage === view.page) return;
    writeSearch(
      (base) =>
        applyCandidateListView(buildCandidateSearch(parseCandidateFilters(base)), {
          ...parseCandidateListView(base),
          page: settledPage,
        }),
      { replace: true },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settledPage, view.page, writeSearch]);
  /** Server mode, past the numbered pages: the pager says how the rest of the list is reached. */
  const pastNumberedPages = serverMode && sp !== null && (sp.total ?? 0) > LIST_OFFSET_CAP && serverPageShown >= sp.page_limit;

  /**
   * One press orders the column (Recommendation highest first, Date oldest first: FIRST_SORT_DIR), the
   * next flips it, the third hands it back.
   */
  const toggleSort = (key: CandidateSortKey) => {
    writeSearch(
      (base) => {
        const from = parseCandidateListView(base);
        const first = FIRST_SORT_DIR[key];
        const next: Pick<CandidateListView, "sort" | "dir"> =
          from.sort !== key
            ? { sort: key, dir: first }
            : from.dir === first
              ? { sort: key, dir: first === "desc" ? "asc" : "desc" }
              : { sort: null, dir: DEFAULT_CANDIDATE_VIEW.dir };
        return applyCandidateListView(buildCandidateSearch(parseCandidateFilters(base)), { ...from, ...next, page: 1 });
      },
      { replace: true },
    );
  };

  // One reading of the clock per render: every row's age is measured from it, and
  // the Date column decides from it whether a date needs its year.
  const now = Date.now();
  const today = new Date(now);
  /** Shells being read among these rows: the line above the table says how many. */
  const arrivals = useMemo(() => visible.filter(isInFlightShell), [visible]);
  const oldestArrival = arrivals.reduce<string | null>(
    (oldest, c) => (oldest === null || c.created_at < oldest ? c.created_at : oldest),
    null,
  );
  // Server mode: the arrivals among every matching row, counted by the server.
  const arrivalCount = serverMode ? (sf?.arriving.count ?? 0) : arrivals.length;
  const arrivalOldest = serverMode ? (sf?.arriving.oldest_created_at ?? null) : oldestArrival;
  /** The heading's figures: the scope ("27") and, narrowed, the matching rows ("3 of 27"). */
  const scopeTotal: number | null = serverMode ? (sf ? sf.total : null) : candidates ? candidates.length : null;
  const visibleCount = serverMode ? (sf?.visible ?? sp?.total ?? 0) : visible.length;
  const visibleText = searchCapped ? `${visibleCount.toLocaleString()}+` : String(visibleCount);

  // From the EFFECTIVE job, so an unusable `?job=` never leaves a chip-less row.
  const active = hasActiveFilters({ ...appliedFilters, jobState: null, jobId, review, bucket: bucketShown });
  const narrowed = active;
  const roleTitle = roles.find((r) => r.id === roleId)?.title;

  const phoneProgressUnknown = useMemo(
    () => (serverMode ? sf?.phone_progress_unknown === true : anyPhoneProgressUnknown(candidates ?? [])),
    [candidates, serverMode, sf],
  );

  /**
   * THE GROUP COUNTS (owner, 2026-12-16): the eight groups and Disconnected's sub-statuses, over the
   * current view with every filter applied except the group and status filters themselves, so the eight
   * add up to the total the list shows with no group chosen. Legacy: counted here over the loaded rows,
   * with the same predicates as the list. Server mode: the server's counts (null when they do not add up,
   * or have not answered: no bar is drawn then).
   */
  const groupCounts: GroupCounts | null = useMemo(() => {
    if (serverMode) return sf ? groupCountsFromServer(sf.group, sf.group_sub, sf.group_total) : null;
    if (!candidates) return null;
    const ungrouped = { ...appliedFilters, groups: [], statuses: [], review };
    return countGroups(
      candidates.filter((c) => matchesCandidateFilters(c, ungrouped, rubricContext) && matchesCandidateSearch(c, filters.query)),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candidates, filterKey, review, rubric, rubricScope, taAvailable, priorityAvailable, scoredAvailable, serverMode, sf]);
  const selectedGroups: readonly CandidateGroup[] = filters.groups ?? [];

  /** 0218: the lane counts, over the view with every filter but the lane (null: none to show). */
  const leadCounts = useMemo(() => {
    if (!leadAvailable) return null;
    if (serverMode) return sf?.lead ?? null;
    if (!jobScoped || awaitingJobs) return null;
    return leadLaneCounts(jobScoped.filter(
      (c) => matchesCandidateFilters(c, { ...appliedFilters, review }, rubricContext) && matchesCandidateSearch(c, filters.query),
    ));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leadAvailable, serverMode, sf, jobScoped, awaitingJobs, filterKey, review, rubric, rubricScope, taAvailable, priorityAvailable, scoredAvailable]);
  const setLead = useCallback(
    (next: string) => applyFilters({ lead: next === "warm" || next === "cold" ? next : null }),
    [applyFilters],
  );

  // Live count per recommendation from the currently loaded set.
  const recommendationCounts = useMemo(() => {
    if (serverMode) return countMap(sf?.recommendation);
    const counts = new Map<string, number>();
    for (const c of candidates ?? []) {
      if (c.latest_recommendation) {
        counts.set(
          c.latest_recommendation,
          (counts.get(c.latest_recommendation) ?? 0) + 1,
        );
      }
    }
    return counts;
  }, [candidates, serverMode, sf]);

  // Live count per resume-review state from the currently loaded set. Derived
  // from the same one response the list already has — no extra request.
  const resumeReviewCounts = useMemo(() => {
    if (serverMode) return countMap(sf?.resume_review);
    const counts = new Map<string, number>();
    for (const c of candidates ?? []) {
      if (c.resume_review) {
        counts.set(c.resume_review, (counts.get(c.resume_review) ?? 0) + 1);
      }
    }
    return counts;
  }, [candidates, serverMode, sf]);

  // Live count per intake type, from the same loaded set and the same field
  // the row badge reads.
  const intakeTypeCounts = useMemo(() => {
    if (serverMode) return countMap(sf?.intake_type);
    const counts = new Map<string, number>();
    for (const c of candidates ?? []) {
      if (c.intake_type) {
        counts.set(c.intake_type, (counts.get(c.intake_type) ?? 0) + 1);
      }
    }
    return counts;
  }, [candidates, serverMode, sf]);

  /**
   * How many loaded candidates carry a recommendation at all.
   *
   * The recommendation bar is measured against THIS, not the full list: an
   * unscreened candidate has no recommendation, and counting them into the
   * denominator would draw a mostly-empty bar that reads as "most candidates
   * were not recommended" when it means "most have not been screened yet".
   */
  const assessedTotal = useMemo(
    () => (serverMode ? (sf?.assessed_total ?? 0) : (candidates ?? []).filter((c) => Boolean(c.latest_recommendation)).length),
    [candidates, serverMode, sf],
  );

  /**
   * The TA group (0198): per recommendation over the scope the recommendation filter keeps (legacy: the
   * loaded set; server mode: the counts answer), summed over the ticked recommendations (all three when
   * none is ticked). Null while the rows carry no TA decision: the group is then not drawn.
   */
  const taTotals = useMemo(() => {
    if (!taAvailable) return null;
    const counts = serverMode ? sf?.ta_decision ?? null : taDecisionCounts(candidates ?? [], filters.recommendations);
    return counts ? taDecisionTotals(counts, filters.recommendations) : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taAvailable, serverMode, sf, candidates, filterKey]);

  /** The Rubric group (0183): counts over the same loaded set as every other count in the panel. */
  const rubricGroup = useMemo<RubricGroupProps | null>(() => {
    if (!jobMode || !rubricSettled) return null;
    if (rubricUnavailable) return { kind: "note", note: "unavailable" };
    if (!selectedJob) return { kind: "note", note: "no_job" };
    if (!rubricRoleId || !rubricScope) return { kind: "note", note: "no_rubric" };
    const role = roleById.get(rubricRoleId);
    const agent = role?.agent_name?.trim() || role?.title?.trim() || selectedJob.label;
    const keys = rubricMetrics.map((m) => m.key);
    // Server mode: the same numbers, counted by the server over the same scope.
    const counts = serverMode && serverRubricGroup
      ? serverRubricCounts(serverRubricGroup, keys)
      : rubricLevelCounts(candidates ?? [], keys, rubricScope);
    return {
      kind: "metrics",
      agent,
      metrics: rubricMetrics.map((m) => ({
        key: m.key,
        name: m.name,
        weight: formatWeightPct(m.weight_pct),
        counts: counts.get(m.key) ?? [0, 0, 0, 0],
        selected: rubric.find((c) => c.key === m.key)?.levels ?? [],
      })),
      scoredTotal: serverMode && serverRubricGroup ? serverRubricGroup.rated_total : rubricScoredCount(candidates ?? [], rubricRoleId),
      earlierTotal: serverMode && serverRubricGroup ? serverRubricGroup.earlier_version : earlierDefinitionCount(candidates ?? [], keys, rubricScope),
      onToggle: toggleRubric,
    };
  }, [jobMode, rubricSettled, rubricUnavailable, selectedJob, rubricRoleId, rubricScope, roleById, rubricMetrics, candidates, rubric, toggleRubric, serverMode, serverRubricGroup]);

  // The facet is only meaningful where the signal exists. A deep link keeps
  // it visible so its own toggles stay reachable and removable.
  const showResumeFacet =
    resumeReviewCounts.size > 0 || filters.resumeReview.length > 0;
  // Same rule for intake: hidden on an API without the field.
  const showIntakeFacet =
    intakeTypeCounts.size > 0 || filters.intakeType.length > 0;

  /**
   * The list panel stays mounted across reloads once a list has loaded, so a
   * reload does not tear it down and the page does not jump.
   */
  // Server mode: the page's rows failing is the list failing (as legacy); the counts failing is said in
  // the filter bar and leaves the rows alone.
  const listError = serverMode
    ? server.page.error ? `The candidate list couldn't load. ${server.page.error}` : null
    : error;
  // A Retry or an upload in server mode also lets go of a held legacy list, so a rubric view after it
  // reads afresh (as the legacy page would have reloaded).
  const retryList = serverMode
    ? () => {
        listHeldThisVisit.current = null;
        void appQueryClient.client.resetQueries({ queryKey: [...areaKeys.candidates(queryPrefix), "list"] });
        server.reload();
      }
    : reloadLegacyList;
  // After an upload: the list is read again as before, and (design 4d) every other list read and the
  // Dashboard are marked stale for their next visit.
  const afterUpload = () => {
    retryList();
    markCandidateAdded(appQueryClient.client, queryPrefix);
  };
  /** Server mode: the counts or the rows have answered, so there is a list to draw. */
  const serverKnown = sf !== null || sp !== null;
  const showListPanel = serverMode
    ? !listError && serverKnown && (!serverRawEmpty || filters.query !== "")
    : !error &&
      (rawCandidates !== null ? rawCandidates.length > 0 || filters.query !== "" : everLoaded);

  /** The "Active filters" chips: the page's filters in the words a bucket that fills itself is described with. */
  const chipWords = candidateFilterWords({
    query: filters.query,
    groups: selectedGroups,
    added: filters.added,
    scored: filters.scored,
    review,
    job: selectedJob ? { label: selectedJob.label } : null,
    lead: filters.lead,
    bucket: bucketShown ? { label: bucketName ? `Bucket: ${bucketName}` : bucketMissing ? "Bucket: not available" : "Bucket" } : null,
    role: roleTitle ? { title: roleTitle } : null,
    statuses: filters.statuses,
    recommendations: filters.recommendations,
    taDecisions: filters.taDecisions ?? [],
    taPriorities: filters.taPriorities ?? [],
    rubric: rubric.map((choice) => ({
      key: choice.key,
      name: rubricMetrics.find((m) => m.key === choice.key)?.name ?? choice.key,
      levels: choice.levels,
    })),
    intakeType: filters.intakeType,
    resumeReview: filters.resumeReview,
    arriving: filters.arriving,
    assessed: filters.assessed,
  });
  const removeFilterWord = (id: FilterWordId) => {
    switch (id.kind) {
      case "query": return applyFilters({ query: "" });
      case "group": return removeGroup(id.value);
      case "added": return removeDate("added");
      case "scored": return removeDate("scored");
      case "review": return applyFilters({ review: null });
      case "job": return applyFilters({ jobId: null });
      case "jobState": return applyFilters({ jobState: null });
      case "lead": return applyFilters({ lead: null });
      case "bucket": return removeBucket();
      case "role": return setRole("");
      case "status": return removeStatus(id.value);
      case "recommendation": return removeRecommendation(id.value);
      case "ta": return removeTaDecision(id.value);
      case "priority": return removeTaPriority(id.value);
      case "rubric": return removeRubric(id.value);
      case "intake": return removeIntakeType(id.value);
      case "resume": return removeResumeReview(id.value);
      case "arriving": return applyFilters({ arriving: false });
      case "assessed": return applyFilters({ assessed: false });
    }
  };
  /**
   * 0228, "+ Bucket from these filters" (inside the Buckets dropdown, no new row). What is saved is the filters the
   * page applies, written afresh (one value per key, only keys the page applies: a repeated or unused key in the
   * address is never posted), and the dialog's words are built from that same set, so they always agree. Only
   * with at least one filter applied, no search text (committed or still being typed: never saved) and no bucket
   * filter; and only while every filter in the address applies. Otherwise the reason, in words.
   */
  const ruleFilters: CandidateFilters = {
    ...appliedFilters,
    groups: [...selectedGroups],
    jobId,
    jobState: null,
    review,
    query: "",
    bucket: null,
    // 0244: a bucket is never filled by priority (the reason below says so; this keeps it out regardless).
    taPriorities: [],
  };
  const ruleWords = candidateFilterWords({
    groups: ruleFilters.groups,
    added: ruleFilters.added,
    scored: ruleFilters.scored,
    review: ruleFilters.review ?? null,
    job: ruleFilters.jobId ? { label: selectedJob?.label ?? null } : null,
    lead: ruleFilters.lead,
    role: ruleFilters.roleId ? { title: roleTitle ?? null } : null,
    statuses: ruleFilters.statuses,
    recommendations: ruleFilters.recommendations,
    taDecisions: ruleFilters.taDecisions ?? [],
    rubric: (ruleFilters.rubric ?? []).map((choice) => ({
      key: choice.key,
      name: rubricMetrics.find((m) => m.key === choice.key)?.name ?? choice.key,
      levels: choice.levels,
    })),
    intakeType: ruleFilters.intakeType,
    resumeReview: ruleFilters.resumeReview,
    arriving: ruleFilters.arriving,
    assessed: ruleFilters.assessed,
  });
  const filtersNotApplied = rubricTicksWaiting || taTicksWaiting || priorityWaiting || scoredWaiting || awaitingJobs;
  const fromFiltersReason =
    filters.query || normalizeCandidateQuery(draft) !== ""
      ? "Clear the search first: search text is not saved."
      : bucket
        ? "Remove the bucket filter first."
        : priorityChosen
          ? TA_PRIORITY_BUCKET_REASON
          : ruleWords.length === 0
            ? "Choose at least one filter first."
            : filtersNotApplied
              ? "Some of these filters are not applied right now. Try again in a moment."
              : null;
  // Only a count read for this very address: while a new count is out, or after it failed, "not known yet".
  const facetsNow = serverMode && server.facets.answerKey === server.facetsKey ? server.facets.answer : null;
  const pageNow = serverMode && server.page.answerKey === server.pageKey ? server.page.answer : null;
  const matchesNow: number | null = serverMode
    ? (facetsNow?.visible ?? pageNow?.total ?? null)
    : candidates !== null ? visible.length : null;
  const fromFilters = {
    reason: fromFiltersReason,
    words: filterWordsLine(ruleWords),
    total: matchesNow,
    ruleParams: buildCandidateSearch(ruleFilters).toString(),
  };

  return (
    <CandidateShell variant="inset">
      <CandidateHeader
        title="Candidates"
        actions={
          // Secondary: candidates arrive from Ashby, so this is the rare path and
          // the page's filled action, if any, is not this one.
          <Button
            variant="secondary"
            aria-expanded={uploadOpen}
            aria-controls={uploadPanelId}
            // No focus move: the panel is directly below this button.
            onClick={() => openUpload(false)}
          >
            Upload resume
          </Button>
        }
      />

      <IntakeDelayBanner className="mb-4" />

      <UploadPanel
        id={uploadPanelId}
        panelRef={uploadPanelRef}
        open={uploadOpen}
        roles={roles}
        onUploaded={afterUpload}
      />

      {/* Pipeline by role. Placed ABOVE the filter bar because it answers the
          question the page is opened with ("how is each role doing"), and it
          follows the page's role filter so drilling into one role narrows the
          chart with it. */}
      {/* With a job chosen the panel narrows to that job's ROLE (it stays a
          role-level funnel); a role-less job leaves it as with no filter. */}
      <RolePipelinePanel roles={roles} roleId={selectedJob?.roleId ?? roleId} />

      {/* Filter bar — one panel, so the whole filter contract reads as a
          single control surface rather than four stacked rows. */}
      <GlassPanel level="ruled" as="section" aria-label="Filters" padding="sm" className="mt-1">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-section text-[var(--c-ink)]">
            All candidates
            {scopeTotal !== null && (
              <span aria-busy={facetsStale || undefined} className="ml-2 font-normal text-[var(--c-ink-secondary)]">
                {narrowed
                  ? `${visibleText} of ${scopeTotal}`
                  : scopeTotal}
              </span>
            )}
          </h2>
          {/* 0218: warm and cold leads, one at a time, each with its count; the same choice as the Filters
              panel's Lead type. "Lead type" is the group's name for a screen reader. */}
          {leadAvailable && (serverMode ? serverKnown : candidates !== null) && (
            <div data-lead-filter="" className="min-w-0">
              <SegmentedControl<string>
                ariaLabel="Lead type: filter by warm or cold lead"
                className="flex-wrap"
                value={lead ?? "all"}
                onChange={setLead}
                options={[
                  { value: "all", label: "All leads", count: leadCounts?.all },
                  ...LEAD_LANE_ORDER.map((key) => ({ value: key, label: LEAD_LANE_LABEL[key], count: leadCounts?.[key] })),
                ]}
              />
            </div>
          )}
        </div>
        {/* THE TOOLBAR (owner, 2026-12-19, picture "A, dates on the line"): the controls are ONE line from 1280px
            up (search takes the free space) with the Filters button last; below that it wraps, search on its own
            row and the rest in equal columns. The Filters panel opens under this row; the chips and the other
            facets are in it (owner-approved picture "Filter A", 2026-12-10). */}
        <div ref={filterRowRef} data-filter-row="" aria-busy={facetsStale || undefined} className="relative mt-3 grid grid-cols-2 items-center gap-2 sm:grid-cols-3 lg:grid-cols-5 min-[1280px]:flex min-[1280px]:flex-nowrap">
            {/* SEARCH. Not a <form>: Enter submits nothing, the list follows the
                typing. `type="search"` gives the searchbox role; the browser's
                own cancel glyph is hidden in favour of one real, labelled
                button that every engine shows. */}
            <div role="search" aria-label="Candidates" className="relative col-span-full min-[1280px]:col-auto min-[1280px]:min-w-[12rem] min-[1280px]:flex-1">
              <label htmlFor="candidate-search" className="sr-only">
                Search candidates
              </label>
              <CandidateInput
                id="candidate-search"
                ref={searchInputRef}
                type="search"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && draft) {
                    e.preventDefault();
                    clearSearch();
                  }
                }}
                placeholder={phoneSearchable ? "Name, email or phone" : "Name or email"}
                aria-describedby="candidate-search-hint"
                maxLength={CANDIDATE_QUERY_MAX}
                autoComplete="off"
                spellCheck={false}
                enterKeyHint="search"
                className="w-full pr-11 [@media(pointer:fine)]:min-h-9 [@media(pointer:fine)]:py-1.5 [&::-webkit-search-cancel-button]:appearance-none"
              />
              <span id="candidate-search-hint" className="sr-only">
                {phoneSearchable
                  ? "Matches name, email or phone. Results update as you type."
                  : "Matches name or email. Results update as you type."}
              </span>
              {draft && (
                <button
                  type="button"
                  onClick={clearSearch}
                  aria-label="Clear search"
                  className="absolute inset-y-0 right-0 inline-flex min-w-11 items-center justify-center rounded-control text-[var(--c-ink-secondary)] hover:text-[var(--c-ink)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)]"
                >
                  <span aria-hidden="true">×</span>
                </button>
              )}
            </div>
            <p role="status" data-search-status="" className="sr-only">
              {searchAnnouncement}
            </p>
            {jobMode && jobOptions.length > 0 && (
              <Combobox
                id="job-filter"
                aria-label="Filter by Ashby job"
                size="md"
                floating
                value={jobId ?? ""}
                onChange={setJob}
                options={[
                  { value: "", label: "All jobs" },
                  ...jobOptions.map((option) => ({ value: option.id, label: option.label })),
                ]}
                placeholder="All jobs"
                searchLabel="Search jobs"
                listLabel="Ashby jobs"
                noun={["job", "jobs"]}
                oneLine
                className="min-[1280px]:w-56 min-[1280px]:flex-none"
              />
            )}
            {roleMode && roleOptions.length > 0 && (
              <Combobox
                id="role-filter"
                aria-label="Filter by role"
                size="md"
                floating
                value={roleId ?? ""}
                onChange={setRole}
                options={[
                  { value: "", label: "All roles" },
                  ...roleOptions.map((option) => ({ value: option.id, label: option.label })),
                ]}
                placeholder="All roles"
                searchLabel="Search roles"
                listLabel="Roles"
                noun={["role", "roles"]}
                oneLine
                className="min-[1280px]:w-56 min-[1280px]:flex-none"
              />
            )}
            {/* THE DATE FILTERS (owner, 2026-12-16): "Added:" / "Scored:" sit inside their controls, on the one line. */}
            <DateFilterSelect
              id="added-filter"
              label="Date added"
              prefix="Added:"
              value={dateChoiceOf(filters.added, customOpen.added)}
              onChange={(choice) => setDateChoice("added", choice)}
              className="min-[1280px]:w-[12rem] min-[1280px]:flex-none"
            />
            <DateFilterSelect
              id="scored-filter"
              label="Scorecard date"
              prefix="Scored:"
              value={dateChoiceOf(filters.scored, customOpen.scored)}
              onChange={(choice) => setDateChoice("scored", choice)}
              className="min-[1280px]:w-[12rem] min-[1280px]:flex-none"
            />
            {/* Candidate buckets: mine, and those colleagues shared with me. Nothing on an API without them. */}
            <BucketsMenu
              className="min-[1280px]:max-w-[15rem] min-[1280px]:flex-none"
              activeId={bucketShown}
              activeMissing={bucketMissing}
              onFilter={bucketFilterOn ? chooseBucket : undefined}
              fromFilters={fromFilters}
            />
            {(serverMode ? sf !== null || sp !== null : candidates) && (
              <CandidateFiltersButton
                rowRef={filterRowRef}
                syncToken={location}
                activeCount={panelFilterCount(appliedFilters)}
                onClearAll={clearPanelFilters}
                // The eight groups of the colour bar, with its counts (none while they are unknown), and under
                // them Disconnected's sub-statuses.
                status={{
                  group: {
                    id: "group",
                    label: "Status",
                    options: CANDIDATE_GROUP_ORDER.map((group) => ({
                      key: group,
                      label: CANDIDATE_GROUP_LABEL[group],
                      count: groupCounts ? groupCounts.counts[group] : null,
                      tone: CANDIDATE_GROUP_MARK[group],
                    })),
                    selected: selectedGroups,
                    onToggle: toggleGroupFilter,
                  },
                  // Whenever the counts are known, so a reason unticked at zero keeps its row while the panel is open.
                  subs: groupCounts
                    ? {
                        id: "group-sub",
                        label: "Disconnected, by reason",
                        options: orderedSubs(groupCounts.subs, filters.statuses.filter(isSubStatusKey))
                          .filter(([sub]) => STATUS_FILTER_ORDER.includes(sub))
                          .map(([sub, count]) => ({ key: sub, label: disconnectedSubLabel(sub), count })),
                        selected: filters.statuses,
                        onToggle: toggleSubStatus,
                      }
                    : null,
                }}
                recommendation={{
                  id: "recommendation",
                  label: "AI recommendation",
                  options: RECOMMENDATION_ORDER.map((rec) => ({
                    key: rec,
                    label: recommendationLabel(rec),
                    count: countsUnknown ? null : recommendationCounts.get(rec) ?? 0,
                    tone: RECOMMENDATION_BAR_TONE[rec] ?? "neutral",
                  })),
                  selected: filters.recommendations,
                  onToggle: toggleRecommendation,
                }}
                assessedTotal={assessedTotal}
                // 0218: the same choice as the control above the colour bar, one at a time.
                lead={leadAvailable ? {
                  id: "lead",
                  label: "Lead type",
                  exclusive: true,
                  options: (["all", ...LEAD_LANE_ORDER] as const).map((key) => ({
                    key,
                    label: key === "all" ? "All leads" : LEAD_LANE_LABEL[key],
                    count: leadCounts ? leadCounts[key] : null,
                  })),
                  selected: [lead ?? "all"],
                  onToggle: setLead,
                } : null}
                ta={taTotals ? {
                  group: {
                    id: "ta",
                    label: "TA screening (Christy)",
                    options: TA_ORDER.map((value) => ({ key: value, label: taDecisionLabel(value) ?? value, count: countsUnknown ? null : taTotals[value] })),
                    selected: filters.taDecisions ?? [],
                    onToggle: toggleTaDecision,
                  },
                  untracked: countsUnknown ? 0 : taTotals.untracked,
                } : null}
                // 0244: under "TA pending", while the rows carry the priority or one is ticked (so it can be taken off).
                taPriority={priorityAvailable || priorityChosen ? {
                  group: {
                    id: "ta-priority",
                    label: "Review priority",
                    options: TA_PRIORITY_ORDER.map((value) => ({ key: value, label: TA_PRIORITY_OPTION_LABEL[value], count: null })),
                    selected: filters.taPriorities ?? [],
                    onToggle: toggleTaPriority,
                  },
                  unavailable: priorityWaiting,
                } : null}
                // Intake and Resume only where the loaded rows carry them, or a link selected one: the rule the
                // chip rows had.
                intake={showIntakeFacet || countsUnknown ? {
                  id: "intake",
                  label: "Intake",
                  options: INTAKE_TYPE_ORDER.map((value) => ({ key: value, label: intakeTypeLabel(value) ?? value, count: countsUnknown ? null : intakeTypeCounts.get(value) ?? 0 })),
                  selected: filters.intakeType,
                  onToggle: toggleIntakeType,
                } : null}
                resume={showResumeFacet || countsUnknown ? {
                  id: "resume",
                  label: "Resume",
                  options: RESUME_REVIEW_ORDER.map((value) => ({ key: value, label: resumeReviewLabel(value) ?? value, count: countsUnknown ? null : resumeReviewCounts.get(value) ?? 0 })),
                  selected: filters.resumeReview,
                  onToggle: toggleResumeReview,
                } : null}
                rubric={rubricGroup}
              />
            )}
        </div>
        {/* Custom range: the two days of each date filter that asked for one, under the toolbar. */}
        {(customOpen.added || filters.added?.kind === "range" || customOpen.scored || filters.scored?.kind === "range") && (
          <div data-date-ranges="" className="mt-3 flex flex-col gap-2">
            {(customOpen.added || filters.added?.kind === "range") && (
              <DateRangeFields
                label="Date added"
                value={filters.added?.kind === "range" ? filters.added : null}
                onApply={(range) => applyDateRange("added", range)}
              />
            )}
            {(customOpen.scored || filters.scored?.kind === "range") && (
              <DateRangeFields
                label="Scorecard date"
                value={filters.scored?.kind === "range" ? filters.scored : null}
                onApply={(range) => applyDateRange("scored", range)}
              />
            )}
          </div>
        )}

        {(serverMode ? sf !== null || sp !== null : candidates) && (reviewCounts || (serverMode && reviewAvailable)) && (
          <div data-review-filter="" className="mt-3 flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
            <span id="review-filter-label" className="text-label font-medium text-[var(--c-ink-secondary)]">
              {REVIEW_WORDS.filterLabel}
            </span>
            <SegmentedControl<ReviewFilter>
              ariaLabel={`${REVIEW_WORDS.filterLabel.replace(/:$/, "")}: filter by review mark`}
              value={review ?? "all"}
              onChange={setReview}
              options={[
                // A search past 50,000 matches counts only the first 50,000: no number rather than a wrong one.
                // Counts that could not be read: no number either.
                { value: "all", label: REVIEW_WORDS.all, count: searchCapped ? undefined : reviewCounts?.all },
                { value: "not_reviewed", label: REVIEW_WORDS.notReviewed, count: searchCapped ? undefined : reviewCounts?.not_reviewed },
                { value: "reviewed", label: REVIEW_WORDS.reviewed, count: searchCapped ? undefined : reviewCounts?.reviewed },
              ]}
            />
          </div>
        )}

        {/* Active-filter summary */}
        {active && (
          <div data-active-filters="" className="mt-2 flex flex-wrap items-center gap-2 text-label text-[var(--c-ink-secondary)]">
            <span className="font-medium">Active filters:</span>
            {chipWords.map((word) => (
              <FilterChip
                key={word.key}
                // A cleared role reloads the list: the keyboard is put back once the row is drawn again.
                keepFocus={word.id.kind === "role" ? (name) => keepFocus(name, true) : keepFocus}
                label={word.label}
                removeLabel={word.removeLabel}
                onRemove={() => removeFilterWord(word.id)}
              />
            ))}
            <button
              type="button"
              onClick={() => {
                clearFilters();
                // The line goes away with every chip on it: the keyboard lands on the Filters button,
                // and is put back there if a reload (a cleared role) takes the row away for a moment.
                filterRowRef.current?.querySelector<HTMLElement>("[data-filters-button]")?.focus();
                keepFocus(null, roleId !== null);
              }}
              className="textlink rounded px-1.5 py-0.5 font-medium text-[var(--c-accent)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)]"
            >
              Clear all
            </button>
          </div>
        )}
        {/* 0183: a link's rubric ticks that cannot be applied right now (the ratings did not load) stay in the
            URL; the list is not narrowed by them, and this says so where their chips would be. */}
        {rubricTicksWaiting && (
          <p data-rubric-unavailable="" role="status" className="mt-2 text-xs text-[var(--c-ink-secondary)]">
            {RUBRIC_NOTES.unavailable}
          </p>
        )}
        {/* 0198: a link's TA ticks that cannot be applied right now (the rows carry no TA decision) stay in
            the URL with their chips; the list is not narrowed by them, and this says so. */}
        {taTicksWaiting && (
          <p data-ta-unavailable="" role="status" className="mt-2 text-xs text-[var(--c-ink-secondary)]">
            {TA_UNAVAILABLE_NOTE}
          </p>
        )}
        {/* 0244: a link's review priority that cannot be applied right now: kept with its chips, said, not applied. */}
        {priorityWaiting && (
          <p data-priority-unavailable="" role="status" className="mt-2 text-xs text-[var(--c-ink-secondary)]">
            {TA_PRIORITY_UNAVAILABLE_NOTE}
          </p>
        )}
        {/* A `scored` the rows cannot answer (an API older than `scorecard_at`): kept, said, not applied. */}
        {scoredWaiting && (
          <p data-scored-unavailable="" role="status" className="mt-2 text-xs text-[var(--c-ink-secondary)]">
            Scorecard dates are not available right now, so the Scorecard date filter is not applied.
          </p>
        )}
        {leadWaiting && (
          <p data-lead-unavailable="" role="status" className="mt-2 text-xs text-[var(--c-ink-secondary)]">
            {LEAD_UNAVAILABLE_NOTE}
          </p>
        )}
        {/* THE COLOUR BAR (owner, 2026-12-16): the eight groups, their counts and shares always printed
            under it, and its entries ARE the group filter. Drawn once the list or its counts have answered. */}
        {(serverMode ? serverKnown : candidates !== null) && (
          <CandidateGroupBar
            className="mt-4"
            counts={countsUnknown ? null : groupCounts}
            selected={selectedGroups}
            onToggle={toggleGroupFilter}
            selectedSubs={filters.statuses}
            onToggleSub={toggleSubStatus}
            canChooseSub={(sub) => STATUS_FILTER_ORDER.includes(sub)}
            capped={searchCapped}
            busy={facetsStale}
            // Owner, 2026-12-16 (C1): where Advanced ends and Hired begins, said in words under the bar.
            footnote="Advanced: moved past Hello Christy, before Reference Check. Hired: Reference Check and every later stage."
          />
        )}

        {rolesFailed && (
          <InlineNotice
            tone="warning"
            role="alert"
            className="mt-3"
            action={<RetryButton onRetry={loadRoles} />}
          >
            {jobMode
              ? "Roles couldn't load, so the Role column shows a dash."
              : "Roles couldn't load, so the Role column shows a dash and the role filter is missing."}
          </InlineNotice>
        )}

        {/* A failed phone read reports dial_count null, and the status then
            falls back to the stored value: an abandoned candidate reads
            "Queued". Said once, so that is never silent. */}
        {phoneProgressUnknown && (
          <InlineNotice
            tone="warning"
            role="none"
            className="mt-3"
            action={<RetryButton onRetry={retryList} />}
          >
            Phone progress couldn't load for some candidates. Their status shows the stored
            value, so a finished phone outcome (such as “No response”) may read as
            “In process”.
          </InlineNotice>
        )}

        {/* Server mode only: the counts are their own read. Its failure is said here, and the rows stay. */}
        {serverMode && server.facets.error && (
          <InlineNotice
            tone="warning"
            role="alert"
            className="mt-3"
            action={<RetryButton onRetry={server.reloadFacets} />}
          >
            {sf
              ? "The filter counts couldn't refresh, so they may be out of date."
              : "The filter counts couldn't load."}
          </InlineNotice>
        )}
        {/* Server mode only: candidates changed a moment ago whose new facts are still being worked out.
            The server's figure covers the whole scope, not this view, so no number is printed. The reads
            are asked once more after two seconds; if they still say so, a quiet line with a Refresh. */}
        {serverMode && server.pendingState === "updating" && (
          <p data-pending-refresh="" className="mt-2 text-xs text-[var(--c-ink-secondary)]">
            Updating counts…
          </p>
        )}
        {serverMode && server.pendingState === "behind" && (
          <p data-pending-refresh="" className="mt-2 flex flex-wrap items-center gap-x-2 text-xs text-[var(--c-ink-secondary)]">
            <span>Counts may be a few seconds behind.</span>
            <button
              type="button"
              onClick={server.reload}
              className="textlink inline-flex min-h-6 items-center rounded px-1.5 font-medium text-[var(--c-accent)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)]"
            >
              Refresh
            </button>
          </p>
        )}
      </GlassPanel>

      {/* Body states */}
      <div className="mt-4">
        {listError && (
          <ErrorPanel
            message={listError}
            onRetry={retryList}
          />
        )}
        {/* While the list panel is mounted it carries its own loading state, so
            its header (search + live region) is not torn down by a reload. */}
        {!listError && (serverMode ? !serverKnown : candidates === null) && !showListPanel && (
          <LoadingPanel label="Loading candidates…" />
        )}
        {!listError &&
          (serverMode
            ? serverKnown && serverRawEmpty
            : candidates !== null && rawCandidates !== null && rawCandidates.length === 0) &&
          !filters.query && (
          <EmptyPanel
            title="No candidates yet"
            // The upload form is collapsed by default now, so prose telling a
            // recruiter to "upload above" would point at something that is not
            // on screen.
            hint="Upload a resume to parse a candidate and add them here."
            action={
              <Button
                variant="secondary"
                size="sm"
                aria-expanded={uploadOpen}
                aria-controls={uploadPanelId}
                // A real TOGGLE. One-way `setUploadOpen(true)` under a
                // two-way `aria-expanded` is a control advertising a state it
                // cannot change: once open it announced "expanded" and then
                // did nothing when pressed (WCAG 4.1.2).
                // Focus moves: this button is far below the panel.
                onClick={() => openUpload(true)}
              >
                Upload a resume
              </Button>
            }
          />
        )}
        {/* The candidate list: ONE panel holding the search box and the rows it
            filters. The box stays mounted whenever the loaded set has
            candidates, even when a search matches none, so it can always be
            cleared. */}
        {showListPanel && (
          <GlassPanel level="ruled" as="section" aria-label="Candidate list" padding="none">
            {/* Arrivals, in one line, so the rows below start at a named person.
                A shell that sits here for hours is a stuck one, so the age is
                the oldest row's, and the link shows every one of them. */}
            {arrivalCount > 0 && arrivalOldest && !filters.arriving && filters.resumeReview.length === 0 && (
              <p
                data-arrivals=""
                className="flex flex-wrap items-baseline gap-x-2 border-b border-[var(--c-border)] py-2 text-label text-[var(--c-ink-secondary)]"
              >
                <span>
                  Arriving from Ashby: {arrivalCount}{searchCapped ? "+" : ""}{" "}
                  {arrivalCount === 1 ? "candidate" : "candidates"} being read, oldest{" "}
                  {formatWaiting(arrivalOldest, now)}.
                </span>
                <button
                  type="button"
                  onClick={() => applyFilters({ arriving: true })}
                  className="textlink rounded-evidence font-medium text-[var(--c-ink)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)]"
                >
                  Show them
                </button>
              </p>
            )}

          {/* The list API stops at PostgREST's 1,000-row cap; a search over a
              capped list would silently miss the older rows, and so would the
              Date order: oldest first would start at the oldest of these. */}
          {!serverMode && (filters.query || view.sort === "date") && rawCandidates && rawCandidates.length >= 1000 && (
            <InlineNotice tone="warning" className="mt-3">
              Showing the newest {rawCandidates.length.toLocaleString()} candidates; search
              {view.sort === "date" ? " and the date order cover" : " covers"} only these.
            </InlineNotice>
          )}

            {(serverMode ? sp === null : candidates === null) && (
              <div className="mt-3"><LoadingPanel label="Loading candidates…" /></div>
            )}

            {/* Outside the table's own block: it stays while a filter matches nobody, and stays in view down the list. */}
            {bucketsOn && <SelectionBar selection={bucketSelection} excludeBucketId={bucketShown} />}
            {(serverMode ? serverRows.length > 0 : visible.length > 0) && (
              // Server mode keeps the rows on screen while the next page or filter is read: busy, not blank.
              <div ref={tableTopRef} className="scroll-mt-4" aria-busy={serverMode && server.page.loading ? true : undefined}>
                {/* COLUMN WIDTHS. Every cell states the width it needs, so the
                    table's own min-content width is a real layout rather than
                    whatever the browser squeezes out of nine auto columns: from
                    1024px up it fits its panel, which e2e pins (the Review
                    column from 1060px, a line under Status below that), and
                    narrower (a 390px phone) it keeps these widths and scrolls
                    sideways INSIDE the table's own container, never the page.
                      - Exp., Recommendation and Next action never wrap ("7 / yr"
                        over two lines was the review's complaint).
                      - Status is capped at the width the budget has left. Most
                        labels fit on a line; the longest real one, "Abandoned:
                        dropped before screening", breaks inside its badge rather
                        than pushing Next action into a sideways scroll.
                      - Role may wrap, to two lines at most, at a minimum width
                        that fits a two-word title per line.
                      - Email and Skills truncate with the full value in
                        `title`: both are shown in full on the profile, so the
                        ellipsis never hides anything unreachable. */}
                <Table bare caption="Candidates in your pipeline" className={TABLE_DENSITY}>
                  <THead>
                    <Tr>
                      {bucketsOn && (
                        <Th className="w-9 !px-0">
                          <BucketCheckbox
                            label="Select all on this page"
                            checked={page.items.length > 0 && page.items.every((c) => bucketSelection.has(c.id))}
                            indeterminate={page.items.some((c) => bucketSelection.has(c.id)) && !page.items.every((c) => bucketSelection.has(c.id))}
                            onChange={(on) => bucketSelection.setMany(page.items.map((c) => ({ id: c.id, name: candidateListName(c, now) })), on)}
                          />
                        </Th>
                      )}
                      <Th className={bucketsOn ? "!pl-0" : undefined}>Name</Th>
                      {/* No Agent column (owner, 2026-12-11): it and Role named the same
                          thing, so only Role stays. The agent's name is still on the
                          Pipeline by role panel above and on the Agents page. */}
                      <Th>Role</Th>
                      <Th>Skills</Th>
                      <Th className="whitespace-nowrap text-right">Exp.</Th>
                      <Th>Status</Th>
                      <SortHeader
                        label="Recommendation"
                        sortKey="score"
                        description="by score"
                        view={view}
                        onSort={toggleSort}
                      />
                      {/* Review (owner, 2026-12-11): the review mark in the list itself, so
                          nobody opens a candidate to find out. Only when the API answers
                          marks, as the Review filter above. Not sortable: the filter
                          already shows the not reviewed rows in one press. On a
                          narrower window the state is a line under Status instead. */}
                      {reviewColumn && <Th className="whitespace-nowrap">{REVIEW_WORDS.column}</Th>}
                      {/* Date (owner, 2026-12-15, was "Waiting"): the day the candidate was
                          added to Hello Christy, for every row, and the list sorts by it.
                          Four pixels a side (DATE_CELL_PADDING), header and cells alike. */}
                      <SortHeader
                        label="Date"
                        sortKey="date"
                        description="added to Hello Christy"
                        view={view}
                        onSort={toggleSort}
                        className={`whitespace-nowrap ${DATE_CELL_PADDING}`}
                      />
                      <Th className="whitespace-nowrap">Next action</Th>
                    </Tr>
                  </THead>
                  <TBody>
                    {page.items.map((c) => {
                      // ONE derivation per row: badge, tooltip, next action and
                      // the review link all read the same display status.
                      const ds = candidateDisplayStatus(c);
                      // The badge names the row's group (the colour bar's eight names); In process keeps
                      // the "(dialed N)" the display status carries.
                      const rowGroup = candidateRowGroup(c);
                      const dialed = rowGroup.group === "in_process" ? /\(dialed \d+\)$/.exec(ds.label)?.[0] : undefined;
                      const groupBadgeText = dialed ? `${CANDIDATE_GROUP_LABEL[rowGroup.group]} ${dialed}` : CANDIDATE_GROUP_LABEL[rowGroup.group];
                      // A Disconnected row has nothing to start or review here (an application archived before
                      // screening keeps a `new` status): its next action restates why, never a button.
                      const next = rowGroup.group === "disconnected" && rowGroup.sub !== null
                        ? { label: disconnectedSubLabel(rowGroup.sub), emphasis: false }
                        : candidateNextAction(ds.key);
                      const role = c.role_id ? roleById.get(c.role_id) : undefined;
                      const displayName = candidateListName(c, now);
                      const addedAt = candidateAddedAt(c);
                      const addedDay = formatRecentDay(addedAt, { now: today });
                      return (
                        <Tr key={c.id}>
                          {bucketsOn && (
                            <Td className="w-9 !px-0">
                              <BucketCheckbox
                                label={`Select ${displayName}`}
                                checked={bucketSelection.has(c.id)}
                                onChange={() => bucketSelection.toggle(c.id, displayName)}
                              />
                            </Td>
                          )}
                          <Td className={bucketsOn ? "py-2 !pl-0" : "py-2"}>
                            <CandidateLink
                              warm={rowPrefetch?.(c.id)}
                              to={`/candidates/${c.id}`}
                              state={linkState}
                              className="font-medium text-[var(--c-accent)] underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)]"
                            >
                              {displayName}
                            </CandidateLink>
                            {/* 0218: the lead type in words (no lane, no label). It wraps under the name
                                rather than widen the column. */}
                            <LeadLaneBadge lane={c.lead_lane} className="ml-1.5 inline-block align-middle" />
                            {c.email && (
                              <p
                                className="w-[9.5rem] truncate text-label text-[var(--c-ink-secondary)]"
                                title={c.email}
                              >
                                {c.email}
                              </p>
                            )}
                          </Td>
                          {/* ONE role per row, because that is what the row IS.

                              `candidates.role_id` is a single FK and a row is one
                              Ashby APPLICATION, so a person who applied to two
                              roles is two rows carrying one role each — not one
                              row carrying two. Rendering a list here would imply
                              a many-to-many the data cannot express, and would
                              make the row's "Review" ambiguous about which
                              application it reviews.

                              A role the roles list does not carry (filtered by
                              scope, or deleted) falls back to a neutral marker
                              rather than a blank cell or a raw uuid. */}
                          <Td className="min-w-[7.5rem]">
                            <RoleCell
                              roleId={c.role_id}
                              title={role?.title}
                              rolesLoaded={rolesLoaded}
                            />
                          </Td>
                          <Td>
                            <SkillsCell skills={c.skills} />
                          </Td>
                          <Td className="whitespace-nowrap text-right tabular-nums text-[var(--c-ink-secondary)]">
                            {c.experience_years != null
                              ? `${c.experience_years} yr`
                              : "—"}
                          </Td>
                          <Td>
                            {/* Stacked, not wrapped: a status and a resume badge
                                side by side would force the column wide, and a
                                flex-wrap broke them at arbitrary points. */}
                            <div className="flex max-w-[11rem] flex-col items-start gap-1">
                              <StatusBadge tone={candidateGroupTone(rowGroup.group)} wrap>
                                <span title={ds.title}>{groupBadgeText}</span>
                                {/* The tooltip's phone facts (reason, count,
                                    last dial) for screen-reader users, who never
                                    get a hover. */}
                                {ds.detail && <span className="sr-only">{`, ${ds.detail}`}</span>}
                              </StatusBadge>
                              {/* A Disconnected row says why, in visible small text (owner, 2026-12-16). */}
                              {rowGroup.sub !== null && (
                                <span data-group-sub-text="" className="text-xs leading-4 text-[var(--c-ink-secondary)]">
                                  {disconnectedSubLabel(rowGroup.sub)}
                                </span>
                              )}
                              {/* Additive only: the candidate's own status is
                                  unchanged and still first. A phone-parsing
                                  candidate has no resume to review. */}
                              <IntakeBadge value={c.intake_type} />
                              {c.intake_type !== "phone_parsing" && (
                                <ResumeReviewBadge value={c.resume_review} />
                              )}
                              {/* Narrower than the Review column's width: the same
                                  words, on a line under the status. Nothing for a row
                                  with nothing to review, as drawn. */}
                              {reviewLine && c.review_state && (
                                <ReviewStateCell
                                  state={c.review_state}
                                  reviewedAt={c.reviewed_at}
                                  reviewedBy={c.reviewed_by}
                                  reviewerId={reviewerId}
                                />
                              )}
                            </div>
                          </Td>
                          <Td className="whitespace-nowrap">
                            {c.latest_recommendation ? (
                              <>
                                <VerdictMark recommendation={c.latest_recommendation} score={c.latest_score} />
                                {/* 0198: plain secondary ink, so the verdict colours keep their one meaning. */}
                                {taDecisionLabel(c.ta_decision) && (
                                  <span data-ta-decision={c.ta_decision ?? undefined} className="ml-2 text-meta text-[var(--c-ink-secondary)]">
                                    {taDecisionLabel(c.ta_decision)}
                                  </span>
                                )}
                                {/* 0244: the review priority, beside "TA pending" only. Words, never a verdict hue. */}
                                <TaPriorityChip taDecision={c.ta_decision} band={c.ta_priority} className="ml-1.5" />
                              </>
                            ) : (
                              <span className="text-[var(--c-ink-secondary)]">—</span>
                            )}
                          </Td>
                          {reviewColumn && (
                            <Td className="whitespace-nowrap">
                              <ReviewStateCell
                                state={c.review_state}
                                reviewedAt={c.reviewed_at}
                                reviewedBy={c.reviewed_by}
                                reviewerId={reviewerId}
                              />
                            </Td>
                          )}
                          {/* "15 Dec" within the last ~11 months, "15 Dec 25" before
                              that (formatRecentDay: a two-digit year keeps the column
                              narrow enough for the Review column at 1060); the full day
                              and time on hover; the exact instant in `dateTime`. The
                              viewer's own time zone. */}
                          <Td
                            className={`whitespace-nowrap tabular-nums text-[var(--c-ink-secondary)] ${DATE_CELL_PADDING}`}
                            title={addedAt && addedDay ? `Added ${formatDateTime(addedAt)}` : undefined}
                          >
                            {addedAt && addedDay ? (
                              <time dateTime={new Date(addedAt).toISOString()}>{addedDay}</time>
                            ) : (
                              "—"
                            )}
                          </Td>
                          <Td className="whitespace-nowrap">
                            <NextActionCell
                              candidateId={c.id}
                              candidateName={candidateDisplayName(c.name)}
                              status={ds.key}
                              next={next}
                              linkState={linkState}
                              prefetch={rowPrefetch?.(c.id)}
                            />
                          </Td>
                        </Tr>
                      );
                    })}
                  </TBody>
                </Table>
                <Pagination
                  state={page}
                  noun="candidates"
                  className="px-0"
                  // Server mode: a search matching more than 50,000 is counted to 50,000, said as such.
                  totalText={serverMode && sp?.total_capped ? `${(sp.total ?? 0).toLocaleString()}+` : undefined}
                />
                {pastNumberedPages && (
                  <p data-past-numbered-pages="" className="px-0 pt-2 text-label text-[var(--c-ink-secondary)]">
                    Past row {LIST_OFFSET_CAP.toLocaleString()}, pages open one at a time with Next and Previous.
                    Use filters or search to narrow the list.
                  </p>
                )}
              </div>
            )}
          </GlassPanel>
        )}

        {!listError &&
          (serverMode
            ? sp !== null && (!serverRawEmpty || filters.query !== "") && sp.total === 0
            : candidates !== null &&
              rawCandidates !== null &&
              (rawCandidates.length > 0 || filters.query !== "") &&
              visible.length === 0) &&
          (bucketMissing ? (
            // A bucket deleted, or no longer shared: the server answers it as an empty list and never says which.
            <EmptyPanel
              title="This bucket is not available"
              hint="It may have been deleted, or it is no longer shared with you."
              action={
                <Button variant="secondary" size="sm" onClick={removeBucket}>
                  Remove bucket filter
                </Button>
              }
            />
          ) : filters.query && !hasActiveFilters({ ...filters, query: "" }) ? (
            <EmptyPanel
              title={`No candidates match “${filters.query}”`}
              hint={
                phoneSearchable
                  ? "Search covers name, email and phone."
                  : "Search covers name and email."
              }
              action={
                <Button variant="secondary" size="sm" onClick={clearSearch}>
                  Clear search
                </Button>
              }
            />
          ) : (
            <EmptyPanel
              title="No candidates match these filters"
              action={
                <Button variant="secondary" size="sm" onClick={clearFilters}>
                  Clear filters
                </Button>
              }
            />
          ))}

      </div>
      {/* M059: the Priority assistant, one floating button in the corner (never a row of controls). Nothing on an API without it. */}
      <PriorityAssistant onOpenBucket={openAssistantBucket} />
    </CandidateShell>
  );
}

/** How long typing settles before the search is written to the URL. */
const SEARCH_COMMIT_MS = 200;
/** Server mode (design 3d): each commit is a request, so typing settles a little longer. */
const SERVER_SEARCH_COMMIT_MS = 250;

/** A Disconnected sub-status the address can carry (`status=`). */
function isSubStatusKey(key: string): boolean {
  return DISCONNECTED_SUB_ORDER.includes(key);
}

/** A server count map (only non-zero keys) as the page's count maps. */
function countMap(counts: Record<string, number> | undefined): Map<string, number> {
  return new Map(Object.entries(counts ?? {}));
}

function FilterChip({
  label,
  removeLabel,
  onRemove,
  keepFocus,
}: {
  label: string;
  /** The remove button's name, when it must say more than "Remove filter <label>". */
  removeLabel?: string;
  onRemove: () => void;
  /** Keeps the keyboard on this element (a chip's button name, or null for the Filters button). */
  keepFocus: (name: string | null) => void;
}) {
  return (
    <span className="inline-flex items-center gap-1 rounded-chip bg-[var(--c-border-light)] px-2 py-0.5 text-xs text-[var(--c-ink-secondary)]">
      {label}
      <button
        type="button"
        data-chip-remove=""
        onClick={(event) => {
          // The pressed chip goes away: keep the keyboard on the line, on the next chip (or the one
          // before), and on the Filters button once none is left, never dropped to the page.
          const chips = Array.from(
            event.currentTarget.closest("[data-active-filters]")?.querySelectorAll<HTMLElement>("[data-chip-remove]") ?? [],
          );
          const at = chips.indexOf(event.currentTarget);
          const nextChip = chips[at + 1] ?? chips[at - 1] ?? null;
          const next = nextChip ?? document.querySelector<HTMLElement>("[data-filters-button]");
          onRemove();
          next?.focus();
          keepFocus(nextChip?.getAttribute("aria-label") ?? null);
        }}
        aria-label={removeLabel ?? `Remove filter ${label}`}
        className="rounded-evidence px-1 text-[var(--c-ink-secondary)] hover:text-[var(--c-ink)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)]"
      >
        ×
      </button>
    </span>
  );
}

/**
 * The upload disclosure.
 *
 * Kept mounted and toggled with `hidden` rather than unmounted, so the
 * header button's `aria-controls` always resolves to a real element and an
 * in-progress upload is never destroyed by a stray click on the toggle.
 */
function UploadPanel({
  id,
  panelRef,
  open,
  roles,
  onUploaded,
}: {
  id: string;
  /** Focus target: the empty state opens this panel from far below it. */
  panelRef?: RefObject<HTMLElement | null>;
  open: boolean;
  roles: Role[];
  onUploaded: () => void;
}) {
  const headingId = useId();
  const [file, setFile] = useState<File | null>(null);
  const [roleId, setRoleId] = useState("");
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  async function handleUpload() {
    if (!file) return;
    setError(null);
    setSuccess(null);
    setUploading(true);
    try {
      const result = await api.uploadResume(file, roleId || undefined);
      setSuccess(`Parsed ${result.candidate.name?.trim() || "candidate"}.`);
      setFile(null);
      if (inputRef.current) inputRef.current.value = "";
      onUploaded();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Upload failed.");
    } finally {
      setUploading(false);
    }
  }

  return (
    <GlassPanel
      level="ruled"
      as="section"
      id={id}
      ref={panelRef}
      // -1: a programmatic focus target, never a tab stop of its own.
      tabIndex={-1}
      hidden={!open}
      aria-labelledby={headingId}
      className="mt-4 pb-4 focus:outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--c-accent)]"
    >
      <h2
        id={headingId}
        className="text-section text-[var(--c-ink)]"
      >
        Upload a resume
      </h2>
      <p className="mt-0.5 text-label text-[var(--c-ink-secondary)]">
        PDF or DOCX. Parsing runs an LLM and can take 10–20 seconds.
      </p>

      <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Field label="Resume file" id="resume-file" className="sm:col-span-2">
          {({ id: fileId }) => (
            <input
              id={fileId}
              ref={inputRef}
              type="file"
              accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
              onChange={(e) => {
                setFile(e.target.files?.[0] ?? null);
                setSuccess(null);
                setError(null);
              }}
              disabled={uploading}
              className="block w-full text-sm text-[var(--c-ink-secondary)] file:mr-3 file:rounded-control file:border-0 file:bg-[var(--c-accent-light)] file:px-3 file:py-2 file:text-sm file:font-medium file:text-[var(--c-accent)] disabled:opacity-60"
            />
          )}
        </Field>
        <Field label="Role (optional)" id="resume-role">
          {({ id: selectId, labelId }) => (
            <Combobox
              id={selectId}
              labelId={labelId}
              size="md"
              value={roleId}
              onChange={setRoleId}
              disabled={uploading}
              options={[{ value: "", label: "No role" }, ...roles.map((r) => ({ value: r.id, label: r.title }))]}
              placeholder="No role"
              searchLabel="Search roles"
              listLabel="Roles"
              noun={["role", "roles"]}
            />
          )}
        </Field>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <CandidateButton onClick={handleUpload} disabled={!file} loading={uploading}>
          {uploading ? "Parsing…" : "Upload & Parse"}
        </CandidateButton>
        {uploading && (
          <span className="text-sm text-[var(--c-ink-secondary)]">
            Extracting and parsing with the LLM…
          </span>
        )}
        {/* Tone is a dot plus a tint, never coloured small text. */}
        {success && !uploading && (
          <InlineNotice tone="success" role="status">
            {success}
          </InlineNotice>
        )}
        {error && !uploading && (
          <InlineNotice tone="danger" role="alert">
            {error}
          </InlineNotice>
        )}
      </div>
    </GlassPanel>
  );
}
