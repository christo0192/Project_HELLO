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

/** She is audibly speaking and the attribute agrees. */
const T: R1MeetCaptionTick = {
  now: 0,
  live: true,
  speaking: true,
  audible: true,
  candidateActive: false,
  agentState: 'speaking',
};
/** A pause between her sentences: the word is bridged, the sound is not there. */
const GAP: Partial<R1MeetCaptionTick> = { speaking: true, audible: false, agentState: 'speaking' };
/** She has stopped and the attribute says so. */
const STOPPED: Partial<R1MeetCaptionTick> = { speaking: false, audible: false, agentState: 'listening' };
/** No attribute at all: the sound alone. */
const NULL_ON: Partial<R1MeetCaptionTick> = { speaking: true, audible: true, agentState: null };
const NULL_OFF: Partial<R1MeetCaptionTick> = { speaking: false, audible: false, agentState: null };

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
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'Hello there.'), { now: 0, ...GAP });
    expect(shown(s)).toBeNull();
    s = step(s, [], { now: 50, speaking: false, audible: false });
    expect(shown(s)).toBeNull();
    s = step(s, [], { now: 100 });
    expect(shown(s)).toBe('Hello there.');
  });

  it('attribute known: clears when the attribute has left speaking and she is silent, and never returns', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'Thanks for joining.', true), { now: 0 });
    // The attribute has flipped but her last syllable is still audible: keep it.
    s = step(s, [], { now: 100, speaking: true, audible: true, agentState: 'listening' });
    expect(shown(s)).toBe('Thanks for joining.');
    s = step(s, [], { now: 450, ...STOPPED });
    expect(shown(s)).toBeNull();
    expect(s.retired).toContain('SG_1');
    s = step(s, seg('SG_1', 'Thanks for joining.', true), { now: 900 });
    expect(shown(s)).toBeNull();
  });

  it('no attribute: lingers after her sound stops, then clears a finished turn', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'Thanks for joining.', true), { now: 0, ...NULL_ON });
    s = step(s, [], { now: R1_MEET_CAPTION_LINGER_MS - 1, ...NULL_OFF });
    expect(shown(s)).toBe('Thanks for joining.');
    s = step(s, [], { now: R1_MEET_CAPTION_LINGER_MS, ...NULL_OFF });
    expect(shown(s)).toBeNull();
    expect(s.retired).toContain('SG_1');
  });
});

describe('one segment id = one reply of several sentences (the bridge)', () => {
  it('stays through the pauses between her sentences, and grows on', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_r', 'That is helpful.'), { now: 0 });
    for (let t = 100; t <= 1200; t += 100) s = step(s, [], { now: t, ...GAP });
    expect(shown(s)).toBe('That is helpful.');
    s = step(s, seg('SG_r', 'That is helpful. What drew you to sales?'), { now: 1300 });
    expect(shown(s)).toBe('That is helpful. What drew you to sales?');
  });

  it('a backchannel in a sentence gap never ends her turn (attribute known)', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_r', 'So tell me.'), { now: 0 });
    s = step(s, [], { now: 400, ...GAP, candidateActive: true });
    expect(shown(s)).toBe('So tell me.');
    expect(s.retired).toEqual([]);
    s = step(s, seg('SG_r', 'So tell me. What made you apply?'), { now: 900 });
    expect(shown(s)).toBe('So tell me. What made you apply?');
  });

  it('her own voice echoed back while she speaks never ends her turn, attribute or not', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_r', 'As I was saying'), { now: 0, candidateActive: true });
    expect(shown(s)).toBe('As I was saying');
    s = step(s, [], { now: 100, ...NULL_ON, candidateActive: true });
    expect(shown(s)).toBe('As I was saying');
  });

  it('no attribute: the meeting side talking in a gap hides the line WITHOUT retiring it; it returns as she carries on', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_r', 'So tell me.'), { now: 0, ...NULL_ON });
    s = step(s, [], { now: 500, ...NULL_OFF, candidateActive: true });
    expect(shown(s)).toBeNull();
    expect(s.retired).toEqual([]);
    expect(s.turnId).toBe('SG_r');
    // Same text, audible again: it stays hidden (it has not grown).
    s = step(s, [], { now: 700, ...NULL_ON });
    expect(shown(s)).toBeNull();
    // She carries on: the same id grows, and the line returns.
    s = step(s, seg('SG_r', 'So tell me. What made you apply?'), { now: 900, ...NULL_ON });
    expect(shown(s)).toBe('So tell me. What made you apply?');
  });
});

