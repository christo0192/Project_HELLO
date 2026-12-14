/**
 * The cached chat (design 8.5): events are written in, not refetched; an optimistic message becomes the
 * stored one when the send answers; a fresh read keeps unsent messages and the decisions made here.
 */
import { describe, expect, it } from 'vitest';
import {
  addOptimistic,
  applyEvents,
  declinePendingLocally,
  emptyDetail,
  failOptimistic,
  fromDetailResponse,
  maxSeq,
  resolveOptimistic,
  turnActive,
  type HikuCachedDetail,
} from '../cache';
import { afterSend } from '../queries';
import type { HikuConversationDetailResponse, HikuMessage } from '../types';

const conversation = { id: 'c1', title: 'T', kind: 'setup_christy' as const, status: 'active' as const, created_at: '', last_message_at: '' };
const base: HikuCachedDetail = emptyDetail(conversation);

const msg = (seq: number, over: Partial<HikuMessage> = {}): HikuMessage => ({
  id: `m${seq}`, seq, author: 'hiku', kind: 'text', body: `b${seq}`, card: null, turn_id: 't1', created_at: '2026-12-14T06:30:00Z', ...over,
});

const read = (over: Partial<HikuConversationDetailResponse> = {}): HikuConversationDetailResponse => ({
  conversation, messages: [msg(1)], has_more: false, last_seq: 1, turn: null, pending_action: null, ...over,
});

describe('hiku cache', () => {
  it('a chat read becomes the page shape: status beside the turn, the pending action as a state', () => {
    const d = fromDetailResponse(
      read({
        turn: { id: 't1', state: 'running', status: { kind: 'tool', label: 'Reading the agents' } },
        pending_action: { id: 'a1', tool: 'ashby.enable_mapping', expires_at: 'x' },
        last_seq: 9,
      }),
    );
    expect(d.turn).toEqual({ id: 't1', state: 'running' });
    expect(d.status).toEqual({ kind: 'tool', label: 'Reading the agents' });
    expect(d.actions).toEqual([{ id: 'a1', state: 'pending', expires_at: 'x' }]);
    expect(maxSeq(d)).toBe(9);
    expect(turnActive(d)).toBe(true);
  });

  it('the send answer turns the optimistic message into the stored one and queues the turn', () => {
    let d = addOptimistic(fromDetailResponse(read()), 'cm-1', 'hello', 'now');
    expect(d.messages.map((m) => m.local?.state ?? 'stored')).toEqual(['stored', 'sending']);
    expect(maxSeq(d)).toBe(1);
    d = afterSend(d, 'cm-1', { status: 'queued', duplicate: false, turn_id: 't2', message: { id: 'm2', seq: 2 } });
    expect(d.messages.map((m) => [m.id, m.seq, m.body, Boolean(m.local)])).toEqual([
      ['m1', 1, 'b1', false],
      ['m2', 2, 'hello', false],
    ]);
    expect(d.turn).toEqual({ id: 't2', state: 'queued' });
    expect(maxSeq(d)).toBe(2);
    // The same message delivered again by the poll replaces, never duplicates.
    d = applyEvents(d, [{ type: 'message', message: msg(2, { author: 'user', body: 'hello' }) }]).detail;
    expect(d.messages).toHaveLength(2);
  });

  it('a duplicate answer (already answered) resolves the message and starts nothing', () => {
    const d = afterSend(addOptimistic(base, 'cm-9', 'again', 'now'), 'cm-9', { status: 'duplicate', duplicate: true, turn_id: null, message: { id: 'm5', seq: 5 } });
    expect(d.messages.map((m) => m.id)).toEqual(['m5']);
    expect(d.turn).toBeNull();
    expect(resolveOptimistic(d, 'cm-9', { id: 'm5', seq: 5 }).messages).toHaveLength(1);
  });

  it('a failed send stays with its client id; a retry with the same id replaces it, never duplicates it', () => {
    let d = failOptimistic(addOptimistic(base, 'cm-2', 'again', 'now'), 'cm-2', 'Not today');
    expect(d.messages[0].local).toEqual({ state: 'failed', error: 'Not today' });
    d = addOptimistic(d, 'cm-2', 'again', 'now');
    expect(d.messages).toHaveLength(1);
    expect(d.messages[0].local?.state).toBe('sending');
  });

  it('status events overwrite each other; turn_end clears the status and ends the turn; the answer turn and cursor apply', () => {
    const running = { ...base, turn: { id: 't1', state: 'running' as const } };
    const a = applyEvents(running, [{ type: 'status', status: { kind: 'thinking' } }], { last_seq: 4, turn: { id: 't1', state: 'running' } });
    expect(a.detail.status).toEqual({ kind: 'thinking' });
    expect(a.detail.last_seq).toBe(4);
    expect(a.ended).toBe(false);
    const b = applyEvents(a.detail, [{ type: 'message', message: msg(5) }, { type: 'turn_end', turn_id: 't1', state: 'done' }]);
    expect(b.ended).toBe(true);
    expect(b.detail.status).toBeNull();
    expect(turnActive(b.detail)).toBe(false);
  });

  it('a confirmation card is a pending card, and its action is pending', () => {
    const r = applyEvents(base, [
      {
        type: 'message',
        message: msg(4, {
          kind: 'card',
          card: { type: 'confirm', pending_action_id: 'a1', tool_call_id: 'c', tool: 't', label: 'Go live', preview: { kind: 'go_live', facts: [] }, preview_hash: 'h', expires_at: 'x' },
        }),
      },
    ]);
    expect(r.pendingCard).toBe(true);
    expect(r.detail.actions).toEqual([{ id: 'a1', state: 'pending', expires_at: 'x' }]);
  });

  it('a new message puts a pending card aside locally, and a fresh read keeps that decision and our unsent words', () => {
    const declined = declinePendingLocally({ ...base, actions: [{ id: 'a1', state: 'pending', expires_at: 'x' }] }, 'now');
    expect(declined.actions[0]).toMatchObject({ state: 'declined', decided_by: 'new_message' });
    const held = addOptimistic(declined, 'cm-3', 'typing', 'now');
    const fresh = fromDetailResponse(read(), held);
    expect(fresh.messages.map((m) => m.body)).toEqual(['b1', 'typing']);
    expect(fresh.actions[0]).toMatchObject({ id: 'a1', state: 'declined' });
  });
});
