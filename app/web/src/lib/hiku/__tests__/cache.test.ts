/**
 * The cached chat (design 8.5): events are written in, not refetched; an optimistic message becomes the
 * stored one when the send answers; a fresh read keeps unsent messages, client ids and the decisions made
 * here; an older turn never overwrites a newer one; a pending card ends "Thinking…".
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
  messageKey,
  resolveOptimistic,
  turnActive,
  type HikuCachedDetail,
} from '../cache';
import { activeTurnKey, afterSend } from '../queries';
import type { HikuConversationDetailResponse, HikuMessage, HikuPendingCard } from '../types';

const conversation = { id: 'c1', title: 'T', kind: 'setup_christy' as const, status: 'active' as const, created_at: '', last_message_at: '' };
const base: HikuCachedDetail = emptyDetail(conversation);

const msg = (seq: number, over: Partial<HikuMessage> = {}): HikuMessage => ({
  id: `m${seq}`, seq, author: 'hiku', kind: 'text', body: `b${seq}`, card: null, turn_id: 't1', created_at: '2026-12-14T06:30:00Z', ...over,
});

const card = (over: Partial<HikuPendingCard> = {}): HikuPendingCard => ({
  id: 'a1', tool: 'ashby.enable_mapping', label: 'Go live', preview: { title: 'Ready to go live' }, preview_hash: 'h',
  expires_at: '2026-12-14T06:40:00Z', state: 'pending', ...over,
});

const read = (over: Partial<HikuConversationDetailResponse> = {}): HikuConversationDetailResponse => ({
  conversation, messages: [msg(1)], has_more: false, last_seq: 1, turn: null, pending_action: null, ...over,
});

describe('hiku cache', () => {
  it('a chat read becomes the page shape: status beside the turn, the pending card as a state', () => {
    const d = fromDetailResponse(
      read({ turn: { id: 't1', state: 'running', status: { kind: 'tool', label: 'Reading the agents' } }, pending_action: card(), last_seq: 9 }),
    );
    expect(d.turn).toEqual({ id: 't1', state: 'running' });
    expect(d.status).toEqual({ kind: 'tool', label: 'Reading the agents' });
    expect(d.actions).toEqual([{ id: 'a1', state: 'pending', expires_at: '2026-12-14T06:40:00Z' }]);
    expect(maxSeq(d)).toBe(9);
    expect(turnActive(d)).toBe(true);
    expect(activeTurnKey(d)).toBe('t1:running');
  });

  it('the send answer turns the optimistic message into the stored one, keeps its key, queues the turn', () => {
    let d = addOptimistic(fromDetailResponse(read()), 'cm-1', 'hello', 'now');
    const keyBefore = messageKey(d.messages[1]);
    expect(keyBefore).toBe('cm-1');
    d = afterSend(d, 'cm-1', { status: 'queued', duplicate: false, turn_id: 't2', message: { id: 'm2', seq: 2 } });
    expect(d.messages.map((m) => [m.id, m.seq, m.body, Boolean(m.local)])).toEqual([
      ['m1', 1, 'b1', false],
      ['m2', 2, 'hello', false],
    ]);
    expect(messageKey(d.messages[1])).toBe(keyBefore);
    expect(d.turn).toEqual({ id: 't2', state: 'queued' });
    // The same message delivered by the poll, then a fresh read: the key never changes.
    d = applyEvents(d, [{ type: 'message', message: msg(2, { author: 'user', body: 'hello' }) }]).detail;
    expect(d.messages).toHaveLength(2);
    expect(messageKey(d.messages[1])).toBe(keyBefore);
    d = fromDetailResponse(read({ messages: [msg(1), msg(2, { author: 'user', body: 'hello' })], last_seq: 2 }), d);
    expect(messageKey(d.messages[1])).toBe(keyBefore);
  });

  it('a pending card is put aside only when the send was taken', () => {
    const withCard = fromDetailResponse(read({ pending_action: card() }));
    const sending = addOptimistic(withCard, 'cm-5', 'more', 'now');
    expect(sending.actions[0].state).toBe('pending');
    const refused = failOptimistic(sending, 'cm-5', 'busy');
    expect(refused.actions[0].state).toBe('pending');
    const taken = afterSend(sending, 'cm-5', { status: 'queued', duplicate: false, turn_id: 't3', message: { id: 'm9', seq: 9 } });
    expect(taken.actions[0]).toMatchObject({ state: 'declined', decided_by: 'new_message' });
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

  it('an older turn never overwrites a newer queued or running turn', () => {
    const newer = { ...base, turn: { id: 't-new', state: 'queued' as const } };
    const a = applyEvents(newer, [{ type: 'turn_end', turn_id: 't-old', state: 'done' }]);
    expect(a.detail.turn).toEqual({ id: 't-new', state: 'queued' });
    expect(a.ended).toBe(false);
    const b = applyEvents(newer, [], { turn: { id: 't-old', state: 'done' } });
    expect(b.detail.turn).toEqual({ id: 't-new', state: 'queued' });
    // A newer active turn from the server is taken.
    const c = applyEvents(newer, [], { turn: { id: 't-newer', state: 'running' } });
    expect(c.detail.turn).toEqual({ id: 't-newer', state: 'running' });
  });

  it('a confirmation card is a pending card; the running turn waits for the user (no Thinking, no Stop)', () => {
    const running = { ...base, turn: { id: 't1', state: 'running' as const }, status: { kind: 'thinking' as const } };
    const r = applyEvents(running, [{ type: 'message', message: msg(4, { kind: 'card', card: card() }) }]);
    expect(r.pendingCard).toBe(true);
    expect(r.detail.actions).toEqual([{ id: 'a1', state: 'pending', expires_at: '2026-12-14T06:40:00Z' }]);
    expect(r.detail.turn).toEqual({ id: 't1', state: 'awaiting_confirmation' });
    expect(r.detail.status).toBeNull();
    expect(activeTurnKey(r.detail)).toBeNull();
  });

  it('an unknown card is not a pending card; a later settle (event or fresh read) replaces it', () => {
    const r = applyEvents(base, [{ type: 'message', message: msg(4, { kind: 'card', card: card({ state: 'unknown' }) }) }]);
    expect(r.pendingCard).toBe(false);
    expect(r.detail.actions).toEqual([{ id: 'a1', state: 'unknown', expires_at: '2026-12-14T06:40:00Z' }]);
    const held: HikuCachedDetail = { ...base, actions: [{ id: 'a1', state: 'unknown', expires_at: 'x', message: 'Not told yet.' }] };
    // The same unknown again keeps the server sentence the confirm answer gave.
    const same = applyEvents(held, [{ type: 'message', message: msg(5, { kind: 'card', card: card({ state: 'unknown' }) }) }]);
    expect(same.detail.actions[0].message).toBe('Not told yet.');
    const settled = applyEvents(held, [{ type: 'message', message: msg(6, { kind: 'card', card: card({ state: 'executed' }) }) }]);
    expect(settled.detail.actions[0].state).toBe('executed');
    const read = fromDetailResponse(
      { conversation, messages: [msg(4, { kind: 'card', card: card({ state: 'failed' }) })], has_more: false, last_seq: 4, turn: null, pending_action: null },
      held,
    );
    expect(read.actions).toEqual([{ id: 'a1', state: 'failed', expires_at: '2026-12-14T06:40:00Z' }]);
  });

  it('already_done (only the confirm answer says so) survives the server\'s failed card, by event or by a fresh read', () => {
    const held: HikuCachedDetail = { ...base, actions: [{ id: 'a1', state: 'already_done', expires_at: 'x', message: 'That job is already live.' }] };
    const event = applyEvents(held, [{ type: 'message', message: msg(5, { kind: 'card', card: card({ state: 'failed' }) }) }]);
    expect(event.detail.actions).toEqual(held.actions);
    const fresh = fromDetailResponse(
      { conversation, messages: [msg(4, { kind: 'card', card: card({ state: 'failed' }) })], has_more: false, last_seq: 4, turn: null, pending_action: null },
      held,
    );
    expect(fresh.actions).toEqual(held.actions);
    // Without this page's answer (a reload), the read's failed is all there is.
    expect(fromDetailResponse({ conversation, messages: [msg(4, { kind: 'card', card: card({ state: 'failed' }) })], has_more: false, last_seq: 4, turn: null, pending_action: null }).actions).toEqual([
      { id: 'a1', state: 'failed', expires_at: '2026-12-14T06:40:00Z' },
    ]);
    // Any other settled state from the server still replaces it.
    expect(applyEvents(held, [{ type: 'message', message: msg(6, { kind: 'card', card: card({ state: 'executed' }) }) }]).detail.actions[0].state).toBe('executed');
  });

  it('the engine-shaped confirm card is read too', () => {
    const r = applyEvents(base, [
      {
        type: 'message',
        message: msg(4, {
          kind: 'card',
          card: { type: 'confirm', pending_action_id: 'a2', tool_call_id: 'c', tool: 't', label: 'Go live', preview: {}, preview_hash: 'h', expires_at: '2026-12-14T06:40:00Z' } as never,
        }),
      },
    ]);
    expect(r.detail.actions).toEqual([{ id: 'a2', state: 'pending', expires_at: '2026-12-14T06:40:00Z' }]);
  });

  it('a local decision survives a fresh read; the read names the pending card', () => {
    const declined = declinePendingLocally({ ...base, actions: [{ id: 'a1', state: 'pending', expires_at: 'x' }] }, 'now');
    expect(declined.actions[0]).toMatchObject({ state: 'declined', decided_by: 'new_message' });
    const held = addOptimistic(declined, 'cm-3', 'typing', 'now');
    const fresh = fromDetailResponse(read(), held);
    expect(fresh.messages.map((m) => m.body)).toEqual(['b1', 'typing']);
    expect(fresh.actions[0]).toMatchObject({ id: 'a1', state: 'declined' });
    const again = fromDetailResponse(read({ pending_action: card({ id: 'a9' }) }), fresh);
    expect(again.actions.map((a) => [a.id, a.state])).toEqual([
      ['a1', 'declined'],
      ['a9', 'pending'],
    ]);
  });
});