describe('one segment id per sentence (consecutive lines)', () => {
  it('each line starts clean; a listening blip between them ends the first; the old line never flashes', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_a', 'Thanks for joining.', true), { now: 0 });
    expect(shown(s)).toBe('Thanks for joining.');
    // Between the two says the SDK reports listening for a moment while she is silent.
    s = step(s, [], { now: 400, ...STOPPED });
    expect(shown(s)).toBeNull();
    // Her next line is audible before its first segment arrives: nothing old shows.
    s = step(s, [], { now: 500 });
    expect(shown(s)).toBeNull();
    s = step(s, seg('SG_b', 'Let me explain'), { now: 600 });
    expect(shown(s)).toBe('Let me explain');
    expect(s.retired).toEqual(['SG_a']);
  });

  it('back-to-back lines with no listening seen: the new id replaces the old line at once', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_a', 'First line here.', true), { now: 0 });
    s = step(s, seg('SG_b', 'Second'), { now: 100 });
    expect(shown(s)).toBe('Second');
    expect(s.retired).toEqual(['SG_a']);
  });
});

describe('an old caption never flashes (F3)', () => {
  it('a hidden unfinished turn is retired as soon as the attribute is seen at listening or thinking', () => {
    for (const state of ['listening', 'thinking'] as const) {
      let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'So, let me'), { now: 0 });
      // A stale attribute beyond the bridge: the word ends, the line hides unfinished.
      s = step(s, [], { now: 2000, speaking: false, audible: false, agentState: 'speaking' });
      expect(shown(s)).toBeNull();
      expect(s.turnId).toBe('SG_1');
      s = step(s, [], { now: 2100, speaking: false, audible: false, agentState: state });
      expect(s.turnId).toBeNull();
      expect(s.retired).toContain('SG_1');
      s = step(s, [], { now: 2300 });
      expect(shown(s)).toBeNull();
    }
  });

  it('no attribute: a hidden turn only comes back once its text has grown', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'So, let me'), { now: 0, ...NULL_ON });
    s = step(s, [], { now: 1000, ...NULL_OFF });
    expect(shown(s)).toBeNull();
    s = step(s, [], { now: 1500, ...NULL_ON });
    expect(shown(s)).toBeNull();
    s = step(s, seg('SG_1', 'So, let me think about that'), { now: 1600, ...NULL_ON });
    expect(shown(s)).toBe('So, let me think about that');
  });

  it('attribute known: a turn hidden by a stale attribute also needs to grow to come back', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'So, let me'), { now: 0 });
    s = step(s, [], { now: 2000, speaking: false, audible: false, agentState: 'speaking' });
    s = step(s, [], { now: 2100 });
    expect(shown(s)).toBeNull();
    s = step(s, seg('SG_1', 'So, let me see'), { now: 2200 });
    expect(shown(s)).toBe('So, let me see');
  });
});

describe('turn boundaries', () => {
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
    // 84 turns: the last is current, 83 retired, the oldest 19 forgotten.
    expect(s.retired.length).toBe(R1_MEET_CAPTION_RETIRED_MAX);
    expect(s.retired[0]).toBe('SG_19');
    expect(s.turnId).toBe('SG_83');
  });
});

