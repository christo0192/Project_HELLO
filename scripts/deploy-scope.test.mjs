#!/usr/bin/env node

/**
 * deploy-scope.test.mjs: self-test for what an automatic deploy deploys: the decision, how the earlier
 * deployments are read, and that no file on the "not shipped" lists can end up in an image.
 *
 * Run: node scripts/deploy-scope.test.mjs
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  answersFor, commitOfTitle, decide, decideTarget, formerDecision, githubReader, heldTargets, lastFinished, mayStillDeploy, reaches, readHistory, realGit, summaryTable, TARGETS,
} from './deploy-scope.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'deploy-scope.mjs');
const read = (file) => readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');
const NAMES = Object.keys(TARGETS);

let checks = 0;
const check = async (name, fn) => {
  await fn();
  checks += 1;
  console.log(`ok - ${name}`);
};

// ── A line of commits c0..c9 with the files each one changed ─────────────────────────────────

const commit = (n) => String(n).repeat(40);
const ORDER = [0, 1, 2, 3, 4, 5].map(commit);
const gitWith = (changes, { unknown = [], elsewhere = [], notOnMain = [], noMain = false } = {}) => ({
  has: (sha) => !unknown.includes(sha),
  onMain: (sha) => (noMain ? null : !unknown.includes(sha) && !elsewhere.includes(sha) && !notOnMain.includes(sha)),
  contains: (newer, older) => !elsewhere.includes(newer) && !elsewhere.includes(older) && ORDER.indexOf(older) <= ORDER.indexOf(newer),
  // `changes` lists what each commit changed. A file that was changed and changed back is given as [file, 'back'].
  changed: (from, to) => {
    const [low, high] = [ORDER.indexOf(from), ORDER.indexOf(to)].sort((a, b) => a - b);
    const files = new Map();
    for (const entry of ORDER.slice(low + 1, high + 1).flatMap((sha) => changes[sha] ?? [])) {
      const [file, back] = [entry].flat();
      if (back && files.has(file)) files.delete(file); else files.set(file, true);
    }
    return [...files.keys()];
  },
});
let clock = 0;
const job = (name, sha, conclusion = 'success', extra = {}) => ({
  name, sha, conclusion, status: 'completed', steps: [{}], completed_at: `2026-01-01T00:00:${String((clock += 1)).padStart(6, '0')}Z`, ...extra,
});
const allFrom = (sha) => NAMES.map((target) => job(TARGETS[target].job, sha));
const answer = (decisions) => Object.fromEntries(NAMES.map((target) => [target, decisions[target].deploy]));
const only = (...targets) => Object.fromEntries(NAMES.map((target) => [target, targets.includes(target)]));

await check('each app deploys for a change in its folder, and any app deploy runs the migrations first', () => {
  const cases = {
    'app/api/src/index.ts': only('api', 'database'),
    'app/voice-livekit/phone.py': only('voice', 'phone', 'phone_inbound', 'database'),
    'app/supabase/migrations/0300_x.sql': only('database'),
    'app/web/src/App.tsx': only(),
    'app/supabase/tests/x_assert.sql': only(),
    'infra/livekit-r1/fly.toml': only(),
    '.github/workflows/deploy-fly.yml': only(),
  };
  for (const [file, expected] of Object.entries(cases)) {
    const decisions = decide({ sha: commit(2), history: allFrom(commit(1)), git: gitWith({ [commit(2)]: [file] }) });
    assert.deepEqual(answer(decisions), expected, file);
  }
});

await check('a change whose own merge was never deployed is found at the next one', () => {
  // c2 changed the API and a migration and failed its Quality run; c3 changes only the website.
  const git = gitWith({ [commit(2)]: ['app/api/src/index.ts'], [commit(3)]: ['app/web/src/App.tsx'] });
  const decisions = decide({ sha: commit(3), history: allFrom(commit(1)), git });
  assert.deepEqual(answer(decisions), only('api', 'database'));
  assert.match(decisions.api.reason, /1 file\(s\) changed since 111111111, first app\/api\/src\/index\.ts/);
  assert.deepEqual(formerDecision(['app/web/src/App.tsx']), only(), 'the former rule missed it');
  const migration = gitWith({ [commit(2)]: ['app/supabase/migrations/0300_x.sql'], [commit(3)]: ['app/web/src/App.tsx'] });
  assert.deepEqual(answer(decide({ sha: commit(3), history: allFrom(commit(1)), git: migration })), only('database'));
});

await check('each app is compared with its own last deployment', () => {
  const git = gitWith({ [commit(2)]: ['app/voice-livekit/r1_x.py'], [commit(3)]: ['app/web/src/App.tsx'] });
  const history = [...allFrom(commit(1)), job('deploy-browser-voice', commit(2)), job('migrate-production', commit(2))];
  assert.deepEqual(answer(decide({ sha: commit(3), history, git })), only('phone', 'phone_inbound', 'database'));
});

await check('what is not known is deployed', () => {
  const git = gitWith({});
  const base = allFrom(commit(1));
  const sha = commit(2);
  assert.deepEqual(answer(decide({ sha, history: base, git })), only(), 'the case that needs nothing');
  assert.deepEqual(answer(decide({ sha, history: null, git })), only(...NAMES));
  assert.deepEqual(answer(decide({ sha, history: [], git })), only(...NAMES));
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'action_required', null, undefined]) {
    assert.deepEqual(answer(decide({ sha, history: [...base, job('deploy-api', sha, conclusion ?? null)], git })), only('api', 'database'), String(conclusion));
  }
  for (const bad of [null, undefined, '', 'main', commit(1).slice(1), `${commit(1)} `]) {
    assert.deepEqual(answer(decide({ sha, history: [...base, job('deploy-phone-voice', bad)], git })), only('phone', 'database'), String(bad));
  }
  assert.deepEqual(answer(decide({ sha, history: base, git: gitWith({}, { unknown: [commit(1)] }) })), only(...NAMES));
  assert.deepEqual(answer(decide({ sha, history: base, git: gitWith({}, { elsewhere: [commit(1)] }) })), only(...NAMES));
  assert.deepEqual(answer(decide({ sha, history: base, git: { ...git, changed: () => null } })), only(...NAMES));
});

await check('an app that refused is tried again at each merge until it is deployed, and no other app with it', () => {
  // c2 changed the voice folder. The inbound app refused because a call was live; everything else was deployed.
  const git = gitWith({ [commit(2)]: ['app/voice-livekit/phone.py'], [commit(3)]: ['app/web/src/App.tsx'], [commit(4)]: ['docs/x.md'] });
  const history = [...allFrom(commit(1)), ...NAMES.map((target) => job(TARGETS[target].job, commit(2), target === 'phone_inbound' ? 'failure' : 'success'))];
  const third = decide({ sha: commit(3), history, git });
  assert.deepEqual(answer(third), only('phone_inbound', 'database'));
  assert.match(third.phone_inbound.reason, /the last deployment ended as failure/);
  // It refuses again, then goes through: the merge after that deploys nothing.
  history.push(job('migrate-production', commit(3)), job('deploy-phone-inbound', commit(3), 'failure'));
  assert.deepEqual(answer(decide({ sha: commit(4), history, git })), only('phone_inbound', 'database'));
  history.push(job('migrate-production', commit(4)), job('deploy-phone-inbound', commit(4)));
  assert.deepEqual(answer(decide({ sha: commit(5), history, git })), only());
  // A failed API deploy skips the inbound app. Its change is then found by comparing, not lost.
  const skipped = [...allFrom(commit(1)), job('deploy-api', commit(2), 'failure'), job('deploy-phone-inbound', commit(2), 'skipped')];
  assert.equal(decide({ sha: commit(3), history: skipped, git }).phone_inbound.deploy, true);
});

await check('a failed migration job is run again, without an app deploy', () => {
  const history = [...allFrom(commit(1)), job('migrate-production', commit(1), 'failure')];
  assert.deepEqual(answer(decide({ sha: commit(2), history, git: gitWith({}) })), only('database'));
});

await check('a commit that is already part of what is live is not deployed again, or over newer code', () => {
  const git = gitWith({ [commit(2)]: ['app/api/src/index.ts'], [commit(3)]: ['app/api/src/index.ts'] });
  for (const sha of [commit(2), commit(3)]) {
    const decisions = decide({ sha, history: allFrom(commit(3)), git });
    assert.deepEqual(answer(decisions), only());
    assert.match(decisions.api.reason, /is live and contains this commit/);
  }
});

await check('the newest finished job counts, and a job that never touched the app does not', () => {
  const api = (conclusion, extra) => job('deploy-api', commit(3), conclusion, extra);
  const first = job('deploy-api', commit(1));
  assert.equal(lastFinished('api', [first, api('skipped')]), first);
  assert.equal(lastFinished('api', [first, api('cancelled', { steps: [] })]), first, 'cancelled while it waited');
  // One that is going has changed nothing yet. What it will leave live is a question of its own, below.
  assert.equal(lastFinished('api', [first, api(null, { status: 'in_progress', completed_at: null })]), first);
  assert.equal(lastFinished('api', [first, api(null, { status: 'queued', completed_at: null })]), first);
  assert.equal(lastFinished('api', [first, job('deploy-phone-voice', commit(3))]), first);
  const stopped = api('cancelled');
  assert.equal(lastFinished('api', [stopped, first]), stopped, 'cancelled half way, whatever the order of the list');
  const noSteps = api('cancelled', { steps: undefined });
  assert.equal(lastFinished('api', [first, noSteps]), noSteps, 'nothing says it never began');
  const lost = api('failure', { steps: [] });
  assert.equal(lastFinished('api', [first, lost]), lost);
  assert.equal(lastFinished('api', []), null);
});

// ── Runs that are still going ───────────────────────────────────────────────────────────────

const phase = (name, status, conclusion = null) => ({ name, status, conclusion, run_attempt: 1, steps: [{}], completed_at: null });
const began = phase('detect', 'in_progress');
const chose = phase('detect', 'completed', 'success');
/** A run of this workflow that is going; the jobs GitHub does not list yet are left out. */
const going = (sha, jobs = [chose], extra = {}) => ({ sha, event: 'workflow_run', going: true, attempt: 1, jobs, ...extra });
const API = 'app/api/src/index.ts';
const reverted = { [commit(2)]: [API], [commit(3)]: [[API, 'back']] };
const everything = { [commit(2)]: [API], [commit(3)]: [API], [commit(4)]: [API] };

