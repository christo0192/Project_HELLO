/**
 * Ruling R57: a number the data declares to be a percentage (its key ends in percent / percentage /
 * _pct) may be quoted as a percentage and as a bare number (never before a count noun); a
 * basis-points key grounds its value / 100 as a percentage; nothing else loosens. Every refused
 * numeral carries a stable reason id, logged on repair and on removal (ids only). Acceptance corpus:
 * the scorecard descriptions of four real-model runs, checked against the real shaper output.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { checkGrounding, countNounAfter, groundingReasons, HikuAllowedNumbers } from '../guards/grounding.js';
import type { HikuToolDefinition } from '../tools/registry.js';
import { shapeScorecard } from '../tools/shapers.js';
import { fakeTools, reply, setup } from './helpers.js';

function allowed(...sources: unknown[]): HikuAllowedNumbers {
  const a = new HikuAllowedNumbers();
  for (const s of sources) a.addJson(s);
  return a;
}

const ROLE = 'aaaaaaaa-1111-4111-8111-00000000000a';
const VERSION = 'cccccccc-3333-4333-8333-00000000000c';
const LIB = 'dddddddd-4444-4444-8444-00000000000d';

/** The raw API bodies of the two scorecards the runs read, shaped by the real `scorecard.get` shaper. */
const SHAPED = {
  data_analyst: shapeScorecard(
    {
      scorecard: {
        id: VERSION,
        version: 1,
        metrics: [
          { key: 'analytical_thinking', name: 'Analytical thinking', libraryMetricId: LIB, weightBps: 6000, displayOrder: 0, instruction: 'Breaks the problem into steps before answering.' },
          { key: 'communication', name: 'Communication', libraryMetricId: LIB, weightBps: 4000, displayOrder: 1, instruction: 'Explains findings to a non-technical lead.' },
        ],
      },
    },
    { role_id: ROLE },
  ),
  sales: shapeScorecard(
    {
      scorecard: {
        id: VERSION,
        version: 3,
        metrics: [
          { key: 'communication', name: 'Communication', libraryMetricId: LIB, weightBps: 4000, displayOrder: 0, instruction: 'Clear answers in plain English.' },
          { key: 'objection_handling', name: 'Objection handling', libraryMetricId: LIB, weightBps: 3500, displayOrder: 1, instruction: 'Listens to the concern.' },
          { key: 'ownership', name: 'Ownership', libraryMetricId: LIB, weightBps: 2500, displayOrder: 2, instruction: 'Follow-ups they owned.' },
        ],
      },
    },
    { role_id: ROLE },
  ),
};

const CORPUS = JSON.parse(readFileSync(new URL('./fixtures/grounding-scorecard-sentences.json', import.meta.url), 'utf8')) as {
  sentences: Array<{ scorecard: 'data_analyst' | 'sales'; text: string }>;
};

describe('R57: the reproduction', () => {
  it('"Analytical thinking: 60%" is grounded by weight_percent: 60 (it was refused before)', () => {
    expect(checkGrounding('Analytical thinking: 60%', allowed({ weight_percent: 60 }))).toEqual({ ok: true, unsupported: [] });
  });
});

describe('R57 acceptance: every scorecard sentence of the four runs, with the real shaper output as the source', () => {
  it('the corpus is real, large enough, with no e-mail and no long number', () => {
    expect(CORPUS.sentences.length).toBeGreaterThanOrEqual(20);
    for (const s of CORPUS.sentences) {
      expect(s.text).not.toMatch(/@/);
      expect(s.text).not.toMatch(/\d{10,}/);
    }
  });

  it('the shaper declares the weights as percentages (weight_percent = weightBps / 100)', () => {
    const metrics = (SHAPED.data_analyst.data.scorecard as { metrics: Array<{ weight_percent: number }> }).metrics;
    expect(metrics.map((m) => m.weight_percent)).toEqual([60, 40]);
  });

  it('every sentence passes', () => {
    for (const s of CORPUS.sentences) {
      const result = checkGrounding(s.text, allowed(SHAPED[s.scorecard].data));
      expect(result.unsupported.map((u) => `${u.raw} ${u.reason}`), s.text).toEqual([]);
    }
  });

  it('and the other scorecard\'s weights are still refused (25% is not on the Data Analyst card)', () => {
    expect(checkGrounding('Ownership: 25%.', allowed(SHAPED.data_analyst.data)).ok).toBe(false);
    expect(checkGrounding('Ownership: weight 25.', allowed(SHAPED.data_analyst.data)).ok).toBe(false);
  });
});

