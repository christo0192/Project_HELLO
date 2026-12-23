/**
 * Reply feedback, the pure parts (lib/hiku/feedback.ts): which messages can be rated, when the controls stay
 * hidden, the cache edit a stored rating makes, and how a note is cleaned.
 */
import { describe, expect, it } from 'vitest';
import type { HikuCachedDetail, HikuCachedMessage } from '../cache';
import { cleanNote, isRateableReply, isReplyBeingWritten, newestRateableId, withRating } from '../feedback';

const T0 = '2026-12-23T06:30:00.000Z';

const msg = (seq: number, over: Partial<HikuCachedMessage> = {}): HikuCachedMessage => ({
  id: `m${seq}`, seq, author: 'hiku', kind: 'text', body: `Reply ${seq}`, card: null, turn_id: 't1', created_at: T0, ...over,
});

const detail = (messages: HikuCachedMessage[], turn: HikuCachedDetail['turn'] = { id: 't1', state: 'done' }): HikuCachedDetail => ({
  conversation: { id: 'c1', title: 'A chat', kind: 'question', status: 'active', created_at: T0, last_message_at: T0 },
  messages, has_more: false, last_seq: messages.length, turn, status: null, actions: [],
});

describe('isRateableReply', () => {
  it('is a stored Hiku text reply with words, and nothing else', () => {
    expect(isRateableReply(msg(1))).toBe(true);
    expect(isRateableReply(msg(1, { author: 'user' }))).toBe(false);
    expect(isRateableReply(msg(1, { author: 'system' }))).toBe(false);
    expect(isRateableReply(msg(1, { kind: 'card' }))).toBe(false);
    expect(isRateableReply(msg(1, { kind: 'notice' }))).toBe(false);
    expect(isRateableReply(msg(1, { kind: 'error' }))).toBe(false);
    expect(isRateableReply(msg(1, { body: '   ' }))).toBe(false);
    expect(isRateableReply(msg(1, { body: null }))).toBe(false);
    expect(isRateableReply(msg(1, { local: { state: 'sending' } }))).toBe(false);
  });
});

describe('isReplyBeingWritten', () => {
  it('is false when no turn is active', () => {
    expect(isReplyBeingWritten(detail([msg(1)]), msg(1))).toBe(false);
    expect(isReplyBeingWritten(detail([msg(1)], null), msg(1))).toBe(false);
    for (const state of ['done', 'failed', 'interrupted', 'cancelled', 'awaiting_confirmation'] as const) {
      expect(isReplyBeingWritten(detail([msg(1)], { id: 't1', state }), msg(1)), state).toBe(false);
    }
  });

  it('is true for the active turn\'s own replies and for one with no turn, false for an older turn\'s', () => {
    for (const state of ['queued', 'running'] as const) {
      const d = detail([msg(1, { turn_id: 't0' }), msg(2, { turn_id: 't1' }), msg(3, { turn_id: null })], { id: 't1', state });
      expect(isReplyBeingWritten(d, d.messages[0])).toBe(false);
      expect(isReplyBeingWritten(d, d.messages[1])).toBe(true);
      expect(isReplyBeingWritten(d, d.messages[2])).toBe(true);
    }
  });
});

describe('newestRateableId', () => {
  it('is the newest whole Hiku reply, skipping ours, cards and a reply still being written', () => {
    const d = detail([msg(1), msg(2, { author: 'user' }), msg(3, { turn_id: 't9' }), msg(4, { kind: 'card' })], { id: 't9', state: 'running' });
    expect(newestRateableId(d)).toBe('m1');
    expect(newestRateableId(detail([msg(1), msg(2, { author: 'user' }), msg(3, { kind: 'notice' })]))).toBe('m1');
    expect(newestRateableId(detail([msg(1, { author: 'user' })]))).toBeNull();
    expect(newestRateableId(detail([]))).toBeNull();
  });
});

describe('withRating', () => {
  it('sets a rating and its note on one message, as a new object', () => {
    const d = detail([msg(1), msg(2)]);
    const next = withRating(d, 'm2', 'down', 'Wrong job');
    expect(next).not.toBe(d);
    expect(next.messages[1]).toMatchObject({ rating: 'down', rating_note: 'Wrong job' });
    expect(next.messages[0]).toBe(d.messages[0]);
    expect(d.messages[1].rating).toBeUndefined();
  });

  it('drops the note unless it is "not helpful", clears with null, and leaves the chat alone for an unknown message', () => {
    const d = withRating(detail([msg(1)]), 'm1', 'down', 'Wrong job');
    expect(withRating(d, 'm1', 'up', 'ignored').messages[0]).toMatchObject({ rating: 'up', rating_note: null });
    expect(withRating(d, 'm1', null, null).messages[0]).toMatchObject({ rating: null, rating_note: null });
    expect(withRating(d, 'nope', 'up', null)).toBe(d);
  });
});

describe('cleanNote', () => {
  it('collapses whitespace to single spaces and trims', () => {
    expect(cleanNote('  It named   the wrong\nweek.\t')).toBe('It named the wrong week.');
    expect(cleanNote('   ')).toBe('');
  });
});
