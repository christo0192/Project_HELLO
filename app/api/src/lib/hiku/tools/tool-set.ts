/**
 * Ask Hiku: the ONE tool set (M047 S12 review M1, ruling R58). Pure: it builds tool definitions and
 * the route list and nothing else (no store, no timer, no environment read), so the runtime and the
 * offline evaluation register exactly the same tools and send the model exactly the same catalogue.
 *
 * Each tool group takes its own NAMED deps: production passes its real ones (runtime.ts), the
 * evaluation passes fakes over fixtures (scripts/hiku-eval/run.ts). A new group is added the same
 * way: a named field in `HikuToolSetDeps`, its routes in `HIKU_ALL_TOOL_ROUTES`, one line in
 * `createHikuToolSet`; both sides must then supply it.
 */

import type { HikuReportStore } from '../report-store.js';
import type { HikuRouteClient, HikuRouteSpec } from '../route-client.js';
import type { HikuStatusView } from '../status.js';
import { createAshbyWriteTools, HIKU_ASHBY_WRITE_ROUTE_LIST } from './ashby-write-tools.js';
import { calcComputeTool } from './calc.js';
import { createCandidateTools, HIKU_CANDIDATE_ROUTES } from './candidate-tools.js';
import { createDiallerTools, HIKU_DIALLER_ROUTE_LIST } from './dialler-tools.js';
import { createGoLiveTools, HIKU_GO_LIVE_ROUTE_LIST } from './go-live-tools.js';
import { createMineTools, HIKU_MINE_ROUTE_LIST, type HikuMineToolDeps } from './mine-tools.js';
import { createMonitorTools, HIKU_MONITOR_ROUTES } from './monitor-tools.js';
import { createReadAccessTools, HIKU_READ_ACCESS_ROUTE_LIST } from './read-access-tools.js';
import { createReadTools } from './read-tools.js';
import type { HikuToolContext, HikuToolDefinition } from './registry.js';
import { createPipelineTools, HIKU_PIPELINE_ROUTES } from './pipeline-tools.js';
import type { HikuPipelineReader } from '../pipeline-store.js';
import { createBucketTools, HIKU_BUCKET_ROUTE_LIST } from './bucket-tools.js';
import { createDocumentTools } from './document-tools.js';
import type { HikuDocumentStore } from '../documents/store.js';
import { createReadyReportTools, type HikuReadyReportToolDeps } from './ready-report-tools.js';
import { createReportTools, HIKU_REPORT_ROUTES } from './report-tools.js';
import { createReviewTools, type HikuReviewToolDeps } from './review-tools.js';
import { createSetupTools, HIKU_TOOL_ROUTES, type HikuSetupToolDeps } from './setup-tools.js';

/**
 * Every route a Hiku tool may call: the reads and setup writes (S3, S6), the monitoring and report
 * reads (S7, GET only), the candidate reads (R68: the Candidates list's read POST, the rest GET), the Live Jobs routes (S8), the two halt routes (S10). The route client is
 * built with exactly this list.
 */
export const HIKU_ALL_TOOL_ROUTES: readonly HikuRouteSpec[] = Object.freeze([
  ...HIKU_TOOL_ROUTES,
  ...Object.values(HIKU_MONITOR_ROUTES),
  ...Object.values(HIKU_CANDIDATE_ROUTES),
  ...Object.values(HIKU_REPORT_ROUTES),
  ...HIKU_GO_LIVE_ROUTE_LIST,
  ...HIKU_DIALLER_ROUTE_LIST,
  // M047 reads (R69): the database query and the Ashby reads (admins only, each on its own switch).
  ...HIKU_READ_ACCESS_ROUTE_LIST,
  // M047 slice M: the attention list's reads (the same specs as other tools' where they overlap).
  ...HIKU_MINE_ROUTE_LIST,
  // R71: the two Ashby writes (each after Confirm) and the change log.
  ...HIKU_ASHBY_WRITE_ROUTE_LIST,
  // Calibration slice 1: job.pipeline (the list's facets and page, the halt state, the jobs' names).
  ...Object.values(HIKU_PIPELINE_ROUTES),
  // Candidate buckets: the list, create, and add-only members (nothing else of /api/buckets).
  ...HIKU_BUCKET_ROUTE_LIST,
]);

