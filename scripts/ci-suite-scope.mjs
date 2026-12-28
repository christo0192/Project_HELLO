#!/usr/bin/env node

/**
 * ci-suite-scope.mjs: may this run of quality.yml skip the r1-watch, hiku-brain or accent-scorer suite?
 *
 * Each of the three is a service of its own in app/<name>, and most pull requests change none of them. So a
 * pull request may skip a suite, and only when every file it changes is on that suite's list of paths that
 * cannot reach it.
 *
 * It fails towards running, like ci-voice-test-scope.mjs. A suite runs for any event but a pull request into
 * main, for a diff that cannot be read or is empty, and for one path off the list: a workflow, a script, a
 * folder nobody has listed yet. Every push to main and every manual run therefore runs all three. That is on
 * purpose: these services are deployed by hand from main, and those workflows take a green Quality run of the
 * commit as the proof that its suite passed.
 *
 * ci-suite-scope.test.mjs scans the three suites for reads outside their own folder, so a new one has to be
 * put on the list below.
 *
 * Writes r1_watch, hiku_brain and accent_scorer = run|skip to $GITHUB_OUTPUT. The steps in quality.yml test
 * for the word "skip", so a missing answer runs the suite.
 *
 * Usage: node scripts/ci-suite-scope.mjs
 */

import { appendFileSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { changedPaths } from './ci-voice-test-scope.mjs';

/** Paths that reach none of the three suites, except for what a suite says it reads. */
const ELSEWHERE = [/^app\/(api|web|voice-livekit|supabase)\//, /^docs\//, /^(CLAUDE|README|CONTRIBUTING|PLAN)\.md$/];

export const SUITES = Object.freeze({
  r1_watch: {
    folder: 'app/r1-watch',
    elsewhere: [...ELSEWHERE, /^app\/(hiku-brain|accent-scorer)\//],
    // Its tests compare its own rules and wire format with the API's, and play its face states into the
    // voice worker's own rule (test_owner_call_face.py). They also read config/environment.schema.json and
    // two workflow files, which are on no list and so run it anyway.
    reads: [/^app\/api\/src\/lib\/r1\/meet\/integrity\//, /^app\/voice-livekit\/r1_identity_presence\.py$/],
  },
  hiku_brain: {
    folder: 'app/hiku-brain',
    elsewhere: [...ELSEWHERE, /^app\/(r1-watch|accent-scorer)\//, /^config\/environment\.schema\.json$/],
    reads: [],
  },
  accent_scorer: {
    folder: 'app/accent-scorer',
    elsewhere: [...ELSEWHERE, /^app\/(r1-watch|hiku-brain)\//, /^config\/environment\.schema\.json$/],
    reads: [],
  },
});

/** The first path that needs this suite, or null when none of them can reach it. */
export function firstRelevantPath(suite, paths) {
  const { elsewhere, reads } = SUITES[suite];
  const cannotReach = (path) => elsewhere.some((pattern) => pattern.test(path)) && !reads.some((pattern) => pattern.test(path));
  return paths.find((path) => !cannotReach(path)) ?? null;
}

export function decideSuite(suite, { event, baseRef, paths }) {
  const run = (reason) => ({ decision: 'run', reason });
  if (event !== 'pull_request') return run(`event is ${event || 'unknown'}, not a pull request`);
  // A retarget starts no new run, so a skip decided against another base would stand.
  if (baseRef !== 'main') return run(`the base is ${baseRef || 'unknown'}, not main`);
  if (!Array.isArray(paths)) return run('the changed files could not be read');
  if (paths.length === 0) return run('the diff is empty');
  const relevant = firstRelevantPath(suite, paths);
  if (relevant !== null) return run(`${relevant} is not known to be out of its reach`);
  return { decision: 'skip', reason: `none of the ${paths.length} changed file(s) can reach ${SUITES[suite].folder}` };
}

function main() {
  const event = process.env.GITHUB_EVENT_NAME ?? '';
  const paths = event === 'pull_request' ? changedPaths() : null;
  for (const suite of Object.keys(SUITES)) {
    const { decision, reason } = decideSuite(suite, { event, baseRef: process.env.GITHUB_BASE_REF, paths });
    console.log(`${suite}: ${decision} (${reason})`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${suite}=${decision}\n`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
