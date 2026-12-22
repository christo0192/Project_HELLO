/**
 * Ask Hiku: the ready-made report tools (ready-reports/). One tool per registered report
 * (ready-reports/index.ts), all built the same way here:
 *
 *   report.daily_funnel   the end-of-day funnel of one IST day (ready-reports/daily-funnel.ts)
 *
 * WHY. A typical answer used to take about 70 seconds because the model wrote many queries, added the
 * results up by hand and typed the table, and two people could get different numbers for the same question
 * because each run re-invented the definitions. A ready-made report is ONE call whose numbers are worked
 * out by code with every term defined once, and whose tables the APP draws (a `table_report` card posted
 * in the chat, ready-reports/card.ts). Hiku adds a sentence or two of meaning. It is a fast path Hiku
 * chooses when it fits, never a cage: db.query and every other tool stay available and may be combined
 * with a report.
 *
 * ACCESS. The database figures run through the SAME reads layer as db.query (reads/db-reader.ts: the
 * structured-spec compiler, the SQL check, the read-only database role, the hiku_read views), so the views
 * Hiku may read do not change. They do NOT go through the /api/hiku/reads/db-query route: that route's own
 * checks (admin role, its switch, its daily budget) do not apply here. This file's checks do: the registry
 * checks the report's `roles` and the `reports` switch on every call; the handler refuses `switched_off`
 * while the database reads switch (HIKU_DB_QUERY_ENABLED) is off; and the caps below. The role is the one the
 * turn started with (the registry's), not re-read per call: no cheap fresh read exists in a tool. Reports are
 * NOT charged against the free-form db.query daily budget (the owner does not want Hiku's free lookups
 * reduced). Every other figure comes through the user's own token and the route's own rules. The report is
 * not stored (no new table, no export): the card is the answer.
 *
 * LIMITS. At most READY_REPORTS_PER_TURN different reports a reply (the same report with the same arguments
 * twice returns the first result and posts no second card) and READY_REPORTS_PER_DAY a day per user (counted
 * from the tool-call record); a missing turn memo refuses (fail closed). Report queries wait their turn in ONE
 * first-in-first-out line in front of the reader, so two reports at once cannot starve each other, then the
 * reader's own one-at-a-time rule applies (a busy reader is waited for a moment). The whole call has ONE
 * deadline (READY_CALL_BUDGET_MS, shorter than the tool timeout) that covers the queue, the queries and the
 * route reads: a read that cannot finish before it is not started, whatever is read by then is reported and the
 * rest reads not available, and the card is NEVER posted after the deadline (or after the turn was cancelled).
 */

import { z } from 'zod';
import { HIKU_DB_STATEMENT_TIMEOUT_MS, type HikuDbQueryOutcome } from '../reads/db-reader.js';
import type { HikuQuerySpec } from '../reads/query.js';
import { HIKU_READY_REPORTS } from '../ready-reports/index.js';
import type { HikuReadyReport, HikuReadyReportEnv, ReadyQueryAnswer } from '../ready-reports/types.js';
import type { HikuRouteClient, HikuRouteSpec } from '../route-client.js';
import type { HikuHandlerResult, HikuShapedResult, HikuToolContext, HikuToolDefinition } from './registry.js';
import { istDayStartMs } from '../reports.js';

export const READY_REPORTS_PER_TURN = 6;
/** Reports a user may run per IST day (the owner's cap; the free-form db.query budget is separate and untouched). */
export const READY_REPORTS_PER_DAY = 60;
/** The turn-memo key of the ready-made report calls a turn has made. */
export const READY_REPORT_MEMO_KEY = 'ready_report:calls';
/** The turn-memo key prefix of a finished call's result (the same report and arguments twice in one reply). */
export const READY_REPORT_RESULT_KEY = 'ready_report:result:';
/** How long a busy reader is waited for: tries, and the pause between them (ms). */
export const READY_QUERY_TRIES = 8;
export const READY_QUERY_PAUSE_MS = 400;
/** The most one report call takes (ms), queue, queries and route reads together; shorter than the tool timeout. */
export const READY_CALL_BUDGET_MS = 15_000;
/** A query is not started with less than this left (the database's own timeout plus a margin). */
export const READY_QUERY_MIN_LEFT_MS = HIKU_DB_STATEMENT_TIMEOUT_MS + 500;
/** The tool timeout the budget must stay inside (config HIKU_TOOL_TIMEOUT_MS, default 20 s). */
export const READY_DEFAULT_TOOL_TIMEOUT_MS = 20_000;

