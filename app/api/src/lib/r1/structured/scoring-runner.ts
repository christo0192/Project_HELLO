/**
 * Structured Lexy bots: the after-call scorer's OWN DeepSeek runner and circuit breaker (design v3,
 * section 6.4, ruling V2-M5).
 *
 * Built on `createR1DeepseekRunner` (lib/r1/deepseek-runner.ts) with a FRESH `CircuitBreaker` of its
 * own, so structured scoring failures can open this breaker and nothing else: not the role-play
 * scorer's (`getR1DeepseekRunner`), not the shared default one the phone scorer and resume parsing use
 * (`r1-scorer-isolation.test.ts` fences the default runners out of every R1 source).
 *
 * Each call is bounded twice: the runner's own per-request timeout and a hard 120 s race around the
 * whole call (the shared JSON helper may re-ask once on unparsable output, so a runner call can be
 * more than one request). The scorer (`scorer.ts`) stops starting calls at its time budget, so a job
 * stays inside the 3600 s absolute lease (`deepseek-runner.ts` header).
 */

import { CircuitBreaker } from '../../provider-resilience.js';
import { createR1DeepseekRunner, r1ScoringModel } from '../deepseek-runner.js';

/** Per-call timeout of a structured scoring call (6.4). */
export const R1_STRUCTURED_CALL_TIMEOUT_MS = 120_000;
/** The structured breaker opens after this many failures in a row (6.4: threshold 9). */
export const R1_STRUCTURED_BREAKER_THRESHOLD = 9;
export const R1_STRUCTURED_BREAKER_COOLDOWN_MS = 60_000;
/** The same two numbers under the names the role-play runner uses (`R1_SCORER_TIMEOUT_MS`, `R1_BREAKER_FAILURE_THRESHOLD`). */
export const R1_STRUCTURED_SCORER_TIMEOUT_MS = R1_STRUCTURED_CALL_TIMEOUT_MS;
export const R1_STRUCTURED_BREAKER_FAILURE_THRESHOLD = R1_STRUCTURED_BREAKER_THRESHOLD;

/** A fresh runner with a fresh structured breaker (tests pass their own transport). */
export function createR1StructuredScoringRunner(deps: Parameters<typeof createR1DeepseekRunner>[0] = {}): DeepseekRunner {
  const breaker = deps.breaker ?? new CircuitBreaker({
    failureThreshold: R1_STRUCTURED_BREAKER_THRESHOLD,
    cooldownMs: R1_STRUCTURED_BREAKER_COOLDOWN_MS,
  });
  return createR1DeepseekRunner({ ...deps, breaker });
}

/** The R1 runner type (named here without importing the shared DeepSeek module). */
type DeepseekRunner = ReturnType<typeof createR1DeepseekRunner>;

let sharedStructuredRunner: DeepseekRunner | null = null;

/** The process-wide structured scoring runner, created lazily (importing this module does nothing). */
export function getR1StructuredScoringRunner(): DeepseekRunner {
  if (sharedStructuredRunner === null) sharedStructuredRunner = createR1StructuredScoringRunner();
  return sharedStructuredRunner;
}

/** Test seam: drop the cached runner so the next call builds a fresh breaker. */
export function resetR1StructuredScoringRunnerForTests(): void {
  sharedStructuredRunner = null;
}

/** The `infer` boundary the structured scorer uses: one JSON answer per prompt, through this breaker. */
export function createR1StructuredInfer(
  runner: DeepseekRunner = getR1StructuredScoringRunner(),
): (prompt: string) => Promise<unknown> {
  return async (prompt: string): Promise<unknown> => {
    const { data } = await runner.runDeepseekJSONWithProvenance<unknown>(prompt, {
      model: r1ScoringModel(),
      timeoutMs: R1_STRUCTURED_CALL_TIMEOUT_MS,
    });
    return data;
  };
}
