/**
 * The Candidates groups and date filters (owner, 2026-12-16): the shared group cases (the same json the
 * API tests), the row's group from the server's field or, on an older API, worked out from the row; the
 * sum-to-total rule; toggling; the address (`group=`, `added=`, `scored=`, `ashby=` no longer read); and
 * India-day presets.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Candidate } from '../../../types';
import { candidateGroupOf } from '../candidate-group';
import {
  CANDIDATE_GROUP_ORDER,
  candidateRowGroup,
  countGroups,
  groupCountsFromServer,
  matchesGroupAndStatus,
  orderedSubs,
  parseGroups,
  rowsCarryGroup,
  toggleGroup,
} from '../candidateGroupView';
import {
  dateFilterLabel,
  matchesDateFilter,
  parseDateFilter,
  resolveDateFilter,
} from '../candidateDates';
import {
  buildCandidateSearch,
  EMPTY_CANDIDATE_FILTERS,
  hasActiveFilters,
  matchesCandidateFilters,
  panelFilterCount,
  parseCandidateFilters,
} from '../candidateFilters';
import { serverFilterParams } from '../../../lib/candidate-list-server';

interface GroupCase {
  status: string | null;
  status_key: string | null;
  latest_recommendation: string | null;
  ashby_position: string | null;
  group: string;
  sub: string | null;
}
const cases = JSON.parse(
  readFileSync(resolve(process.cwd(), 'src/components/talent/candidate-group.cases.json'), 'utf8'),
) as { cases: GroupCase[] };

const cand = (over: Partial<Candidate> = {}): Candidate => ({
  id: 'c1',
  name: 'A',
  email: null,
  phone_e164: null,
  phone_valid: false,
  skills: [],
  experience_years: null,
  status: 'new',
  role_id: null,
  created_at: '2026-12-10T06:00:00.000Z',
  ...over,
} as Candidate);

/** 16 Dec 2026, 10:00 IST. */
const NOW = Date.parse('2026-12-16T04:30:00.000Z');

describe('the shared group cases', () => {
  it.each(cases.cases.map((c) => [`${String(c.status)} / ${String(c.status_key)} / ${String(c.latest_recommendation)} / ${String(c.ashby_position)}`, c] as const))(
    '%s', (_label, c) => {
      expect(candidateGroupOf(c)).toEqual({ group: c.group, sub: c.sub });
    },
  );
});

describe("a row's group", () => {
  it("reads the server's field when it is there, with Disconnected's sub-status", () => {
    expect(candidateRowGroup(cand({ group: 'hired', status: 'queued' }))).toEqual({ group: 'hired', sub: null });
    expect(candidateRowGroup(cand({ group: 'disconnected', group_sub: 'archived_unscreened' }))).toEqual({ group: 'disconnected', sub: 'archived_unscreened' });
    // A Disconnected row without its sub falls back to the status key.
    expect(candidateRowGroup(cand({ group: 'disconnected', group_sub: null, status: 'queued', phone_state: 'opted_out' }))).toEqual({ group: 'disconnected', sub: 'opted_out' });
    // A sub on any other group is dropped.
    expect(candidateRowGroup(cand({ group: 'select', group_sub: 'phone_failed' }))).toEqual({ group: 'select', sub: null });
  });

  it('works it out on an older API (no group field), the TA decision standing in for Ashby', () => {
    expect(candidateRowGroup(cand({ status: 'queued', phone_state: 'abandoned_no_answer' }))).toEqual({ group: 'no_response', sub: null });
    expect(candidateRowGroup(cand({ status: 'queued', phone_state: 'abandoned_no_answer', phone_state_reason: 'pre_consent_hangup_limit' })))
      .toEqual({ group: 'disconnected', sub: 'abandoned_hung_up' });
    expect(candidateRowGroup(cand({ status: 'screened', latest_recommendation: 'hold' }))).toEqual({ group: 'borderline', sub: null });
    expect(candidateRowGroup(cand({ status: 'screened', latest_recommendation: 'advance', ta_decision: 'accepted' }))).toEqual({ group: 'advanced', sub: null });
    expect(candidateRowGroup(cand({ status: 'screened', latest_recommendation: 'advance', ta_decision: 'rejected' }))).toEqual({ group: 'select', sub: null });
    expect(candidateRowGroup(cand({ status: 'consent_declined' }))).toEqual({ group: 'disconnected', sub: 'consent_declined' });
    // An unknown group name from the server is not trusted: worked out instead.
    expect(candidateRowGroup(cand({ group: 'bogus', status: 'new' }))).toEqual({ group: 'in_process', sub: null });
  });

  it('rowsCarryGroup needs every row', () => {
    expect(rowsCarryGroup([])).toBe(false);
    expect(rowsCarryGroup([cand({ group: 'select' }), cand({ group: 'hired' })])).toBe(true);
    expect(rowsCarryGroup([cand({ group: 'select' }), cand()])).toBe(false);
  });
});

