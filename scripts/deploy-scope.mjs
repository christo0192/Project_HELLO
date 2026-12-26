#!/usr/bin/env node

/**
 * deploy-scope.mjs: what an automatic run of "Deploy (Fly)" has to deploy.
 *
 * Each app, and the production migrations, is compared with the commit it was last deployed from, not with the
 * parent of the merge. A change whose own Quality run failed, or whose deploy failed or was cancelled, is then
 * still picked up by the next merge that passes. That commit is read from the earlier runs of this workflow: the
 * newest finished job of the app, and the commit in the title of its run (`run-name` in deploy-fly.yml).
 *
 * It fails towards deploying. The app is deployed when GitHub cannot be asked, when no earlier job is found, when
 * the newest one did not succeed, when its run does not say which commit it deployed, and when that commit is not
 * in the history. Two things are not a reason to deploy:
 *   - a commit that is already part of what is live, so an older run can never put older code over newer code;
 *   - a change that cannot reach the image: tests and .md files, by the narrow lists below. They repeat what the
 *     builds leave out, and deploy-scope.test.mjs compares them with the build files.
 *
 * Migrations run whenever one was added since the last successful migration job, and before every app deploy.
 *
 * Writes api, voice, phone, phone_inbound and database = true|false to $GITHUB_OUTPUT, and to the run summary a table with the
 * former decision (the merge commit against its parent) next to this one.
 *
 * Usage: node deploy-scope.mjs, in a checkout with the whole history. Reads TARGET_SHA, GH_TOKEN (actions: read)
 * and the GITHUB_* variables.
 */

import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const SHA = /^[0-9a-f]{40}$/;

