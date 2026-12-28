/**
 * routes/ashby-mission-control.ts — authorized HR/admin Mission Control for the
 * Ashby screening workflow.
 *
 * Mounted AFTER the global recruiter-auth + viewer-read-only middleware, so an
 * unauthenticated or candidate caller is already rejected (401/403). Reads
 * require interviewer+ (HR reviewers); state-changing actions require admin.
 *
 * Surfaces (sanitized — opaque ids + lifecycle/operation/ingestion states +
 * sanitized codes only; NEVER candidate PII, invite tokens, presigned URLs,
 * transcripts, or recordings):
 *   GET  /mappings                 — job mappings incl. paused/drift + completeness
 *                                    (archived — i.e. deleted — mappings excluded)
 *   GET  /workflows                — application workflows incl. pending/expired/
 *                                    failed_review/cancelled/withdrawn/delivery/
 *                                    writeback states
 *                                    (both newest first, one page of at most
 *                                    MAX_LIMIT; `truncated` says older rows exist,
 *                                    and a cut /mappings adds `mappedJobIds`)
 *   POST /mappings/:id/pause       — admin: pause a mapping
 *   POST /mappings/:id/resume      — admin: resume (enable) a complete, non-drift mapping
 *   POST /mappings/:id/archive     — admin: "delete" a PAUSED mapping by archiving
 *                                    it (0109); history kept, enabled → 409
 *   POST /workflows/:id/cancel     — admin: atomic terminal cancellation
 *   POST /operations/:id/retry     — admin: retry a failed safe operation
 *   POST /ingestions/:linkId/retry — admin: bounded, audited retry of ONE
 *                                    parse-class failed_review ingestion
 *   GET  /jobs                     — admin: read-only job directory for the
 *                                    "Add mapping" picker (id/title/status/
 *                                    openedAt only; confidential jobs withheld
 *                                    and counted; single-flight + 60 s cache)
 *   GET  /jobs/:externalJobId/stages         — admin: read-only stage discovery
 *                                    (id, title, type, plan order, group id)
 *   GET  /access-check             — admin: which Ashby permissions the key
 *                                    holds (M031); states, counts and stage
 *                                    types only, never an id or a name
 *   GET  /jobs/:externalJobId/feedback-form  — admin: read-only feedback-form
 *                                    SCHEMA discovery (ids/labels/types/scales;
 *                                    never feedback content)
 *   GET  /stage-catalog            — admin: the enabled mappings' plan stages
 *                                    with the milestone each counts as (M031)
 *   POST /stage-catalog/refresh    — admin: re-read each enabled job's plan
 *                                    from Ashby and upsert it; never deletes,
 *                                    never overwrites an admin label, and
 *                                    recomputes every default label
 *   PATCH /stage-catalog/:stageId  — admin: label one stage, or clear it back
 *                                    to its default
 *   GET  /progress/status          — admin: the Ashby progress worker (M031
 *                                    S3): switch, coverage, counts by status
 *                                    and error code, stale rows, recent runs
 *   POST /progress/backfill        — admin: { dryRun: true } counts and the
 *                                    expected Ashby calls; { dryRun: false }
 *                                    marks every link due for the worker
 *                                    (idempotent, audited, no Ashby call)
 *   POST /scorecards/thin-backfill — admin (request 2A): { dryRun, scope,
 *                                    limit? } lists the thin calls that never
 *                                    got a card (0204) and runs each through
 *                                    the live scorecard seam; counts only
 *   POST /tags/new-application-backfill — admin (0212): { dryRun, scope,
 *                                    limit? } clears the old Christy tag of
 *                                    people on a newer application (live tag
 *                                    seam) and releases the duplicate holds
 *                                    the 0212 rule no longer imposes (0114
 *                                    release); counts only
 *
 *   /routing, /routing/switch, /mappings/:id/lanes, /routing/tests,
 *   /routing/tests/:id/check, /routing/tests/:id/end — the 0208 Calling
 *                                    rules (cold / warm calling), see
 *                                    ashby-phone-routing.ts
 *
 * Every mutation is race-safe + audited inside its RPC (0031), the M031
 * stage-catalogue writes included. Candidate results are never exposed here.
 */

import { Router, type Request, type Response } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireRole } from '../lib/rbac.js';
import { recordAudit } from '../lib/audit.js';
import { createLogger } from '../lib/logger.js';
import { legacyBrowserScreeningGuard } from '../lib/legacy-browser-screening.js';
import {
  createMissionControlStore,
  createWorkflowStores,
  type MissionControlStore,
} from '../integrations/ashby/workflow-stores.js';
import { thinScorecardsEnabled } from '../integrations/ashby/thin-scorecard.js';
import {
  countThinBackfillRows,
  readThinBackfillRows,
  runThinBackfill,
  THIN_BACKFILL_MAX_ROWS,
  type ThinBackfillCounts,
  type ThinBackfillEnqueue,
  type ThinBackfillRow,
} from '../integrations/ashby/thin-scorecard-backfill.js';
import {
  countHoldReleaseRows,
  countNewApplicationBackfillRows,
  NEW_APPLICATION_BACKFILL_MAX_ROWS,
  readHoldReleaseRows,
  readNewApplicationBackfillRows,
  releaseHoldThrough,
  runHoldRelease,
  runNewApplicationBackfill,
  type HoldRelease,
  type HoldReleaseCounts,
  type HoldReleaseRow,
  type NewApplicationBackfillCounts,
  type NewApplicationBackfillEnqueue,
  type NewApplicationBackfillRow,
} from '../integrations/ashby/new-application-tag-backfill.js';
import {
  recommendationTagsEnabled,
  tagClearOnNewApplicationEnabled,
} from '../integrations/ashby/recommendation-tags.js';
import {
  loadAshbyConfig,
  loadAshbyRuntimeConfig,
  loadAshbyProgressConfig,
  describeAshbyConfig,
  describeAshbyRuntime,
  isAshbyRuntimeActive,
  type AshbyProgressConfig,
} from '../integrations/ashby/config.js';
import {
  createProgressStore,
  estimateBackfill,
  PROGRESS_STALE_AFTER_SECONDS,
  type ProgressOverview,
  type ProgressStore,
} from '../integrations/ashby/progress-worker.js';
import {
  probeJobStages,
  probeJobFeedbackForms,
  probeFeedbackFormDefinition,
  probeJobDirectory,
  type FormDefinitionReader,
  type JobListReader,
  type ProbeJobDirectory,
} from '../integrations/ashby/probe.js';
import {
  createAshbyAccessCheckSource,
  runAccessCheck,
  type AccessCheckReader,
  type AccessCheckResult,
  type AccessCheckSource,
} from '../integrations/ashby/access-check.js';
import {
  createStageCatalogStore,
  defaultMilestone,
  isStageMilestone,
  runStageCatalogRefresh,
  type StageCatalogReader,
  type StageCatalogRefreshResult,
  type StageCatalogStore,
  type StoredStage,
} from '../integrations/ashby/stage-catalog.js';
import { HELLO_CHRISTY_SCREENING_STAGE_ID } from '../integrations/ashby/screening-stage.js';
import { createAshbyProbeClient } from '../integrations/ashby/runtime.js';
import { HELLO_CHRISTY_SCORECARD_BINDING } from '../integrations/ashby/scorecard.js';
import { previewScorecardBinding, withRoleFit, type MetricToBind } from '../integrations/ashby/scorecard-autobind.js';
import { loadActiveRoleScorecard } from '../lib/scorecards/store.js';
import {
  snapshotScheduler,
  readBacklog,
  readReconcileView,
  intakeDelayed,
  evaluateDegradation,
  DEGRADE_THRESHOLDS,
  type BacklogView,
  type ReconcileView,
  readScannerHealth,
  type ScannerHealthView,
  snapshotReconcilePass,
} from '../integrations/ashby/runtime-health.js';
// M045 S4: the work probe's state for the health payload.
import { snapshotWorkProbe } from '../lib/work-probe/health.js';
import {
  generateInviteToken,
  hashInviteToken,
  inviteExpiresAt,
  INVITE_TTL_HOURS,
} from '../lib/invite-token.js';
import { env } from '../lib/env.js';
import { createAshbyBacklogImportStore, MAX_SNAPSHOT_ITEMS, type BacklogImportStore } from '../integrations/ashby/backlog-import.js';
// M045 S3: wake the loop that serves a write this route just made. Each call
// is AFTER the store returned success; synchronous, never throws, no I/O, and
// a no-op unless LOOP_WAKE_MODE=on.
import { wake } from '../lib/wake-bus.js';
import { createPhoneRoutingRouter, type PhoneRoutingRouteDeps } from './ashby-phone-routing.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TERMINAL_STATES = new Set(['withdrawn', 'deleted', 'manual_stage_cancel']);
const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;

const stageCatalogLogger = createLogger('ashby-stage-catalog');

/**
 * The request-level trail of a stage-catalogue write the database has already
 * audited in the write's own transaction. A sink failure here cannot undo
 * that write, so it must not turn the answer into a failure the admin would
 * read as "not saved": it is logged, and the answer stands.
 */
async function recordStageCatalogTrail(req: Request, metadata: Record<string, unknown>): Promise<void> {
  try {
    await recordAudit(req, 'resource.update', 200, { metadata });
  } catch {
    stageCatalogLogger.error('error_unhandled', { error_type: 'audit_sink_failure' });
  }
}

/** The progress worker's request-level trail; the backfill itself is audited in its own transaction. */
async function recordProgressTrail(req: Request, metadata: Record<string, unknown>): Promise<void> {
  try {
    await recordAudit(req, 'resource.update', 200, { metadata });
  } catch {
    stageCatalogLogger.error('error_unhandled', { error_type: 'audit_sink_failure' });
  }
}

interface ProgressWorkerState {
  config: AshbyProgressConfig;
  enabled: boolean;
  runtimeActive: boolean;
}

/** The worker's switch and pace, as the progress routes answer them. */
function progressWorkerRow(worker: ProgressWorkerState) {
  const c = worker.config;
  return {
    enabled: worker.enabled,
    runtimeActive: worker.runtimeActive,
    running: worker.enabled && worker.runtimeActive,
    batchSize: c.batchSize,
    passDeadlineMs: c.passDeadlineMs,
    minCallIntervalMs: c.minCallIntervalMs,
    cadenceHours: { ...c.cadenceHours },
  };
}

/** The status route's counts. */
function progressOverviewBody(o: ProgressOverview) {
  return {
    coverage: { links: o.links, checked: o.checked, neverChecked: o.neverChecked, excluded: o.linksExcluded },
    due: { now: o.dueNow, stale: o.stale, gone: o.gone, staleAfterHours: PROGRESS_STALE_AFTER_SECONDS / 3_600 },
    byStatus: o.byStatus,
    byError: o.byError,
    intervals: o.intervals,
    historyStages: o.historyStages,
    openBackfill: o.openBackfill,
    lastPass: o.lastSweep,
    recentRuns: o.recentRuns,
    scannerPause: o.scannerPause,
  };
}

/**
 * What a backfill would read: every covered link, newest first, each with its
 * whole history (a backfill re-reads every history read before it began), so
 * two calls an application, one for an application Ashby no longer has.
 */
function backfillPlan(o: ProgressOverview, config: AshbyProgressConfig) {
  return {
    links: o.links,
    alreadyChecked: o.checked,
    neverChecked: o.neverChecked,
    toCheck: o.links,
    ...estimateBackfill(o.links, config, o.gone),
  };
}

function boundedLimit(raw: unknown): number {
  const n = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, n));
}

/**
 * One page of a Mission Control list, and whether older rows were left out.
 * Asks the store for one row past the page, because a list that stops at its
 * limit reads as the whole list: the page counts and summarizes what it is
 * given, and a failed write-back older than the page would simply not exist.
 */
async function readListPage<T>(
  read: (limit: number) => Promise<T[]>,
  rawLimit: unknown,
): Promise<{ rows: T[]; truncated: boolean }> {
  const limit = boundedLimit(rawLimit);
  const rows = await read(limit + 1);
  return { rows: rows.slice(0, limit), truncated: rows.length > limit };
}

/**
 * First configured web origin, used to build the candidate join link. WEB_ORIGIN
 * is a validated canonical allowlist (see app.ts), so this is not user input.
 */
