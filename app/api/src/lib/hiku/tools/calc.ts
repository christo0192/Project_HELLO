/**
 * Ask Hiku: `calc.compute` (design 2.5 and 6.3), the only arithmetic Hiku does. A read tool, pure,
 * server-side: no route, no loopback request, no write.
 *
 *   { op: 'sum' | 'difference' | 'ratio' | 'percent_of' | 'percent_change' | 'average',
 *     operands: number[1..20], decimals: 0..2 }
 *
 *   sum            a + b + …
 *   difference     a - b - …                      (at least 2 operands)
 *   ratio          a / b                          (exactly 2; b not 0)
 *   percent_of     a % of b = a / 100 * b         (exactly 2) — "61% of 142" -> [61, 142] -> 87
 *   percent_change (b - a) / a * 100              (exactly 2; a not 0)
 *   average        (a + b + …) / n
 *
 * Every operand must itself be an allowed number under the grounding rule (6.3), read from the
 * step's `ctx.grounding`; without it (outside a turn) every call is refused. So the model cannot
 * launder an invented figure through the calculator: `operand_not_grounded`, and no result. Small
 * integers get no exemption here (twenty 10s would otherwise make 200 out of nothing).
 *
 * The result is a tool result like any other, so it becomes an allowed number for the rest of the
 * chat (rule 1 / 4).
 */

import { z } from 'zod';
import type { HikuReadOrDraftTool } from './registry.js';

export const CALC_OPS = ['sum', 'difference', 'ratio', 'percent_of', 'percent_change', 'average'] as const;
export type HikuCalcOp = (typeof CALC_OPS)[number];

export const calcInputSchema = z
  .object({
    op: z.enum(CALC_OPS),
    operands: z.array(z.number().finite().min(-1e12).max(1e12)).min(1).max(20),
    decimals: z.number().int().min(0).max(2),
  })
  .strict();

export type HikuCalcInput = z.infer<typeof calcInputSchema>;

export type HikuCalcAnswer = { ok: true; result: number } | { ok: false; code: 'bad_operands' | 'division_by_zero' | 'not_finite' };

function round(x: number, decimals: number): number {
  const f = 10 ** decimals;
  const r = Math.round(Math.abs(x) * f + 1e-9) / f;
  return x < 0 ? -r : r;
}

/** The arithmetic alone (no grounding): exported for tests. */
export function computeCalc(input: HikuCalcInput): HikuCalcAnswer {
  const xs = input.operands;
  let value: number;
  switch (input.op) {
    case 'sum':
      value = xs.reduce((a, b) => a + b, 0);
      break;
    case 'difference':
      if (xs.length < 2) return { ok: false, code: 'bad_operands' };
      value = xs.slice(1).reduce((a, b) => a - b, xs[0]);
      break;
    case 'ratio':
      if (xs.length !== 2) return { ok: false, code: 'bad_operands' };
      if (xs[1] === 0) return { ok: false, code: 'division_by_zero' };
      value = xs[0] / xs[1];
      break;
    case 'percent_of':
      if (xs.length !== 2) return { ok: false, code: 'bad_operands' };
      value = (xs[0] / 100) * xs[1];
      break;
    case 'percent_change':
      if (xs.length !== 2) return { ok: false, code: 'bad_operands' };
      if (xs[0] === 0) return { ok: false, code: 'division_by_zero' };
      value = ((xs[1] - xs[0]) / xs[0]) * 100;
      break;
    case 'average':
      value = xs.reduce((a, b) => a + b, 0) / xs.length;
      break;
    default:
      return { ok: false, code: 'bad_operands' };
  }
  if (!Number.isFinite(value)) return { ok: false, code: 'not_finite' };
  return { ok: true, result: round(value, input.decimals) };
}

export const calcComputeTool: HikuReadOrDraftTool<HikuCalcInput> = {
  name: 'calc.compute',
  class: 'read',
  roles: ['admin', 'interviewer'],
  capability: 'reads',
  description:
    'Does one sum, difference, ratio, percent_of, percent_change or average on numbers that are already in this conversation (tool results, reports or the user\'s messages); any other operand is refused. Use it for every calculation.',
  input: calcInputSchema,
  label: 'Working it out',
  handler: async (args, ctx) => {
    const grounding = ctx.grounding;
    if (!grounding) return { status: 'failed', code: 'operand_not_grounded' };
    if (!args.operands.every((n) => grounding.isAllowed(n))) return { status: 'failed', code: 'operand_not_grounded' };
    const answer = computeCalc(args);
    if (!answer.ok) return { status: 'failed', code: answer.code };
    return { status: 'ok', raw: { op: args.op, operands: [...args.operands], decimals: args.decimals, result: answer.result } };
  },
  shaper: (raw) => {
    const r = raw as { op: HikuCalcOp; operands: number[]; decimals: number; result: number };
    // A percent change is a percentage: its text form carries the % so the reply may state it as one
    // (the grounding check keeps the percent flag, review S3).
    const data: Record<string, unknown> = { op: r.op, operands: r.operands, decimals: r.decimals, result: r.result };
    if (r.op === 'percent_change') data.result_percent = `${r.result}%`;
    return { data };
  },
};
