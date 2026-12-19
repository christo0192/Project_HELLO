/**
 * candidates.search on the evaluation's fixture list (scripts/hiku-eval/fixture-routes.ts): the fixture
 * understands the keys the tool now sends (scorecard window, rubric ticks, page) as the real list reads
 * them, so a case written for the filters runs offline. No network, no model.
 */

import { describe, expect, it } from 'vitest';
import { FixtureRouteClient, istToday } from '../../../../scripts/hiku-eval/fixture-routes.js';
import { createCandidateTools } from '../tools/candidate-tools.js';
import { HikuToolRegistry, type HikuToolContext } from '../tools/registry.js';

const USER = '0e0e0e0e-0000-4000-8000-00000000e7a3';
const JOB = 'ffffffff-6666-4666-8666-000000000001';
const DAY_MS = 24 * 60 * 60 * 1000;

let seq = 0;
async function search(args: Record<string, unknown>) {
  const routes = new FixtureRouteClient({ maxPerTurn: 12 });
  seq += 1;
  const turnId = `search-${seq}`;
  routes.openTurn(turnId, USER);
  const ctx: HikuToolContext = { userId: USER, role: 'admin', conversationId: 'c', turnId, step: 1, idx: 0, callId: '9d0c3a52-6a0e-4e55-9a51-6c1f1d2e3f60', signal: new AbortController().signal };
  const def = new HikuToolRegistry(createCandidateTools({ routes })).get('candidates.search')!;
  const result = await def.handler(args, ctx);
  expect(result.status).toBe('ok');
  const shaped = def.shaper((result as { raw: unknown }).raw, args);
  const data = shaped.data as { total: number; page: number; pages: number; candidates: Array<{ name: string | null }> };
  return { data, names: data.candidates.map((c) => c.name) };
}

describe('candidates.search on the fixture list', () => {
  it('a rubric tick keeps the candidates rated at those levels under the current definition, for a job', async () => {
    // closing: Avery 4, Jordan 4, Riley 2; Sam's 1 was given under an earlier definition, which never counts.
    expect((await search({ job_id: JOB, rubric: [{ key: 'closing', levels: [3, 4] }] })).names.sort()).toEqual(['Avery Example', 'Jordan Sample']);
    expect((await search({ job_id: JOB, rubric: [{ key: 'closing', levels: [1, 2] }] })).names).toEqual(['Riley Placeholder']);
    // several metrics must all match
    expect((await search({ job_id: JOB, rubric: [{ key: 'closing', levels: [4] }, { key: 'product_knowledge', levels: [3, 4] }] })).names).toEqual(['Jordan Sample']);
  });

  it('the scorecard window is in IST days, inclusive', async () => {
    const today = istToday();
    const yesterday = istToday(Date.now() - DAY_MS);
    expect((await search({ job_id: JOB, scored_from: today, scored_to: today })).names.sort()).toEqual(['Avery Example', 'Jordan Sample']);
    expect((await search({ job_id: JOB, scored_from: yesterday, scored_to: yesterday })).names.sort()).toEqual(['Riley Placeholder', 'Sam Testcase']);
    expect((await search({ job_id: JOB, scored_from: yesterday, scored_to: today, rubric: [{ key: 'closing', levels: [4] }] })).names.sort()).toEqual(['Avery Example', 'Jordan Sample']);
  });

  it('a page past the last one is empty with the same total; page 1 holds everything the job has', async () => {
    const one = await search({ job_id: JOB, limit: 50 });
    expect(one.data).toMatchObject({ page: 1, pages: 1 });
    expect(one.data.total).toBeGreaterThanOrEqual(5);
    const two = await search({ job_id: JOB, page: 2, limit: 50 });
    expect(two.data).toMatchObject({ page: 2, total: one.data.total });
    expect(two.names).toEqual([]);
  });
});
