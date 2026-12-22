/**
 * Ask Hiku: the ready-made report tools (ready-reports/). One tool per registered report
 * (ready-reports/index.ts), all built the same way here:
 *
 *   report.daily_funnel   the end-of-day funnel of one IST day (admins; ready-reports/daily-funnel.ts)
 *
 * WHY. A typical answer used to take about 70 seconds because the model wrote many queries, added the
 * results up by hand and typed the table, and two people could get different numbers for the same question
 * because each run re-invented the definitions. A ready-made report is ONE call whose numbers are worked
 * out by code with every term defined once, and whose tables the APP draws (a `table_report` card posted
 * in the chat, ready-reports/card.ts). Hiku adds a sentence or two of meaning. It is a fast path Hiku
 * chooses when it fits, never a cage: db.query and every other tool stay available and may be combined
 * with a report.
 *
 * ACCESS (the boundary does not move). The database figures run through the SAME reads layer as db.query
 * (reads/db-reader.ts: the structured-spec compiler, the SQL check, the read-only database role, the
 * hiku_read views), so the report is admin only and follows both switches: HIKU_REPORTS_ENABLED (the tool
 * is only enabled with `reports`) and HIKU_DB_QUERY_ENABLED (the call is refused `switched_off` without
 * it). Every other figure comes through the user's own token and the route's own rules. The report is not
 * stored (no new table, no export): the card is the answer.
 *
 * LIMITS. At most READY_REPORTS_PER_TURN calls a reply and READY_REPORTS_PER_DAY a day per user (counted
 * from the tool-call record, like the database budgets); one database query at a time (the reader's own
 * rule: a busy reader is waited for a moment, never queued behind another).
 */

import { z } from 'zod';
import type { HikuDbQueryOutcome } from '../reads/db-reader.js';
import type { HikuQuerySpec } from '../reads/query.js';
import { HIKU_READY_REPORTS } from '../ready-reports/index.js';
import type { HikuReadyReport, HikuReadyReportEnv, ReadyQueryAnswer } from '../ready-reports/types.js';
import type { HikuRouteClient, HikuRouteSpec } from '../route-client.js';
import type { HikuHandlerResult, HikuShapedResult, HikuToolContext, HikuToolDefinition } from './registry.js';
import { istDayStartMs } from '../reports.js';

export const READY_REPORTS_PER_TURN = 6;
export const READY_REPORTS_PER_DAY = 120;
/** The turn-memo key of the ready-made report calls a turn has made. */
export const READY_REPORT_MEMO_KEY = 'ready_report:calls';
/** How long a busy reader is waited for: tries, and the pause between them (ms). */
export const READY_QUERY_TRIES = 8;
export const READY_QUERY_PAUSE_MS = 400;
/**
 * The most a report call spends on its database queries (ms): a tool call is cut at HIKU_TOOL_TIMEOUT_MS (20 s by
 * default), so once this has passed the remaining queries answer `report_time_budget` (their figures read not
 * available) and the report still comes back, rather than losing everything to the timeout.
 */
export const READY_DB_BUDGET_MS = 12_000;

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
}

export function shapeReadyReport(raw: unknown): HikuShapedResult {
  const r = raw as Raw | null;
  if (!r || typeof r.data !== 'object' || r.data === null) throw new Error('ready_report_missing');
  const data: Record<string, unknown> = { ...r.data };
  if (!r.unresolved) {
    data.card_posted = r.card_posted === true;
    data.how_to_reply = r.card_posted === true
      ? 'The app has drawn this report as tables on the page: do not retype it. Lead with the answer in a sentence or two (what the numbers mean, what stands out), using these figures exactly; then anything else the user asked that the report does not cover, with other tools.'
      : 'The tables could NOT be drawn on the page. Give the figures in a short table of your own, from this data only, and say what stands out.';
  }
  return { data, ...(r.untrusted && r.untrusted.length > 0 ? { untrusted: r.untrusted } : {}), summary: data };
}

export function createReadyReportTools(deps: HikuReadyReportToolDeps): HikuToolDefinition[] {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  /** One fixed query: a busy reader is waited for (one query at a time per process), anything else answers at once. */
  async function query(spec: HikuQuerySpec, startedAt: number): Promise<ReadyQueryAnswer> {
    const reader = deps.db?.() ?? null;
    if (!reader) return { ok: false, code: 'db_unavailable' };
    for (let tries = 0; tries < READY_QUERY_TRIES; tries += 1) {
      if (deps.clock() - startedAt > READY_DB_BUDGET_MS) return { ok: false, code: 'report_time_budget' };
      const answer = await reader.query(spec);
      if (answer.ok) return { ok: true, rows: answer.rows };
      if (answer.code !== 'db_busy') return { ok: false, code: answer.code };
      await sleep(READY_QUERY_PAUSE_MS);
    }
    return { ok: false, code: 'db_busy' };
  }

  function envFor(ctx: HikuToolContext): HikuReadyReportEnv {
    const startedAt = deps.clock();
    return {
      ctx,
      now: startedAt,
      query: (spec) => query(spec, startedAt),
      route: (route: HikuRouteSpec, args = {}) => deps.routes.call(route.method, route.template, args.params ?? {}, args.body, ctx, args.query),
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
      const memo = deps.turnMemo(ctx) ?? new Map<string, unknown>();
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
      const outcome = await report.run(args, envFor(ctx));
      if (outcome.status === 'stop') return outcome.result;
      if (outcome.status === 'failed') return failed(outcome.code, outcome.detail);
      if (outcome.status === 'unresolved') {
        return { status: 'ok', raw: { data: outcome.data, ...(outcome.untrusted ? { untrusted: outcome.untrusted } : {}), unresolved: true } satisfies Raw };
      }
      // The card is the app's table: posted from the checked card, only while this machine still runs the turn.
      ctx.guard?.();
      let cardPosted = false;
      try {
        await deps.postCard(ctx, outcome.card as unknown as Record<string, unknown>, outcome.card.title);
        cardPosted = true;
      } catch {
        // A lost lease (R29) stops here (the guard throws again); any other failure leaves the figures to the model.
        ctx.guard?.();
      }
      return { status: 'ok', raw: { data: outcome.data, ...(outcome.untrusted ? { untrusted: outcome.untrusted } : {}), card_posted: cardPosted } satisfies Raw };
    },
    shaper: (raw) => shapeReadyReport(raw),
  }));
}
