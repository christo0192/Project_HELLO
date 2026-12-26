/**
 * Every kind of request the call-back line answers, as one list, and what the router did with each:
 * status, content type, body, what it asked the store, what it logged. The answers of the version
 * without inbound bridging are kept in fixtures/plivo-callback-answers.json; the switched-off test
 * compares the router with them. Built values only, and the file holds placeholders for them.
 */
import express, { type Router } from 'express';
import request from 'supertest';
import { vi } from 'vitest';
import { loadPlivoCallbackConfig } from '../../integrations/plivo-callback/config.js';
import type { PlivoCallbackRouterDeps } from '../../integrations/plivo-callback/router.js';
import type { PlivoCallbackStore } from '../../integrations/plivo-callback/stores.js';
import { plivoV3Signature } from '../../integrations/plivo-phone/verify.js';

export const MOUNT = '/api/integrations/plivo-callback';
export const BASE = `https://api.example.test${MOUNT}`;
export const KEY = ['Kq', 'w'.repeat(30), '_-', 'z'.repeat(11)].join('');
export const SIGNING_TOKEN = ['tk', 'a'.repeat(20)].join('');
export const AUDIO_BASE = 'https://web.example.test/phone-callback';
export const CALL_UUID = ['aaaaaaaa', 'bbbb', '4ccc', '8ddd', 'eeeeeeeeeeee'].join('-');
export const FROM = ['91', '9', '000000001'].join('');
export const LINE = ['91', '80', '00000002'].join('');
/** 11:30 in India: inside calling hours. */
export const NOW = new Date('2026-12-26T06:00:00.000Z');

export const ON_ENV: Record<string, string> = {
  PLIVO_CALLBACK_ENABLED: 'on',
  PLIVO_CALLBACK_URL_KEY: KEY,
  PLIVO_CALLBACK_BASE_URL: BASE,
};

export interface CallbackCase {
  readonly name: string;
  readonly route?: string;
  readonly method?: 'post' | 'get';
  readonly env?: Record<string, string>;
  readonly key?: string;
  readonly params?: Record<string, unknown>;
  readonly raw?: { readonly type: string; readonly body: string };
  readonly sign?: 'good' | 'bad';
  readonly clips?: boolean;
  readonly store?: { readonly [K in keyof PlivoCallbackStore]?: unknown };
}

const call = { CallUUID: CALL_UUID, From: FROM, To: LINE };
const signedEnv = { ...ON_ENV, PLIVO_AUTH_TOKEN: SIGNING_TOKEN };
const throws = new Error('driver text that must stay inside');

function build(): CallbackCase[] {
  const out: CallbackCase[] = [];
  for (const greeting of ['open', 'closed', 'limited']) {
    for (const replay of [false, true]) {
      for (const clips of [false, true]) {
        out.push({
          name: `answer ${greeting}${replay ? ' replay' : ''}${clips ? ' clips' : ''}`, route: 'answer', params: call, clips,
          env: { ...ON_ENV, PLIVO_CALLBACK_AUDIO_BASE_URL: AUDIO_BASE }, store: { answer: { greeting, replay } },
        });
      }
    }
  }
  const froms: Array<[string, unknown]> = [
    ['with +', `+${FROM}`], ['absent', undefined], ['empty', ''], ['withheld', 'anonymous'], ['foreign', '14155550100'],
    ['too short', FROM.slice(0, 11)], ['too long', `${FROM}1`], ['leading 0', `0${FROM.slice(2)}`], ['landline shape', LINE],
    ['twice', [FROM, FROM]], ['spaces', ` ${FROM}`],
  ];
  for (const [label, From] of froms) {
    out.push({ name: `answer From ${label}`, route: 'answer', params: { CallUUID: CALL_UUID, To: LINE, ...(From === undefined ? {} : { From }) } });
  }
  out.push(
    { name: 'answer To absent', route: 'answer', params: { CallUUID: CALL_UUID, From: FROM } },
    { name: 'answer upper-case id and lower-case names', route: 'answer', params: { calluuid: CALL_UUID.toUpperCase(), from: FROM, to: LINE } },
    { name: 'answer invalid', route: 'answer', params: call, store: { answer: null } },
    { name: 'answer store error', route: 'answer', params: call, store: { answer: throws } },
    { name: 'answer no parameters', route: 'answer', params: {} },
    { name: 'answer JSON body', route: 'answer', raw: { type: 'application/json', body: JSON.stringify(call) } },
    { name: 'answer oversize body', route: 'answer', params: { ...call, Pad: 'p'.repeat(20_000) } },
  );
  for (const [label, CallUUID] of [['bad', 'x'], ['no dashes', CALL_UUID.replace(/-/g, '')], ['quoted', `'${CALL_UUID}'`]]) {
    for (const route of ['answer', 'digits', 'hangup']) {
      out.push({ name: `${route} call id ${label}`, route, params: { ...call, CallUUID } });
    }
  }
  for (const say of ['press1', 'confirm9', 'optout_done', 'goodbye']) {
    for (const clips of [false, true]) {
      out.push({
        name: `digits ${say}${clips ? ' clips' : ''}`, route: 'digits', params: { ...call, Digits: '1' }, clips,
        env: { ...ON_ENV, PLIVO_CALLBACK_AUDIO_BASE_URL: AUDIO_BASE },
        store: { digits: { say, outcome: say === 'confirm9' ? null : 'stamped' } },
      });
    }
  }
  for (const Digits of ['9', '12', '*', '#', 'x', '']) {
    out.push({ name: `digits key "${Digits}"`, route: 'digits', params: { ...call, Digits } });
  }
  out.push(
    { name: 'digits stale', route: 'digits', params: { ...call, Digits: '1' }, store: { digits: 'stale' } },
    { name: 'digits opt-out failed', route: 'digits', params: { ...call, Digits: '9' }, store: { digits: { say: 'goodbye', outcome: 'opt_out_failed' } } },
    { name: 'digits store error', route: 'digits', params: { ...call, Digits: '9' }, store: { digits: throws } },
    { name: 'hangup', route: 'hangup', params: { ...call, BillDuration: '37' } },
    { name: 'hangup no duration', route: 'hangup', params: call },
    { name: 'hangup bad duration', route: 'hangup', params: { ...call, BillDuration: '-3' } },
    { name: 'hangup store error', route: 'hangup', params: call, store: { hangup: throws } },
  );
  for (const route of ['answer', 'digits', 'hangup']) {
    out.push(
      { name: `${route} disabled`, route, params: call, env: { ...ON_ENV, PLIVO_CALLBACK_ENABLED: 'off' } },
      { name: `${route} no base URL`, route, params: call, env: { ...ON_ENV, PLIVO_CALLBACK_BASE_URL: '' } },
      { name: `${route} wrong key`, route, params: call, key: `${KEY.slice(0, -1)}y` },
      { name: `${route} signature good`, route, params: call, env: signedEnv, sign: 'good' },
      { name: `${route} signature bad`, route, params: call, env: signedEnv, sign: 'bad' },
      { name: `${route} signature missing`, route, params: call, env: signedEnv },
      { name: `${route} GET`, route, method: 'get' },
    );
  }
  out.push({ name: 'unknown sub-path', route: 'other', params: call });
  return out;
}

