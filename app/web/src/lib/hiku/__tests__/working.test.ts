import { describe, expect, it } from 'vitest';
import { HIKU_COPY, HIKU_WORKING_WORDS } from '../copy';
import type { HikuCachedDetail, HikuCachedMessage } from '../cache';
import {
  SLOW_AFTER_MS,
  STILL_AFTER_MS,
  WORD_REDUCED_MS,
  isSeriousText,
  isWaiting,
  nextWordChangeMs,
  plainReason,
  wordDelayMs,
  wordIndexAt,
  wordOrder,
  workingView,
} from '../working';

const at = '2026-12-15T10:00:00.000Z';
let n = 0;
const msg = (author: 'user' | 'hiku', body: string, kind: HikuCachedMessage['kind'] = 'text', local?: HikuCachedMessage['local']): HikuCachedMessage => ({
  id: `m${++n}`, seq: n, author, kind, body, card: null, turn_id: null, created_at: at, ...(local ? { local } : {}),
});
const detail = (messages: HikuCachedMessage[], turn: HikuCachedDetail['turn'] = null): HikuCachedDetail => ({
  conversation: { id: 'c1', title: 'x', kind: 'other', status: 'active', created_at: at, updated_at: at } as HikuCachedDetail['conversation'],
  messages, has_more: false, last_seq: n, turn, status: null, actions: [],
});

describe('the words (R70)', () => {
  it('about forty, all different, short, and none a claim that work is being done or about a person', () => {
    expect(HIKU_WORKING_WORDS.length).toBeGreaterThanOrEqual(38);
    expect(HIKU_WORKING_WORDS.length).toBeLessThanOrEqual(45);
    expect(new Set(HIKU_WORKING_WORDS).size).toBe(HIKU_WORKING_WORDS.length);
    for (const w of HIKU_WORKING_WORDS) {
      expect(w.length, w).toBeLessThanOrEqual(36);
      expect(w, w).not.toMatch(/…|\.\.\.$/);
      // No factual step (those are the server's labels) and nobody named.
      expect(w, w).not.toMatch(/\b(call|calling|dial|read|reading|check|checking|search|fetch|load|query|scor|candidate|agent|ashby|job|people|person|you|your|user|team|recruit|interview|christy|lexy)/i);
    }
  });
});

describe('word rotation', () => {
  it('a seeded order is a permutation, the same for the same seed', () => {
    const a = wordOrder(42);
    expect([...a].sort()).toEqual([...HIKU_WORKING_WORDS].sort());
    expect(wordOrder(42)).toEqual(a);
    expect(wordOrder(43)).not.toEqual(a);
  });

  it('each word stays 2 to 3 seconds; 8 under reduced motion', () => {
    for (let i = 0; i < 40; i += 1) {
      const d = wordDelayMs(7, i, false);
      expect(d).toBeGreaterThanOrEqual(2000);
      expect(d).toBeLessThan(3000);
      expect(wordDelayMs(7, i, true)).toBe(WORD_REDUCED_MS);
    }
  });

  it('walks forward with time, never back, and holds the last word (no repeats in one wait)', () => {
    let last = -1;
    for (let t = 0; t < 200_000; t += 250) {
      const i = wordIndexAt(t, 9, 40, false);
      expect(i).toBeGreaterThanOrEqual(last);
      last = i;
    }
    expect(last).toBe(39);
    expect(wordIndexAt(0, 9, 40, false)).toBe(0);
    expect(wordIndexAt(1999, 9, 40, false)).toBe(0);
    expect(wordIndexAt(3000, 9, 40, false)).toBe(1);
    expect(nextWordChangeMs(10_000_000, 9, 40, false)).toBeNull();
    expect(wordIndexAt(WORD_REDUCED_MS - 1, 9, 40, true)).toBe(0);
    expect(wordIndexAt(WORD_REDUCED_MS, 9, 40, true)).toBe(1);
  });
});

