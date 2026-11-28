/**
 * Non-writing M036 evaluation boundary. No service/routes, database or ATS imports.
 * Inference is REQUIRED and injected. Recorded-output mode checks plumbing only;
 * it is never evidence of model quality or a production-model simulation.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { scoreWithScorecard, type ScoreWithScorecardInput } from '../src/lib/scorecards/scorer.js';
import { analyzeResumeIntegrity } from '../src/lib/scorecards/integrity.js';
import { appendPhoneScoringPolicy, buildPhoneScoringContext } from '../src/lib/scorecards/phone-policy.js';
import type { RoleScorecardMetric } from '../src/lib/scorecards/contracts.js';

export type ReplayPolicy = 'baseline' | 'stt-aware';
export interface ReplayCase {
  readonly input: ScoreWithScorecardInput;
  readonly context: Omit<Parameters<typeof buildPhoneScoringContext>[0], 'channel' | 'isRescore'>;
}
export interface ReplayAdapter {
  readonly kind: 'synthetic-control' | 'recorded-output-contract' | 'production-model';
  infer(request: { readonly caseIndex: number; readonly policy: ReplayPolicy;
    readonly purpose: 'scorecard' | 'integrity'; readonly prompt: string }): Promise<unknown>;
}

export function normalizedPromptHash(prompt: string): string {
  // Normalize only the server's actual random sentinel. A candidate-authored
  // lookalike fence must still affect the hash (and remain untrusted data).
  const sentinel = prompt.match(/^\[BEGIN UNTRUSTED CANDIDATE RESUME FACTS ([0-9a-f]{18})\]$/m)?.[1];
  const normalized = sentinel ? prompt.replace(new RegExp(
    `(\\[(?:BEGIN|END) UNTRUSTED CANDIDATE (?:TRANSCRIPT|RESUME FACTS) )${sentinel}\\]`, 'g',
  ), '$1SENTINEL]') : prompt;
  return createHash('sha256').update(normalized).digest('hex');
}

/** Sequential to bound memory/provider pressure; never mutates input or env. */
export async function replayScorePairs(cases: readonly ReplayCase[], adapter: ReplayAdapter) {
  if (!adapter || typeof adapter.infer !== 'function') throw new Error('injected_inference_required');
  if (!['synthetic-control', 'recorded-output-contract', 'production-model'].includes(adapter.kind)) {
    throw new Error('injected_inference_kind_required');
  }
  const pairs = [];
  for (const [caseIndex, item] of cases.entries()) {
    const outputs = [];
    for (const policy of ['baseline', 'stt-aware'] as const) {
      const context = buildPhoneScoringContext({ ...item.context, channel: 'phone', isRescore: false },
        { master: policy === 'stt-aware' ? 'on' : 'off', sttAware: 'on', datedFacts: 'on' });
      const promptHashes: string[] = [];
      const diagnostics: Array<{ kind: string; code: string }> = [];
      const inferenceCalls = { scorecard: 0, integrity: 0 };
      const scorecard = await scoreWithScorecard({
        infer: async (prompt) => {
          const rendered = appendPhoneScoringPolicy(prompt, context);
          promptHashes.push(normalizedPromptHash(rendered));
          inferenceCalls.scorecard += 1;
          return adapter.infer({ caseIndex, policy, purpose: 'scorecard', prompt: rendered });
        },
        onDiagnostic: (event) => { diagnostics.push(event); },
      }, item.input);
      // Production's predicate and empty result (services/assessment.ts): with
      // no candidate turn the supplementary integrity call is skipped entirely,
      // so the replay must not make one either (it could only fabricate flags).
      const integrity = item.input.transcript.some((turn) => turn.speaker !== 'bot')
        ? await analyzeResumeIntegrity({
            infer: async (prompt) => {
              promptHashes.push(normalizedPromptHash(prompt));
              inferenceCalls.integrity += 1;
              return adapter.infer({ caseIndex, policy, purpose: 'integrity', prompt });
            },
          }, { ...item.input, phoneScoring: context })
        : { roleFit: null, resumeConflicts: [] };
      outputs.push({ policy, scorecard, integrity, promptHashes, inferenceCalls, diagnostics });
    }
    const [baseline, sttAware] = outputs;
    pairs.push({ caseIndex, baseline, sttAware,
      verdictChanged: baseline.scorecard.recommendation !== sttAware.scorecard.recommendation,
      assessmentChanged: JSON.stringify([baseline.scorecard, baseline.integrity]) !==
        JSON.stringify([sttAware.scorecard, sttAware.integrity]) });
  }
  return { adapterKind: adapter.kind, modelQualityVerified: false as const, pairs };
}

type ExportedTurn = { speaker?: unknown; text?: unknown; gate?: unknown };

/**
 * Production scores `transcript_turns` with `is_gate = false` only (0067): the
 * pre-consent greeting/identity/consent exchange is never model input. An
 * export marks those turns `gate: true`. Reproduce the filter strictly: only a
 * boolean `false` is a screening turn. A missing, null or non-boolean marker is
 * NOT assumed to be screening evidence; it is excluded and counted so a
 * differently shaped export is visible instead of silently changing the input.
 */
