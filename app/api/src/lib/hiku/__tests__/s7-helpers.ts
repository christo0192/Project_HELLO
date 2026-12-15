/**
 * Shared test doubles for the S7 tests (monitoring reads, reports, digest): a tool-call recorder, a
 * one-call executor through the real registry checks, a loopback route client over a fake fetch,
 * and fixture values that look like candidate personal data (built at run time; no literal address).
 */

import { expect, vi } from 'vitest';
import { HikuRouteClient, type HikuRouteSpec } from '../route-client.js';
import {
  executeToolCall,
  HikuTurnToolLimits,
  type HikuStaffRole,
  type HikuToolCallRow,
  type HikuToolRecorder,
  type HikuToolRegistry,
} from '../tools/registry.js';
import type { HikuGroundingView } from '../guards/grounding.js';

export const AT = String.fromCharCode(64);
export const USER = '11111111-1111-4111-8111-111111111111';
export const OTHER_USER = '22222222-2222-4222-8222-222222222222';
export const CONV = '33333333-3333-4333-8333-333333333333';
export const CAND = '88888888-8888-4888-8888-888888888888';
export const ROLE = '44444444-4444-4444-8444-444444444444';
export const JOB = '66666666-6666-4666-8666-666666666666';

/** Values that must never reach the model. */
export const PII = {
  name: 'Priya Sharma',
  email: `priya.sharma${AT}example.com`,
  phone: '+91 98765 43210',
  resume: 'RESUME-BODY-TEXT worked at Acme',
  transcript: 'TRANSCRIPT-BODY candidate said hello',
  summary: 'SUMMARY-BY-SCORER she was confident',
  rationale: 'RATIONALE-BY-SCORER strong closing',
  label: 'LABEL-WRITTEN-BY-STAFF Senior Sales',
  reason: 'REASON-WRITTEN-BY-STAFF moved by Rahul',
};
export const PII_MARKERS = ['Priya', 'Sharma', `priya.sharma${AT}`, 'example.com', '98765', 'RESUME-BODY', 'TRANSCRIPT-BODY', 'SUMMARY-BY', 'RATIONALE-BY', 'LABEL-WRITTEN', 'REASON-WRITTEN', 'Rahul'];

export function expectNoPii(value: unknown): void {
  const text = JSON.stringify(value);
  for (const marker of PII_MARKERS) expect(text, marker).not.toContain(marker);
}

export const CAPS = {
  reads: true, writes: false, live_edits: false, ashby_go_live: false, lexy_go_live: false, test_calls: false,
  dialler_control: false, dialler_resume: false, reports: true,
} as const;

export class Recorder implements HikuToolRecorder {
  rows: HikuToolCallRow[] = [];
  async insertToolCall(row: Parameters<HikuToolRecorder['insertToolCall']>[0]) {
    const stored = { ...row, httpStatus: null, resultSummary: null, verification: null, startedAt: 'now', finishedAt: null } as HikuToolCallRow;
    this.rows.push(stored);
    return { inserted: true, row: stored };
  }
  async finishToolCall(f: Parameters<HikuToolRecorder['finishToolCall']>[0]) {
    const r = this.rows.find((x) => x.id === f.id)!;
    Object.assign(r, { state: f.state, httpStatus: f.httpStatus ?? null, resultSummary: f.resultSummary ?? null, refusalCode: f.refusalCode ?? r.refusalCode });
    return true;
  }
  async setToolCallVerification(id: string, v: Record<string, unknown>) {
    this.rows.find((x) => x.id === id)!.verification = v;
    return true;
  }
}

export async function execute(
  registry: HikuToolRegistry,
  tool: string,
  args: unknown,
  opts: { role?: HikuStaffRole; capabilities?: Record<string, boolean>; userId?: string; conversationId?: string; turnId?: string; grounding?: HikuGroundingView; notice?: (text: string) => Promise<void> } = {},
) {
  const recorder = new Recorder();
  let n = 0;
  const role = opts.role ?? 'admin';
  const outcome = await executeToolCall({
    registry,
    limits: new HikuTurnToolLimits({ toolCallsPerStep: 3, toolCallsPerTurn: 6, liveProposalsPerTurn: 1 }),
    recorder,
    access: { role, capabilities: (opts.capabilities ?? CAPS) as never },
    call: { tool, args },
    ctx: {
      userId: opts.userId ?? USER, role, conversationId: opts.conversationId ?? CONV, turnId: opts.turnId ?? 'turn-s7', step: 1, idx: 0,
      signal: new AbortController().signal, grounding: opts.grounding, notice: opts.notice,
    },
    newId: () => `55555555-5555-4555-8555-55555555555${(n += 1) % 10}`,
  });
  return { outcome, recorder };
}

export interface FakeRoutes {
  client: HikuRouteClient;
  seen: string[];
  /** Answer for a path (without query): status and JSON body (or a function of the request URL). */
  answers: Map<string, { status: number; body: unknown | ((url: URL) => unknown) }>;
}

/** A real route client over a fake fetch; answers by path, 404 for anything not set. */
export function fakeRoutes(routes: readonly HikuRouteSpec[], turnId = 'turn-s7', userId = USER, maxPerTurn = 12): FakeRoutes {
  const seen: string[] = [];
  const answers = new Map<string, { status: number; body: unknown | ((url: URL) => unknown) }>();
  const impl = vi.fn(async (url: string | URL | Request) => {
    const u = new URL(String(url));
    seen.push(`${u.pathname}${u.search}`);
    const a = answers.get(u.pathname);
    if (!a) return Response.json({ error: 'not_found' }, { status: 404 });
    if (a.status === 429) return new Response(null, { status: 429, headers: { 'retry-after': '7' } });
    return Response.json(typeof a.body === 'function' ? (a.body as (url: URL) => unknown)(u) : a.body, { status: a.status });
  });
  const client = new HikuRouteClient({ port: 4321, maxPerTurn, fetchImpl: impl as unknown as typeof fetch, routes });
  client.openTurn(turnId, { token: ['s7', 'test', 'bearer'].join('-'), userId, clientIp: null });
  return { client, seen, answers };
}

/** Synchronous milliseconds of a function (the R51 budget is 50 ms per tool call). */
export function timeIt(fn: () => unknown): number {
  const start = process.hrtime.bigint();
  fn();
  return Number(process.hrtime.bigint() - start) / 1e6;
}
