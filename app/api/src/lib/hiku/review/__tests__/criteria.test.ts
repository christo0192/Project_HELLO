import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../canonical.js';
import { CLOSED_CRITERION_LABELS, criterionKeyFor, MAX_CRITERIA_ASKED, MAX_CRITERIA_TOTAL, missingCriterionKeys, parseCriteria, parseCriterion, unionCriteria } from '../criteria.js';
import { CLOSED_CRITERION_KEYS, CRITERION_KEY_RE } from '../schema.js';
import { foldText } from '../text.js';

describe('criterion keys', () => {
  it('the closed list is four keys, and each of them with its own wording passes the shared check', () => {
    expect([...CLOSED_CRITERION_KEYS]).toEqual(['notice_ready_to_join', 'compensation_negotiable', 'night_shift_ok', 'domain_relevance']);
    for (const key of CLOSED_CRITERION_KEYS) {
      expect(parseCriterion({ key })).toEqual({ ok: true, criterion: { key, label: CLOSED_CRITERION_LABELS[key] } });
      expect(CRITERION_KEY_RE.test(key)).toBe(true);
    }
    expect(parseCriterion({ key: 'night_shift_ok', label: 'okay with night shift working' })).toEqual({ ok: true, criterion: { key: 'night_shift_ok', label: 'okay with night shift working' } });
  });

  it('a free label becomes custom:<12 hex of the sha256 of the folded label>, the same for the same words', () => {
    const a = parseCriterion({ label: 'Has edtech sales experience' });
    const b = parseCriterion({ label: '  has   EDTECH sales experience ' });
    expect(a.ok && a.criterion.key).toBe(`custom:${sha256Hex(foldText('Has edtech sales experience')).slice(0, 12)}`);
    expect(a.ok && b.ok && a.criterion.key === b.criterion.key).toBe(true);
    expect(criterionKeyFor('Has edtech sales experience')).toMatch(/^custom:[0-9a-f]{12}$/);
    expect(CRITERION_KEY_RE.test(criterionKeyFor('anything'))).toBe(true);
  });

  it('a custom key is only accepted when it is the one its label makes; a made-up key is not', () => {
    const key = criterionKeyFor('Has edtech sales experience');
    expect(parseCriterion({ key, label: 'Has edtech sales experience' }).ok).toBe(true);
    expect(parseCriterion({ key, label: 'Something else entirely' })).toEqual({ ok: false, code: 'bad_key' });
    expect(parseCriterion({ key: 'my_own_key', label: 'x' })).toEqual({ ok: false, code: 'bad_key' });
  });
});

describe('a criterion is whatever the user asked', () => {
  it('open questions and checks in the user\'s words become custom criteria, one key each, beyond the four named ones', () => {
    const labels = ['What notice period did they mention?', 'Their current and expected pay', 'Why are they leaving their current job?', 'Has experience selling to colleges', 'Okay with Saturday working'];
    const keys = labels.map((label) => {
      const r = parseCriterion({ label });
      expect(r.ok, label).toBe(true);
      return r.ok ? r.criterion.key : '';
    });
    expect(new Set(keys).size).toBe(labels.length);
    for (const k of keys) expect(k).toMatch(/^custom:[0-9a-f]{12}$/);
    expect(parseCriteria(labels.map((label) => ({ label }))).ok).toBe(true);
  });
});