function primaryWebOrigin(): string {
  const first = env.webOrigin.split(',')[0]?.trim() ?? '';
  return first.replace(/\/+$/, '');
}

function sanitizedReason(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().slice(0, 200);
  return trimmed.length > 0 ? trimmed : null;
}

const DELIVERY_MODES = new Set(['email', 'manual', 'both']);
const OPAQUE_ID_RE = /^[A-Za-z0-9_.:-]{1,256}$/;
const MAX_LABEL_LEN = 120;
/** How long one successful job-directory walk serves every admin. */
const JOB_DIRECTORY_TTL_MS = 60_000;

/**
 * One stage-catalogue row as the API sends it: the Ashby stage id (used only
 * to address a PATCH), its title, Ashby type, zero-indexed plan order, the
 * milestone, whether an admin or a default set it, and whether the stage is
 * still in its Ashby plan (false: Ashby removed it; kept for history).
 */
function stageRow(s: StoredStage) {
  return {
    id: s.stageId,
    title: s.title,
    type: s.stageType,
    order: s.orderInPlan,
    milestone: s.milestone,
    milestoneSource: s.milestoneSource,
    inPlan: s.inPlan,
  };
}

/** Validate an optional opaque tenant id. `null` when absent, `false` when bad. */
function optionalOpaqueId(raw: unknown): string | null | false {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !OPAQUE_ID_RE.test(raw)) return false;
  return raw;
}

/** How long one answer to "is the Ashby import delayed?" is shared (GET /intake). */
export const INTAKE_ANSWER_MS = 60_000;

export interface AshbyMissionControlDeps {
  store?: MissionControlStore;
  /** 0208: seams of the Calling rules routes (tests). */
  phoneRouting?: PhoneRoutingRouteDeps;
  backlogImport?: BacklogImportStore;
  /**
   * Injected read-only tenant reader for the stage probe. Production resolves
   * it from the runtime (null when the runtime gates are closed), so a disabled
   * integration answers 503 without constructing a client or touching the network.
   */
  probeReader?: Parameters<typeof probeJobStages>[1] | null;
  /**
   * Injected read-only reader for one feedback-form DEFINITION (#275 binding
   * preview). Production uses the same probe client as the stage probe; an
   * explicit `null` means "disabled" (tests).
   */
  formDefinitionReader?: FormDefinitionReader | null;
  /**
   * Injected read-only reader for the job directory (`job.list`) behind the
   * "Add mapping" picker. Production uses the same gated probe client; an
   * explicit `null` means "disabled" (tests), and so does `probeReader: null`.
   */
  jobListReader?: JobListReader | null;
  /**
   * Injected read-only reader for the M031 access check. Production uses the
   * same gated probe client; an explicit `null` means "disabled" (tests), and
   * so does `probeReader: null`.
   */
  accessCheckReader?: AccessCheckReader | null;
  /**
   * Injected reader of HIKU's own tables for the access check: enabled
   * mappings' job ids and the newest imported application (tests).
   * Production reads them with the service role.
   */
  accessCheckSource?: AccessCheckSource;
  /**
   * Injected Ashby reader for the M031 stage-catalogue refresh. Production
   * uses the same gated probe client; an explicit `null` means "disabled"
   * (tests), and so does `probeReader: null`.
   */
  stageCatalogReader?: StageCatalogReader | null;
  /**
   * Injected stage-catalogue store (tests). Production reads the enabled
   * mappings and the catalogue, and writes the catalogue, with the service role.
   */
  stageCatalog?: StageCatalogStore;
  /**
   * Injected mapping/metric lookups for the binding preview (tests).
   * Production reads the mapping's role and feedback form in one row read,
   * and the role's ACTIVE scorecard version.
   */
  scorecardPreview?: {
    /**
     * `undefined` = mapping not found. `roleId: null` = the mapping has no
     * role; `feedbackFormId: null` = it names no feedback form.
     */
    readMapping(mappingId: string): Promise<{ roleId: string | null; feedbackFormId: string | null } | undefined>;
    /** `null` = the role has no active v2 scorecard (v1 legacy path). */
    loadMetrics(roleId: string): Promise<MetricToBind[] | null>;
  };
  /**
   * Wall clock in epoch milliseconds (tests inject a fake). Drives the job
   * directory's cache TTL and the directory walk's overall deadline — which
   * a real Ashby client compares against `Date.now()`, so a fake clock is
   * only meaningful with a fake reader.
   */
  now?: () => number;
  /** Injected last-reconciliation-pass snapshot for deterministic health tests. */
  reconcilePass?: () => ReturnType<typeof snapshotReconcilePass>;
  /** Injected config sources for deterministic health tests. */
  configSource?: NodeJS.ProcessEnv;
  /** Injected scheduler snapshot (tests). Production reads the live registry. */
  schedulerSnapshot?: () => ReturnType<typeof snapshotScheduler>;
  /** Injected backlog reader (tests). Production queries the database. */
  backlog?: () => Promise<BacklogView>;
  /** Injected reader of the Ashby sync's state (tests). Production reads its one checkpoint row. */
  reconcileView?: () => Promise<ReconcileView>;
  /** Injected scanner-readiness reader (tests). Production reads the signature DB. */
  scanner?: () => Promise<ScannerHealthView>;
  /**
   * Injected progress-worker store (tests). Production reads and writes the
   * 0138 tables through the 0139 functions with the service role.
   */
  progress?: ProgressStore;
  /**
   * Request 2A: the thin-call scorecard backfill's two seams (tests).
   * Production reads the 0204 list with the service role, and enqueues
   * through `createWorkflowStores(supabase, adminId).enqueueScorecardWrite`,
   * the live path's seam, under the admin's id.
   */
  thinBackfill?: {
    readRows(includePaused: boolean, limit: number): Promise<ThinBackfillRow[]>;
    enqueueFor(actorId: string): ThinBackfillEnqueue;
  };
  /**
   * 0212: the new-application tag backfill's two seams (tests). Production
   * reads the 0212 list with the service role, and enqueues through
   * `createWorkflowStores(supabase, adminId).enqueueNewApplicationTag`, the
   * live path's seam, under the admin's id.
   */
  newApplicationBackfill?: {
    readRows(includePaused: boolean, limit: number): Promise<NewApplicationBackfillRow[]>;
    enqueueFor(actorId: string): NewApplicationBackfillEnqueue;
    /** 0212: every current duplicate hold, with the reason it stays (null: releasable). */
    readHoldRows(limit: number): Promise<HoldReleaseRow[]>;
    /** 0114's release_phone_identity_hold under the admin's id. */
    releaseFor(actorId: string): HoldRelease;
  };
}

/** The new-application backfill's counts, as the audit rows carry them (flat, counts only). */
function newApplicationCountsAudit(prefix: string, c: NewApplicationBackfillCounts): Record<string, number> {
  return {
    [`${prefix}rows`]: c.rows,
    [`${prefix}enabled`]: c.byMappingStatus.enabled,
    [`${prefix}paused`]: c.byMappingStatus.paused,
    [`${prefix}select`]: c.byOldResult.select,
    [`${prefix}borderline`]: c.byOldResult.borderline,
    [`${prefix}reject`]: c.byOldResult.reject,
    [`${prefix}no_verdict`]: c.byOldResult.no_verdict,
    [`${prefix}not_interested`]: c.byOldResult.not_interested,
    [`${prefix}already_enqueued`]: c.alreadyEnqueued,
  };
}

/** The hold counts, as the audit rows carry them (flat, counts only). */
function holdCountsAudit(prefix: string, c: HoldReleaseCounts): Record<string, number> {
  return {
    [`${prefix}holds`]: c.rows,
    [`${prefix}releasable`]: c.releasable,
    ...Object.fromEntries(Object.entries(c.skipped).map(([k, v]) => [`${prefix}skip_${k}`, v])),
  };
}

/** The thin backfill's counts, as the audit rows carry them (flat, counts only). */
function thinCountsAudit(prefix: string, c: ThinBackfillCounts): Record<string, number> {
  return {
    [`${prefix}rows`]: c.rows,
    [`${prefix}enabled`]: c.byMappingStatus.enabled,
    [`${prefix}paused`]: c.byMappingStatus.paused,
    [`${prefix}advance`]: c.byVerdict.advance,
    [`${prefix}hold`]: c.byVerdict.hold,
    [`${prefix}reject`]: c.byVerdict.reject,
    [`${prefix}in_ai_stage`]: c.inAiStage,
    [`${prefix}answered_none`]: c.answeredNone,
  };
}

/** The exact body of the thin backfill, or null. */
function thinBackfillBody(raw: unknown): { dryRun: boolean; scope: 'enabled' | 'all'; limit: number | null } | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;
  const keys = Object.keys(body);
  if (!keys.every((k) => k === 'dryRun' || k === 'scope' || k === 'limit')) return null;
  if (typeof body.dryRun !== 'boolean') return null;
  if (body.scope !== 'enabled' && body.scope !== 'all') return null;
  if (!('limit' in body)) return { dryRun: body.dryRun, scope: body.scope, limit: null };
  const limit = body.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > THIN_BACKFILL_MAX_ROWS) return null;
  return { dryRun: body.dryRun, scope: body.scope, limit };
}