export const CALLBACK_CASES: readonly CallbackCase[] = build();

export interface CaseResult {
  readonly status: number;
  readonly type: string;
  readonly body: string;
  readonly store: ReadonlyArray<readonly [string, unknown]>;
  readonly logs: ReadonlyArray<Record<string, unknown>>;
}

/** Captures the logger's lines while `run` runs. */
export async function withLogs<T>(run: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const lines: string[] = [];
  const keep = (...a: unknown[]): void => { lines.push(a.map(String).join(' ')); };
  const spies = (['log', 'info', 'warn', 'error'] as const).map((k) => vi.spyOn(console, k).mockImplementation(keep));
  const write = process.stdout.write.bind(process.stdout) as (...a: unknown[]) => boolean;
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
    if (String(chunk).startsWith('{"timestamp"')) { lines.push(String(chunk)); return true; }
    return write(chunk, ...rest);
  }) as typeof process.stdout.write);
  try {
    return { value: await run(), lines };
  } finally {
    for (const s of [...spies, out]) s.mockRestore();
  }
}

const MASKS: ReadonlyArray<readonly [string, string]> = [
  [['Interview', 'Kickstart'].join(' '), '{company}'],
  [KEY, '{key}'], [CALL_UUID, '{call}'], [FROM, '{from}'], [LINE, '{line}'],
];
function mask<T>(value: T): T {
  let text = JSON.stringify(value);
  for (const [real, name] of MASKS) text = text.split(real).join(name);
  return JSON.parse(text) as T;
}

/** Sends one case through a router made by `make` and returns everything that could be noticed. */
export async function runCase(
  c: CallbackCase, make: (deps: PlivoCallbackRouterDeps) => Router,
): Promise<CaseResult> {
  const asked: Array<[string, unknown]> = [];
  const answers: Record<string, unknown> = {
    answer: { greeting: 'open', replay: false }, digits: { say: 'press1', outcome: 'unmatched' }, hangup: undefined, ...c.store,
  };
  const method = (name: string) => async (input: unknown): Promise<never> => {
    asked.push([name, input]);
    const a = answers[name];
    if (a instanceof Error) throw a;
    return a as never;
  };
  const store = { answer: method('answer'), digits: method('digits'), hangup: method('hangup') } as PlivoCallbackStore;
  const app = express();
  app.use(MOUNT, make({
    config: loadPlivoCallbackConfig((c.env ?? ON_ENV) as NodeJS.ProcessEnv), store, clock: () => NOW,
    audio: { usable: () => c.clips === true },
  }));
  app.use((_req, res) => res.status(401).json({ error: 'below the mount' }));

  const url = `${MOUNT}/${c.key ?? KEY}/${c.route}`;
  const { value: res, lines } = await withLogs(async () => {
    if (c.method === 'get') return request(app).get(url);
    let req = request(app).post(url);
    if (c.sign) {
      const params = (c.params ?? {}) as Record<string, string>;
      const token = c.sign === 'good' ? SIGNING_TOKEN : `${SIGNING_TOKEN}x`;
      req = req.set('X-Plivo-Signature-V3', plivoV3Signature(token, `${BASE}/${KEY}/${c.route}`, params, 'n1'))
        .set('X-Plivo-Signature-V3-Nonce', 'n1');
    }
    return c.raw ? req.type(c.raw.type).send(c.raw.body) : req.type('form').send(c.params ?? {});
  });
  const logs = lines.map((l) => {
    const { timestamp: _t, correlationId: _c, ...rest } = JSON.parse(l) as Record<string, unknown>;
    return rest;
  });
  return mask({ status: res.status, type: res.headers['content-type'] ?? '', body: res.text ?? '', store: asked, logs });
}
