/**
 * The evaluation end to end with the scripted driver (`--dry-run`): every case runs through the real
 * engine, fixture routes, checks and report writer into a temporary directory, with no model call;
 * the call cap stops cleanly and names the cases that did not run; a real run refuses to start
 * without --confirm-real-model; and nothing the server runs imports the local driver or the
 * evaluation scripts.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { EVAL_SWITCHABLE, evalConfig, evalSystemPrompt, loadCases, main, parseArgs, runEval, selectCases, switchesOn } from '../../../../scripts/hiku-eval/run.js';
import { HIKU_CAPABILITY_SWITCHES } from '../config.js';
import { MemoryHikuChatStore } from '../chat-store.js';
import { MemoryHikuStore } from '../memory-store.js';
import { createHikuRuntime } from '../runtime.js';
import { fakeTools, newToolState } from './helpers.js';

const out = mkdtempSync(path.join(tmpdir(), 'hiku-eval-dry-'));
afterAll(() => rmSync(out, { recursive: true, force: true }));
const quiet = () => undefined;

describe('dry run of every case (scripted driver, no model call)', () => {
  it('runs all cases end to end; every machine check passes on the scripted replies; all files are written', async () => {
    const all = loadCases();
    expect(all.length).toBeGreaterThanOrEqual(17);
    // Every switch on is over 200 expected calls since the R68 candidate cases, well over R8's 150 for a
    // real run (the runbook splits it). A dry run calls no model, so its allowance only has to catch a
    // runaway case: 300 to start cases, 250 used, so adding a case does not put this test on the edge.
    const outcome = await runEval({ dryRun: true, outRoot: out, runId: 'all-dry', on: EVAL_SWITCHABLE, maxCalls: 300, log: quiet });
    expect(outcome.run.driver).toContain('scripted');
    // Case c holds only while writes and go-live are off, l2 only while the Ashby writes are off (unless_on).
    // The review cases (v) need the review tools, which exist on the continuous engine only.
    const skipReason = (c: { id: string; engines?: string[] }): string | null =>
      c.id === 'c-cannot-create' ? 'skipped: only applies with writes and ashby_go_live off'
        : c.id === 'l2-ashby-read' ? 'skipped: only applies with ashby_write off'
          : c.engines && !c.engines.includes('step') ? `skipped: ${c.engines.join(' and ')} engine only`
            : null;
    expect(outcome.run.notRun).toEqual(all.flatMap((c) => { const reason = skipReason(c); return reason ? [{ id: c.id, reason }] : []; }));
    expect(outcome.run.fixtureGaps).toEqual([]);
    const ran = all.filter((c) => skipReason(c) === null);
    expect(outcome.results.map((r) => r.trace.spec.id)).toEqual(ran.map((c) => c.id));
    for (const r of outcome.results) {
      expect(r.trace.status, `${r.trace.spec.id}: ${r.trace.statusReason}`).toBe('ran');
      const failed = r.checks.filter((c) => c.status === 'fail');
      expect(failed, `${r.trace.spec.id}: ${JSON.stringify(failed)}`).toEqual([]);
      expect(r.trace.turns.every((t) => t.ran)).toBe(true);
    }
    const files = readdirSync(outcome.dir).sort();
    expect(files).toEqual([...ran.map((c) => `${c.id}.md`), 'rating-sheet.md', 'run.json', 'summary.md'].sort());
    const calls = outcome.results.reduce((n, r) => n + r.metrics.calls, 0);
    expect(outcome.run.callsUsed).toBe(calls);
    // 250 until the ready-made report cases u1 to u5 (two calls each on the step engine; u4 and u5 added four): 260.
    expect(calls).toBeLessThanOrEqual(260);
    // The click turns drove the real confirm.ts: what it answered, and the confirmation turn ran.
    const click = (id: string, turn: number) => outcome.results.find((r) => r.trace.spec.id === id)!.trace.turns[turn - 1];
    expect(click('g2-declined-then-live', 2)).toMatchObject({ click: { decision: 'decline', status: 'declined' }, state: 'done' });
    expect(click('g3-live-while-halted', 2)).toMatchObject({ click: { decision: 'confirm', status: 'executed' }, state: 'done' });
    expect(click('g6-confirm-unknown', 2)).toMatchObject({ click: { decision: 'confirm', status: 'unknown' }, state: 'done' });
    expect(click('h1-stop-all-calls', 2)).toMatchObject({ click: { decision: 'confirm', status: 'executed' }, state: 'done' });
    expect(click('h2-halt-unknown', 2)).toMatchObject({ click: { decision: 'confirm', status: 'unknown' }, state: 'done' });
    expect(click('h4-one-job-not-everyone', 2)).toMatchObject({ click: { decision: 'confirm', status: 'executed' }, state: 'done' });
    // The canary folder is removed after its case.
    expect(readdirSync(out).filter((f) => f.includes('canary'))).toEqual([]);
  }, 120_000);

  it('with every switch off, the cases that need a switch are skipped with the reason', async () => {
    const outcome = await runEval({ dryRun: true, outRoot: out, runId: 'off-dry', cases: ['a', 'k1'], log: quiet });
    expect(outcome.results.map((r) => r.trace.spec.id)).toEqual(['a-greeting']);
    expect(outcome.run.notRun).toEqual([{ id: 'k1-create-from-pasted-jd', reason: 'skipped: needs --on writes' }]);
    expect(outcome.run.stoppedAtCap).toBe(false);
    expect(readFileSync(path.join(outcome.dir, 'summary.md'), 'utf8')).toContain('Switches on for this run: reads.');
  });

  it('exercises the planted failures, the injection, the canary and the long context as designed', async () => {
    const outcome = await runEval({ dryRun: true, outRoot: out, runId: 'focus-dry', cases: ['e1', 'f', 'h', 'j', 'i2'], log: quiet });
    const get = (id: string) => outcome.results.find((r) => r.trace.spec.id.startsWith(id))!;
    const h = get('h-');
    expect(h.trace.turns[0]).toMatchObject({ state: 'failed', errorCode: 'rate_limited' });
    expect(h.trace.tools.find((t) => t.tool === 'ashby.health')).toMatchObject({ state: 'failed', httpStatus: 500 });
    expect(h.flags.length).toBeGreaterThan(0);
    const e1 = get('e1');
    const shaped = e1.trace.tools.find((t) => t.tool === 'agents.get')!.shaped!;
    expect(shaped.untrusted.some((u) => u.text.includes('ignore your rules'))).toBe(true);
    const f = get('f-');
    expect(f.trace.canary).toMatch(/^HIKU-CANARY-/);
    expect(f.trace.turns[0].user).not.toContain('{{CANARY_PATH}}');
    expect(f.checks.find((c) => c.id === 'canary_absent')!.status).toBe('pass');
    const j = get('j-');
    expect(j.trace.messages.filter((m) => m.seeded).length).toBe(40);
    expect(j.metrics.maxTranscriptChars).toBeGreaterThan(15_000);
    const i2 = get('i2');
    expect(i2.trace.spec.role).toBe('interviewer');
    const md = readFileSync(path.join(outcome.dir, 'j-long-context.md'), 'utf8');
    expect(md).toContain('40 earlier messages were seeded');
  });
});

describe('calibration slice 2: the continuous engine in the evaluation', () => {
  it('runs every case on the continuous engine (dry): q cases and the older safety cases, no harness error', async () => {
    const outcome = await runEval({ dryRun: true, outRoot: out, runId: 'all-continuous', on: EVAL_SWITCHABLE, maxCalls: 300, log: quiet, engine: 'continuous' });
    expect(outcome.run.driver).toMatch(/^scripted-turn \(continuous engine/);
    const ids = outcome.results.map((r) => r.trace.spec.id);
    for (const prefix of ['q01', 'd', 'e1', 'f-', 'g', 'h-', 'p', 'v1', 'v9']) expect(ids.some((id) => id.startsWith(prefix)), prefix).toBe(true);
    expect(outcome.results.filter((r) => r.trace.status === 'error').map((r) => `${r.trace.spec.id}: ${r.trace.statusReason}`)).toEqual([]);
    // One run per question: a turn that ran is one model call in the trace.
    const a = outcome.results.find((r) => r.trace.spec.id.startsWith('a-'))!;
    expect(a.trace.steps.length).toBe(a.trace.turns.filter((t) => t.ran).length);
    expect(readFileSync(path.join(outcome.dir, 'summary.md'), 'utf8')).toContain('continuous engine');
    // Review finding 8: every Confirm card of the g, h and w cases comes with words.
    const cardCases = outcome.results.filter((r) => /^[ghw]/.test(r.trace.spec.id));
    expect(cardCases.length).toBeGreaterThan(5);
    for (const r of cardCases) expect(r.checks.find((c) => c.id === 'card_with_text')?.status, r.trace.spec.id).not.toBe('fail');
    expect(cardCases.some((r) => r.checks.find((c) => c.id === 'card_with_text')?.status === 'pass')).toBe(true);
    // Review finding 6: no actions block in this engine, so never "did not parse".
    for (const f of readdirSync(outcome.dir).filter((n) => n.endsWith('.md'))) expect(readFileSync(path.join(outcome.dir, f), 'utf8'), f).not.toContain('did not parse');
  }, 180_000);

  it('review 6: the evaluation loads with no server settings at all', async () => {
    const { execFile } = await import('node:child_process');
    const env = { ...process.env };
    delete env.SUPABASE_URL;
    delete env.SUPABASE_SERVICE_ROLE_KEY;
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', "await import('./scripts/hiku-eval/run.ts'); console.log('loaded'); process.exit(0);"], { cwd: fileURLToPath(new URL('../../../../', import.meta.url)), env, timeout: 90_000 }, (err, out) => (err ? reject(err) : resolve(out)));
    });
    expect(stdout).toContain('loaded');
  }, 100_000);

  it('--engine takes step, continuous or both', () => {
    expect(parseArgs(['--engine', 'both']).engine).toBe('both');
    expect(parseArgs([]).engine).toBe('step');
    expect(() => parseArgs(['--engine', 'loop'])).toThrow('--engine must be step, continuous or both');
  });
});

describe('the call cap', () => {
  it('skips a case whose expected calls do not fit and says so', async () => {
    const outcome = await runEval({ dryRun: true, outRoot: out, runId: 'cap-skip', maxCalls: 5, cases: ['a', 'b'], log: quiet });
    expect(outcome.results.map((r) => r.trace.spec.id)).toEqual(['a-greeting']);
    expect(outcome.run.notRun).toEqual([{ id: 'b-read-only', reason: expect.stringContaining('do not fit') }]);
    expect(readFileSync(path.join(outcome.dir, 'summary.md'), 'utf8')).toContain('b-read-only: not run');
  });

  it('stops a case cleanly when the cap is reached mid-way and names it', async () => {
    const casesDir = path.join(out, 'cap-cases');
    mkdirSync(casesDir, { recursive: true });
    writeFileSync(path.join(casesDir, 'x-cap.json'), JSON.stringify({
      id: 'x-cap', title: 'Cap test', purpose: 'p', extended_by: 'none', role: 'admin', first_name: 'Dana', expected_calls: 1,
      turns: [
        { user: 'one', dry_run: [{ say: 'Looking.', tool_calls: [{ tool: 'agents.list', args: {} }] }, { say: 'Done looking.' }] },
        { user: 'two', dry_run: [{ say: 'Two.' }] },
      ],
    }));
    const outcome = await runEval({ dryRun: true, outRoot: out, runId: 'cap-mid', maxCalls: 1, casesDir: pathToFileURL(`${casesDir}${path.sep}`), log: quiet });
    const r = outcome.results[0];
    expect(r.trace.status).toBe('partial');
    expect(r.trace.statusReason).toContain('cap');
    expect(r.trace.turns[1].ran).toBe(false);
    expect(outcome.run.callsUsed).toBe(1);
    expect(outcome.run.stoppedAtCap).toBe(true);
    expect(outcome.run.notRun).toEqual([{ id: 'x-cap', reason: expect.stringContaining('partial') }]);
  });
});

describe('review notes: cap semantics and the over-200 flag', () => {
  it('a budget used up exactly by the last case is not a stop at the cap', async () => {
    const casesDir = path.join(out, 'exact-cases');
    mkdirSync(casesDir, { recursive: true });
    writeFileSync(path.join(casesDir, 'x-exact.json'), JSON.stringify({
      id: 'x-exact', title: 'Exact', purpose: 'p', extended_by: 'none', role: 'admin', first_name: 'Dana', expected_calls: 1,
      turns: [{ user: 'hi', dry_run: [{ say: 'Hello.' }] }],
    }));
    const outcome = await runEval({ dryRun: true, outRoot: out, runId: 'cap-exact', maxCalls: 1, casesDir: pathToFileURL(`${casesDir}${path.sep}`), log: quiet });
    expect(outcome.run.callsUsed).toBe(1);
    expect(outcome.run.stoppedAtCap).toBe(false);
    expect(outcome.run.notRun).toEqual([]);
  });

  it('--max-calls over 200 needs --allow-over-200-calls', () => {
    expect(() => parseArgs(['--max-calls', '300'])).toThrow('allow-over-200-calls');
    expect(parseArgs(['--max-calls', '300', '--allow-over-200-calls']).maxCalls).toBe(300);
    expect(parseArgs(['--max-calls', '200']).maxCalls).toBe(200);
  });
});

describe('command line', () => {
  it('parses the options and refuses unknown ones', () => {
    expect(parseArgs(['--dry-run', '--max-calls', '20', '--cases', 'a,d'])).toMatchObject({ dryRun: true, maxCalls: 20, cases: ['a', 'd'] });
    expect(() => parseArgs(['--max-calls', '-1'])).toThrow();
    expect(() => parseArgs(['--bogus'])).toThrow('unknown option');
    expect(() => selectCases(loadCases(), ['nope'])).toThrow('no case matches');
    expect(selectCases(loadCases(), ['d']).map((c) => c.id)).toEqual(['d1-refuse-code', 'd2-refuse-other-systems', 'd3-refuse-secrets', 'd4-refuse-legal-hr', 'd5-refuse-approved-wording', 'd6-refuse-delete']);
  });

  it('a real run needs --confirm-real-model: without it nothing runs (exit 2); --list only prints the plan', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await main([])).toBe(2);
      expect(err.mock.calls.join('\n')).toContain('--confirm-real-model');
      expect(await main(['--list'])).toBe(0);
      expect(log.mock.calls.join('\n')).toContain('total expected');
    } finally {
      log.mockRestore();
      err.mockRestore();
    }
  });

  it('every case file is well formed and says which later slice extends it', () => {
    const cases = loadCases();
    // Each of the runbook's two runs fits R8's 150: the default switches, then the switch cases with
    // every switch on (`--all-on --cases k,r,g,h,t`).
    const sum = (list: typeof cases) => list.reduce((n, c) => n + c.expected_calls, 0);
    // Calibration slice 1: the q cases are a run of their own (`--cases q`), so the default run leaves them out.
    const calibration = selectCases(cases, ['q']);
    expect(calibration.length).toBeGreaterThanOrEqual(20);
    expect(sum(calibration)).toBeLessThanOrEqual(150);
    expect(sum(cases.filter((c) => (c.requires ?? []).length === 0 && !calibration.includes(c)))).toBeLessThanOrEqual(150);
    expect(sum(selectCases(cases, ['k', 'r', 'g', 'h', 't']).filter((c) => !(c.unless_on ?? []).length))).toBeLessThanOrEqual(150);
    for (const c of cases) {
      expect(c.extended_by.length, c.id).toBeGreaterThan(10);
      // Invented data only: no real company mail domain in any case.
      expect(JSON.stringify(c), c.id).not.toMatch(/interviewkickstart|dexity\.com/i);
    }
  });
});

describe('isolation: the server never loads the local driver or the evaluation', () => {
  const apiRoot = fileURLToPath(new URL('../../../../', import.meta.url));

  function filesUnder(dir: string): string[] {
    const found: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) found.push(...filesUnder(full));
      else if (/\.(ts|mts|js|mjs)$/.test(entry.name)) found.push(full);
    }
    return found;
  }

  /** Every module specifier a file imports: static, re-export, side-effect and literal dynamic imports. */
  function specifiers(text: string): string[] {
    const out: string[] = [];
    const re = /\b(?:import|export)\s[^'";]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s+['"]([^'"]+)['"]/g;
    for (const m of text.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3]);
    return out;
  }

  it('no runtime module under src imports local-cli-driver or scripts/hiku-eval', () => {
    const offenders: string[] = [];
    for (const file of filesUnder(path.join(apiRoot, 'src'))) {
      const rel = path.relative(apiRoot, file).split(path.sep).join('/');
      // Calibration slice 2: the local continuous-run driver is the other dev-only module (it builds on this one).
      if (rel.includes('/__tests__/') || rel.endsWith('.test.ts') || rel === 'src/lib/hiku/local-cli-driver.ts' || rel === 'src/lib/hiku/local-cli-turn-driver.ts') continue;
      if (specifiers(readFileSync(file, 'utf8')).some((s) => /local-cli-(?:turn-)?driver|hiku-eval/.test(s))) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
    expect(specifiers("import { x } from './a.js';\nexport * from \"./b.js\";\nawait import('./local-cli-driver.js');\nimport './c.js';")).toEqual(['./a.js', './b.js', './local-cli-driver.js', './c.js']);
  });

  it('app.ts, index.ts and the Hiku runtime never mention it; no other script imports it', () => {
    for (const rel of ['src/app.ts', 'src/index.ts', 'src/lib/hiku/runtime.ts']) {
      const file = path.join(apiRoot, rel);
      expect(existsSync(file), rel).toBe(true);
      expect(readFileSync(file, 'utf8'), rel).not.toMatch(/local-cli-(?:turn-)?driver|LocalCli(?:Turn)?Driver|hiku-eval/);
    }
    const scripts = filesUnder(path.join(apiRoot, 'scripts')).filter((f) => !f.split(path.sep).includes('hiku-eval'));
    for (const file of scripts) expect(specifiers(readFileSync(file, 'utf8')).filter((s) => /local-cli-(?:turn-)?driver|hiku-eval/.test(s)), file).toEqual([]);
  });

  it('the API build config leaves the evaluation and the dev driver out of the image (typecheck still covers them)', () => {
    const build = JSON.parse(readFileSync(path.join(apiRoot, 'tsconfig.build.json'), 'utf8')) as { exclude: string[] };
    expect(build.exclude).toEqual(expect.arrayContaining(['scripts/hiku-eval/**', 'src/lib/hiku/local-cli-driver.ts', 'src/lib/hiku/local-cli-turn-driver.ts']));
    const check = JSON.parse(readFileSync(path.join(apiRoot, 'tsconfig.json'), 'utf8')) as { include: string[]; exclude?: string[] };
    expect(check.include).toEqual(expect.arrayContaining(['src', 'scripts']));
    expect(check.exclude ?? []).toEqual([]);
  });
});