await check('a revert that is merged while the bad commit is being deployed is deployed', () => {
  const git = gitWith(reverted);
  const history = allFrom(commit(1));
  assert.deepEqual(answer(decide({ sha: commit(3), history, git })), only(), 'nothing going: what is live has the same files');
  const states = {
    'not begun': [], 'detect waits': [phase('detect', 'queued')], 'detect runs': [began], 'detect is done': [chose],
    'the migrations run': [chose, phase('migrate-production', 'in_progress')], 'the job waits': [chose, phase('deploy-api', 'pending')],
    'the job runs': [chose, phase('deploy-api', 'in_progress')],
  };
  for (const [name, jobs] of Object.entries(states)) {
    const decisions = decide({ sha: commit(3), history, others: [going(commit(2), jobs)], git });
    assert.deepEqual(answer(decisions), only('api', 'database'), name);
    assert.match(decisions.api.reason, /^222222222 is still being deployed and differs from this commit$/);
  }
  // Its API job is done, another one of the run is not: the history knows what is live.
  const done = job('deploy-api', commit(2));
  const half = going(commit(2), [chose, { ...done, run_attempt: 1 }, phase('deploy-phone-voice', 'in_progress')]);
  assert.deepEqual(answer(decide({ sha: commit(3), history: [...history, done], others: [half], git })), only('api', 'database'));
  assert.equal(mayStillDeploy('api', half), false);
  assert.equal(mayStillDeploy('phone', half), true);
  // A second attempt has not listed its job yet.
  assert.equal(mayStillDeploy('api', { ...half, attempt: 2 }), true);
});

await check('a run whose commit is not known, or that cannot be compared, counts as something else going live', () => {
  const git = gitWith({});
  const history = allFrom(commit(1));
  const input = (others, use = git) => answer(decide({ sha: commit(3), history, others, git: use }));
  assert.deepEqual(input([going(commit(2))]), only(), 'the same files');
  for (const sha of [null, undefined, 'main']) assert.deepEqual(input([going(sha, [chose], { event: 'workflow_dispatch' })]), only(...NAMES), String(sha));
  assert.deepEqual(input([going(null)]), only(...NAMES), 'an automatic run without a commit in its title');
  assert.deepEqual(input([going(commit(2))], { ...git, changed: (from, to) => (from === commit(2) ? null : git.changed(from, to)) }), only(...NAMES));
  assert.deepEqual(input([going(commit(2), [chose], { event: 'workflow_dispatch' })], gitWith({}, { unknown: [commit(2)] })), only(...NAMES), 'a manual run of a commit nobody knows');
  // Without origin/main nothing can be told to be a pull request.
  assert.deepEqual(answer(decide({ sha: commit(3), history, others: [going(commit(2))], git: gitWith(reverted, { noMain: true }) })), only('api', 'database'));
});

