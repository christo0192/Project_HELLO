/**
 * Ask Hiku: the ready-made report framework (the types a report is written against).
 *
 * A ready-made report is a fast path Hiku chooses when it fits, never a cage: ONE tool call returns a whole
 * report with the numbers already worked out by code, with every term defined once, and a card the APP
 * draws (ready-reports/card.ts). Hiku keeps db.query and every other tool for what no report covers, and may
 * combine a report with further lookups.
 *
 * To add a report: write a `HikuReadyReport` (a key, a strict zod input, the fixed read-only queries it runs
 * through `env.query`, the existing routes it reads through `env.route`, a function that shapes the answers
 * into `{ card, data }`), and add it to `HIKU_READY_REPORTS` (ready-reports/index.ts). The tool, the budget
 * checks, the card post and the shaper are generic (tools/ready-report-tools.ts).
 *
 * ACCESS. `env.query` runs a STRUCTURED query spec (reads/query.ts: the same compiler, the same SQL check, the same
 * read-only database role and the same hiku_read views as db.query), never SQL text from a model: the views Hiku may
 * read do not change. It does NOT go through the /api/hiku/reads/db-query route, so that route's own checks (its admin
 * role check, its switch, its daily budget) do not apply to it; this tool's own checks do instead (tools/ready-report-tools.ts:
 * the role on the tool, the reports switch, the database-reads switch, a per-reply and a per-day cap of its own). The
 * reports are NOT counted against the free-form db.query budget. Because the reader bypasses per-owner rules, a report
 * that uses it is allowed to the same role as db.query (`roles`). `env.route` goes through the loopback route client with
 * the signed-in user's own token, so a route's own role and owner rules apply unchanged.
 */

import type { z } from 'zod';
import type { HikuQuerySpec } from '../reads/query.js';
import type { HikuRouteSpec } from '../route-client.js';
import type { HikuHandlerResult, HikuStaffRole, HikuToolContext } from '../tools/registry.js';
import type { TableReportCard } from './card.js';

/**
 * The answer of one fixed query: the rows (column name to value), with the reader's own `more` (a row past the limit
 * exists) and `cut` (the answer was cut to what the model may read), or a stable failure code. A report must treat an
 * answer that is `more` or `cut` as incomplete (never add it up as if it were whole).
 */
export type ReadyQueryAnswer = { ok: true; rows: Array<Record<string, unknown>>; more: boolean; cut: boolean } | { ok: false; code: string };

export interface HikuReadyReportEnv {
  ctx: HikuToolContext;
  /** The clock (ms): the default day and the "read at" line. */
  now: number;
  /** The call's overall deadline (ms, the same clock): a report starts no read it cannot finish before it. */
  deadline: number;
  /** One fixed read-only query through the reads layer (waits a moment when another query is running). */
  query(spec: HikuQuerySpec): Promise<ReadyQueryAnswer>;
  /** One loopback read with the user's own token. Failures are results, never throws. */
  route(route: HikuRouteSpec, args?: { params?: Record<string, string>; query?: Record<string, string>; body?: unknown }): Promise<HikuHandlerResult>;
}

/** What a report hands back. `data` is what the MODEL sees (every figure on the card, plus the sentence on how to reply). */
export type HikuReadyReportOutcome =
  | {
      status: 'ok';
      card: TableReportCard;
      data: Record<string, unknown>;
      /** Text other people wrote (a job's title): shown to the model only inside untrusted blocks. */
      untrusted?: Array<{ source: string; text: string }>;
    }
  /** The question needs a choice (several jobs match a name): no card, `data` says what to offer. */
  | { status: 'unresolved'; data: Record<string, unknown>; untrusted?: Array<{ source: string; text: string }> }
  | { status: 'failed'; code: string; detail?: Record<string, string | number | boolean | null> }
  /** A route said stop (a 429, the per-turn cap): the turn must stop with exactly this result. */
  | { status: 'stop'; result: HikuHandlerResult };

export interface HikuReadyReport<A = Record<string, unknown>> {
  /** The report's key ("daily_funnel"); also the card's `report`. */
  key: string;
  /** The tool's name, in the style of the report tools ("report.daily_funnel"). */
  tool: string;
  /** Fixed, one tool description: when to call it, what it returns, what it does not cover. */
  description: string;
  /** Fixed status-line label. */
  label: string;
  /** Who may call it (admin only while it reads the database through the reads layer). */
  roles: readonly HikuStaffRole[];
  /** Strict zod object. */
  input: z.ZodType<A>;
  run(args: A, env: HikuReadyReportEnv): Promise<HikuReadyReportOutcome>;
}
