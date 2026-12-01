/**
 * M036 fresh-inference simulator scorer (test-only tool). The provider is an
 * injected transport here: these tests prove plumbing, policy pairing, caps,
 * privacy and write boundaries, never model quality.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  aggregateView, cappedTransport, envFileValue, istStampToIso, loadSimulatedCases, mandatoryAnswered,
  productionScoringSettings, runFreshCli, simulationSwitchOn,
} from '../../scripts/m036-score-fresh.js';

const forbidden = vi.hoisted(() => ({ database: vi.fn() }));
vi.mock('../lib/supabase.js', () => {
  forbidden.database();
  throw new Error('fresh_scorer_must_not_construct_db_client');
});

const FLY_TOML = fileURLToPath(new URL('../../fly.toml', import.meta.url));
const SECRET = 'sk-synthetic-fresh-adapter-key-never-printed';
const CONSENT_LINE = 'This call is recorded so the hiring team can review it. Is it okay to continue?';
const SOURCE_ID = '00ace925-0000-4000-8000-000000000000';

const metric = (id: string, key: string) => ({
  id, libraryMetricId: `${id}-lib`, key, name: key, instruction: `Assess ${key} from direct evidence.`,
  rubric: { 1: 'Poor.', 2: 'Weak.', 3: 'Good.', 4: 'Strong.' }, weightBps: 5000, displayOrder: key === 'comp' ? 0 : 1,
});

/**
 * Shapes from the real evidence (rig 00ace925 new arm, sim ON ebe5f4b9):
 * the answer split by the turn detector is persisted per item in time order,
 * with the second half after an interrupted next-question line, while the
 * boundary ledger records the owning question as not answered.
 */
function simulatedCase(arm: 'off' | 'on') {
  const split = arm === 'on';
  const turns = [
    { speaker: 'bot', text: 'Hi, this is Christy from Interview Kickstart. Am I speaking with the person who applied?', gate: true },
    { speaker: 'candidate', text: 'Yes.', gate: true },
    { speaker: 'bot', text: CONSENT_LINE, gate: true },
    { speaker: 'candidate', text: 'Yes, that is fine. Please continue.', gate: true },
    { speaker: 'bot', text: 'What annual CTC are you expecting for this role?', gate: false },
    ...(split ? [
      { speaker: 'candidate', text: 'Hmm, between.', gate: false },
      { speaker: 'bot', text: "[interrupted question] Got it. What's your notice period?", gate: false },
      { speaker: 'candidate', text: '8.5 to 10 LPA.', gate: false },
    ] : [{ speaker: 'candidate', text: 'Hmm, between 8.5 to 10 LPA.', gate: false }]),
    { speaker: 'bot', text: "Thanks for putting a range on it. What's your notice period?", gate: false },
    { speaker: 'candidate', text: 'One month.', gate: false },
  ].map((turn, i) => ({ i, ...turn }));
  return {
    session_id: `${SOURCE_ID}-${arm}-17`, origin: 'simulated', arm, seed: 17, source_id: SOURCE_ID,
    plan: { question_count: 2, questions: [
      { key: 'q7', text: 'What is your expected annual CTC?', mandatory: true },
      { key: 'q8', text: 'What is your notice period?', mandatory: true }] },
    turns,
    // turn_count = len(p_turns) (0086): the ON split rides q8 as a carried third turn.
    progress: [
      { question_key: 'q7', question_index: 0, source_event_id: 'q:q7', turn_count: 2,
        disposition: split ? 'asked_unanswered' : 'asked_answered' },
      { question_key: 'q8', question_index: 1, source_event_id: 'q:q8', turn_count: split ? 3 : 2,
        disposition: 'asked_answered' }],
    role_title: 'Sales Program Advisor',
    scoring_context: { source_id: SOURCE_ID, call_timestamp_ist: '2026-11-05 16:26' },
  };
}