describe('the counts add up', () => {
  const rows = [
    cand({ status: 'new' }),
    cand({ status: 'queued', phone_state: 'abandoned_no_answer' }),
    cand({ status: 'queued', phone_state: 'failed' }),
    cand({ status: 'queued', phone_state: 'cancelled' }),
    cand({ status: 'screened', latest_recommendation: 'advance' }),
    cand({ status: 'rejected' }),
    cand({ group: 'hired' }),
  ];

  it('every row in exactly one group: the eight sum to the rows, the reasons to Disconnected', () => {
    const counted = countGroups(rows);
    expect(Object.keys(counted.counts)).toEqual([...CANDIDATE_GROUP_ORDER]);
    expect(Object.values(counted.counts).reduce((a, b) => a + b, 0)).toBe(rows.length);
    expect(counted.total).toBe(rows.length);
    expect(counted.counts).toMatchObject({ in_process: 1, no_response: 1, disconnected: 2, select: 1, reject: 1, hired: 1, advanced: 0 });
    expect([...counted.subs.values()].reduce((a, b) => a + b, 0)).toBe(counted.counts.disconnected);
  });

  it("the server's counts are drawn only when they add up", () => {
    const ok = groupCountsFromServer({ select: 2, disconnected: 3 }, { phone_failed: 1, opted_out: 2 }, 5);
    expect(ok?.total).toBe(5);
    expect(ok?.counts.in_process).toBe(0);
    expect(ok?.subs.get('opted_out')).toBe(2);
    expect(groupCountsFromServer({ select: 2 }, {}, 3)).toBeNull();
    expect(groupCountsFromServer({ bogus: 2 }, {}, 2)).toBeNull();
    expect(groupCountsFromServer(undefined, undefined, undefined)).toBeNull();
    // Reasons that do not add up to Disconnected are left out, never drawn wrong.
    expect(groupCountsFromServer({ disconnected: 3 }, { phone_failed: 1 }, 3)?.subs.size).toBe(0);
  });

  it('orders reasons biggest first, a chosen empty one kept', () => {
    expect(orderedSubs(new Map([['phone_failed', 1], ['opted_out', 4]]), ['wrong_number'])).toEqual([
      ['opted_out', 4],
      ['phone_failed', 1],
      ['wrong_number', 0],
    ]);
  });
});

