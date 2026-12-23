/**
 * access-matrix-record.ts: turns what one request did into the lines the access-matrix goldens hold.
 *
 * Every seeded id is written by name (`<candidate:mine>`), so a golden reads as "whose record", never as a
 * uuid. Anything a run makes up (new ids, digests, times) becomes a fixed word, so two runs, and two
 * machines, write the same bytes.
 */
import { splitTopLevel, type MatrixDb, type Row } from './access-matrix-db.js';

/** Seeded text worth recognising in an answer: `id or phone number` to `<name>`. */
export type Names = ReadonlyMap<string, string>;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** The random tail of a new file's name, after the record it belongs to. */
const TAIL = /(?<=>-)[0-9a-f]{8}(?=\.)/g;
const TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g;
/** The made-up id of a question or a section in a Lexy bot's script. */
const SCRIPT_ID = /\b([ts])_[a-z0-9]{10}\b/g;
const OPAQUE = /[A-Za-z0-9_+/=-]{32,}/g;
/** A machine word (a status, a code, a kind): kept as it is, since it can say what a principal may do. */
const WORD = /^[a-z][a-z0-9_.:-]{0,63}$/;

export function named(text: string, names: Names): string {
  let out = text;
  for (const [value, name] of names) if (out.includes(value)) out = out.split(value).join(name);
  return out.replace(UUID, '<id>').replace(TAIL, '<random>').replace(TIME, '<time>')
    .replace(SCRIPT_ID, (_m, kind) => (kind === 't' ? '<topic>' : '<section>'))
    .replace(OPAQUE, (m) => (/\d/.test(m) && /[a-z]/i.test(m) ? '<opaque>' : m));
}

function sortedObject(value: Row, each: (v: unknown, key: string) => unknown): Row {
  return Object.fromEntries(Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => [k, each(value[k], k)]));
}

/** A value a handler sent to the database: kept whole, but for made-up ids, times and long text. */
function sent(value: unknown, names: Names): unknown {
  if (value instanceof Date) return '<time>';
  if (typeof value === 'string') {
    const text = named(value, names);
    return text.length > 160 ? `<text of ${text.length > 1000 ? 'over 1000' : 'over 160'} characters>` : text;
  }
  if (Array.isArray(value)) return value.map((v) => sent(v, names));
  if (typeof value === 'object' && value !== null) return sortedObject(value as Row, (v) => sent(v, names));
  return value;
}

/**
 * The shape of an answer: every key, numbers, booleans, nulls, machine words and seeded names as they are;
 * any other text as `text`. An error answer (4xx, 5xx) keeps its message, which is part of the contract.
 */
function shape(value: unknown, names: Names, verbatim: boolean): unknown {
  if (typeof value === 'string') {
    const text = named(value, names);
    if (verbatim || WORD.test(text) || /^<[^<>]+>$/.test(text)) return text;
    const inside = [...new Set(text.match(/<[a-z0-9 -]+:[a-z]+>/g) ?? [])].sort();
    return inside.length > 0 ? `text with ${inside.join(' ')}` : 'text';
  }
  if (Array.isArray(value)) return value.map((v) => shape(v, names, verbatim));
  if (typeof value === 'object' && value !== null) {
    const out: Row = {};
    for (const key of Object.keys(value).sort()) {
      const inner = (value as Row)[key];
      // A rubric line's name (`r1_…`, `metric_0`) says nothing about access, and the secret scan takes it for an API key.
      out[named(key, names)] = key === 'key' && typeof inner === 'string' && /\d/.test(inner) ? 'text' : shape(inner, names, verbatim);
    }
    return out;
  }
  return value;
}

const line = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));

/** Every call, once, sorted: neither order nor repetition is part of the record. */
export function describeCalls(calls: MatrixDb['calls'], names: Names): string[] {
  const lines = calls.map((call) => {
    const filters = call.filters.map(([column, op, value]) => (
      op === 'or' ? `or(${named(splitTopLevel(String(value)).sort().join(','), names)})`
        : op === 'in' && Array.isArray(value) ? `${column} in ${line(sent([...value].map(String).sort(), names))}`
          : `${column} ${op} ${line(sent(value, names))}`)).sort();
    const values = call.values === undefined ? '' : ` ${line(sent(call.values, names))}`;
    return `${call.kind} ${named(call.target, names)}${values}${filters.length > 0 ? ` where ${filters.join(' and ')}` : ''}`;
  });
  return [...new Set(lines)].sort();
}

/** The answer's body as lines, one per top-level key (or list item), so a diff points at the field. */
export function describeBody(status: number, contentType: string, body: unknown, text: string, names: Names): string[] {
  if (!contentType.includes('json')) {
    if (text === '') return ['(empty)'];
    const inside = [...new Set(named(text, names).match(/<[a-z0-9 -]+:[a-z]+>/g) ?? [])].sort();
    return [`${contentType.split(';')[0] || 'no type'}${inside.length > 0 ? ` with ${inside.join(' ')}` : ''}`];
  }
  const shaped = shape(body, names, status >= 400);
  if (Array.isArray(shaped)) return shaped.length === 0 ? ['[]'] : shaped.flatMap((item, i) => fields(item, `[${i}]`));
  return fields(shaped, '');
}

function fields(value: unknown, at: string): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [`${at || 'body'} = ${line(value)}`];
  const keys = Object.keys(value);
  if (keys.length === 0) return [`${at || 'body'} = {}`];
  return keys.flatMap((key) => {
    const v = (value as Row)[key];
    const path = at ? `${at}.${key}` : key;
    // One level into a list of records or a nested record: enough to point at the row, short enough to read.
    if (!at && Array.isArray(v) && v.length > 0 && typeof v[0] === 'object') return v.map((item, i) => `${path}[${i}] = ${line(item)}`);
    return [`${path} = ${line(v)}`];
  });
}
