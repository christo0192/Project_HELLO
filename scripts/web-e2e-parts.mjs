#!/usr/bin/env node

/**
 * web-e2e-parts.mjs: which spec files each part of the web E2E run takes.
 *
 * web-e2e.yml runs every PARTS entry as a job of its own. The spec files are dealt slowest first, each to the
 * part with the least work so far, by the times in web-e2e-times.json. The times only decide which part runs a
 * file, never whether it runs: a new file counts as UNKNOWN_SECONDS until the times are refreshed.
 *
 * The Meet glow tile's tests check how the page behaves on a processor of known speed, so on desktop they run
 * alone with one worker. On mobile they skip themselves, and are dealt like any other file.
 *
 * Nothing here is trusted for completeness: the web-e2e job lists every test of the suite itself and
 * check-e2e-results.mjs requires each of them exactly once over all parts.
 *
 * Usage:
 *   node scripts/web-e2e-parts.mjs <project> <part>              writes args=<playwright arguments> to $GITHUB_OUTPUT
 *   node scripts/web-e2e-parts.mjs times <results.json> [...]    prints new times (the mean per file and project)
 */

import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const E2E_DIR = path.join(HERE, '..', 'app', 'web', 'e2e');
export const TIMES_FILE = path.join(HERE, 'web-e2e-times.json');
export const UNKNOWN_SECONDS = 60;

const GLOW = 'r1-meet-glow.e2e.ts';

/** `only` is a part that takes exactly these files, on `workers` workers; the other parts share the rest. */
export const PARTS = Object.freeze([
  { project: 'desktop', part: '1' },
  { project: 'desktop', part: '2' },
  { project: 'desktop', part: '3' },
  { project: 'desktop', part: 'glow', only: [GLOW], workers: 1 },
  { project: 'mobile', part: '1' },
  { project: 'mobile', part: '2' },
]);

export const partName = ({ project, part }) => `${project}-${part}`;

/** Every spec file under the e2e folder, as a path from that folder, in a fixed order. */
export function specFiles(dir = E2E_DIR) {
  return readdirSync(dir, { recursive: true })
    .map((file) => String(file).replace(/\\/g, '/'))
    .filter((file) => file.endsWith('.e2e.ts'))
    .sort();
}

/** One project's files by part name. */
export function dealFiles(project, files, times) {
  const parts = PARTS.filter((entry) => entry.project === project);
  if (parts.length === 0) throw new Error(`no parts for the project ${project}`);
  const dealt = new Map(parts.map(({ part, only = [] }) => [part, files.filter((file) => only.includes(file))]));
  const alone = new Set(parts.flatMap(({ only = [] }) => only));
  // `npm run e2e` leaves out every test tagged @shots, and these files hold nothing else.
  const seconds = (file) => times[project]?.[file] ?? (/(?:^|[./])shots\.e2e\.ts$/.test(file) ? 0 : UNKNOWN_SECONDS);
  const load = new Map(parts.filter(({ only }) => !only).map(({ part }) => [part, 0]));
  const rest = files.filter((file) => !alone.has(file)).sort((a, b) => seconds(b) - seconds(a) || (a < b ? -1 : 1));
  for (const file of rest) {
    const [part] = [...load].reduce((least, next) => (next[1] < least[1] ? next : least));
    dealt.get(part).push(file);
    load.set(part, load.get(part) + seconds(file));
  }
  return dealt;
}

/** The Playwright arguments of one part. Throws for an unknown part and for one with nothing to run. */
export function partArguments(project, part, files, times) {
  const entry = PARTS.find((known) => known.project === project && known.part === part);
  if (!entry) throw new Error(`there is no part ${project} ${part}`);
  const chosen = dealFiles(project, files, times).get(part);
  // No filter at all would run the whole suite, so an empty part is an error, not an empty argument list.
  if (chosen.length === 0) throw new Error(`the part ${project} ${part} has no spec file`);
  for (const file of chosen) {
    if (!/^[\w./-]+$/.test(file)) throw new Error(`a spec file name may only use letters, digits, dot, dash, _ and /: ${file}`);
  }
  // A filter is matched against the whole path: the leading slash keeps app.e2e.ts from also taking whatsapp.e2e.ts.
  return [...(entry.workers ? [`--workers=${entry.workers}`] : []), ...chosen.map((file) => `/${file}`)];
}

/** The mean seconds per project and file over several reports. */
export function timesFrom(reports) {
  const sums = {};
  for (const report of reports) {
    const seen = {};
    const visit = (suite) => {
      for (const spec of suite.specs ?? []) {
        for (const test of spec.tests) {
          const key = [test.projectName, spec.file];
          seen[key] ??= { key, ms: 0 };
          seen[key].ms += test.results.reduce((sum, result) => sum + result.duration, 0);
        }
      }
      for (const inner of suite.suites ?? []) visit(inner);
    };
    for (const suite of report.suites) visit(suite);
    for (const { key: [project, file], ms } of Object.values(seen)) ((sums[project] ??= {})[file] ??= []).push(ms / 1000);
  }
  const sorted = (object) => Object.fromEntries(Object.entries(object).sort(([a], [b]) => (a < b ? -1 : 1)));
  const mean = (values) => Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
  return sorted(Object.fromEntries(Object.entries(sums).map(([project, files]) =>
    [project, sorted(Object.fromEntries(Object.entries(files).map(([file, values]) => [file, mean(values)])))])));
}

function main() {
  const [first, ...rest] = process.argv.slice(2);
  if (first === 'times') {
    if (rest.length === 0) throw new Error('times needs at least one results.json');
    console.log(JSON.stringify(timesFrom(rest.map((file) => JSON.parse(readFileSync(file, 'utf8')))), null, 2));
    return;
  }
  const args = partArguments(first, rest[0], specFiles(), JSON.parse(readFileSync(TIMES_FILE, 'utf8')));
  console.log(`${first} ${rest[0]}: ${args.join(' ')}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `args=${args.join(' ')}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
