/**
 * Ashby client — typed request/response primitives.
 *
 * SCOPE (invariant 7): this file locks ONLY the officially verified generic
 * envelope and pagination primitives, plus the small set of endpoints needed
 * for tenant probing. Tenant-uncertain payload details (feedback form field
 * paths, score scales, exact per-endpoint request field names, file.info URL
 * host/TTL) are intentionally left as opaque/narrow extension points via
 * `OpaqueRecord` and optional `extra` fields — they are NOT speculatively
 * locked here. Actual shapes must be pinned from a tenant probe before any
 * saga is coded around them.
 */

/** An opaque object whose exact shape is tenant-verifiable, not yet locked. */
export type OpaqueRecord = Record<string, unknown>;

// ── Response envelope (verified: Ashby may return 200 + success:false) ──────

export interface AshbySuccessEnvelope<T> {
  success: true;
  results: T;
  /** Cursor-pagination flag (list endpoints). */
  moreDataAvailable?: boolean;
  /** Opaque next-page cursor (list endpoints). Never logged. */
  nextCursor?: string;
  /** Opaque incremental sync token (list endpoints). Never logged. */
  syncToken?: string;
  [k: string]: unknown;
}

export interface AshbyErrorEnvelope {
  success: false;
  /** Endpoint-specific errors array (shape varies; treated opaquely). */
  errors?: unknown;
  /** Alternate error info object some endpoints return. */
  errorInfo?: unknown;
  [k: string]: unknown;
}

export type AshbyEnvelope<T> = AshbySuccessEnvelope<T> | AshbyErrorEnvelope;

/** Successful result surfaced to callers, plus verified pagination primitives. */
export interface AshbyResult<T> {
  results: T;
  moreDataAvailable: boolean;
  /** True when the provider response explicitly supplied moreDataAvailable. */
  moreDataAvailablePresent?: boolean;
  /** Opaque cursor; treat as a black box, never log. */
  nextCursor?: string;
  /** Opaque incremental sync token; treat as a black box, never log. */
  syncToken?: string;
}

// ── Pagination helper output ────────────────────────────────────────────────

export interface PaginatedList<T> {
  items: T[];
  /** Pages actually fetched (bounded by maxPages). */
  pagesFetched: number;
  /** Last opaque sync token observed, if any. Never log. */
  syncToken?: string;
}

// ── Operation registry (fixed endpoint paths; never caller-controlled) ──────

/** Ashby operations this foundation supports for tenant probing. */
export type AshbyOperation =
  | 'application.info'
  | 'application.list'
  | 'application.listHistory'
  | 'candidate.info'
  | 'file.info'
  | 'jobInterviewPlan.info'
  | 'feedbackFormDefinition.info'
  | 'job.list'
  | 'applicationFeedback.list'
  | 'applicationFeedbackRequest.create'
  | 'applicationFeedback.submit'
  | 'application.changeStage'
  | 'candidateTag.list'
  | 'candidate.addTag'
  | 'candidate.removeTag'
  | 'interviewStage.list'
  | 'interviewStage.info'
  | 'candidate.search'
  | 'candidate.listNotes'
  | 'job.info'
  | 'interviewSchedule.list'
  | 'candidate.createNote';

export interface AshbyOperationSpec {
  /** Fixed request path appended to the allowlisted base origin. */
  path: string;
  /**
   * Whether the operation mutates tenant state. Mutations are NOT retried on
   * ambiguous failures (timeout/network after send) unless the caller supplies
   * an explicit idempotency strategy.
   */
  mutation: boolean;
}

