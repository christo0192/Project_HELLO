#!/usr/bin/env node

/**
 * quality-reuse-report.mjs: could main's Quality run have used the result of the pull request?
 *
 * A report only. It runs in a workflow of its own (quality-reuse-report.yml), decides nothing, and says "no" for
 * everything it cannot prove. It exists to show, over some weeks, how often main tests files that a pull request
 * has already tested, before anyone decides whether to use that.
 *
 * "Yes" needs all of these:
 *   - main's commit is the merge of one pull request into main;
 *   - the pull request's last commit has exactly the same files as main's commit (the same git tree);
 *   - that commit already contained main's previous commit. A pull request is tested as merged with main at that
 *     time, so only then is the tested tree known to be the tree of the pull request's own commit;
 *   - the newest finished Quality run of that commit passed.
 * Steps that the pull request skipped by scope are named: they would still have to run on main.
 *
 * Usage: node scripts/quality-reuse-report.mjs, with GH_TOKEN (contents, actions and pull-requests: read) and the
 * GITHUB_* variables. It always exits 0.
 */

import { appendFileSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const SHA = /^[0-9a-f]{40}$/;
const short = (sha) => sha.slice(0, 9);

/** { reusable, why } for one commit on main. `get` asks GitHub's API for a path below the repository. */
export async function examine(sha, get) {
  const no = (why) => ({ reusable: false, why });
  if (!SHA.test(sha ?? '')) return no('the commit of this run is not known');
  const commit = await get(`git/commits/${sha}`);
  if (commit.parents?.length !== 1) return no('the commit does not have exactly one parent');
  const [{ sha: previous }] = commit.parents;

  const pulls = (await get(`commits/${sha}/pulls`)).filter((pull) => pull.merge_commit_sha === sha && pull.merged_at && pull.base?.ref === 'main');
  if (pulls.length !== 1) return no(pulls.length === 0 ? 'it did not come from a pull request' : 'more than one pull request claims it');
  const { number } = pulls[0];
  const head = pulls[0].head?.sha;
  if (!SHA.test(head ?? '')) return no(`the last commit of pull request ${number} is not known`);

  const tested = await get(`git/commits/${head}`);
  if (!SHA.test(tested.tree?.sha ?? '') || tested.tree.sha !== commit.tree?.sha) return no(`the files of pull request ${number} are not the files of main`);
  const { behind_by: behind } = await get(`compare/${previous}...${head}`);
  if (behind !== 0) return no(`pull request ${number} did not contain main's previous commit ${short(previous)}, so the files it was tested with are not known`);

  const { workflow_runs: runs } = await get(`actions/workflows/quality.yml/runs?head_sha=${head}&event=pull_request&per_page=100`);
  const finished = runs.filter((run) => run.head_sha === head && run.status === 'completed').sort((a, b) => (a.run_started_at < b.run_started_at ? 1 : -1));
  if (finished.length === 0) return no(`pull request ${number} has no finished Quality run for its last commit`);
  if (finished[0].conclusion !== 'success') return no(`the last Quality run of pull request ${number} ended as ${finished[0].conclusion}`);

  const { jobs } = await get(`actions/runs/${finished[0].id}/jobs?filter=latest&per_page=100`);
  if (!Array.isArray(jobs) || jobs.length === 0) return no(`the jobs of the Quality run of pull request ${number} could not be read`);
  const partial = jobs.filter((job) => (job.steps ?? []).some((step) => step.conclusion === 'skipped')).map((job) => job.name).sort();
  const skipped = partial.length > 0 ? `; it skipped steps in ${partial.join(', ')}, which main would still have to run` : '';
  return { reusable: true, why: `pull request ${number} passed Quality with exactly these files (run ${finished[0].id})${skipped}` };
}

export function reportText({ reusable, why }) {
  // The reason can hold text from GitHub's answers: one plain line, whatever is in it.
  const plain = String(why).replace(/[^\w ./:,;()'-]/g, '_').slice(0, 1000);
  return `### Could have been reused: ${reusable ? 'yes' : 'no'}\n\n${plain}.\n\nThis is a report. It changes nothing about what runs.\n`;
}

/** Like examine(), but an error is a "no" too. */
export async function report(sha, get) {
  try {
    return await examine(sha, get);
  } catch (error) {
    return { reusable: false, why: `it could not be looked up (${error?.message ?? error})` };
  }
}

async function main() {
  const { GITHUB_SHA: sha, GH_TOKEN: token = '', GITHUB_REPOSITORY: repository, GITHUB_API_URL: api = 'https://api.github.com' } = process.env;
  const get = async (path) => {
    const response = await fetch(`${api}/repos/${repository}/${path}`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
    return response.json();
  };
  const text = reportText(await report(sha, get));
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    await main();
  } catch (error) {
    console.log(`the report could not be written: ${error.message}`);
  }
}
