/**
 * Ask Hiku: the reply envelope (design 3.8, ruling R22).
 *
 * A model reply is prose first, then exactly one fenced `hiku-actions` JSON block at the very end:
 *
 *     Here's the draft.
 *
 *     ```hiku-actions
 *     {"ask": ["..."], "tool_calls": [{"tool": "agents.get", "args": {}}], "end_turn": false}
 *     ```
 *
 * Extraction is tolerant (CRLF, spaces around the fence, a longer or tilde fence, a missing `ask`
 * or `tool_calls` key), the schema is strict (unknown keys refused, `ask` <= 2 strings,
 * `tool_calls` <= 3 `{tool, args}` with an object `args`, `end_turn` boolean, and since calibration
 * slice 1 an optional `choices` checked by choices.ts, never beside tool calls or `ask`). Refused, each with a
 * stable reason the engine puts in the one repair step (design 3.8): no block, the word
 * `hiku-actions` anywhere else (a second block, a block in the middle), text after the block, an
 * unclosed block, invalid JSON, a schema failure, prose over the cap, a reply over the size cap.
 *
 * Linear time and bounded: the reply is refused before any parsing when it is over
 * `ENVELOPE_MAX_CHARS`, and the scan is line by line with no backtracking regex.
 *
 * Nothing here relies on `@` (R23): the fence word and tool names contain none.
 */

import { z } from 'zod';
import { CHOICES_LIMITS, parseChoices, type HikuChoices } from './choices.js';

export const ENVELOPE_FENCE_WORD = 'hiku-actions';
export const ENVELOPE_MAX_CHARS = 200_000;
export const ENVELOPE_SAY_MAX_CHARS = 4_000;
export const ENVELOPE_ASK_MAX_CHARS = 500;
export const ENVELOPE_ARGS_MAX_CHARS = 32_768;

/** Tool names: dotted lower-case words, e.g. `agents.get`. No `@` (R23), no path characters. */
export const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,39}(\.[a-z][a-z0-9_]{0,39}){0,2}$/;

const toolCallSchema = z
  .object({
    tool: z.string().min(1).max(100),
    args: z.record(z.string(), z.unknown()),
  })
  .strict();

const actionsSchema = z
  .object({
    ask: z.array(z.string().max(ENVELOPE_ASK_MAX_CHARS)).max(2).default([]),
    tool_calls: z.array(toolCallSchema).max(3).default([]),
    // Calibration slice 1: clickable choices (choices.ts, checked there), only at the end of a reply.
    choices: z.unknown().optional(),
    end_turn: z.boolean(),
  })
  .strict();

export interface EnvelopeToolCall {
  tool: string;
  args: Record<string, unknown>;
}

export interface EnvelopeActions {
  ask: string[];
  tool_calls: EnvelopeToolCall[];
  /** Calibration slice 1: the questions with options that end this reply, or null. */
  choices: HikuChoices | null;
  end_turn: boolean;
}

export type EnvelopeFailure =
  | 'empty'
  | 'too_long'
  | 'no_block'
  | 'multiple_blocks'
  | 'unclosed_block'
  | 'text_after_block'
  | 'invalid_json'
  | 'schema'
  | 'say_too_long'
  | 'args_too_long'
  | 'choices';

export type EnvelopeResult =
  | { ok: true; say: string; actions: EnvelopeActions }
  | { ok: false; reason: EnvelopeFailure };

/** A short, fixed explanation of each failure for the repair step (no model text echoed back). */
export const ENVELOPE_REPAIR_HINT: Readonly<Record<EnvelopeFailure, string>> = Object.freeze({
  empty: 'the reply was empty',
  too_long: 'the reply was far too long',
  no_block: 'the reply did not end with a hiku-actions block',
  multiple_blocks: 'the reply mentioned hiku-actions more than once; write exactly one block, at the end',
  unclosed_block: 'the hiku-actions block was not closed with a fence line',
  text_after_block: 'there was text after the hiku-actions block; the block must be the very last thing',
  invalid_json: 'the hiku-actions block was not valid JSON',
  schema: 'the hiku-actions JSON did not match {"ask": [at most 2 strings], "tool_calls": [at most 3 {"tool", "args"}], "choices": optional, "end_turn": true|false} with no other keys',
  say_too_long: 'the reply text before the block was longer than 4000 characters',
  args_too_long: 'a tool call had arguments that were far too long',
  choices: `"choices" must be {"questions": [1 to ${CHOICES_LIMITS.questionsMax} of {"header" (at most ${CHOICES_LIMITS.headerMax} characters), "question", "multi_select": true|false, "options": [${CHOICES_LIMITS.optionsMin} to ${CHOICES_LIMITS.optionsMax} of {"label", "description"}, one line each, labels all different, never "Something else" (the app adds it)]}]}, and it only ends a reply: no tool_calls and no ask beside it`,
});