/** Fixed operation → path/mutation map. Paths are never caller-controlled. */
export const ASHBY_OPERATIONS: Readonly<Record<AshbyOperation, AshbyOperationSpec>> = {
  'application.info':                  { path: '/application.info',                  mutation: false },
  'application.list':                  { path: '/application.list',                  mutation: false },
  'application.listHistory':           { path: '/application.listHistory',           mutation: false },
  'candidate.info':                    { path: '/candidate.info',                    mutation: false },
  'file.info':                         { path: '/file.info',                         mutation: false },
  'jobInterviewPlan.info':             { path: '/jobInterviewPlan.info',             mutation: false },
  // Form STRUCTURE only (sections/fields/types/scales). Read by the scorecard
  // auto-binder and the Mission Control binding preview; never returns any
  // submitted feedback content.
  'feedbackFormDefinition.info':       { path: '/feedbackFormDefinition.info',       mutation: false },
  // Job DIRECTORY for the Mission Control "Add mapping" picker (permission
  // `jobsRead`). The probe copies only id, title, status and openedAt off each
  // job; the payload's `hiringTeam` (people's emails), `customFields` and the
  // rest never cross the probe boundary.
  'job.list':                          { path: '/job.list',                          mutation: false },
  'applicationFeedback.list':         { path: '/applicationFeedback.list',          mutation: false },
  'applicationFeedbackRequest.create': { path: '/applicationFeedbackRequest.create', mutation: true },
  'applicationFeedback.submit':        { path: '/applicationFeedback.submit',        mutation: true },
  'application.changeStage':           { path: '/application.changeStage',           mutation: true },
  // Tag CATALOGUE (id, title, isArchived; permission `hiringProcessMetadataRead`).
  // The verdict-tag lane resolves its three titles here. Not a probe read.
  'candidateTag.list':                 { path: '/candidateTag.list',                 mutation: false },
  // Candidate-wide tag writes (permission `candidatesWrite`). The Christy lane only
  // ever sends its three tags and the R1 Meet booked lane only 'Lexy R1: Booked'
  // (M035 S11); both read candidate.info before they write.
  'candidate.addTag':                  { path: '/candidate.addTag',                  mutation: true },
  'candidate.removeTag':               { path: '/candidate.removeTag',               mutation: true },
  // Interview-plan STRUCTURE (permission `interviewsRead`, M031): one plan's
  // stages in order, or one stage, each with its type and plan position. No
  // application or candidate data. Read by the Mission Control access check
  // and, later, the stage catalogue for stages outside a job's current plan.
  'interviewStage.list':               { path: '/interviewStage.list',               mutation: false },
  'interviewStage.info':               { path: '/interviewStage.info',               mutation: false },
  // Candidate look-up by EMAIL (permission `candidatesRead`, M035). The body is
  // exactly `{ email, limit }`: the endpoint takes only email, name and limit
  // (`additionalProperties: false`), has no phone search and no cursor. Read by
  // the M035 public booking matcher when a typed email matches no local
  // candidate, and probed once by the Mission Control access check.
  'candidate.search':                  { path: '/candidate.search',                  mutation: false },
  // Ask Hiku reads (M047, owner ruling R69: read calls only). A candidate's notes (permission
  // `candidatesRead`), one job (`jobsRead`) and an application's interview schedules (`interviewsRead`).
  // candidate.listNotes is also read by the TA feedback worker (ta-feedback-worker.ts, 0205): id,
  // createdAt, isPrivate, content and the author, kept for bot calibration (staff only, never logged).
  'candidate.listNotes':               { path: '/candidate.listNotes',               mutation: false },
  'job.info':                          { path: '/job.info',                          mutation: false },
  'interviewSchedule.list':            { path: '/interviewSchedule.list',            mutation: false },
  // Ask Hiku writes (owner ruling R71: only after a person clicks Confirm). A note on a candidate
  // (permission `candidatesWrite`); never retried on an ambiguous failure (a mutation).
  'candidate.createNote':              { path: '/candidate.createNote',              mutation: true },
} as const;

/**
 * `application.list` status values Ashby documents. A closed set on purpose:
 * a filter value the endpoint did not recognise could be ignored (listing
 * every application) rather than refused, so nothing else is ever sent.
 */
export const ASHBY_APPLICATION_STATUSES = ['Active', 'Hired', 'Archived', 'Lead'] as const;
export type AshbyApplicationStatus = (typeof ASHBY_APPLICATION_STATUSES)[number];

/**
 * The `limit` every `candidate.search` sends: 100, Ashby's own maximum ("Defaults to 100 and cannot
 * exceed 100"). Ashby caps the results at the limit and has no cursor for this endpoint;
 * `moreDataAvailable: true` means more people matched than were returned, so a caller that must
 * see every match (the public booking pools every record of one email: 0153) treats that flag, or
 * more results than the limit, as a read it cannot trust (fail closed). It was 20 until 0153: one
 * person with more than 20 Ashby records on one email could not book at all.
 */
export const ASHBY_CANDIDATE_SEARCH_LIMIT = 100;

// ── Narrow, extension-friendly request shapes ───────────────────────────────
// Only fields we are confident about are named; everything else rides in
// `extra` so a tenant probe can complete the shape without a code rewrite.

export interface ApplicationListParams {
  /** Opaque cursor from a prior page. */
  cursor?: string;
  /** Opaque incremental sync token. */
  syncToken?: string;
  /** Optional bounded page size hint (tenant-verifiable). */
  limit?: number;
  /** Documented jobId filter; used only for mapping-scoped previews. */
  jobId?: string;
  /**
   * Documented status filter (M031 access check). Validated against
   * {@link ASHBY_APPLICATION_STATUSES}; any other value is refused before a
   * transport call. Callers still check each returned row's own status.
   */
  status?: AshbyApplicationStatus;
  /** Tenant-verifiable additional request fields. */
  extra?: OpaqueRecord;
  /** Internal wall-clock deadline (epoch ms); never sent to Ashby. */
  deadlineAt?: number;
  /** Internal; see {@link AshbyCallOptions.failFastPastDeadline}. Never sent. */
  failFastPastDeadline?: boolean;
}