await check('an older commit is not deployed over a newer one whose run has begun', () => {
  const git = gitWith(everything);
  const history = allFrom(commit(1));
  const older = (jobs, extra) => decide({ sha: commit(2), history, others: [going(commit(4), jobs, extra)], git });
  for (const jobs of [[began], [chose], [chose, phase('deploy-api', 'in_progress')], [chose, phase('deploy-api', 'pending')]]) {
    const decisions = older(jobs);
    assert.deepEqual(answer(decisions), only());
    assert.equal(decisions.api.reason, '444444444 is newer, contains this commit and has its own run');
  }
  // It has ended and had nothing to do: the older commit was reverted in between. Its bug must not come after it.
  const ended = { going: false };
  const nothing = NAMES.map((target) => phase(TARGETS[target].job, 'completed', 'skipped'));
  assert.deepEqual(answer(older([chose, ...nothing], ended)), only());
  // In doubt the older commit is deployed.
  const doubts = {
    'not begun': [], 'detect waits': [phase('detect', 'queued')], 'detect was skipped': [phase('detect', 'completed', 'skipped')], 'detect failed': [phase('detect', 'completed', 'failure')],
    'the migrations failed': [chose, phase('migrate-production', 'completed', 'failure')],
  };
  for (const [name, jobs] of Object.entries(doubts)) assert.deepEqual(answer(older(jobs)), only('api', 'database'), name);
  // A newer run that has not begun is no reason to deploy either: what it brings is its own business.
  const later = gitWith({ [commit(4)]: [API] });
  assert.deepEqual(answer(decide({ sha: commit(2), history, others: [going(commit(4), [])], git: later })), only());
  const failed = [chose, phase('migrate-production', 'completed', 'failure'), ...nothing.filter(({ name }) => name !== 'migrate-production')];
  assert.deepEqual(answer(older(failed, ended)), only('api', 'database'), 'it was stopped, it did not decide');
  assert.deepEqual(answer(older([chose, phase('deploy-phone-voice', 'completed', 'failure'), phase('deploy-api', 'completed', 'skipped')], ended)), only('api', 'database'));
  assert.deepEqual(answer(older([chose], ended)), only('api', 'database'), 'an ended run that does not list the job');
  assert.deepEqual(answer(decide({ sha: commit(2), history, others: [going(commit(4))], git: gitWith(everything, { noMain: true }) })), only('api', 'database'));
});

await check('a newer manual run counts only once its own job for the app is there', () => {
  const git = gitWith(everything);
  const manual = (jobs, extra = {}) => answer(decide({ sha: commit(2), history: allFrom(commit(1)), others: [going(commit(4), jobs, { event: 'workflow_dispatch', ...extra })], git }));
  assert.deepEqual(manual([chose, phase('deploy-api', 'in_progress')]), only());
  assert.deepEqual(manual([chose]), only('api', 'database'), 'it may be for another app');
  assert.deepEqual(manual([chose, phase('deploy-api', 'completed', 'skipped'), phase('deploy-phone-voice', 'in_progress')]), only('api', 'database'));
  assert.deepEqual(manual([chose, phase('deploy-api', 'completed', 'skipped')], { going: false }), only('api', 'database'), 'it decided nothing');
});

await check('the run of a pull request that is just starting changes nothing', () => {
  // Its branch already contains the merge, and for a moment it looks like a newer deployment.
  const git = gitWith(everything, { notOnMain: [commit(4), commit(0)] });
  const history = allFrom(commit(1));
  for (const jobs of [[], [phase('detect', 'queued')], [began], [chose], [phase('detect', 'completed', 'skipped')]]) {
    assert.deepEqual(answer(decide({ sha: commit(2), history, others: [going(commit(4), jobs)], git })), only('api', 'database'), 'the merge is deployed');
    assert.deepEqual(answer(decide({ sha: commit(1), history, others: [going(commit(4), jobs), going(commit(0), jobs)], git })), only(), 'and nothing else is');
  }
  const unknown = gitWith({}, { unknown: [commit(4)] });
  assert.deepEqual(answer(decide({ sha: commit(2), history, others: [going(commit(4))], git: unknown })), only(), 'a branch that was not fetched');
  // A main commit whose Quality run failed: on main, and skipped all the same.
  assert.deepEqual(answer(decide({ sha: commit(3), history, others: [going(commit(2), [phase('detect', 'completed', 'skipped')])], git: gitWith(reverted) })), only());
});

await check('between an older run and a newer one that are both going, the newer one answers', () => {
  const git = gitWith(everything);
  const [older, newer] = [going(commit(2), [chose, phase('deploy-api', 'in_progress')]), going(commit(4))];
  for (const others of [[older, newer], [newer, older]]) {
    assert.deepEqual(answer(decide({ sha: commit(3), history: allFrom(commit(1)), others, git })), only());
  }
});

await check('of runs that see each other the newest never stands back, so a change is never left to nobody', () => {
  const states = [[], [phase('detect', 'queued')], [began], [chose], [chose, phase('deploy-api', 'pending')], [chose, phase('deploy-api', 'in_progress')]];
  for (const changes of [everything, reverted, { [commit(3)]: [API] }, { [commit(2)]: [API] }]) {
    const git = gitWith(changes);
    const history = allFrom(commit(1));
    const alone = answer(decide({ sha: commit(3), history, git }));
    for (const jobs of states) for (const event of ['workflow_run', 'workflow_dispatch']) {
      const second = answer(decide({ sha: commit(3), history, others: [going(commit(2), jobs, { event })], git }));
      // The newer run deploys whatever it would deploy alone, or more.
      for (const target of NAMES) assert.ok(second[target] || !alone[target], `${target} ${JSON.stringify(jobs)}`);
      const first = answer(decide({ sha: commit(2), history, others: [going(commit(3), jobs)], git }));
      if (git.changed(commit(1), commit(3)).length > 0) assert.ok(first.api || second.api, JSON.stringify(jobs));
    }
  }
  // The same commit twice, by hand and by itself: neither waits for the other.
  const twin = going(commit(2), [chose, phase('deploy-api', 'in_progress')], { event: 'workflow_dispatch' });
  assert.deepEqual(answer(decide({ sha: commit(2), history: allFrom(commit(1)), others: [twin], git: gitWith(everything) })), only('api', 'database'));
});

// ── Holding an app back ─────────────────────────────────────────────────────────────────────

const jobIf = (block) => {
  const [, first, more = ''] = /^    if: *(.*)\n((?:      .*\n)*)/m.exec(block) ?? [];
  return (first === '>-' ? more : first).replace(/\s+/g, ' ').trim();
};
/** The few functions of a workflow condition that these jobs use, as GitHub evaluates them. */
const evaluate = (condition, { hold, event, outputs = {}, results = {} }) => {
  const jobsOf = Object.fromEntries(['migrate-production', 'deploy-api'].map((name) => [name, { result: results[name] ?? 'success' }]));
  const text = condition.replace(/needs\.([\w-]+)/g, "needs['$1']").replace(/==/g, '===');
  return new Function('needs', 'vars', 'github', 'contains', 'format', 'cancelled', `return Boolean(${text})`)(
    { detect: { outputs }, ...jobsOf }, { DEPLOY_HOLD: hold }, { event_name: event },
    (all, part) => String(all ?? '').toLowerCase().includes(String(part).toLowerCase()), (pattern, value) => pattern.replace('{0}', value ?? ''), () => false,
  );
};