export interface HikuReadyReportToolDeps {
  routes: Pick<HikuRouteClient, 'call'>;
  clock: () => number;
  turnMemo: (ctx: HikuToolContext) => Map<string, unknown> | null;
  /** Post a server-built card (and its fixed body) in the turn's chat; throws when it cannot. */
  postCard: (ctx: HikuToolContext, card: Record<string, unknown>, body: string) => Promise<void>;
  /** The database reader (null without a database client); read at call time. */
  db?: () => { query(spec: unknown): Promise<HikuDbQueryOutcome> } | null;
  /** Whether the database reads are switched on (HIKU_DB_QUERY_ENABLED), read at call time. */
  dbReadsOn?: () => boolean;
  /** The user's calls of one tool since an instant (the daily cap); absent: no daily cap here. */
  countCallsSince?: (userId: string, tool: string, sinceIso: string) => Promise<number>;
  /** The tool timeout the registry applies (ms): the call's deadline stays inside it. Default 20 s. */
  toolTimeoutMs?: number;
  /** TEST SEAM: the reports to build tools for (production: the registry). */
  reports?: readonly HikuReadyReport<any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  /** TEST SEAM: the pause between tries of a busy reader. */
  sleep?: (ms: number) => Promise<void>;
}

function failed(code: string, detail?: Record<string, string | number | boolean | null>): HikuHandlerResult {
  return detail ? { status: 'failed', code, detail } : { status: 'failed', code };
}

/** What the model sees of a report call (shaper). */
interface Raw {
  data: Record<string, unknown>;
  untrusted?: Array<{ source: string; text: string }>;
  card_posted?: boolean;
  unresolved?: boolean;
  /** The same report with the same arguments was already built in this reply: this is its first result again. */
  repeated?: boolean;
}

export function shapeReadyReport(raw: unknown): HikuShapedResult {
  const r = raw as Raw | null;
  if (!r || typeof r.data !== 'object' || r.data === null) throw new Error('ready_report_missing');
  const data: Record<string, unknown> = { ...r.data };
  if (!r.unresolved) {
    data.card_posted = r.card_posted === true;
    data.how_to_reply = r.repeated === true && r.card_posted === true
      ? 'This exact report was already built and drawn on the page earlier in this reply: these are the same figures. Do not call it again; use them.'
      : r.card_posted === true
        ? 'The app has drawn this report as tables on the page: do not retype it. Lead with the answer in a sentence or two (what the numbers mean, what stands out), using these figures exactly; then anything else the user asked that the report does not cover, with other tools.'
        : 'The tables could NOT be drawn on the page. Give the figures in a short table of your own, from this data only, and say what stands out.';
  }
  return { data, ...(r.untrusted && r.untrusted.length > 0 ? { untrusted: r.untrusted } : {}), summary: data };
}

/** The arguments as one stable string (keys sorted), for "the same call twice". */
function argsKey(args: Record<string, unknown>): string {
  return JSON.stringify(Object.keys(args).sort().map((k) => [k, args[k]]));
}