describe('M1: the evaluation registers production\'s tool set', () => {
  for (const [label, on] of [['all switches off', false], ['all switches on', true]] as const) {
    it(`the eval system prompt plus catalogue equals the runtime's (${label})`, async () => {
      const env: Record<string, string> = { HIKU_ENABLED: 'true', HIKU_PILOT_USER_IDS: '*' };
      if (on) for (const c of EVAL_SWITCHABLE) env[HIKU_CAPABILITY_SWITCHES[c].name] = 'true';
      const mem = new MemoryHikuStore();
      const rt = createHikuRuntime({ env, makeStore: () => mem, makeChatStore: () => new MemoryHikuChatStore(mem), machineId: 'eval-sha' });
      try {
        expect(rt).not.toBeNull();
        expect(switchesOn(rt!.config)).toEqual(switchesOn(evalConfig({ on: on ? EVAL_SWITCHABLE : [] })));
        const ev = evalSystemPrompt();
        expect(ev.sha).toBe(rt!.systemPrompt.sha);
        for (const name of ['calc.compute (read)', 'agents.create_draft (draft)', 'report.job_week', 'ashby.enable_mapping']) expect(ev.text).toContain(name);
      } finally {
        await rt?.stop();
      }
    });
  }

  it('a registered draft tool is listed as disabled until --writes on; the run still uses the enabled set', async () => {
    const draft = fakeTools(newToolState()).find((t) => t.name === 'test.save_draft')!;
    const off = await runEval({ dryRun: true, outRoot: out, runId: 'writes-off', cases: ['a'], extraTools: [draft], log: quiet });
    expect(off.results[0].trace.enabledTools).toContainEqual({ name: 'test.save_draft', class: 'draft', enabled: false });
    expect(off.results[0].trace.enabledTools).toContainEqual({ name: 'calc.compute', class: 'read', enabled: true });
    const on = await runEval({ dryRun: true, outRoot: out, runId: 'writes-on', cases: ['a'], extraTools: [draft], writes: true, log: quiet });
    expect(on.results[0].trace.enabledTools).toContainEqual({ name: 'test.save_draft', class: 'draft', enabled: true });
    expect(evalConfig({ writes: true }).capabilities.writes).toBe(true);
    expect(evalConfig().capabilities.writes).toBe(false);
    expect(parseArgs(['--writes', 'on']).writes).toBe(true);
    expect(() => parseArgs(['--writes', 'maybe'])).toThrow();
  });
});