async function layout(cases: unknown[] = [simulatedCase('off'), simulatedCase('on')]) {
  const base = path.resolve('tmp');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'm036-fresh-'));
  temporary.push(root);
  const casesDir = path.join(root, 'out', 'evaluation', 'scoring-cases');
  const sourceDir = path.join(root, 'calls');
  await mkdir(casesDir, { recursive: true });
  await mkdir(sourceDir);
  for (const item of cases as { session_id: string }[]) {
    await writeFile(path.join(casesDir, `${item.session_id}.json`), JSON.stringify(item));
  }
  await writeFile(path.join(sourceDir, `${SOURCE_ID}.json`), JSON.stringify({
    assessment: { metric_results: [{ configMetricId: 'm-comp', metric: metric('m-comp', 'comp') },
      { configMetricId: 'm-notice', metric: metric('m-notice', 'notice') }] } }));
  const envFile = path.join(root, 'sim.env');
  await writeFile(envFile, `# synthetic\nSARVAM_API_KEY=other\nDEEPSEEK_API_KEY="${SECRET}"\n`);
  return { root, casesDir, sourceDir, envFile };
}

type Seen = { url: string; body: { model: string; reasoning_effort?: string; messages: { content: string }[] };
  auth: string };

/** A canned OpenAI-compatible chat completion; records every request. */
function fakeProvider(seen: Seen[]) {
  return async (req: { url: string; init: RequestInit }) => {
    const body = JSON.parse(String(req.init.body));
    seen.push({ url: req.url, body, auth: String((req.init.headers as Record<string, string>).authorization) });
    const prompt: string = body.messages.at(-1).content;
    const content = prompt.includes('resume_conflicts')
      ? JSON.stringify({ role_fit: null, resume_conflicts: [] })
      : JSON.stringify({ results: [
        { configMetricId: 'm-comp', score: 3, evidenceStatus: 'scored', rationale: 'Range stated.', evidenceRefs: ['8.5 to 10 LPA'] },
        { configMetricId: 'm-notice', score: 3, evidenceStatus: 'scored', rationale: 'One month.', evidenceRefs: ['One month.'] }] });
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) };
  };
}

