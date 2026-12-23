/**
 * Buckets that fill themselves (0228): the rule read from the Candidates page's own address (lib/bucket-rule.ts).
 *
 * What this pins: the keys a rule takes are the list's filter keys minus the search, the view, the bucket filter and
 * the resolved dates, plus the page's `added` / `scored` (and `ta` only while its switch is on); the dates are read
 * exactly as the page reads them (web candidateDates.ts parseDateFilter, compared value by value); search text is
 * never saved; an unknown key is the list's 422 `unsupported_filter`; a value the list refuses is 400; nothing left is
 * 422 `invalid_rule`; and the saved address is rebuilt from the cleaned rule, in a fixed order, never echoed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RULE_EXCLUDED_LIST_KEYS,
  bucketRuleKeys,
  formatRuleDate,
  parseBucketRuleParams,
  parseRuleDate,
  ruleParamsOf,
  type BucketRule,
} from '../lib/bucket-rule.js';
import { LIST_FILTER_KEYS } from '../lib/candidate-list-query.js';
import { formatDateFilter, parseDateFilter } from '../../../web/src/components/talent/candidateDates';

const JOB = '50000000-0000-4000-8000-000000000005';
const ROLE = '60000000-0000-4000-8000-000000000006';

afterEach(() => { vi.unstubAllEnvs(); });

describe('the keys a rule takes', () => {
  it('are the list keys minus q, the view, bucket and the resolved dates, plus added and scored; ta only while it is on', () => {
    vi.stubEnv('CANDIDATE_TA_DECISION', 'on');
    const on = bucketRuleKeys();
    expect(on).toEqual(expect.arrayContaining(['status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'role',
      'ashby', 'job', 'review', 'rubric', 'ta', 'group', 'lead', 'added', 'scored']));
    for (const k of ['q', 'page', 'size', 'sort', 'dir', 'bucket', 'added_from', 'added_to', 'scored_from', 'scored_to', 'priority']) expect(on).not.toContain(k);
    expect(on).toHaveLength(16);
    // Every list key is either a rule key or excluded on purpose: a new list key must be decided here.
    for (const k of LIST_FILTER_KEYS) expect(on.includes(k) || RULE_EXCLUDED_LIST_KEYS.includes(k), k).toBe(true);
    vi.stubEnv('CANDIDATE_TA_DECISION', 'off');
    expect(bucketRuleKeys()).not.toContain('ta');
    expect(parseBucketRuleParams('ta=accepted')).toEqual({ ok: false, status: 422, body: { error: 'unsupported_filter', keys: ['ta'] } });
  });

  it('never takes the review priority (0244): a bucket is never filled by priority, with the switch on or off', () => {
    for (const enabled of ['on', 'off']) {
      vi.stubEnv('CANDIDATE_TA_DECISION', 'on');
      vi.stubEnv('TA_PRIORITY_ENABLED', enabled);
      expect(bucketRuleKeys(), enabled).not.toContain('priority');
      expect(parseBucketRuleParams(`job=${JOB}&priority=high`), enabled).toEqual({ ok: false, status: 422, body: { error: 'unsupported_filter', keys: ['priority'] } });
    }
  });
});

describe('the dates are read as the page reads them', () => {
  const samples = [
    'today', 'yesterday', '7d', '30d', ' 7d ', '90d', 'Today', '', '2026-12-01..2026-12-20', '2026-12-20..2026-12-01',
    '2026-02-30..2026-03-01', '1999-01-01..1999-01-02', '2099-12-31..2099-12-31', '2026-12-01', '2026-12-01..', '..2026-12-01',
    '2026-1-01..2026-12-01', '2026-12-01...2026-12-02', '2024-02-29..2024-02-29', '2023-02-29..2023-03-01',
  ];
  it.each(samples)('parseRuleDate(%j) equals the page\'s parseDateFilter', (raw) => {
    const mine = parseRuleDate(raw);
    expect(mine).toEqual(parseDateFilter(raw));
    if (mine) expect(formatRuleDate(mine)).toBe(formatDateFilter(mine as never));
  });
});

describe('reading rule_params', () => {
  it('builds the rule in the list query\'s keys and rebuilds the address in a fixed order', () => {
    vi.stubEnv('CANDIDATE_TA_DECISION', 'on');
    const r = parseBucketRuleParams(`?lead=warm&added=7d&job=${JOB}&rubric=python:4.3;comms:2&status=new,nonsense&ashby=active&role=${ROLE.toUpperCase()}&arriving=1&ta=pending&group=select&scored=2026-12-01..2026-12-10&review=not_reviewed&recommendation=advance`);
    expect(r).toEqual({
      ok: true,
      rule: {
        statuses: ['new'], recommendations: ['advance'], arriving: true, role_id: ROLE, job_id: JOB, job_state: 'enabled',
        review: 'not_reviewed', rubric: [{ key: 'python', levels: [3, 4] }, { key: 'comms', levels: [2] }], ta: ['pending'],
        groups: ['select'], lead: 'warm', added: { preset: '7d' }, scored: { from: '2026-12-01', to: '2026-12-10' },
      },
      params: `status=new&recommendation=advance&arriving=1&role=${ROLE}&ashby=active&job=${JOB}&review=not_reviewed&rubric=python%3A3.4%3Bcomms%3A2&ta=pending&group=select&added=7d&scored=2026-12-01..2026-12-10&lead=warm`,
    });
    // The rebuilt address reads back to the same rule.
    if (r.ok) expect(parseBucketRuleParams(r.params)).toEqual(r);
  });

  it('search text is never saved (422 invalid_rule), even empty, and even beside other filters', () => {
    for (const p of ['q=priya', 'q=', 'status=new&q=x']) expect(parseBucketRuleParams(p), p).toEqual({ ok: false, status: 422, body: { error: 'invalid_rule' } });
  });

  it('an unknown key, bucket and the resolved dates are 422 unsupported_filter with the keys (the view keys are not among them)', () => {
    expect(parseBucketRuleParams('status=new&bucket=x&sort=score&page=2&zzz=1&added_from=2026-12-01')).toEqual({
      ok: false, status: 422, body: { error: 'unsupported_filter', keys: ['added_from', 'bucket', 'zzz'] },
    });
  });

  it('the view keys (page, size, sort, dir) are dropped unread: a sorted list or page 2 makes the same bucket', () => {
    const plain = parseBucketRuleParams('status=new&lead=cold');
    expect(plain).toMatchObject({ ok: true, params: 'status=new&lead=cold' });
    for (const p of [
      'status=new&lead=cold&sort=score&dir=desc',
      '?page=2&size=50&status=new&lead=cold',
      'sort=nonsense&dir=sideways&page=-1&size=99999&status=new&lead=cold',
      'page=2&page=3&status=new&lead=cold',
    ]) expect(parseBucketRuleParams(p), p).toEqual(plain);
    // Only view keys is no filter at all.
    expect(parseBucketRuleParams('sort=score&dir=desc&page=2&size=50')).toEqual({ ok: false, status: 422, body: { error: 'invalid_rule' } });
    // Search text and the bucket filter stay refused beside them.
    expect(parseBucketRuleParams('sort=score&q=x&status=new')).toEqual({ ok: false, status: 422, body: { error: 'invalid_rule' } });
    expect(parseBucketRuleParams('sort=score&bucket=x&status=new')).toEqual({ ok: false, status: 422, body: { error: 'unsupported_filter', keys: ['bucket'] } });
  });

  it('a key sent twice, a role that is not an id, a NUL or an over-long text is 400 invalid_request', () => {
    for (const p of ['status=new&status=hold', 'role=nope', 'status=new%00', `status=${'a'.repeat(4097)}`]) {
      expect(parseBucketRuleParams(p), p.slice(0, 40)).toEqual({ ok: false, status: 400, body: { error: 'invalid_request' } });
    }
  });

  it('what the page cannot read is dropped as the page drops it; nothing left is 422 invalid_rule', () => {
    for (const p of ['', '?', 'status=nonsense', 'added=90d', 'job=not-a-uuid', `rubric=python:4`, 'arriving=0', 'lead=hot', 'ashby=drift']) {
      expect(parseBucketRuleParams(p), p).toEqual({ ok: false, status: 422, body: { error: 'invalid_rule' } });
    }
    // Rubric ticks with no job change nothing on the page; the rule keeps the rest without them.
    expect(parseBucketRuleParams('rubric=python:4&status=new')).toMatchObject({ ok: true, rule: { statuses: ['new'] }, params: 'status=new' });
  });

  it('ruleParamsOf writes the same strings the database writes (0228 candidate_bucket_rule_params; same literals in candidate_buckets_auto_assert.sql)', () => {
    expect(ruleParamsOf({ statuses: ['auto_new', 'hold'], lead: 'cold' })).toBe('status=auto_new%2Chold&lead=cold');
    expect(ruleParamsOf({
      statuses: ['new', 'hold'], recommendations: ['select'], resume: ['pending'], intake: ['ashby'], arriving: true, assessed: true,
      role_id: '11111111-1111-4111-8111-111111111111', job_id: '22222222-2222-4222-8222-222222222222', job_state: 'enabled',
      review: 'not_reviewed', rubric: [{ key: 'communication', levels: [3, 4] }, { key: 'stability', levels: [1] }],
      ta: ['accepted'], groups: ['select', 'borderline'], lead: 'warm', added: { preset: '7d' }, scored: { from: '2026-12-01', to: '2026-12-10' },
    } as BucketRule)).toBe(
      'status=new%2Chold&recommendation=select&resume=pending&intake=ashby&arriving=1&assessed=1'
      + '&role=11111111-1111-4111-8111-111111111111&ashby=active&job=22222222-2222-4222-8222-222222222222&review=not_reviewed'
      + '&rubric=communication%3A3.4%3Bstability%3A1&ta=accepted&group=select%2Cborderline&added=7d&scored=2026-12-01..2026-12-10&lead=warm',
    );
  });

  it('ruleParamsOf writes only what is set', () => {
    expect(ruleParamsOf({ assessed: true })).toBe('assessed=1');
    expect(ruleParamsOf({ job_state: 'paused', added: { from: '2026-12-01', to: '2026-12-01' } })).toBe('ashby=paused&added=2026-12-01..2026-12-01');
  });
});
