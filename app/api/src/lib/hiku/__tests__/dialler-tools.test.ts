/**
 * M047 S10 unit tests: the dialler tools' declarations, the closed route list, the count bands and
 * the reading of /api/phone/health. No network.
 */

import { describe, expect, it } from 'vitest';
import { claimKindOf, findLiveClaims } from '../guards/claims.js';
import { HikuToolRegistry, sameAttemptScope, type HikuLiveTool } from '../tools/registry.js';
import { CLEARABLE_HALT, countBand, createDiallerTools, diallerFrom, HALT_PRECEDENCE, HIKU_DIALLER_ROUTE_LIST } from '../tools/dialler-tools.js';

const tools = createDiallerTools({ routes: { call: async () => ({ status: 'ok', raw: {} }) } });
const byName = new Map(tools.map((t) => [t.name, t as HikuLiveTool]));

describe('declarations', () => {
  it('two live admin tools on their own switches, with fixed buttons, read-backs and claim kinds', () => {
    expect(new HikuToolRegistry(tools).size).toBe(2);
    expect(byName.get('dialler.pause_all')).toMatchObject({
      class: 'live', roles: ['admin'], capability: 'dialler_control', confirmLabel: 'Halt all calls', claimKinds: ['pause'], watchKinds: ['pause', 'job_pause'],
      materialFields: ['halted', 'halt_reason_in_force', 'requested_reason', 'in_progress_band'], unresolvedBlocks: false, checkWhere: 'the Phone page',
    });
    expect(byName.get('dialler.resume')).toMatchObject({
      class: 'live', roles: ['admin'], capability: 'dialler_resume', confirmLabel: 'Resume calling', claimKinds: ['resume'],
      materialFields: ['halted', 'halt_reason_in_force', 'waiting_band'], checkWhere: 'the Phone page',
    });
    expect(byName.get('dialler.resume')?.unresolvedBlocks).toBeUndefined();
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
    const access = { role: 'admin' as const, capabilities: { reads: true, writes: false, live_edits: false, ashby_go_live: false, lexy_go_live: false, test_calls: false, dialler_control: true, dialler_resume: true } };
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
