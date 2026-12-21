/**
 * The four read-aloud passages (design v2 section 0.5, rule O6), frozen. The voice holds the same
 * text (`app/voice-livekit/r1_script.py` READ_TEXTS, fixture `tests/fixtures/r1_read_texts.json`);
 * only the id (`p1`..`p4`) crosses the wire, as the interviewer's `readtext` attribute. The text is
 * never logged, sent or stored.
 */

export const R1_READ_TEXT_IDS = ['p1', 'p2', 'p3', 'p4'] as const;
export type R1ReadTextId = (typeof R1_READ_TEXT_IDS)[number];

export const R1_READ_TEXTS: Readonly<Record<R1ReadTextId, string>> = Object.freeze({
  p1:
    'Most mornings start the same way. I make a cup of tea, check the weather, and plan the day ahead. When it rains, the traffic is slow, so I leave a little earlier. On weekends I like to cook something new, call my family, and take a long walk in the evening. It is simple, but it keeps me steady.',
  p2:
    'The market near my home opens early. By seven, the stalls are full of fresh vegetables, bright fruit, and flowers. I like to walk slowly, compare prices, and talk to the sellers I know. A short list helps me avoid buying too much. On the way back, I stop for a hot drink and watch the street wake up.',
  p3:
    'Learning a new skill takes patience. At first every step feels slow, and small mistakes are common. With a little practice each day, things begin to feel natural. I keep short notes, review them at night, and try again the next morning. Progress is rarely fast, but it adds up over a few weeks.',
  p4:
    'A good weekend trip needs very little planning. Pick a place a few hours away, pack light, and leave early to beat the traffic. Try the local food, walk around without a fixed plan, and talk to people you meet. Even two days away can feel like a real break from the usual routine.',
});
