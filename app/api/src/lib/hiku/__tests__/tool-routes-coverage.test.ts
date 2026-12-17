/**
 * Every registered Hiku tool, through the REAL route client (fake fetch, nothing leaves the process), with
 * minimal and with full arguments: no call a tool makes may be refused by the client itself (a route not in
 * the list, a query key or value shape the route's spec does not declare, a body on a GET). Such a refusal
 * means the tool can never work in production: `changes.list` once sent a query its route spec did not
 * declare, and every call failed before reaching the server.
 *
 * Arguments are made from each tool's own input schema: required fields only, then every field. A tool whose
 * schema this generator cannot satisfy is listed (and the list is pinned, so a new one is noticed).
 */

import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { HikuRouteClient } from '../route-client.js';
import { createHikuToolSet, HIKU_ALL_TOOL_ROUTES } from '../tools/tool-set.js';
import type { HikuToolContext, HikuToolDefinition } from '../tools/registry.js';

/** The codes the route client answers before any request leaves: a tool / route-spec mismatch. */
const CLIENT_REFUSALS = new Set(['route_not_allowed', 'invalid_route_param', 'invalid_args', 'invalid_route_body', 'request_body_too_large']);

const USER = '11111111-1111-4111-8111-111111111111';
const TURN = 'turn-coverage';

/** Candidate values for a string field, tried in order until the field's schema accepts one. */
const STRINGS = [
  'a0000000-0000-4000-8000-000000000001', '2026-12-10', '2026-12-10T05:00:00.000Z', 'ashby.pause_mapping', 'operator_pause',
  'select', 'advance', 'enabled', 'phone', 'day', 'today', 'Asha Example', 'abc', 'a', 'x'.repeat(12), 'Sales Program Advisor',
];
const NUMBERS = [1, 5, 10, 50, 0, 0.5, 100];

type Def = { type?: string; innerType?: z.ZodType; shape?: Record<string, z.ZodType>; options?: z.ZodType[] | unknown[]; element?: z.ZodType; entries?: Record<string, unknown>; values?: unknown[]; in?: z.ZodType; schema?: z.ZodType; getter?: () => z.ZodType };
const defOf = (s: z.ZodType): Def => ((s as unknown as { _zod?: { def?: Def } })._zod?.def ?? (s as unknown as { _def?: Def })._def ?? {}) as Def;

function sample(s: z.ZodType, full: boolean, depth = 0): { ok: true; value: unknown } | { ok: false } {
  if (depth > 6) return { ok: false };
  const d = defOf(s);
  const accept = (v: unknown) => (s.safeParse(v).success ? { ok: true as const, value: v } : null);
  switch (d.type) {
    case 'optional':
    case 'default':
    case 'prefault':
    case 'nullable':
    case 'readonly':
    case 'catch':
      return sample(d.innerType as z.ZodType, full, depth + 1);
    case 'pipe':
      return sample((d.in ?? d.schema) as z.ZodType, full, depth + 1);
    case 'lazy':
      return d.getter ? sample(d.getter(), full, depth + 1) : { ok: false };
    case 'object': {
      const out: Record<string, unknown> = {};
      const optionals: Array<[string, unknown]> = [];
      for (const [k, f] of Object.entries(d.shape ?? {})) {
        const optional = (f as z.ZodType).safeParse(undefined).success;
        const v = sample(f as z.ZodType, full, depth + 1);
        if (!v.ok) {
          if (optional) continue;
          return { ok: false };
        }
        if (optional && !full) optionals.push([k, v.value]);
        else out[k] = v.value;
      }
      const whole = accept(out);
      if (whole) return whole;
      // "At least one field" and similar refinements: add optional fields one at a time until it holds.
      for (const [k, v] of optionals) {
        out[k] = v;
        const a = accept(out);
        if (a) return a;
      }
      return { ok: false };
    }
    case 'array': {
      const el = sample(d.element as z.ZodType, full, depth + 1);
      if (!el.ok) return accept([]) ?? { ok: false };
      return accept([el.value]) ?? accept([el.value, el.value]) ?? { ok: false };
    }
    case 'enum': {
      const values = d.entries ? Object.values(d.entries) : [];
      for (const v of values) { const a = accept(v); if (a) return a; }
      return { ok: false };
    }
    case 'literal':
      for (const v of d.values ?? []) { const a = accept(v); if (a) return a; }
      return { ok: false };
    case 'union':
      for (const o of (d.options ?? []) as z.ZodType[]) {
        const v = sample(o, full, depth + 1);
        if (v.ok && s.safeParse(v.value).success) return v;
      }
      return { ok: false };
    case 'boolean':
      return accept(full) ?? accept(!full) ?? { ok: false };
    case 'number':
    case 'int':
      for (const n of NUMBERS) { const a = accept(n); if (a) return a; }
      return { ok: false };
    case 'string':
      for (const v of STRINGS) { const a = accept(v); if (a) return a; }
      return { ok: false };
    default: {
      for (const v of [...STRINGS, ...NUMBERS, true, {}, []]) { const a = accept(v); if (a) return a; }
      return { ok: false };
    }
  }
}

