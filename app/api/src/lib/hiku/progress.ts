/**
 * Ask Hiku: setup progress and the conversation sub-line (design 3.8 "progress from the database",
 * 8.2 ProgressPanel; slice S6).
 *
 * Computed by the server from the database facts of the chat's linked agent, never from the model:
 *
 *   role_and_jd  done        the agent exists and has a job description
 *                not_started no agent linked yet, the agent is gone, or it has no JD
 *   questions    done        at least one question saved ("7 saved")
 *   scorecard    done        a chosen scorecard is active ("4 metrics"); the default one the
 *                            database attaches at creation does not count ("Default scorecard")
 *   test_call, go_live       unknown until their slices
 *
 * Any of the first three is `unknown` when the facts could not be read (the read failed): progress
 * never fails a request. Details are counts and fixed words only (setup-messages.ts).
 */

import type { HikuAgentFacts } from './setup-store.js';
import { agentStatusLine, HIKU_PROGRESS_TEXT, metricCount, questionsSaved } from './setup-messages.js';

export type HikuStepState = 'done' | 'not_started' | 'unknown';

export interface HikuProgress {
  progress: { role_and_jd: HikuStepState; questions: HikuStepState; scorecard: HikuStepState; test_call: 'unknown'; go_live: 'unknown' };
  detail: { role_and_jd: string | null; questions: string | null; scorecard: string | null; test_call: null; go_live: null };
}

/**
 * @param roleId the chat's linked agent, or null
 * @param facts  the agent's facts; `undefined` when they could not be read, absent from a read map
 *               (null) when the agent does not exist or cannot be seen
 */
export function computeProgress(roleId: string | null, facts: HikuAgentFacts | null | undefined): HikuProgress {
  const blank = { test_call: 'unknown' as const, go_live: 'unknown' as const };
  const noDetail = { test_call: null, go_live: null };
  if (!roleId) {
    return {
      progress: { role_and_jd: 'not_started', questions: 'not_started', scorecard: 'not_started', ...blank },
      detail: { role_and_jd: null, questions: null, scorecard: null, ...noDetail },
    };
  }
  if (facts === undefined) {
    return {
      progress: { role_and_jd: 'unknown', questions: 'unknown', scorecard: 'unknown', ...blank },
      detail: { role_and_jd: null, questions: null, scorecard: null, ...noDetail },
    };
  }
  if (!facts || !facts.exists) {
    return {
      progress: { role_and_jd: 'not_started', questions: 'not_started', scorecard: 'not_started', ...blank },
      detail: { role_and_jd: HIKU_PROGRESS_TEXT.agentMissing, questions: null, scorecard: null, ...noDetail },
    };
  }
  const questions = facts.questionCount === null ? null : Math.max(0, Math.floor(facts.questionCount));
  const metrics = facts.scorecardMetricCount;
  return {
    progress: {
      role_and_jd: facts.hasJd ? 'done' : 'not_started',
      questions: questions === null ? 'unknown' : questions > 0 ? 'done' : 'not_started',
      scorecard: metrics !== null && metrics > 0 ? 'done' : 'not_started',
      ...blank,
    },
    detail: {
      role_and_jd: facts.hasJd ? null : HIKU_PROGRESS_TEXT.noJd,
      questions: questions !== null && questions > 0 ? questionsSaved(questions) : null,
      scorecard: metrics !== null && metrics > 0 ? metricCount(metrics) : HIKU_PROGRESS_TEXT.defaultScorecard,
      ...noDetail,
    },
  };
}

/** What `<hiku_context>` carries (design 3.8: `{role_and_jd: done, questions: 7 saved, ...}`). */
export function progressForModel(p: HikuProgress): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ['role_and_jd', 'questions', 'scorecard', 'test_call', 'go_live'] as const) {
    const state = p.progress[key];
    const detail = p.detail[key];
    out[key] = state === 'done' && detail ? detail : state;
  }
  return out;
}

/** The conversation's sub-line: null with no agent linked, or when the facts could not be read. */
export function statusLineFor(roleId: string | null, facts: HikuAgentFacts | null | undefined): string | null {
  if (!roleId || facts === undefined) return null;
  if (!facts || !facts.exists) return HIKU_PROGRESS_TEXT.agentMissing;
  const metrics = facts.scorecardMetricCount;
  // S-8: the sub-line names no question count (the chat list reads no question lists).
  return agentStatusLine({ scorecardSet: metrics !== null && metrics > 0 });
}