await check('a held app is not deployed by an automatic run, a manual run ignores the hold, and no other app is held', () => {
  const [, jobsText] = read('.github/workflows/deploy-fly.yml').split(/^jobs:\n/m);
  const conditionOf = (target) => jobIf(new RegExp(`^  ${TARGETS[target].job}:\\n[\\s\\S]*?(?=^  [\\w-]+:\\n|(?![\\s\\S]))`, 'm').exec(jobsText)[0]);
  const all = Object.fromEntries(NAMES.map((target) => [target, 'true']));
  const holds = {
    '': [], ' ': [], undefined: [], api: ['api'], 'phone-voice': ['phone'], 'browser-voice': ['voice'], 'phone-inbound': ['phone_inbound'],
    'phone-voice api': ['api', 'phone'], ' phone-inbound  browser-voice ': ['voice', 'phone_inbound'], 'api browser-voice phone-voice phone-inbound': ['api', 'voice', 'phone', 'phone_inbound'],
    // Parts and longer names. The script refuses these, and the conditions do not take them for an app either.
    phone: [], voice: [], 'phone-voice-2': [], 'my-api': [], 'api-x': [],
  };
  for (const [text, held] of Object.entries(holds)) {
    const hold = text === 'undefined' ? undefined : text;
    for (const target of NAMES) {
      const at = (event) => evaluate(conditionOf(target), { hold, event, outputs: all });
      assert.equal(at('workflow_run'), !held.includes(target), `${target} with "${text}"`);
      assert.equal(at('workflow_dispatch'), true, `${target} by hand with "${text}"`);
      assert.equal(evaluate(conditionOf(target), { hold, event: 'workflow_dispatch', outputs: { ...all, [target]: 'false' } }), false);
    }
  }
  assert.equal(evaluate(conditionOf('phone_inbound'), { event: 'workflow_run', outputs: all, results: { 'deploy-api': 'failure' } }), false);
  assert.equal(evaluate(conditionOf('phone_inbound'), { event: 'workflow_dispatch', outputs: all, results: { 'migrate-production': 'failure' } }), false);
});

await check('a name in DEPLOY_HOLD that no app has is an error, not "no hold"', () => {
  for (const none of [undefined, null, '', '  ']) assert.deepEqual(heldTargets(none), []);
  assert.deepEqual(heldTargets(' phone-voice  api '), ['phone', 'api']);
  for (const bad of ['phone', 'phone_voice', 'phone-voice,api', 'phone-voice, api', 'Phone-Voice', 'phone-voice\napi', 'migrate-production', 'production', 'all', 'true']) {
    assert.throws(() => heldTargets(bad), /DEPLOY_HOLD may hold only these names, with spaces between them: api browser-voice phone-voice phone-inbound/, bad);
  }
});

await check('the first merge after a hold brings the app up to date, and it alone', () => {
  // c2 changed the voice folder while the phone app was held: its job was skipped, all others were deployed.
  const git = gitWith({ [commit(2)]: ['app/voice-livekit/phone.py'], [commit(3)]: ['docs/x.md'] });
  const history = [...allFrom(commit(1)), ...NAMES.map((target) => job(TARGETS[target].job, commit(2), target === 'phone' ? 'skipped' : 'success'))];
  assert.deepEqual(answer(decide({ sha: commit(3), history, git })), only('phone', 'database'));
  const decisions = decide({ sha: commit(2), history: allFrom(commit(1)), git });
  const text = summaryTable({ sha: commit(2), former: null, decisions, held: ['phone', 'phone_inbound'] });
  assert.match(text, /\*\*Held by the repository variable DEPLOY_HOLD: phone-voice, phone-inbound\.\*\* .*The first merge after the hold is released brings them up to date\./);
  assert.doesNotMatch(summaryTable({ sha: commit(2), former: null, decisions }), /DEPLOY_HOLD/);
});