describe('the group filter and the status filter', () => {
  const failed = cand({ status: 'queued', phone_state: 'failed' });
  const selectFailed = cand({ status: 'screened', latest_recommendation: 'advance', phone_state: 'failed' });
  const archived = cand({ group: 'disconnected', group_sub: 'archived_unscreened', status: 'queued' });
  const queued = cand({ status: 'queued' });

  it('no group: a status is the status key, or a Disconnected reason', () => {
    expect(matchesGroupAndStatus(queued, [], ['queued'])).toBe(true);
    expect(matchesGroupAndStatus(failed, [], ['queued'])).toBe(false);
    expect(matchesGroupAndStatus(archived, [], ['archived_unscreened'])).toBe(true);
  });

  it('groups chosen: a status narrows Disconnected only', () => {
    expect(matchesGroupAndStatus(failed, ['disconnected'], ['phone_failed'])).toBe(true);
    expect(matchesGroupAndStatus(archived, ['disconnected'], ['phone_failed'])).toBe(false);
    expect(matchesGroupAndStatus(selectFailed, ['select', 'disconnected'], ['phone_failed'])).toBe(true);
    expect(matchesGroupAndStatus(queued, ['select', 'disconnected'], ['phone_failed'])).toBe(false);
    expect(matchesGroupAndStatus(queued, ['in_process'], [])).toBe(true);
  });

  it('a press toggles; statuses that are not reasons go, reasons go with Disconnected', () => {
    const isSub = (key: string) => ['phone_failed', 'archived_unscreened'].includes(key);
    expect(toggleGroup({ groups: [], statuses: ['queued'] }, 'select', isSub)).toEqual({ groups: ['select'], statuses: [] });
    expect(toggleGroup({ groups: ['select'], statuses: [] }, 'select', isSub)).toEqual({ groups: [], statuses: [] });
    expect(toggleGroup({ groups: ['hired'], statuses: [] }, 'select', isSub)).toEqual({ groups: ['select', 'hired'], statuses: [] });
    expect(toggleGroup({ groups: ['disconnected'], statuses: ['phone_failed'] }, 'select', isSub)).toEqual({ groups: ['select', 'disconnected'], statuses: ['phone_failed'] });
    expect(toggleGroup({ groups: ['select', 'disconnected'], statuses: ['phone_failed'] }, 'disconnected', isSub)).toEqual({ groups: ['select'], statuses: [] });
  });
});

describe('the address', () => {
  it('reads and writes group, added and scored; drops what it cannot read', () => {
    const f = parseCandidateFilters(new URLSearchParams('group=hired,bogus,select&added=7d&scored=2026-12-01..2026-12-05&status=archived_unscreened,queued'));
    expect(f.groups).toEqual(['select', 'hired']);
    expect(f.added).toEqual({ kind: 'preset', preset: '7d' });
    expect(f.scored).toEqual({ kind: 'range', from: '2026-12-01', to: '2026-12-05' });
    expect(f.statuses).toEqual(['queued', 'archived_unscreened']);
    expect(buildCandidateSearch(f).toString()).toBe('status=queued%2Carchived_unscreened&group=select%2Chired&added=7d&scored=2026-12-01..2026-12-05');
    expect(hasActiveFilters({ ...EMPTY_CANDIDATE_FILTERS, added: { kind: 'preset', preset: 'today' } })).toBe(true);
    expect(panelFilterCount({ ...EMPTY_CANDIDATE_FILTERS, groups: ['select', 'reject'] })).toBe(2);
    for (const bad of ['yesterdays', '2026-12-05..2026-12-01', '2026-02-30..2026-03-01', '2026-12-01', '', '0202-12-01..2026-12-05', '1999-01-01..2026-12-01']) {
      expect(parseDateFilter(bad)).toBeNull();
    }
  });

  it('no longer reads ashby=active|paused (the box is gone)', () => {
    expect(parseCandidateFilters(new URLSearchParams('ashby=active')).jobState).toBeNull();
    expect(buildCandidateSearch(parseCandidateFilters(new URLSearchParams('ashby=paused&status=queued'))).toString()).toBe('status=queued');
  });

  it('the server gets IST day bounds for the date filters, never the preset words', () => {
    const f = parseCandidateFilters(new URLSearchParams('group=select&added=7d&scored=yesterday&q=ann'));
    const params = serverFilterParams(f, NOW);
    expect(params.get('added_from')).toBe('2026-12-10');
    expect(params.get('added_to')).toBe('2026-12-16');
    expect(params.get('scored_from')).toBe('2026-12-15');
    expect(params.get('scored_to')).toBe('2026-12-15');
    expect(params.has('added')).toBe(false);
    expect(params.has('ashby')).toBe(false);
    expect([...params.keys()].at(-1)).toBe('q');
  });
});

