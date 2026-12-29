#!/usr/bin/env node

/**
 * check-e2e-results.mjs: the zero-tolerance gate over Playwright's JSON report.
 *
 * Playwright already exits non-zero when a test fails. This gate exists for the
 * cases that exit code can hide, and so that the web-e2e job states its policy
 * in code rather than in a flag:
 *
 *   - ANY failed test fails the job (`unexpected > 0`).
 *   - ANY flaky test fails the job (`flaky > 0`: it passed only on a retry).
 *     The config sets retries to 0, so this only fires if someone adds retries;
 *     the gate then refuses to let a retry turn a red test green.
 *   - A run that executed nothing fails (`expected < minTests`). A broken glob,
 *     a renamed project or a crashed global setup would otherwise read as a
 *     clean, empty pass.
 *   - A run that silently DROPPED a spec fails. The totals above cannot see it:
 *     if candidate-r1.e2e.ts left the collection (a renamed project, a changed
 *     `testMatch`, a `--grep`), the recruiter tests would still pass and the gate
 *     would read green with no R1 coverage at all. So the CLI also requires every
 *     spec in REQUIRED_E2E_COVERAGE to have passed tests on every project it
 *     names, at or above that spec's floor. Skipped tests do not count as passed.
 *   - Runner-level errors in the report fail the job.
 *
 * Skipped tests are allowed and reported: mobile-only states legitimately skip
 * on the desktop project.
 *
 * The suite runs in parts (web-e2e-parts.mjs), one job and one report each, and this gate
 * reads all of them as one run. Every rule above then applies to the whole run, and a
 * report that is missing or malformed fails the gate.
 *
 *   - With parts, a test can also fall between two of them. `--inventory` takes Playwright's
 *     own list of the whole suite, and every test on it must have run exactly once over all
 *     the parts: a test that no part ran, that two parts ran, that is not on the list, or
 *     that a part collected and never started fails the job.
 *
 * Usage:
 *   node scripts/check-e2e-results.mjs --inventory <list.json> --parts <artifacts folder>
 *   node scripts/check-e2e-results.mjs <results.json> [<results.json> ...] [minTests]
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { PARTS, partName } from './web-e2e-parts.mjs';

/**
 * The specs the web-e2e job must actually run, and where. `minPassed` is a
 * per-project floor: the R1 spec has 25 tests per project today, and 20 leaves
 * room to retire a few without letting a dropped `describe` block go unseen.
 * `app.e2e.ts` is the recruiter suite owned by other work, so it only has to be
 * present and passing.
 */
export const REQUIRED_E2E_COVERAGE = Object.freeze([
  Object.freeze({ file: 'app.e2e.ts', projects: ['desktop', 'mobile'], minPassed: 1 }),
  Object.freeze({ file: 'candidate-r1.e2e.ts', projects: ['desktop', 'mobile'], minPassed: 20 }),
]);

const baseName = (file) => String(file ?? '').split(/[\\/]/).pop();

/** Count passed and total tests per `<file> [<project>]` by walking the report's suites. */
export function countTestsBySpec(report) {
  const counts = new Map();
  const visit = (suites) => {
    for (const suite of Array.isArray(suites) ? suites : []) {
      for (const spec of Array.isArray(suite.specs) ? suite.specs : []) {
        const file = baseName(spec.file ?? suite.file);
        for (const test of Array.isArray(spec.tests) ? spec.tests : []) {
          const key = `${file} [${test.projectName}]`;
          const entry = counts.get(key) ?? { passed: 0, total: 0 };
          entry.total += 1;
          // `expected` is Playwright's word for "ran and matched its expected outcome".
          if (test.status === 'expected') entry.passed += 1;
          counts.set(key, entry);
        }
      }
      visit(suite.suites);
    }
  };
  visit(report?.suites);
  return counts;
}

/**
 * One report from several runs of the same suite. A stat that is not a whole number
 * makes the total NaN, so a malformed report still fails `evaluateE2eReport`.
 */
export function mergeE2eReports(reports) {
  const total = (key) =>
    reports.reduce((sum, report) => {
      const value = report?.stats?.[key];
      return sum + (Number.isInteger(value) && value >= 0 ? value : Number.NaN);
    }, 0);
  return {
    stats: { expected: total('expected'), unexpected: total('unexpected'), flaky: total('flaky'), skipped: total('skipped') },
    suites: reports.flatMap((report) => (Array.isArray(report?.suites) ? report.suites : [])),
    errors: reports.flatMap((report) => (Array.isArray(report?.errors) ? report.errors : [])),
  };
}

