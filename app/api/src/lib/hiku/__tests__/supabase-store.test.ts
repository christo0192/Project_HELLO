/**
 * The Supabase store against migration 0196, with no database: a recording fake client runs every
 * store method, and every RPC name, RPC argument name, table name and column name the store sends is
 * checked against the migration text (so a rename on either side cannot drift silently). Also: the
 * store never deletes, decides a pending action only through hiku_decide_pending_action, inserts
 * pending actions undecided only, moves them afterwards only confirmed -> executed | failed |
 * superseded (S4), and sanitises errors.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseHikuStore, HIKU_RPC_ARGS, HikuStoreError, type HikuStore } from '../store.js';
import { HIKU_MIGRATION_URL } from './helpers.js';

const MIGRATION = readFileSync(HIKU_MIGRATION_URL, 'utf8');

function parseTables(sql: string): Map<string, Set<string>> {
  const tables = new Map<string, Set<string>>();
  for (const match of sql.matchAll(/create table if not exists screening_v2\.(\w+) \(\n([\s\S]*?)\n\);/g)) {
    const columns = new Set<string>();
    for (const line of match[2].split('\n')) {
      const col = /^\s{2}([a-z_]+)\s+[a-z]/.exec(line);
      if (col && col[1] !== 'constraint') columns.add(col[1]);
    }
    tables.set(match[1], columns);
  }
  return tables;
}

function parseFunctions(sql: string): Map<string, { params: string[]; required: string[] }> {
  const fns = new Map<string, { params: string[]; required: string[] }>();
  for (const match of sql.matchAll(/create or replace function screening_v2\.(\w+)\(([\s\S]*?)\)\s*\nreturns/g)) {
    const parts = match[2].split(',').map((p) => p.trim()).filter(Boolean);
    const params = parts.map((p) => p.split(/\s+/)[0]);
    const required = parts.filter((p) => !/\sdefault\s/i.test(p)).map((p) => p.split(/\s+/)[0]);
    fns.set(match[1], { params, required });
  }
  return fns;
}

const TABLES = parseTables(MIGRATION);
const FUNCTIONS = parseFunctions(MIGRATION);

interface Op {
  table: string;
  kind: 'select' | 'insert' | 'update' | 'upsert' | 'delete';
  columns: string[];
  values: Record<string, unknown> | null;
  filters: Array<{ op: string; column: string; value: unknown }>;
}

const NOW = '2026-12-14T08:00:00.000Z';
const ROWS: Record<string, Record<string, unknown>> = {
  hiku_conversations: { id: 'c', owner_id: 'u', title: 'New chat', kind: 'other', status: 'active', last_seq: 3 },
  hiku_messages: { id: 'm', conversation_id: 'c', seq: 1, author: 'user', kind: 'text', body: 'x', card: null, turn_id: null, created_at: NOW },
  hiku_turns: { id: 't', conversation_id: 'c', user_id: 'u', trigger: 'message', state: 'queued', steps: 0, machine_id: 'm1', lease_until: NOW, cancel_requested_at: null, error_code: null, created_at: NOW, started_at: null, finished_at: null, model_reported: null, model_requested: 'claude-opus-5-6' },
  hiku_tool_calls: { id: 'tc', turn_id: 't', conversation_id: 'c', user_id: 'u', step: 1, idx: 0, tool: 'x.y', class: 'read', args: {}, args_hash: 'a'.repeat(64), state: 'ok', refusal_code: null, http_status: 200, result_summary: {}, label: 'x', started_at: NOW, finished_at: NOW },
  hiku_pending_actions: { id: 'pa', conversation_id: 'c', tool_call_id: 'tc', user_id: 'u', tool: 'x.y', args: {}, args_hash: 'a'.repeat(64), preview: {}, preview_hash: 'b'.repeat(64), state: 'confirmed', decided_by: 'button', expires_at: NOW, decided_at: NOW, result: null, created_at: NOW },
  hiku_reports: { data: { calls: 142 } },
  hiku_runtime_state: { singleton: true, halted: false, halted_reason: null, halted_at: null, login_state: 'ok', credential_expires_at: null, allowance_utilization: '0.5000', allowance_type: null, allowance_resets_at: null, allowance_using_overage: false, allowance_overage_status: null, allowance_observed_at: null },
  hiku_turn_steps: { turn_id: 't' },
};
const RPC_DATA: Record<string, unknown> = {
  hiku_append_message: [{ message_id: 'm', seq: 4, inserted: true }],
  hiku_enqueue_turn: 'queued',
  hiku_claim_turn_slot: 'claimed',
  hiku_renew_turn_lease: true,
  hiku_budget_usage: [{ day_start: NOW, day_end: NOW, user_steps: '2', user_cost_usd: '0.0400', global_steps: '5', global_cost_usd: '0.1000' }],
  hiku_decide_pending_action: 'confirmed',
};

function splitColumns(list: string): string[] {
  return list.split(',').map((c) => c.trim()).filter(Boolean);
}

function fakeClient(options: { insertError?: Record<string, { code: string; message: string }>; rpcError?: { code: string; message: string } } = {}) {
  const ops: Op[] = [];
  const rpcs: Array<{ name: string; args: Record<string, unknown> }> = [];

  function builder(table: string) {
    let op: Op | null = null;
    let single = false;
    let head = false;
    const start = (kind: Op['kind'], values: Record<string, unknown> | null, columns: string[] = []) => {
      op = { table, kind, columns: [...columns], values, filters: [] };
      ops.push(op);
    };
    const api: Record<string, unknown> = {
      select(cols = '*', opts?: { count?: string; head?: boolean }) {
        head = opts?.head === true;
        if (!op) start('select', null, splitColumns(cols));
        else op.columns.push(...splitColumns(cols));
        return api;
      },
      insert(values: Record<string, unknown>) { start('insert', values, Object.keys(values)); return api; },
      update(values: Record<string, unknown>) { start('update', values, Object.keys(values)); return api; },
      upsert(values: Record<string, unknown>, opts?: { onConflict?: string }) {
        start('upsert', values, [...Object.keys(values), ...splitColumns(opts?.onConflict ?? '')]);
        return api;
      },
      delete() { start('delete', null); return api; },
      maybeSingle() { single = true; return api; },
      single() { single = true; return api; },
      order(column: string, opts?: { ascending?: boolean }) { (op as Op).filters.push({ op: 'order', column, value: opts?.ascending ?? true }); return api; },
      limit(n: number) { (op as Op).filters.push({ op: 'limit', column: '', value: n }); return api; },
      then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
        try {
          const current = op as Op;
          const insertError = options.insertError?.[table];
          if (insertError && current.kind === 'insert') return Promise.resolve({ data: null, error: insertError }).then(resolve, reject);
          if (head) return Promise.resolve({ data: null, error: null, count: 2 }).then(resolve, reject);
          const row = ROWS[table] ?? {};
          const data = single ? row : [row];
          return Promise.resolve({ data, error: null }).then(resolve, reject);
        } catch (err) {
          return Promise.reject(err).then(resolve, reject);
        }
      },
    };
    for (const name of ['eq', 'neq', 'in', 'is', 'gt', 'gte', 'lt', 'lte']) {
      api[name] = (column: string, value: unknown) => {
        (op as Op).filters.push({ op: name, column, value });
        return api;
      };
    }
    return api;
  }

  const client = {
    from: (table: string) => builder(table),
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcs.push({ name, args });
      if (options.rpcError) return { data: null, error: options.rpcError };
      return { data: RPC_DATA[name], error: null };
    },
  };
  return { client: client as unknown as SupabaseClient, ops, rpcs };
}

async function exerciseEveryMethod(store: HikuStore): Promise<void> {
  await store.getConversation('c');
  await store.appendMessage({ conversationId: 'c', author: 'hiku', kind: 'text', body: 'x', card: { type: 'asks' }, turnId: 't', clientMessageId: null });
  await store.listRecentMessages('c', 30);
  await store.listRecentToolCalls('c', 60);
  await store.enqueueTurn({ turnId: 't', conversationId: 'c', userId: 'u', trigger: 'message', modelRequested: 'claude-opus-5-6', effortRequested: 'medium', promptSha: 'a'.repeat(64), machineId: 'm1', leaseSeconds: 90, queueMax: 10, userQueuedMax: 1 });
  await store.claimTurnSlot({ turnId: 't', machineId: 'm1', leaseSeconds: 90, globalMax: 2, userMax: 1 });
  await store.renewTurnLease({ turnId: 't', machineId: 'm1', leaseSeconds: 90 });
  await store.getTurn('t');
  await store.lastSessionModel('c', 't');
  await store.queuePosition('t');
  await store.updateTurnTotals('t', 'm1', { steps: 1, costEstimateUsd: 0.02, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, safetyStops: 0, modelReported: 'claude-opus-5-6' });
  await store.finishTurn({ turnId: 't', machineId: 'm1', state: 'done', errorCode: null });
  await store.requestTurnCancel('t');
  await store.insertStep({ turnId: 't', step: 1, userId: 'u', kind: 'model', isError: false, errorCode: null, modelReported: 'claude-opus-5-6', costEstimateUsd: 0.02, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, durationMs: 5, safetyStops: 0, allowanceUtilization: 0.4, allowanceType: 'five_hour', allowanceResetsAt: NOW, usingOverage: false, overageStatus: null });
  await store.insertToolCall({ id: 'tc', turnId: 't', conversationId: 'c', userId: 'u', step: 1, idx: 0, tool: 'x.y', class: 'read', args: {}, argsHash: 'a'.repeat(64), state: 'executing', refusalCode: null, label: 'x' });
  await store.finishToolCall({ id: 'tc', state: 'ok', httpStatus: 200, resultSummary: {} });
  await store.expireStalePendingActions('c');
  await store.insertPendingAction({ conversationId: 'c', toolCallId: 'tc', userId: 'u', tool: 'x.y', args: {}, argsHash: 'a'.repeat(64), preview: {}, previewHash: 'b'.repeat(64), expiresAt: NOW });
  await store.getRuntimeState();
  await store.setLoginState('ok');
  await store.setHalt('automatic: isolation_breach');
  await store.recordObservation({ utilization: 0.5, type: 'five_hour', resetsAt: NOW, usingOverage: false, overageStatus: null, credentialExpiresAt: NOW, observedAt: NOW });
  await store.budgetUsage('u', NOW);
  await store.countStepErrorsSince('model_mismatch', NOW);
  await store.interruptLapsedTurns();
  await store.markExecutingToolCallsUnknown(['t'], NOW);
  await store.expireOverduePendingActions();
  // S4: the confirmation protocol and the guards.
  await store.decidePendingAction({ actionId: 'pa', userId: 'u', decision: 'confirm', decidedBy: 'button', previewHash: 'b'.repeat(64) });
  await store.getPendingAction('pa');
  await store.getOpenPendingAction('c');
  await store.pendingActionsByIds(['pa', 'pa'], { conversationId: 'c', userId: 'u' });
  await store.listConversationActions('c', 'u', 20);
  await store.countUnresolvedActions('u');
  await store.claimPendingToolCall('tc');
  await store.finishPendingAction({ id: 'pa', state: 'executed', result: { status: 'executed' } });
  await store.listConfirmedWithoutResult('c', 'u');
  await store.finishPendingToolCall({ id: 'tc', state: 'ok', httpStatus: 200, resultSummary: { status: 'executed' }, verification: { status: 'verified', checks: [] } });
  await store.setToolCallVerification('tc', { status: 'verified', checks: [] });
  await store.listGroundingSources('c', NOW, 400);
  await store.countUserTurnErrorsSince('u', 'grounding_removed', NOW);
  await store.clearHalt();
}

describe('the migration parse is sane', () => {
  it('finds the ten tables and the functions', () => {
    expect([...TABLES.keys()].sort()).toEqual([
      'hiku_attachments', 'hiku_conversations', 'hiku_messages', 'hiku_pending_actions', 'hiku_reports', 'hiku_runtime_state',
      'hiku_test_windows', 'hiku_tool_calls', 'hiku_turn_steps', 'hiku_turns',
    ]);
    expect(TABLES.get('hiku_turns')?.has('cancel_requested_at')).toBe(true);
    expect(FUNCTIONS.get('hiku_claim_turn_slot')?.params).toEqual(['p_turn_id', 'p_machine', 'p_lease_seconds', 'p_global_max', 'p_user_max']);
    expect(FUNCTIONS.get('hiku_budget_usage')).toEqual({ params: ['p_user_id', 'p_at'], required: ['p_user_id'] });
  });
});

describe('createSupabaseHikuStore against 0196', () => {
  it('lastSessionModel: the chat\'s latest finished turn other than this one, its reported model else the requested one', async () => {
    const { client, ops } = fakeClient();
    const store = createSupabaseHikuStore(client, () => new Date(NOW));
    await expect(store.lastSessionModel('c', 'now')).resolves.toBe('claude-opus-5-6');
    const op = ops.find((o) => o.table === 'hiku_turns' && o.kind === 'select');
    expect(op?.columns).toEqual(['model_reported', 'model_requested']);
    expect(op?.filters).toEqual(expect.arrayContaining([
      { op: 'eq', column: 'conversation_id', value: 'c' },
      { op: 'in', column: 'state', value: ['done', 'awaiting_confirmation'] },
      { op: 'neq', column: 'id', value: 'now' },
      // The latest turn first, and only one row: removing either would read the wrong turn or the whole chat.
      { op: 'order', column: 'created_at', value: false },
      { op: 'limit', column: '', value: 1 },
    ]));
  });


  it('every RPC and every argument name exists in the migration, with every required argument sent', async () => {
    const { client, rpcs } = fakeClient();
    await exerciseEveryMethod(createSupabaseHikuStore(client, () => new Date(NOW)));
    const used = new Set(rpcs.map((r) => r.name));
    expect([...used].sort()).toEqual(Object.keys(HIKU_RPC_ARGS).sort());
    for (const { name, args } of rpcs) {
      const fn = FUNCTIONS.get(name);
      expect(fn, `function ${name} in 0196`).toBeDefined();
      for (const key of Object.keys(args)) expect(fn?.params, `${name}(${key})`).toContain(key);
      for (const key of fn?.required ?? []) expect(Object.keys(args), `${name} sends ${key}`).toContain(key);
      expect(Object.keys(args)).toEqual([...(HIKU_RPC_ARGS as Record<string, readonly string[]>)[name]]);
    }
    // S4: the only way a pending action is decided.
    expect(rpcs.find((r) => r.name === 'hiku_decide_pending_action')?.args).toEqual({
      p_action_id: 'pa', p_user_id: 'u', p_decision: 'confirm', p_decided_by: 'button', p_preview_hash: 'b'.repeat(64),
    });
  });

  it('a decline sends no hash; an unknown answer of the decide function is an error', async () => {
    const { client, rpcs } = fakeClient();
    const store = createSupabaseHikuStore(client, () => new Date(NOW));
    await store.decidePendingAction({ actionId: 'pa', userId: 'u', decision: 'decline', decidedBy: 'new_message', previewHash: 'b'.repeat(64) });
    expect(rpcs.at(-1)?.args).toMatchObject({ p_decision: 'decline', p_decided_by: 'new_message', p_preview_hash: null });
    const odd = fakeClient();
    (odd.client as unknown as { rpc: unknown }).rpc = async () => ({ data: 'executed', error: null });
    await expect(createSupabaseHikuStore(odd.client).decidePendingAction({ actionId: 'pa', userId: 'u', decision: 'confirm', decidedBy: 'button', previewHash: 'x' }))
      .rejects.toThrow(new HikuStoreError('hiku_store_decide_unknown_status'));
  });

  it('every table and column the store touches exists in the migration; it never deletes', async () => {
    const { client, ops } = fakeClient();
    await exerciseEveryMethod(createSupabaseHikuStore(client, () => new Date(NOW)));
    expect(ops.length).toBeGreaterThan(20);
    for (const op of ops) {
      const columns = TABLES.get(op.table);
      expect(columns, `table ${op.table}`).toBeDefined();
      for (const c of [...op.columns, ...op.filters.filter((f) => f.op !== 'limit').map((f) => f.column)]) {
        expect(columns?.has(c), `${op.table}.${c}`).toBe(true);
      }
      expect(op.kind).not.toBe('delete');
    }
  });

  it('pending actions: inserted undecided only; updated only pending -> expired by expiry, or confirmed -> executed | failed | superseded (the 0196 GUARD)', async () => {
    const { client, ops } = fakeClient();
    await exerciseEveryMethod(createSupabaseHikuStore(client, () => new Date(NOW)));
    const pending = ops.filter((o) => o.table === 'hiku_pending_actions');
    const insert = pending.find((o) => o.kind === 'insert');
    expect(Object.keys(insert?.values ?? {})).not.toEqual(expect.arrayContaining(['state']));
    for (const key of ['state', 'decided_by', 'decided_at', 'result']) expect(insert?.values).not.toHaveProperty(key);
    const updates = pending.filter((o) => o.kind === 'update');
    expect(updates.length).toBe(3);
    for (const update of updates) {
      if (update.values?.state === 'expired') {
        expect(update.values).toEqual({ state: 'expired', decided_by: 'expiry', decided_at: NOW });
        expect(update.filters).toContainEqual({ op: 'eq', column: 'state', value: 'pending' });
        expect(update.filters).toContainEqual({ op: 'lte', column: 'expires_at', value: NOW });
      } else {
        // The API's own move after a decision: never a decision column, only from confirmed.
        expect(['executed', 'failed', 'superseded']).toContain(update.values?.state);
        expect(Object.keys(update.values ?? {}).sort()).toEqual(['result', 'state']);
        expect(update.filters).toContainEqual({ op: 'eq', column: 'state', value: 'confirmed' });
      }
    }
  });

  it('a waiting tool call is finished only while pending_confirmation; a verification only on an ok call', async () => {
    const { client, ops } = fakeClient();
    await exerciseEveryMethod(createSupabaseHikuStore(client, () => new Date(NOW)));
    const calls = ops.filter((o) => o.table === 'hiku_tool_calls' && o.kind === 'update');
    const finish = calls.find((o) => o.values && 'verification' in o.values && 'state' in o.values);
    expect(finish?.filters).toContainEqual({ op: 'eq', column: 'state', value: 'pending_confirmation' });
    const verify = calls.find((o) => o.values && Object.keys(o.values).join() === 'verification');
    expect(verify?.filters).toContainEqual({ op: 'eq', column: 'state', value: 'ok' });
  });

  it('review M2 / F1 / F2: the claim is conditional; owner and chat scoping happen in SQL', async () => {
    const { client, ops } = fakeClient();
    const store = createSupabaseHikuStore(client, () => new Date(NOW));
    await store.claimPendingToolCall('tc');
    const claim = ops.find((o) => o.table === 'hiku_tool_calls' && o.kind === 'update');
    expect(claim?.values).toEqual({ state: 'executing', started_at: NOW, finished_at: null });
    expect(claim?.filters).toContainEqual({ op: 'eq', column: 'state', value: 'pending_confirmation' });
    await store.listConfirmedWithoutResult('c', 'u');
    const list = ops.filter((o) => o.table === 'hiku_pending_actions' && o.kind === 'select').at(-1);
    expect(list?.filters).toEqual(expect.arrayContaining([{ op: 'eq', column: 'user_id', value: 'u' }, { op: 'eq', column: 'conversation_id', value: 'c' }]));
    await store.pendingActionsByIds(['pa'], { conversationId: 'c', userId: 'u' });
    const byIds = ops.filter((o) => o.table === 'hiku_pending_actions' && o.kind === 'select').at(-1);
    expect(byIds?.filters).toEqual(expect.arrayContaining([{ op: 'eq', column: 'user_id', value: 'u' }, { op: 'eq', column: 'conversation_id', value: 'c' }]));
  });

  it('clearing the halt only matches a halted row and never touches anything else', async () => {
    const { client, ops } = fakeClient();
    await createSupabaseHikuStore(client, () => new Date(NOW)).clearHalt();
    const update = ops.find((o) => o.table === 'hiku_runtime_state' && o.kind === 'update');
    expect(update?.values).toEqual({ halted: false, halted_reason: null, halted_at: null, halted_by: null, updated_at: NOW });
    expect(update?.filters).toContainEqual({ op: 'eq', column: 'halted', value: true });
  });

  it('turn writes are fenced by the machine id and the active states', async () => {
    const { client, ops } = fakeClient();
    await exerciseEveryMethod(createSupabaseHikuStore(client, () => new Date(NOW)));
    const finish = ops.find((o) => o.table === 'hiku_turns' && o.kind === 'update' && o.values?.finished_at && o.values?.state === 'done');
    expect(finish?.filters).toContainEqual({ op: 'eq', column: 'machine_id', value: 'm1' });
    expect(finish?.filters).toContainEqual({ op: 'in', column: 'state', value: ['queued', 'running'] });
    const sweep = ops.find((o) => o.table === 'hiku_turns' && o.values?.state === 'interrupted');
    expect(sweep?.filters).toContainEqual({ op: 'in', column: 'state', value: ['queued', 'running'] }); // R26: queued too
  });

  it('parses rows, numeric strings included', async () => {
    const { client } = fakeClient();
    const store = createSupabaseHikuStore(client, () => new Date(NOW));
    expect(await store.budgetUsage('u', NOW)).toMatchObject({ userSteps: 2, userCostUsd: 0.04, globalSteps: 5, globalCostUsd: 0.1 });
    expect((await store.getRuntimeState()).allowanceUtilization).toBe(0.5);
    expect(await store.appendMessage({ conversationId: 'c', author: 'hiku', kind: 'text', body: 'x' })).toEqual({ messageId: 'm', seq: 4, inserted: true });
    expect(await store.queuePosition('t')).toBe(3);
  });

  it('a duplicate tool call answers the stored row; a duplicate pending card answers pending_exists', async () => {
    const { client, ops } = fakeClient({
      insertError: { hiku_tool_calls: { code: '23505', message: 'duplicate key value violates unique constraint "uq_hiku_tool_calls_position"' }, hiku_pending_actions: { code: '23505', message: 'dup' } },
    });
    const store = createSupabaseHikuStore(client, () => new Date(NOW));
    const r = await store.insertToolCall({ id: 'tc2', turnId: 't', conversationId: 'c', userId: 'u', step: 1, idx: 0, tool: 'x.y', class: 'read', args: {}, argsHash: 'a'.repeat(64), state: 'executing', refusalCode: null, label: 'x' });
    expect(r.inserted).toBe(false);
    expect(r.row.id).toBe('tc');
    const lookup = ops.filter((o) => o.table === 'hiku_tool_calls' && o.kind === 'select').at(-1);
    expect(lookup?.filters.map((f) => f.column)).toEqual(['turn_id', 'step', 'idx']);
    expect(await store.insertPendingAction({ conversationId: 'c', toolCallId: 'tc', userId: 'u', tool: 'x.y', args: {}, argsHash: 'a'.repeat(64), preview: {}, previewHash: 'b'.repeat(64), expiresAt: NOW })).toEqual({ ok: false, reason: 'pending_exists' });
  });

  it('the sweep updates many turns in batches of at most 100 ids (scale guard)', async () => {
    const { client, ops } = fakeClient();
    const store = createSupabaseHikuStore(client, () => new Date(NOW));
    const ids = Array.from({ length: 250 }, (_, i) => `turn-${i}`);
    await store.markExecutingToolCallsUnknown(ids, NOW);
    const batches = ops.filter((o) => o.table === 'hiku_tool_calls' && o.kind === 'update' && o.filters.some((f) => f.op === 'in'));
    expect(batches.map((b) => (b.filters.find((f) => f.op === 'in')?.value as string[]).length)).toEqual([100, 100, 50]);
    expect(batches.flatMap((b) => b.filters.find((f) => f.op === 'in')?.value as string[])).toEqual(ids);
  });

  it('a step is a plain insert and a duplicate is an explicit error (review F2)', async () => {
    const { client, ops } = fakeClient({ insertError: { hiku_turn_steps: { code: '23505', message: 'duplicate' } } });
    const store = createSupabaseHikuStore(client, () => new Date(NOW));
    await expect(store.insertStep({ turnId: 't', step: 1, userId: 'u', kind: 'model', isError: false, errorCode: null, modelReported: null, costEstimateUsd: 0.1, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, durationMs: null, safetyStops: 0, allowanceUtilization: null, allowanceType: null, allowanceResetsAt: null, usingOverage: null, overageStatus: null }))
      .rejects.toThrow(new HikuStoreError('hiku_store_step_duplicate'));
    expect(ops.some((o) => o.table === 'hiku_turn_steps' && o.kind === 'upsert')).toBe(false);
  });

  it('a tool call is finished only while it is executing (review MUST 1)', async () => {
    const { client, ops } = fakeClient();
    const store = createSupabaseHikuStore(client, () => new Date(NOW));
    expect(await store.finishToolCall({ id: 'tc', state: 'ok' })).toBe(true);
    const finish = ops.find((o) => o.table === 'hiku_tool_calls' && o.kind === 'update');
    expect(finish?.filters).toContainEqual({ op: 'eq', column: 'state', value: 'executing' });
  });

  it('errors are sanitised: stable codes, never the database message', async () => {
    const secretish = 'relation "screening_v2.hiku_messages" row (body)=(private words)';
    const archived = createSupabaseHikuStore(fakeClient({ rpcError: { code: '55000', message: secretish } }).client);
    await expect(archived.appendMessage({ conversationId: 'c', author: 'user', kind: 'text', body: 'x' })).rejects.toThrow(new HikuStoreError('hiku_conversation_archived'));
    const other = createSupabaseHikuStore(fakeClient({ rpcError: { code: 'XX000', message: secretish } }).client);
    try {
      await other.enqueueTurn({ turnId: 't', conversationId: 'c', userId: 'u', trigger: 'message', modelRequested: 'm', effortRequested: 'medium', promptSha: 'a'.repeat(64), machineId: 'm1', leaseSeconds: 90, queueMax: 10, userQueuedMax: 1 });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toBe('hiku_store_enqueue_turn');
      expect(String((err as Error).stack)).not.toContain('private words');
    }
  });
});
