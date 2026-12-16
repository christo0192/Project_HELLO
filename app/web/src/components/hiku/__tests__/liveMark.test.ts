/**
 * The live mark's mood (review fix 3) and when the home's block under the buttons has settled (fix 10).
 */
import { describe, expect, it } from 'vitest';
import type { HikuCachedDetail, HikuCachedMessage } from '../../../lib/hiku/cache';
import { newestRunMood } from '../MessageList';
import { attentionSettled } from '../HikuHome';

const at = '2026-12-16T10:00:00.000Z';
let n = 0;
const msg = (over: Partial<HikuCachedMessage>): HikuCachedMessage => ({
  id: `m${++n}`, seq: n, author: 'hiku', kind: 'text', body: 'x', card: null, turn_id: 't', created_at: at, ...over,
});
const confirmCard = (id: string, state: string) => ({
  id, tool: 'ashby.enable_mapping', label: 'Go live', state,
  preview: { title: 'Ready to go live', facts: [{ label: 'Ashby job', value: 'Web' }] },
  preview_hash: 'h', expires_at: new Date(Date.parse(at) + 600_000).toISOString(),
});
const detail = (messages: HikuCachedMessage[], actions: HikuCachedDetail['actions'] = []): HikuCachedDetail => ({
  conversation: { id: 'c', title: 'x', kind: 'other', status: 'active', created_at: at } as HikuCachedDetail['conversation'],
  messages, has_more: false, last_seq: n, turn: null, status: null, actions,
});
const mood = (run: HikuCachedMessage[], arrived = true, actions: HikuCachedDetail['actions'] = []) => newestRunMood(detail(run, actions), run, arrived);

describe('newestRunMood', () => {
  it('a spark for a text or a normal card that arrived; idle when it was there already', () => {
    expect(mood([msg({})])).toBe('found');
    expect(mood([msg({})], false)).toBe('idle');
    expect(mood([msg({ kind: 'card', card: { type: 'report' } as never })])).toBe('found');
  });

  it('worried after an error, or a confirmation that failed or is unclear, arrived or not', () => {
    expect(mood([msg({ kind: 'error' })], false)).toBe('worried');
    for (const state of ['failed', 'unknown']) {
      const card = msg({ kind: 'card', body: null, card: confirmCard('a1', 'pending') as never });
      expect(mood([card, msg({})], false, [{ id: 'a1', state: state as never, expires_at: at }]), state).toBe('worried');
    }
  });

  it('idle for a notice, a system message, an expired or superseded card', () => {
    expect(mood([msg({ kind: 'notice' })])).toBe('idle');
    expect(mood([msg({ author: 'system', kind: 'text' })])).toBe('idle');
    for (const state of ['expired', 'superseded']) {
      expect(mood([msg({ kind: 'card', body: null, card: confirmCard('a2', state) as never })]), state).toBe('idle');
    }
  });

  it('a bloom when a confirmed action in the run went through', () => {
    const card = msg({ kind: 'card', body: null, card: confirmCard('a3', 'pending') as never });
    expect(mood([card, msg({ body: 'It is live now.' })], true, [{ id: 'a3', state: 'executed', expires_at: at }])).toBe('success');
  });
});

describe('attentionSettled', () => {
  it('waits for every part that is on; nothing to wait for when both are off', () => {
    expect(attentionSettled(false, false, 'pending', 'pending')).toBe(true);
    expect(attentionSettled(null, null, 'pending', 'pending')).toBe(false);
    expect(attentionSettled(true, false, 'pending', 'pending')).toBe(false);
    expect(attentionSettled(true, false, 'success', 'pending')).toBe(true);
    expect(attentionSettled(true, false, 'error', 'pending')).toBe(true);
    // Reads off, agents on: the agents' read decides.
    expect(attentionSettled(false, true, 'pending', 'pending')).toBe(false);
    expect(attentionSettled(false, true, 'pending', 'success')).toBe(true);
    expect(attentionSettled(true, true, 'success', 'pending')).toBe(false);
    expect(attentionSettled(true, true, 'success', 'error')).toBe(true);
  });
});
