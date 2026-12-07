/**
 * Call start: hand the worker the stored parts of each plan question.
 *
 * ONE bounded read (the plan's text hashes against `question_parts`), capped at
 * PLAN_PARTS_TIMEOUT_MS. A timeout, an error, a missing table, a row that is
 * not `ready`, or parts that no longer pass the gates all mean the same thing:
 * no parts for that question, which is exactly today's behaviour. With
 * `QUESTION_PARTS_AUTO` off nothing is read and the response is byte-identical.
 */
import { createLogger } from './logger.js';
import { DERIVER_VERSION, questionTextHash, validateQuestionParts, type QuestionPart } from './question-parts.js';
import { questionPartsEnabled, type QuestionPartsStore } from './question-parts-jobs.js';
import { createQuestionPartsStore } from './question-parts-store.js';

const logger = createLogger('question-parts');

/** The call-start budget for the lookup. The first question never waits longer. */
export const PLAN_PARTS_TIMEOUT_MS = 300;

/** The plan entry's `parts` field, exactly as the worker reads it. */
export interface PlanQuestionParts {
  v: string;
  items: QuestionPart[];
}

export type PlanPartsLookup = (
  questions: ReadonlyArray<{ key: string; text: string }>,
) => Promise<Map<string, PlanQuestionParts>>;

/** key -> parts, for every plan question with a `ready` row whose parts still pass the gates. */
export function createPlanPartsLookup(store?: QuestionPartsStore): PlanPartsLookup {
  return async (questions) => {
    const parts = new Map<string, PlanQuestionParts>();
    const hashes = questions.map((q) => questionTextHash(q.text));
    const rows = await (store ?? createQuestionPartsStore()).readRows(hashes);
    questions.forEach((q, i) => {
      const row = rows.get(hashes[i]);
      if (!row || row.status !== 'ready') return;
      // Re-validated here as well: a row written by an older build, or edited by
      // hand, never reaches a live call unless today's gates accept it.
      const verdict = validateQuestionParts(q.text, row.parts);
      if (!verdict.ok || verdict.parts.length < 2) return;
      parts.set(q.key, { v: DERIVER_VERSION, items: verdict.parts });
    });
    return parts;
  };
}

/**
 * The parts to attach, or undefined (attach nothing). Never throws and never
 * waits longer than `timeoutMs`.
 */
export async function planQuestionParts(
  questions: ReadonlyArray<{ key: string; text: string }> | undefined,
  lookup: PlanPartsLookup,
  timeoutMs: number = PLAN_PARTS_TIMEOUT_MS,
): Promise<Map<string, PlanQuestionParts> | undefined> {
  if (!questionPartsEnabled() || !questions || questions.length === 0) return undefined;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const result = await Promise.race([
      lookup(questions),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
        if (typeof timer === 'object' && timer !== null && 'unref' in timer) timer.unref();
      }),
    ]);
    if (result === 'timeout') {
      logger.warn('unknown_event', { error_category: 'question_parts_attach', error_type: 'timeout' });
      return undefined;
    }
    logger.info('unknown_event', { error_category: 'question_parts_attach', error_type: `attached_${result.size}` });
    return result;
  } catch {
    logger.warn('unknown_event', { error_category: 'question_parts_attach', error_type: 'error' });
    return undefined;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