await check('the step fails when an answer is missing', () => {
  const step = /- name: Decide which services changed\n[\s\S]*?(?=^  migrate-production:)/m.exec(read('.github/workflows/deploy-fly.yml'))[0];
  assert.match(step, /DEPLOY_HOLD: \$\{\{ vars\.DEPLOY_HOLD \}\}\n/);
  const guard = /node \.deploy-tools\/scripts\/deploy-scope\.mjs\n([\s\S]*?\n {10}done\n)/.exec(step)?.[1];
  assert.ok(guard, 'the check comes right after the script');
  const dir = mkdtempSync(path.join(tmpdir(), 'deploy-guard-'));
  try {
    const run = (lines) => {
      writeFileSync(path.join(dir, 'out'), lines.join('\n') + '\n');
      return spawnSync('bash', ['-c', `set -euo pipefail\n${guard}`], { cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: 'out' } }).status;
    };
    const good = ['sha=x', ...NAMES.map((target) => `${target}=false`)];
    assert.equal(run(good), 0);
    assert.equal(run(good.map((line) => line.replace('false', 'true'))), 0);
    for (const target of NAMES) {
      assert.notEqual(run(good.filter((line) => line !== `${target}=false`)), 0, `${target} is missing`);
      assert.notEqual(run(good.map((line) => (line === `${target}=false` ? `${target}=` : line))), 0, `${target} is empty`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await check('every deploy job of the workflow is a target, and every target is a deploy job that waits for its decision', () => {
  const [, jobsText] = read('.github/workflows/deploy-fly.yml').split(/^jobs:\n/m);
  const blocks = new Map(jobsText.split(/^(?=  [\w-]+:\n)/m).map((block) => [/^  ([\w-]+):\n/.exec(block)?.[1], block]).filter(([name]) => name));
  assert.deepEqual([...blocks.keys()].filter((name) => name !== 'detect').sort(), NAMES.map((target) => TARGETS[target].job).sort());
  for (const target of NAMES) {
    assert.match(blocks.get('detect'), new RegExp(`^      ${target}: \\$\\{\\{ steps\\.decide\\.outputs\\.${target} \\}\\}$`, 'm'), target);
    assert.match(blocks.get(TARGETS[target].job), new RegExp(`needs\\.detect\\.outputs\\.${target} == 'true'`), target);
  }
});

// ── Tests and .md files ─────────────────────────────────────────────────────────────────────

await check('only tests and .md files that no image contains are left out', () => {
  const none = [
    ['api', 'app/api/src/__tests__/routes.test.ts'], ['api', 'app/api/src/__tests__/fixtures/a.json'], ['api', 'app/api/src/lib/x.test.ts'],
    ['api', 'app/api/src/lib/x.spec.ts'], ['api', 'app/api/scripts/y.test.ts'], ['api', 'app/api/README.md'], ['api', 'app/api/scripts/hiku-eval/README.md'],
    ['voice', 'app/voice-livekit/tests/test_phone_gate.py'], ['voice', 'app/voice-livekit/README.md'], ['phone', 'app/voice-livekit/model_governance/x.md'],
  ];
  for (const [target, file] of none) assert.equal(reaches(target, file), false, file);
  const ships = [
    ['api', 'app/api/src/lib/hiku/prompt/system.md'], ['api', 'app/api/src/lib/hiku/__tests__/helpers.ts'], ['api', 'app/api/src/lib/testing.ts'],
    ['api', 'app/api/src/test.ts'], ['api', 'app/api/src/latest.ts'], ['api', 'app/api/src/lib/x.test.mjs'], ['api', 'app/api/src/x.test.tsx'],
    ['api', 'app/api/scripts/copy-parser-assets.mjs'], ['api', 'app/api/scripts/x.test.mjs'], ['api', 'app/api/scripts/hiku-eval/run.ts'],
    ['api', 'app/api/package.json'], ['api', 'app/api/vitest.config.ts'], ['api', 'app/api/fly.toml'], ['api', 'app/api/Dockerfile'],
    ['api', 'app/api/tests/x.ts'], ['api', 'app/api/src/__tests__x/y.ts'], ['api', 'app/api/docker/freshclam.conf'], ['api', 'app/api/x.MD'],
    ['voice', 'app/voice-livekit/test_helper.py'], ['voice', 'app/voice-livekit/fly.phone.toml'], ['phone', 'app/voice-livekit/fly.toml'],
    ['phone', 'app/voice-livekit/tools/x.py'], ['voice', 'app/voice-livekit/requirements.txt'], ['voice', 'app/voice-livekit/.dockerignore'],
    ['phone', 'app/voice-livekit/rehearsal/tests/x.py'], ['database', 'app/supabase/migrations/README.md'],
  ];
  for (const [target, file] of ships) assert.equal(reaches(target, file), true, file);
  assert.equal(reaches('api', 'app/api-next/src/x.ts'), false);
  assert.equal(reaches('voice', 'x/app/voice-livekit/phone.py'), false);
});

await check('a merge of tests and .md files alone deploys nothing, and says so', () => {
  const git = gitWith({ [commit(2)]: ['app/api/src/__tests__/a.test.ts', 'app/voice-livekit/tests/test_a.py', 'app/api/README.md'] });
  const decisions = decide({ sha: commit(2), history: allFrom(commit(1)), git });
  assert.deepEqual(answer(decisions), only());
  assert.match(decisions.api.reason, /only tests or \.md files changed since 111111111/);
  const mixed = gitWith({ [commit(2)]: ['app/api/src/__tests__/a.test.ts', 'app/api/src/a.ts'] });
  assert.deepEqual(answer(decide({ sha: commit(2), history: allFrom(commit(1)), git: mixed })), only('api', 'database'));
});

const tracked = spawnSync('git', ['ls-files', '-z', 'app/api', 'app/voice-livekit'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64e6 }).stdout.split('\0').filter(Boolean);
const leftOut = (target) => tracked.filter((file) => file.startsWith(TARGETS[target].folder) && !reaches(target, file));

await check('the API build leaves out every file on the list', () => {
  const { exclude, include } = JSON.parse(read('app/api/tsconfig.build.json'));
  assert.deepEqual(include, ['src', 'scripts']);
  // The four patterns the list repeats. If one goes, those files are compiled into the image again.
  for (const pattern of ['src/__tests__', 'src/**/*.test.ts', 'src/**/*.spec.ts', 'scripts/**/*.test.ts']) assert.ok(exclude.includes(pattern), pattern);
  const assets = [...read('app/api/scripts/copy-parser-assets.mjs').matchAll(/['"]((?:src|scripts)\/[^'"]+)['"]/g)].map((match) => `app/api/${match[1]}`);
  assert.ok(assets.some((file) => file.endsWith('.md')), 'the prompts that ship');
  for (const file of assets) assert.equal(reaches('api', file), true, file);
  // The image takes the build output and nothing else from the folder.
  const dockerfile = read('app/api/Dockerfile');
  const copies = [...dockerfile.matchAll(/^COPY (.+)$/gm)].map((match) => match[1]);
  assert.deepEqual(copies, [
    'package.json package-lock.json ./', 'tsconfig.json tsconfig.build.json ./', 'src ./src', 'scripts ./scripts', 'docker/freshclam.conf /etc/clamav/freshclam.conf',
    '--from=build /app/package.json ./package.json', '--from=build /app/node_modules ./node_modules', '--from=build /app/dist ./dist',
  ], 'the image is built from other files now: check the list in deploy-scope.mjs');
  assert.doesNotMatch(dockerfile, /^ADD /m);
  assert.ok(leftOut('api').length > 100);
});

await check('nothing that is compiled into the API imports a file on the list', () => {
  // tsc follows imports into excluded files, so one import would put a "test" into the image.
  const out = new Set(leftOut('api'));
  const builtOnly = JSON.parse(read('app/api/tsconfig.build.json')).exclude.filter((pattern) => /^scripts\/[\w-]+\/\*\*$/.test(pattern)).map((pattern) => `app/api/${pattern.slice(0, -2)}`);
  const compiled = tracked.filter((file) => /^app\/api\/(?:src|scripts)\/.+\.(?:ts|mjs)$/.test(file) && !out.has(file) && !builtOnly.some((folder) => file.startsWith(folder)));
  assert.ok(compiled.length > 200);
  const importsOf = (file) => [...read(file).matchAll(/(?:from|import|import\()\s*['"](\.[^'"]+)['"]/g)]
    .map((match) => path.posix.join(path.posix.dirname(file), match[1]).replace(/\.js$/, '.ts'));
  assert.ok(compiled.some((file) => importsOf(file).length > 3), 'the scan sees imports');
  for (const file of compiled) for (const target of importsOf(file)) assert.ok(!out.has(target) && !out.has(`${target}.ts`), `${file} imports ${target}`);
});

await check('the voice image copies named files only, and none of them is on the list', () => {
  const dockerfile = read('app/voice-livekit/Dockerfile').replace(/\\\n/g, ' ');
  const copied = [...dockerfile.matchAll(/^COPY (?!--from)(.+)$/gm)].flatMap((match) => match[1].trim().split(/\s+/).slice(0, -1));
  assert.ok(copied.length > 50 && copied.includes('agent.py') && copied.includes('requirements.txt'));
  for (const file of copied) {
    assert.match(file, /^[\w.-]+$/, `${file}: a folder or a pattern in the COPY needs a new look at the list`);
    assert.equal(reaches('voice', `app/voice-livekit/${file}`), true, file);
  }
  assert.doesNotMatch(dockerfile, /^ADD /m);
  assert.ok(leftOut('voice').length > 100);
});

// ── The former rule and the summary ─────────────────────────────────────────────────────────

await check('the former rule is kept as it was', () => {
  assert.deepEqual(formerDecision(['app/api/README.md']), only('api', 'database'));
  assert.deepEqual(formerDecision(['app/voice-livekit/tests/x.py']), only('voice', 'phone', 'phone_inbound', 'database'));
  assert.deepEqual(formerDecision(['app/supabase/migrations/0300_x.sql', 'docs/x.md']), only('database'));
  assert.deepEqual(formerDecision(['app/web/src/App.tsx']), only());
});

await check('the summary shows both rules, marks a difference and stays a table for any file name', () => {
  const decisions = decide({ sha: commit(2), history: allFrom(commit(1)), git: gitWith({ [commit(2)]: ['app/api/a|b`<img>\n.ts'] }) });
  const table = summaryTable({ sha: commit(2), former: only(), decisions });
  assert.match(table, /\| deploy-api \| no \| deploy \(differs\) \| 1 file\(s\) changed since 111111111, first app\/api\/a_b__img__\.ts \|/);
  assert.match(table, /\| deploy-phone-voice \| no \| no \| nothing changed since 111111111 \|/);
  assert.match(summaryTable({ sha: commit(2), former: null, decisions }), /\| deploy-api \| unknown \| deploy \|/);
});

// ── Reading the earlier runs ────────────────────────────────────────────────────────────────

await check('only the title this workflow gives itself names a commit', () => {
  assert.equal(commitOfTitle(`Deploy (Fly) ${commit(1)}`), commit(1));
  for (const title of ['Deploy (Fly)', `Deploy (Fly) ${commit(1)}x`, `x Deploy (Fly) ${commit(1)}`, `Deploy (Fly) ${commit(1).slice(1)}`, `Deploy (Fly) ${commit(1)}\nx`, null, undefined]) {
    assert.equal(commitOfTitle(title), null, String(title));
  }
  assert.ok(read('.github/workflows/deploy-fly.yml').includes('\nrun-name: Deploy (Fly) ${{ github.event.workflow_run.head_sha || github.sha }}\n'));
});

const at = (minute, second = 0) => `2026-01-01T00:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}Z`;
/** GitHub with these runs: { id, sha, status, updated, jobs: [[job, conclusion, completed_at, attempt?]] }. `status` is what GitHub finds the run by. */
const UNFINISHED = ['requested', 'pending', 'waiting', 'queued', 'in_progress'];
const github = (runs, asked = []) => async (url) => {
  asked.push(url);
  const wanted = /deploy-fly\.yml\/runs\?(?:status=(\w+)&)?per_page=100&page=(\d+)$/.exec(url);
  if (wanted) {
    const all = runs.filter((run) => !wanted[1] || run.status === wanted[1]);
    return { workflow_runs: all.slice((wanted[2] - 1) * 100, wanted[2] * 100).map((run) => ({
      id: run.id, updated_at: run.updated, display_title: run.title ?? `Deploy (Fly) ${run.sha}`, event: run.event ?? 'workflow_run', run_attempt: run.attempt ?? 1,
      status: UNFINISHED.includes(run.status) ? run.status : 'completed',
    })) };
  }
  const run = runs.find(({ id }) => url === `actions/runs/${id}/jobs?filter=all&per_page=100`);
  assert.ok(run, url);
  return { jobs: run.jobs.map(([target, conclusion, completed_at, run_attempt = 1]) => ({ name: TARGETS[target]?.job ?? target, status: 'completed', conclusion, completed_at, run_attempt, steps: [{}] })) };
};
const every = (when) => NAMES.map((target) => [target, 'success', when]);

await check('the newest job of each app is found over several runs, whatever their result was', async () => {
  const runs = [
    { id: 1, sha: commit(1), status: 'success', updated: at(1), jobs: every(at(1)) },
    { id: 2, sha: commit(2), status: 'failure', updated: at(2), jobs: [['database', 'success', at(2)], ['api', 'success', at(2)], ['phone', 'failure', at(2)]] },
    { id: 3, sha: commit(3), status: 'cancelled', updated: at(3), jobs: [['database', 'success', at(3)], ['voice', 'success', at(3)], ['api', 'skipped', at(3)]] },
  ];
  const { jobs: history } = await readHistory({ get: github(runs), runId: 9, attempt: 1 });
  const found = Object.fromEntries(NAMES.map((target) => [target, [lastFinished(target, history).sha, lastFinished(target, history).conclusion]]));
  assert.deepEqual(found, { api: [commit(2), 'success'], voice: [commit(3), 'success'], phone: [commit(2), 'failure'], phone_inbound: [commit(1), 'success'], database: [commit(3), 'success'] });
});

await check('a second attempt of an old run counts by when it ended, and keeps what the first one deployed', async () => {
  const runs = [
    { id: 1, sha: commit(1), status: 'cancelled', updated: at(9), jobs: [...every(at(1)), ['api', 'success', at(9), 2]] },
    { id: 2, sha: commit(2), status: 'success', updated: at(5), jobs: every(at(5)) },
  ];
  const { jobs: history } = await readHistory({ get: github(runs), runId: 9, attempt: 1 });
  assert.equal(lastFinished('api', history).sha, commit(1));
  assert.equal(lastFinished('phone', history).sha, commit(2));
});

await check('it stops at the runs that can no longer matter, and not before', async () => {
  const asked = [];
  const old = Array.from({ length: 150 }, (_, i) => ({ id: 100 + i, sha: commit(0), status: 'success', updated: at(1), jobs: every(at(1)) }));
  const runs = [{ id: 1, sha: commit(2), status: 'success', updated: at(8), jobs: [['api', 'success', at(8)]] }, { id: 2, sha: commit(1), status: 'success', updated: at(5), jobs: every(at(5)) }, ...old];
  const { jobs: history } = await readHistory({ get: github(runs, asked), runId: 9, attempt: 1 });
  assert.deepEqual(asked.filter((url) => url.includes('/jobs?')), ['actions/runs/1/jobs?filter=all&per_page=100', 'actions/runs/2/jobs?filter=all&per_page=100']);
  assert.ok(asked.some((url) => url.includes('status=success&per_page=100&page=2')));
  assert.equal(lastFinished('voice', history).sha, commit(1));
});

await check('every run that is going is returned, whatever it waits for, and this one is not', async () => {
  const old = Array.from({ length: 100 }, (_, i) => ({ id: 100 + i, sha: commit(0), status: 'success', updated: at(9), jobs: every(at(9)) }));
  for (const status of UNFINISHED) {
    // It was last changed before the newest finished run, which alone would end the search.
    const runs = [{ id: 2, sha: commit(2), status, updated: at(2), attempt: 2, event: 'workflow_dispatch', jobs: [['detect', 'success', at(2)]] }, ...old, { id: 9, sha: commit(3), status: 'in_progress', updated: at(9), jobs: [] }];
    if (status !== 'requested') runs.splice(1, 0, ...old.map((run) => ({ ...run, id: run.id + 100 })));
    // Only the newest page is asked for without a state, so an older run is found by its state alone.
    const listed = status === 'requested' ? runs : [...runs.slice(1), runs[0]];
    const { others } = await readHistory({ get: github(listed), runId: '9', attempt: '1' });
    const live = others.filter((run) => run.going);
    assert.deepEqual(live.map(({ sha, event, attempt }) => ({ sha, event, attempt })), [{ sha: commit(2), event: 'workflow_dispatch', attempt: 2 }], status);
    assert.equal(live[0].jobs[0].name, 'detect');
  }
});

await check('a run that is going is read even when another one has finished all its jobs since', async () => {
  const runs = [{ id: 3, sha: commit(3), status: 'in_progress', updated: at(8), jobs: every(at(8)) }, { id: 2, sha: commit(2), status: 'in_progress', updated: at(2), jobs: [] }];
  const { others } = await readHistory({ get: github(runs), runId: 9, attempt: 1 });
  assert.deepEqual(others.map((run) => run.sha), [commit(3), commit(2)]);
});

await check('a run that changes its state while the lists are read is not lost', async () => {
  const [before, after] = ['in_progress', 'queued'].map((status) => ({ id: 2, sha: commit(2), status, updated: at(2), jobs: [] }));
  // From running back to waiting, between the question for "queued" and the one for "in_progress".
  const moving = async (url) => github([url.includes('status=in_progress') ? after : before])(url);
  assert.deepEqual((await readHistory({ get: moving, runId: 9, attempt: 1 })).others.map((run) => run.going), [true]);
  // It ended in between: the later answer counts.
  const ended = { ...after, status: 'success', jobs: every(at(3)) };
  const ending = async (url) => github([/status=(?:failure|cancelled|timed_out|success)|jobs/.test(url) ? ended : before])(url);
  const { jobs, others } = await readHistory({ get: ending, runId: 9, attempt: 1 });
  assert.deepEqual(others.map((run) => run.going), [false]);
  assert.equal(lastFinished('api', jobs).sha, commit(2));
});

await check('a run whose jobs cannot be read is an error, and so is a list without runs', async () => {
  const runs = [{ id: 1, sha: commit(1), status: 'failure', updated: at(2), jobs: [] }, { id: 2, sha: commit(2), status: 'success', updated: at(1), jobs: every(at(1)) }];
  const broken = (part, result) => async (url) => (url.includes(part) ? result() : github(runs)(url));
  const input = (get) => readHistory({ get, runId: 9, attempt: 1 });
  await assert.rejects(input(broken('runs/1/jobs', () => { throw new Error('GitHub answered 502'); })), /502/);
  await assert.rejects(input(broken('runs/1/jobs', () => ({ message: 'x' }))));
  await assert.rejects(input(broken('status=failure', () => ({ message: 'x' }))));
});

await check('a deployment that timed out is read, and one that is far back is found', async () => {
  const timedOut = [{ id: 1, sha: commit(2), status: 'timed_out', updated: at(5), jobs: [['phone', 'timed_out', at(5)]] }, { id: 2, sha: commit(1), status: 'success', updated: at(1), jobs: every(at(1)) }];
  assert.equal(lastFinished('phone', (await readHistory({ get: github(timedOut), runId: 9, attempt: 1 })).jobs).conclusion, 'timed_out');
  const skipped = Array.from({ length: 220 }, (_, i) => ({ id: 100 + i, sha: commit(3), status: 'success', updated: at(8), jobs: [] }));
  const { jobs } = await readHistory({ get: github([...skipped, { id: 1, sha: commit(1), status: 'success', updated: at(1), jobs: every(at(1)) }]), runId: 9, attempt: 1 });
  assert.equal(lastFinished('phone', jobs)?.sha, commit(1), 'the third page');
});

await check('of the run itself only earlier attempts are read', async () => {
  const runs = [{ id: 9, sha: commit(2), status: 'in_progress', updated: at(9), jobs: [['api', 'success', at(7), 1], ['phone', 'failure', at(8), 2]] }, { id: 1, sha: commit(1), status: 'success', updated: at(1), jobs: every(at(1)) }];
  const { jobs: history } = await readHistory({ get: github(runs), runId: '9', attempt: '2' });
  assert.equal(lastFinished('api', history).sha, commit(2));
  assert.equal(lastFinished('phone', history).sha, commit(1));
  assert.ok((await readHistory({ get: github(runs), runId: '9', attempt: undefined })).jobs.every((item) => item.sha === commit(1)), 'without a number no attempt of this run is trusted');
});

await check('GitHub is asked three times, and then it is an error, not an empty answer', async () => {
  const reader = (answers, seen = []) => githubReader({
    api: 'https://api.example.test', repository: 'o/r', token: 't', wait: async () => {},
    fetchImpl: async (url, options) => { seen.push([url, options.headers.authorization]); const next = answers.shift(); if (next instanceof Error) throw next; return next; },
  });
  const good = { ok: true, json: async () => ({ jobs: [] }) };
  const seen = [];
  assert.deepEqual(await reader([{ ok: false, status: 502 }, new Error('reset'), good], seen)('x'), { jobs: [] });
  assert.deepEqual(seen[0], ['https://api.example.test/repos/o/r/x', 'Bearer t']);
  // A question that is never answered ends after 20 seconds.
  const real = AbortSignal.timeout;
  let signal = null;
  try {
    AbortSignal.timeout = (ms) => ({ ms });
    await githubReader({ api: 'x', repository: 'o/r', token: 't', fetchImpl: async (_, options) => { signal = options.signal; return good; } })('x');
  } finally { AbortSignal.timeout = real; }
  assert.deepEqual(signal, { ms: 20_000 });
  await assert.rejects(reader([{ ok: false, status: 403 }, { ok: false, status: 403 }, { ok: false, status: 403 }, good])('x'), /403/);
});

// ── The whole command in a real repository, with GitHub's answers from a file ───────────────

await check('the command decides from real commits, and deploys everything when GitHub does not answer', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'deploy-scope-'));
  try {
    const repo = path.join(dir, 'repo');
    mkdirSync(repo);
    const git = (...args) => {
      const run = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      return run.stdout.trim();
    };
    const change = (...files) => {
      for (const file of files) {
        mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        writeFileSync(path.join(repo, file), `${file} ${(clock += 1)}\n`);
      }
      git('add', '-A');
      git('commit', '-q', '-m', 'x');
      return git('rev-parse', 'HEAD');
    };
    git('init', '-q', '-b', 'main');
    const live = change('app/api/src/a.ts', 'app/voice-livekit/agent.py', 'app/api/src/moved.ts');
    git('mv', 'app/api/src/moved.ts', 'moved.ts');
    const missed = change('app/supabase/migrations/0300_x.sql');
    const target = change('app/web/x.ts', 'app/voice-livekit/tests/test_é.py');
    git('update-ref', 'refs/remotes/origin/main', target);

    const stub = path.join(dir, 'fetch.mjs');
    writeFileSync(stub, `import { readFileSync } from 'node:fs';
const answers = JSON.parse(readFileSync(process.env.ANSWERS, 'utf8'));
globalThis.setTimeout = ((real) => (fn, ms) => real(fn, Math.min(ms, 5)))(globalThis.setTimeout);
globalThis.fetch = async (url) => {
  const key = Object.keys(answers).find((part) => url.includes(part));
  return key ? { ok: true, json: async () => answers[key] } : { ok: false, status: 500 };
};
`);
    const run = (sha, answers, extra = {}) => {
      const files = Object.fromEntries(['ANSWERS', 'GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY'].map((name) => [name, path.join(dir, name)]));
      writeFileSync(files.ANSWERS, JSON.stringify(answers));
      writeFileSync(files.GITHUB_OUTPUT, '');
      writeFileSync(files.GITHUB_STEP_SUMMARY, '');
      const result = spawnSync(process.execPath, ['--import', pathToFileURL(stub).href, SCRIPT], {
        cwd: repo, encoding: 'utf8', env: { ...process.env, ...files, TARGET_SHA: sha, GH_TOKEN: 't', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '9', GITHUB_RUN_ATTEMPT: '1', DEPLOY_HOLD: '', ...extra },
      });
      return { ...result, output: readFileSync(files.GITHUB_OUTPUT, 'utf8'), summary: readFileSync(files.GITHUB_STEP_SUMMARY, 'utf8') };
    };
    const jobs = NAMES.map((name) => ({ name: TARGETS[name].job, status: 'completed', conclusion: 'success', completed_at: at(1), run_attempt: 1, steps: [{}] }));
    const answers = (sha) => ({
      'status=success': { workflow_runs: [{ id: 1, status: 'completed', updated_at: at(1), display_title: `Deploy (Fly) ${sha}` }] },
      'deploy-fly.yml/runs?': { workflow_runs: [] },
      'runs/1/jobs': { jobs },
    });
    // The merge before this one moved a file out of app/api and added a migration, and was never deployed.
    const found = run(target, answers(live));
    assert.equal(found.status, 0, found.stderr);
    assert.equal(found.output, 'api=true\nvoice=false\nphone=false\nphone_inbound=false\ndatabase=true\n');
    assert.match(found.summary, /\| deploy-api \| no \| deploy \(differs\) \| 1 file\(s\) changed since \w{9}, first app\/api\/src\/moved\.ts \|/);
    assert.match(found.summary, /\| deploy-browser-voice \| deploy \| no \(differs\) \| only tests or \.md files changed/);
    assert.equal(run(target, answers(missed)).output, 'api=false\nvoice=false\nphone=false\nphone_inbound=false\ndatabase=false\n');
    assert.equal(run(live, answers(missed)).output, 'api=false\nvoice=false\nphone=false\nphone_inbound=false\ndatabase=false\n', 'older than what is live');
    assert.equal(run(target, answers(commit(7))).output, 'api=true\nvoice=true\nphone=true\nphone_inbound=true\ndatabase=true\n', 'a commit nobody knows');
    const silent = run(target, {});
    assert.equal(silent.status, 0, silent.stderr);
    assert.equal(silent.output, 'api=true\nvoice=true\nphone=true\nphone_inbound=true\ndatabase=true\n');
    assert.match(silent.stdout, /::warning::the earlier deployments could not be read/);
    // An app is held: the answer stays, the job itself tests the hold, and the summary says it.
    const heldRun = run(target, answers(live), { DEPLOY_HOLD: 'phone-voice' });
    assert.equal(heldRun.output, found.output);
    assert.match(heldRun.summary, /Held by the repository variable DEPLOY_HOLD: phone-voice\./);
    const wrongHold = run(target, answers(live), { DEPLOY_HOLD: 'phone' });
    assert.notEqual(wrongHold.status, 0);
    assert.equal(wrongHold.output, '', 'nothing is deployed while a hold cannot be understood');
    // The first part that fits an address answers it, so the special answers stand before the general ones.
    // This run again: what its first attempt deployed is live, and the run is not another run.
    const again = { 'status=failure': { workflow_runs: [{ id: 9, status: 'completed', run_attempt: 2, updated_at: at(2), display_title: `Deploy (Fly) ${target}` }] }, 'runs/9/jobs': { jobs: jobs.map((one) => ({ ...one, completed_at: at(2) })) }, ...answers(live) };
    assert.equal(run(target, again, { GITHUB_RUN_ATTEMPT: '2' }).output, 'api=false\nvoice=false\nphone=false\nphone_inbound=false\ndatabase=false\n');
    assert.equal(run(target, again).output, found.output, 'the first attempt has none before it');

    // A bad commit is being deployed, and this commit puts the files back as they are live.
    git('checkout', '-q', '-b', 'fix', target);
    const broken = change('app/api/src/a.ts');
    git('revert', '--no-edit', broken);
    const fixed = git('rev-parse', 'HEAD');
    const later = change('app/web/y.ts');
    git('update-ref', 'refs/remotes/origin/main', later);
    const detectJob = { name: 'detect', status: 'completed', conclusion: 'success', run_attempt: 1, steps: [{}] };
    const during = (sha, jobsNow) => ({ 'status=in_progress': { workflow_runs: [{ id: 5, status: 'in_progress', event: 'workflow_run', run_attempt: 1, updated_at: at(3), display_title: `Deploy (Fly) ${sha}` }] }, 'runs/5/jobs': { jobs: jobsNow }, ...answers(target) });
    const nothing = 'api=false\nvoice=false\nphone=false\nphone_inbound=false\ndatabase=false\n';
    assert.equal(run(fixed, answers(target)).output, nothing);
    const revert = run(fixed, during(broken, [detectJob]));
    assert.equal(revert.output, 'api=true\nvoice=false\nphone=false\nphone_inbound=false\ndatabase=true\n');
    assert.match(revert.summary, /\w{9} is still being deployed and differs from this commit/);
    assert.equal(run(broken, during(later, [detectJob])).output, nothing, 'the newer run answers for it');
    assert.equal(run(broken, during(later, [])).output, 'api=true\nvoice=false\nphone=false\nphone_inbound=false\ndatabase=true\n', 'it has not begun');

    // What git cannot tell is not "nothing changed" or "already contained".
    const here = process.cwd();
    try {
      process.chdir(repo);
      assert.equal(realGit.contains(target, live), true);
      assert.equal(realGit.contains(live, target), false);
      assert.equal(realGit.contains(commit(7), live), false);
      assert.equal(realGit.contains(live, commit(7)), false);
      assert.equal(realGit.changed(commit(7), live), null);
      assert.equal(realGit.onMain(live), true);
      assert.equal(realGit.onMain(commit(7)), false);
      git('update-ref', '-d', 'refs/remotes/origin/main');
      assert.equal(realGit.onMain(live), null);
    } finally { process.chdir(here); }
    // The live commit is there, but its files are not: git finds the history and fails on the comparison.
    const tree = git('rev-parse', `${missed}^{tree}`);
    rmSync(path.join(repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2)), { force: true });
    const unreadable = run(later, answers(missed));
    assert.equal(unreadable.output, 'api=true\nvoice=true\nphone=true\nphone_inbound=true\ndatabase=true\n');
    assert.match(unreadable.summary, /the changes since \w{9} could not be read/);

    const bad = run('main; echo x', answers(live));
    assert.notEqual(bad.status, 0);
    assert.equal(bad.output, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await check('one target can be asked alone', () => {
  assert.equal(decideTarget('api', { sha: commit(2), last: job('deploy-api', commit(1)), git: gitWith({}) }).deploy, false);
});

console.log(`${checks} checks passed`);
