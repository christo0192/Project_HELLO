/**
 * M042 part B, S6: the outbound assessment.update client (integrations/ashby-partner/ashby-update.ts).
 * The constant Ashby origin, Basic auth with the key as the user name and a blank password, JSON,
 * redirect 'error', a timeout, a bounded read, closed results for every answer Ashby can give (200
 * success, 200 success:false with or without a code, 401, 403, 429 with Retry-After, 5xx, network,
 * timeout, non-JSON, oversize), and the test transport refused outside NODE_ENV=test. Invented data.
 */
import { describe, expect, it } from 'vitest';
import {
  ASHBY_UPDATE_URL,
  createAshbyUpdateClient,
  type AshbyTransport,
  type AshbyTransportInit,
} from '../integrations/ashby-partner/ashby-update.js';

const KEYLIKE = ['invented', 'ashby', 'k3y', 'abcdefghij'].join('-');
const BODY = { assessment_id: '6f000000-0000-4000-8000-0000000000a1', timestamp: 1, assessment_status: { identifier: 'status', label: 'Status', type: 'string', value: 'Started' } };

function respond(status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
    body: new Response(text).body,
  };
}

function capture(answer: () => ReturnType<typeof respond> | Promise<never>) {
  const seen: Array<{ url: string; init: AshbyTransportInit }> = [];
  const transport: AshbyTransport = async (url, init) => {
    seen.push({ url, init });
    return answer();
  };
  return { seen, client: createAshbyUpdateClient({ transport, nodeEnv: 'test' }) };
}

describe('the request', () => {
  it('POSTs JSON to the constant Ashby URL with Basic auth (key as user, blank password) and no redirects', async () => {
    const { seen, client } = capture(() => respond(200, { success: true, results: { assessmentId: BODY.assessment_id } }));
    expect(await client.send(KEYLIKE, BODY)).toEqual({ kind: 'ok', httpStatus: 200 });
    expect(seen).toHaveLength(1);
    const { url, init } = seen[0]!;
    expect(url).toBe('https://api.ashbyhq.com/assessment.update');
    expect(url).toBe(ASHBY_UPDATE_URL);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(Buffer.from(init.headers.Authorization!.replace(/^Basic /, ''), 'base64').toString()).toBe(`${KEYLIKE}:`);
    expect(JSON.parse(init.body)).toEqual(BODY);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('a test transport is refused outside NODE_ENV=test (production reaches only the constant origin)', () => {
    const transport: AshbyTransport = async () => respond(200, {});
    expect(() => createAshbyUpdateClient({ transport, nodeEnv: 'production' })).toThrow('ashby_partner_update_test_transport_refused');
    expect(() => createAshbyUpdateClient({ transport, nodeEnv: undefined })).toThrow();
    expect(() => createAshbyUpdateClient({ nodeEnv: 'production' })).not.toThrow();
  });
});

describe('closed results', () => {
  const cases: Array<[string, () => ReturnType<typeof respond>, unknown]> = [
    ['200 success', () => respond(200, { success: true, results: { assessmentId: 'x' } }), { kind: 'ok', httpStatus: 200 }],
    ['200 success without results', () => respond(200, { success: true }), { kind: 'bad_response', httpStatus: 200 }],
    ['200 success:false (today\'s shape: errors[].message)', () => respond(200, { success: false, errors: [{ message: 'Assessment not found for a@example.com' }] }), { kind: 'rejected', httpStatus: 200, code: 'other' }],
    ['200 success:false with a closed code', () => respond(200, { success: false, errors: ['x'], errorInfo: { code: 'assessment_not_found' } }), { kind: 'rejected', httpStatus: 200, code: 'assessment_not_found' }],
    ['200 success:false with an unsafe code', () => respond(200, { success: false, errorInfo: { code: 'Bad Code <x>' } }), { kind: 'rejected', httpStatus: 200, code: 'other' }],
    ['200 success:false meaning permission', () => respond(200, { success: false, errorInfo: { code: 'missing_permission' } }), { kind: 'auth', httpStatus: 200 }],
    ['401', () => respond(401, { success: false }), { kind: 'auth', httpStatus: 401 }],
    ['403', () => respond(403, 'Forbidden'), { kind: 'auth', httpStatus: 403 }],
    ['429 with seconds', () => respond(429, '', { 'retry-after': '42' }), { kind: 'rate_limited', httpStatus: 429, retryAfterSec: 42 }],
    ['429 without Retry-After', () => respond(429, ''), { kind: 'rate_limited', httpStatus: 429, retryAfterSec: null }],
    ['500', () => respond(500, 'oops'), { kind: 'unavailable', httpStatus: 500 }],
    ['503', () => respond(503, ''), { kind: 'unavailable', httpStatus: 503 }],
    ['404 html', () => respond(404, '<html>'), { kind: 'bad_response', httpStatus: 404 }],
    ['400 json', () => respond(400, { success: false, errors: [{ message: 'bad' }] }), { kind: 'rejected', httpStatus: 400, code: 'other' }],
    ['200 not json', () => respond(200, 'not json'), { kind: 'bad_response', httpStatus: 200 }],
    ['200 array', () => respond(200, [1]), { kind: 'bad_response', httpStatus: 200 }],
  ];
  it.each(cases)('%s', async (_name, answer, expected) => {
    const { client } = capture(answer);
    expect(await client.send(KEYLIKE, BODY)).toEqual(expected);
  });

  it('an answer over 64 KB is not read past the limit', async () => {
    const { client } = capture(() => respond(200, JSON.stringify({ success: true, results: { assessmentId: 'x' }, pad: 'p'.repeat(70 * 1024) })));
    expect(await client.send(KEYLIKE, BODY)).toEqual({ kind: 'bad_response', httpStatus: 200 });
  });

  it('a network error and a timeout are unavailable', async () => {
    const down = createAshbyUpdateClient({ nodeEnv: 'test', transport: async () => { throw new Error(`refused ${KEYLIKE}`); } });
    expect(await down.send(KEYLIKE, BODY)).toEqual({ kind: 'unavailable', httpStatus: null });
    const slow = createAshbyUpdateClient({
      nodeEnv: 'test',
      timeoutMs: 20,
      transport: (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))),
    });
    expect(await slow.send(KEYLIKE, BODY)).toEqual({ kind: 'unavailable', httpStatus: null });
  });

  it('no result ever carries the key or Ashby\'s message text', async () => {
    const { client } = capture(() => respond(200, { success: false, errors: [{ message: `echo ${KEYLIKE}` }] }));
    const r = await client.send(KEYLIKE, BODY);
    expect(JSON.stringify(r)).not.toContain(KEYLIKE);
    expect(JSON.stringify(r)).not.toContain('echo');
  });
});
