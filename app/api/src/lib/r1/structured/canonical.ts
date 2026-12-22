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
 * - `true`, `false`, `null`; arrays keep their order.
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

function write(value: unknown, out: string[], path: string): void {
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
      out.push(JSON.stringify(value));
      return;
    case 'object': {
      if (Array.isArray(value)) {
        out.push('[');
        value.forEach((item, index) => {
          if (index > 0) out.push(',');
          write(item === undefined ? null : item, out, `${path}[${index}]`);
        });
        out.push(']');
        return;
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
      out.push('{');
      keys.forEach((key, index) => {
        if (index > 0) out.push(',');
        out.push(JSON.stringify(key), ':');
        write(record[key], out, `${path}.${key}`);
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