describe('criterion labels go through the shared protected-words check, before any review', () => {
  const refused = [
    'Candidate should be under 30 years old', 'Only male candidates', 'must be a woman', 'Hindu candidates preferred', 'from a particular caste',
    'No strong accent', 'neutral accent on the phone', 'unmarried', 'is pregnant', 'has a disability',
  ];
  for (const label of refused) {
    it(`refuses: ${label}`, () => {
      const r = parseCriterion({ label });
      expect(r).toMatchObject({ ok: false, code: 'refused' });
      expect(JSON.stringify(r)).not.toContain(label);
    });
  }
  it('refuses the same words on a closed key, and a contact detail or a secret', () => {
    expect(parseCriterion({ key: 'night_shift_ok', label: 'no accent please' })).toMatchObject({ ok: false, code: 'refused' });
    expect(parseCriterion({ label: 'email them at someone@example.invalid' })).toMatchObject({ ok: false, code: 'refused', refusal: 'contact' });
    expect(parseCriterion({ label: 'the password is hunter2' })).toMatchObject({ ok: false, code: 'refused', refusal: 'secret' });
  });
  it('refuses an empty, an over-long and a malformed one', () => {
    expect(parseCriterion({ label: '   ' })).toEqual({ ok: false, code: 'empty' });
    expect(parseCriterion({})).toEqual({ ok: false, code: 'empty' });
    expect(parseCriterion({ label: 'a'.repeat(121) })).toEqual({ ok: false, code: 'too_long' });
    expect(parseCriterion({ label: 'a'.repeat(120) }).ok).toBe(true);
    expect(parseCriterion('night shift')).toEqual({ ok: false, code: 'invalid' });
    expect(parseCriterion({ label: 'ok', extra: 1 })).toEqual({ ok: false, code: 'invalid' });
    expect(parseCriterion({ label: 5 })).toEqual({ ok: false, code: 'invalid' });
  });
});

describe('the criteria of a request', () => {
  it('takes at most 8, drops a repeated key, and names the one that was refused by position, not by text', () => {
    expect(parseCriteria(undefined)).toEqual({ ok: true, criteria: [] });
    expect(parseCriteria(Array.from({ length: MAX_CRITERIA_ASKED + 1 }, (_, i) => ({ label: `skill ${i}` })))).toEqual({ ok: false, code: 'too_many' });
    const r = parseCriteria([{ key: 'night_shift_ok' }, { key: 'night_shift_ok', label: 'again' }, { label: 'Has crm skills' }]);
    expect(r.ok && r.criteria.map((c) => c.key)).toEqual(['night_shift_ok', criterionKeyFor('Has crm skills')]);
    const bad = parseCriteria([{ key: 'night_shift_ok' }, { label: 'only women' }]);
    expect(bad).toMatchObject({ ok: false, code: 'refused', index: 1 });
    expect(JSON.stringify(bad)).not.toContain('women');
    expect(parseCriteria('night')).toEqual({ ok: false, code: 'invalid' });
  });
});

describe('a re-review carries the union of the criteria already stored and now asked', () => {
  const stored = [{ key: 'notice_ready_to_join', label: 'Ready to join' }, { key: 'night_shift_ok', label: 'Night shifts' }];
  it('keeps what was stored and adds what is new, once per key', () => {
    const r = unionCriteria(stored, [{ key: 'domain_relevance', label: 'Edtech' }, { key: 'night_shift_ok', label: 'Okay with nights' }]);
    expect(r).toEqual({ ok: true, criteria: [
      { key: 'notice_ready_to_join', label: 'Ready to join' },
      { key: 'night_shift_ok', label: 'Okay with nights' },
      { key: 'domain_relevance', label: 'Edtech' },
    ] });
  });
  it('asking nothing new still keeps everything stored', () => {
    expect(unionCriteria(stored, [])).toEqual({ ok: true, criteria: stored });
    expect(unionCriteria([], [])).toEqual({ ok: true, criteria: [] });
  });
  it('more than 16 in all is refused (the database holds 16)', () => {
    const many = Array.from({ length: MAX_CRITERIA_TOTAL }, (_, i) => ({ key: criterionKeyFor(`stored ${i}`), label: `stored ${i}` }));
    expect(unionCriteria(many, [{ key: many[0]!.key, label: 'same key' }]).ok).toBe(true);
    expect(unionCriteria(many, [{ key: criterionKeyFor('one more'), label: 'one more' }])).toEqual({ ok: false, code: 'too_many_criteria' });
  });
  it('missingCriterionKeys lists the asked keys a review does not cover', () => {
    expect(missingCriterionKeys(['night_shift_ok'], ['night_shift_ok', 'domain_relevance', 'domain_relevance'])).toEqual(['domain_relevance']);
    expect(missingCriterionKeys(['a'], [])).toEqual([]);
  });
});
