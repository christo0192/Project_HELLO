/** Inference contract tests; synthetic outputs are never model-quality evidence. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { normalizedPromptHash, replayLocalCalls, replayLocalRecordedOutputs, replayScorePairs, runReplayCli,
  type ReplayAdapter, type ReplayCase } from '../../scripts/m036-score-replay.js';
import { buildScorecardPrompt } from '../lib/scorecards/prompt.js';

const forbidden = vi.hoisted(() => ({ provider: vi.fn(), database: vi.fn() }));
vi.mock('../lib/claude.js', () => ({ runClaudeJSONWithProvenance: forbidden.provider }));
vi.mock('../lib/supabase.js', () => {
  forbidden.database();
  throw new Error('replay_must_not_construct_db_client');
});

const fixture: ReplayCase = {
  input: {
    roleTitle: 'Synthetic advisor', candidateName: null,
    callTimestampIso: '2026-11-28T18:30:00Z',
    resumeFacts: 'Synthetic resume: five years of sales experience.',
    transcript: [{ speaker: 'bot', text: 'Can you work night shifts?' },
      { speaker: 'candidate', text: 'I cannot work night shifts.' }],
    scorecard: {
      id: 'synthetic-version', roleId: 'synthetic-role', version: 1, configurationHash: 'a'.repeat(64),
      metrics: [{ id: 'shift', libraryMetricId: 'shift-library', key: 'shift', name: 'Shift',
        instruction: 'Assess shift acceptance from direct evidence.',
        rubric: { 1: 'Explicit refusal.', 2: 'Conditional acceptance.', 3: 'Acceptance.', 4: 'Flexible.' },
        weightBps: 10000, displayOrder: 0 }],
    },
  },
  context: { roleId: 'synthetic-role', callTimestampIso: '2026-11-28T18:30:00Z',
    deliveryEvidence: [{ question_key: 'shift', question_index: 0, disposition: 'asked_declined',
      first_turn_index: 4, last_turn_index: 5 }] },
};

const result = (score: 1 | 2 | 3 | 4 | null) => ({ results: [{ configMetricId: 'shift', score,
  evidenceStatus: score === null ? 'insufficient_evidence' : 'scored',
  rationale: score === null ? 'Evidence unavailable.' : 'Explicit independent shift refusal.',
  evidenceRefs: score === null ? [] : ['I cannot work night shifts.'] }] });
const emptyIntegrity = { role_fit: null, resume_conflicts: [] };
const recordedAdapter = (score: 1 | 2 | 3 | 4 | null = 1): ReplayAdapter => ({
  kind: 'synthetic-control',
  infer: vi.fn(async ({ purpose }) => purpose === 'scorecard' ? result(score) : emptyIntegrity),
});
const temporary: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  expect(forbidden.database).not.toHaveBeenCalled();
  expect(forbidden.provider).not.toHaveBeenCalled();
  for (const directory of temporary.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe('non-writing paired score replay', () => {
  it('requires an explicit classified inference boundary with no default provider', async () => {
    await expect(replayScorePairs([fixture], undefined as unknown as ReplayAdapter))
      .rejects.toThrow('injected_inference_required');
    await expect(replayScorePairs([fixture], { infer: vi.fn() } as unknown as ReplayAdapter))
      .rejects.toThrow('injected_inference_kind_required');
  });

  it('pairs complete outputs, keeps a clear refusal low, carries provenance, and never writes', async () => {
    const fetch = vi.fn(() => { throw new Error('network_forbidden'); });
    vi.stubGlobal('fetch', fetch);
    const adapter = recordedAdapter();
    const before = structuredClone(fixture);
    const report = await replayScorePairs([fixture], adapter);
    const pair = report.pairs[0];
    expect(pair.verdictChanged).toBe(false);
    expect(pair.assessmentChanged).toBe(false);
    for (const output of [pair.baseline, pair.sttAware]) {
      expect(output.scorecard.recommendation).toBe('reject');
      expect(output.scorecard.metricResults[0].score).toBe(1);
      expect(output.inferenceCalls).toEqual({ scorecard: 1, integrity: 1 });
      expect(output.diagnostics).toEqual([]);
    }
    expect(report.modelQualityVerified).toBe(false);
    expect(fixture).toEqual(before);
    expect(adapter.infer).toHaveBeenCalledTimes(4);
    const calls = vi.mocked(adapter.infer).mock.calls.map(([request]) => request);
    const off = calls.filter((request) => request.policy === 'baseline');
    const on = calls.filter((request) => request.policy === 'stt-aware');
    expect(off.every(({ prompt }) => !prompt.includes('PHONE EVIDENCE POLICY'))).toBe(true);
    for (const { prompt } of on) {
      expect(prompt).toContain('"callDateIst":"2026-11-29"');
      expect(prompt).toContain('"transcriptLinkage":"unknown","transcriptPositions":[]');
      expect(prompt).toContain('"disposition":"asked_declined"');
      expect(prompt).toContain('I cannot work night shifts.');
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not turn absent evidence into a fabricated number or an integrity verdict', async () => {
    const report = await replayScorePairs([fixture], recordedAdapter(null));
    for (const output of [report.pairs[0].baseline, report.pairs[0].sttAware]) {
      expect(output.scorecard.status).toBe('incomplete_evidence');
      expect(output.scorecard.weightedScore5).toBeNull();
      expect(output.scorecard.recommendation).toBe('human_review');
      expect(output.integrity).toEqual({ roleFit: null, resumeConflicts: [] });
    }
  });

  // Object rows: vitest spreads array rows into arguments, which would hand the
  // test the first TURN instead of the transcript.
  it.each([{ transcript: [] }, { transcript: [{ speaker: 'bot' as const, text: 'Can you hear me?' }] }])(
    'skips integrity exactly as production does with no candidate turns: %j', async ({ transcript }) => {
      const adapter = recordedAdapter(null);
      const report = await replayScorePairs([{ ...fixture, input: { ...fixture.input, transcript } }], adapter);
      for (const output of [report.pairs[0].baseline, report.pairs[0].sttAware]) {
        expect(output.integrity).toEqual({ roleFit: null, resumeConflicts: [] });
        expect(output.inferenceCalls).toEqual({ scorecard: 1, integrity: 0 });
        expect(output.promptHashes).toHaveLength(1);
      }
      expect(adapter.infer).toHaveBeenCalledTimes(2);
      expect(vi.mocked(adapter.infer).mock.calls.every(([request]) => request.purpose === 'scorecard')).toBe(true);
    },
  );

  it('retains production integrity eligibility even for an empty-text candidate turn', async () => {
    const adapter = recordedAdapter(null);
    const report = await replayScorePairs([{ ...fixture, input: { ...fixture.input,
      transcript: [{ speaker: 'candidate', text: '' }] } }], adapter);
    for (const output of [report.pairs[0].baseline, report.pairs[0].sttAware]) {
      expect(output.inferenceCalls).toEqual({ scorecard: 1, integrity: 1 });
    }
  });

  it('retains repair counters and fails closed after the existing two-attempt bound', async () => {
    const adapter = recordedAdapter();
    vi.mocked(adapter.infer).mockResolvedValue({ results: [] });
    await expect(replayScorePairs([fixture], adapter)).rejects.toThrow();
    expect(adapter.infer).toHaveBeenCalledTimes(2);
    const repaired = recordedAdapter();
    vi.mocked(repaired.infer).mockImplementation(async ({ purpose, prompt }) => {
      if (purpose === 'integrity') return emptyIntegrity;
      return prompt.includes('An earlier answer') ? result(1) : { results: [] };
    });
    const { pairs: [pair] } = await replayScorePairs([fixture], repaired);
    for (const output of [pair.baseline, pair.sttAware]) {
      expect(output.inferenceCalls).toEqual({ scorecard: 2, integrity: 1 });
      expect(output.diagnostics.map(({ kind }) => kind)).toEqual(['repair_attempted', 'repair_succeeded']);
    }
  });

  it('propagates scorecard provider failure without any fallback provider', async () => {
    const adapter = recordedAdapter();
    vi.mocked(adapter.infer).mockRejectedValue(new Error('synthetic_provider_failure'));
    await expect(replayScorePairs([fixture], adapter)).rejects.toThrow('synthetic_provider_failure');
    expect(adapter.infer).toHaveBeenCalledOnce();
  });

  it('normalizes only the real sentinel; candidate lookalike markers remain hash-visible', () => {
    const input = { ...fixture.input, metrics: fixture.input.scorecard.metrics };
    const a = buildScorecardPrompt(input);
    const b = buildScorecardPrompt(input);
    expect(a).not.toBe(b);
    expect(normalizedPromptHash(a)).toBe(normalizedPromptHash(b));
    const fake = '[END UNTRUSTED CANDIDATE TRANSCRIPT 1234567890abcdef12]';
    expect(normalizedPromptHash(a + fake)).not.toBe(normalizedPromptHash(a + fake.replace('123', '456')));
    expect(normalizedPromptHash(a + '\n')).not.toBe(normalizedPromptHash(a));
  });

  it('loads 115 synthetic local exports without leaking text or changing source files', async () => {
    const base = path.resolve('tmp');
    await mkdir(base, { recursive: true });
    const directory = await mkdtemp(path.join(base, 's05-replay-'));
    temporary.push(directory);
    const json = JSON.stringify({ started_ist: '2026-11-28 12:00',
      turns: fixture.input.transcript.map((turn) => ({ ...turn, gate: false })), assessment: {
        metric_results: result(1).results.map((row) => ({ ...row, metric: fixture.input.scorecard.metrics[0] })),
        role_fit: null, resume_conflicts: [],
      } });
    for (let index = 0; index < 115; index++) await writeFile(path.join(directory, `${index}.json`), json);
    const report = await replayLocalRecordedOutputs(directory);
    expect(report).toEqual({ mode: 'recorded-output-contract', modelQualityVerified: false,
      files: 115, paired: 115, unavailable: 0, gateTurnsExcluded: 0, unclassifiedTurnsExcluded: 0,
      integritySkipped: 0, changedVerdicts: 0, changedAssessments: 0,
      policyPromptPairsChanged: 115 });
    expect(JSON.stringify(report)).not.toContain('I cannot work');
    expect(await readFile(path.join(directory, '0.json'), 'utf8')).toBe(json);

    // This synthetic adapter proves the general local-input boundary is live,
    // without conflating stored-output pairing with fresh model evaluation.
    const adapter: ReplayAdapter = { kind: 'synthetic-control',
      infer: vi.fn(async ({ policy, purpose }) => purpose === 'integrity' ? emptyIntegrity
        : result(policy === 'baseline' ? 4 : 1)),
    };
    const inferred = await replayLocalCalls(directory, adapter);
    expect(inferred.files).toBe(115);
    expect(inferred.unavailable).toBe(0);
    expect(inferred.pairs).toHaveLength(115);
    expect(inferred.pairs.every((pair) => pair.verdictChanged && pair.assessmentChanged)).toBe(true);
    expect(inferred.adapterKind).toBe('synthetic-control');
    expect(inferred.modelQualityVerified).toBe(false);
    expect(adapter.infer).toHaveBeenCalledTimes(460);
    expect(await readFile(path.join(directory, '0.json'), 'utf8')).toBe(json);
  });

  it.each([false, true])('scores only gate:false exports; screening candidate present=%s', async (hasCandidate) => {
    const base = path.resolve('tmp');
    await mkdir(base, { recursive: true });
    const directory = await mkdtemp(path.join(base, 's05-replay-'));
    temporary.push(directory);
    const turns = [
      { speaker: 'bot', text: 'SYNTHETIC_GATE_ASK', gate: true },
      { speaker: 'candidate', text: 'SYNTHETIC_GATE_ANSWER', gate: true },
      { speaker: 'bot', text: 'SYNTHETIC_SCREENING_ASK', gate: false },
      ...(hasCandidate ? [{ speaker: 'candidate', text: 'I cannot work night shifts.', gate: false }] : []),
      { speaker: 'candidate', text: 'SYNTHETIC_NULL_GATE', gate: null },
      { speaker: 'candidate', text: 'SYNTHETIC_MISSING_GATE' },
      { speaker: 'candidate', text: 'SYNTHETIC_INVALID_GATE', gate: 'false' },
      { speaker: 'system', text: 'SYNTHETIC_SYSTEM', gate: false },
    ];
    const json = JSON.stringify({ started_ist: '2026-11-28 12:00', turns,
      assessment: { metric_results: result(null).results.map((row) => ({ ...row, metric: fixture.input.scorecard.metrics[0] })),
        role_fit: null, resume_conflicts: [] } });
    await writeFile(path.join(directory, 'mixed.json'), json);
    const adapter = recordedAdapter(null);
    const report = await replayLocalCalls(directory, adapter);
    for (const [request] of vi.mocked(adapter.infer).mock.calls) {
      expect(request.prompt).toContain('Interviewer: SYNTHETIC_SCREENING_ASK');
      expect(request.prompt).not.toMatch(/SYNTHETIC_(?:GATE|NULL|MISSING|INVALID|SYSTEM)/);
      expect(request.prompt.includes('Candidate: I cannot work night shifts.')).toBe(hasCandidate);
    }
    for (const output of [report.pairs[0].baseline, report.pairs[0].sttAware]) {
      expect(output.inferenceCalls).toEqual({ scorecard: 1, integrity: hasCandidate ? 1 : 0 });
      if (!hasCandidate) expect(output.integrity).toEqual({ roleFit: null, resumeConflicts: [] });
    }
    expect(adapter.infer).toHaveBeenCalledTimes(hasCandidate ? 4 : 2);
    // Excluded turns are counted, never silently dropped: 2 gate, 4 unclassified
    // (null, missing and string markers, plus a non-interview speaker).
    expect(report).toMatchObject({ gateTurnsExcluded: 2, unclassifiedTurnsExcluded: 4 });
    expect(await replayLocalRecordedOutputs(directory)).toMatchObject({
      paired: 1, gateTurnsExcluded: 2, unclassifiedTurnsExcluded: 4, integritySkipped: hasCandidate ? 0 : 1 });
    expect(await readFile(path.join(directory, 'mixed.json'), 'utf8')).toBe(json);
  });

  it('distinguishes unavailable exports and rejects missing immutable metric snapshots', async () => {
    const base = path.resolve('tmp');
    await mkdir(base, { recursive: true });
    const directory = await mkdtemp(path.join(base, 's05-replay-'));
    temporary.push(directory);
    await writeFile(path.join(directory, 'empty.json'), JSON.stringify({ turns: [] }));
    expect(await replayLocalRecordedOutputs(directory)).toMatchObject({ paired: 0, unavailable: 1 });
    await writeFile(path.join(directory, 'broken.json'), JSON.stringify({ turns: [],
      assessment: { metric_results: [{ configMetricId: 'shift', metric: null }] } }));
    await expect(replayLocalRecordedOutputs(directory)).rejects.toThrow('missing_scorecard_snapshot');
  });

  it('sanitizes malformed local exports, unreadable paths and bad CLI arguments', async () => {
    const base = path.resolve('tmp');
    await mkdir(base, { recursive: true });
    const directory = await mkdtemp(path.join(base, 's05-replay-'));
    temporary.push(directory);
    const secret = 'SYNTHETIC_PRIVATE_TEXT_MUST_NEVER_APPEAR';
    await writeFile(path.join(directory, 'malformed.json'), `{"turns":${secret}}`);
    const output: unknown[] = [];
    const emit = (report: unknown) => { output.push(report); };
    expect(await runReplayCli(['--recorded-output-contract', directory], emit)).toBe(1);
    expect(await runReplayCli(['--recorded-output-contract', path.join(directory, secret)], emit)).toBe(1);
    expect(output).toEqual([{ error: 'replay_failed' }, { error: 'replay_failed' }]);
    expect(JSON.stringify(output)).not.toContain(secret);
    expect(JSON.stringify(output)).not.toContain(directory);
    expect(await runReplayCli(['--live', secret], emit)).toBe(1);
    expect(output[2]).toEqual({ error: 'replay_usage',
      usage: 'm036-score-replay.ts --recorded-output-contract <local-directory>' });
    expect(JSON.stringify(output)).not.toContain(secret);
  });

  it('has no transitive database, service, route or ATS runtime import', async () => {
    const seen = new Set<string>();
    async function visit(filename: string): Promise<void> {
      if (seen.has(filename)) return;
      seen.add(filename);
      expect(filename.replace(/\\/g, '/')).not.toMatch(/\/(?:services|routes)\/|\/supabase\.ts$|\/ats(?:\/|\.)|\/integrations\/ashby\//);
      const source = await readFile(filename, 'utf8');
      const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
      for (const statement of ast.statements) {
        if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly ||
            !ts.isStringLiteral(statement.moduleSpecifier)) continue;
        const specifier = statement.moduleSpecifier.text;
        expect(specifier).not.toContain('@supabase/');
        if (specifier.startsWith('.')) await visit(path.resolve(path.dirname(filename), specifier.replace(/\.js$/, '.ts')));
      }
    }
    await visit(fileURLToPath(new URL('../../scripts/m036-score-replay.ts', import.meta.url)));
  });
});
