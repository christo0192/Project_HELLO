/**
 * Ask Hiku: redaction for everything the engine stores about a tool call (args, result summaries).
 * Wraps `redactForAudit` (lib/audit.ts, unchanged) and closes three gaps found in review:
 *
 *  1. The brain turns every `@` into U+FF20 (R23), so an e-mail address the model echoes is written
 *     with the fullwidth sign and slips past the audit pattern. Strings are NFKC-normalised first
 *     (U+FF20 -> `@`, fullwidth digits -> digits) for the redaction pass, and e-mail addresses are
 *     also matched case-insensitively.
 *  2. Phone numbers written with spaces, dashes or dots (`+1 555 010 0000`): any run of 10 or more
 *     digits with those separators (and an optional leading +) is redacted.
 *  3. Phone numbers as JSON numbers: any integer of 10 or more digits is redacted.
 * Sensitive keys are still dropped by `redactForAudit`.
 */

import { redactForAudit } from '../audit.js';

export const REDACTED = '[REDACTED]';

const EMAIL_ANY_CASE = /[^\s"'<>()[\]{},;:]+@[^\s"'<>()[\]{},;:]+\.[a-z]{2,}/gi;
const DIGIT_RUN = /\+?\d(?:[ .\-]?\d){9,}/g;

function normalise(value: unknown, depth: number): unknown {
  if (depth > 64) return null;
  if (typeof value === 'string') return value.normalize('NFKC');
  if (Array.isArray(value)) return value.map((v) => normalise(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value)) out[k] = normalise(v, depth + 1);
    return out;
  }
  return value;
}

function finish(value: unknown, depth: number): unknown {
  if (depth > 64) return null;
  if (typeof value === 'string') return value.replace(EMAIL_ANY_CASE, REDACTED).replace(DIGIT_RUN, REDACTED);
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(Math.trunc(value)) >= 1e9 ? REDACTED : value;
  if (Array.isArray(value)) return value.map((v) => finish(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === '__proto__') continue;
      out[k] = finish(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** A redacted, JSON-safe copy of `value` for storage. */
export function redactForHiku(value: unknown): unknown {
  return finish(redactForAudit(normalise(value, 0)), 0);
}
