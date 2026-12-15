/**
 * M047 S10 unit tests: the dialler tools' declarations, the closed route list, the count bands and
 * the reading of /api/phone/health. No network.
 */

import { describe, expect, it } from 'vitest';
import { claimKindOf, findLiveClaims } from '../guards/claims.js';
import { HIKU_STOP_CALL_TOOLS, HikuToolRegistry, sameAttemptScope, type HikuLiveTool } from '../tools/registry.js';
import { createGoLiveTools } from '../tools/go-live-tools.js';
import { CLEARABLE_HALT, countBand, createDiallerTools, diallerFrom, HALT_PRECEDENCE, haltRank, HIKU_DIALLER_ROUTE_LIST } from '../tools/dialler-tools.js';
import { checkClaims, findLiveClaims as find } from '../guards/claims.js';

const tools = createDiallerTools({ routes: { call: async () => ({ status: 'ok', raw: {} }) } });
const byName = new Map(tools.map((t) => [t.name, t as HikuLiveTool]));

describe('declarations', () => {
  it('two live admin tools on their own switches, with fixed buttons, read-backs and claim kinds', () => {
    expect(new HikuToolRegistry(tools).size).toBe(2);
    expect(byName.get('dialler.pause_all')).toMatchObject({
      class: 'live', roles: ['admin'], capability: 'dialler_control', confirmLabel: 'Halt all calls', claimKinds: ['pause'], watchKinds: ['pause', 'job_pause'],
      materialFields: ['requested_reason'], unresolvedBlocks: false, auditFailOpen: true, checkWhere: 'Mission Control',
    });
    expect(byName.get('dialler.resume')).toMatchObject({
      class: 'live', roles: ['admin'], capability: 'dialler_resume', confirmLabel: 'Resume calling', claimKinds: ['resume'],
      materialFields: ['halted', 'halt_reason_in_force', 'waiting_band'], checkWhere: 'Mission Control',
    });
    expect(byName.get('dialler.resume')?.unresolvedBlocks).toBeUndefined();
    expect(byName.get('dialler.resume')?.auditFailOpen).toBeUndefined();
    expect(byName.get('dialler.resume')?.pendingTtlSeconds).toBe(120);
    expect(byName.get('dialler.pause_all')?.pendingTtlSeconds).toBeUndefined();
    for (const t of tools) expect(t.verify?.reads).toBe(1);
  });

  it('an unresolved halt never blocks another; an unresolved resume does', () => {
    expect(sameAttemptScope(byName.get('dialler.pause_all'), { reason: 'operator_pause' }, { reason: 'operator_pause' })).toBe(false);
    expect(sameAttemptScope(byName.get('dialler.resume'), { halt_reason: 'operator_pause' }, { halt_reason: 'operator_pause' })).toBe(true);
  });

  it('only the two halt routes; only an operator pause is clearable; 0110\'s order', () => {
    expect(HIKU_DIALLER_ROUTE_LIST.map((r) => `${r.method} ${r.template}`)).toEqual(['POST /api/phone/halt', 'POST /api/phone/halt/clear']);
    expect(CLEARABLE_HALT).toBe('operator_pause');
    expect(HALT_PRECEDENCE).toEqual(['operator_pause', 'cost_control', 'provider_incident', 'legal_hold', 'emergency_stop']);
  });

  it('strict inputs: a reason off the closed list or an extra key is refused', () => {
    const registry = new HikuToolRegistry(tools);
    const access = { role: 'admin' as const, capabilities: { reads: true, writes: false, live_edits: false, ashby_go_live: false, lexy_go_live: false, test_calls: false, dialler_control: true, dialler_resume: true, reports: false } };
    expect(registry.check({ tool: 'dialler.pause_all', args: { reason: 'because' } }, access)).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(registry.check({ tool: 'dialler.resume', args: { halt_reason: 'operator_pause', note: 'x' } }, access)).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(registry.check({ tool: 'dialler.resume', args: { reason: 'operator_pause' } }, access)).toMatchObject({ ok: false, code: 'invalid_args' });
  });
});

describe('counts', () => {
  it('bands: an order-of-magnitude change moves the band, a small drift does not', () => {
    expect([0, 1, 5, 6, 20, 21, 50, 51, 100, 101, 250, 251, 500, 501, 1000, 1001].map(countBand)).toEqual([
      '0', '1-5', '1-5', '6-20', '6-20', '21-50', '21-50', '51-100', '51-100', '101-250', '101-250', '251-500', '251-500', '501-1000', '501-1000', 'over_1000',
    ]);
    expect(countBand(null)).toBeNull();
  });

  it('diallerFrom: waiting = eligible + awaiting retry + scheduled + reconnecting; unreadable is null, never 0', () => {
    expect(diallerFrom({ enabled: true, admission: { halted: false, halt_reason: null }, concurrency: { live: 4 }, engagements_by_state: { eligible: 2, awaiting_retry: 3, scheduled: 1, reconnecting: 1, in_call: 4, completed: 9 } }))
      .toMatchObject({ enabled: true, halted: false, reason: null, inProgress: 4, waiting: 7 });
    expect(diallerFrom({ enabled: true, admission: null, engagements_by_state: null })).toMatchObject({ halted: null, waiting: null, inProgress: null });
    expect(diallerFrom({ admission: { halted: true, halt_reason: 'halt_unreadable' } }).reason).toBe('halt_unreadable');
    expect(diallerFrom({ admission: { halted: true, halt_reason: 'made_up' } }).reason).toBeNull();
  });
});

