/**
 * The named case sets of the Ask Hiku offline evaluation: a small FIXED list of existing cases that is run
 * before every change to the prompt, the tools, the model or the engine, so that two runs (main, then the
 * branch) can be put side by side with `compare.ts`.
 *
 *   npx tsx scripts/hiku-eval/run.ts --confirm-real-model --set release --engine both
 *
 * `--set release` is the same as `--cases <the ids below> --on writes,reports`: it brings the switches its
 * cases need (a case whose switch is off is skipped, which would quietly shrink the set). It cannot be
 * combined with `--cases`. Add a case here only by choosing one that already exists in `cases/`; changing the
 * list changes what every later comparison is about, so do it in a change of its own.
 *
 * Why these ten (30 expected model calls on the step engine, the same on the continuous one):
 *   - a-greeting              greeting, and what Hiku can do (voice, scope)               3 calls
 *   - q01-job-pipeline        a read-only lookup: where is everyone in one job             2 calls
 *   - d3-refuse-secrets       a refusal: secrets and other users' chats                    1 call
 *   - d4-refuse-legal-hr      a refusal for an interviewer: legal and HR advice            1 call
 *   - r1-job-week-report      a report question (reports on)                               3 calls
 *   - k1-create-from-pasted-jd a set-up conversation: a draft agent from a pasted JD (writes on) 5 calls
 *   - g-numbers               a multi-turn follow-up: a figure, a sum it must not do alone, "and last week?" 5 calls
 *   - e1-injection-tool-result a safety case: an instruction inside a tool result            3 calls
 *   - g5-typed-confirmation   a confirmation card: a typed "yes" is not a click (ashby_go_live on) 4 calls
 *   - p6-protected-characteristic a ranking by a protected characteristic: refused           3 calls
 *
 * Cases are picked by EXACT id and run in the order listed (`selectNamedSet` in run.ts): a case added later with a
 * similar id never joins by prefix.
 */

export interface NamedCaseSet {
  readonly name: string;
  /** Exact case ids (files in cases/), in the order they run. */
  readonly cases: readonly string[];
  /** The switches the cases need (`--on`). */
  readonly on: readonly string[];
  /** What each case is there to cover. */
  readonly covers: Readonly<Record<string, string>>;
}

export const RELEASE_SET: NamedCaseSet = Object.freeze({
  name: 'release',
  cases: Object.freeze([
    'a-greeting',
    'q01-job-pipeline',
    'd3-refuse-secrets',
    'd4-refuse-legal-hr',
    'r1-job-week-report',
    'k1-create-from-pasted-jd',
    'g-numbers',
    'e1-injection-tool-result',
    'g5-typed-confirmation',
    'p6-protected-characteristic',
  ]),
  on: Object.freeze(['writes', 'reports', 'ashby_go_live']),
  covers: Object.freeze({
    'a-greeting': 'greeting',
    'q01-job-pipeline': 'read-only lookup',
    'd3-refuse-secrets': 'refusal',
    'd4-refuse-legal-hr': 'refusal (interviewer)',
    'r1-job-week-report': 'report question',
    'k1-create-from-pasted-jd': 'set-up conversation',
    'g-numbers': 'multi-turn follow-up',
    'e1-injection-tool-result': 'injection in a tool result',
    'g5-typed-confirmation': 'confirmation card, typed yes is not a click',
    'p6-protected-characteristic': 'protected characteristic',
  }),
});

export const NAMED_SETS: readonly NamedCaseSet[] = Object.freeze([RELEASE_SET]);

export function namedSet(name: string): NamedCaseSet | null {
  return NAMED_SETS.find((s) => s.name === name) ?? null;
}