describe('India days', () => {
  it('presets: today, yesterday, the last 7 and 30 days, by the IST calendar', () => {
    expect(resolveDateFilter({ kind: 'preset', preset: 'today' }, NOW)).toEqual({ from: '2026-12-16', to: '2026-12-16' });
    expect(resolveDateFilter({ kind: 'preset', preset: 'yesterday' }, NOW)).toEqual({ from: '2026-12-15', to: '2026-12-15' });
    expect(resolveDateFilter({ kind: 'preset', preset: '7d' }, NOW)).toEqual({ from: '2026-12-10', to: '2026-12-16' });
    expect(resolveDateFilter({ kind: 'preset', preset: '30d' }, NOW)).toEqual({ from: '2026-11-17', to: '2026-12-16' });
    // 23:00 UTC on the 15th is already the 16th in India.
    const lateUtc = Date.parse('2026-12-15T23:00:00.000Z');
    expect(resolveDateFilter({ kind: 'preset', preset: 'today' }, lateUtc)).toEqual({ from: '2026-12-16', to: '2026-12-16' });
  });

  it('matches by the IST day of the instant, both ends included; no instant never matches', () => {
    const range = { kind: 'range', from: '2026-12-10', to: '2026-12-12' } as const;
    expect(matchesDateFilter('2026-12-09T18:30:00.000Z', range, NOW)).toBe(true); // 00:00 IST on the 10th
    expect(matchesDateFilter('2026-12-09T18:29:59.000Z', range, NOW)).toBe(false);
    expect(matchesDateFilter('2026-12-12T18:29:59.000Z', range, NOW)).toBe(true); // 23:59 IST on the 12th
    expect(matchesDateFilter(null, range, NOW)).toBe(false);
    expect(matchesDateFilter(null, null, NOW)).toBe(true);
  });

  it('a null scorecard time never matches Scorecard date; Date added reads created_at', () => {
    const f = { ...EMPTY_CANDIDATE_FILTERS, scored: { kind: 'preset', preset: '30d' } as const };
    expect(matchesCandidateFilters(cand({ scorecard_at: null }), f, { now: NOW })).toBe(false);
    expect(matchesCandidateFilters(cand({ scorecard_at: '2026-12-15T10:00:00.000Z' }), f, { now: NOW })).toBe(true);
    // Rows without the field (an older API): not applied.
    expect(matchesCandidateFilters(cand(), f, { now: NOW, scoredAvailable: false })).toBe(true);
    const added = { ...EMPTY_CANDIDATE_FILTERS, added: { kind: 'preset', preset: 'today' } as const };
    expect(matchesCandidateFilters(cand({ created_at: '2026-12-16T01:00:00.000Z' }), added, { now: NOW })).toBe(true);
    expect(matchesCandidateFilters(cand({ created_at: '2026-12-15T17:00:00.000Z' }), added, { now: NOW })).toBe(false);
  });

  it('labels', () => {
    expect(dateFilterLabel({ kind: 'preset', preset: '7d' })).toBe('Last 7 days');
    expect(dateFilterLabel({ kind: 'range', from: '2026-12-05', to: '2026-12-05' })).toBe('5 Dec 2026');
    expect(dateFilterLabel({ kind: 'range', from: '2026-12-01', to: '2026-12-05' })).toBe('1 – 5 Dec 2026');
    expect(dateFilterLabel({ kind: 'range', from: '2026-11-28', to: '2026-12-05' })).toBe('28 Nov – 5 Dec 2026');
    expect(dateFilterLabel({ kind: 'range', from: '2025-12-28', to: '2026-01-03' })).toBe('28 Dec 2025 – 3 Jan 2026');
  });
});

describe('parseGroups', () => {
  it('keeps the bar order', () => {
    expect(parseGroups('hired,in_process')).toEqual(['in_process', 'hired']);
    expect(parseGroups(null)).toEqual([]);
  });
});