describe('what the row shows', () => {
  const base = { status: null, plain: null, stopping: false, canStop: true, elapsedMs: 0 };

  it('words while thinking; the true label when the server names the step', () => {
    expect(workingView(base)).toMatchObject({ mode: 'words', text: null, animate: true, note: null, spoken: HIKU_COPY.working });
    expect(workingView({ ...base, status: { kind: 'thinking' } }).mode).toBe('words');
    expect(workingView({ ...base, status: { kind: 'tool', label: 'Reading the agents' } })).toMatchObject({ mode: 'label', text: 'Reading the agents', animate: true });
  });

  it('a true label beats plain words; plain words beat the jokes', () => {
    expect(workingView({ ...base, plain: 'confirm', status: { kind: 'tool', label: 'Pausing the job' } }).text).toBe('Pausing the job');
    expect(workingView({ ...base, plain: 'confirm' })).toMatchObject({ mode: 'plain', text: HIKU_COPY.workingConfirm });
    expect(workingView({ ...base, plain: 'serious' })).toMatchObject({ mode: 'plain', text: HIKU_COPY.workingPlain });
    expect(workingView({ ...base, plain: 'after_error' })).toMatchObject({ mode: 'plain', text: HIKU_COPY.workingPlain });
  });

  it('queued and stopping are still, with what exists today', () => {
    expect(workingView({ ...base, status: { kind: 'queued', position: 2, text: "You're 2nd in line" } })).toMatchObject({ mode: 'queued', text: "You're 2nd in line", animate: false, spoken: "You're 2nd in line" });
    expect(workingView({ ...base, stopping: true })).toMatchObject({ mode: 'stopping', text: HIKU_COPY.workingStopping, animate: false });
  });

  it('"Still on it" after about 12 s, "longer than usual" with Stop after about 30 s', () => {
    expect(workingView({ ...base, elapsedMs: STILL_AFTER_MS - 1 }).note).toBeNull();
    expect(workingView({ ...base, elapsedMs: 14_200 }).note).toBe('Still on it · 14 s');
    const slow = workingView({ ...base, elapsedMs: SLOW_AFTER_MS + 4_000 });
    expect(slow.note).toBe('Taking longer than usual · 34 s. Stop is below if you need it.');
    expect(slow.spoken).toBe(HIKU_COPY.workingSlowSpoken(true));
    expect(workingView({ ...base, canStop: false, elapsedMs: SLOW_AFTER_MS }).note).toBe('Taking longer than usual · 30 s.');
    expect(workingView({ ...base, elapsedMs: 14_200 }).spoken).toBe(HIKU_COPY.working);
  });
});

describe('plain words when it matters', () => {
  it('serious requests', () => {
    for (const t of ['Halt all calling now', 'pause the Sales job', 'Resume calling', 'resume the job', 'resume it', 'calling resumed?', 'resuming now', 'put it live', 'Go live with the US job', 'go-live please', 'stop all calls', 'unpause it']) {
      expect(isSeriousText(t), t).toBe(true);
    }
    // A candidate's resume (the noun) keeps the playful words.
    for (const t of ['Who did Christy select today?', 'How are my agents doing this week?', 'deliver the report', 'is it alive?', 'What does her resume say?', 'Compare the resumes', 'Read the resume of the top candidate']) {
      expect(isSeriousText(t), t).toBe(false);
    }
  });

  it('a Confirm press and its turn, a serious message, and right after an error reply', () => {
    expect(plainReason(detail([msg('user', 'hello')]), { confirmPressed: true })).toBe('confirm');
    expect(plainReason(detail([msg('user', 'hello')], { id: 't1', state: 'queued' }), { confirmTurnId: 't1' })).toBe('confirm');
    expect(plainReason(detail([msg('user', 'hello')], { id: 't2', state: 'queued' }), { confirmTurnId: 't1' })).toBeNull();
    // Not yet: plain words, but never "Checking that it went through" (nothing was meant to run).
    expect(plainReason(detail([msg('user', 'hello')]), { confirmPressed: true, decision: 'decline' })).toBe('decline');
    expect(plainReason(detail([msg('user', 'hello')], { id: 't1', state: 'queued' }), { confirmTurnId: 't1', decision: 'decline' })).toBe('decline');
    expect(workingView({ status: null, plain: 'decline', stopping: false, canStop: true, elapsedMs: 0 })).toMatchObject({ mode: 'plain', text: HIKU_COPY.workingPlain });
    expect(plainReason(detail([msg('user', 'Pause the Sales job')]))).toBe('serious');
    expect(plainReason(detail([msg('user', 'hi'), msg('hiku', 'Something went wrong on my side.', 'error'), msg('user', 'try that again')]))).toBe('after_error');
    expect(plainReason(detail([msg('user', 'hi'), msg('hiku', 'Hello.'), msg('user', 'thanks')]))).toBeNull();
    expect(plainReason(detail([]))).toBeNull();
    expect(plainReason(null)).toBeNull();
  });
});

describe('when the row is up', () => {
  it('a message on its way, a queued or running turn, a Confirm press; not after the end or with the connection lost', () => {
    expect(isWaiting(detail([msg('user', 'x', 'text', { state: 'sending' })]))).toBe(true);
    expect(isWaiting(detail([msg('user', 'x', 'text', { state: 'failed', error: null })]))).toBe(false);
    expect(isWaiting(detail([msg('user', 'x')], { id: 't', state: 'queued' }))).toBe(true);
    expect(isWaiting(detail([msg('user', 'x')], { id: 't', state: 'running' }))).toBe(true);
    for (const state of ['awaiting_confirmation', 'done', 'failed', 'interrupted', 'cancelled'] as const) {
      expect(isWaiting(detail([msg('user', 'x')], { id: 't', state })), state).toBe(false);
    }
    expect(isWaiting(detail([msg('user', 'x')], { id: 't', state: 'running' }), { lostTouch: true })).toBe(false);
    expect(isWaiting(detail([msg('user', 'x')]), { confirmPressed: true })).toBe(true);
    expect(isWaiting(null)).toBe(false);
  });
});
