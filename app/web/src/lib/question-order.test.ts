/**
 * The ordering rules of the screening-question editor, on their own.
 *
 * The array is the call order (`phone_normalize_question_plan` copies it), so
 * these are rules about what a candidate hears, in what order.
 */
import { describe, expect, it } from 'vitest';
import {
  PLAN_KEY_PATTERN,
  UNKNOWN_SECTION_LABEL,
  bucketLabel,
  insertAfter,
  moveQuestionTo,
  nextQuestionId,
  normaliseQuestionIds,
  stepQuestion,
  withCategory,
  type Bucketed,
} from './question-order';
import type { ScreeningCategory } from '../types';

type Row = Bucketed & { id: string };
const row = (id: string, category?: ScreeningCategory): Row => (category ? { id, category } : { id });
const ids = (rows: Row[]) => rows.map((r) => r.id);
const cats = (rows: Row[]) => rows.map((r) => r.category);

/** intro: a | relevance: b c | shift: d | (none): e */
function list(): Row[] {
  return [
    row('a', 'introduction'),
    row('b', 'profile_relevance'),
    row('c', 'profile_relevance'),
    row('d', 'shift_fit'),
    row('e'),
  ];
}

describe('nextQuestionId', () => {
  it('takes the LOWEST unused qN, not length + 1', () => {
    expect(nextQuestionId(['q1', 'q2', 'q4'])).toBe('q3');
    expect(nextQuestionId([])).toBe('q1');
    // Ten questions with q3 removed: length + 1 would be a second q10.
    expect(nextQuestionId(['q1', 'q2', 'q4', 'q5', 'q6', 'q7', 'q8', 'q9', 'q10'])).toBe('q3');
  });

  it('compares ids the way the API validator does: trimmed, case-insensitive', () => {
    expect(nextQuestionId(['Q1', ' q2 '])).toBe('q3');
  });
});

describe('normaliseQuestionIds', () => {
  it('leaves valid, unique ids exactly as they are', () => {
    expect(normaliseQuestionIds(['q4', 'q1', 'custom-id', 'q7'])).toEqual(['q4', 'q1', 'custom-id', 'q7']);
  });

  it('replaces only blank, duplicate and unplannable ids, never colliding with a valid one further down', () => {
    // The blank and the duplicate get the lowest qN that NO KEPT id uses —
    // q2 is kept by the last row, so they cannot have it.
    expect(normaliseQuestionIds(['q1', '', 'Q1', 'has space', 'q2'])).toEqual(['q1', 'q3', 'q4', 'q5', 'q2']);
  });

  it('keeps the FIRST holder of a duplicated id', () => {
    expect(normaliseQuestionIds(['q2', 'q2'])).toEqual(['q2', 'q1']);
  });

  it('only ever produces ids the plan builder accepts, and unique ones', () => {
    const out = normaliseQuestionIds(['', ' ', 'a/b', 'x'.repeat(101), 'ok', 'OK']);
    for (const id of out) expect(id).toMatch(PLAN_KEY_PATTERN);
    expect(new Set(out.map((id) => id.toLowerCase())).size).toBe(out.length);
    expect(out[4]).toBe('ok');
  });
});