describe('barge-in', () => {
  it('clears at once when the attribute says she stopped and the candidate talks, even while her audio is held', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'And what about'), { now: 0 });
    s = step(s, [], { now: 100, speaking: true, audible: true, candidateActive: true, agentState: 'listening' });
    expect(shown(s)).toBeNull();
    expect(s.retired).toContain('SG_1');
    s = step(s, seg('SG_1', 'And what about the price', true), { now: 150 });
    expect(shown(s)).toBeNull();
  });

  it('the candidate alone (attribute still speaking, she is audible) never clears it', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'And what about'), { now: 0 });
    s = step(s, [], { now: 100, candidateActive: true });
    expect(shown(s)).toBe('And what about');
  });

  it('no segments, no caption, nothing else affected', () => {
    const s = step(R1_MEET_CAPTION_START, [], { now: 0 });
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
    expect(viewR1MeetCaption(s)!.words.join(' ').length).toBeLessThanOrEqual(60);
  });

  it('cuts an unbroken run of characters so one word cannot overflow the box', () => {
    const s = step(R1_MEET_CAPTION_START, seg('SG_1', 'a'.repeat(300)), { now: 0 });
    expect(viewR1MeetCaption(s)!.words[0].length).toBeLessThanOrEqual(40);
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
      chunkR1MeetCaption(words.slice(0, n)).slice(0, -1).forEach((chunk, index) => {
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

describe('a turn whose words arrive before the attribute turns (review G1)', () => {
  for (const before of ['listening', 'thinking'] as const) {
    it(`is not retired by a lagging "${before}": it waits for her voice, then shows`, () => {
      // The orchestrator's sequence.
      let s = tickR1MeetCaption(R1_MEET_CAPTION_START, { ...T, now: 0, speaking: false, audible: false, agentState: before });
      s = applyR1MeetCaptionSegments(s, seg('SG_1', 'Hi,'));
      s = tickR1MeetCaption(s, { ...T, now: 67, speaking: false, audible: false, agentState: before });
      s = applyR1MeetCaptionSegments(s, seg('SG_1', 'Hi, thanks'));
      s = tickR1MeetCaption(s, { ...T, now: 133 });
      s = applyR1MeetCaptionSegments(s, seg('SG_1', 'Hi, thanks for joining'));
      s = tickR1MeetCaption(s, { ...T, now: 200 });
      expect(shown(s)).toBe('Hi, thanks for joining');
      expect(s.retired).not.toContain('SG_1');
    });

    it(`its voice may even arrive before the attribute ("${before}" still showing): it shows`, () => {
      let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'Hi,'), { now: 0, speaking: false, audible: false, agentState: before });
      s = step(s, seg('SG_1', 'Hi, thanks'), { now: 67, speaking: true, audible: true, agentState: before });
      expect(shown(s)).toBe('Hi, thanks');
      expect(s.retired).not.toContain('SG_1');
    });
  }

  it('the reverse order (attribute first, text one frame later) shows once she is heard', () => {
    let s = step(R1_MEET_CAPTION_START, [], { now: 0, speaking: false, audible: false, agentState: 'speaking' });
    s = step(s, seg('SG_1', 'Hi,'), { now: 67, speaking: false, audible: false, agentState: 'speaking' });
    expect(shown(s)).toBeNull();
    s = step(s, seg('SG_1', 'Hi, thanks'), { now: 133 });
    expect(shown(s)).toBe('Hi, thanks');
  });

  it('cut off before a sound (speaking, then listening, never heard): retired, and never flashes later', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'So what I'), { now: 0, speaking: false, audible: false, agentState: 'speaking' });
    s = step(s, [], { now: 67, speaking: false, audible: false, agentState: 'listening' });
    expect(s.turnId).toBeNull();
    expect(s.retired).toContain('SG_1');
    // Her next reply is audible before its first segment arrives: the cut-off words never show.
    s = step(s, [], { now: 900 });
    expect(shown(s)).toBeNull();
    s = step(s, seg('SG_2', 'Sure,'), { now: 960 });
    expect(shown(s)).toBe('Sure,');
  });

  it('a pending turn never heard within the bound is dropped, and does not flash afterwards', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'Stale words'), { now: 0, speaking: false, audible: false, agentState: 'thinking' });
    s = step(s, [], { now: 3000, speaking: false, audible: false, agentState: 'thinking' });
    expect(s.turnId).toBe('SG_1');
    s = step(s, [], { now: 3067, speaking: false, audible: false, agentState: 'thinking' });
    expect(s.turnId).toBeNull();
    s = step(s, [], { now: 3200 });
    expect(shown(s)).toBeNull();
  });

  it('a never-heard old turn is replaced by a new id, never shown', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'Old words'), { now: 0, speaking: false, audible: false, agentState: 'listening' });
    s = step(s, seg('SG_2', 'New words'), { now: 100 });
    expect(shown(s)).toBe('New words');
    expect(s.retired).toEqual(['SG_1']);
  });

  it('null attribute: a pending turn is bounded the same way', () => {
    let s = step(R1_MEET_CAPTION_START, seg('SG_1', 'Words'), { now: 0, ...NULL_OFF });
    s = step(s, [], { now: 3100, ...NULL_OFF });
    expect(s.turnId).toBeNull();
  });
});
