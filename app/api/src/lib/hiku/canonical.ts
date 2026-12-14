/**
 * Ask Hiku: canonical JSON and hashes (design section 4: canonical args, args_hash, preview_hash).
 *
 * Canonical form: object keys sorted by code unit, no whitespace, arrays in order, only JSON values
 * (undefined members dropped, non-finite numbers refused). Built as a string directly, so a key such
 * as `__proto__` is serialised like any other key and never touches a prototype.
 */

import { createHash } from 'node:crypto';

export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new Error('canonical_json_non_finite');
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
      const entries = Object.keys(value as object)
        .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
      return `{${entries.join(',')}}`;
    }
    default:
      throw new Error('canonical_json_unsupported');
  }
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** sha256 of the canonical JSON of `value`: 64 lower-case hex characters. */
export function canonicalHash(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

/** A JSON-safe deep copy in canonical key order (what is stored as `args` / `preview`). */
export function canonicalCopy<T>(value: T): T {
  return JSON.parse(canonicalJson(value)) as T;
}
