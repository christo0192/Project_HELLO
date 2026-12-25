/**
 * The time estimate of a structured Lexy bot, in the browser (design v3, section 2.4).
 *
 * A line-for-line mirror of the API's `app/api/src/lib/r1/structured/estimate.ts` (and of the worker's
 * `r1_structured_estimate.py`). All three read the same fixture,
 * `app/api/src/lib/r1/structured/__fixtures__/estimate-cases.json`: a difference on any case is a bug.
 * The API stays authoritative (the draft save answers `estimate_seconds`); this copy lets the builder
 * show every topic's time and the total while the TA types, before the save lands.
 *
 *   total = 60                       hello and introduction (always)
 *         + 60 if intro.small_talk   small talk
 *         + 10 per main-interview section (the section bridge)
 *         + 30                       closing line (always)
 *         + the table below for every topic of every block
 *
 * Integer seconds only. Shown minutes are rounded UP.
 *
 * The estimate is the only length a bot has: Lexy takes the time each topic needs, and one fixed
 * 60-minute safety stop closes an interview that runs on (`LEXY_SAFETY_STOP_MINUTES`).
 */
import type { LexyScript, TopicDepth, TopicKind } from './lexy-bots';

export const TOPIC_SECONDS: Readonly<Record<TopicKind, Readonly<Record<TopicDepth, number>>>> = {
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
  total_seconds: number;
  fixed_seconds: number;
  topics: TopicEstimate[];
}

/** Seconds for one topic of `kind` at `depth`. */
export function topicEstimateSeconds(kind: TopicKind, depth: TopicDepth): number {
  return TOPIC_SECONDS[kind][depth];
}

/** The estimate of a script. Pure and deterministic. */
export function estimateScript(script: LexyScript): ScriptEstimate {
  const topics: TopicEstimate[] = [];
  const add = (block: EstimateBlock, sectionId: string | null, topic: { id: string; kind: TopicKind; depth: TopicDepth }) => {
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

/** The fixed safety stop: Lexy closes every structured interview at 60 minutes. */
export const LEXY_SAFETY_STOP_MINUTES = 60;

/** True when the estimate is over the 60-minute safety stop (compared in seconds). */
export function estimateOverSafetyStop(totalSeconds: number): boolean {
  return totalSeconds > LEXY_SAFETY_STOP_MINUTES * 60;
}

/** True when `totalSeconds` is longer than `maxMinutes` (compared in seconds). */
export function estimateOverLimit(totalSeconds: number, maxMinutes: number): boolean {
  return totalSeconds > maxMinutes * 60;
}

/** A topic's time as the badge prints it: whole minutes, rounded up, as every estimate shows ("About 2 min" for 90 s). */
export function topicTimeLabel(seconds: number): string {
  return `About ${estimateMinutes(seconds)} min`;
}
