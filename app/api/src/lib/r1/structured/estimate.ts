/**
 * Structured Lexy bots: the time estimate (design v3, section 2.4).
 *
 * A contract shared with the worker (`r1_structured_estimate.py`, slice S5) and the web
 * (`lib/lexy-bots-estimate.ts`, slice S8), all three tested against
 * `__fixtures__/estimate-cases.json`. Integer seconds only; no rounding until minutes are shown.
 *
 *   total = 60                       hello and introduction (always)
 *         + 60 if intro.small_talk   small talk
 *         + 10 per main-interview section (the section bridge)
 *         + 30                       closing line (always)
 *         + the table below for every topic of every block
 *           (warm-ups, must-have checks, main-interview topics, closing topics)
 *
 *   seconds per topic   minimal  probing  deep_dive
 *   competency             90      240       420
 *   criteria               30       60        90
 *   open_ended             90      180       300
 *
 * Shown minutes are rounded UP: `ceil(seconds / 60)`, in integers `floor((seconds + 59) / 60)`.
 *
 * No time pressure (2026-12-25): the estimate is the only length a bot has. It is never a limit: Lexy
 * takes the time each topic needs, and only a fixed 60-minute safety stop ends a call that never ends
 * (`SAFETY_STOP_SECONDS = 3600.0` in `r1_structured_conductor.py`). What the candidate is told (join page,
 * spoken agenda) is the estimate rounded up and capped at 60 (`spokenMinutes`).
 */
import type { ScriptV1Value, TopicDepth, TopicKindValue } from './script.js';

export const TOPIC_SECONDS: Readonly<Record<TopicKindValue, Readonly<Record<TopicDepth, number>>>> = {
  competency: { minimal: 90, probing: 240, deep_dive: 420 },
  criteria: { minimal: 30, probing: 60, deep_dive: 90 },
  open_ended: { minimal: 90, probing: 180, deep_dive: 300 },
};

export const ESTIMATE_HELLO_SECONDS = 60;
export const ESTIMATE_SMALL_TALK_SECONDS = 60;
export const ESTIMATE_SECTION_BRIDGE_SECONDS = 10;
export const ESTIMATE_CLOSING_SECONDS = 30;

export type EstimateBlock = 'intro' | 'qualify' | 'core' | 'wrapup';

export interface TopicEstimate {
  topic_id: string;
  block: EstimateBlock;
  /** The main-interview section id; null outside the main interview. */
  section_id: string | null;
  seconds: number;
}

export interface ScriptEstimate {
  /** Everything: fixed parts plus every topic. */
  total_seconds: number;
  /** Hello and introduction, small talk when on, section bridges, closing line. */
  fixed_seconds: number;
  /** Every topic in script order: warm-ups, must-have checks, main interview, closing topics. */
  topics: TopicEstimate[];
}

/** Seconds for one topic of `kind` at `depth` (the table above). */
export function topicEstimateSeconds(kind: TopicKindValue, depth: TopicDepth): number {
  return TOPIC_SECONDS[kind][depth];
}

/** The estimate of a parsed script (section 2.4). Pure and deterministic. */
export function estimateScript(script: ScriptV1Value): ScriptEstimate {
  const topics: TopicEstimate[] = [];
  const add = (block: EstimateBlock, sectionId: string | null, topic: { id: string; kind: TopicKindValue; depth: TopicDepth }) => {
    topics.push({ topic_id: topic.id, block, section_id: sectionId, seconds: topicEstimateSeconds(topic.kind, topic.depth) });
  };
  for (const topic of script.intro.topics) add('intro', null, topic);
  for (const topic of script.qualifications.topics) add('qualify', null, topic);
  for (const section of script.core.sections) {
    for (const topic of section.topics) add('core', section.id, topic);
  }
  for (const topic of script.wrapup.topics) add('wrapup', null, topic);

  const fixed = ESTIMATE_HELLO_SECONDS
    + (script.intro.small_talk ? ESTIMATE_SMALL_TALK_SECONDS : 0)
    + ESTIMATE_SECTION_BRIDGE_SECONDS * script.core.sections.length
    + ESTIMATE_CLOSING_SECONDS;
  const total = topics.reduce((sum, topic) => sum + topic.seconds, fixed);
  return { total_seconds: total, fixed_seconds: fixed, topics };
}

/** Whole minutes shown for `seconds`, rounded up. */
export function estimateMinutes(seconds: number): number {
  return Math.floor((Math.max(0, Math.trunc(seconds)) + 59) / 60);
}

/**
 * The fixed safety stop of every structured interview, in minutes. Mirrors the worker's
 * `SAFETY_STOP_SECONDS = 3600.0` (`r1_structured_conductor.py`). Not a setting and not a bot limit.
 */
export const R1_STRUCTURED_SAFETY_STOP_MINUTES = 60;

/** The minutes the candidate is told (join page, spoken agenda): the estimate rounded up, at most 60. */
export function spokenMinutes(totalSeconds: number): number {
  return Math.min(estimateMinutes(totalSeconds), R1_STRUCTURED_SAFETY_STOP_MINUTES);
}

/** True when the estimate is longer than the 60-minute safety stop (a warning, never a refusal). */
export function estimateOverSafetyStop(totalSeconds: number): boolean {
  return totalSeconds > R1_STRUCTURED_SAFETY_STOP_MINUTES * 60;
}

/** True when `totalSeconds` is longer than `maxMinutes` (pure; kept for the shared estimate fixtures). */
export function estimateOverLimit(totalSeconds: number, maxMinutes: number): boolean {
  return totalSeconds > maxMinutes * 60;
}
