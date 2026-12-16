/**
 * Candidate groups (owner, 2026-12-16; migration 0207): the eight groups of the Candidates page are ONE
 * implementation in two byte-identical copies (the API and the web build separately). This test fails
 * the moment the copies differ by one byte, and runs the cases the web tests too
 * (candidate-group.cases.json, in the web folder) against the API's copy.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  CANDIDATE_GROUP_LABEL,
  CANDIDATE_GROUP_ORDER,
  DISCONNECTED_SUB_LABEL,
  candidateGroupOf,
  disconnectedSubLabel,
  isCandidateGroup,
} from '../lib/candidate-facts/candidate-group.js';
import { candidateStatusKeyOf } from '../lib/candidate-facts/status-key.js';

const api = fileURLToPath(new URL('../lib/candidate-facts/candidate-group.ts', import.meta.url));
const web = fileURLToPath(new URL('../../../web/src/components/talent/candidate-group.ts', import.meta.url));
const casesFile = fileURLToPath(new URL('../../../web/src/components/talent/candidate-group.cases.json', import.meta.url));

interface GroupCase {
  status: string | null;
  status_key: string | null;
  latest_recommendation: string | null;
  ashby_position: string | null;
  group: string;
  sub: string | null;
}

describe('the two copies of candidate-group.ts', () => {
  it('are byte-identical', () => {
    const a = readFileSync(api);
    const b = readFileSync(web);
    expect(a.length).toBeGreaterThan(1000);
    expect(a.equals(b), 'app/api/src/lib/candidate-facts/candidate-group.ts and app/web/src/components/talent/candidate-group.ts differ: copy one over the other').toBe(true);
  });

  it('import nothing (so each compiles alone in its package)', () => {
    expect(readFileSync(api, 'utf8')).not.toMatch(/^\s*import\s/m);
  });
});

describe('the shared cases, against the API copy', () => {
  const { cases } = JSON.parse(readFileSync(casesFile, 'utf8')) as { cases: GroupCase[] };

  it('has the cases, and every group and every rule is among them', () => {
    expect(cases.length).toBeGreaterThanOrEqual(30);
    for (const g of CANDIDATE_GROUP_ORDER) expect(cases.some((c) => c.group === g), g).toBe(true);
    expect(cases.some((c) => c.sub === 'archived_unscreened')).toBe(true);
    expect(cases.some((c) => c.sub === 'stage_conflict')).toBe(true);
  });

  it.each(cases.map((c) => [`${String(c.status)} / ${String(c.status_key)} / ${String(c.latest_recommendation)} / ${String(c.ashby_position)}`, c] as const))(
    '%s', (_l, c) => {
      expect(candidateGroupOf(c)).toEqual({ group: c.group, sub: c.sub });
    },
  );
});

describe('the rules the owner set', () => {
  const g = (over: Partial<GroupCase>) => candidateGroupOf({
    status: 'queued', status_key: 'queued', latest_recommendation: null, ashby_position: null, ...over,
  });

  it('exactly one group for every combination, a sub-status only on Disconnected', () => {
    const statuses = ['new', 'queued', 'screening', 'screened', 'advanced', 'rejected', 'consent_declined', 'custom', '', null];
    const keys = ['new', 'queued', 'screening', 'screened', 'advanced', 'rejected', 'consent_declined', 'abandoned_no_answer',
      'abandoned_hung_up', 'phone_failed', 'screening_abandoned', 'wrong_number', 'opted_out', 'phone_cancelled', 'stage_conflict', 'odd', null];
    const recs = [null, 'advance', 'hold', 'reject', 'maybe'];
    const positions = [null, 'christy_or_before', 'advanced', 'hired', 'archived', 'bogus'];
    for (const status of statuses) for (const status_key of keys) for (const latest_recommendation of recs) for (const ashby_position of positions) {
      const r = candidateGroupOf({ status, status_key, latest_recommendation, ashby_position });
      const label = JSON.stringify({ status, status_key, latest_recommendation, ashby_position });
      expect(isCandidateGroup(r.group), label).toBe(true);
      expect(r.sub === null, label).toBe(r.group !== 'disconnected');
      // Archived never stays in Advanced or Hired.
      if (ashby_position === 'archived') expect(['advanced', 'hired'], label).not.toContain(r.group);
    }
  });

  it('Ashby first, then the verdict, then the call result', () => {
    expect(g({ ashby_position: 'hired', latest_recommendation: 'reject' }).group).toBe('hired');
    expect(g({ ashby_position: 'advanced', latest_recommendation: 'reject' }).group).toBe('advanced');
    expect(g({ ashby_position: 'christy_or_before', latest_recommendation: 'advance' }).group).toBe('select');
    expect(g({ ashby_position: 'archived', latest_recommendation: 'advance' }).group).toBe('select');
    expect(g({ ashby_position: 'archived', status_key: 'abandoned_no_answer' }).group).toBe('no_response');
    expect(g({ ashby_position: 'archived' })).toEqual({ group: 'disconnected', sub: 'archived_unscreened' });
    expect(g({ status_key: 'abandoned_hung_up' })).toEqual({ group: 'disconnected', sub: 'abandoned_hung_up' });
  });

  it('a viewer group comes from the viewer key: a hung-up cycle reads No response', () => {
    const input = { status: 'queued', phone_state: 'abandoned_no_answer', phone_state_reason: 'pre_consent_hangup_limit' };
    const staff = candidateGroupOf({ status: 'queued', status_key: candidateStatusKeyOf(input), latest_recommendation: null, ashby_position: null });
    const viewer = candidateGroupOf({ status: 'queued', status_key: candidateStatusKeyOf({ ...input, phone_state_reason: null }), latest_recommendation: null, ashby_position: null });
    expect(staff).toEqual({ group: 'disconnected', sub: 'abandoned_hung_up' });
    expect(viewer).toEqual({ group: 'no_response', sub: null });
  });

  it('every group and every known sub-status has words; an unknown key reads as plain words', () => {
    for (const k of CANDIDATE_GROUP_ORDER) expect(CANDIDATE_GROUP_LABEL[k].length).toBeGreaterThan(0);
    expect(CANDIDATE_GROUP_LABEL.in_process).toBe('In process');
    expect(CANDIDATE_GROUP_LABEL.no_response).toBe('No response');
    expect(DISCONNECTED_SUB_LABEL.archived_unscreened).toBe('Archived before screening');
    expect(disconnectedSubLabel('stage_conflict')).toBe('Not called: moved between New Lead and Hello Christy');
    expect(disconnectedSubLabel('some_new_key')).toBe('Some new key');
    expect(disconnectedSubLabel(null)).toBe('Other');
  });
});