export function evaluateE2eReport(report, { minTests = 1, requiredCoverage = [] } = {}) {
  const stats = report && typeof report === 'object' ? report.stats : undefined;
  if (!stats || typeof stats !== 'object') {
    return { ok: false, errors: ['the report has no stats block'], summary: null };
  }
  const count = (value) => (Number.isInteger(value) && value >= 0 ? value : null);
  const expected = count(stats.expected);
  const unexpected = count(stats.unexpected);
  const flaky = count(stats.flaky);
  const skipped = count(stats.skipped);
  if ([expected, unexpected, flaky, skipped].includes(null)) {
    return { ok: false, errors: ['the report stats are not whole numbers'], summary: null };
  }

  const errors = [];
  if (unexpected > 0) errors.push(`${unexpected} test(s) failed`);
  if (flaky > 0) errors.push(`${flaky} test(s) were flaky (passed only on a retry)`);
  if (expected < minTests) {
    errors.push(`only ${expected} test(s) passed; at least ${minTests} must run and pass`);
  }
  if (Array.isArray(report.errors) && report.errors.length > 0) {
    errors.push(`${report.errors.length} runner error(s) in the report`);
  }
  if (requiredCoverage.length > 0) {
    const bySpec = countTestsBySpec(report);
    for (const { file, projects, minPassed = 1 } of requiredCoverage) {
      for (const project of projects) {
        const passed = bySpec.get(`${file} [${project}]`)?.passed ?? 0;
        if (passed < minPassed) {
          errors.push(
            `${file} [${project}]: ${passed} test(s) passed; at least ${minPassed} must run ` +
              'and pass (was the spec dropped from the run?)',
          );
        }
      }
    }
  }
  return { ok: errors.length === 0, errors, summary: { expected, unexpected, flaky, skipped } };
}

/** Every test of a report as `file > titles [project]`, with whether it ran. */
export function listTests(report) {
  const found = [];
  const visit = (suites, titles) => {
    for (const suite of Array.isArray(suites) ? suites : []) {
      const titlePath = [...titles, suite.title];
      for (const spec of Array.isArray(suite.specs) ? suite.specs : []) {
        for (const test of Array.isArray(spec.tests) ? spec.tests : []) {
          const results = Array.isArray(test.results) ? test.results : [];
          // Playwright also says "skipped" of a test it never got to. One that skipped itself expected to be skipped.
          const ran = results.length > 0 && (test.status !== 'skipped' || test.expectedStatus === 'skipped');
          found.push({ name: `${[...titlePath, spec.title].join(' > ')} [${test.projectName}]`, ran });
        }
      }
      visit(suite.suites, titlePath);
    }
  };
  visit(report?.suites, []);
  return found;
}

/** What is wrong between the list of the whole suite and the tests the parts ran. Empty when nothing is. */
export function checkInventory(inventory, reports) {
  if (Array.isArray(inventory?.errors) && inventory.errors.length > 0) {
    return [`the list of the suite has ${inventory.errors.length} runner error(s)`];
  }
  const wanted = new Set(listTests(inventory).map(({ name }) => name));
  if (wanted.size === 0) return ['the list of the suite is empty'];
  const errors = [];
  const say = (names, what) => {
    if (names.length > 0) errors.push(`${names.length} test(s) ${what}: ${names.slice(0, 5).join('; ')}${names.length > 5 ? '; ...' : ''}`);
  };
  const seen = new Map();
  const ran = reports.flatMap(listTests);
  for (const { name } of ran) seen.set(name, (seen.get(name) ?? 0) + 1);
  say([...wanted].filter((name) => !seen.has(name)), 'of the suite are in no part');
  say([...seen].filter(([, times]) => times > 1).map(([name]) => name), 'are in more than one part');
  say([...seen.keys()].filter((name) => !wanted.has(name)), 'are not on the list of the suite');
  say(ran.filter((test) => !test.ran).map(({ name }) => name), 'were collected but never ran');
  return errors;
}

const USAGE = `usage: check-e2e-results.mjs --inventory <list.json> --parts <artifacts folder>
       check-e2e-results.mjs <results.json> [<results.json> ...] [minTests]`;

/** The options, or null when they make no sense: the two that belong together are never read as one of them. */
export function parseArguments(argv) {
  if (!argv.some((arg) => arg.startsWith('-'))) {
    const files = [...argv];
    const min = /^\d+$/.test(files.at(-1) ?? '') ? Number(files.pop()) : 1;
    return files.length > 0 ? { files, min, inventory: null } : null;
  }
  const [first, inventory, second, folder] = argv;
  if (argv.length !== 4 || first !== '--inventory' || second !== '--parts' || !inventory || !folder) return null;
  return { files: PARTS.map((entry) => path.join(folder, `web-e2e-artifacts-${partName(entry)}`, 'results.json')), min: 1, inventory };
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (!options) {
    console.error(USAGE);
    process.exit(2);
  }
  const { files, min, inventory } = options;
  const read = async (file) => {
    try {
      return JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      console.error(`cannot read the Playwright report ${file}: ${error.message}`);
      process.exit(1);
    }
  };
  const reports = [];
  for (const file of files) reports.push(await read(file));
  const inventoryErrors = inventory ? checkInventory(await read(inventory), reports) : [];
  const verdict = evaluateE2eReport(reports.length === 1 ? reports[0] : mergeE2eReports(reports), {
    minTests: min,
    requiredCoverage: REQUIRED_E2E_COVERAGE,
  });
  if (verdict.summary) {
    const { expected, unexpected, flaky, skipped } = verdict.summary;
    console.log(`e2e: ${expected} passed, ${unexpected} failed, ${flaky} flaky, ${skipped} skipped`);
  }
  const errors = [...verdict.errors, ...inventoryErrors];
  if (!verdict.ok || errors.length > 0) {
    for (const error of errors) console.error(`e2e gate: ${error}`);
    process.exit(1);
  }
  if (inventory) console.log(`e2e gate: every listed test is in exactly one of the ${files.length} parts, and ran`);
  console.log('e2e gate: zero failures');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
