import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { BrainDriver, parseBrainStepBody } from '../brain-driver.js';
import { HIKU_DRIVER_CODES, type HikuStepInput } from '../driver.js';
import { ScriptedDriver, scriptedFailure, scriptedSuccess } from '../scripted-driver.js';

const SECRET = 's'.repeat(48);
const SYSTEM = 'SYSTEM PROMPT TEXT';
const TRANSCRIPT = 'TRANSCRIPT TEXT WITH PRIVATE WORDS';

function input(signal = new AbortController().signal): HikuStepInput {
  return { system: SYSTEM, transcript: TRANSCRIPT, signal, requestId: 'hturn1s1' };
}

const successBody = {
  ok: true,
  text: 'Hello\n```hiku-actions\n{"end_turn":true}\n```',
  model_reported: 'claude-opus-5-5',
  usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 1, thinking_tokens: 0 },
  cost_usd: 0.018,
  duration_ms: 5300,
  rate_limit: { utilization: 0.4, type: 'five_hour', resets_at: '2026-12-14T12:00:00.000Z', status: 'allowed', is_using_overage: false, overage_status: null },
  safety_stops: 0,
  credential_expires_at: null,
  effort_requested: 'medium',
};

type Recorded = { url: string; init: RequestInit };

function fakeFetch(respond: (call: Recorded) => Response | Promise<Response>) {
  const calls: Recorded[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fn, calls };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function driver(fetchImpl: typeof fetch, extra: Partial<ConstructorParameters<typeof BrainDriver>[0]> = {}) {
  return new BrainDriver({ url: 'http://brain.internal:80', secret: SECRET, stepTimeoutMs: 2_000, fetchImpl, ...extra });
}

describe('BrainDriver', () => {
  it('POSTs exactly {system_prompt, transcript, request_id} with the bearer to /v1/step and parses success', async () => {
    const f = fakeFetch(() => json(200, successBody));
    const result = await driver(f.fn).step(input());
    expect(result).toEqual({ ...successBody, text: successBody.text });
    expect(f.calls[0].url).toBe('http://brain.internal/v1/step');
    expect(f.calls[0].init.method).toBe('POST');
    expect((f.calls[0].init.headers as Record<string, string>).authorization).toBe(`Bearer ${SECRET}`);
    expect(JSON.parse(String(f.calls[0].init.body))).toEqual({ system_prompt: SYSTEM, transcript: TRANSCRIPT, request_id: 'hturn1s1' });
  });

  it('passes every stable failure code through', async () => {
    for (const code of HIKU_DRIVER_CODES) {
      const f = fakeFetch(() => json(200, { ok: false, code, detail: 'x' }));
      const result = await driver(f.fn).step(input());
      expect(result).toMatchObject({ ok: false, code });
    }
  });

  const transport: Array<[string, () => Response, string, string]> = [
    ['an unknown brain code', () => json(200, { ok: false, code: 'rm_rf', detail: '' }), 'bad_output', 'brain_unknown_code'],
    ['a success without text', () => json(200, { ...successBody, text: 42 }), 'bad_output', 'brain_text'],
    ['a success without model', () => json(200, { ...successBody, model_reported: '' }), 'bad_output', 'brain_model'],
    ['a negative cost', () => json(200, { ...successBody, cost_usd: -1 }), 'bad_output', 'brain_cost'],
    ['a rate_limit that is not an object', () => json(200, { ...successBody, rate_limit: 'x' }), 'bad_output', 'brain_rate_limit'],
    ['non-JSON', () => new Response('<html>oops</html>', { status: 200 }), 'bad_output', 'brain_not_json'],
    ['503 busy', () => json(503, { ok: false, code: 'busy' }), 'busy', 'brain_busy'],
    ['503 disabled', () => json(503, { ok: false, code: 'disabled' }), 'spawn_failed', 'brain_disabled'],
    ['401', () => json(401, { ok: false, code: 'unauthorized' }), 'spawn_failed', 'brain_unauthorized'],
    ['400', () => json(400, { ok: false, code: 'bad_request', detail: 'unknown_field' }), 'spawn_failed', 'brain_status:400'],
    ['500', () => json(500, { ok: false, code: 'internal' }), 'spawn_failed', 'brain_protocol'],
    ['too large', () => new Response('x'.repeat(3 * 1024 * 1024), { status: 200 }), 'bad_output', 'brain_response_too_large'],
  ];
  it.each(transport)('maps %s', async (_n, respond, code, detail) => {
    const f = fakeFetch(respond);
    const result = await driver(f.fn).step(input());
    expect(result).toEqual({ ok: false, code, detail });
  });

  it('a connection failure is spawn_failed and never leaks the secret, prompt or transcript', async () => {
    const f = fakeFetch(() => {
      const err = new TypeError(`fetch failed ${SECRET} ${TRANSCRIPT}`);
      (err as { cause?: unknown }).cause = { code: 'ECONNREFUSED' };
      throw err;
    });
    const result = await driver(f.fn).step(input());
    expect(result).toMatchObject({ ok: false, code: 'spawn_failed' });
    const text = JSON.stringify(result);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('PRIVATE');
    expect(text).not.toContain(SYSTEM);
  });

  it('opens the breaker after repeated availability failures and then stops calling', async () => {
    const f = fakeFetch(() => json(200, { ok: false, code: 'timeout', detail: 'after_ms:90000' }));
    const d = driver(f.fn, { breakerFailures: 2, breakerCooldownMs: 60_000 });
    expect(await d.step(input())).toMatchObject({ code: 'timeout' });
    expect(await d.step(input())).toMatchObject({ code: 'timeout' });
    expect(await d.step(input())).toEqual({ ok: false, code: 'spawn_failed', detail: 'circuit_open' });
    expect(f.calls).toHaveLength(2);
  });

  it('model and login failures do not open the breaker', async () => {
    const f = fakeFetch(() => json(200, { ok: false, code: 'login_expired', detail: '' }));
    const d = driver(f.fn, { breakerFailures: 1 });
    for (let i = 0; i < 3; i += 1) expect(await d.step(input())).toMatchObject({ code: 'login_expired' });
    expect(f.calls).toHaveLength(3);
  });

  it('refuses a short secret, a non-http URL and an invalid request id', async () => {
    expect(() => new BrainDriver({ url: 'http://b', secret: 'short', stepTimeoutMs: 1000 })).toThrow('brain_secret_invalid');
    expect(() => new BrainDriver({ url: 'file:///etc/passwd', secret: SECRET, stepTimeoutMs: 1000 })).toThrow('brain_url_invalid');
    const f = fakeFetch(() => json(200, successBody));
    expect(await driver(f.fn).step({ ...input(), requestId: 'bad id!' })).toMatchObject({ code: 'bad_output', detail: 'request_id_invalid' });
    expect(f.calls).toHaveLength(0);
  });

  it('an already aborted signal never sends', async () => {
    const f = fakeFetch(() => json(200, successBody));
    const c = new AbortController();
    c.abort();
    expect(await driver(f.fn).step(input(c.signal))).toMatchObject({ code: 'cancelled' });
    expect(f.calls).toHaveLength(0);
  });

  it('parseBrainStepBody clamps odd numbers instead of failing', () => {
    const r = parseBrainStepBody({ ...successBody, duration_ms: -5, safety_stops: 'x', usage: { input_tokens: -3 } });
    expect(r.ok && r.duration_ms).toBe(0);
    expect(r.ok && r.safety_stops).toBe(null);
    expect(r.ok && r.usage.input_tokens).toBe(0);
  });
});

describe('BrainDriver against a local HTTP server (abort and timeout)', () => {
  let server: http.Server | null = null;
  const closed: string[] = [];
  afterEach(async () => {
    server?.closeAllConnections?.();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
  });

  async function hangingServer(): Promise<string> {
    server = http.createServer((req) => {
      req.on('close', () => closed.push('closed'));
      // Never answers.
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('the caller\'s abort ends the request at once with cancelled, and the brain sees the connection close', async () => {
    const url = await hangingServer();
    const d = new BrainDriver({ url, secret: SECRET, stepTimeoutMs: 10_000 });
    const c = new AbortController();
    const started = Date.now();
    setTimeout(() => c.abort(), 50);
    const result = await d.step(input(c.signal));
    expect(result).toMatchObject({ ok: false, code: 'cancelled' });
    expect(Date.now() - started).toBeLessThan(2_000);
    await new Promise((r) => setTimeout(r, 50));
    expect(closed.length).toBeGreaterThan(0);
  });

  it('the client timeout answers timeout', async () => {
    const url = await hangingServer();
    const d = new BrainDriver({ url, secret: SECRET, stepTimeoutMs: 100 });
    const result = await d.step(input());
    expect(result).toEqual({ ok: false, code: 'timeout', detail: 'client_timeout' });
  });
});

describe('ScriptedDriver', () => {
  it('replays outcomes in order and records what it was sent', async () => {
    const d = new ScriptedDriver(['first', scriptedFailure('overloaded'), (i) => `echo ${i.requestId}`]);
    expect(await d.step(input())).toMatchObject({ ok: true, text: 'first' });
    expect(await d.step(input())).toMatchObject({ ok: false, code: 'overloaded' });
    expect(await d.step(input())).toMatchObject({ ok: true, text: 'echo hturn1s1' });
    expect(await d.step(input())).toMatchObject({ ok: false, code: 'bad_output', detail: 'script_exhausted' });
    expect(d.calls).toHaveLength(4);
    expect(d.calls[0]).toMatchObject({ system: SYSTEM, transcript: TRANSCRIPT, requestId: 'hturn1s1' });
  });

  it('a delayed outcome honours abort', async () => {
    const d = new ScriptedDriver([{ delayMs: 5_000, then: 'late' }]);
    const c = new AbortController();
    setTimeout(() => c.abort(), 20);
    expect(await d.step(input(c.signal))).toMatchObject({ ok: false, code: 'cancelled' });
    expect(d.calls[0].aborted).toBe(true);
  });

  it('refuses to construct in production', () => {
    expect(() => new ScriptedDriver([], { nodeEnv: 'production' })).toThrow('scripted_driver_refused_in_production');
    expect(() => new ScriptedDriver([], { nodeEnv: 'test' })).not.toThrow();
  });

  it('scriptedSuccess fills the brain shape', () => {
    expect(scriptedSuccess('x')).toMatchObject({ ok: true, model_reported: 'claude-opus-5-5', effort_requested: 'medium' });
  });
});