/** What each decision covers: its job in deploy-fly.yml, its folder, and the files there that no image contains. */
export const TARGETS = Object.freeze({
  api: {
    job: 'deploy-api',
    folder: 'app/api/',
    // tsconfig.build.json leaves the tests out. Below src/ a .md file can be a prompt that ships.
    notShipped: [/^src\/__tests__\//, /^src\/.+\.(?:test|spec)\.ts$/, /^scripts\/.+\.test\.ts$/, /^(?!src\/).+\.md$/],
  },
  // The three voice apps are built from the same folder. Its Dockerfile copies named files only.
  voice: { job: 'deploy-browser-voice', folder: 'app/voice-livekit/', notShipped: [/^tests\//, /\.md$/] },
  phone: { job: 'deploy-phone-voice', folder: 'app/voice-livekit/', notShipped: [/^tests\//, /\.md$/] },
  // It refuses while a call that came in is live, which ends as a failure: the next merge then tries it again.
  phone_inbound: { job: 'deploy-phone-inbound', folder: 'app/voice-livekit/', notShipped: [/^tests\//, /\.md$/] },
  database: { job: 'migrate-production', folder: 'app/supabase/migrations/', notShipped: [] },
});
/** Every target but the migrations is an app, so a new one cannot be left out here. */
const APPS = Object.keys(TARGETS).filter((target) => target !== 'database');

/** May this changed path change what the target runs? */
export function reaches(target, file) {
  const { folder, notShipped } = TARGETS[target];
  return file.startsWith(folder) && !notShipped.some((pattern) => pattern.test(file.slice(folder.length)));
}

/** The former rule, kept for the table: the merge commit alone, and every file of a folder. */
export function formerDecision(paths) {
  const touched = (target) => paths.some((file) => file.startsWith(TARGETS[target].folder));
  const apps = Object.fromEntries(APPS.map((target) => [target, touched(target)]));
  return { ...apps, database: touched('database') || APPS.some((target) => apps[target]) };
}

/** The commit a run of this workflow deployed, from its title, or null. */
export const commitOfTitle = (title) => /^Deploy \(Fly\) ([0-9a-f]{40})$/.exec(title ?? '')?.[1] ?? null;

/**
 * The newest job that may have changed the target, or null. Left out are a job that was skipped, one that was
 * cancelled before its first step, and one that is still going: comparing with the deployment before that one
 * covers its change too.
 */
export function lastFinished(target, jobs) {
  const mayHaveDeployed = ({ name, status, conclusion, steps }) =>
    name === TARGETS[target].job && status === 'completed' && conclusion !== 'skipped' &&
    !(conclusion === 'cancelled' && Array.isArray(steps) && steps.length === 0);
  return jobs.filter(mayHaveDeployed).reduce((newest, job) => (newest && newest.completed_at >= job.completed_at ? newest : job), null);
}

/** `git` answers { has(sha), contains(newer, older), changed(from, to) }; `last` comes from lastFinished. */
export function decideTarget(target, { sha, last, git }) {
  const deploy = (reason) => ({ deploy: true, reason });
  if (!last) return deploy('no earlier deployment was found');
  if (last.conclusion !== 'success') return deploy(`the last deployment ended as ${last.conclusion || 'unknown'}`);
  if (!SHA.test(last.sha ?? '')) return deploy('the last deployment does not say which commit it was');
  const from = last.sha.slice(0, 9);
  if (!git.has(last.sha)) return deploy(`the commit that is live (${from}) is not in the history`);
  if (git.contains(last.sha, sha)) return { deploy: false, reason: `${from} is live and contains this commit` };
  if (!git.contains(sha, last.sha)) return deploy(`the commit that is live (${from}) is on another line of history`);
  const paths = git.changed(last.sha, sha);
  if (!Array.isArray(paths)) return deploy(`the changes since ${from} could not be read`);
  const relevant = paths.filter((file) => reaches(target, file));
  if (relevant.length > 0) return deploy(`${relevant.length} file(s) changed since ${from}, first ${relevant[0]}`);
  const inFolder = paths.filter((file) => file.startsWith(TARGETS[target].folder)).length;
  return { deploy: false, reason: inFolder > 0 ? `only tests or .md files changed since ${from}` : `nothing changed since ${from}` };
}

/** All four decisions. `history` is the list of jobs, or null when GitHub could not be asked. */
export function decide({ sha, history, git }) {
  const decisions = Object.fromEntries(Object.keys(TARGETS).map((target) => [
    target,
    history ? decideTarget(target, { sha, last: lastFinished(target, history), git }) : { deploy: true, reason: 'the earlier deployments could not be read' },
  ]));
  const app = APPS.find((target) => decisions[target].deploy);
  if (!decisions.database.deploy && app) decisions.database = { deploy: true, reason: `runs before the deploy of ${TARGETS[app].job.slice('deploy-'.length)}` };
  return decisions;
}

// ── Git ─────────────────────────────────────────────────────────────────────────────────────

const runGit = (...args) => spawnSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
export const realGit = {
  has: (sha) => runGit('cat-file', '-e', `${sha}^{commit}`).status === 0,
  contains: (newer, older) => runGit('merge-base', '--is-ancestor', older, newer).status === 0,
  /** Both sides of a rename, so a file moved out of a folder still counts as a change there. Null when unreadable. */
  changed: (from, to) => {
    const { status, stdout } = runGit('diff', '--name-only', '--no-renames', '-z', from, to);
    return status === 0 ? stdout.split('\0').filter(Boolean) : null;
  },
};

// ── GitHub ──────────────────────────────────────────────────────────────────────────────────

/** Unfinished runs come first: one that finishes while this reads is then seen at least once. */
const RUN_QUERIES = [
  ...['in_progress', 'queued', 'waiting', 'pending', 'failure', 'cancelled', 'timed_out'].map((status) => ({ status, pages: 1 })),
  { status: 'success', pages: 3 },
];
const MOST_RUNS = 250;

/**
 * The jobs of earlier runs, newest run first, each with the commit its run deployed. It stops when every target has
 * a finished job that is newer than all runs left. A pull request's Quality run also starts this workflow, but such
 * a run is skipped as a whole, and none of the queries returns it.
 */
export async function readHistory({ get, runId, attempt }) {
  const runs = new Map();
  for (const { status, pages } of RUN_QUERIES) {
    for (let page = 1; page <= pages; page += 1) {
      const { workflow_runs: found } = await get(`actions/workflows/deploy-fly.yml/runs?status=${status}&per_page=100&page=${page}`);
      for (const run of found) runs.set(run.id, run);
      if (found.length < 100) break;
    }
  }
  const jobs = [];
  const newestFirst = [...runs.values()].sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1)).slice(0, MOST_RUNS);
  for (const run of newestFirst) {
    const found = Object.keys(TARGETS).map((target) => lastFinished(target, jobs));
    if (found.every((job) => job && job.completed_at > run.updated_at)) break;
    // All attempts: a second attempt that was cancelled does not undo what the first one deployed.
    const answer = await get(`actions/runs/${run.id}/jobs?filter=all&per_page=100`);
    for (const job of answer.jobs) {
      // Of this very run only an earlier attempt can have deployed anything.
      if (String(run.id) === String(runId) && !(job.run_attempt < Number(attempt))) continue;
      jobs.push({ ...job, sha: commitOfTitle(run.display_title) });
    }
  }
  return jobs;
}

export function githubReader({ api, repository, token, fetchImpl = fetch, wait = (ms) => new Promise((done) => setTimeout(done, ms)) }) {
  return async (path) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const response = await fetchImpl(`${api}/repos/${repository}/${path}`, {
          headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
        return await response.json();
      } catch (error) {
        if (attempt === 3) throw error;
        await wait(attempt * 2000);
      }
    }
  };
}

// ── Output ──────────────────────────────────────────────────────────────────────────────────

export function summaryTable({ sha, former, decisions }) {
  // File names can hold any character; keep the table a table.
  const plain = (text) => text.replace(/[^\w ./:,()@+-]/g, '_');
  const word = (value) => (value === undefined ? 'unknown' : value ? 'deploy' : 'no');
  const rows = Object.keys(TARGETS).map((target) => {
    const { deploy, reason } = decisions[target];
    const differs = former && former[target] !== deploy ? ' (differs)' : '';
    return `| ${TARGETS[target].job} | ${word(former?.[target])} | ${word(deploy)}${differs} | ${plain(reason)} |`;
  });
  return [
    `### What to deploy for ${sha.slice(0, 9)}`,
    '',
    'The former rule looked at the merge commit alone. The rule in force compares with the commit each app was last deployed from.',
    '',
    '| Job | Former rule | Rule in force | Why |',
    '|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

async function main() {
  const { TARGET_SHA: sha = '', GH_TOKEN: token = '', GITHUB_REPOSITORY: repository, GITHUB_API_URL: api = 'https://api.github.com' } = process.env;
  if (!SHA.test(sha)) throw new Error('TARGET_SHA is not a commit');
  let history = null;
  try {
    history = await readHistory({ get: githubReader({ api, repository, token }), runId: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT });
  } catch (error) {
    console.log(`::warning::the earlier deployments could not be read (${error.message}); everything is deployed`);
  }
  const decisions = decide({ sha, history, git: realGit });
  const merged = realGit.changed(`${sha}^`, sha);
  const table = summaryTable({ sha, former: merged ? formerDecision(merged) : null, decisions });
  console.log(table);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, table);
  const lines = Object.entries(decisions).map(([target, { deploy }]) => `${target}=${deploy}\n`).join('');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