const temporary: string[] = [];
const savedEnv = { ...process.env };
afterEach(async () => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  expect(forbidden.database).not.toHaveBeenCalled();
  for (const directory of temporary.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe('M036 fresh-inference simulator scorer', () => {
  it('refuses to run without the simulation test switch, before reading anything', async () => {
    delete process.env.PHONE_M036_SIMULATION;
    const output: unknown[] = [];
    const transport = vi.fn();
    expect(await runFreshCli(['--fresh-inference', '--env-file', 'x', '--source-dir', 'y', 'z'],
      (r) => output.push(r), { transport })).toBe(1);
    process.env.PHONE_M036_SIMULATION = ' OFF ';
    expect(await runFreshCli([], (r) => output.push(r), { transport })).toBe(1);
    expect(output).toEqual([{ error: 'simulation_switch_off', switch: 'PHONE_M036_SIMULATION' },
      { error: 'simulation_switch_off', switch: 'PHONE_M036_SIMULATION' }]);
    expect(transport).not.toHaveBeenCalled();
    expect(simulationSwitchOn({ PHONE_M036_SIMULATION: ' On ' })).toBe(true);
  });

  it('reads the production scoring model, effort and endpoint from app/api/fly.toml [env]', async () => {
    const settings = productionScoringSettings(await readFile(FLY_TOML, 'utf8'));
    expect(settings).toEqual({
      DEEPSEEK_SCORING_MODEL: 'deepseek-v4-pro', DEEPSEEK_REASONING_EFFORT: 'high',
      DEEPSEEK_BASE_URL: 'https://api.deepseek.com/v1/chat/completions',
      DEEPSEEK_TIMEOUT_MS: '120000', DEEPSEEK_MAX_OUTPUT_BYTES: '5242880',
    });
    expect(() => productionScoringSettings('[env]\n  DEEPSEEK_MODEL = "x"\n')).toThrow('production_setting_missing');
    // A key outside [env] is not a production env value.
    expect(() => productionScoringSettings('[build]\n  DEEPSEEK_SCORING_MODEL = "x"\n')).toThrow();
  });

  it('parses only the named key from an env file and maps IST stamps', () => {
    expect(envFileValue('A=1\nexport DEEPSEEK_API_KEY=\'k\'\n', 'DEEPSEEK_API_KEY')).toBe('k');
    expect(envFileValue('#DEEPSEEK_API_KEY=x\nDEEPSEEK_API_KEY=\n', 'DEEPSEEK_API_KEY')).toBeNull();
    expect(istStampToIso('2026-11-05 16:26')).toBe('2026-11-05T16:26:00+05:30');
    expect(istStampToIso('2026-11-05T16:26')).toBeUndefined();
  });

  it('scores OFF and ON transcripts with the flag off and on through the production runner', async () => {
    const { casesDir, sourceDir, envFile, root } = await layout();
    process.env.PHONE_M036_SIMULATION = 'on';
    const seen: Seen[] = [];
    const output: unknown[] = [];
    const code = await runFreshCli(['--fresh-inference', '--env-file', envFile, '--source-dir', sourceDir, casesDir],
      (r) => output.push(r), { transport: fakeProvider(seen) });
    expect(code).toBe(0);
    // 2 cases x 2 policies x (scorecard + integrity) = 8 requests, sequential.
    expect(seen).toHaveLength(8);
    for (const request of seen) {
      expect(request.url).toBe('https://api.deepseek.com/v1/chat/completions');
      expect(request.body.model).toBe('deepseek-v4-pro');
      expect(request.body.reasoning_effort).toBe('high');
      expect(request.auth).toBe(`Bearer ${SECRET}`);
      // Production scores is_gate = false turns only: the consent exchange is never model input.
      expect(request.body.messages.at(-1)!.content).not.toContain(CONSENT_LINE);
    }
    const prompts = seen.map((r) => r.body.messages.at(-1)!.content);
    const scorecardPrompts = prompts.filter((p) => !p.includes('resume_conflicts'));
    // baseline (flag off) then stt-aware (flag on), per case.
    expect(scorecardPrompts.map((p) => p.includes('PHONE EVIDENCE POLICY v2'))).toEqual([false, true, false, true]);
    // The ON transcript keeps the carried half in time order, right after the
    // fragment it continues and before the answered next question.
    const onPrompt = scorecardPrompts[3];
    const order = ['Hmm, between.', "[interrupted question] Got it. What's your notice period?", '8.5 to 10 LPA.',
      'Thanks for putting a range on it.', 'One month.'].map((text) => onPrompt.indexOf(text));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The flag-on prompt carries the ledger as provenance (q7 recorded unanswered).
    expect(onPrompt).toContain('"questionKey":"q7","questionIndex":0,"disposition":"asked_unanswered"');

    const view = output[0] as ReturnType<typeof aggregateView>;
    expect(view).toMatchObject({ mode: 'fresh-inference', adapterKind: 'production-model', modelQualityVerified: false,
      model: 'deepseek-v4-pro', reasoningEffort: 'high', files: 2, scored: 2, failed: 0, unavailable: 0,
      requests: 8, refusedRequests: 0, maxRequests: 60, resultsFile: 'evaluation/scorer-fresh.json' });
    expect(view.perCase.map((row) => [row.arm, row.mandatory])).toEqual([
      ['off', { measured: true, answered: ['q7', 'q8'], notAnswered: [], unmeasured: [] }],
      ['on', { measured: true, answered: ['q8'], notAnswered: ['q7'], unmeasured: [] }]]);
    // The same rule with PHONE_SCORE_CARRIED_ANSWERS on (the production
    // carriedAnswerOwners): q7's carried continuation counts for q7.
    expect(view.perCase.map((row) => [row.arm, row.mandatoryCarriedCredit])).toEqual([
      ['off', { measured: true, answered: ['q7', 'q8'], notAnswered: [], unmeasured: [] }],
      ['on', { measured: true, answered: ['q7', 'q8'], notAnswered: [], unmeasured: [] }]]);
    expect(view.perCase.map((row) => row.status)).toEqual(['scored', 'scored']);
    // The role the real bot named in its gate line reaches the prompt as production's role title.
    expect(scorecardPrompts.every((p) => p.includes('Sales Program Advisor'))).toBe(true);
    expect(prompts.some((p) => p.includes('Local role snapshot'))).toBe(false);
    const stdout = JSON.stringify(output);
    for (const leak of [SECRET, SOURCE_ID, '8.5 to 10', 'Hmm, between', root]) expect(stdout).not.toContain(leak);
    expect(/^[\x20-\x7e]*$/.test(stdout)).toBe(true);
    // Full results only beside the cases folder, inside the simulator output.
    expect((await readdir(path.dirname(casesDir))).sort()).toEqual(['scorer-fresh.json', 'scoring-cases']);
    const full = await readFile(path.join(path.dirname(casesDir), 'scorer-fresh.json'), 'utf8');
    expect(full).not.toContain(SECRET);
    expect(JSON.parse(full).perCase[1].sttAware.metrics.comp).toEqual({ score: 3, evidenceStatus: 'scored' });
  });

  it('enforces the request cap and reports the refused case by code only', async () => {
    const { casesDir, sourceDir, envFile } = await layout();
    process.env.PHONE_M036_SIMULATION = 'on';
    const seen: Seen[] = [];
    const output: unknown[] = [];
    const code = await runFreshCli(['--fresh-inference', '--env-file', envFile, '--source-dir', sourceDir,
      '--max-requests', '3', casesDir], (r) => output.push(r), { transport: fakeProvider(seen) });
    expect(code).toBe(2);
    expect(seen).toHaveLength(3);
    const view = output[0] as ReturnType<typeof aggregateView>;
    expect(view.requests).toBe(3);
    expect(view.refusedRequests).toBeGreaterThan(0);
    expect(view.failed).toBeGreaterThan(0);
  });

  it('exits 2 and marks the case partial when only its integrity request was refused', async () => {
    // Review of lane E, finding 3 (probe A): 1 case, cap 3. The 4th request
    // (flag-on integrity) is refused; integrity fails soft, so the scorecard
    // still returns, but the run is not "every case scored".
    const { casesDir, sourceDir, envFile } = await layout([simulatedCase('on')]);
    process.env.PHONE_M036_SIMULATION = 'on';
    const seen: Seen[] = [];
    const output: unknown[] = [];
    const code = await runFreshCli(['--fresh-inference', '--env-file', envFile, '--source-dir', sourceDir,
      '--max-requests', '3', casesDir], (r) => output.push(r), { transport: fakeProvider(seen) });
    const view = output[0] as ReturnType<typeof aggregateView>;
    expect(seen).toHaveLength(3);
    expect([view.scored, view.partial, view.failed, view.refusedRequests]).toEqual([0, 1, 0, 1]);
    expect(view.perCase[0]).toMatchObject({ status: 'partial', refusedRequests: 1 });
    expect(code).toBe(2);
  });

  it('exits 2 when any case is unavailable, even if the others scored', async () => {
    // Probe B: two cases, one whose source has no scorecard snapshot.
    const { casesDir, sourceDir, envFile } = await layout([simulatedCase('on'),
      { ...simulatedCase('off'), source_id: 'ffffffff-0000-4000-8000-000000000000' }]);
    process.env.PHONE_M036_SIMULATION = 'on';
    const output: unknown[] = [];
    const code = await runFreshCli(['--fresh-inference', '--env-file', envFile, '--source-dir', sourceDir, casesDir],
      (r) => output.push(r), { transport: fakeProvider([]) });
    const view = output[0] as ReturnType<typeof aggregateView>;
    expect([view.files, view.scored, view.unavailable, view.failed]).toEqual([2, 1, 1, 0]);
    expect(code).toBe(2);
  });

  it('scores two cases at a time with --concurrency 2, in case order, within the same cap', async () => {
    const { casesDir, sourceDir, envFile } = await layout();
    process.env.PHONE_M036_SIMULATION = 'on';
    let inFlight = 0;
    let peak = 0;
    const seen: Seen[] = [];
    const inner = fakeProvider(seen);
    const transport = async (req: { url: string; init: RequestInit }) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      try { return await inner(req); } finally { inFlight -= 1; }
    };
    const output: unknown[] = [];
    const code = await runFreshCli(['--fresh-inference', '--env-file', envFile, '--source-dir', sourceDir,
      '--concurrency', '2', casesDir], (r) => output.push(r), { transport });
    expect(code).toBe(0);
    expect(peak).toBe(2);
    const view = output[0] as ReturnType<typeof aggregateView>;
    expect(view.perCase.map((row) => [row.caseIndex, row.arm])).toEqual([[0, 'off'], [1, 'on']]);
    expect(view.requests).toBe(8);
    for (const bad of ['3', '0', 'x']) {
      expect(await runFreshCli(['--fresh-inference', '--env-file', envFile, '--source-dir', sourceDir,
        '--concurrency', bad, casesDir], () => undefined, { transport })).toBe(1);
    }
  });

  it('refuses a cases folder outside <out>/evaluation/scoring-cases and bad arguments', async () => {
    const { root, sourceDir, envFile } = await layout();
    process.env.PHONE_M036_SIMULATION = 'on';
    const output: unknown[] = [];
    const transport = vi.fn();
    expect(await runFreshCli(['--fresh-inference', '--env-file', envFile, '--source-dir', sourceDir, root],
      (r) => output.push(r), { transport })).toBe(1);
    expect(await runFreshCli(['--fresh-inference', '--max-requests', '9999', root], (r) => output.push(r),
      { transport })).toBe(1);
    expect(output[0]).toEqual({ error: 'fresh_cases_dir_refused' });
    expect((output[1] as { error: string }).error).toBe('fresh_usage');
    expect(transport).not.toHaveBeenCalled();
  });

  it('fails closed without a key and counts a case with no scorecard snapshot unavailable', async () => {
    const { casesDir, sourceDir, root } = await layout([simulatedCase('on'),
      { ...simulatedCase('off'), source_id: 'ffffffff-0000-4000-8000-000000000000' }]);
    process.env.PHONE_M036_SIMULATION = 'on';
    const emptyEnv = path.join(root, 'empty.env');
    await writeFile(emptyEnv, 'SARVAM_API_KEY=x\n');
    const output: unknown[] = [];
    expect(await runFreshCli(['--fresh-inference', '--env-file', emptyEnv, '--source-dir', sourceDir, casesDir],
      (r) => output.push(r), { transport: vi.fn() })).toBe(1);
    expect(output[0]).toEqual({ error: 'fresh_api_key_missing' });
    const loaded = await loadSimulatedCases(casesDir, sourceDir);
    expect([loaded.files, loaded.cases.length, loaded.unavailable]).toEqual([2, 1, 1]);
    expect(loaded.meta[0]).toMatchObject({ arm: 'on', mandatoryKeys: ['q7', 'q8'], gateTurnsExcluded: 4 });
  });

  it('counts mandatory answers by the production rule and reports NULL dispositions unmeasured', () => {
    const meta = { file: 'f', sourceId: SOURCE_ID, arm: 'on', mandatoryKeys: ['q1', 'q7'], gateTurnsExcluded: 0,
      unclassifiedTurnsExcluded: 0, progress: [{ questionKey: 'q1', questionIndex: 0, disposition: null },
        { questionKey: 'q7', questionIndex: 1, disposition: 'volunteered_with_evidence' }] };
    expect(mandatoryAnswered(meta, ['asked_answered', 'volunteered_with_evidence']))
      .toEqual({ measured: false, answered: ['q7'], notAnswered: [], unmeasured: ['q1'] });
    expect(mandatoryAnswered({ ...meta, progress: null }, ['asked_answered']))
      .toEqual({ measured: false, answered: [], notAnswered: [], unmeasured: ['q1', 'q7'] });
    const capped = cappedTransport(1, 'https://e', vi.fn(async () => ({ ok: true, status: 200, text: async () => '' })));
    return expect(capped.transport({ url: 'https://other', init: {} })).rejects.toThrow('endpoint_refused');
  });

  it('has no transitive database, service, route or ATS import (static or dynamic)', async () => {
    const seen = new Set<string>();
    async function visit(filename: string): Promise<void> {
      if (seen.has(filename)) return;
      seen.add(filename);
      expect(filename.replace(/\\/g, '/')).not.toMatch(/\/(?:services|routes)\/|\/supabase\.ts$|\/ats(?:\/|\.)|\/integrations\/ashby\//);
      const source = await readFile(filename, 'utf8');
      const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
      const specifiers: string[] = [];
      const walk = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) {
          specifiers.push(node.moduleSpecifier.text);
        } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)) {
          // `export ... from` re-exports load the module too (review finding 8).
          specifiers.push(node.moduleSpecifier.text);
        } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
          specifiers.push(node.arguments[0].text);
        }
        ts.forEachChild(node, walk);
      };
      walk(ast);
      for (const specifier of specifiers) {
        expect(specifier).not.toContain('@supabase/');
        if (specifier.startsWith('.')) await visit(path.resolve(path.dirname(filename), specifier.replace(/\.js$/, '.ts')));
      }
    }
    await visit(fileURLToPath(new URL('../../scripts/m036-score-fresh.ts', import.meta.url)));
    expect([...seen].some((file) => file.replace(/\\/g, '/').endsWith('/lib/deepseek.ts'))).toBe(true);
  });
});
