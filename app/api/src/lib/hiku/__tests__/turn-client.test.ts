/**
 * Calibration slice 2: the API side of POST /v1/turn. The MCP name mapping over the full registry, the
 * catalogue with ask_user, the stream parser, and the client against a fake brain (tool results pinned to
 * the machine, the 409 retry, cancel, a silent stream, a failed run's cost).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryHikuChatStore } from '../chat-store.js';
import { MemoryHikuStore } from '../memory-store.js';
import { createHikuRuntime, type HikuRuntimeHandle } from '../runtime.js';
import {
  BrainTurnClient,
  buildMcpCatalogue,
  fromMcpName,
  HIKU_ASK_USER_TOOL,
  parseTurnEvent,
  toMcpName,
  type HikuTurnHandlers,
  type HikuTurnInput,
} from '../turn-client.js';

const SECRET = 'x'.repeat(40);
const SESSION_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

describe('the MCP catalogue', () => {
  let rt: HikuRuntimeHandle | null = null;
  afterEach(async () => { await rt?.stop(); rt = null; });

  it('maps every registry name one to one (no name contains __), and adds ask_user', () => {
    const mem = new MemoryHikuStore();
    rt = createHikuRuntime({ env: { HIKU_ENABLED: 'true' }, makeStore: () => mem, makeChatStore: () => new MemoryHikuChatStore(mem), machineId: 'm-1', log: vi.fn() });
    const defs = rt!.registry.list();
    expect(defs.length).toBeGreaterThan(50);
    for (const def of defs) {
      expect(def.name.includes('__')).toBe(false);
      expect(fromMcpName(toMcpName(def.name))).toBe(def.name);
    }
    const tools = buildMcpCatalogue(defs);
    expect(tools).toHaveLength(defs.length + 1);
    expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length);
    for (const t of tools) {
      expect(t.name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
      expect(t.input_schema.type).toBe('object');
      expect(t.description.length).toBeLessThanOrEqual(8000);
    }
    const ask = tools.at(-1)!;
    expect(ask.name).toBe(HIKU_ASK_USER_TOOL);
    expect(JSON.stringify(ask.input_schema)).toContain('questions');
    expect(tools.find((t) => t.name === 'job__pipeline')?.description).toMatch(/^\(read\) /);
  });
});

describe('parseTurnEvent', () => {
  it('checks each event and refuses a malformed one', () => {
    expect(parseTurnEvent('{"type":"started","run_id":"abcdef0123","machine_id":"m1","run_token":"t"}')).toMatchObject({ type: 'started', runId: 'abcdef0123' });
    expect(parseTurnEvent('{"type":"started","run_id":"a/b","machine_id":"m1","run_token":"t"}').type).toBe('bad');
    expect(parseTurnEvent('{"type":"tool_call","call_id":"c","name":"agents__list","args":[],"n":0}').type).toBe('bad');
    expect(parseTurnEvent('not json').type).toBe('bad');
    // Log hardening: a retry reason is the brain's own word or `other`.
    expect(parseTurnEvent('{"type":"retry","reason":"stall_after_tool"}')).toEqual({ type: 'retry', reason: 'stall_after_tool' });
    expect(parseTurnEvent('{"type":"retry","reason":"Alex Smith said hi"}')).toEqual({ type: 'retry', reason: 'other' });
    expect(parseTurnEvent('{"type":"something_new"}').type).toBe('ignored');
    expect(parseTurnEvent('{"type":"error","code":"no_such_code","detail":"x"}')).toMatchObject({ type: 'error', code: 'bad_output', detail: 'brain_unknown_code' });
    expect(parseTurnEvent('{"type":"error","code":"step_budget","detail":"error_max_budget_usd","cost_cumulative":1.9}')).toMatchObject({ code: 'step_budget', costCumulative: 1.9 });
  });
});

// ── a fake brain ──

type Line = Record<string, unknown>;
function ndjson(lines: Line[], { hold = false } = {}): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const l of lines) controller.enqueue(enc.encode(`${JSON.stringify(l)}\n`));
      if (!hold) controller.close();
    },
  });
}

const STARTED = { type: 'started', run_id: 'run0123456', machine_id: 'mach1', run_token: 'tok-1' };
const DONE = { type: 'done', text: 'Two agents.', model_reported: 'claude-opus-5-5', usage: { input_tokens: 5, output_tokens: 7 }, cost_cumulative: 0.4, duration_ms: 1200, rate_limit: { utilization: 0.4 }, session: { id: SESSION_ID, data: 'H4sI', cli_version: '2.1.347', bytes: 900 } };

function input(over: Partial<HikuTurnInput> = {}): HikuTurnInput {
  return { requestId: 'req-0001-abcd', system: 'sys', prompt: 'how many agents?', tools: [], session: null, maxUsd: 2, timeoutMs: 600_000, signal: new AbortController().signal, ...over };
}

function handlers(over: Partial<HikuTurnHandlers> = {}) {
  const seen = { status: [] as string[], calls: [] as string[] };
  const h: HikuTurnHandlers = {
    onStatus: (t) => { seen.status.push(t); },
    onRateLimit: () => {},
    onToolCall: async (c) => { seen.calls.push(c.name); return { text: '{"agents":2}', isError: false, endRun: false }; },
    ...over,
  };
  return { h, seen };
}

describe('BrainTurnClient', () => {
  it('streams a run: status, a tool call answered on the same machine with the run token, then done', async () => {
    const posts: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/v1/turn')) {
        const sent = JSON.parse(String(init.body)) as Record<string, unknown>;
        expect(sent).toMatchObject({ request_id: 'req-0001-abcd', max_usd: 2, session: null });
        return new Response(ndjson([STARTED, { type: 'heartbeat' }, { type: 'status', text: 'Looking.' }, { type: 'tool_call', call_id: 'c1', name: 'agents__list', args: {}, n: 0 }, DONE]), { status: 200 });
      }
      posts.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
      return new Response('{"ok":true}', { status: 200 });
    });
    const client = new BrainTurnClient({ url: 'http://brain.internal:8080', secret: SECRET, fetchImpl: fetchImpl as unknown as typeof fetch });
    const { h, seen } = handlers();
    const result = await client.turn(input(), h);
    expect(result).toMatchObject({ ok: true, text: 'Two agents.', costCumulative: 0.4, toolCalls: 1, session: { id: SESSION_ID, data: 'H4sI', cliVersion: '2.1.347' } });
    expect(seen).toEqual({ status: ['Looking.'], calls: ['agents__list'] });
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe('http://brain.internal:8080/v1/turn/run0123456/tool-result');
    expect(posts[0].headers['fly-force-instance-id']).toBe('mach1');
    expect(posts[0].body).toEqual({ call_id: 'c1', text: '{"agents":2}', is_error: false, end_run: false, run_token: 'tok-1' });
  });

  it('a tool that takes longer than the silence limit does not end the run: the stream is not read while the tool runs', async () => {
    const enc = new TextEncoder();
    let release: (() => void) | null = null;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith('/v1/turn')) {
        return new Response(new ReadableStream({
          async start(c) {
            c.enqueue(enc.encode(`${JSON.stringify(STARTED)}\n${JSON.stringify({ type: 'tool_call', call_id: 'c1', name: 'review__start', args: {}, n: 0 })}\n`));
            await new Promise<void>((r) => { release = r; });
            c.enqueue(enc.encode(`${JSON.stringify(DONE)}\n`));
            c.close();
          },
        }), { status: 200 });
      }
      release?.();
      return new Response('{"ok":true}', { status: 200 });
    });
    const client = new BrainTurnClient({ url: 'http://brain', secret: SECRET, silenceMs: 60, firstLineMs: 60, fetchImpl: fetchImpl as unknown as typeof fetch });
    const { h } = handlers({ onToolCall: async () => { await new Promise((r) => setTimeout(r, 200)); return { text: '{}', isError: false, endRun: false }; } });
    expect(await client.turn(input(), h)).toMatchObject({ ok: true, toolCalls: 1 });
  });

  it('after a slow tool the silence limit applies again', async () => {
    const enc = new TextEncoder();
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/v1/turn')) {
        const body = new ReadableStream<Uint8Array>({
          start(c) { c.enqueue(enc.encode(`${JSON.stringify(STARTED)}\n${JSON.stringify({ type: 'tool_call', call_id: 'c1', name: 'review__start', args: {}, n: 0 })}\n`)); },
        });
        init.signal?.addEventListener('abort', () => { void body.cancel().catch(() => undefined); });
        return new Response(body, { status: 200 });
      }
      return new Response('{"ok":true}', { status: 200 });
    });
    const client = new BrainTurnClient({ url: 'http://brain', secret: SECRET, silenceMs: 60, firstLineMs: 60, fetchImpl: fetchImpl as unknown as typeof fetch });
    const { h } = handlers({ onToolCall: async () => { await new Promise((r) => setTimeout(r, 150)); return { text: '{}', isError: false, endRun: false }; } });
    expect(await client.turn(input(), h)).toMatchObject({ ok: false, code: 'timeout', detail: 'stream_silent' });
  });

  it('a 409 not_here is tried once more; twice is the end of the run', async () => {
    for (const answers of [[409, 200], [409, 409]]) {
      const left = [...answers];
      const fetchImpl = vi.fn(async (url: string) => url.endsWith('/v1/turn')
        ? new Response(ndjson([STARTED, { type: 'tool_call', call_id: 'c1', name: 'agents__list', args: {}, n: 0 }, DONE]), { status: 200 })
        : new Response('{}', { status: url.endsWith('/cancel') ? 200 : left.shift()! }));
      const client = new BrainTurnClient({ url: 'http://brain', secret: SECRET, fetchImpl: fetchImpl as unknown as typeof fetch });
      const result = await client.turn(input(), handlers().h);
      if (answers[1] === 200) expect(result.ok).toBe(true);
      else expect(result).toMatchObject({ ok: false, code: 'spawn_failed', detail: 'tool_result_not_delivered' });
    }
  });

  it('a failed run keeps its cumulative cost and session for billing; a refusal keeps its code', async () => {
    const fetchImpl = vi.fn(async () => new Response(ndjson([STARTED, { type: 'error', code: 'step_budget', detail: 'error_max_budget_usd', cost_cumulative: 2.01, usage: { input_tokens: 1 }, session: { id: SESSION_ID, data: 'H4sI', bytes: 1 } }]), { status: 200 }));
    const client = new BrainTurnClient({ url: 'http://brain', secret: SECRET, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await client.turn(input(), handlers().h)).toMatchObject({ ok: false, code: 'step_budget', costCumulative: 2.01, session: { id: SESSION_ID } });
  });

  it('busy, disabled and a stream that ends without a result', async () => {
    const cases: Array<[Response, string]> = [
      [new Response('{"code":"busy"}', { status: 503 }), 'busy'],
      [new Response('{"code":"disabled"}', { status: 503 }), 'spawn_failed'],
      [new Response(ndjson([STARTED]), { status: 200 }), 'bad_output'],
    ];
    for (const [response, code] of cases) {
      const client = new BrainTurnClient({ url: 'http://brain', secret: SECRET, fetchImpl: (async () => response) as unknown as typeof fetch });
      expect(await client.turn(input(), handlers().h)).toMatchObject({ ok: false, code });
    }
  });

  it('review 5: the first line may take longer (cold start, slot wait); after it the shorter silence applies', async () => {
    const enc = new TextEncoder();
    const fetchImpl = vi.fn(async () => new Response(new ReadableStream({
      async start(c) {
        await new Promise((r) => setTimeout(r, 120));
        c.enqueue(enc.encode(`${JSON.stringify(STARTED)}\n`));
        await new Promise((r) => setTimeout(r, 40));
        c.enqueue(enc.encode(`${JSON.stringify(DONE)}\n`));
        c.close();
      },
    }), { status: 200 }));
    const client = new BrainTurnClient({ url: 'http://brain', secret: SECRET, silenceMs: 80, firstLineMs: 200, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await client.turn(input(), handlers().h)).toMatchObject({ ok: true });
  });

  it('a silent stream is a timeout; the caller\'s abort cancels the run on its machine', async () => {
    const silentFetch = vi.fn(async (_url: string, init: RequestInit) => {
      const body = ndjson([STARTED], { hold: true });
      init.signal?.addEventListener('abort', () => { void body.cancel().catch(() => undefined); });
      return new Response(body, { status: 200 });
    });
    const silent = new BrainTurnClient({ url: 'http://brain', secret: SECRET, silenceMs: 50, fetchImpl: silentFetch as unknown as typeof fetch });
    expect(await silent.turn(input(), handlers().h)).toMatchObject({ ok: false, code: 'timeout', detail: 'stream_silent' });

    const posted: string[] = [];
    const caller = new AbortController();
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      if (!url.endsWith('/v1/turn')) { posted.push(url); return new Response('{}', { status: 200 }); }
      const body = ndjson([STARTED, { type: 'status', text: 'Looking.' }], { hold: true });
      init.signal?.addEventListener('abort', () => { void body.cancel().catch(() => undefined); });
      return new Response(body, { status: 200 });
    });
    const client = new BrainTurnClient({ url: 'http://brain', secret: SECRET, fetchImpl: fetchImpl as unknown as typeof fetch });
    const { h } = handlers({ onStatus: () => caller.abort() });
    expect(await client.turn(input({ signal: caller.signal }), h)).toMatchObject({ ok: false, code: 'cancelled' });
    expect(posted).toEqual(['http://brain/v1/turn/run0123456/cancel']);
  });
});

// ── pasted pictures (M047): the brain advertises them, the client asks first ──

describe('BrainTurnClient: pictures', () => {
  const health = (body: Record<string, unknown> | null, status = 200) => new Response(body === null ? 'nope' : JSON.stringify(body), { status });

  it('supportsImages: only a brain whose turn route is on and that says turn_images; an older brain, a refusal and silence are no', async () => {
    const cases: Array<[string, () => Response | Promise<Response>, boolean]> = [
      ['new brain', () => health({ ok: true, turn_enabled: true, capabilities: { turn_images: true } }), true],
      ['turn route off', () => health({ ok: true, turn_enabled: false, capabilities: { turn_images: true } }), false],
      ['older brain: no capabilities field', () => health({ ok: true, turn_enabled: true }), false],
      ['capability false', () => health({ ok: true, turn_enabled: true, capabilities: { turn_images: false } }), false],
      ['not json', () => health(null), false],
      ['401', () => health({ ok: false }, 401), false],
      ['unreachable', () => { throw new Error('connect ECONNREFUSED'); }, false],
    ];
    for (const [name, answer, want] of cases) {
      const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        expect(url).toBe('http://brain.internal:8080/v1/health');
        expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${SECRET}`);
        return answer();
      });
      const client = new BrainTurnClient({ url: 'http://brain.internal:8080', secret: SECRET, fetchImpl: fetchImpl as unknown as typeof fetch });
      expect(await client.supportsImages(), name).toBe(want);
    }
  });

  it('a reading is kept for a while (a yes for the whole time, a no for a fifth of it) and read again after', async () => {
    let now = 1_000_000;
    let ready = false;
    const fetchImpl = vi.fn(async () => health({ ok: true, turn_enabled: true, ...(ready ? { capabilities: { turn_images: true } } : {}) }));
    const client = new BrainTurnClient({ url: 'http://brain', secret: SECRET, fetchImpl: fetchImpl as unknown as typeof fetch, capabilityTtlMs: 50_000, now: () => now });
    expect(await client.supportsImages()).toBe(false);
    ready = true;
    now += 5_000;
    expect(await client.supportsImages()).toBe(false); // the no is still held
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now += 6_000; // a no is held for a fifth: 10 s
    expect(await client.supportsImages()).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    now += 40_000;
    expect(await client.supportsImages()).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2); // a yes is held the whole 50 s
    now += 11_000;
    await client.supportsImages();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('the pictures are in the request only when there are some, as media_type and data in the order given', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const headers: Array<Record<string, string>> = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      headers.push(init.headers as Record<string, string>);
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(ndjson([STARTED, DONE]), { status: 200 });
    });
    const client = new BrainTurnClient({ url: 'http://brain', secret: SECRET, fetchImpl: fetchImpl as unknown as typeof fetch });
    await client.turn(input(), handlers().h);
    await client.turn(input({ images: [] }), handlers().h);
    await client.turn(input({ images: [{ mediaType: 'image/png', data: 'AAAA' }, { mediaType: 'image/jpeg', data: 'BBBB' }] }), handlers().h);
    // S6: only a request that carries pictures says so, so the brain reads the larger body for it alone.
    expect(headers[0]['x-hiku-images']).toBeUndefined();
    expect(headers[1]['x-hiku-images']).toBeUndefined();
    expect(headers[2]['x-hiku-images']).toBe('1');
    expect('images' in bodies[0]).toBe(false);
    expect('images' in bodies[1]).toBe(false);
    expect(bodies[2].images).toEqual([{ media_type: 'image/png', data: 'AAAA' }, { media_type: 'image/jpeg', data: 'BBBB' }]);
    // Everything else in the request is exactly what it was.
    const { images: _images, ...rest } = bodies[2];
    expect(rest).toEqual(bodies[0]);
  });

  it('a brain that refuses the field (an older build after a rollback) makes the client ask its health again next time', async () => {
    let healthCalls = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith('/v1/health')) {
        healthCalls += 1;
        return health({ ok: true, turn_enabled: true, capabilities: { turn_images: healthCalls === 1 } });
      }
      return new Response('{"ok":false,"code":"bad_request","detail":"unknown_field"}', { status: 400 });
    });
    const client = new BrainTurnClient({ url: 'http://brain', secret: SECRET, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await client.supportsImages()).toBe(true);
    const result = await client.turn(input({ images: [{ mediaType: 'image/png', data: 'AAAA' }] }), handlers().h);
    expect(result).toMatchObject({ ok: false, code: 'bad_output', detail: 'brain_status:400' });
    expect(await client.supportsImages()).toBe(false);
    expect(healthCalls).toBe(2);
  });
});