describe('R57 rule 1: a declared percentage', () => {
  it.each(['weight_percent', 'rate_percent', 'connected_pct', 'percent', 'share_percentage', 'weightPercent', 'WEIGHT_PERCENT', 'answer_rate_percent'])('%s: 60 grounds "60%", "60 percent", "60 per cent" and the bare "60"', (key) => {
    const a = allowed({ [key]: 60 });
    for (const text of ['60%', 'a weight of 60 percent', '60 per cent', 'Weight: 60.', 'Analytical thinking, weight 60: steps first.']) {
      expect(checkGrounding(text, a).ok, `${key} ${text}`).toBe(true);
    }
  });

  it('rounding still applies: weight_percent 33.33 grounds "33%" and "33.3%"', () => {
    const a = allowed({ weight_percent: 33.33 });
    expect(checkGrounding('33% and 33.3%', a).ok).toBe(true);
    expect(checkGrounding('34%', a).ok).toBe(false);
  });

  it('never a count noun directly after the bare number, unless a count of that value also exists', () => {
    const a = allowed({ weight_percent: 60 });
    for (const text of ['60 calls', '60 **candidates**', '60 questions', '60 metrics', '60 days', 'about 60 people']) {
      const r = checkGrounding(text, a);
      expect(r.ok, text).toBe(false);
      expect(r.unsupported[0].reason).toBe('grounding:percent_as_count');
    }
    expect(checkGrounding('60 calls', allowed({ weight_percent: 60, completed: 60 })).ok).toBe(true);
  });

  it('a string under a percent key is a declared percentage too ("18.3%" and "18.3")', () => {
    expect(checkGrounding('18.3% answered', allowed({ result_percent: '18.3%' })).ok).toBe(true);
    expect(checkGrounding('18.3% answered', allowed({ result_percent: '18.3' })).ok).toBe(true);
  });

  it('countNounAfter reads past markup and stops at a word boundary', () => {
    expect(countNounAfter('60 **calls** today', 2)).toBe(true);
    expect(countNounAfter('60 callsign', 2)).toBe(false);
    expect(countNounAfter('60. Calls are fine', 2)).toBe(false);
  });
});

describe('R57 rule 2: basis points', () => {
  it('weight_bps 6000 grounds "60%" and stays the plain 6000; not the bare 60', () => {
    for (const key of ['weight_bps', 'bps', 'basis_points', 'weightBps']) {
      const a = allowed({ [key]: 6000 });
      expect(checkGrounding('60% and 60 percent', a).ok, key).toBe(true);
      expect(checkGrounding('6,000 in total', a).ok, key).toBe(true);
      expect(checkGrounding('Weight: 60.', a).ok, key).toBe(false);
      expect(checkGrounding('6000%', a).ok, key).toBe(false);
    }
  });
});

