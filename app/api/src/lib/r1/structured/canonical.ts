/**
 * Structured Lexy bots: canonical JSON and the shas (design v3, sections 2.2 and 4).
 *
 * The canonical form is a contract shared with the database format checks, the worker and the
 * web, so it is written out by hand rather than left to `JSON.stringify` defaults:
 *
 * - objects: keys sorted by UTF-16 code unit (`Array.prototype.sort` default; every key in these
 *   documents is ASCII, so this equals Python's `sort_keys=True`), keys whose value is
 *   `undefined` left out;
 * - no whitespace anywhere: `{"a":1,"b":[true,null]}`;
 * - strings exactly as `JSON.stringify` writes them (equal to Python's
 *   `json.dumps(..., ensure_ascii=False)` for well-formed text: `"` `\\` `\b` `\f` `\n` `\r` `\t`
 *   escaped, other characters below U+0020 as `\u00xx` with lower-case hex, everything else
 *   literal, no Unicode normalisation);
 * - numbers: safe integers only, written in decimal (`30`, `-5`, `0`); any other number throws,
 *   so a float can never make the two languages disagree;
 * - `true`, `false`, `null`; arrays keep their order;
 * - refused with `CanonicalJsonError` (P3): non-plain objects (Date, Map, Set, class instances;
 *   only prototype `Object.prototype` or null is plain), strings or keys with a lone surrogate,
 *   nesting deeper than 64 (the top value is depth 0).
 *
 * The sha is the lower-case hex SHA-256 of the canonical text's UTF-8 bytes.
 */
import { createHash } from 'node:crypto';

export class CanonicalJsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CanonicalJsonError';
  }
}

/** Nesting deeper than this is refused (P3). */
export const CANONICAL_MAX_DEPTH = 64;

/** True when `text` has no lone surrogate (well-formed Unicode). Linear scan. */
export function isWellFormedText(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function writeString(text: string, out: string[], path: string): void {
  if (!isWellFormedText(text)) throw new CanonicalJsonError(`canonical JSON refuses ill-formed text (at ${path || '$'})`);
  out.push(JSON.stringify(text));
}

function write(value: unknown, out: string[], path: string, depth = 0): void {
  if (depth > CANONICAL_MAX_DEPTH) {
    throw new CanonicalJsonError(`canonical JSON refuses nesting deeper than ${CANONICAL_MAX_DEPTH} (at ${path || '$'})`);
  }
  if (value === null) {
    out.push('null');
    return;
  }
  switch (typeof value) {
    case 'boolean':
      out.push(value ? 'true' : 'false');
      return;
    case 'number':
      if (!Number.isSafeInteger(value)) {
        throw new CanonicalJsonError(`canonical JSON allows safe integers only (at ${path || '$'})`);
      }
      out.push(Object.is(value, -0) ? '0' : String(value));
      return;
    case 'string':
      writeString(value, out, path);
      return;
    case 'object': {
      if (Array.isArray(value)) {
        out.push('[');
        value.forEach((item, index) => {
          if (index > 0) out.push(',');
          write(item === undefined ? null : item, out, `${path}[${index}]`, depth + 1);
        });
        out.push(']');
        return;
      }
      if (!isPlainObject(value as object)) {
        throw new CanonicalJsonError(`canonical JSON refuses a non-plain object (at ${path || '$'})`);
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
      out.push('{');
      keys.forEach((key, index) => {
        if (index > 0) out.push(',');
        writeString(key, out, `${path}.<key>`);
        out.push(':');
        write(record[key], out, `${path}.${key}`, depth + 1);
      });
      out.push('}');
      return;
    }
    default:
      throw new CanonicalJsonError(`canonical JSON cannot hold a ${typeof value} (at ${path || '$'})`);
  }
}

/** The canonical JSON text of `value` (rules in the header). Throws `CanonicalJsonError`. */
export function canonicalJson(value: unknown): string {
  const out: string[] = [];
  write(value, out, '');
  return out.join('');
}

/** Lower-case hex SHA-256 of the UTF-8 bytes of `text`. */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** SHA-256 of the canonical JSON of any value: the same for every key order. */
export function canonicalScriptSha(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

/** The spoken settings stored in each version (`r1_bot_versions.spoken`). */
export interface SpokenSettings {
  max_minutes: number;
  role_name: string;
  job_description: string;
  candidate_facts: string;
}

/**
 * `r1_bot_versions.content_sha`: SHA-256 of canonical `{script, scorecard, spoken}` (section 2.2).
 * The three values are hashed as given (parse them first so defaults and stripping are applied).
 */
export function contentSha(input: { script: unknown; scorecard: unknown; spoken: SpokenSettings }): string {
  return canonicalScriptSha({ script: input.script, scorecard: input.scorecard, spoken: input.spoken });
}

/** `r1_bot_versions.scorecard_sha`: SHA-256 of canonical `{scorecard}`, the scorecard under its own key. */
export function scorecardSha(scorecard: unknown): string {
  return canonicalScriptSha({ scorecard });
}

/**
 * `question.from_sha` of a generated question (section 4): SHA-256 of canonical
 * `{title, kind, requirements, section_goal, role_name, job_description}`. Topics outside the
 * main interview use `section_goal: ''`. Strings are hashed exactly as stored (no trimming).
 */
export function questionSourceSha(input: {
  title: string;
  kind: string;
  requirements: string;
  section_goal: string;
  role_name: string;
  job_description: string;
}): string {
  return canonicalScriptSha({
    title: input.title,
    kind: input.kind,
    requirements: input.requirements,
    section_goal: input.section_goal,
    role_name: input.role_name,
    job_description: input.job_description,
  });
}

/**
 * `levels.from_sha` of written rating levels (section 4): SHA-256 of canonical
 * `{requirements, section_goal}`; `section_goal: ''` outside the main interview.
 */
export function levelsSourceSha(input: { requirements: string; section_goal: string }): string {
  return canonicalScriptSha({ requirements: input.requirements, section_goal: input.section_goal });
}
