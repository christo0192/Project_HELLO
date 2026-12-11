/**
 * `candidate_session_word_counts` (migration 0185, M045 S13) counts words as the API's TypeScript does.
 *
 * The TypeScript rule (routes/candidates.ts, the candidate page) is
 * `(text ?? '').trim().split(/\s+/).filter(Boolean).length`: the number of maximal runs of characters
 * that are not JavaScript whitespace. The SQL counts `regexp_count(text, '[^<class>]+')`. This file
 * pins both halves of the parity that does not need a database:
 *   1. the class written in the migration is EXACTLY the set of characters JavaScript's `\s` matches,
 *      checked over every code point (so no locale, and no Postgres idea of a space, decides);
 *   2. the awkward strings and their counts in app/supabase/tests/m045_r1_reads_assert.sql §4 are
 *      what JavaScript counts. That SQL test proves Postgres gives the same numbers.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const MIGRATION = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../supabase/migrations/0185_m045_r1_list_and_detail_reads.sql',
);

const jsWords = (text: string | null): number => (text ?? '').trim().split(/\s+/).filter(Boolean).length;

/** The code points of the bracket class `[^...]` the migration counts with. */
function migrationWhitespace(): Set<number> {
  const sql = readFileSync(MIGRATION, 'utf8');
  const match = /regexp_count\(t\.text,\s*'\[\^((?:\\u[0-9a-f]{4}(?:-\\u[0-9a-f]{4})?)+)\]\+'\)/i.exec(sql);
  if (!match) throw new Error('the word class was not found in the migration');
  const set = new Set<number>();
  for (const part of match[1]!.matchAll(/\\u([0-9a-f]{4})(?:-\\u([0-9a-f]{4}))?/gi)) {
    const from = parseInt(part[1]!, 16);
    const to = part[2] ? parseInt(part[2], 16) : from;
    for (let c = from; c <= to; c += 1) set.add(c);
  }
  return set;
}

/** Every code point JavaScript's `\s` matches. */
function javascriptWhitespace(): Set<number> {
  const set = new Set<number>();
  for (let c = 0; c <= 0x10ffff; c += 1) {
    if (c >= 0xd800 && c <= 0xdfff) continue;
    if (/^\s$/u.test(String.fromCodePoint(c))) set.add(c);
  }
  return set;
}

/** Same strings, same numbers, as m045_r1_reads_assert.sql §4. */
const AWKWARD: Array<[string, number]> = [
  ['Yes of course', 3],
  ['  two   spaces  ', 2],
  ['line one\nline two\r\nthree\tfour', 6],
  ['', 0],
  [' \t\n\r ', 0],
  ['a\u000bb\u000cc', 3],
  ['a\u00a0b', 2],
  ['a\u0085b', 1],
  ['a\u200bb', 1],
  ['a\u180eb', 1],
  ['a\u1680b\u2000c\u200ad\u2028e\u2029f\u202fg\u205fh\u3000i\ufeffj', 10],
  ['\u0928\u092e\u0938\u094d\u0924\u0947 \u0926\u0941\u0928\u093f\u092f\u093e', 2],
  ['\u4f60\u597d\u4e16\u754c', 1],
  ['emoji \ud83d\ude00 test', 3],
  ['done.', 1],
];

describe('the word count in SQL counts as the TypeScript does', () => {
  it('names exactly JavaScript\'s whitespace, every code point checked', () => {
    const sql = [...migrationWhitespace()].sort((a, b) => a - b);
    const js = [...javascriptWhitespace()].sort((a, b) => a - b);
    expect(sql).toEqual(js);
    // The class is written the same way (no `\s`, no [[:space:]]) wherever it is applied.
    expect(js.map((c) => c.toString(16))).toEqual([
      '9', 'a', 'b', 'c', 'd', '20', 'a0', '1680', '2000', '2001', '2002', '2003', '2004', '2005', '2006', '2007',
      '2008', '2009', '200a', '2028', '2029', '202f', '205f', '3000', 'feff',
    ]);
  });

  it('the same rule without the `u` flag (the route\'s regular expression) matches the same characters', () => {
    for (let c = 0; c <= 0xffff; c += 1) {
      const ch = String.fromCharCode(c);
      expect(/\s/.test(ch)).toBe(/^\s$/u.test(ch));
    }
  });

  it.each(AWKWARD)('%j is %i words', (text, words) => {
    expect(jsWords(text)).toBe(words);
  });

  it('null text is no words', () => {
    expect(jsWords(null)).toBe(0);
  });

  it('the SQL test\'s session total is their sum', () => {
    expect(AWKWARD.reduce((sum, [, n]) => sum + n, 0)).toBe(36);
  });
});
