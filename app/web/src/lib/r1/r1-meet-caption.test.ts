import { describe, expect, it } from 'vitest';
import {
  applyR1MeetCaptionSegments,
  chunkR1MeetCaption,
  R1_MEET_CAPTION_LINGER_MS,
  R1_MEET_CAPTION_MAX_CHARS,
  R1_MEET_CAPTION_RETIRED_MAX,
  R1_MEET_CAPTION_START,
  tickR1MeetCaption,
  viewR1MeetCaption,
  type R1MeetCaptionState,
  type R1MeetCaptionTick,
} from './r1-meet-caption';

const T: R1MeetCaptionTick = {
  now: 0,
  live: true,
  speaking: true,
  candidateActive: false,
  agentState: 'speaking',
};

function seg(id: string, text: string, final = false) {
  return [{ id, text, final }];
}

/** Feed segments, then one tick. */
function step(state: R1MeetCaptionState, segments: ReturnType<typeof seg> | [], tick: Partial<R1MeetCaptionTick>) {
  return tickR1MeetCaption(applyR1MeetCaptionSegments(state, segments), { ...T, ...tick });
}

const shown = (state: R1MeetCaptionState) => viewR1MeetCaption(state)?.words.join(' ') ?? null;

describe('one turn, in step with the sound', () => {
  it('shows the words as the transcription delivers them, while she is audible', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'Hi,'), { now: 0 });
    expect(shown(s)).toBe('Hi,');
    s = step(s, seg('SG_1', "Hi, I'm Lexy,"), { now: 300 });
    expect(shown(s)).toBe("Hi, I'm Lexy,");
  });

  it('never runs ahead of the audio: text that arrives before her voice waits for it', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'Hello there.'), { now: 0, speaking: false });
    expect(shown(s)).toBeNull();
    s = step(s, [], { now: 100, speaking: true });
    expect(shown(s)).toBe('Hello there.');
  });

  it('clears within about a second after she stops, and the finished turn never returns', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'Thanks for joining.', true), { now: 0 });
    s = step(s, [], { now: R1_MEET_CAPTION_LINGER_MS - 1, speaking: false, agentState: 'listening' });
    expect(shown(s)).toBe('Thanks for joining.');
    s = step(s, [], { now: R1_MEET_CAPTION_LINGER_MS, speaking: false, agentState: 'listening' });
    expect(shown(s)).toBeNull();
    // A late re-delivery of the same final segment is dropped.
    s = step(s, seg('SG_1', 'Thanks for joining.', true), { now: 900, speaking: true });
    expect(shown(s)).toBeNull();
    expect(s.retired).toContain('SG_1');
  });

  it('a long pause inside an unfinished turn hides the line, and it returns when she carries on', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'So, let me'), { now: 0 });
    s = step(s, [], { now: 1000, speaking: false, agentState: null });
    expect(shown(s)).toBeNull();
    s = step(s, seg('SG_1', 'So, let me think about that'), { now: 1500, speaking: true });
    expect(shown(s)).toBe('So, let me think about that');
  });
});

describe('turn boundaries', () => {
  it('a new turn starts clean and retires the one before it', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'First line here.', true), { now: 0 });
    s = step(s, seg('SG_2', 'Second'), { now: 100 });
    expect(shown(s)).toBe('Second');
    expect(s.retired).toEqual(['SG_1']);
  });

  it('late or out-of-order segments of an old turn never reappear', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'Old turn'), { now: 0 });
    s = step(s, seg('SG_2', 'New turn'), { now: 100 });
    s = step(s, seg('SG_1', 'Old turn, finally finished.', true), { now: 200 });
    expect(shown(s)).toBe('New turn');
    expect(s.turnId).toBe('SG_2');
  });

  it('an older, shorter delivery of the current turn never shrinks it', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'One two three four'), { now: 0 });
    s = step(s, seg('SG_1', 'One two'), { now: 50 });
    expect(shown(s)).toBe('One two three four');
  });

  it('the final text wins, even when cut back by an interruption', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'One two three four'), { now: 0 });
    s = step(s, seg('SG_1', 'One two three', true), { now: 50 });
    expect(shown(s)).toBe('One two three');
    s = step(s, seg('SG_1', 'One two three four five'), { now: 60 });
    expect(shown(s)).toBe('One two three');
  });

  it('remembers a bounded number of retired turns', () => {
    let s: R1MeetCaptionState = R1_MEET_CAPTION_START;
    for (let i = 0; i < R1_MEET_CAPTION_RETIRED_MAX + 20; i += 1) {
      s = applyR1MeetCaptionSegments(s, seg(`SG_${i}`, `line ${i}`));
    }
    expect(s.retired.length).toBe(R1_MEET_CAPTION_RETIRED_MAX);
    // 84 turns: the last is current, 83 retired, the oldest 19 forgotten.
    expect(s.retired[0]).toBe('SG_19');
    expect(s.turnId).toBe('SG_83');
  });
});