export function createAshbyMissionControlRouter(deps: AshbyMissionControlDeps = {}): Router {
  const router = Router();
  let cached: MissionControlStore | undefined = deps.store;
  const store = (): MissionControlStore => {
    if (!cached) cached = createMissionControlStore(supabase as never);
    return cached;
  };
  // Lazily resolve the probe reader. When any gate is closed the factory
  // returns null, so no client is built and the probe route answers 503
  // without a network call. `undefined` in deps means "resolve from config";
  // an explicit `null` means "disabled" (tests).
  //
  // This builds ONLY a client — not a whole runtime — so the route owns no
  // parser pool or other resource it would need to shut down (finding L3).
  let probeResolved = false;
  let probeClient: ReturnType<typeof createAshbyProbeClient> = null;
  const resolveProbeClient = (): ReturnType<typeof createAshbyProbeClient> => {
    if (probeResolved) return probeClient;
    probeResolved = true;
    try {
      const source = deps.configSource ?? process.env;
      probeClient = createAshbyProbeClient({
        config: loadAshbyConfig(source),
        runtimeConfig: loadAshbyRuntimeConfig(source),
      });
    } catch {
      probeClient = null;
    }
    return probeClient;
  };
  let backlogCached: BacklogImportStore | undefined = deps.backlogImport;
  const backlog = (): BacklogImportStore => {
    if (backlogCached) return backlogCached;
    const reader = resolveProbeClient();
    if (!reader) throw new Error('ashby_backlog_provider_unavailable');
    backlogCached = createAshbyBacklogImportStore(supabase as never, reader);
    return backlogCached;
  };
  const resolveProbeReader = (): Parameters<typeof probeJobStages>[1] | null => {
    if (deps.probeReader !== undefined) return deps.probeReader;
    return resolveProbeClient();
  };
  // The same gated client serves the form-DEFINITION read; a disabled
  // integration answers 503 here exactly as it does for the stage probe.
  const resolveFormDefinitionReader = (): FormDefinitionReader | null => {
    if (deps.formDefinitionReader !== undefined) return deps.formDefinitionReader;
    // `probeReader: null` is the "integration disabled" seam every existing
    // test relies on; it must disable THIS reader too, so no test (or gate)
    // that closed the stage probe can have a real client built behind it.
    if (deps.probeReader === null) return null;
    return resolveProbeClient();
  };
  // The job directory reads through that same gated client, and the same
  // `probeReader: null` seam closes it — a disabled integration can never
  // have a real client built behind the picker.
  const resolveJobListReader = (): JobListReader | null => {
    if (deps.jobListReader !== undefined) return deps.jobListReader;
    if (deps.probeReader === null) return null;
    return resolveProbeClient();
  };
  // The M031 access check reads through that same gated client, closed by the
  // same `probeReader: null` seam.
  const resolveAccessCheckReader = (): AccessCheckReader | null => {
    if (deps.accessCheckReader !== undefined) return deps.accessCheckReader;
    if (deps.probeReader === null) return null;
    return resolveProbeClient();
  };
  let accessSourceCached: AccessCheckSource | undefined = deps.accessCheckSource;
  const accessSource = (): AccessCheckSource => {
    if (!accessSourceCached) accessSourceCached = createAshbyAccessCheckSource(supabase as never);
    return accessSourceCached;
  };
  // The M031 stage-catalogue refresh reads through that same gated client,
  // closed by the same `probeReader: null` seam. Its GET and PATCH read and
  // write HIKU's own table only, so they need no client.
  const resolveStageCatalogReader = (): StageCatalogReader | null => {
    if (deps.stageCatalogReader !== undefined) return deps.stageCatalogReader;
    if (deps.probeReader === null) return null;
    return resolveProbeClient();
  };
  let stageCatalogCached: StageCatalogStore | undefined = deps.stageCatalog;
  const stageCatalog = (): StageCatalogStore => {
    if (!stageCatalogCached) stageCatalogCached = createStageCatalogStore(supabase as never);
    return stageCatalogCached;
  };
  // The M031 progress worker's tables. Its routes read and write HIKU's
  // tables only and make no Ashby call, so they need no client.
  let progressCached: ProgressStore | undefined = deps.progress;
  const progressStore = (): ProgressStore => {
    if (!progressCached) progressCached = createProgressStore(supabase as never);
    return progressCached;
  };
  /** The worker's switch as this process reads it, and whether the runtime that runs it is on. */
  const progressWorker = (): ProgressWorkerState => {
    const source = deps.configSource ?? process.env;
    const config = loadAshbyProgressConfig(source);
    return {
      config,
      enabled: config.enabled,
      runtimeActive: isAshbyRuntimeActive(loadAshbyConfig(source), loadAshbyRuntimeConfig(source)),
    };
  };
  // Request 2A: the thin-call backfill's list (0204) and the live scorecard
  // seam, built under the admin's id so each enqueue's audit row names them.
  const thinBackfill = deps.thinBackfill ?? {
    readRows: (includePaused: boolean, limit: number) => readThinBackfillRows(supabase as never, includePaused, limit),
    enqueueFor(actorId: string): ThinBackfillEnqueue {
      const stores = createWorkflowStores(supabase as never, actorId);
      return (applicationLinkId, sessionId, opts) => stores.enqueueScorecardWrite!(applicationLinkId, sessionId, opts);
    },
  };
  // 0212: the new-application tag backfill's list and the live tag seam,
  // built under the admin's id so each enqueue's audit row names them.
  const newApplicationBackfill = deps.newApplicationBackfill ?? {
    readRows: (includePaused: boolean, limit: number) =>
      readNewApplicationBackfillRows(supabase as never, includePaused, limit),
    enqueueFor(actorId: string): NewApplicationBackfillEnqueue {
      const stores = createWorkflowStores(supabase as never, actorId);
      return (applicationLinkId, opts) => stores.enqueueNewApplicationTag!(applicationLinkId, opts);
    },
    readHoldRows: (limit: number) => readHoldReleaseRows(supabase as never, limit),
    releaseFor: (actorId: string) => releaseHoldThrough(supabase as never, actorId),
  };
  const scorecardPreview = deps.scorecardPreview ?? {
    async readMapping(mappingId: string): Promise<{ roleId: string | null; feedbackFormId: string | null } | undefined> {
      const { data, error } = await supabase
        .from('ashby_job_mappings')
        .select('role_id, feedback_form_id')
        .eq('id', mappingId)
        .eq('provider', 'ashby')
        .maybeSingle();
      if (error) throw new Error('ashby_mc_mapping_role_error');
      if (!data) return undefined;
      const row = data as { role_id?: unknown; feedback_form_id?: unknown };
      return {
        roleId: typeof row.role_id === 'string' && UUID_RE.test(row.role_id) ? row.role_id : null,
        feedbackFormId: typeof row.feedback_form_id === 'string' && row.feedback_form_id.length > 0
          ? row.feedback_form_id
          : null,
      };
    },
    async loadMetrics(roleId: string): Promise<MetricToBind[] | null> {
      const version = await loadActiveRoleScorecard(supabase as never, roleId);
      if (!version) return null;
      return version.metrics.map((m) => ({ key: m.key, name: m.name }));
    },
  };

  // ── Job-directory cache (one per router) ──────────────────────────────────
  // Every open of the "Add mapping" dialog — and every "Try again" — would
  // otherwise re-walk up to 20 pages of `job.list` against the tenant's rate
  // limit, once per admin, concurrently. The directory is tenant-wide (no
  // per-admin filter), so one walk can serve everyone for a short window:
  //  * single-flight — concurrent requests share the ONE in-flight walk;
  //  * a successful walk is reused for 60 s — including one a page/item bound
  //    clipped, since re-walking would clip it the same way;
  //  * a walk the DEADLINE cut short is served but never cached: a slow minute
  //    at Ashby must not hide jobs from every admin for the whole window;
  //  * a FAILED walk is never cached — the next request simply tries again.
  // The audit row stays per request, cache hit or not.
  const now = deps.now ?? Date.now;
  let directoryCache: { at: number; value: ProbeJobDirectory } | null = null;
  let directoryInFlight: Promise<ProbeJobDirectory> | null = null;
  const readJobDirectory = (reader: JobListReader): Promise<ProbeJobDirectory> => {
    if (directoryCache) {
      const age = now() - directoryCache.at;
      // A clock that stepped backwards expires the entry rather than
      // stretching it.
      if (age >= 0 && age < JOB_DIRECTORY_TTL_MS) return Promise.resolve(directoryCache.value);
    }
    if (directoryInFlight) return directoryInFlight;
    const flight = probeJobDirectory(reader, { now }).then((value) => {
      if (!value.timedOut) directoryCache = { at: now(), value };
      return value;
    });
    directoryInFlight = flight;
    // Clear the slot on either outcome. Its own rejection is observed by the
    // requests awaiting `flight`; this derived chain swallows it so it is
    // never reported as unhandled.
    const release = (): void => { if (directoryInFlight === flight) directoryInFlight = null; };
    flight.then(release, release);
    return flight;
  };

  // ── Access check: one run shared by concurrent requests (M031) ────────────
  // One check makes at most 24 Ashby reads. Requests that arrive while a run is
  // in flight (two admins, a double click) share it. Nothing is cached: the
  // next request after it settles checks again, because the point is a live
  // answer. The audit row stays per request.
  const ACCESS_TARGETS_UNREADABLE = 'ashby_access_check_targets_unreadable';
  let accessInFlight: Promise<AccessCheckResult> | null = null;
  const sharedAccessCheck = (reader: AccessCheckReader): Promise<AccessCheckResult> => {
    if (accessInFlight) return accessInFlight;
    const flight = (async () => {
      let targets: Awaited<ReturnType<AccessCheckSource['readTargets']>>;
      try {
        targets = await accessSource().readTargets();
      } catch {
        // HIKU's own tables, not Ashby: a different status, and no detail.
        throw new Error(ACCESS_TARGETS_UNREADABLE);
      }
      return runAccessCheck(reader, targets, { now });
    })();
    accessInFlight = flight;
    const release = (): void => { if (accessInFlight === flight) accessInFlight = null; };
    flight.then(release, release);
    return flight;
  };

  // ── Stage-catalogue refresh: one run shared by concurrent requests (M031) ─
  // A refresh makes at most MAX_REFRESH_JOBS (5) Ashby reads and one catalogue
  // write. A double click or two admins share the run in flight; the next
  // request after it settles refreshes again. The write is audited, in its own
  // transaction, under the admin whose request started the run; the
  // request-level trail stays per request.
  const STAGE_TARGETS_UNREADABLE = 'ashby_stage_catalog_targets_unreadable';
  let refreshInFlight: Promise<StageCatalogRefreshResult> | null = null;
  const sharedStageRefresh = (reader: StageCatalogReader, actorId: string): Promise<StageCatalogRefreshResult> => {
    if (refreshInFlight) return refreshInFlight;
    const store = stageCatalog();
    const flight = (async () => {
      // HIKU's mappings are read first, apart, so their failure answers 500
      // with no Ashby call; the refresh then reads them from this one answer.
      let targets: Awaited<ReturnType<StageCatalogStore['readTargets']>>;
      try {
        targets = await store.readTargets();
      } catch {
        throw new Error(STAGE_TARGETS_UNREADABLE);
      }
      return runStageCatalogRefresh(reader, { ...store, readTargets: async () => targets }, { now, actorId });
    })();
    refreshInFlight = flight;
    const release = (): void => { if (refreshInFlight === flight) refreshInFlight = null; };
    flight.then(release, release);
    return flight;
  };

  // ── Reads (interviewer+) ──────────────────────────────────────────────────
  router.get('/mappings', requireRole('interviewer'), async (req: Request, res: Response) => {
    try {
      const { rows: mappings, truncated } = await readListPage((n) => store().listMappings(n), req.query.limit);
      // The Add-mapping picker reads this list to tell a mapped job from a free
      // one. A cut list cannot say: a job mapped past the cut would be offered
      // as free and refused on save, again and again. So a cut list also names
      // every live mapping's job. If that read fails, the list fails with it.
      const mappedJobIds = truncated ? await store().listMappedJobIds() : undefined;
      await recordAudit(req, 'resource.list', 200, { metadata: { resource: 'ashby_mapping', count: mappings.length, truncated } });
      res.json({ ok: true, mappings, truncated, ...(mappedJobIds ? { mappedJobIds } : {}) });
    } catch {
      res.status(500).json({ ok: false, error: 'mission_control_read_error' });
    }
  });

  router.get('/workflows', requireRole('interviewer'), async (req: Request, res: Response) => {
    try {
      const { rows: workflows, truncated } = await readListPage((n) => store().listWorkflows(n), req.query.limit);
      await recordAudit(req, 'resource.list', 200, { metadata: { resource: 'ashby_workflow', count: workflows.length, truncated } });
      res.json({ ok: true, workflows, truncated });
    } catch {
      res.status(500).json({ ok: false, error: 'mission_control_read_error' });
    }
  });

  // ── Actions (admin) ───────────────────────────────────────────────────────
  async function setStatus(req: Request, res: Response, next: 'paused' | 'enabled'): Promise<void> {
    const id = req.params.id;
    if (!UUID_RE.test(id)) {
      res.status(400).json({ ok: false, error: 'invalid_mapping_id' });
      return;
    }
    try {
      const actorId = req.authUser?.id ?? null;
      if (!actorId) { res.status(403).json({ ok: false, error: 'forbidden' }); return; }
      const result = await store().setMappingStatus(id, next, sanitizedReason(req.body?.reason), actorId);
      if (result.status === 'ok') {
        res.json({ ok: true, status: result.mappingStatus ?? next });
        // An enabled (resumed) mapping: the reconcile admits its applications.
        if (next === 'enabled') wake('ashby:reconcile');
        return;
      }
      if (result.status === 'not_found') { res.status(404).json({ ok: false, error: 'not_found' }); return; }
      // incomplete_cannot_enable / drifted_cannot_enable / invalid_status → 409.
      res.status(409).json({ ok: false, error: result.status });
    } catch {
      res.status(500).json({ ok: false, error: 'mission_control_action_error' });
    }
  }

  router.post('/mappings/:id/pause', requireRole('admin'), (req, res) => { void setStatus(req, res, 'paused'); });
  router.post('/mappings/:id/resume', requireRole('admin'), (req, res) => { void setStatus(req, res, 'enabled'); });

  // "Delete" a mapping (owner decision 2026-09-29). It ARCHIVES: the row and
  // every candidate's link to it are kept, it drops out of GET /mappings, and
  // it can never be enabled again (0109). An ENABLED mapping is refused with
  // 409 `mapping_enabled` — pause first — so live screening is never switched
  // off by one click. A repeat is idempotent (200, already_archived: true).
  // Adding the same Ashby job again through POST /mappings creates a NEW,
  // paused mapping; the archived one stays frozen with the history it ran
  // under. Viewers are already refused non-GET verbs by the global
  // viewer-read-only middleware, exactly as for /pause.
  router.post('/mappings/:id/archive', requireRole('admin'), async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!UUID_RE.test(id)) { res.status(400).json({ ok: false, error: 'invalid_mapping_id' }); return; }
    const actorId = req.authUser?.id ?? null;
    if (!actorId) { res.status(403).json({ ok: false, error: 'forbidden' }); return; }
    try {
      const result = await store().archiveMapping(id, actorId);
      if (result.status === 'ok') {
        const alreadyArchived = result.alreadyArchived === true;
        // The RPC already wrote its own audit_events row in the same
        // transaction; this is the request-level trail. Opaque id only.
        await recordAudit(req, 'resource.delete', 200, {
          metadata: { resource: 'ashby_mapping', mapping_id: id, already_archived: alreadyArchived },
        });
        res.json({ ok: true, already_archived: alreadyArchived });
        return;
      }
      if (result.status === 'not_found') { res.status(404).json({ ok: false, error: 'not_found' }); return; }
      // mapping_enabled (pause first) and any other RPC refusal → 409 with its code.
      res.status(409).json({ ok: false, error: result.status });
    } catch {
      res.status(500).json({ ok: false, error: 'mission_control_action_error' });
    }
  });

  router.post('/mappings/:id/backlog/preview', requireRole('admin'), async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!UUID_RE.test(id)) { res.status(400).json({ ok: false, error: 'invalid_mapping_id' }); return; }
    const actorId = req.authUser?.id ?? null;
    if (!actorId) { res.status(403).json({ ok: false, error: 'forbidden' }); return; }
    try {
      const preview = await backlog().preview(id, actorId);
      await recordAudit(req, 'resource.read', 200, { metadata: { resource: 'ashby_backlog_preview', mapping_id: id, count: preview.expectedCount, cap: MAX_SNAPSHOT_ITEMS } });
      res.json({ ok: true, preview });
    } catch (err) {
      const code = err instanceof Error ? err.message : 'ashby_backlog_preview_error';
      const conflict = new Set(['mapping_not_enabled', 'mapping_incomplete', 'mapping_changed', 'ashby_backlog_cap_exceeded', 'ashby_backlog_page_cap']);
      const missing = code === 'not_found';
      res.status(missing ? 404 : conflict.has(code) ? 409 : 503).json({ ok: false, error: code });
    }
  });

  router.post('/mappings/:id/backlog/confirm', requireRole('admin'), async (req: Request, res: Response) => {
    const mappingId = req.params.id;
    const runId = typeof req.body?.run_id === 'string' ? req.body.run_id : '';
    const expectedCount = req.body?.expected_count;
    if (!UUID_RE.test(mappingId) || !UUID_RE.test(runId)) { res.status(400).json({ ok: false, error: 'invalid_backlog_run' }); return; }
    if (!Number.isSafeInteger(expectedCount) || expectedCount < 0 || expectedCount > MAX_SNAPSHOT_ITEMS) { res.status(400).json({ ok: false, error: 'invalid_expected_count' }); return; }
    const actorId = req.authUser?.id ?? null;
    if (!actorId) { res.status(403).json({ ok: false, error: 'forbidden' }); return; }
    try {
      const result = await backlog().confirm(mappingId, runId, expectedCount, actorId);
      const status = result.status;
      if (status === 'ok' || status === 'already_confirmed') {
        await recordAudit(req, 'resource.update', 200, { metadata: { resource: 'ashby_backlog_import', mapping_id: mappingId, run_id: runId, count: expectedCount, status } });
        res.json({ ok: true, status, ...(result.runId ? { run_id: result.runId } : {}), ...(result.queuedCount !== undefined ? { queued_count: result.queuedCount } : {}) });
        // The confirm RPC queued `ashby.signal` jobs in SQL (no Queue.enqueue).
        if (status === 'ok') wake('queue:ashby.signal');
        return;
      }
      const codeStatus = status === 'not_found' ? 404 : status === 'expired' || status === 'count_mismatch' || status === 'mapping_changed' ? 409 : 503;
      res.status(codeStatus).json({ ok: false, error: status });
    } catch {
      res.status(503).json({ ok: false, error: 'ashby_backlog_confirm_error' });
    }
  });

  router.post('/workflows/:id/cancel', requireRole('admin'), async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!UUID_RE.test(id)) { res.status(400).json({ ok: false, error: 'invalid_workflow_id' }); return; }
    const terminalState = typeof req.body?.terminal_state === 'string' ? req.body.terminal_state : 'manual_stage_cancel';
    if (!TERMINAL_STATES.has(terminalState)) { res.status(400).json({ ok: false, error: 'invalid_terminal_state' }); return; }
    try {
      const actorId = req.authUser?.id ?? null;
      if (!actorId) { res.status(403).json({ ok: false, error: 'forbidden' }); return; }
      const result = await store().cancelApplication(id, terminalState, sanitizedReason(req.body?.reason), actorId);
      if (result.status === 'ok') {
        res.json({ ok: true, cancelled_operations: result.cancelledOperations ?? 0, cancelled_ingestion: result.cancelledIngestion ?? 0 });
        return;
      }
      if (result.status === 'already_terminal') { res.status(409).json({ ok: false, error: 'already_terminal' }); return; }
      if (result.status === 'not_found') { res.status(404).json({ ok: false, error: 'not_found' }); return; }
      res.status(409).json({ ok: false, error: result.status });
    } catch {
      res.status(500).json({ ok: false, error: 'mission_control_action_error' });
    }
  });

  // ── Health / operability (interviewer+) ───────────────────────────────────
  // Deliberately NOT on the public /api/health, which stays a liveness-only
  // {ok:true}. Booleans, bounded integers, counts and timestamps ONLY — never
  // the API key, the webhook secret, an allowlisted host, an invite token, a
  // presigned URL, or any candidate field.
  router.get('/health', requireRole('interviewer'), async (_req: Request, res: Response) => {
    try {
      const source = deps.configSource ?? process.env;
      const cfg = loadAshbyConfig(source);
      const rc = loadAshbyRuntimeConfig(source);
      const integration = describeAshbyConfig(cfg);
      const runtime = describeAshbyRuntime(cfg, rc);

      // Two INDEPENDENT liveness signals, because neither alone is truthful:
      //  - the in-process scheduler heartbeat (real tick bookkeeping, but only
      //    describes THIS machine);
      //  - the durable backlog (correct fleet-wide, on any machine).
      // Config-active is never reported as worker-live.
      const scheduler = deps.schedulerSnapshot
        ? deps.schedulerSnapshot()
        : snapshotScheduler();
      // A backlog read failure must not take the whole health surface down,
      // but it must not be silently reported as a healthy zero either.
      let backlogError = false;
      const readBacklogView = async (): Promise<BacklogView | null> => {
        try {
          return deps.backlog ? await deps.backlog() : await readBacklog(supabase as never);
        } catch {
          backlogError = true;
          return null;
        }
      };

      // Resume malware-scanner readiness. The age of the signatures is read on
      // every call, so a database that goes stale becomes visible without a
      // redeploy; the proof that the scanner works may be up to 3 hours old
      // (lib/malware-scanner.ts). Never throws.
      const [backlog, scanner] = await Promise.all([
        readBacklogView(),
        deps.scanner ? deps.scanner() : readScannerHealth(source),
      ]);

      const verdict = backlog
        ? evaluateDegradation({
          active: runtime.active, scheduler, backlog, scanner,
          // The stale threshold scales with the configured reconcile cadence.
          reconcileIntervalMs: rc.reconcileIntervalMs,
        })
        : {
            status: 'degraded' as const,
            reasons: runtime.active && !scanner.ready
              ? ['backlog_unavailable', `scanner_${scanner.reason ?? 'not_ready'}`]
              : ['backlog_unavailable'],
          };

      // Last reconciliation pass observed BY THIS PROCESS (null when this
      // process has run none — never a fleet-wide claim). Counts and sanitized
      // codes only; this is what makes the runbook's admission gates
      // executable over HTTP instead of only inside the worker.
      const reconcile = deps.reconcilePass ? deps.reconcilePass() : snapshotReconcilePass();

      res.json({
        ok: true,
        status: verdict.status,
        reasons: verdict.reasons,
        integration,
        runtime,
        scheduler,
        reconcile,
        // M045 S4: the work probe of THIS process and its gates (modes, ages, counts; no ids).
        workProbe: snapshotWorkProbe(),
        backlog,
        backlogError,
        scanner,
        thresholds: DEGRADE_THRESHOLDS,
        // No live-connectivity claim is made anywhere here: nothing in this
        // handler contacts Ashby, so asserting "provider ok" would be a lie.
        provider: 'unknown',
      });
    } catch {
      res.status(500).json({ ok: false, error: 'mission_control_read_error' });
    }
  });

  // ── Is the Ashby import delayed? (interviewer+) ───────────────────────────
  // The one question of the line on the Dashboard and Candidates pages, answered from one row instead of
  // the whole health read. One answer is shared by everybody for a minute; a failed read is never held.
  let intake: { at: number; view: Promise<ReconcileView> } | null = null;
  router.get('/intake', requireRole('interviewer'), async (_req: Request, res: Response) => {
    try {
      const source = deps.configSource ?? process.env;
      const rc = loadAshbyRuntimeConfig(source);
      if (!describeAshbyRuntime(loadAshbyConfig(source), rc).active) {
        res.json({ ok: true, delayed: false });
        return;
      }
      const at = now();
      if (!intake || at - intake.at >= INTAKE_ANSWER_MS) {
        const asked = { at, view: deps.reconcileView ? deps.reconcileView() : readReconcileView(supabase as never) };
        intake = asked;
        asked.view.catch(() => { if (intake === asked) intake = null; });
      }
      res.json({ ok: true, delayed: intakeDelayed(await intake.view, rc.reconcileIntervalMs) });
    } catch {
      res.status(500).json({ ok: false, error: 'mission_control_read_error' });
    }
  });

  // ── Mapping provisioning (admin) ──────────────────────────────────────────
  // ALWAYS creates/updates a PAUSED mapping. Enabling stays the separate
  // POST /mappings/:id/resume action, which the DB still gates on stage
  // completeness and absence of drift.
  router.post('/mappings', requireRole('admin'), async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const actorId = req.authUser?.id ?? null;
    if (!actorId) { res.status(403).json({ ok: false, error: 'forbidden' }); return; }

    const externalJobId = body.external_job_id;
    if (typeof externalJobId !== 'string' || !OPAQUE_ID_RE.test(externalJobId)) {
      res.status(400).json({ ok: false, error: 'invalid_external_job_id' }); return;
    }
    const roleId = body.role_id;
    if (typeof roleId !== 'string' || !UUID_RE.test(roleId)) {
      res.status(400).json({ ok: false, error: 'invalid_role_id' }); return;
    }
    // The database trigger is authoritative; this early check gives the admin
    // a stable, useful 400 instead of surfacing a constraint violation.
    let mappedRole: Awaited<ReturnType<MissionControlStore['roleInterviewKind']>>;
    try {
      mappedRole = await store().roleInterviewKind(roleId);
    } catch {
      res.status(400).json({ ok: false, error: 'invalid_role_id' }); return;
    }
    if (!mappedRole) { res.status(400).json({ ok: false, error: 'invalid_role_id' }); return; }
    if (mappedRole.interviewKind) { res.status(400).json({ ok: false, error: 'r1_role_not_mappable' }); return; }
    const ownerId = typeof body.owner_id === 'string' && UUID_RE.test(body.owner_id)
      ? body.owner_id
      : actorId;
    const deliveryMode = typeof body.delivery_mode === 'string' ? body.delivery_mode : 'manual';
    if (!DELIVERY_MODES.has(deliveryMode)) {
      res.status(400).json({ ok: false, error: 'invalid_delivery_mode' }); return;
    }
    // The TTL is fixed at 24h by a DB CHECK; reject an explicit disagreement
    // rather than silently overriding the caller.
    if (body.invite_ttl_hours !== undefined && body.invite_ttl_hours !== 24) {
      res.status(400).json({ ok: false, error: 'invalid_invite_ttl_hours' }); return;
    }
    const id = body.id === undefined || body.id === null
      ? null
      : (typeof body.id === 'string' && UUID_RE.test(body.id) ? body.id : false);
    if (id === false) { res.status(400).json({ ok: false, error: 'invalid_mapping_id' }); return; }

    const ai = optionalOpaqueId(body.ai_screening_stage_id);
    const ta = optionalOpaqueId(body.ta_screening_stage_id);
    const form = optionalOpaqueId(body.feedback_form_id);
    const interview = optionalOpaqueId(body.interview_id);
    const attribution = optionalOpaqueId(body.attribution_user_id);
    if (ai === false || ta === false || form === false || interview === false || attribution === false) {
      res.status(400).json({ ok: false, error: 'invalid_stage_id' }); return;
    }
    // OWNER DECISION 2026-09-29 (integrations/ashby/screening-stage.ts): the
    // bot screens in ONE Ashby stage, so the "Add mapping" form no longer asks
    // for stage ids and a NEW mapping that names none gets the Hello Christy
    // stage as both its AI and its TA stage (TA only feeds the enable-time
    // completeness gate — nothing moves a candidate into it). An explicit
    // valid id is still honoured; an invalid one has already 400'd above.
    // CREATE ONLY: on an update a missing id must keep the mapping's current
    // stage (the RPC coalesces null to it), never have this constant written
    // silently over a stage an admin chose.
    const isCreate = id === null;
    const aiStage = ai === null && isCreate ? HELLO_CHRISTY_SCREENING_STAGE_ID : ai;
    const taStage = ta === null && isCreate ? HELLO_CHRISTY_SCREENING_STAGE_ID : ta;
    // The same create-only rule for the feedback form. The scorecard writer
    // (enqueueScorecardWrite in workflow-stores.ts) refuses every write unless
    // the mapping's feedback_form_id is EXACTLY the verified Hello Christy
    // form, so a dialog-created mapping without it would screen candidates
    // and never write one scorecard back to Ashby. Only a VERIFIED binding is
    // ever defaulted in; an explicit valid id is honoured. On UPDATE nothing
    // is defaulted: the value is passed as given — and note the RPC does NOT
    // coalesce this column as it does the stage ids, so an update that omits
    // it clears the stored form.
    const formDefault = HELLO_CHRISTY_SCORECARD_BINDING.verified
      ? HELLO_CHRISTY_SCORECARD_BINDING.formDefinitionId ?? null
      : null;
    const feedbackForm = form === null && isCreate ? formDefault : form;
    const rawLabel = body.label;
    if (rawLabel !== undefined && rawLabel !== null
        && (typeof rawLabel !== 'string' || rawLabel.length > MAX_LABEL_LEN)) {
      res.status(400).json({ ok: false, error: 'invalid_label' }); return;
    }

    try {
      const result = await store().upsertMapping({
        id,
        externalJobId,
        roleId,
        ownerId,
        deliveryMode: deliveryMode as 'email' | 'manual' | 'both',
        aiScreeningStageId: aiStage,
        taScreeningStageId: taStage,
        feedbackFormId: feedbackForm,
        interviewId: interview,
        attributionUserId: attribution,
        label: typeof rawLabel === 'string' ? rawLabel : null,
        actorId,
      });
      if (result.status === 'ok' || result.status === 'created' || result.status === 'updated') {
        await recordAudit(req, 'resource.create', 200, {
          metadata: { resource: 'ashby_mapping', status: 'paused' },
        });
        res.status(201).json({ ok: true, id: result.id, status: 'paused' });
        // An existing mapping repointed or its stage changed: let the
        // reconcile re-read it now (a new mapping is created paused).
        if (id !== null) wake('ashby:reconcile');
        return;
      }
      // Every refusal is a 409 with its code — notably `conflict` (a create
      // for a job that already has a LIVE mapping; the store maps the unique
      // violation) and `archived` (an update addressed to a deleted mapping).
      res.status(409).json({ ok: false, error: result.status });
    } catch {
      res.status(500).json({ ok: false, error: 'mission_control_action_error' });
    }
  });

  // ── AI Interview mapping (admin; 0152) ────────────────────────────────────
  // The "AI Interview" side of Ashby Live Jobs: a mapping with NO role and NO stages, live at
  // once, that only lets candidates of the job book the R1 interview (the public booking page
  // accepts any live enabled mapping of the job). It never starts screening: the database refuses
  // screening work on it and the screening resolvers treat it as no mapping. The screening
  // POST /mappings above is unchanged.
  //
  // The SERVER checks the job: it must be in the Ashby job directory (the same cached `job.list`
  // walk as GET /jobs, so a confidential job, which the directory withholds, is unknown) with
  // status `Open`. Refusals (409 unless noted): 400 invalid_external_job_id / invalid_label,
  // 503 integration_disabled, 502 probe_unavailable, job_unknown, job_not_open, already_mapped
  // (a live mapping of either kind). Created: 201 { ok, id, status: 'enabled', kind }.
  router.post('/mappings/interview', requireRole('admin'), async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const actorId = req.authUser?.id ?? null;
    if (!actorId) { res.status(403).json({ ok: false, error: 'forbidden' }); return; }
    const externalJobId = body.external_job_id;
    if (typeof externalJobId !== 'string' || !OPAQUE_ID_RE.test(externalJobId)) {
      res.status(400).json({ ok: false, error: 'invalid_external_job_id' }); return;
    }
    const rawLabel = body.label;
    if (rawLabel !== undefined && rawLabel !== null
        && (typeof rawLabel !== 'string' || rawLabel.length > MAX_LABEL_LEN)) {
      res.status(400).json({ ok: false, error: 'invalid_label' }); return;
    }
    const s = store();
    if (!s.createInterviewMapping) { res.status(503).json({ ok: false, error: 'integration_disabled' }); return; }
    const reader = resolveJobListReader();
    if (!reader) { res.status(503).json({ ok: false, error: 'integration_disabled' }); return; }
    let job: ProbeJobDirectory['jobs'][number] | undefined;
    try {
      const directory = await readJobDirectory(reader);
      job = directory.jobs.find((j) => j.id === externalJobId);
    } catch {
      res.status(502).json({ ok: false, error: 'probe_unavailable' }); return;
    }
    if (!job) { res.status(409).json({ ok: false, error: 'job_unknown' }); return; }
    if (job.status !== 'Open') { res.status(409).json({ ok: false, error: 'job_not_open' }); return; }
    try {
      const result = await s.createInterviewMapping({
        externalJobId,
        label: typeof rawLabel === 'string' && rawLabel.trim() !== '' ? rawLabel : null,
        ownerId: actorId,
        actorId,
      });
      if (result.status === 'ok') {
        await recordAudit(req, 'resource.create', 200, {
          metadata: { resource: 'ashby_mapping', status: 'enabled', kind: 'r1_interview' },
        });
        res.status(201).json({ ok: true, id: result.id, status: 'enabled', kind: 'r1_interview' });
        return;
      }
      res.status(409).json({ ok: false, error: result.status });
    } catch {
      res.status(500).json({ ok: false, error: 'mission_control_action_error' });
    }
  });

  // ── Read-only Ashby job directory (admin) ─────────────────────────────────
  // The source of the "Add mapping" picker: live jobs by NAME, so an admin
  // never pastes an opaque job id. One allowlisted READ (`job.list`), paged
  // and bounded — pages, items and a ~20 s overall deadline — returning
  // id/title/status/openedAt per job. Confidential jobs are withheld FAIL-
  // CLOSED (only an explicit `confidential: false` is listed) and counted in
  // `withheld` (see probeJobDirectory). It writes nothing — the admin still
  // creates the mapping through POST /mappings. `truncated` means a bound
  // stopped the walk and the list is partial, not that the read failed. The
  // walk is shared and briefly cached per router (see readJobDirectory).
  //
  // Registered ahead of the `/jobs/:externalJobId/...` probes. Order is not
  // what keeps them apart — Express matches `/jobs` exactly and every
  // job-scoped probe path has two further segments — but reading the literal
  // path first makes that plain.
  router.get('/jobs', requireRole('admin'), async (req: Request, res: Response) => {
    const reader = resolveJobListReader();
    if (!reader) {
      // Runtime gates closed → no client is constructed and no call is made.
      res.status(503).json({ ok: false, error: 'integration_disabled' }); return;
    }
    try {
      const result = await readJobDirectory(reader);
      // COUNTS only. A job id is tenant configuration and a job title can
      // itself be sensitive; neither belongs in an audit row or a log.
      await recordAudit(req, 'resource.read', 200, {
        metadata: { resource: 'ashby_jobs', count: result.jobs.length, truncated: result.truncated, withheld: result.withheld },
      });
      res.json({ ok: true, jobs: result.jobs, truncated: result.truncated, withheld: result.withheld });
    } catch {
      // A tenant 401/403 (e.g. a key without `jobsRead`), an unparseable
      // body, or a deadline hit before any page arrived is a sanitized
      // capability failure. Never echo the provider body.
      res.status(502).json({ ok: false, error: 'probe_unavailable' });
    }
  });

  // ── Read-only tenant stage probe (admin) ──────────────────────────────────
  // Discovery only: performs exactly one allowlisted READ operation
  // (jobInterviewPlan.info) and returns sanitized stage ids + bounded titles,
  // plus each stage's type, plan order and group id (M031).
  // It NEVER writes a mapping — an admin applies the ids through POST /mappings.
  router.get('/jobs/:externalJobId/stages', requireRole('admin'), async (req: Request, res: Response) => {
    const jobId = req.params.externalJobId;
    if (typeof jobId !== 'string' || !OPAQUE_ID_RE.test(jobId)) {
      res.status(400).json({ ok: false, error: 'invalid_external_job_id' }); return;
    }
    const reader = resolveProbeReader();
    if (!reader) {
      // Runtime gates closed → no client is constructed and no call is made.
      res.status(503).json({ ok: false, error: 'integration_disabled' }); return;
    }
    try {
      const result = await probeJobStages(jobId, reader);
      await recordAudit(req, 'resource.read', 200, {
        metadata: { resource: 'ashby_job_stages', count: result.stages.length },
      });
      res.json({ ok: true, stages: result.stages, empty: result.empty });
    } catch {
      // A tenant 401/403/404 is reported as a sanitized capability failure and
      // enables nothing. Never echo the provider body.
      res.status(502).json({ ok: false, error: 'probe_unavailable' });
    }
  });

  // ── Read-only Ashby access check (admin) — M031 S1 ────────────────────────
  // Which Ashby permissions does HIKU's key hold for the business-impact
  // page? Reads only, bounded by one deadline (integrations/ashby/
  // access-check.ts): each enabled job's plan (Jobs read), those plans' stage
  // lists (Interviews read), the newest imported application and its history,
  // and one hired and one archived application's history matched against the
  // job plan (Candidates read). Answers permission states, coarse codes,
  // counts and stage types — never an id, a name or a title. Writes nothing in
  // Ashby or in HIKU's data; the one audit row carries counts only.
  router.get('/access-check', requireRole('admin'), async (req: Request, res: Response) => {
    const reader = resolveAccessCheckReader();
    if (!reader) {
      // Runtime gates closed → no client is constructed, no table or provider read.
      res.status(503).json({ ok: false, error: 'integration_disabled' }); return;
    }
    try {
      const result = await sharedAccessCheck(reader);
      const states = Object.values(result.permissions).map((p) => p.state);
      const permissionCount = (state: string): number => states.filter((s) => s === state).length;
      await recordAudit(req, 'resource.read', 200, {
        metadata: {
          resource: 'ashby_access_check',
          permissions_ok: permissionCount('ok'),
          permissions_missing: permissionCount('missing_permission'),
          permissions_error: permissionCount('error'),
          permissions_not_tried: permissionCount('not_tried'),
          jobs_checked: result.mappings.jobsChecked,
          provider_calls: Object.values(result.operations).reduce((n, o) => n + o.calls, 0),
          deadline_hit: result.deadlineHit,
        },
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof Error && err.message === ACCESS_TARGETS_UNREADABLE) {
        res.status(500).json({ ok: false, error: 'mission_control_read_error' }); return;
      }
      // Never echo why: the check itself could not run.
      res.status(502).json({ ok: false, error: 'probe_unavailable' });
    }
  });

  // ── Ashby stage catalogue (admin) — M031 S2 ───────────────────────────────
  // What each Ashby stage counts as on the business-impact page: christy,
  // r1..r5, reference, offer, hired, archived or other (integrations/ashby/
  // stage-catalog.ts). Stage titles, types, plan order and labels only: no
  // candidate data. The table stores who set a label as `admin` or `default`;
  // the admin themself is in the audit row.

  // GET: the stages of the enabled mappings' plans, in plan order, and after
  // them the stages Ashby removed from those plans (`inPlan: false`). HIKU's
  // table only, no Ashby call. `unreadMappings` counts the live mappings whose
  // plan has not been read yet (press Refresh).
  router.get('/stage-catalog', requireRole('admin'), async (req: Request, res: Response) => {
    try {
      const listing = await stageCatalog().listForEnabledPlans();
      const stages = listing.stages.map(stageRow);
      await recordAudit(req, 'resource.list', 200, {
        metadata: { resource: 'ashby_stage_catalog', count: stages.length, unread_mappings: listing.unreadMappings, truncated: listing.truncated },
      });
      res.json({
        ok: true,
        stages,
        enabledMappings: listing.enabledMappings,
        unreadMappings: listing.unreadMappings,
        truncated: listing.truncated,
      });
    } catch {
      res.status(500).json({ ok: false, error: 'mission_control_read_error' });
    }
  });

  // POST refresh: read jobInterviewPlan.info for each enabled mapping's job
  // (Jobs read, at most 5, one ~20 s deadline) and upsert every stage through
  // refresh_ashby_stage_catalog, which never deletes, never touches an admin
  // label and recomputes every other label from the plan as it stands.
  // Idempotent. A provider failure is counted by code and never fails the
  // request. The catalogue write and its audit row (counts only) are one
  // transaction in refresh_ashby_stage_catalog; the request-level trail after
  // it is extra and never fails a refresh that was written.
  router.post('/stage-catalog/refresh', requireRole('admin'), async (req: Request, res: Response) => {
    const actorId = req.authUser?.id ?? null;
    if (!actorId) { res.status(403).json({ ok: false, error: 'forbidden' }); return; }
    const reader = resolveStageCatalogReader();
    if (!reader) {
      // Runtime gates closed → no client is constructed, no table or provider read.
      res.status(503).json({ ok: false, error: 'integration_disabled' }); return;
    }
    let refresh: StageCatalogRefreshResult;
    try {
      refresh = await sharedStageRefresh(reader, actorId);
    } catch (err) {
      if (err instanceof Error && err.message === STAGE_TARGETS_UNREADABLE) {
        res.status(500).json({ ok: false, error: 'mission_control_read_error' }); return;
      }
      // The catalogue write (with its audit row) failed and rolled back. Never echo why.
      res.status(500).json({ ok: false, error: 'mission_control_action_error' }); return;
    }
    await recordStageCatalogTrail(req, {
      resource: 'ashby_stage_catalog_refresh',
      mappings_enabled: refresh.mappings.enabled,
      jobs_attempted: refresh.jobs.attempted,
      jobs_read: refresh.jobs.read,
      jobs_failed: refresh.jobs.failed,
      jobs_not_tried: refresh.jobs.notTried,
      stages_seen: refresh.stages.seen,
      inserted: refresh.stages.inserted,
      updated: refresh.stages.updated,
      defaulted: refresh.stages.defaulted,
      redefaulted: refresh.stages.redefaulted,
      left_plan: refresh.stages.leftPlan,
      deadline_hit: refresh.deadlineHit,
    });
    res.json({ ok: true, refresh });
  });

  // PATCH: label one stage. `milestone` is one of STAGE_MILESTONES (source
  // `admin`), or null to clear the admin's label: the stage returns to its
  // default, if it has one (source `default`), which is what the next refresh
  // would leave anyway. To say a stage is not a milestone, label it `other`.
  // The label and its audit row (stage, label before and after) are one
  // transaction in set_ashby_stage_milestone, so a label is never saved
  // unaudited; the request-level trail after it never fails a saved label.
  router.patch('/stage-catalog/:stageId', requireRole('admin'), async (req: Request, res: Response) => {
    const actorId = req.authUser?.id ?? null;
    if (!actorId) { res.status(403).json({ ok: false, error: 'forbidden' }); return; }
    const stageId = req.params.stageId;
    if (typeof stageId !== 'string' || !OPAQUE_ID_RE.test(stageId)) {
      res.status(400).json({ ok: false, error: 'invalid_stage_id' }); return;
    }
    const body = req.body as unknown;
    const isObject = body !== null && typeof body === 'object' && !Array.isArray(body);
    const keys = isObject ? Object.keys(body as Record<string, unknown>) : [];
    const requested = isObject ? (body as Record<string, unknown>).milestone : undefined;
    if (keys.length !== 1 || keys[0] !== 'milestone' || (requested !== null && !isStageMilestone(requested))) {
      res.status(400).json({ ok: false, error: 'invalid_milestone' }); return;
    }
    try {
      const store = stageCatalog();
      const current = await store.readStage(stageId);
      if (!current) { res.status(404).json({ ok: false, error: 'not_found' }); return; }
      let milestone = requested;
      let source: 'admin' | 'default' | null = 'admin';
      if (milestone === null) {
        const targets = await store.readTargets();
        milestone = defaultMilestone(
          { id: current.stageId, type: current.stageType, title: current.title },
          new Set(targets.christyStageIds),
        );
        source = milestone === null ? null : 'default';
      }
      const result = await store.setMilestone(stageId, milestone, source, actorId);
      if (!result) { res.status(404).json({ ok: false, error: 'not_found' }); return; }
      // The actor is the audit rows' own; the table never holds it.
      await recordStageCatalogTrail(req, {
        resource: 'ashby_stage_catalog',
        stage_id: stageId,
        milestone_from: result.from,
        milestone_to: result.stage.milestone,
        milestone_source: result.stage.milestoneSource,
      });
      res.json({ ok: true, stage: stageRow(result.stage) });
    } catch {
      // The label (with its audit row) was not written. Never echo why.
      res.status(500).json({ ok: false, error: 'mission_control_action_error' });
    }
  });

  // ── Ashby progress worker (admin) — M031 S3 ───────────────────────────────
  // The `ashby-progress` loop re-reads each imported application's status and
  // stage history (integrations/ashby/progress-worker.ts). These routes read
  // and write HIKU's own tables only, through the 0139 functions, and never
  // call Ashby: the worker makes every read. Counts and codes only: no link,
  // application, candidate or run id, no name.

  // GET status: the switch, coverage (links checked of links), counts by
  // Ashby status and by error code, stale rows, the open backfill, the last
  // pass and the recent runs.
  router.get('/progress/status', requireRole('admin'), async (req: Request, res: Response) => {
    try {
      const worker = progressWorker();
      const overview = await progressStore().overview(new Date(now()).toISOString(), PROGRESS_STALE_AFTER_SECONDS);
      await recordAudit(req, 'resource.read', 200, {
        metadata: {
          resource: 'ashby_progress_status',
          links: overview.links,
          checked: overview.checked,
          stale: overview.stale,
          worker_enabled: worker.enabled,
        },
      });
      res.json({ ok: true, worker: progressWorkerRow(worker), ...progressOverviewBody(overview) });
    } catch {
      res.status(500).json({ ok: false, error: 'mission_control_read_error' });
    }
  });

  // POST backfill: `{ dryRun: true }` answers counts only (the links, how many
  // were already read, how many a backfill reads, the expected Ashby calls and
  // minutes at the worker's pace) and changes nothing. `{ dryRun: false }`
  // marks every link due now, newest first, for the worker, and opens one
  // backfill run: start_ashby_progress_backfill writes that and its audit row
  // (counts only, under the admin) in one transaction. Idempotent: while a
  // backfill is open a second call answers `already_running` and changes
  // nothing. With the worker off (ASHBY_PROGRESS_ENABLED not 'true', or the
  // Ashby runtime off) it marks nothing and answers `worker_disabled`, so a
  // backfill never waits on a worker that will not come. No Ashby call here.
  router.post('/progress/backfill', requireRole('admin'), async (req: Request, res: Response) => {
    const actorId = req.authUser?.id ?? null;
    if (!actorId) { res.status(403).json({ ok: false, error: 'forbidden' }); return; }
    const body = req.body as unknown;
    const isObject = body !== null && typeof body === 'object' && !Array.isArray(body);
    const keys = isObject ? Object.keys(body as Record<string, unknown>) : [];
    const dryRun = isObject ? (body as Record<string, unknown>).dryRun : undefined;
    if (keys.length !== 1 || keys[0] !== 'dryRun' || typeof dryRun !== 'boolean') {
      res.status(400).json({ ok: false, error: 'invalid_backfill_request' }); return;
    }
    const worker = progressWorker();
    const store = progressStore();
    let overview: ProgressOverview;
    try {
      overview = await store.overview(new Date(now()).toISOString(), PROGRESS_STALE_AFTER_SECONDS);
    } catch {
      res.status(500).json({ ok: false, error: 'mission_control_read_error' }); return;
    }
    const plan = backfillPlan(overview, worker.config);

    if (dryRun) {
      try {
        await recordAudit(req, 'resource.read', 200, {
          metadata: {
            resource: 'ashby_progress_backfill_preview',
            links: plan.links,
            already_checked: plan.alreadyChecked,
            to_check: plan.toCheck,
            expected_calls: plan.expectedCalls,
            worker_enabled: worker.enabled && worker.runtimeActive,
          },
        });
      } catch {
        res.status(500).json({ ok: false, error: 'mission_control_read_error' }); return;
      }
      res.json({ ok: true, dryRun: true, worker: progressWorkerRow(worker), ...plan, openBackfill: overview.openBackfill });
      return;
    }

    if (!worker.enabled || !worker.runtimeActive) {
      // Nothing is marked: the backfill is the worker's, and the worker is off.
      await recordProgressTrail(req, { resource: 'ashby_progress_backfill', state: 'worker_disabled', links: plan.links });
      res.json({
        ok: true, dryRun: false, state: 'worker_disabled', worker: progressWorkerRow(worker), ...plan,
        startedAt: null, seeded: 0, marked: 0, remaining: plan.toCheck,
      });
      return;
    }

    let start: Awaited<ReturnType<ProgressStore['startBackfill']>>;
    let after: ProgressOverview;
    try {
      start = await store.startBackfill(actorId, new Date(now()).toISOString());
      after = await store.overview(new Date(now()).toISOString(), PROGRESS_STALE_AFTER_SECONDS);
    } catch {
      // The backfill (with its audit row) was not opened, or its counts could not be read. Never echo why.
      res.status(500).json({ ok: false, error: 'mission_control_action_error' }); return;
    }
    await recordProgressTrail(req, {
      resource: 'ashby_progress_backfill', state: start.state, links: start.links, seeded: start.seeded, marked: start.marked,
    });
    const remaining = after.openBackfill?.remaining ?? 0;
    res.json({
      ok: true,
      dryRun: false,
      state: start.state,
      worker: progressWorkerRow(worker),
      ...plan,
      ...estimateBackfill(remaining, worker.config, Math.min(after.gone, remaining)),
      startedAt: start.startedAt,
      seeded: start.seeded,
      marked: start.marked,
      remaining,
    });
    // Rows were marked due now: the progress loop starts reading them.
    if (start.marked > 0 || start.seeded > 0) wake('ashby:progress');
  });

  // ── Thin-call scorecard backfill (admin, request 2A) ──────────────────────
  // Owner decision (2026-12-15): "push the scorecard in ashby for the
  // previously missed ones". 0204 lists the links whose newest assessment is a
  // thin call with a verdict and that never had a card; each one runs, one at
  // a time, through `enqueueScorecardWrite`, the live path's seam: the same
  // build, the same thin line, the same refusals and the same marker. Body,
  // exactly: `{ dryRun: boolean, scope: 'enabled' | 'all', limit?: 1..200 }`.
  // `scope: 'all'` also takes paused (never archived) screening mappings;
  // `limit` takes the first rows in 0204's order (paused first, oldest first),
  // which is how the runbook's canary of one is written. A dry run runs every
  // check and enqueues nothing (`would_enqueue`, or the refusal the real run
  // would make, such as `session_mismatch`). Repeat-safe: a link with
  // any card is never listed again. Answers and audit rows carry counts only.
  // No stage move, ever. The switch off answers 409 and lists nothing.
  router.post('/scorecards/thin-backfill', requireRole('admin'), async (req: Request, res: Response) => {
    const actorId = req.authUser?.id ?? null;
    if (!actorId) { res.status(403).json({ ok: false, error: 'forbidden' }); return; }
    const body = thinBackfillBody(req.body as unknown);
    if (!body) { res.status(400).json({ ok: false, error: 'invalid_thin_backfill_request' }); return; }
    if (!thinScorecardsEnabled()) { res.status(409).json({ ok: false, error: 'thin_scorecards_off' }); return; }

    let rows: ThinBackfillRow[];
    try {
      // One more than may run, so "too many" is visible.
      rows = await thinBackfill.readRows(body.scope === 'all', THIN_BACKFILL_MAX_ROWS + 1);
    } catch {
      // Never echo why (before 0204 is applied PostgREST names the function).
      res.status(500).json({ ok: false, error: 'mission_control_read_error' }); return;
    }
    if (rows.length > THIN_BACKFILL_MAX_ROWS) {
      res.status(409).json({ ok: false, error: 'too_many', max: THIN_BACKFILL_MAX_ROWS }); return;
    }
    const selected = body.limit === null ? rows : rows.slice(0, body.limit);
    const listed = countThinBackfillRows(rows);
    const processed = countThinBackfillRows(selected);
    const trail = {
      resource: 'ashby_thin_scorecard_backfill',
      dry_run: body.dryRun,
      scope: body.scope,
      limit: body.limit,
      ...thinCountsAudit('listed_', listed),
      ...thinCountsAudit('processed_', processed),
    };
    try {
      // Fail closed: no audit row, nothing enqueued (and no dry run either).
      await recordAudit(req, body.dryRun ? 'resource.read' : 'resource.update', 200, {
        metadata: { ...trail, phase: 'start' },
        failClosed: true,
      });
    } catch {
      res.status(500).json({ ok: false, error: body.dryRun ? 'mission_control_read_error' : 'mission_control_action_error' }); return;
    }
    const results = await runThinBackfill(selected, thinBackfill.enqueueFor(actorId), {
      dryRun: body.dryRun,
      allowPausedMapping: body.scope === 'all',
    });
    if (!body.dryRun) {
      // The enqueues are audited in their own transactions (0134 audit_events
      // row per operation); this trail is best-effort.
      await recordProgressTrail(req, { ...trail, phase: 'done', results: { ...results } });
    }
    res.json({ ok: true, dryRun: body.dryRun, scope: body.scope, limit: body.limit, listed, processed, results: { ...results } });
  });

  // ── New-application Christy tag backfill and hold release (admin, 0212) ──
  // Owner decisions (2026-12-16): "Keep tags and clear the old one ...
  // backfill it up for the exiting candidates", then for the people held as
  // duplicates: "Clear tag and call them ... The 2 archived people are not
  // called." Two halves, one request, counted apart:
  //   tags  — 0212 lists, one row per person, the newest application waiting
  //           on its own result that supersedes the person's older result; each
  //           runs, one at a time, through `enqueueNewApplicationTag`, the live
  //           path's seam (the same RPC, refusals and `<link>:new_application`
  //           key). `scope: 'all'` also takes paused, unarchived mappings.
  //   holds — 0212 lists every current duplicate hold with the reason it stays
  //           (same_job_duplicate, application_closed, job_not_live,
  //           not_active_in_hello_christy) or none; each releasable one is
  //           released, one at a time, through 0114's
  //           `release_phone_identity_hold` under the admin's id (release row,
  //           audit, the prerequisite evaluator re-run on the same engagement:
  //           no second cycle, consent and number checks still apply). With
  //           PHONE_SCREENING_ENABLED off nothing is released. A same-job hold is
  //           never released; scope does not widen the holds (a live job only).
  // Body, exactly: `{ dryRun: boolean, scope: 'enabled' | 'all', limit?: 1..200 }`;
  // `limit` takes the first rows of EACH half (the canary: one of each). A dry
  // run enqueues and releases nothing. Repeat-safe. Answers and audit rows
  // carry counts only. Scorecards are untouched. Either tag switch off
  // (ASHBY_RECOMMENDATION_TAGS_ENABLED, ASHBY_TAG_CLEAR_ON_NEW_APPLICATION)
  // answers 409 and lists nothing.
  router.post('/tags/new-application-backfill', requireRole('admin'), async (req: Request, res: Response) => {
    const actorId = req.authUser?.id ?? null;
    if (!actorId) { res.status(403).json({ ok: false, error: 'forbidden' }); return; }
    const body = thinBackfillBody(req.body as unknown);
    if (!body) { res.status(400).json({ ok: false, error: 'invalid_new_application_backfill_request' }); return; }
    if (!recommendationTagsEnabled()) { res.status(409).json({ ok: false, error: 'recommendation_tags_off' }); return; }
    if (!tagClearOnNewApplicationEnabled()) { res.status(409).json({ ok: false, error: 'tag_clear_off' }); return; }

    let rows: NewApplicationBackfillRow[];
    let holds: HoldReleaseRow[];
    try {
      // One more than may run, so "too many" is visible.
      rows = await newApplicationBackfill.readRows(body.scope === 'all', NEW_APPLICATION_BACKFILL_MAX_ROWS + 1);
      holds = await newApplicationBackfill.readHoldRows(NEW_APPLICATION_BACKFILL_MAX_ROWS + 1);
    } catch {
      // Never echo why (before 0212 is applied PostgREST names the function).
      res.status(500).json({ ok: false, error: 'mission_control_read_error' }); return;
    }
    if (rows.length > NEW_APPLICATION_BACKFILL_MAX_ROWS || holds.length > NEW_APPLICATION_BACKFILL_MAX_ROWS) {
      res.status(409).json({ ok: false, error: 'too_many', max: NEW_APPLICATION_BACKFILL_MAX_ROWS }); return;
    }
    const selected = body.limit === null ? rows : rows.slice(0, body.limit);
    const releasable = holds.filter((h) => h.skipReason === null);
    const toRelease = body.limit === null ? releasable : releasable.slice(0, body.limit);
    const listed = countNewApplicationBackfillRows(rows);
    const processed = countNewApplicationBackfillRows(selected);
    const holdsListed = countHoldReleaseRows(holds);
    const trail = {
      resource: 'ashby_new_application_tag_backfill',
      dry_run: body.dryRun,
      scope: body.scope,
      limit: body.limit,
      ...newApplicationCountsAudit('listed_', listed),
      ...newApplicationCountsAudit('processed_', processed),
      ...holdCountsAudit('listed_', holdsListed),
      processed_releases: toRelease.length,
    };
    try {
      // Fail closed: no audit row, nothing enqueued or released (and no dry run either).
      await recordAudit(req, body.dryRun ? 'resource.read' : 'resource.update', 200, {
        metadata: { ...trail, phase: 'start' },
        failClosed: true,
      });
    } catch {
      res.status(500).json({ ok: false, error: body.dryRun ? 'mission_control_read_error' : 'mission_control_action_error' }); return;
    }
    const results = await runNewApplicationBackfill(selected, newApplicationBackfill.enqueueFor(actorId), {
      dryRun: body.dryRun,
      allowPausedMapping: body.scope === 'all',
    });
    const released = await runHoldRelease(toRelease, newApplicationBackfill.releaseFor(actorId), {
      dryRun: body.dryRun,
      phoneScreeningOn: process.env.PHONE_SCREENING_ENABLED === 'true',
    });
    const tagEnqueued = body.dryRun ? (results.would_enqueue ?? 0) : (results.inserted ?? 0);
    const holdsReleased = body.dryRun ? (released.results.would_release ?? 0) : (released.results.released ?? 0);
    const skipped: Record<string, number> = {};
    for (const [k, v] of Object.entries(results)) {
      if (k !== 'would_enqueue' && k !== 'inserted') skipped[`tag_${k}`] = v;
    }
    for (const [k, v] of Object.entries(holdsListed.skipped)) {
      if (v > 0) skipped[`hold_${k}`] = v;
    }
    for (const [k, v] of Object.entries(released.results)) {
      if (k !== 'would_release' && k !== 'released') skipped[`hold_${k}`] = v;
    }
    const summary = { tag_enqueued: tagEnqueued, holds_released: holdsReleased, skipped };
    if (!body.dryRun) {
      // Each enqueue and each release is audited in its own transaction
      // (enqueue_ashby_operation, release_phone_identity_hold); this trail is
      // best-effort.
      await recordProgressTrail(req, {
        ...trail, phase: 'done', results: { ...results },
        hold_results: { ...released.results }, after_release: { ...released.afterRelease }, summary,
      });
    }
    res.json({
      ok: true, dryRun: body.dryRun, scope: body.scope, limit: body.limit,
      tags: { listed, processed, results: { ...results } },
      holds: {
        listed: holdsListed, processed: toRelease.length,
        results: { ...released.results }, afterRelease: { ...released.afterRelease },
      },
      summary,
    });
  });

  // ── Read-only feedback-form schema discovery (admin) ──────────────────────
  // The Ashby UI hides the internal form/section/field ids that a scorecard
  // binding would need, so HR cannot even review what a form is made of. This
  // performs the SAME single allowlisted READ as the stage probe
  // (jobInterviewPlan.info) and returns sanitized SCHEMA only.
  //
  // `applicationFeedback.list` is NOT called here and no feedback CONTENT is
  // read: no answer, score, comment, or interviewer note. Nothing is persisted
  // and no binding is created — an admin copies the ids by hand into the
  // approved configuration process. Write-back stays fail-closed either way.
  router.get('/jobs/:externalJobId/feedback-form', requireRole('admin'), async (req: Request, res: Response) => {
    const jobId = req.params.externalJobId;
    if (typeof jobId !== 'string' || !OPAQUE_ID_RE.test(jobId)) {
      res.status(400).json({ ok: false, error: 'invalid_external_job_id' }); return;
    }
    const reader = resolveProbeReader();
    if (!reader) {
      // Runtime gates closed → no client is constructed and no call is made.
      res.status(503).json({ ok: false, error: 'integration_disabled' }); return;
    }
    try {
      const result = await probeJobFeedbackForms(jobId, reader);
      // Audit carries bounded COUNTS only. A form/field id is tenant
      // configuration; putting one in an audit row or a log would spread it
      // beyond the one authenticated response that asked for it.
      await recordAudit(req, 'resource.read', 200, {
        metadata: {
          resource: 'ashby_job_feedback_forms',
          count: result.forms.length,
          field_count: result.forms.reduce((n, f) => n + f.fieldCount, 0),
          truncated: result.truncated,
        },
      });
      res.json({ ok: true, forms: result.forms, empty: result.empty, truncated: result.truncated });
    } catch {
      // A tenant 401/403/404 or an unparseable body is a sanitized capability
      // failure. Never echo the provider body.
      res.status(502).json({ ok: false, error: 'probe_unavailable' });
    }
  });

  // ── Read-only scorecard binding preview (admin) — issue #275 ──────────────
  // v2 metrics bind to the tenant form BY NAME at write time (see
  // integrations/ashby/scorecard-autobind.ts). This shows a recruiter what
  // that binding WOULD do for one mapping's role — which metrics have a Score
  // field titled exactly like them, which do not and why, and whether the four
  // fixed fields are still where the verified binding expects them — BEFORE a
  // candidate is scored. It also lists the Overall Recommendation field's
  // option values and labels (M029, `preview.overallOptions`), so an admin can
  // confirm from HIKU what "1".."4" say on the live form; value and label
  // only, never persisted. One allowlisted READ (feedbackFormDefinition.info) of
  // the verified form, plus two server-side table reads. Nothing is written,
  // persisted, bound, or submitted; no feedback content is read.
  router.get('/mappings/:id/scorecard-binding', requireRole('admin'), async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!UUID_RE.test(id)) { res.status(400).json({ ok: false, error: 'invalid_mapping_id' }); return; }
    const reader = resolveFormDefinitionReader();
    if (!reader) {
      // Runtime gates closed → no client is constructed and no call is made.
      res.status(503).json({ ok: false, error: 'integration_disabled' }); return;
    }
    const formDefinitionId = HELLO_CHRISTY_SCORECARD_BINDING.formDefinitionId;
    if (!HELLO_CHRISTY_SCORECARD_BINDING.verified || !formDefinitionId) {
      res.status(409).json({ ok: false, error: 'binding_unverified' }); return;
    }

    let roleId: string | null;
    let mappingFormBound: boolean;
    let metrics: MetricToBind[] | null;
    try {
      const mapping = await scorecardPreview.readMapping(id);
      if (mapping === undefined) { res.status(404).json({ ok: false, error: 'mapping_not_found' }); return; }
      roleId = mapping.roleId;
      // The scorecard writer refuses every write for a mapping whose
      // feedback_form_id is not exactly the verified form (see
      // enqueueScorecardWrite). A preview that said "ready" for such a
      // mapping would be a promise the writer never keeps, so say it here.
      mappingFormBound = mapping.feedbackFormId === formDefinitionId;
      metrics = roleId ? await scorecardPreview.loadMetrics(roleId) : null;
    } catch {
      res.status(500).json({ ok: false, error: 'mission_control_read_error' }); return;
    }

    try {
      const form = await probeFeedbackFormDefinition(formDefinitionId, reader);
      if (!form) { res.status(502).json({ ok: false, error: 'probe_unavailable' }); return; }
      // No active v2 scorecard → the worker takes the v1 legacy path, which
      // uses the static binding and needs no name matching. Say so rather than
      // rendering an empty metric table as "nothing to bind".
      // A v2 write also carries the derived "Role fit" dimension (#282 signal
      // on the form's kept v1 field), so the preview shows that row as well.
      const preview = previewScorecardBinding(HELLO_CHRISTY_SCORECARD_BINDING, form, metrics ? withRoleFit(metrics) : []);
      const scoringPath: 'v2_autobind' | 'v1_legacy' | 'no_role' = !roleId ? 'no_role' : metrics ? 'v2_autobind' : 'v1_legacy';
      // Audit carries bounded COUNTS only — a field path or metric name is
      // tenant configuration and stays inside the one authenticated response.
      await recordAudit(req, 'resource.read', 200, {
        metadata: {
          resource: 'ashby_scorecard_binding_preview',
          scoring_path: scoringPath,
          metric_count: preview.metrics.length,
          bound_count: preview.metrics.filter((m) => m.status === 'bound').length,
          ready: preview.ready,
          mapping_form_bound: mappingFormBound,
        },
      });
      res.json({ ok: true, scoringPath, mappingFormBound, preview });
    } catch {
      // A tenant 401/403/404 or an unparseable body is a sanitized capability
      // failure. Never echo the provider body.
      res.status(502).json({ ok: false, error: 'probe_unavailable' });
    }
  });

  // ── Manual invite delivery / reissue (admin) ──────────────────────────────
  // The delivery half of the manual channel. Minting an invite only produces a
  // SHA-256 digest, so without this endpoint the candidate could never be
  // contacted and the delivery operation would report success for work that
  // never happened. The operation worker therefore parks manual deliveries as
  // `awaiting_manual_delivery`; this route is what genuinely completes them.
  //
  // TOKEN HANDLING: the plaintext is minted here, hashed, and the DIGEST alone
  // is sent to the RPC. The plaintext is returned exactly once in this HTTPS
  // response and is never logged, audited, persisted, put in a URL query, or
  // sent to Ashby. The candidate link carries it in the URL FRAGMENT, which
  // browsers do not send to servers and which CandidateJoinPage strips
  // immediately into memory.
  //
  // PR-L: this mints a legacy browser invite, so it is retired with the lane (410
  // browser_screening_retired). Role check first: non-admins keep their 403.
  const legacyInviteRetired = legacyBrowserScreeningGuard({
    route: 'ashby-invite',
    bodyExtras: { ok: false },
  });
  router.post('/workflows/:id/invite', requireRole('admin'), legacyInviteRetired, async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!UUID_RE.test(id)) { res.status(400).json({ ok: false, error: 'invalid_workflow_id' }); return; }
    const actorId = req.authUser?.id ?? null;
    if (!actorId) { res.status(403).json({ ok: false, error: 'forbidden' }); return; }

    // A one-time secret must never be cached by a proxy, the browser, or a
    // back/forward restore.
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');

    try {
      const token = generateInviteToken();
      const expiresAt = inviteExpiresAt().toISOString();
      const result = await store().reissueManualInvite({
        applicationLinkId: id,
        tokenDigest: hashInviteToken(token),
        expiresAt,
        actorId,
      });

      if (result.status !== 'ok') {
        if (result.status === 'not_found') { res.status(404).json({ ok: false, error: 'not_found' }); return; }
        // blocked_terminal / not_ready / invalid_* are all 409 conflicts.
        res.status(409).json({ ok: false, error: result.status });
        return;
      }

      // Audited WITHOUT the token — opaque ids and a count only.
      await recordAudit(req, 'resource.create', 200, {
        metadata: {
          resource: 'ashby_manual_invite',
          application_link_id: id,
          invite_id: result.inviteId ?? null,
          revoked_invites: result.revokedInvites ?? 0,
        },
      });

      res.json({
        ok: true,
        invite_id: result.inviteId,
        // Fragment, never a query parameter.
        join_url: `${primaryWebOrigin()}/candidate/join#${token}`,
        expires_at: expiresAt,
        ttl_hours: INVITE_TTL_HOURS,
        revoked_invites: result.revokedInvites ?? 0,
      });
    } catch {
      res.status(500).json({ ok: false, error: 'mission_control_action_error' });
    }
  });

  router.post('/operations/:id/retry', requireRole('admin'), async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!UUID_RE.test(id)) { res.status(400).json({ ok: false, error: 'invalid_operation_id' }); return; }
    try {
      const actorId = req.authUser?.id ?? '';
      const result = await store().retryOperation(id, actorId);
      if (result.status === 'ok') { res.json({ ok: true }); wake('ashby:operation'); return; }
      res.status(409).json({ ok: false, error: result.status });
    } catch {
      res.status(500).json({ ok: false, error: 'mission_control_action_error' });
    }
  });

  /**
   * Bounded, audited admin retry of a parse-class `failed_review` ingestion.
   *
   * Deliberately NOT a counter reset. The RPC charges an attempt against the
   * unchanged 0032 ceiling, so this can be used a bounded number of times and
   * an exhausted row answers 409 rather than being resurrected. Everything
   * that decides whether the retry is allowed — state, terminal application,
   * the parse-availability reason allowlist — is enforced SERVER-SIDE in the
   * RPC, not here; this route contributes authentication, an admin gate, id
   * validation and the audit record.
   *
   * It issues no invite and moves no stage. Clearing the ingestion is what
   * eventually lets the ordinary 0035 invite prerequisite hold; nothing here
   * short-circuits that.
   */
  router.post('/ingestions/:applicationLinkId/retry', requireRole('admin'), async (req: Request, res: Response) => {
    const linkId = req.params.applicationLinkId;
    if (!UUID_RE.test(linkId)) {
      res.status(400).json({ ok: false, error: 'invalid_application_link_id' });
      return;
    }
    try {
      const actorId = req.authUser?.id ?? '';
      const result = await store().retryIngestionParse(linkId, actorId);
      // Opaque link id and a stable status only — never the failure reason
      // text, an external Ashby id, a file handle, or a candidate field.
      await recordAudit(req, 'resource.update', result.status === 'ok' ? 200 : 409, {
        metadata: {
          resource: 'ashby_resume_ingestion',
          application_link_id: linkId,
          outcome: result.status,
        },
      });
      if (result.status === 'ok') { res.json({ ok: true }); wake('queue:ashby.ingestion'); return; }
      res.status(409).json({ ok: false, error: result.status });
    } catch {
      res.status(500).json({ ok: false, error: 'mission_control_action_error' });
    }
  });

  /**
   * ONE-SHOT release of a LEGACY `parse_bad_output` ingestion (0041).
   *
   * A DELIBERATELY SEPARATE route rather than a widening of the retry above.
   * `parse_bad_output` never meant "this document is bad" — the parser parent
   * raises it only when `JSON.parse` of the child's stdout throws — and our own
   * dependency was breaking that channel: pdf.js logs warnings through
   * `console.log`, i.e. to stdout, so a PDF it merely warned about had a
   * `Warning: ` line prepended to the child's valid JSON. Those rows recorded a
   * verdict the document never earned, and document verdicts are refused by the
   * ordinary recovery for ever.
   *
   * Everything that decides eligibility is SERVER-SIDE in the RPC: the reason
   * must be exactly `parse_bad_output`, the row must predate a boundary the
   * migration stamped at application time, the one-shot flag must be unspent,
   * the unchanged five-attempt ceiling must still allow it, and the application
   * must not be terminal. This route contributes authentication, the admin
   * gate, id validation and the audit record — and nothing else. A newer
   * `parse_bad_output` is a genuine protocol anomaly and is refused here just
   * as firmly as an unparseable document.
   *
   * It issues no invite, moves no stage, and calls no provider.
   */
  router.post('/ingestions/:applicationLinkId/retry-legacy-parse', requireRole('admin'), async (req: Request, res: Response) => {
    const linkId = req.params.applicationLinkId;
    if (!UUID_RE.test(linkId)) {
      res.status(400).json({ ok: false, error: 'invalid_application_link_id' });
      return;
    }
    try {
      const actorId = req.authUser?.id ?? '';
      const result = await store().retryLegacyBadOutput(linkId, actorId);
      // Opaque link id and a stable status only — never the failure reason
      // text, an external Ashby id, a file handle, a candidate field, or the
      // boundary itself.
      await recordAudit(req, 'resource.update', result.status === 'ok' ? 200 : 409, {
        metadata: {
          resource: 'ashby_resume_ingestion',
          application_link_id: linkId,
          outcome: result.status,
        },
      });
      if (result.status === 'ok') { res.json({ ok: true }); wake('queue:ashby.ingestion'); return; }
      res.status(409).json({ ok: false, error: result.status });
    } catch {
      res.status(500).json({ ok: false, error: 'mission_control_action_error' });
    }
  });

  /**
   * Audited re-drive of a MODEL-DEGRADED ready ingestion (0084).
   *
   * A DELIBERATELY SEPARATE route from the two retries above, because it
   * admits the one row both of them refuse for ever: a "successful"
   * ingestion (`state = 'ready'`) whose structuring silently fell back to
   * the deterministic extractor when the model call failed (RCA 2026-09-07:
   * one of three identical résumés), leaving the candidate permanently
   * non-dialable with no operator remedy short of a new application.
   *
   * Everything that decides eligibility is SERVER-SIDE in the RPC: the state
   * must be `ready`, the structurer tag must be in the
   * `deterministic-fallback%` family, the application must not be terminal,
   * the unchanged five-attempt ceiling must still allow it, and an in-flight
   * ingestion job refuses before anything is spent. The recovery is
   * self-limiting — a re-run the model answers rewrites the tag and closes
   * the door. This route contributes authentication, the admin gate, id
   * validation and the audit record, and nothing else.
   *
   * It issues no invite, moves no stage, and calls no provider.
   */
  router.post('/ingestions/:applicationLinkId/retry-model-degraded', requireRole('admin'), async (req: Request, res: Response) => {
    const linkId = req.params.applicationLinkId;
    if (!UUID_RE.test(linkId)) {
      res.status(400).json({ ok: false, error: 'invalid_application_link_id' });
      return;
    }
    try {
      const actorId = req.authUser?.id ?? '';
      const result = await store().retryModelDegraded(linkId, actorId);
      // Opaque link id and a stable status only — never a structurer tag, an
      // external Ashby id, a file handle, or a candidate field.
      await recordAudit(req, 'resource.update', result.status === 'ok' ? 200 : 409, {
        metadata: {
          resource: 'ashby_resume_ingestion',
          application_link_id: linkId,
          outcome: result.status,
        },
      });
      if (result.status === 'ok') { res.json({ ok: true }); wake('queue:ashby.ingestion'); return; }
      res.status(409).json({ ok: false, error: result.status });
    } catch {
      res.status(500).json({ ok: false, error: 'mission_control_action_error' });
    }
  });

  // 0208: the Calling rules (cold / warm switches, bots per job, tests).
  router.use(createPhoneRoutingRouter({
    ...deps.phoneRouting,
    ...(deps.phoneRouting?.reader ? {} : { reader: () => resolveProbeClient() }),
  }));

  return router;
}

/** Default router instance (production wiring). */
export const ashbyMissionControlRouter = createAshbyMissionControlRouter();