describe('R57 rule 4: nothing else loosens (the S3 hardening stays)', () => {
  it('a plain count does not ground a percentage', () => {
    const r = checkGrounding('61% connected', allowed({ connected: 61 }));
    expect(r.ok).toBe(false);
    expect(r.unsupported[0].reason).toBe('grounding:count_as_percent');
    expect(checkGrounding('500% more', allowed({ calls: 5 })).ok).toBe(false);
    expect(checkGrounding('61% connected', allowed({ rate: 0.61 })).ok).toBe(true);
  });

  it('a percentage key never makes an id, a timestamp or a version a source', () => {
    const a = allowed({ percent_id: 60, created_at: '2026-12-14T10:15:00Z', weight_percent: '2026-12-14' });
    expect(checkGrounding('60%', a).ok).toBe(false);
    expect(checkGrounding('15%', a).ok).toBe(false);
    expect(checkGrounding('14%', a).ok).toBe(false);
  });

  it('a percentage in TEXT ("61% of them") still does not ground the bare 61 (only a declared key does)', () => {
    const a = new HikuAllowedNumbers();
    a.addText('61% of them');
    const r = checkGrounding('61 people', a);
    expect(r.ok).toBe(false);
    expect(r.unsupported[0].reason).toBe('grounding:percent_as_count');
    expect(checkGrounding('61 of them', a).ok).toBe(false);
  });

  it('a declared percentage is not a magnitude source: weight_percent 60 does not ground "60k"', () => {
    expect(checkGrounding('60k', allowed({ weight_percent: 60 })).ok).toBe(false);
  });
});

describe('R57: reason ids', () => {
  it('no_source, count_as_percent and percent_as_count; deduplicated and sorted', () => {
    const a = allowed({ connected: 61, weight_percent: 40 });
    const r = checkGrounding('61% connected, 40 calls, 77 dropped, 78 more', a);
    expect(r.unsupported.map((u) => u.reason)).toEqual(['grounding:count_as_percent', 'grounding:percent_as_count', 'grounding:no_source', 'grounding:no_source']);
    expect(groundingReasons([r])).toEqual(['grounding:count_as_percent', 'grounding:no_source', 'grounding:percent_as_count']);
  });
});

describe('R57 through the engine', () => {
  const scorecardRead: HikuToolDefinition = {
    name: 'test.scorecard',
    class: 'read',
    roles: ['admin', 'interviewer'],
    capability: 'reads',
    description: 'Reads a scorecard (test tool, real shaper).',
    input: z.object({}).strict(),
    label: 'Reading the scorecard',
    handler: async () => ({ status: 'ok', raw: {} }),
    shaper: () => SHAPED.data_analyst,
  };

  function captureLog(t: ReturnType<typeof setup>): Array<{ event: string; code?: string }> {
    const out: Array<{ event: string; code?: string }> = [];
    (t.engine as unknown as { log: (e: string, f: { code?: string }) => void }).log = (event, fields) => {
      if (event === 'guard_repair' || event === 'grounding_removed' || event === 'claims_replaced') out.push({ event, code: fields.code });
    };
    return out;
  }

  it('a scorecard description in percent takes no repair step', async () => {
    const say = 'Version 1:\n- **Analytical thinking: 60%.** Breaks the problem into steps.\n- **Communication: 40%.** Explains findings.';
    const t = setup({ tools: (state) => [...fakeTools(state), scorecardRead], outcomes: [reply('Reading it.', { tool_calls: [{ tool: 'test.scorecard', args: {} }] }), reply(say)] });
    const log = captureLog(t);
    const outcome = await t.send('What is on the scorecard?');
    expect(outcome.errorCode).toBeNull();
    expect(t.store.steps.map((s) => s.kind)).toEqual(['model', 'model']);
    expect(t.hikuMessages().at(-1)?.body).toBe(say);
    expect(log).toEqual([]);
  });

  it('a refused number logs its reason ids on the repair step and on removal, never the number', async () => {
    const bad = 'Communication: 40 calls, and 77 more.';
    const t = setup({ tools: (state) => [...fakeTools(state), scorecardRead], outcomes: [reply('Reading it.', { tool_calls: [{ tool: 'test.scorecard', args: {} }] }), reply(bad), reply(bad)] });
    const log = captureLog(t);
    const outcome = await t.send('What is on the scorecard?');
    expect(outcome.errorCode).toBe('grounding_removed');
    expect(t.store.steps.map((s) => s.kind)).toEqual(['model', 'model', 'repair']);
    expect(log).toEqual([
      { event: 'guard_repair', code: 'grounding:no_source,grounding:percent_as_count' },
      { event: 'grounding_removed', code: 'grounding:no_source,grounding:percent_as_count' },
    ]);
    for (const l of log) expect(l.code).not.toMatch(/\b(?:40|77)\b/);
  });
});
