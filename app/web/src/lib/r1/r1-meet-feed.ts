/**
 * The glow tile's live inputs, written by the bridge page's room handlers and read by the tile's
 * frame loop. A plain mutable object on purpose: these change many times a second, and putting
 * them in React state would re-render the bridge page on every syllable.
 *
 * Holds no history: the agent state, two tracks (to MEASURE, never to touch), LiveKit's last
 * reported levels, and the interviewer's transcription segments not yet drawn (bounded; the
 * oldest are dropped first). Nothing here is logged, stored or sent anywhere.
 */

import type { R1AgentState } from './r1-agent';
import type { R1MeetCaptionSegment } from './r1-meet-caption';

export const R1_MEET_FEED_MAX_SEGMENTS = 64;

export interface R1MeetFeed {
  agentState: R1AgentState | null;
  /** The interviewer's audio as the hidden <audio> element plays it into the meeting. */
  agentTrack: MediaStreamTrack | null;
  /** The meeting audio the page captured (the candidate's side). */
  meetingTrack: MediaStreamTrack | null;
  /** LiveKit's reported levels (0..1 amplitude), the fallback when Web Audio cannot measure. */
  reportedAgentLevel: number;
  reportedLocalLevel: number;
  segments: R1MeetCaptionSegment[];
}

export function createR1MeetFeed(): R1MeetFeed {
  return {
    agentState: null,
    agentTrack: null,
    meetingTrack: null,
    reportedAgentLevel: 0,
    reportedLocalLevel: 0,
    segments: [],
  };
}

export function pushR1MeetSegments(feed: R1MeetFeed, segments: readonly R1MeetCaptionSegment[]): void {
  for (const segment of segments) feed.segments.push(segment);
  if (feed.segments.length > R1_MEET_FEED_MAX_SEGMENTS) {
    feed.segments.splice(0, feed.segments.length - R1_MEET_FEED_MAX_SEGMENTS);
  }
}

export function drainR1MeetSegments(feed: R1MeetFeed): R1MeetCaptionSegment[] {
  if (feed.segments.length === 0) return [];
  return feed.segments.splice(0, feed.segments.length);
}

/** Forget everything (the interview is over, or the page is going). */
export function clearR1MeetFeed(feed: R1MeetFeed): void {
  feed.agentState = null;
  feed.agentTrack = null;
  feed.meetingTrack = null;
  feed.reportedAgentLevel = 0;
  feed.reportedLocalLevel = 0;
  feed.segments.length = 0;
}