describe('barge-in and the candidate', () => {
  it('clears at once when the candidate talks and she has stopped (audio still held)', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'And what about'), { now: 0 });
    // her audio is still within its hold (speaking true) but the attribute says she was cut off
    s = step(s, [], { now: 100, speaking: true, candidateActive: true, agentState: 'listening' });
    expect(shown(s)).toBeNull();
    expect(s.retired).toContain('SG_1');
    // the rest of the interrupted turn, arriving late, never comes back
    s = step(s, seg('SG_1', 'And what about the price', true), { now: 150, speaking: true, agentState: 'speaking' });
    expect(shown(s)).toBeNull();
  });

  it('clears at once when the candidate talks after she is silent, attribute or not', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'Tell me more.'), { now: 0 });
    s = step(s, [], { now: 200, speaking: false, candidateActive: true, agentState: null });
    expect(shown(s)).toBeNull();
  });

  it('keeps her words while she is audibly speaking over the meeting audio (overlap or echo)', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'As I was saying'), { now: 0 });
    s = step(s, [], { now: 100, speaking: true, candidateActive: true, agentState: 'speaking' });
    expect(shown(s)).toBe('As I was saying');
    s = step(s, [], { now: 200, speaking: true, candidateActive: true, agentState: null });
    expect(shown(s)).toBe('As I was saying');
  });

  it('only the segments it is given are captioned: the candidate is filtered out by the room', () => {
    // The reducer has no notion of participants; r1-meet-room.test.ts proves only the agent's
    // segments reach it. Here: no segments, no caption, everything else unaffected.
    const s = step(R1_MEET_CAPTION_START, [], { now: 0, speaking: true });
    expect(shown(s)).toBeNull();
    expect(s).toEqual(R1_MEET_CAPTION_START);
  });
});

describe('outside a live interview', () => {
  it('clears and retires the turn', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'Goodbye.'), { now: 0 });
    s = step(s, [], { now: 50, live: false });
    expect(shown(s)).toBeNull();
    expect(s.retired).toEqual(['SG_1']);
  });
});

describe('bounds and hostile input', () => {
  it('ignores empty, overlong ids and non-string text', () => {
    let s = applyR1MeetCaptionSegments(R1_MEET_CAPTION_START, [
      { id: '', text: 'x', final: false },
      { id: 'x'.repeat(129), text: 'x', final: false },
      { id: 'SG_1', text: 42 as unknown as string, final: false },
      null as unknown as { id: string; text: string; final: boolean },
    ]);
    s = tickR1MeetCaption(s, T);
    expect(shown(s)).toBeNull();
  });

  it('bounds a very long turn and still rolls it in chunks of at most two lines', () => {
    const words = Array.from({ length: 2000 }, (_, i) => `word${i}`);
    const s = step(R1_MEET_CAPTION_START, seg('SG_1', words.join(' ')), { now: 0 });
    expect(s.text.length).toBeLessThanOrEqual(R1_MEET_CAPTION_MAX_CHARS);
    const view = viewR1MeetCaption(s)!;
    expect(view.words.join(' ').length).toBeLessThanOrEqual(60);
  });

  it('cuts an unbroken run of characters so one word cannot overflow the box', () => {
    const s = step(R1_MEET_CAPTION_START, seg('SG_1', 'a'.repeat(300)), { now: 0 });
    const view = viewR1MeetCaption(s)!;
    expect(view.words[0].length).toBeLessThanOrEqual(40);
  });

  it('collapses whitespace and newlines', () => {
    const s = step(R1_MEET_CAPTION_START, seg('SG_1', '  Hello\n\n there \t you '), { now: 0 });
    expect(shown(s)).toBe('Hello there you');
  });
});

describe('chunks', () => {
  it('roll a long turn: the view is always the chunk being spoken, keyed per chunk', () => {
    const text =
      "Next is a short role-play. I'll play Neha, a learner who asked about the Data Science course and wants to know more.";
    const words = text.split(' ');
    const keys = new Set<string>();
    let s: R1MeetCaptionState = R1_MEET_CAPTION_START;
    for (let n = 1; n <= words.length; n += 1) {
      s = step(s, seg('SG_9', words.slice(0, n).join(' ')), { now: n * 300 });
      const view = viewR1MeetCaption(s)!;
      expect(view.words[view.words.length - 1]).toBe(words[n - 1]);
      keys.add(view.key);
    }
    expect(keys.size).toBeGreaterThan(1);
  });

  it('never move as words arrive (chunking is from the start)', () => {
    const words = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen'.split(' ');
    const full = chunkR1MeetCaption(words);
    for (let n = 1; n <= words.length; n += 1) {
      const partial = chunkR1MeetCaption(words.slice(0, n));
      partial.slice(0, -1).forEach((chunk, index) => {
        expect(chunk).toEqual(full[index]);
      });
    }
  });

  it('close at a sentence end once long enough, or past 52 characters', () => {
    const chunks = chunkR1MeetCaption("That's helpful, thank you. What drew you to a career in sales?".split(' '));
    expect(chunks[0].words.join(' ')).toBe("That's helpful, thank you.");
    for (const chunk of chunkR1MeetCaption(Array.from({ length: 40 }, () => 'abcdefg'))) {
      expect(chunk.words.join(' ').length).toBeLessThanOrEqual(60);
    }
  });
});
