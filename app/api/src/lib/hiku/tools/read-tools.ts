/**
 * Ask Hiku: the read tools of slice S3 (design 2.2, 2.4, 2.5; ruling R2 for the metric library).
 *
 *   agents.list            GET /api/roles                                   interviewer, admin
 *   agents.get             GET /api/roles/:id + /api/roles/:id/question-parts  interviewer, admin
 *   scorecard.get          GET /api/scorecards/roles/:roleId/scorecard      interviewer, admin
 *   scorebar.list_metrics  GET /api/scorecards/metrics                      admin only (R2 / Q6)
 *   phone.health           GET /api/phone/health                            interviewer, admin
 *   phone.halt_state       GET /api/phone/halt-state                        interviewer, admin
 *   ashby.health           GET /api/integrations/ashby/mission-control/health    interviewer, admin
 *   ashby.list_mappings    GET /api/integrations/ashby/mission-control/mappings  interviewer, admin
 *   hiku.status            Hiku's own state from the config and its store (no route)  interviewer, admin
 *
 * Every tool: class `read`, capability `reads`, a strict zod schema, a fixed label (R33: the status
 * line never carries model text), no `@` in any name, description or schema (R23). The route tools
 * go through the loopback route client with the user's own token (design 3.5), so an interviewer
 * sees exactly what the page would show them (their own agents) and the route's own role check
 * refuses what they may not read. The shapers (tools/shapers.ts) keep allow-listed fields only.
 */

import { z } from 'zod';
import type { HikuRouteClient } from '../route-client.js';
import { HIKU_READ_ROUTES, UUID_PARAM_RE } from '../route-client.js';
import type { HikuStatusView } from '../status.js';
import type { HikuHandlerResult, HikuShapedResult, HikuToolContext, HikuToolDefinition } from './registry.js';
import {
  shapeAgent,
  shapeAgentsList,
  shapeAshbyHealth,
  shapeAshbyMappings,
  shapeMetricLibrary,
  shapePhoneHaltState,
  shapePhoneHealth,
  shapeScorecard,
} from './shapers.js';

export interface HikuReadToolDeps {
  routes: Pick<HikuRouteClient, 'call'>;
  status: (ctx: HikuToolContext) => Promise<HikuStatusView>;
}

const STAFF = ['admin', 'interviewer'] as const;
const ADMIN = ['admin'] as const;

const roleId = z.string().regex(UUID_PARAM_RE);
const empty = z.object({}).strict();

/** Each route a tool calls, by its fixed template (the route client refuses anything else). */
const R = HIKU_READ_ROUTES;

function get(deps: HikuReadToolDeps, route: { method: 'GET'; template: string }, params: Record<string, string>, ctx: HikuToolContext): Promise<HikuHandlerResult> {
  return deps.routes.call(route.method, route.template, params, undefined, ctx);
}