export function createReadyReportTools(deps: HikuReadyReportToolDeps): HikuToolDefinition[] {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const budgetMs = Math.max(2_000, Math.min(READY_CALL_BUDGET_MS, (deps.toolTimeoutMs ?? READY_DEFAULT_TOOL_TIMEOUT_MS) - 3_000));

  /** ONE first-in-first-out line in front of the reader for report queries. */
  let tail: Promise<unknown> = Promise.resolve();
  const inLine = <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work, work);
    tail = run.catch(() => undefined);
    return run;
  };

  /** `work` or, when `ms` pass first, `onTimeout`. */
  const within = <T>(ms: number, work: Promise<T>, onTimeout: T): Promise<T> => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => resolve(onTimeout), Math.max(0, ms));
    work.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });

  /** One fixed query: queued, never started past the deadline, a busy reader waited for. */
  function query(spec: HikuQuerySpec, deadline: number): Promise<ReadyQueryAnswer> {
    const noTime: ReadyQueryAnswer = { ok: false, code: 'report_time_budget' };
    const left = () => deadline - deps.clock();
    const run = inLine(async (): Promise<ReadyQueryAnswer> => {
      const reader = deps.db?.() ?? null;
      if (!reader) return { ok: false, code: 'db_unavailable' };
      for (let tries = 0; tries < READY_QUERY_TRIES; tries += 1) {
        if (left() < READY_QUERY_MIN_LEFT_MS) return noTime;
        const answer = await reader.query(spec);
        if (answer.ok) return { ok: true, rows: answer.rows, more: answer.more === true, cut: answer.cut === true };
        if (answer.code !== 'db_busy') return { ok: false, code: answer.code };
        await sleep(READY_QUERY_PAUSE_MS);
      }
      return { ok: false, code: 'db_busy' };
    });
    return within(left(), run, noTime);
  }

  function envFor(ctx: HikuToolContext, startedAt: number, deadline: number): HikuReadyReportEnv {
    return {
      ctx,
      now: startedAt,
      deadline,
      query: (spec) => query(spec, deadline),
      route: (route: HikuRouteSpec, args = {}) => {
        const left = deadline - deps.clock();
        if (left <= 0) return Promise.resolve(failed('report_time_budget'));
        return within<HikuHandlerResult>(left, deps.routes.call(route.method, route.template, args.params ?? {}, args.body, ctx, args.query), failed('report_time_budget'));
      },
    };
  }

  return (deps.reports ?? HIKU_READY_REPORTS).map((report): HikuToolDefinition => ({
    name: report.tool,
    class: 'read',
    roles: report.roles,
    capability: 'reports',
    description: report.description,
    input: report.input as z.ZodType<Record<string, unknown>>,
    label: report.label,
    handler: async (args: Record<string, unknown>, ctx) => {
      // The database reads are one switch of their own: a report that reads the database follows it.
      if (deps.dbReadsOn && !deps.dbReadsOn()) return failed('switched_off');
      // Fail closed: without the turn's memo the per-reply cap cannot be kept (as db.query's takeTurnCall).
      const memo = deps.turnMemo(ctx);
      if (!memo) return failed('turn_report_limit');
      const resultKey = `${READY_REPORT_RESULT_KEY}${report.tool}:${argsKey(args)}`;
      if (memo.has(resultKey)) return { status: 'ok', raw: { ...(memo.get(resultKey) as Raw), repeated: true } satisfies Raw };
      const used = typeof memo.get(READY_REPORT_MEMO_KEY) === 'number' ? (memo.get(READY_REPORT_MEMO_KEY) as number) : 0;
      if (used >= READY_REPORTS_PER_TURN) return failed('turn_report_limit');
      memo.set(READY_REPORT_MEMO_KEY, used + 1);
      if (deps.countCallsSince) {
        try {
          // The call being made is already recorded, so it is counted.
          const today = await deps.countCallsSince(ctx.userId, report.tool, new Date(istDayStartMs(deps.clock())).toISOString());
          if (!Number.isFinite(today) || today > READY_REPORTS_PER_DAY) return failed('daily_budget');
        } catch {
          return failed('budget_unreadable');
        }
      }
      const startedAt = deps.clock();
      const deadline = startedAt + budgetMs;
      const outcome = await report.run(args, envFor(ctx, startedAt, deadline));
      if (outcome.status === 'stop') return outcome.result;
      if (outcome.status === 'failed') return failed(outcome.code, outcome.detail);
      if (outcome.status === 'unresolved') {
        return { status: 'ok', raw: { data: outcome.data, ...(outcome.untrusted ? { untrusted: outcome.untrusted } : {}), unresolved: true } satisfies Raw };
      }
      // The card is the app's table: posted from the checked card, only while this machine still runs the turn, and
      // NEVER after the call's deadline (the registry may already have answered "timed out") or a cancel.
      ctx.guard?.();
      let cardPosted = false;
      if (deps.clock() <= deadline && !ctx.signal?.aborted) {
        try {
          await deps.postCard(ctx, outcome.card as unknown as Record<string, unknown>, outcome.card.title);
          cardPosted = true;
        } catch {
          // A lost lease (R29) stops here (the guard throws again); any other failure leaves the figures to the model.
          ctx.guard?.();
        }
      }
      const raw: Raw = { data: outcome.data, ...(outcome.untrusted ? { untrusted: outcome.untrusted } : {}), card_posted: cardPosted };
      memo.set(resultKey, raw);
      return { status: 'ok', raw };
    },
    shaper: (raw) => shapeReadyReport(raw),
  }));
}