describe('claim kinds: calling as a whole vs one job (S10)', () => {
  it('a pause or resume that names a job is a job claim; otherwise it is about calling', () => {
    expect(claimKindOf("I've paused all calling")).toBe('pause');
    expect(claimKindOf("I've paused", "I've paused that job.")).toBe('job_pause');
    expect(claimKindOf('Dialling has resumed')).toBe('resume');
    expect(claimKindOf('has resumed', 'The job has resumed.')).toBe('live');
    expect(findLiveClaims("I've paused that job.").map((c) => c.kind)).toEqual(['job_pause']);
    expect(findLiveClaims("I've paused all calling.").map((c) => c.kind)).toEqual(['pause']);
  });
});

describe('S7 (R63), R67: only the tools that stop calls skip the unresolved block; only the halt fails open', () => {
  it('the stop-call list is exactly the halt and the job pause', () => {
    expect([...HIKU_STOP_CALL_TOOLS]).toEqual(['dialler.pause_all', 'ashby.pause_mapping']);
    const pauseJob = createGoLiveTools({ routes: { call: async () => ({ status: 'ok', raw: {} }) } }).find((t) => t.name === 'ashby.pause_mapping')!;
    expect(() => new HikuToolRegistry([pauseJob])).not.toThrow();
    expect(() => new HikuToolRegistry([{ ...pauseJob, auditFailOpen: true } as typeof pauseJob])).toThrow(/audit_fail_open_not_allowed/);
  });

  it('unresolvedBlocks false or auditFailOpen on any other tool is a registration error', () => {
    const resume = byName.get('dialler.resume')!;
    expect(() => new HikuToolRegistry([{ ...resume, unresolvedBlocks: false }])).toThrow(/unresolved_blocks_not_allowed/);
    expect(() => new HikuToolRegistry([{ ...resume, auditFailOpen: true }])).toThrow(/audit_fail_open_not_allowed/);
    expect(() => new HikuToolRegistry([{ ...resume, pendingTtlSeconds: 5 }])).toThrow(/pending_ttl_invalid/);
  });

  it('haltRank follows 0110; anything else ranks below every reason', () => {
    expect(['operator_pause', 'cost_control', 'provider_incident', 'legal_hold', 'emergency_stop'].map(haltRank)).toEqual([0, 1, 2, 3, 4]);
    expect(haltRank('halt_unreadable')).toBe(-1);
    expect(haltRank(null)).toBe(-1);
  });
});

describe('M4: a quantifier means calling as a whole; a singular determiner or a name means one job', () => {
  it.each([
    ["I've halted calling for every job.", 'pause'],
    ["I've paused calling across all jobs.", 'pause'],
    ["I've paused calling for each job.", 'pause'],
    // Mutation survivor 15: a determiner within reach of the noun, but a quantifier before it.
    ["I've halted the calling for every job.", 'pause'],
    ["I've paused the dialler for every job.", 'pause'],
    ["I've paused that job.", 'job_pause'],
    ["I've paused the Delhi job.", 'job_pause'],
    ["I've paused Sales Advisor's mapping.", 'job_pause'],
  ])('%s -> %s', (sentence, kind) => {
    expect(find(sentence).map((c) => c.kind)).toEqual([kind]);
  });

  it('both directions: a verified job pause never unlocks calling-wide; a verified resume unlocks "for every live job"', () => {
    expect(checkClaims("I've halted calling for every job.", { unlocked: new Set(['job_pause'] as const) }).ok).toBe(false);
    expect(checkClaims("I've resumed calling for every live job.", { unlocked: new Set(['resume'] as const) }).ok).toBe(true);
  });
});

describe('M5: the ordinary ways of saying calling is stopped are claims only while a pause card is unresolved', () => {
  const STOPPED = [
    'Calling is stopped.', 'Calls are halted.', 'Calling is halted.', 'Calling is paused.', 'Everything is halted.', 'Christy is paused.',
    "Christy's calling is halted.", 'All calls are on hold now.', 'Christy is no longer calling anyone.', 'Done, calling is halted for every job.',
    'Halted for every job.', 'Nobody will be called now.', 'Christy is off.',
  ];
  it.each(STOPPED)('%s', (sentence) => {
    expect(find(sentence, { stateful: new Set(['pause', 'job_pause'] as const) }).map((c) => c.kind)).toEqual(['pause']);
    expect(find(sentence)).toEqual([]);
    expect(find(sentence, { stateful: new Set(['live'] as const) })).toEqual([]);
  });
});
