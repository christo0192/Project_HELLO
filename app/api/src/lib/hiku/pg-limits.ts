/**
 * Ask Hiku: sizes and encodings measured the way Postgres measures them (review F3), so a value the
 * engine accepts is never refused by a 0195 CHECK and the in-memory store refuses what production
 * would refuse.
 *
 *  - `pgJsonbOctets(v)`: octet_length(v::jsonb::text). jsonb prints a space after every `,` and `:`
 *    (`{"a": 1, "b": [1, 2]}`) and keeps non-ASCII characters as UTF-8.
 *  - `hasBadText(v)`: a NUL (U+0000; refused by text and jsonb) or a lone UTF-16 surrogate (refused
 *    by jsonb, mangled by text) anywhere in a string or object key.
 *  - `cleanText(s)`: drops NUL and replaces lone surrogates with U+FFFD.
 */

/** Our own caps, well below the 0195 CHECKs (65,536 for summaries / previews / cards). */
export const PG_CAPS = Object.freeze({
  argsOctets: 200_000, // CHECK 262,144
  summaryOctets: 48_000, // CHECK 65,536
  previewOctets: 40_000, // CHECK 65,536 (the card carries the preview plus a few fields)
  cardOctets: 48_000, // CHECK 65,536
});

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_G = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export function isBadString(s: string): boolean {
  return s.includes('\u0000') || LONE_SURROGATE.test(s);
}

export function cleanText(s: string): string {
  return s.replace(/\u0000/g, '').replace(LONE_SURROGATE_G, '\uFFFD');
}

/** True when a NUL or a lone surrogate appears in any string or key of `value`. */
export function hasBadText(value: unknown, depth = 0): boolean {
  if (depth > 64) return true;
  if (typeof value === 'string') return isBadString(value);
  if (Array.isArray(value)) return value.some((v) => hasBadText(v, depth + 1));
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (isBadString(k) || hasBadText(v, depth + 1)) return true;
    }
  }
  return false;
}

/** Deep copy with every string and key cleaned (`cleanText`). */
export function cleanDeep<T>(value: T, depth = 0): T {
  if (depth > 64) return null as T;
  if (typeof value === 'string') return cleanText(value) as T;
  if (Array.isArray(value)) return value.map((v) => cleanDeep(v, depth + 1)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value)) out[cleanText(k)] = cleanDeep(v, depth + 1);
    return JSON.parse(JSON.stringify(out)) as T;
  }
  return value;
}

/** octet_length(value::jsonb::text), Infinity for something jsonb cannot hold. */
export function pgJsonbOctets(value: unknown, depth = 0): number {
  if (depth > 64) return Number.POSITIVE_INFINITY;
  if (value === null || value === undefined) return 4;
  switch (typeof value) {
    case 'boolean':
      return value ? 4 : 5;
    case 'number':
      return Number.isFinite(value) ? String(value).length : Number.POSITIVE_INFINITY;
    case 'string':
      return Buffer.byteLength(JSON.stringify(value), 'utf8');
    case 'object': {
      if (Array.isArray(value)) {
        if (value.length === 0) return 2;
        return 2 + value.reduce((n: number, v) => n + pgJsonbOctets(v, depth + 1), 0) + 2 * (value.length - 1);
      }
      const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
      if (entries.length === 0) return 2;
      let n = 2 + 2 * (entries.length - 1);
      for (const [k, v] of entries) n += Buffer.byteLength(JSON.stringify(k), 'utf8') + 2 + pgJsonbOctets(v, depth + 1);
      return n;
    }
    default:
      return Number.POSITIVE_INFINITY;
  }
}
