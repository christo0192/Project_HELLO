/**
 * S4: calc.compute (design 2.5, 6.3): the arithmetic, and the refusal of any operand that is not
 * itself an allowed number (no laundering of invented figures).
 */

import { describe, expect, it } from 'vitest';
import { HikuAllowedNumbers } from '../guards/grounding.js';
import { calcComputeTool, computeCalc } from '../tools/calc.js';
import { HikuToolRegistry, type HikuToolContext } from '../tools/registry.js';

function ctx(grounding?: HikuAllowedNumbers): HikuToolContext {
  return { userId: 'u', role: 'admin', conversationId: 'c', turnId: 't', step: 1, idx: 0, callId: 'x', signal: new AbortController().signal, grounding };
}

describe('computeCalc', () => {
  it.each([
    [{ op: 'sum', operands: [142, 38], decimals: 0 }, 180],
    [{ op: 'difference', operands: [142, 38, 4], decimals: 0 }, 100],
    [{ op: 'ratio', operands: [38, 142], decimals: 2 }, 0.27],
    [{ op: 'percent_of', operands: [61, 142], decimals: 0 }, 87],
    [{ op: 'percent_change', operands: [120, 142], decimals: 1 }, 18.3],
    [{ op: 'percent_change', operands: [142, 120], decimals: 1 }, -15.5],
    [{ op: 'average', operands: [10, 20, 31], decimals: 2 }, 20.33],
  ] as const)('%o -> %d', (input, expected) => {
    expect(computeCalc({ ...input, operands: [...input.operands] })).toEqual({ ok: true, result: expected });
  });

  it('refuses a division by zero and wrong operand counts', () => {
    expect(computeCalc({ op: 'ratio', operands: [1, 0], decimals: 0 })).toEqual({ ok: false, code: 'division_by_zero' });
    expect(computeCalc({ op: 'percent_change', operands: [0, 5], decimals: 0 })).toEqual({ ok: false, code: 'division_by_zero' });
    expect(computeCalc({ op: 'ratio', operands: [1, 2, 3], decimals: 0 })).toEqual({ ok: false, code: 'bad_operands' });
    expect(computeCalc({ op: 'difference', operands: [1], decimals: 0 })).toEqual({ ok: false, code: 'bad_operands' });
  });
});

describe('calc.compute as a tool', () => {
  it('registers as a read tool on the reads switch, with a strict schema', () => {
    const registry = new HikuToolRegistry([calcComputeTool]);
    const access = { role: 'interviewer' as const, capabilities: { reads: true, writes: false, live_edits: false, ashby_go_live: false, lexy_go_live: false, test_calls: false, dialler_control: false, dialler_resume: false, reports: false } };
    expect(registry.enabledFor(access)).toEqual(['calc.compute']);
    expect(registry.check({ tool: 'calc.compute', args: { op: 'sum', operands: [1], decimals: 0, extra: 1 } }, access)).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(registry.check({ tool: 'calc.compute', args: { op: 'pow', operands: [1], decimals: 0 } }, access)).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(registry.check({ tool: 'calc.compute', args: { op: 'sum', operands: Array.from({ length: 21 }, () => 1), decimals: 0 } }, access)).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(registry.check({ tool: 'calc.compute', args: { op: 'sum', operands: [1], decimals: 3 } }, access)).toMatchObject({ ok: false, code: 'invalid_args' });
  });

  it('"61% of 142" with both numbers in the chat: 87', async () => {
    const allowed = new HikuAllowedNumbers();
    allowed.addText('how many is 61% of 142?');
    const result = await calcComputeTool.handler({ op: 'percent_of', operands: [61, 142], decimals: 0 }, ctx(allowed));
    expect(result).toEqual({ status: 'ok', raw: { op: 'percent_of', operands: [61, 142], decimals: 0, result: 87 } });
    if (result.status === 'ok') expect(calcComputeTool.shaper(result.raw, { op: 'percent_of', operands: [61, 142], decimals: 0 })).toEqual({ data: { op: 'percent_of', operands: [61, 142], decimals: 0, result: 87 } });
  });

  it('an invented operand is refused, and so is every call without the grounding view', async () => {
    const allowed = new HikuAllowedNumbers();
    allowed.addText('61% of 142');
    expect(await calcComputeTool.handler({ op: 'percent_of', operands: [61, 150], decimals: 0 }, ctx(allowed))).toEqual({ status: 'failed', code: 'operand_not_grounded' });
    // Twenty small integers cannot make a number out of nothing.
    expect(await calcComputeTool.handler({ op: 'sum', operands: Array.from({ length: 20 }, () => 10), decimals: 0 }, ctx(allowed))).toEqual({ status: 'failed', code: 'operand_not_grounded' });
    expect(await calcComputeTool.handler({ op: 'sum', operands: [61], decimals: 0 }, ctx())).toEqual({ status: 'failed', code: 'operand_not_grounded' });
  });
});