/** hiku.status: the server-built view, re-picked field by field. */
/** Money for the model: two decimals (run 7: "0.3238" was read out as spend). */
function money(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

function shapeStatus(raw: unknown): HikuShapedResult {
  const v = (raw ?? {}) as Partial<HikuStatusView>;
  const a = v.allowance;
  const t = v.today;
  return {
    data: {
      brain_configured: v.brain_configured === true,
      login_state: typeof v.login_state === 'string' && /^[a-z_]{1,32}$/.test(v.login_state) ? v.login_state : 'unknown',
      halted: v.halted === true,
      model: typeof v.model === 'string' && /^[a-z0-9.-]{1,100}$/.test(v.model) ? v.model : null,
      effort: typeof v.effort === 'string' && /^requested: (?:low|medium|high|xhigh|max)$/.test(v.effort) ? v.effort : null,
      allowance: a
        ? {
            utilization: typeof a.utilization === 'number' ? a.utilization : null,
            resets_at: typeof a.resets_at === 'string' ? a.resets_at : null,
            using_overage: typeof a.using_overage === 'boolean' ? a.using_overage : null,
            stop_at: typeof a.stop_at === 'number' ? a.stop_at : null,
            reading: a.reading === 'missing' ? 'missing' : 'present',
          }
        : null,
      today: t
        ? {
            steps_used: t.steps_used,
            steps_limit: typeof t.steps_limit === 'number' ? t.steps_limit : null,
            usd_used: money(t.usd_used),
            usd_limit: money(t.usd_limit),
            // Review finding 7: how the day is counted, so "why am I out of budget" can be answered.
            counts: t.counts === 'usd_only' ? 'usd_only' : 'steps_and_usd',
            runs_used: typeof t.runs_used === 'number' ? t.runs_used : t.steps_used,
            usd_needed_to_start: money(t.usd_needed_to_start),
          }
        : null,
      capabilities_on: Array.isArray(v.capabilities_on) ? v.capabilities_on.filter((c) => typeof c === 'string' && /^[a-z_]{1,32}$/.test(c)) : [],
      // S4 review S4: live actions whose outcome nobody could tell yet.
      unresolved_actions: typeof v.unresolved_actions === 'number' && Number.isInteger(v.unresolved_actions) && v.unresolved_actions >= 0 ? v.unresolved_actions : 0,
    },
  };
}

export function createReadTools(deps: HikuReadToolDeps): HikuToolDefinition[] {
  return [
    {
      name: 'agents.list',
      class: 'read',
      roles: STAFF,
      capability: 'reads',
      description: 'Lists the agents you may see: id, title, agent name, bot type, kind, live status, question count. Optional query on the title or agent name (case and punctuation ignored, every word in any order, word starts are enough) and live-only filter. At most 50.',
      input: z.object({ query: z.string().trim().min(1).max(100).optional(), live_only: z.boolean().optional() }).strict(),
      label: 'Reading the agents',
      handler: (_args, ctx) => get(deps, R.rolesList, {}, ctx),
      shaper: (raw, args) => shapeAgentsList(raw, args as { query?: string; live_only?: boolean }),
    },
    {
      name: 'agents.get',
      class: 'read',
      roles: STAFF,
      capability: 'reads',
      description: 'Reads one agent: title, agent name, bot type, interest check, skill count, questions with their part status. The JD excerpt, the instructions, the skills and the question texts come as untrusted text. Live status is in agents.list.',
      input: z.object({ role_id: roleId }).strict(),
      label: 'Reading the agent',
      handler: async (args: { role_id: string }, ctx) => {
        const role = await get(deps, R.roleGet, { id: args.role_id }, ctx);
        if (role.status !== 'ok') return role;
        const parts = await get(deps, R.roleQuestionParts, { id: args.role_id }, ctx);
        // A 429 or the per-turn cap still stops the turn; any other parts failure just reads "unavailable".
        if (parts.status === 'rate_limited' || (parts.status === 'failed' && parts.code === 'loopback_limit')) return parts;
        return { status: 'ok', httpStatus: role.httpStatus, raw: { role: role.raw, parts: parts.status === 'ok' ? parts.raw : null } };
      },
      shaper: (raw) => shapeAgent(raw),
    },
    {
      name: 'scorecard.get',
      class: 'read',
      roles: STAFF,
      capability: 'reads',
      description: "Reads an agent's active scorecard: version, metrics and weights in percent. Metric instructions come as untrusted text. scorecard is null when the agent has none.",
      input: z.object({ role_id: roleId }).strict(),
      label: 'Reading the scorecard',
      handler: (args: { role_id: string }, ctx) => get(deps, R.roleScorecard, { roleId: args.role_id }, ctx),
      shaper: (raw, args) => shapeScorecard(raw, args as { role_id: string }),
    },
    {
      name: 'scorebar.list_metrics',
      class: 'read',
      roles: ADMIN,
      capability: 'reads',
      description: 'Lists the Scorebar metric library: id, key, name; descriptions come as untrusted text. Admins only: for an interviewer, a scorecard is an admin step.',
      input: empty,
      label: 'Reading the metric library',
      handler: (_args, ctx) => get(deps, R.scorecardMetrics, {}, ctx),
      shaper: (raw) => shapeMetricLibrary(raw),
    },
    {
      name: 'phone.health',
      class: 'read',
      roles: STAFF,
      capability: 'reads',
      description: "Christy's calling pipeline health: switches, halt (with cleared_by, as in phone.halt_state), calling window, concurrency, engagements by state, appointments, runtime, and reason codes.",
      input: empty,
      label: "Checking Christy's health",
      handler: (_args, ctx) => get(deps, R.phoneHealth, {}, ctx),
      shaper: (raw) => shapePhoneHealth(raw),
    },
    {
      name: 'phone.halt_state',
      class: 'read',
      roles: STAFF,
      capability: 'reads',
      description: "Whether Christy's calling is halted, the halt reason code, and cleared_by: who can clear it (hiku_card_or_mission_control for an operator pause only; phone_halt_runbook for every other reason, which neither Hiku nor Mission Control clears).",
      input: empty,
      label: 'Checking the calling halt',
      handler: (_args, ctx) => get(deps, R.phoneHaltState, {}, ctx),
      shaper: (raw) => shapePhoneHaltState(raw),
    },
    {
      name: 'ashby.health',
      class: 'read',
      roles: STAFF,
      capability: 'reads',
      description: 'Ashby Live Jobs integration health: status, reason codes, switches, backlog and failing operation counts, resume scanner readiness.',
      input: empty,
      label: 'Checking Ashby Live Jobs',
      handler: (_args, ctx) => get(deps, R.ashbyHealth, {}, ctx),
      shaper: (raw) => shapeAshbyHealth(raw),
    },
    {
      name: 'ashby.list_mappings',
      class: 'read',
      roles: STAFF,
      capability: 'reads',
      description: 'Lists Ashby job mappings: mapping id, Ashby job id, agent id, paused or live, kind, stages. Optional filter by agent. Labels come as untrusted text. At most 100.',
      input: z.object({ role_id: roleId.optional() }).strict(),
      label: 'Reading the Ashby mappings',
      handler: (_args, ctx) => get(deps, R.ashbyMappings, {}, ctx),
      shaper: (raw, args) => shapeAshbyMappings(raw, args as { role_id?: string }),
    },
    {
      name: 'hiku.status',
      class: 'read',
      roles: STAFF,
      capability: 'reads',
      description: "Hiku's own state: brain configured, Claude sign-in state, halt, model, requested effort, allowance used, today's usage for you, which capabilities are on. today.counts says how the day is counted: steps_and_usd (model steps and USD) or usd_only (USD only; one model run per question in runs_used, two when a chat's memory was rebuilt); a new question needs usd_needed_to_start of the day left.",
      input: empty,
      label: 'Checking my own status',
      handler: async (_args, ctx) => ({ status: 'ok', raw: await deps.status(ctx) }),
      shaper: (raw) => shapeStatus(raw),
    },
  ];
}
