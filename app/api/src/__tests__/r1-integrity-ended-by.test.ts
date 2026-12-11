/**
 * Contracts 1.6 R29: the API's closed list of `measured.ended_by` words (R1_INTEGRITY_ENDED_BY in
 * lib/r1/meet/integrity/wire.ts) is a copy of the watcher's README ("What `measured` carries"). This
 * test reads the README (and, as a second witness, the words the watcher's code writes) and fails on
 * any drift in either direction. The watcher is only read here, never changed.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { R1_INTEGRITY_ENDED_BY, r1IntegrityEndedByKnown } from '../lib/r1/meet/integrity/wire.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const watcher = path.resolve(here, '../../../r1-watch');
const readme = readFileSync(path.join(watcher, 'README.md'), 'utf8').replace(/\r\n/g, '\n');

/**
 * Every word the README names for `ended_by`, in table rows only. Two shapes occur:
 *   `ended_by` (`a`, `b`)            the backticked words up to the matching `)`
 *   `ended_by` = `a` (prose), `b`    the backticked words outside parentheses, up to the cell's end
 */
function endedByWordsOf(markdown: string): string[] {
  const words: string[] = [];
  for (const line of markdown.split('\n')) {
    if (!line.startsWith('|')) continue;
    let from = 0;
    for (;;) {
      const at = line.indexOf('`ended_by`', from);
      if (at < 0) break;
      let i = at + '`ended_by`'.length;
      while (line[i] === ' ') i += 1;
      const shape = line[i];
      if (shape !== '(' && shape !== '=') throw new Error(`unexpected ended_by shape: ${line.slice(at, at + 40)}`);
      i += 1;
      let depth = shape === '(' ? 1 : 0;
      for (; i < line.length; i += 1) {
        const ch = line[i];
        if (ch === '(') depth += 1;
        else if (ch === ')') { depth -= 1; if (shape === '(' && depth === 0) break; }
        else if (ch === '|' && depth === 0) break;
        else if (ch === '`') {
          const close = line.indexOf('`', i + 1);
          if (close < 0) throw new Error('unclosed backtick');
          if ((shape === '(' && depth === 1) || (shape === '=' && depth === 0)) words.push(line.slice(i + 1, close));
          i = close;
        }
      }
      from = i;
    }
  }
  return words;
}

describe('R1_INTEGRITY_ENDED_BY (contracts 1.6 R29)', () => {
  const fromReadme = endedByWordsOf(readme);

  it('the README section the list is copied from is still there', () => {
    expect(readme).toContain('## What `measured` carries');
    expect(fromReadme.length).toBeGreaterThanOrEqual(R1_INTEGRITY_ENDED_BY.length);
  });

  it('is exactly the README\'s words, no more and no fewer', () => {
    expect([...new Set(fromReadme)].sort()).toEqual([...R1_INTEGRITY_ENDED_BY].sort());
    expect(new Set(R1_INTEGRITY_ENDED_BY).size).toBe(R1_INTEGRITY_ENDED_BY.length);
  });

  it('holds every word the watcher\'s code writes (its socket-close tuple and each literal)', () => {
    const code = readdirSync(path.join(watcher, 'r1_watch'), { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.py'))
      .map((name) => readFileSync(path.join(watcher, 'r1_watch', name), 'utf8'))
      .join('\n');
    const close = /ENDED_BY_CLOSE = \(([^)]*)\)/.exec(code);
    expect(close).not.toBeNull();
    const written = [
      ...[...close![1]!.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!),
      ...[...code.matchAll(/"ended_by": "([a-z_]+)"/g)].map((m) => m[1]!),
    ];
    expect(written.length).toBeGreaterThan(6);
    for (const word of written) expect(R1_INTEGRITY_ENDED_BY, word).toContain(word);
  });

  it('the parser reads both README shapes and ignores prose', () => {
    expect(endedByWordsOf('| x | `ended_by` = `a` (the `b` case), `c` (more); also `d` | `e` |\n`ended_by` (`z`)'))
      .toEqual(['a', 'c', 'd']);
    expect(endedByWordsOf('| y | `duration_s`, `ended_by` (`p`, `q`); always: `r` |')).toEqual(['p', 'q']);
  });

  it('the check: absent is fine, a listed string is fine, anything else is not', () => {
    expect(r1IntegrityEndedByKnown({})).toBe(true);
    expect(r1IntegrityEndedByKnown({ duration_s: 1 })).toBe(true);
    for (const word of R1_INTEGRITY_ENDED_BY) expect(r1IntegrityEndedByKnown({ ended_by: word })).toBe(true);
    for (const bad of ['', 'Call_end', 'face_returned', 1, true, null]) expect(r1IntegrityEndedByKnown({ ended_by: bad })).toBe(false);
  });
});