function countWord(text: string, word: string): number {
  const lower = text.toLowerCase();
  let count = 0;
  let from = 0;
  for (;;) {
    const at = lower.indexOf(word, from);
    if (at === -1) return count;
    count += 1;
    from = at + word.length;
  }
}

/** The fence characters an opener line starts with (``` or ~~~, three or more), or null. */
function fenceOf(line: string): string | null {
  const trimmed = line.trim();
  const first = trimmed[0];
  if (first !== '`' && first !== '~') return null;
  let n = 0;
  while (n < trimmed.length && trimmed[n] === first) n += 1;
  return n >= 3 ? trimmed.slice(0, n) : null;
}

export function parseEnvelope(raw: string): EnvelopeResult {
  if (typeof raw !== 'string' || raw.trim() === '') return { ok: false, reason: 'empty' };
  if (raw.length > ENVELOPE_MAX_CHARS) return { ok: false, reason: 'too_long' };
  const text = raw.replace(/\r\n?/g, '\n');

  const mentions = countWord(text, ENVELOPE_FENCE_WORD);
  if (mentions === 0) return { ok: false, reason: 'no_block' };
  if (mentions > 1) return { ok: false, reason: 'multiple_blocks' };

  const lines = text.split('\n');
  let openIndex = -1;
  let fence = '';
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].toLowerCase().includes(ENVELOPE_FENCE_WORD)) continue;
    const f = fenceOf(lines[i]);
    // The one mention must be an opener line: the fence, the word, nothing else.
    if (!f || lines[i].trim().slice(f.length).trim().toLowerCase() !== ENVELOPE_FENCE_WORD) {
      return { ok: false, reason: 'no_block' };
    }
    openIndex = i;
    fence = f;
    break;
  }
  if (openIndex === -1) return { ok: false, reason: 'no_block' };

  let closeIndex = -1;
  for (let i = openIndex + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed.length >= fence.length && trimmed === fence[0].repeat(trimmed.length)) {
      closeIndex = i;
      break;
    }
  }
  if (closeIndex === -1) return { ok: false, reason: 'unclosed_block' };
  for (let i = closeIndex + 1; i < lines.length; i += 1) {
    if (lines[i].trim() !== '') return { ok: false, reason: 'text_after_block' };
  }

  const say = lines.slice(0, openIndex).join('\n').trim();
  if (say.length > ENVELOPE_SAY_MAX_CHARS) return { ok: false, reason: 'say_too_long' };

  let json: unknown;
  try {
    json = JSON.parse(lines.slice(openIndex + 1, closeIndex).join('\n'));
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  const parsed = actionsSchema.safeParse(json);
  if (!parsed.success) return { ok: false, reason: 'schema' };
  for (const call of parsed.data.tool_calls) {
    if (!call.args || typeof call.args !== 'object' || Array.isArray(call.args)) return { ok: false, reason: 'schema' };
    if (JSON.stringify(call.args).length > ENVELOPE_ARGS_MAX_CHARS) return { ok: false, reason: 'args_too_long' };
  }
  let choices: HikuChoices | null = null;
  if (parsed.data.choices !== undefined && parsed.data.choices !== null) {
    choices = parseChoices(parsed.data.choices);
    const asks = parsed.data.ask.some((a) => a.trim() !== '');
    if (!choices || parsed.data.tool_calls.length > 0 || asks) return { ok: false, reason: 'choices' };
  }
  return {
    ok: true,
    say,
    actions: {
      ask: parsed.data.ask.map((a) => a.trim()).filter((a) => a !== ''),
      tool_calls: parsed.data.tool_calls.map((c) => ({ tool: c.tool, args: c.args as Record<string, unknown> })),
      choices,
      end_turn: parsed.data.end_turn,
    },
  };
}
