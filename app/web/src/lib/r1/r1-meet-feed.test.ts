import { describe, expect, it } from 'vitest';
import {
  clearR1MeetFeed,
  createR1MeetFeed,
  drainR1MeetSegments,
  pushR1MeetSegments,
  R1_MEET_FEED_MAX_SEGMENTS,
} from './r1-meet-feed';

describe('the glow tile feed', () => {
  it('starts empty: no state, no tracks, silent', () => {
    expect(createR1MeetFeed()).toEqual({
      agentState: null,
      agentTrack: null,
      meetingTrack: null,
      reportedAgentLevel: 0,
      reportedLocalLevel: 0,
      segments: [],
    });
  });

  it('queues segments in order, bounded (oldest dropped), and drains them once', () => {
    const feed = createR1MeetFeed();
    for (let i = 0; i < R1_MEET_FEED_MAX_SEGMENTS + 10; i += 1) {
      pushR1MeetSegments(feed, [{ id: `SG_${i}`, text: 'x', final: false }]);
    }
    expect(feed.segments).toHaveLength(R1_MEET_FEED_MAX_SEGMENTS);
    const drained = drainR1MeetSegments(feed);
    expect(drained[0].id).toBe('SG_10');
    expect(drainR1MeetSegments(feed)).toEqual([]);
  });

  it('clears everything', () => {
    const feed = createR1MeetFeed();
    feed.agentState = 'speaking';
    feed.agentTrack = {} as MediaStreamTrack;
    pushR1MeetSegments(feed, [{ id: 'a', text: 'b', final: true }]);
    clearR1MeetFeed(feed);
    expect(feed).toEqual(createR1MeetFeed());
  });
});