function toolsWith(client: HikuRouteClient): HikuToolDefinition[] {
  const never = async (): Promise<never> => {
    throw new Error('unused');
  };
  return createHikuToolSet({
    routes: client,
    turnMemo: () => new Map(),
    clock: () => Date.parse('2026-12-15T10:00:00.000Z'),
    status: never,
    setup: { attachments: { getAttachment: never }, linkRole: never, notify: never, candidateQuestions: never, mappingStatuses: never },
    reports: { store: { insertReport: never, getReport: never, countReportsSince: never }, postCard: async () => undefined },
    mine: { unresolvedActions: never, agentGaps: never, overdueCallbacks: never, areasOff: () => undefined, latestUserText: never, postCard: never },
    pipeline: { facts: never },
  });
}

describe('every tool\'s route calls fit their route specs (the real route client)', () => {
  it('no call is refused by the client, with minimal and with full arguments', async () => {
    const fetchImpl = (async () => Response.json({ ok: true, rows: [], data: {} })) as unknown as typeof fetch;
    const client = new HikuRouteClient({ port: 4321, maxPerTurn: 10_000, fetchImpl, routes: HIKU_ALL_TOOL_ROUTES });
    client.openTurn(TURN, { token: ['coverage', 'bearer'].join('-'), userId: USER, clientIp: null });
    const refusals: string[] = [];
    const recording = {
      call: async (...a: Parameters<HikuRouteClient['call']>) => {
        const r = await client.call(...a);
        if (r.status === 'failed' && CLIENT_REFUSALS.has(r.code)) refusals.push(`${a[0]} ${a[1]} ${JSON.stringify(a[5] ?? {})}: ${r.code}`);
        return r;
      },
    } as unknown as HikuRouteClient;
    const tools = toolsWith(recording);
    const unsampled: string[] = [];
    const ctx: HikuToolContext = { userId: USER, role: 'admin', conversationId: 'e0000000-0000-4000-8000-000000000001', turnId: TURN, step: 1, idx: 0, callId: 'f0000000-0000-4000-8000-000000000001', signal: new AbortController().signal };
    for (const tool of tools) {
      for (const full of [false, true]) {
        const args = sample(tool.input as z.ZodType, full);
        if (!args.ok) {
          if (!full) unsampled.push(tool.name);
          continue;
        }
        const parsed = (tool.input as z.ZodType).parse(args.value) as Record<string, unknown>;
        const before = refusals.length;
        for (const run of [tool.class === 'live' ? () => tool.preview(parsed as never, ctx) : null, () => tool.handler(parsed as never, ctx)]) {
          if (!run) continue;
          try {
            await run();
          } catch {
            // A handler that needs a dependency this test does not give (never) throws: only refusals count.
          }
        }
        for (const r of refusals.slice(before)) refusals[refusals.indexOf(r)] = `${tool.name} (${full ? 'full' : 'minimal'}): ${r}`;
      }
    }
    expect(refusals).toEqual([]);
    // Tools whose input this generator cannot build: pinned, so a new one is looked at.
    expect(unsampled.sort()).toEqual([]);
  });
});