export interface HikuToolSetDeps {
  /** The loopback route client, built with HIKU_ALL_TOOL_ROUTES. */
  routes: Pick<HikuRouteClient, 'call'>;
  /** The turn's memo (the route client's per-turn session), shared by setup, reports and go-live. */
  turnMemo: (ctx: HikuToolContext) => Map<string, unknown> | null;
  clock: () => number;
  /** Read tools: hiku.status (Hiku's own state). */
  status: (ctx: HikuToolContext) => Promise<HikuStatusView>;
  /** S6 setup tools: attachments, the chat link, notices, the question-set and mapping reads. */
  setup: Omit<HikuSetupToolDeps, 'routes' | 'turnMemo'>;
  /** S7 reports: the report store and the server-built report card. */
  reports: {
    store: Pick<HikuReportStore, 'insertReport' | 'getReport' | 'countReportsSince'>;
    postCard: (ctx: HikuToolContext, card: Record<string, unknown>, body: string) => Promise<void>;
  };
  /**
   * Ready-made reports (tools/ready-report-tools.ts): the database reader and its switch. Absent (a test, a
   * runtime without a client): the tools are still registered (the catalogue is the same for everyone) and
   * their database figures answer unavailable.
   */
  readyReports?: Pick<HikuReadyReportToolDeps, 'db' | 'dbReadsOn' | 'countCallsSince' | 'toolTimeoutMs' | 'reports' | 'sleep'>;
  // S8 go-live needs only routes, turnMemo and clock (above).
  // S10 dialler control needs only routes and clock (above); a group with deps of its own adds a named
  // field here.
  /** M047 slice M: the attention list and the memory / agent proposal cards. */
  mine: Omit<HikuMineToolDeps, 'routes' | 'clock'>;
  /** Calibration slice 1: the phone facts of a job's "In process" people (pipeline-store.ts). */
  pipeline: { facts: HikuPipelineReader };
  /**
   * M047 S5: review.start / review.results. Passed ONLY for the continuous engine: without it the tools do not
   * exist (the step engine's catalogue and prompt never mention them). Their route is candidate.transcript's own.
   */
  reviews?: Omit<HikuReviewToolDeps, 'routes'>;
  /**
   * Documents (tools/document-tools.ts): doc.create, doc.update and doc.get. Passed ONLY for the continuous engine: without
   * it the tools do not exist (the step engine's envelope caps one call's arguments far below a page, and it is the
   * rollback path). On `documents` (HIKU_DOCUMENTS_ENABLED, off).
   */
  documents?: { store: HikuDocumentStore };
  /** Calibration slice 2: db.query / ashby.read calls per question (the continuous engine lifts the cap). */
  readsPerTurn?: number;
  /** TEST SEAM ONLY: extra tool definitions appended last (production passes none). */
  extraTools?: readonly HikuToolDefinition[];
}

export function createHikuToolSet(deps: HikuToolSetDeps): HikuToolDefinition[] {
  const { routes, turnMemo, clock } = deps;
  return [
    ...createReadTools({ routes, status: deps.status }),
    // S4: the only arithmetic (design 6.3); pure, no route.
    calcComputeTool,
    // S6: the setup tools (drafts on HIKU_WRITES_ENABLED, off by default) and the JD read.
    ...createSetupTools({ routes, turnMemo, ...deps.setup }),
    // S7: the monitoring reads (design 2.5; on `reads`) and the reports (design 2.7; on `reports`, off).
    ...createMonitorTools({ routes, clock }),
    // R68: the candidate reads (search by verdict, agent, job or name; one candidate's transcript).
    ...createCandidateTools({ routes, clock }),
    ...createReportTools({ routes, reports: deps.reports.store, postCard: deps.reports.postCard, clock, turnMemo }),
    // Ready-made reports (report.daily_funnel, admins; on `reports` and the database reads): one call, the numbers
    // worked out by code, the tables drawn by the app.
    ...createReadyReportTools({ routes, clock, turnMemo, postCard: deps.reports.postCard, ...deps.readyReports }),
    // S8: the Live Jobs go-live tools (live ones on HIKU_ASHBY_GO_LIVE_ENABLED / HIKU_LEXY_GO_LIVE_ENABLED, off).
    ...createGoLiveTools({ routes, turnMemo, clock }),
    // S10: dialler control (HIKU_DIALLER_CONTROL_ENABLED / HIKU_DIALLER_RESUME_ENABLED, off by default).
    ...createDiallerTools({ routes, clock }),
    // M047 reads (R69): db.schema, db.query (HIKU_DB_QUERY_ENABLED) and ashby.read (HIKU_ASHBY_READ_ENABLED), off by default.
    ...createReadAccessTools({ routes, turnMemo, ...(deps.readsPerTurn !== undefined ? { readsPerTurn: deps.readsPerTurn } : {}) }),
    // M047 slice M: attention.today (on `reads`), memory.propose and agents_mine.propose (their own switches, off).
    ...createMineTools({ routes, clock, ...deps.mine }),
    // R71: ashby.add_note and ashby.move_stage (HIKU_ASHBY_WRITE_ENABLED, off) and changes.list (reads).
    ...createAshbyWriteTools({ routes, postCard: deps.reports.postCard }),
    // Calibration slice 1: job.pipeline (reads), where everyone in one job is and why.
    ...createPipelineTools({ routes, clock, facts: deps.pipeline.facts }),
    // M047 S5: Hiku's own review of a screening call (HIKU_REVIEWS_ENABLED, off; continuous engine only).
    // Candidate buckets (HIKU_BUCKETS_ENABLED, off; bucket.list is a read): both engines.
    ...createBucketTools({ routes }),
    ...(deps.reviews ? createReviewTools({ routes, ...deps.reviews }) : []),
    // Documents (HIKU_DOCUMENTS_ENABLED, off; continuous engine only): a page Hiku designs, drawn by the app.
    ...(deps.documents ? createDocumentTools({ store: deps.documents.store, clock, turnMemo, postCard: deps.reports.postCard }) : []),
    ...(deps.extraTools ?? []),
  ];
}
