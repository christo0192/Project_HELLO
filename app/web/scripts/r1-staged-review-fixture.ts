/**
 * M037: regenerates app/web/src/test/fixtures/r1-staged-review-projection.json from the API's
 * cross-language call-map fixture (app/api/src/__tests__/fixtures/r1-staged-call-map.json), using
 * the API's own parseR1CallMap, projectR1CallMap and computeStagedScore (app/api/src/lib/r1).
 * Each case is one `call_maps` entry exactly as the review route sends it. Run it whenever the
 * worker regenerates the API fixture (a new staged content revision); r1-staged-review.test.ts
 * fails until the two agree.
 *
 * Run from the repository root with Node 22.18 or newer (built-in type stripping; no packages
 * and no node_modules are needed):
 *   node app/web/scripts/r1-staged-review-fixture.ts
 * Add `--check` to only report whether the committed fixture is current (exit 1 when stale).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { R1ModeRow, R1RawEvidenceTurn } from '../../api/src/lib/r1/call-map.js';

// The API sources import each other as `./x.js` (compiled names); point those at the `.ts` files.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith('.') && specifier.endsWith('.js')) return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
      throw error;
    }
  },
});
const { parseR1CallMap, projectR1CallMap } = await import('../../api/src/lib/r1/call-map.js');
const { computeStagedScore } = await import('../../api/src/lib/r1/staged-score.js');

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const API_FIXTURE = resolve(ROOT, 'app/api/src/__tests__/fixtures/r1-staged-call-map.json');
const WEB_FIXTURE = resolve(ROOT, 'app/web/src/test/fixtures/r1-staged-review-projection.json');
const SESSION = 'session-staged';
const NOTE = 'Generated from app/api/src/__tests__/fixtures/r1-staged-call-map.json by the API\'s own '
  + 'parseR1CallMap, projectR1CallMap and computeStagedScore (app/api/src/lib/r1). Each case is one '
  + 'call_maps entry exactly as the review route sends it. Turns keep index, speaker and phase only. '
  + 'Regenerate when that fixture changes; r1-staged-review.test.ts checks the maps still match it.';

type Turn = { turn_index: number; speaker: string; phase: string; text: string };
type Scenario = { turns: Turn[]; map: Record<string, unknown> };
const api = JSON.parse(readFileSync(API_FIXTURE, 'utf8')) as {
  pins: { content_sha256: string; content_version: string };
  scenarios: Record<'enrolled' | 'early_end' | 'noisy', Scenario>;
};

const marker: R1ModeRow = { session_id: SESSION, event_type: 'session_facts', payload: { roleplay_mode: 'staged_v1', origin: 'api_context' } };
const worker = (callMap: unknown, pins: unknown = api.pins): R1ModeRow => ({
  session_id: SESSION, event_type: 'session_facts', payload: { pins, roleplay_mode: 'staged_v1', call_map: callMap },
});
const raw = (turns: readonly Turn[]): R1RawEvidenceTurn[] => turns.map((turn) => ({ session_id: SESSION, ...turn }));
const placed = (turns: readonly Turn[]) => turns.map(({ turn_index, speaker, phase }) => ({ turn_index, speaker, phase }));
const shown = { hideWords: false, withheld: false };

/** The review route's entry for these rows, as it would send it. */
const entry = (rows: readonly R1ModeRow[], turns: readonly Turn[], visibility = shown) => {
  const projected = projectR1CallMap(parseR1CallMap(rows, SESSION), raw(turns), SESSION, visibility);
  if (!projected) throw new Error('a staged case projected as legacy');
  return projected;
};
const scored = (name: keyof typeof api.scenarios) => {
  const s = api.scenarios[name];
  const rows = [marker, worker(s.map)];
  return { turns: placed(s.turns), entry: entry(rows, s.turns), staged_score: computeStagedScore(parseR1CallMap(rows, SESSION), raw(s.turns), SESSION) };
};

const enrolled = api.scenarios.enrolled;
const startup = { schema: 1, mode: 'staged_v1', content_version: api.pins.content_version, complete: false, truncated: false, events: [] };
const noisy = scored('noisy');
const { map: _noisyMap, ...noisyEntry } = noisy.entry;
const cases = {
  enrolled: scored('enrolled'),
  early_end: scored('early_end'),
  // The noisy map and turns are long; the web test reads them from the API fixture itself.
  noisy: { map_and_turns_from: 'r1-staged-call-map.json#scenarios.noisy', entry: noisyEntry, staged_score: noisy.staged_score },
  withheld: { entry: entry([marker, worker(enrolled.map)], enrolled.turns, { hideWords: false, withheld: true }) },
  marker_only: { turns: [], entry: entry([marker], []) },
  startup_only: { turns: [], entry: entry([marker, worker(startup)], []) },
  invalid: { turns: [], entry: entry([marker, worker(startup, { ...api.pins, content_sha256: '0'.repeat(64) })], []) },
};
if (cases.invalid.entry.status !== 'invalid' || cases.startup_only.entry.status !== 'incomplete'
  || cases.marker_only.entry.map !== null || cases.enrolled.entry.status !== 'complete') {
  throw new Error('a fixture case no longer has the status it is named for');
}

/** Two-level readable JSON: an object or array whose values are all scalars stays on one line. */
const flat = (value: unknown): boolean => value === null || typeof value !== 'object'
  || (Array.isArray(value) ? value.every((item) => item === null || typeof item !== 'object')
    : Object.values(value).every((item) => item === null || typeof item !== 'object'
      || (Array.isArray(item) ? item.every((inner) => inner === null || typeof inner !== 'object') : Object.keys(item).length === 0)));
const inline = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(inline).join(value.every((item) => typeof item === 'number') ? ',' : ', ')}]`;
  }
  return `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${inline(item)}`).join(', ')}}`;
};
const format = (value: unknown, depth = 0): string => {
  if (flat(value) && depth > 0) return inline(value);
  const pad = ' '.repeat(depth + 1);
  if (Array.isArray(value)) {
    return value.length === 0 ? '[]' : `[\n${value.map((item) => pad + format(item, depth + 1)).join(',\n')}\n${' '.repeat(depth)}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  return entries.length === 0 ? '{}'
    : `{\n${entries.map(([key, item]) => `${pad}${JSON.stringify(key)}: ${format(item, depth + 1)}`).join(',\n')}\n${' '.repeat(depth)}}`;
};

const text = `${format({ note: NOTE, session_id: SESSION, cases })}\n`;
if (process.argv.includes('--check')) {
  const current = readFileSync(WEB_FIXTURE, 'utf8') === text;
  console.log(current ? 'r1-staged-review-projection.json is current' : 'r1-staged-review-projection.json is stale: regenerate it');
  process.exit(current ? 0 : 1);
}
writeFileSync(WEB_FIXTURE, text);
console.log(`wrote ${WEB_FIXTURE}`);