export function screeningTurnsFromExport(turns: readonly ExportedTurn[]) {
  const transcript: Array<{ speaker: 'bot' | 'candidate'; text: string }> = [];
  let gateTurnsExcluded = 0;
  let unclassifiedTurnsExcluded = 0;
  for (const turn of turns) {
    if (turn?.gate === true) gateTurnsExcluded += 1;
    else if (turn?.gate !== false || (turn.speaker !== 'bot' && turn.speaker !== 'candidate') ||
      typeof turn.text !== 'string') unclassifiedTurnsExcluded += 1;
    else transcript.push({ speaker: turn.speaker, text: turn.text });
  }
  return { transcript, gateTurnsExcluded, unclassifiedTurnsExcluded };
}

/** Local authorized exports stay in memory; no database/source-of-truth fetch. */
async function loadLocalExports(directory: string) {
  const names = (await readdir(directory)).filter((name) => name.endsWith('.json')).sort();
  const cases: ReplayCase[] = [];
  const recorded: Array<{ scorecard: unknown; integrity: unknown }> = [];
  let unavailable = 0;
  let gateTurnsExcluded = 0;
  let unclassifiedTurnsExcluded = 0;
  for (const name of names) {
    const call = JSON.parse(await readFile(path.join(directory, name), 'utf8'));
    const results = call.assessment?.metric_results;
    if (!Array.isArray(results) || !results.length || !Array.isArray(call.turns)) {
      unavailable += 1;
      continue;
    }
    const metrics = results.map((row: { metric: RoleScorecardMetric }) => row.metric);
    if (metrics.some((metric: RoleScorecardMetric) => !metric?.id)) throw new Error('missing_scorecard_snapshot');
    const callTimestampIso = typeof call.started_ist === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(call.started_ist)
      ? `${call.started_ist.replace(' ', 'T')}:00+05:30` : undefined;
    const screening = screeningTurnsFromExport(call.turns);
    gateTurnsExcluded += screening.gateTurnsExcluded;
    unclassifiedTurnsExcluded += screening.unclassifiedTurnsExcluded;
    cases.push({
      input: {
        scorecard: { id: 'local-snapshot', roleId: 'local-role', version: 1,
          configurationHash: 'local-replay-only', metrics },
        roleTitle: 'Local role snapshot', candidateName: null, callTimestampIso,
        transcript: screening.transcript,
      },
      // The export is not an authenticated runtime provenance source. Leave delivery UNKNOWN.
      context: { roleId: 'local-role', callTimestampIso },
    });
    recorded.push({
      scorecard: { results: results.map(({ metric: _metric, ...result }: { metric: unknown }) => result) },
      integrity: { role_fit: call.assessment.role_fit, resume_conflicts: call.assessment.resume_conflicts },
    });
  }
  return { files: names.length, cases, recorded, unavailable, gateTurnsExcluded, unclassifiedTurnsExcluded };
}

/**
 * Explicit adapter entry point for later authorized paired inference. Full
 * outputs contain evidence excerpts: keep them private for human adjudication.
 * Partial exports cannot establish a complete resume or delivery provenance.
 */
export async function replayLocalCalls(directory: string, adapter: ReplayAdapter) {
  const { files, cases, unavailable, gateTurnsExcluded, unclassifiedTurnsExcluded } = await loadLocalExports(directory);
  return { ...await replayScorePairs(cases, adapter), files, unavailable, gateTurnsExcluded, unclassifiedTurnsExcluded };
}

/** CLI reports contain aggregate counts only, never text/IDs. */
export async function replayLocalRecordedOutputs(directory: string) {
  const { files, cases, recorded, unavailable, gateTurnsExcluded, unclassifiedTurnsExcluded } = await loadLocalExports(directory);
  const replay = await replayScorePairs(cases, {
    kind: 'recorded-output-contract',
    infer: async ({ caseIndex, purpose }) => recorded[caseIndex][purpose],
  });
  return {
    mode: replay.adapterKind, modelQualityVerified: false,
    files, paired: replay.pairs.length, unavailable, gateTurnsExcluded, unclassifiedTurnsExcluded,
    integritySkipped: replay.pairs.filter((pair) => pair.baseline.inferenceCalls.integrity === 0 &&
      pair.sttAware.inferenceCalls.integrity === 0).length,
    changedVerdicts: replay.pairs.filter((pair) => pair.verdictChanged).length,
    changedAssessments: replay.pairs.filter((pair) => pair.assessmentChanged).length,
    policyPromptPairsChanged: replay.pairs.filter((pair) =>
      pair.baseline.promptHashes.every((hash, index) => hash !== pair.sttAware.promptHashes[index])).length,
  };
}

/** CLI failures never print an exception, path, parser excerpt or provider text. */
export async function runReplayCli(
  args: readonly string[],
  emit: (report: unknown) => void = (report) => { console.log(JSON.stringify(report)); },
): Promise<number> {
  const [mode, directory, ...extra] = args;
  if (mode !== '--recorded-output-contract' || !directory || extra.length) {
    emit({ error: 'replay_usage', usage: 'm036-score-replay.ts --recorded-output-contract <local-directory>' });
    return 1;
  }
  try {
    emit(await replayLocalRecordedOutputs(directory));
    return 0;
  } catch {
    emit({ error: 'replay_failed' });
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await runReplayCli(process.argv.slice(2));
}