/** `interviewStage.list`: one interview plan's stages, in plan order. */
export interface InterviewStageListParams {
  interviewPlanId: string;
  /** Internal wall-clock deadline (epoch ms); never sent to Ashby. */
  deadlineAt?: number;
  /** Internal; see {@link AshbyCallOptions.failFastPastDeadline}. Never sent. */
  failFastPastDeadline?: boolean;
}

/**
 * `job.list` paging. Deliberately NO status filter: whether the endpoint
 * accepts one is not verified against a tenant, and an unrecognised filter
 * could be ignored silently (listing everything) or rejected (listing
 * nothing). Callers page the whole directory and filter what they read.
 */
export interface JobListParams {
  /** Opaque cursor from a prior page. */
  cursor?: string;
  /** Opaque incremental sync token. */
  syncToken?: string;
  /** Optional bounded page size hint (1..500). */
  limit?: number;
  /** Tenant-verifiable additional request fields. */
  extra?: OpaqueRecord;
  /**
   * Internal wall-clock deadline (epoch ms) for the caller's WHOLE walk; it
   * shortens this page's timeout and retries. Never sent to Ashby.
   */
  deadlineAt?: number;
}

/** Per-application stage history, including the provider's stage-entry time. */
export interface ApplicationHistoryParams {
  applicationId: string;
  cursor?: string;
  limit?: number;
  /** Internal wall-clock deadline; never sent to Ashby. */
  deadlineAt?: number;
  /** Internal; see {@link AshbyCallOptions.failFastPastDeadline}. Never sent. */
  failFastPastDeadline?: boolean;
}

/**
 * `applicationFeedback.list` paging for the TA feedback worker (0205). The body is exactly
 * `{ applicationId, limit?, cursor? }`; nothing else (no createdAfter, syncToken or richTextFormat:
 * unverified on the tenant, and a full re-read is cheap).
 */
export interface ApplicationFeedbackListParams {
  applicationId: string;
  cursor?: string;
  /** Page size, 1..100. */
  limit?: number;
  /** Internal wall-clock deadline; never sent to Ashby. */
  deadlineAt?: number;
  /** Internal; see {@link AshbyCallOptions.failFastPastDeadline}. Never sent. */
  failFastPastDeadline?: boolean;
}

/** `candidate.listNotes` paging (0205). The body is exactly `{ candidateId, limit?, cursor? }`. */
export interface CandidateListNotesParams {
  candidateId: string;
  cursor?: string;
  /** Page size, 1..100. */
  limit?: number;
  /** Internal wall-clock deadline; never sent to Ashby. */
  deadlineAt?: number;
  /** Internal; see {@link AshbyCallOptions.failFastPastDeadline}. Never sent. */
  failFastPastDeadline?: boolean;
}

/** `candidateTag.list` paging. `includeArchived: false` is sent by the helper. */
export interface CandidateTagListParams {
  /** Opaque cursor from a prior page. */
  cursor?: string;
  /** Page size, 1..100 (the endpoint's documented maximum). */
  limit?: number;
  /** Internal wall-clock deadline (epoch ms); never sent to Ashby. */
  deadlineAt?: number;
}

/**
 * Per-call options for a typed helper whose second argument is already taken.
 * Internal only, never part of the request body.
 */
export interface AshbyCallOptions {
  /**
   * Wall-clock deadline (epoch ms): it shortens the call's timeout, its retries
   * and any Retry-After wait, and past it the call fails as a `timeout`.
   */
  deadlineAt?: number;
  /**
   * Only with `deadlineAt` (M031). A retry wait (Retry-After or backoff) that
   * would reach the deadline is not slept: the call fails at once as
   * `retry_exhausted` carrying the transient class (`rate_limited`,
   * `http_server_error`, `timeout`, `network`) as its code and the last HTTP
   * status, instead of sleeping to the deadline and failing as a bare
   * `timeout`. Off by default, so existing callers keep their behaviour.
   */
  failFastPastDeadline?: boolean;
}

export interface FeedbackSubmitRequest {
  applicationId: string;
  /** Feedback form definition id (per-job, tenant-verifiable). */
  formDefinitionId: string;
  /** Typed form field submissions; exact field paths are tenant-verifiable. */
  feedbackForm: OpaqueRecord;
  /** Attribution user (verified optional). */
  userId?: string;
  /** Interview event anchor (verified optional). */
  interviewEventId?: string;
  /** Tenant-verifiable additional request fields. */
  extra?: OpaqueRecord;
}

export interface FeedbackRequestCreateRequest {
  applicationId: string;
  /** Interviewer user id (verified optional depending on tenant). */
  userId?: string;
  /** Interview id (tenant-verifiable). */
  interviewId?: string;
  /** Tenant-verifiable additional request fields. */
  extra?: OpaqueRecord;
}
