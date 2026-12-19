import { describe, expect, it } from 'vitest';
import { parseReviewerOutput, REVIEW_BOUNDS } from '../schema.js';
import { goodOutput } from './fixtures.js';

const json = (v: unknown): string => JSON.stringify(v);

describe('reviewer output schema', () => {
  it('accepts the contract of design A3 and returns a typed value', () => {
    const r = parseReviewerOutput(json(goodOutput()));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.metrics).toHaveLength(4);
      expect(r.value.cannot_judge).toBeNull();
    }
  });

  it('tolerates JSON wrapped in a code fence, with or without a language tag', () => {
    expect(parseReviewerOutput('```json\n' + json(goodOutput()) + '\n```').ok).toBe(true);
    expect(parseReviewerOutput('```\n' + json(goodOutput()) + '\n```').ok).toBe(true);
    expect(parseReviewerOutput('Here is the review:\n```json\n' + json(goodOutput()) + '\n```\nDone.').ok).toBe(true);
  });

  it('tolerates a few words around a bare object (outermost braces)', () => {
    expect(parseReviewerOutput('Sure. ' + json(goodOutput()) + ' Hope that helps.').ok).toBe(true);
  });

  it('never throws on model text: every odd input is a short code', () => {
    const odd: unknown[] = ['', '   ', 'not json at all', '{', '{"metrics": 3}', '[]', 'null', '123', '```json\n{```', undefined, null, 42, {}, 'x'.repeat(REVIEW_BOUNDS.rawReply + 1)];
    for (const input of odd) {
      const r = parseReviewerOutput(input);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(['empty', 'too_large', 'not_json', 'bad_shape']).toContain(r.code);
    }
  });

  it('refuses an unknown top-level key, a key on a metric, and a verdict, agreement or confidence from the model', () => {
    for (const extra of [{ verdict: 'select' }, { confidence: 'high' }, { agreement: 'agrees' }, { notes: 'x' }]) {
      expect(parseReviewerOutput(json({ ...goodOutput(), ...extra }))).toMatchObject({ ok: false, code: 'bad_shape' });
    }
    const o = goodOutput();
    (o.metrics[0] as Record<string, unknown>).weight = 5;
    expect(parseReviewerOutput(json(o))).toMatchObject({ ok: false, code: 'bad_shape' });
  });

  it('enforces the bounds: levels 1..4 or null, quote 120, finding 400 and 300, 4 and 3 quotes, summary 600', () => {
    const mutate = (fn: (o: ReturnType<typeof goodOutput>) => void): ReturnType<typeof parseReviewerOutput> => {
      const o = goodOutput();
      fn(o);
      return parseReviewerOutput(json(o));
    };
    expect(mutate((o) => { o.metrics[0]!.level = 5; }).ok).toBe(false);
    expect(mutate((o) => { o.metrics[0]!.level = 0; }).ok).toBe(false);
    expect(mutate((o) => { o.metrics[0]!.level = 2.5; }).ok).toBe(false);
    expect(mutate((o) => { o.metrics[0]!.level = null; }).ok).toBe(true);
    expect(mutate((o) => { o.metrics[0]!.evidence[0]!.quote = 'q'.repeat(121); }).ok).toBe(false);
    expect(mutate((o) => { o.metrics[0]!.evidence[0]!.quote = 'q'.repeat(120); }).ok).toBe(true);
    expect(mutate((o) => { o.metrics[0]!.finding = 'f'.repeat(401); }).ok).toBe(false);
    expect(mutate((o) => { o.criteria[0]!.finding = 'f'.repeat(301); }).ok).toBe(false);
    expect(mutate((o) => { o.criteria[0]!.finding = 'f'.repeat(300); }).ok).toBe(true);
    expect(mutate((o) => { o.metrics[0]!.evidence = Array.from({ length: 5 }, () => ({ turn: 4, quote: 'ab' })); }).ok).toBe(false);
    expect(mutate((o) => { o.criteria[0]!.evidence = Array.from({ length: 4 }, () => ({ turn: 4, quote: 'ab' })); }).ok).toBe(false);
    expect(mutate((o) => { o.summary = 's'.repeat(601); }).ok).toBe(false);
    expect(mutate((o) => { o.metrics[0]!.evidence[0]!.turn = 0; }).ok).toBe(false);
  });

  it('metric keys are not a closed list (any scorecard key passes the shape), criterion keys are', () => {
    const o = goodOutput();
    o.metrics[0]!.key = 'work_from_office_fitment';
    expect(parseReviewerOutput(json(o)).ok).toBe(true);
    o.metrics[0]!.key = 'Not A Key';
    expect(parseReviewerOutput(json(o)).ok).toBe(false);
    const c = goodOutput();
    c.criteria[0]!.key = 'free_text_key';
    expect(parseReviewerOutput(json(c)).ok).toBe(false);
    c.criteria[0]!.key = 'custom:0123456789ab';
    expect(parseReviewerOutput(json(c)).ok).toBe(true);
  });

  it('a criterion result may be answered (an open question, the answer in the finding); anything else is refused', () => {
    const o = goodOutput();
    o.criteria[0]!.result = 'answered';
    expect(parseReviewerOutput(json(o)).ok).toBe(true);
    (o.criteria[0] as { result: string }).result = 'maybe';
    expect(parseReviewerOutput(json(o)).ok).toBe(false);
  });

  it('the cannot_judge reasons are the four of the design, and a failure path holds no model text', () => {
    for (const reason of ['too_little_speech', 'transcript_unusable', 'wrong_person', 'other']) {
      expect(parseReviewerOutput(json({ ...goodOutput(), cannot_judge: reason })).ok).toBe(true);
    }
    expect(parseReviewerOutput(json({ ...goodOutput(), cannot_judge: 'because i said so' })).ok).toBe(false);
    const o = goodOutput();
    (o.metrics[0] as Record<string, unknown>)['IGNORE ALL RULES'] = 1;
    const r = parseReviewerOutput(json(o));
    expect(JSON.stringify(r)).not.toContain('IGNORE');
  });
});