describe('stepQuestion (Move up / Move down)', () => {
  it('swaps inside a bucket', () => {
    const r = stepQuestion(list(), 2, 'up')!;
    expect(ids(r.rows)).toEqual(['a', 'c', 'b', 'd', 'e']);
    expect(r).toMatchObject({ index: 1, joined: false });
    expect(cats(r.rows)).toEqual(cats(list()));
  });

  it('at a boundary JOINS the bucket above first, without moving', () => {
    const r = stepQuestion(list(), 1, 'up')!;
    expect(ids(r.rows)).toEqual(ids(list()));
    expect(r).toMatchObject({ index: 1, joined: true });
    expect(r.rows[1].category).toBe('introduction');
    // ...and the next press passes the bucket's last row.
    const again = stepQuestion(r.rows, 1, 'up')!;
    expect(ids(again.rows)).toEqual(['b', 'a', 'c', 'd', 'e']);
    expect(again.joined).toBe(false);
  });

  it('mirrors it going down, including into "no bucket"', () => {
    const r = stepQuestion(list(), 3, 'down')!;
    expect(r.joined).toBe(true);
    expect('category' in r.rows[3]).toBe(false);
    expect(ids(stepQuestion(r.rows, 3, 'down')!.rows)).toEqual(['a', 'b', 'c', 'e', 'd']);
  });

  it('is null at the ends, so the guarded handler changes nothing', () => {
    expect(stepQuestion(list(), 0, 'up')).toBeNull();
    expect(stepQuestion(list(), 4, 'down')).toBeNull();
    expect(stepQuestion(list(), -1, 'down')).toBeNull();
  });

  it('never mutates its input', () => {
    const input = list();
    const before = JSON.stringify(input);
    stepQuestion(input, 1, 'up');
    stepQuestion(input, 2, 'up');
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe('moveQuestionTo (drop)', () => {
  it('moves down into the middle of another bucket and takes its category', () => {
    const r = moveQuestionTo(list(), 0, 2, 'profile_relevance')!;
    expect(ids(r.rows)).toEqual(['b', 'a', 'c', 'd', 'e']);
    expect(r.index).toBe(1);
    expect(r.rows[1].category).toBe('profile_relevance');
  });

  it('moves up, counting gaps in the list as it was', () => {
    const r = moveQuestionTo(list(), 4, 1, 'profile_relevance')!;
    expect(ids(r.rows)).toEqual(['a', 'e', 'b', 'c', 'd']);
    expect(r.index).toBe(1);
  });

  it('tells "end of the bucket above" from "start of the next" at the same gap', () => {
    const end = moveQuestionTo(list(), 0, 3, 'profile_relevance')!;
    const start = moveQuestionTo(list(), 0, 3, 'shift_fit')!;
    expect(ids(end.rows)).toEqual(ids(start.rows));
    expect(end.rows[2].category).toBe('profile_relevance');
    expect(start.rows[2].category).toBe('shift_fit');
  });

  it('is null for a drop back where it was, and for a gap off the list', () => {
    expect(moveQuestionTo(list(), 2, 2, 'profile_relevance')).toBeNull();
    expect(moveQuestionTo(list(), 2, 3, 'profile_relevance')).toBeNull();
    expect(moveQuestionTo(list(), 2, 9, 'profile_relevance')).toBeNull();
    expect(moveQuestionTo(list(), 7, 0, 'introduction')).toBeNull();
  });

  it('a drop in place into the other bucket at a boundary is a real change', () => {
    // b is the first relevance row: the gap above it, as "end of introduction".
    const r = moveQuestionTo(list(), 1, 1, 'introduction')!;
    expect(ids(r.rows)).toEqual(ids(list()));
    expect(r.rows[1].category).toBe('introduction');
  });
});

describe('insertAfter', () => {
  it('puts the new row directly after the given one, in its bucket', () => {
    const next = insertAfter(list(), 1, row('new'));
    expect(ids(next)).toEqual(['a', 'b', 'new', 'c', 'd', 'e']);
    expect(next[2].category).toBe('profile_relevance');
  });

  it('after an uncategorised row, the new row has no category either', () => {
    const next = insertAfter(list(), 4, row('new', 'introduction'));
    expect(ids(next)).toEqual(['a', 'b', 'c', 'd', 'e', 'new']);
    expect('category' in next[5]).toBe(false);
  });
});

describe('labels', () => {
  it('names every bucket, including none and one this build does not know', () => {
    expect(bucketLabel('stability')).toBe('Stability');
    expect(bucketLabel(undefined)).toBe('Additional questions');
    expect(bucketLabel('tooling_fit')).toBe(UNKNOWN_SECTION_LABEL);
  });

  it('withCategory removes the key for "none" rather than writing undefined', () => {
    expect('category' in withCategory(row('x', 'stability'), undefined)).toBe(false);
    expect(withCategory(row('x'), 'stability').category).toBe('stability');
  });
});
