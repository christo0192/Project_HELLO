/** The automatic chat name and the rename rule: deterministic, no model, never empty. */

import { describe, expect, it } from 'vitest';
import { HIKU_DEFAULT_TITLE, autoTitleFromMessage, cleanRename, isDefaultTitle } from '../chat-title.js';

describe('autoTitleFromMessage', () => {
  it('keeps a short message as it is, with whitespace collapsed', () => {
    expect(autoTitleFromMessage('  How many   people\n applied this week?  ')).toBe('How many people applied this week?');
  });

  it('drops a leading agent mention', () => {
    expect(autoTitleFromMessage('@Sourcing  who is free on Friday?')).toBe('who is free on Friday?');
    expect(autoTitleFromMessage('@A @B check the scorecard')).toBe('check the scorecard');
    // Only a mention: the words are kept rather than nothing.
    expect(autoTitleFromMessage('@Sourcing')).toBe('@Sourcing');
    // An at sign inside the text is not a mention.
    expect(autoTitleFromMessage('mail ana@example.test please')).toBe('mail ana@example.test please');
  });

  it('cuts at a word boundary near 60 characters with an ellipsis', () => {
    const text = 'Please show me every candidate who scored above average on the sales scenario last month';
    const title = autoTitleFromMessage(text);
    expect(title.endsWith('…')).toBe(true);
    expect(title).toBe('Please show me every candidate who scored above average on…');
    expect(Array.from(title).length).toBeLessThanOrEqual(61);
    expect(text.startsWith(title.slice(0, -1))).toBe(true);
  });

  it('cuts one very long word hard, and never splits an emoji', () => {
    const long = autoTitleFromMessage('x'.repeat(200));
    expect(long).toBe(`${'x'.repeat(60)}…`);
    const emoji = autoTitleFromMessage('\u{1F600}'.repeat(100));
    expect(emoji).toBe(`${'\u{1F600}'.repeat(60)}…`);
    expect(emoji).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it('is never empty: control characters, blanks and non-text fall back to the default', () => {
    for (const raw of ['', '   ', '\n\t', '\u0000\u0001', undefined, null]) expect(autoTitleFromMessage(raw as string)).toBe(HIKU_DEFAULT_TITLE);
  });
});

describe('cleanRename', () => {
  it('trims and collapses to one line, 1 to 80 characters', () => {
    expect(cleanRename('  Hiring   plan \n for Q1 ')).toBe('Hiring plan for Q1');
    expect(cleanRename('x'.repeat(80))).toBe('x'.repeat(80));
    expect(cleanRename('x'.repeat(81))).toBeNull();
    expect(cleanRename('   ')).toBeNull();
    expect(cleanRename('\u0000')).toBeNull();
    // Whole characters, not UTF-16 halves.
    expect(cleanRename('\u{1F600}'.repeat(80))).toBe('\u{1F600}'.repeat(80));
  });
});

describe('isDefaultTitle', () => {
  it('is true only for the title a chat is made with', () => {
    expect(isDefaultTitle('New chat')).toBe(true);
    expect(isDefaultTitle(' New chat ')).toBe(true);
    expect(isDefaultTitle('New chat 2')).toBe(false);
  });
});
