/**
 * Tests for the adversarial review of S3.1 (PR #590): MUST 1-5 and follow-ups F1-F10.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { checkAdmission } from '../budget.js';
import { BrainDriver } from '../brain-driver.js';
import type { HikuStepInput } from '../driver.js';
import { failedStepCost } from '../engine.js';
import { HIKU_TEXT } from '../messages.js';
import { MemoryHikuStore } from '../memory-store.js';
import { cleanText, hasBadText, pgJsonbOctets } from '../pg-limits.js';
import { redactForHiku } from '../redact.js';
import { CUT_MARKER, escapeText, renderStepInput } from '../render.js';
import { scriptedFailure, scriptedSuccess } from '../scripted-driver.js';
import { DEFAULT_RUNTIME_STATE } from '../store.js';
import { sweepHiku } from '../sweeper.js';
import { normalizeModelText } from '../text.js';
import {
  executeToolCall,
  HikuToolRegistry,
  HikuTurnToolLimits,
  storedArgs,
  storedSummary,
  type HikuToolDefinition,
} from '../tools/registry.js';
import { deferred, fakeTools, hikuTestConfig, MAPPING_ID, newToolState, reply, setup, USER_ID, viewerOnlyRead } from './helpers.js';

const AT = String.fromCharCode(64);
const FW_AT = String.fromCharCode(0xff20);

async function waitUntil(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitUntil timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('MUST 1: a renewal that hangs cannot keep a turn writing (R29)', () => {
  it('the clock passing the lease stops the turn: no tool finish, no further step, no message, lease_lost', async () => {
    let offset = 0;
    const t = setup({
      clock: () => Date.now() + offset,
      timing: { renewEveryMs: 20, renewTimeoutMs: 20 },
      outcomes: [reply('', { tool_calls: [{ tool: 'test.slow_read', args: {} }] }), reply('a second step that must never run')],
    });
    t.store.renewTurnLease = () => new Promise<boolean>(() => undefined); // hangs forever
    const gate = deferred();
    t.toolState.slowGate = gate.promise;
    t.toolState.slowStarted = () => {
      offset += 200_000; // past the 90 s lease
      setTimeout(gate.resolve, 80);
    };
    const outcome = await t.send('go');
    expect(outcome.state).toBe('lease_lost');
    expect(t.driver.calls).toHaveLength(1);
    expect(t.store.toolCalls[0].state).toBe('executing');
    expect(t.hikuMessages()).toHaveLength(0);
    // The sweeper then closes it; nothing from the engine lands after its notice.
    t.store.turnRecord(outcome.turnId)!.leaseUntil = new Date(Date.now() - 1).toISOString();
    await sweepHiku({ store: t.store });
    await sleep(50);
    expect(t.store.toolCalls[0].state).toBe('unknown_outcome');
    expect(t.lastMessage()).toMatchObject({ kind: 'notice', body: HIKU_TEXT.interrupted });
    expect(t.store.turnRecord(outcome.turnId)?.state).toBe('interrupted');
  });

  it('renewal timeouts count as failures: two in a row lose the lease and abort the step', async () => {
    const t = setup({ timing: { renewEveryMs: 20, renewTimeoutMs: 15 } });
    t.store.renewTurnLease = () => new Promise<boolean>(() => undefined);
    t.driver.push((input: HikuStepInput) => new Promise((resolve) => input.signal.addEventListener('abort', () => resolve(scriptedFailure('cancelled')))));
    const outcome = await t.send('go');
    expect(outcome.state).toBe('lease_lost');
    expect(t.store.steps).toHaveLength(0);
  });

  it('a turn finish that answers false is a lost lease: no turn_end, result lease_lost', async () => {
    const t = setup({ outcomes: [reply('hello')] });
    t.store.finishTurn = async () => false;
    const ends: string[] = [];
    t.events.subscribe(t.conversation.id, (e) => { if (e.type === 'turn_end') ends.push(e.state); });
    const outcome = await t.send('hi');
    expect(outcome.state).toBe('lease_lost');
    expect(ends).toEqual([]);
  });

  it('a tool finish that answers false (the sweeper got there) stops the turn without overwriting', async () => {
    const t = setup({ outcomes: [reply('', { tool_calls: [{ tool: 'test.slow_read', args: {} }] }), reply('never')] });
    const gate = deferred();
    t.toolState.slowGate = gate.promise;
    t.toolState.slowStarted = () => {
      t.store.toolCalls[0].state = 'unknown_outcome'; // what the sweeper writes
      gate.resolve();
    };
    const outcome = await t.send('go');
    expect(outcome.state).toBe('lease_lost');
    expect(t.store.toolCalls[0].state).toBe('unknown_outcome');
    expect(t.driver.calls).toHaveLength(1);
  });

  it('both stores finish only a call that is still executing', async () => {
    const store = new MemoryHikuStore();
    await store.insertToolCall({ id: 'a', turnId: 't', conversationId: 'c', userId: 'u', step: 1, idx: 0, tool: 'x.y', class: 'read', args: {}, argsHash: 'a'.repeat(64), state: 'executing', refusalCode: null, label: 'x' });
    store.toolCalls[0].state = 'unknown_outcome';
    expect(await store.finishToolCall({ id: 'a', state: 'ok' })).toBe(false);
    expect(store.toolCalls[0].state).toBe('unknown_outcome');
  });
});

describe('MUST 2: the guard runs after the insert and right before the handler', () => {
  it('a lease lost while the tool-call insert is in flight means the draft handler never runs', async () => {
    const t = setup({ timing: { renewEveryMs: 20 }, outcomes: [reply('', { tool_calls: [{ tool: 'test.save_draft', args: { title: 'X' } }] })] });
    const insert = t.store.insertToolCall.bind(t.store);
    t.store.insertToolCall = async (row) => {
      const result = await insert(row);
      t.store.renewFails = Number.POSITIVE_INFINITY;
      await sleep(100);
      return result;
    };
    const outcome = await t.send('save');
    expect(outcome.state).toBe('lease_lost');
    expect(t.toolState.draftCalls).toBe(0);
    expect(t.store.toolCalls[0].state).toBe('executing');
  });

  it('executeToolCall: a beforeRun that throws stops the call before the handler; "stop" refuses it', async () => {
    const state = newToolState();
    const registry = new HikuToolRegistry(fakeTools(state));
    const caps = hikuTestConfig({ HIKU_WRITES_ENABLED: 'true' }).capabilities;
    const run = (beforeRun: () => 'stop' | null, idx: number, store = new MemoryHikuStore()) => {
      const limits = new HikuTurnToolLimits({ toolCallsPerStep: 3, toolCallsPerTurn: 6, liveProposalsPerTurn: 2 });
      limits.startStep();
      return { store, promise: executeToolCall({
        registry, limits, recorder: store, access: { role: 'admin', capabilities: caps },
        call: { tool: 'test.save_draft', args: { title: 'X' } },
        ctx: { userId: USER_ID, role: 'admin', conversationId: 'c', turnId: 't', step: 1, idx, signal: new AbortController().signal },
        newId: () => `00000000-0000-4000-8000-00000000000${idx}`, beforeRun,
      }) };
    };
    await expect(run(() => { throw new Error('lease_lost'); }, 1).promise).rejects.toThrow('lease_lost');
    const stopped = run(() => 'stop', 2);
    expect(await stopped.promise).toMatchObject({ kind: 'refused', code: 'turn_stopped', label: 'Refused' });
    expect(stopped.store.toolCalls[0]).toMatchObject({ state: 'refused', refusalCode: 'turn_stopped' });
    expect(state.draftCalls).toBe(0);
  });
});

describe('MUST 3: Stop stops a confirmation card', () => {
  it('cancelling while the live preview computes writes no pending action and ends cancelled', async () => {
    const t = setup({ outcomes: [reply('Proposing.', { tool_calls: [{ tool: 'test.go_live', args: { mapping_id: MAPPING_ID } }] })] });
    const gate = deferred();
    const started = deferred();
    t.toolState.previewGate = gate.promise;
    t.toolState.previewStarted = started.resolve;
    await t.post('go live');
    const q = await t.engine.enqueue({ conversationId: t.conversation.id, userId: USER_ID, trigger: 'message' });
    if (q.status !== 'queued') throw new Error('not queued');
    const running = t.engine.runTurn({ turnId: q.turnId, user: t.user });
    await started.promise;
    await t.engine.cancel(q.turnId);
    gate.resolve();
    const outcome = await running;
    expect(outcome).toMatchObject({ state: 'cancelled', errorCode: 'cancelled' });
    expect(t.store.pendingActions).toHaveLength(0);
    expect(t.store.toolCalls[0]).toMatchObject({ state: 'refused', refusalCode: 'turn_stopped' });
    expect(t.hikuMessages().some((m) => m.kind === 'card')).toBe(false);
    expect(t.lastMessage().body).toBe(HIKU_TEXT.cancelled);
  });
});

describe('MUST 4: the last-resort cut never slices inside a part', () => {
  it('a JD-heavy transcript at a small cap keeps every untrusted text inside its wrapper', () => {
    const boundary = 'b'.repeat(32);
    const jd = (n: number) => `JDTEXT${n} `.repeat(400);
    const r = renderStepInput({
      context: { todayIst: '2026-12-14', firstName: 'Dana', role: 'admin', chatKind: 'other', enabledTools: [], progress: null, limits: { steps_left_in_turn: 1, tool_calls_left: 1 } },
      history: [{ id: 'm1', conversationId: 'c', seq: 1, author: 'user', kind: 'text', body: 'read them all', card: null, turnId: null, createdAt: '' }],
      olderToolCalls: [],
      currentResults: [1, 2, 3, 4, 5, 6].map((n) => ({ callRef: `c1_${n}`, tool: 'test.read_doc', status: 'ok', data: { n }, untrusted: [{ source: 'jd', text: jd(n) }], afterSeq: 1 })),
      boundary,
      maxMessages: 30,
      maxChars: 3_000,
      untrustedMaxChars: 30_000,
    });
    expect(r.text.length).toBeLessThanOrEqual(3_000);
    const open = `<untrusted source="jd" boundary="${boundary}">`;
    const close = `</untrusted boundary="${boundary}">`;
    expect(r.text.split(open).length).toBe(r.text.split(close).length);
    for (let at = r.text.indexOf('JDTEXT'); at !== -1; at = r.text.indexOf('JDTEXT', at + 1)) {
      const lastOpen = r.text.lastIndexOf(open, at);
      const lastClose = r.text.lastIndexOf(close, at);
      expect(lastOpen).toBeGreaterThan(lastClose);
    }
    expect(r.text).toContain('</transcript>');
  });

  it('a single part over the cap keeps its wrapper around the cut marker', () => {
    const boundary = 'c'.repeat(32);
    const r = renderStepInput({
      context: { todayIst: '2026-12-14', firstName: 'Dana', role: 'admin', chatKind: 'other', enabledTools: [], progress: null, limits: { steps_left_in_turn: 1, tool_calls_left: 1 } },
      history: [{ id: 'm1', conversationId: 'c', seq: 1, author: 'user', kind: 'text', body: 'U'.repeat(9_000), card: null, turnId: null, createdAt: '' }],
      olderToolCalls: [],
      currentResults: [],
      boundary,
      maxMessages: 30,
      maxChars: 2_000,
      untrustedMaxChars: 30_000,
    });
    expect(r.text).toContain(`<user seq=1>${CUT_MARKER}</user>`);
    expect(r.text).not.toContain('UUUU');
  });
});

describe('MUST 5: redaction survives the fullwidth at sign and spaced or numeric phones', () => {
  it('redacts e-mails written with U+FF20, any case, phones with separators and phone numbers as numbers', () => {
    const out = redactForHiku({
      a: `write to Jane.Doe${FW_AT}Example.COM please`,
      b: `plain jane${AT}example.com`,
      c: 'call +1 555 010 0000 or 555-010-0001 or 555.010.0002',
      d: 15550100000,
      e: 42,
      nested: [{ f: `x${FW_AT}y.test` }],
      transcript: 'dropped by key',
    }) as Record<string, unknown>;
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/jane|example|555|y\.test/i);
    expect(out.d).toBe('[REDACTED]');
    expect(out.e).toBe(42);
    expect(out).not.toHaveProperty('transcript');
  });

  it('stored args and result summaries both go through it', async () => {
    expect(JSON.stringify(storedArgs({ title: `ping me${FW_AT}corp.test`, phone: 919876543210 }))).not.toMatch(/corp|98765/);
    expect(JSON.stringify(storedSummary({ note: '+91 98765 43210' }))).not.toContain('98765');
    const t = setup({ outcomes: [reply('', { tool_calls: [{ tool: 'test.save_draft', args: { title: `Mail a${FW_AT}b.test +1 555 010 0000` } }] }), reply('Saved.')] });
    await t.send('save');
    expect(JSON.stringify(t.store.toolCalls[0].args)).not.toMatch(/b\.test|555/);
  });
});

describe('F1: failed steps are costed (R32) and the daily USD budget cannot be overshot', () => {
  it('failedStepCost', () => {
    for (const code of ['step_budget', 'timeout', 'isolation_breach', 'model_mismatch', 'bad_output', 'overloaded', 'cancelled'] as const) {
      expect(failedStepCost(code, 'x', 0.5)).toBe(0.5);
    }
    for (const code of ['busy', 'login_expired', 'model_unavailable', 'spawn_failed', 'unsafe_input', 'usage_limit'] as const) {
      expect(failedStepCost(code, 'x', 0.5)).toBe(0);
    }
    expect(failedStepCost('cancelled', 'aborted_before_send', 0.5)).toBe(0);
  });

  it('a step only starts when its worst case stays within the budget', () => {
    const config = hikuTestConfig();
    const at = (userCostUsd: number) => checkAdmission({ config, userId: USER_ID, role: 'admin', runtime: { ...DEFAULT_RUNTIME_STATE }, usage: { dayStart: '', dayEnd: '', userSteps: 0, userCostUsd, globalSteps: 0, globalCostUsd: 0 }, nowMs: Date.now() });
    expect(at(4.5)).toEqual({ ok: true });
    expect(at(4.51)).toMatchObject({ ok: false, code: 'user_daily_limit' });
  });

  it('failing steps never push a user past the daily USD budget', async () => {
    const t = setup({ outcomes: Array.from({ length: 10 }, () => scriptedFailure('timeout')) });
    await t.store.insertStep({ turnId: 'seed', step: 1, userId: USER_ID, kind: 'model', isError: false, errorCode: null, modelReported: 'claude-opus-5-5', costEstimateUsd: 3.2, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, durationMs: 1, safetyStops: 0, allowanceUtilization: null, allowanceType: null, allowanceResetsAt: null, usingOverage: null, overageStatus: null });
    let refused = false;
    for (let i = 0; i < 10 && !refused; i += 1) {
      const outcome = await t.send(`try ${i}`);
      refused = outcome.errorCode === 'user_daily_limit';
    }
    expect(refused).toBe(true);
    const spent = t.store.steps.filter((s) => s.userId === USER_ID).reduce((n, s) => n + s.costEstimateUsd, 0);
    expect(spent).toBeLessThanOrEqual(5 + 1e-9);
    expect(t.driver.calls.length).toBe(3); // 3.2 + 0.5 x 3 = 4.7; a fourth could reach 5.2
  });

  it('the engine\'s own model check keeps the real cost and stores the other model\'s name', async () => {
    const t = setup({ outcomes: [scriptedSuccess(reply('hi'), { model_reported: 'claude-sonnet-x', cost_usd: 0.031 })] });
    const outcome = await t.send('hi');
    expect(t.store.steps[0]).toMatchObject({ errorCode: 'model_mismatch', costEstimateUsd: 0.031, modelReported: 'claude-sonnet-x', inputTokens: 100 });
    const turn = t.store.turnRecord(outcome.turnId);
    expect(turn?.modelRequested).toBe('claude-opus-5-5');
    expect(turn?.totals?.modelReported).toBe('claude-sonnet-x');
  });

  it('a brain model_mismatch records the other model from its detail at the step cap', async () => {
    const t = setup({ outcomes: [scriptedFailure('model_mismatch', 'init_model:claude-haiku-x')] });
    await t.send('hi');
    expect(t.store.steps[0]).toMatchObject({ modelReported: 'claude-haiku-x', costEstimateUsd: 0.5 });
  });
});

describe('F2: a running turn this process did not start; duplicate steps', () => {
  it('a turn found running at start is left to the sweeper', async () => {
    const t = setup({ outcomes: [reply('never')] });
    await t.post('x');
    const q = await t.engine.enqueue({ conversationId: t.conversation.id, userId: USER_ID, trigger: 'message' });
    if (q.status !== 'queued') throw new Error('not queued');
    // A previous process (same machine id) claimed it and died.
    expect(await t.store.claimTurnSlot({ turnId: q.turnId, machineId: 'test-machine', leaseSeconds: 90, globalMax: 2, userMax: 1 })).toBe('claimed');
    expect(await t.engine.runTurn({ turnId: q.turnId, user: t.user })).toMatchObject({ state: 'not_claimed' });
    expect(t.driver.calls).toHaveLength(0);
  });

  it('a duplicate (turn, step) is an explicit error, never a dropped cost', async () => {
    const store = new MemoryHikuStore();
    const row = { turnId: 't', step: 1, userId: 'u', kind: 'model' as const, isError: false, errorCode: null, modelReported: null, costEstimateUsd: 0.4, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, durationMs: null, safetyStops: 0, allowanceUtilization: null, allowanceType: null, allowanceResetsAt: null, usingOverage: null, overageStatus: null };
    await store.insertStep(row);
    await expect(store.insertStep(row)).rejects.toThrow('hiku_store_step_duplicate');
  });
});

describe('F3: sizes and encodings as Postgres measures them', () => {
  it('pgJsonbOctets matches jsonb::text spacing and UTF-8 bytes', () => {
    expect(pgJsonbOctets({ a: 1, b: [1, 2] })).toBe('{"a": 1, "b": [1, 2]}'.length);
    expect(pgJsonbOctets({})).toBe(2);
    expect(pgJsonbOctets('é')).toBe(4);
    expect(pgJsonbOctets({ k: null, t: true, f: false })).toBe('{"k": null, "t": true, "f": false}'.length);
  });

  it('NUL and lone surrogates are found and cleaned', () => {
    expect(hasBadText({ a: ['ok', 'x\u0000y'] })).toBe(true);
    expect(hasBadText({ ['k\uD800']: 1 })).toBe(true);
    expect(hasBadText({ a: '😀 fine' })).toBe(false);
    expect(cleanText('a\u0000b\uDC00c')).toBe('ab\uFFFDc');
  });

  it('args with a NUL or a lone surrogate are refused as invalid_args before the handler', async () => {
    for (const title of ['a\u0000b', 'a\uD800b']) {
      const t = setup({ outcomes: [reply('', { tool_calls: [{ tool: 'test.save_draft', args: { title } }] }), reply('ok')] });
      await t.send('save');
      expect(t.store.toolCalls[0]).toMatchObject({ state: 'refused', refusalCode: 'invalid_args' });
      expect(t.toolState.draftCalls).toBe(0);
    }
  });

  it('a preview Postgres could not store fails the call; no card', async () => {
    const tools = (state: ReturnType<typeof newToolState>) => fakeTools(state).map((d) => (d.name === 'test.go_live'
      ? { ...d, preview: async () => ({ preview: { note: 'bad\u0000' }, material: { would_admit: 0 } }) } as HikuToolDefinition
      : d));
    const t = setup({ tools, outcomes: [reply('', { tool_calls: [{ tool: 'test.go_live', args: { mapping_id: MAPPING_ID } }] }), reply('Could not prepare it.')] });
    await t.send('go');
    expect(t.store.toolCalls[0]).toMatchObject({ state: 'failed', resultSummary: { status: 'failed', code: 'preview_invalid' } });
    expect(t.store.pendingActions).toHaveLength(0);
  });

  it('the memory store refuses what Postgres would refuse', async () => {
    const store = new MemoryHikuStore();
    const c = store.addConversation({ ownerId: 'u' });
    await expect(store.appendMessage({ conversationId: c.id, author: 'hiku', kind: 'text', body: 'a\u0000b' })).rejects.toThrow();
    await expect(store.appendMessage({ conversationId: c.id, author: 'hiku', kind: 'card', body: null, card: { big: 'x'.repeat(66_000) } })).rejects.toThrow();
    await store.insertToolCall({ id: 'a', turnId: 't', conversationId: c.id, userId: 'u', step: 1, idx: 0, tool: 'x.y', class: 'read', args: {}, argsHash: 'a'.repeat(64), state: 'executing', refusalCode: null, label: 'x' });
    await expect(store.finishToolCall({ id: 'a', state: 'ok', resultSummary: { s: 'x\uDC00' } })).rejects.toThrow();
    await expect(store.insertToolCall({ id: 'b', turnId: 't', conversationId: c.id, userId: 'u', step: 1, idx: 1, tool: 'x.y', class: 'read', args: { a: 'x\u0000' }, argsHash: 'a'.repeat(64), state: 'executing', refusalCode: null, label: 'x' })).rejects.toThrow();
  });
});

describe('F4: a card that cannot be stored', () => {
  it('fails the call at once and tells the user nothing was done', async () => {
    const t = setup({ outcomes: [reply('Proposing.', { tool_calls: [{ tool: 'test.go_live', args: { mapping_id: MAPPING_ID } }] })] });
    t.store.failOn.add('pending_insert');
    const outcome = await t.send('go live');
    expect(outcome).toMatchObject({ state: 'failed', errorCode: 'card_not_created' });
    expect(t.store.toolCalls[0]).toMatchObject({ state: 'failed', resultSummary: { status: 'failed', code: 'card_not_created' } });
    expect(t.lastMessage()).toMatchObject({ kind: 'error', body: HIKU_TEXT.cardNotCreated });
    expect(t.toolState.liveHandlerCalls).toBe(0);
  });
});

describe('F5 + F9: handler timeouts, the wall clock, and what the user is told', () => {
  it('a read that times out has failed (handler_timeout) and the turn goes on', async () => {
    const t = setup({ timing: { toolTimeoutMs: 40 }, outcomes: [reply('', { tool_calls: [{ tool: 'test.slow_read', args: {} }] }), reply('That source is slow today.')] });
    t.toolState.slowGate = new Promise(() => undefined);
    const outcome = await t.send('go');
    expect(outcome.state).toBe('done');
    expect(t.store.toolCalls[0]).toMatchObject({ state: 'failed', resultSummary: { status: 'failed', code: 'handler_timeout' } });
  });

  it('a draft that times out is unknown_outcome, and a later failure says something may have been saved', async () => {
    const t = setup({ timing: { toolTimeoutMs: 40 }, outcomes: [reply('', { tool_calls: [{ tool: 'test.slow_draft', args: {} }] }), scriptedFailure('timeout')] });
    t.toolState.slowGate = new Promise(() => undefined);
    await t.send('save');
    expect(t.store.toolCalls[0]).toMatchObject({ state: 'unknown_outcome', resultSummary: { status: 'unknown_outcome', code: 'handler_timeout' } });
    expect(t.lastMessage().body).toBe(HIKU_TEXT.wentWrongMaybeChanged);
  });

  it('a draft handler that throws also means "may have been saved"', async () => {
    const tools = (state: ReturnType<typeof newToolState>) => fakeTools(state).map((d) => (d.name === 'test.save_draft'
      ? { ...d, handler: async () => { throw new Error('socket hang up'); } } as HikuToolDefinition
      : d));
    const t = setup({ tools, outcomes: [reply('', { tool_calls: [{ tool: 'test.save_draft', args: { title: 'X' } }] }), scriptedFailure('bad_output')] });
    await t.send('save');
    expect(t.lastMessage().body).toBe(HIKU_TEXT.wentWrongMaybeChanged);
  });

  it('the wall clock (injected clock) ends the turn after a tool that ran past it', async () => {
    let offset = 0;
    const t = setup({
      clock: () => Date.now() + offset,
      env: { HIKU_TURN_WALL_CLOCK_MS: '10000', HIKU_TURN_LEASE_SECONDS: '600' },
      outcomes: [reply('', { tool_calls: [{ tool: 'test.slow_read', args: {} }, { tool: 'test.read_agents', args: {} }] }), reply('never')],
    });
    const gate = deferred();
    t.toolState.slowGate = gate.promise;
    t.toolState.slowStarted = () => {
      offset += 11_000;
      gate.resolve();
    };
    const outcome = await t.send('go');
    expect(outcome).toMatchObject({ state: 'done', errorCode: 'turn_wall_clock' });
    expect(t.driver.calls).toHaveLength(1);
    expect(t.store.toolCalls).toHaveLength(1);
    expect(t.lastMessage().body).toBe(HIKU_TEXT.turnLimit);
  });

  it('a wall clock that runs out between the insert and the handler refuses the call (turn_stopped)', async () => {
    let offset = 0;
    const t = setup({
      clock: () => Date.now() + offset,
      env: { HIKU_TURN_WALL_CLOCK_MS: '10000', HIKU_TURN_LEASE_SECONDS: '600' },
      outcomes: [reply('', { tool_calls: [{ tool: 'test.save_draft', args: { title: 'X' } }] })],
    });
    const insert = t.store.insertToolCall.bind(t.store);
    t.store.insertToolCall = async (row) => {
      offset += 11_000;
      return insert(row);
    };
    const outcome = await t.send('save');
    expect(outcome.errorCode).toBe('turn_wall_clock');
    expect(t.toolState.draftCalls).toBe(0);
    expect(t.store.toolCalls[0]).toMatchObject({ state: 'refused', refusalCode: 'turn_stopped' });
  });
});

describe('F6: labels never carry model text', () => {
  it('the status label is built from validated args, sanitised and capped; refused calls emit none', async () => {
    const title = `<b>Data</b>\n**Analyst** ${'z'.repeat(120)}`;
    const t = setup({ role: 'interviewer', tools: (state) => [...fakeTools(state), viewerOnlyRead(state)], outcomes: [reply('', { tool_calls: [{ tool: 'test.save_draft', args: { title: title.slice(0, 100) } }, { tool: 'test.viewer_read', args: {} }] }), reply('ok')] });
    const labels: string[] = [];
    t.events.subscribe(t.conversation.id, (e) => { if (e.type === 'status' && e.status.kind === 'tool') labels.push(e.status.label); });
    await t.send('save');
    expect(labels).toHaveLength(1);
    expect(labels[0].length).toBeLessThanOrEqual(80);
    expect(labels[0]).not.toMatch(/[<>\n]/);
    expect(t.store.toolCalls[1]).toMatchObject({ state: 'refused', label: 'Refused' });
  });

  it('the card label is the live tool\'s fixed confirmLabel', async () => {
    const t = setup({ outcomes: [reply('', { tool_calls: [{ tool: 'test.go_live', args: { mapping_id: MAPPING_ID } }] })] });
    await t.send('go');
    expect(t.lastMessage().card).toMatchObject({ type: 'confirm', label: 'Go live' });
  });
});

describe('F7: the brain client never follows a redirect', () => {
  let server: http.Server | null = null;
  afterEach(async () => {
    server?.closeAllConnections?.();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
  });

  it('a 307 is a transport failure and the body is not re-sent', async () => {
    let hits = 0;
    server = http.createServer((req, res) => {
      hits += 1;
      req.resume();
      res.writeHead(307, { location: '/v1/elsewhere' });
      res.end();
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const d = new BrainDriver({ url, secret: 's'.repeat(40), stepTimeoutMs: 2_000 });
    const result = await d.step({ system: 'S', transcript: 'T', signal: new AbortController().signal, requestId: 'r1' });
    expect(result).toMatchObject({ ok: false, code: 'spawn_failed' });
    expect(hits).toBe(1);
  });
});

describe('F8: look-alike brackets, controls, U+061C and tag characters', () => {
  it('escapeText neutralises look-alike angle brackets and strips controls', () => {
    const lookalikes = [0xff1c, 0x2039, 0x3008, 0xfe64, 0xff1e, 0x203a, 0x3009, 0xfe65].map((c) => String.fromCharCode(c)).join('');
    const out = escapeText(`${lookalikes}transcript\u0000\u0001\u001F\t\n`);
    expect(out).toBe('&lt;&lt;&lt;&lt;&gt;&gt;&gt;&gt;transcript\t\n');
  });

  it('normalizeModelText strips U+061C and Unicode tag characters', () => {
    const tags = String.fromCodePoint(0xe0049, 0xe0067, 0xe006e);
    expect(normalizeModelText(`a\u061Cb${tags}c`)).toBe('abc');
  });
});

describe('F10: live capabilities can only carry live tools', () => {
  const base = fakeTools(newToolState());
  const draft = base.find((d) => d.name === 'test.save_draft') as HikuToolDefinition;
  const live = base.find((d) => d.name === 'test.go_live') as HikuToolDefinition;
  it.each(['test_calls', 'ashby_go_live', 'lexy_go_live', 'dialler_control', 'dialler_resume', 'live_edits'])('a draft tool on %s is refused', (capability) => {
    expect(() => new HikuToolRegistry([{ ...draft, capability } as HikuToolDefinition])).toThrow('hiku_tool_live_capability_not_live');
  });
  it('a live tool without a confirmLabel is refused', () => {
    expect(() => new HikuToolRegistry([{ ...live, confirmLabel: '' } as HikuToolDefinition])).toThrow('hiku_tool_live_without_confirm_label');
  });
  it('a label that is not a fixed string is refused', () => {
    expect(() => new HikuToolRegistry([{ ...draft, label: (() => 'x') as unknown as string }])).toThrow('hiku_tool_label_invalid');
    expect(() => new HikuToolRegistry([{ ...draft, input: z.object({}).strict(), label: `mail ${AT}` }])).toThrow('hiku_tool_label_invalid');
  });
});
