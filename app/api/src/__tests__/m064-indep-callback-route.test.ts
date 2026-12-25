/**
 * M064 independent tests (WP-T1): the public call-back route,
 * `createPlivoCallbackRouter` (`integrations/plivo-callback/router.ts`).
 *
 * Written blind from design-v4 §5.1, §5.2 (per-request order, the table of
 * routes, the XML templates), §5.3 (what the store answers), §5.5, §5.7 and
 * §8 (AC-B1..B9, B16, B17, B18, B25..B29, B37). The router is mounted at
 * `/api/integrations/plivo-callback` on a bare express app with an injected
 * config, store, clock and audio, as §5.7 prescribes. Expected XML is rebuilt
 * from the §5.2 text by an independent template in this file.
 *
 * Per request, in order (§5.2):
 *   1. not active -> 503 application/json {"ok":false,"error":"plivo_callback_disabled"}
 *   2. key mismatch -> 404 empty, log plivo_callback_key_rejected
 *   3. token provisioned -> V3 over `${base}/${key}/<route>`; failure -> 200
 *      <Response><Hangup/></Response> (/hangup: {"ok":true}), log
 *      plivo_callback_signature_rejected; token absent -> step skipped
 *   4. params (case-insensitive); bad CallUUID -> goodbye XML / {"ok":true},
 *      log plivo_callback_bad_params; From/To strip one '+', accept
 *      ^91[0-9]{10}$, else null
 *   5. store; error -> 200 goodbye XML / {"ok":true}, log plivo_callback_store_error
 *
 * Numbers are built from parts; keys and tokens are built from parts.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createPlivoCallbackRouter } from '../integrations/plivo-callback/router.js';
import {
  loadPlivoCallbackConfig,
  type PlivoCallbackConfig,
} from '../integrations/plivo-callback/config.js';
import type {
  CallbackGreeting,
  CallbackSay,
  PlivoCallbackStore,
} from '../integrations/plivo-callback/stores.js';
import type { CallbackAudio, CallbackClipKey } from '../integrations/plivo-callback/audio.js';
import { plivoV3Signature } from '../integrations/plivo-phone/verify.js';

// ── Fixtures ────────────────────────────────────────────────────────────
const MOUNT = '/api/integrations/plivo-callback';
const BASE = 'https://api.example.test/api/integrations/plivo-callback';
const AUDIO_BASE = 'https://web.example.test/phone-callback';
/** 45 characters of the allowed class. */
const URL_KEY = ['cbk', 'Q'.repeat(18), '_', 'r'.repeat(18), '-', 'w'.repeat(4)].join('');
/** 18 characters: a provisioned carrier token. */
const CARRIER_TOKEN = ['plv', 'x'.repeat(14), '7'].join('');
const CALL_UUID = '5f2b3c4d-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
const OTHER_UUID = '0a0b0c0d-1111-4222-8333-444455556666';
/** Caller: '91' + 10 digits, as Plivo sends inbound numbers (no '+'). */
const CALLER_DIGITS = '91' + '9' + '000000017';
const CALLER_E164 = `+${CALLER_DIGITS}`;
const LINE_DIGITS = '91' + '8' + '000000099';
const LINE_E164 = `+${LINE_DIGITS}`;
const NOW = new Date('2026-12-26T06:30:00.000Z');

const TEXT: Record<CallbackClipKey, string> = {
  greet_open:
    'Hello! This is Christy, from the hiring team at Interview Kickstart. You may have missed our call about a job opportunity. For a call back now, press 1. To stop calls from us, press 9.',
  greet_closed:
    'Hello! This is Christy, from the hiring team at Interview Kickstart. Our calling hours are 9 AM to 9 PM, India time. To stop calls from us, press 9.',
  press1:
    'Thank you. If a call back is possible right now, you will get a call from us within a couple of minutes. Please keep your phone nearby.',
  confirm9:
    'You pressed 9. To confirm that you do not want any more calls from us, press 9 again. To cancel, press any other key.',
  optout_done:
    'Thank you. Your request is noted. You will not get any more calls from us on this number. Goodbye.',
  goodbye: 'Thank you for calling. Goodbye.',
};
const FILE: Record<CallbackClipKey, string> = {
  greet_open: 'cb-greet-open-v1.wav',
  greet_closed: 'cb-greet-closed-v1.wav',
  press1: 'cb-press1-v1.wav',
  confirm9: 'cb-confirm9-v1.wav',
  optout_done: 'cb-optout-done-v1.wav',
  goodbye: 'cb-goodbye-v1.wav',
};

const SPEAK: CallbackAudio = { usable: () => false };
const PLAY: CallbackAudio = { usable: () => true };

const OUTCOMES = [
  'stamped', 'again', 'in_call', 'closed', 'booked', 'soon', 'out_of_hours', 'tomorrow',
  'unmatched', 'opted_out', 'opt_out_no_candidate', 'opt_out_failed', 'opt_out_cancelled',
  'no_key', 'rate_limited',
] as const;
const FIXED_CODES = [
  'plivo_callback_key_rejected',
  'plivo_callback_signature_rejected',
  'plivo_callback_bad_params',
  'plivo_callback_store_error',
  'plivo_callback_opt_out_failed',
];

function cfg(over: Partial<PlivoCallbackConfig> = {}): PlivoCallbackConfig {
  return {
    enabled: true,
    key: URL_KEY,
    baseUrl: BASE,
    audioBaseUrl: AUDIO_BASE,
    authToken: null,
    active: true,
    ...over,
  };
}

// ── Independent §5.2 templates ──────────────────────────────────────────
function prompt(k: CallbackClipKey, audio: CallbackAudio, audioBase = AUDIO_BASE): string {
  return audio.usable(k)
    ? `<Play>${audioBase}/${FILE[k]}</Play>`
    : `<Speak voice="WOMAN" language="en-US">${TEXT[k]}</Speak>`;
}
function gd(valid: string, inner: string): string {
  return `<GetDigits action="${BASE}/${URL_KEY}/digits" method="POST" timeout="8" digitTimeout="2" numDigits="1" retries="1" validDigits="${valid}" redirect="true" log="false">${inner}</GetDigits>`;
}
function greetingXml(g: CallbackGreeting, audio: CallbackAudio = SPEAK): string {
  if (g === 'limited') return '<Response><Hangup reason="busy"/></Response>';
  const open = g === 'open';
  return `<Response>${gd(open ? '19' : '9', prompt(open ? 'greet_open' : 'greet_closed', audio))}${prompt('goodbye', audio)}<Hangup/></Response>`;
}
function sayXml(s: CallbackSay, audio: CallbackAudio = SPEAK): string {
  if (s === 'confirm9') {
    return `<Response>${gd('0123456789*#', prompt('confirm9', audio))}${prompt('goodbye', audio)}<Hangup/></Response>`;
  }
  return `<Response>${prompt(s, audio)}<Hangup/></Response>`;
}
const GOODBYE = sayXml('goodbye');
const HANGUP = '<Response><Hangup/></Response>';

// ── Store fake ──────────────────────────────────────────────────────────
type AnswerFn = PlivoCallbackStore['answer'];
type DigitsFn = PlivoCallbackStore['digits'];
type HangupFn = PlivoCallbackStore['hangup'];

function makeStore(o: { answer?: AnswerFn; digits?: DigitsFn; hangup?: HangupFn } = {}) {
  const answer = vi.fn<AnswerFn>(o.answer ?? (async () => ({ greeting: 'open', replay: false })));
  const digits = vi.fn<DigitsFn>(o.digits ?? (async () => ({ say: 'press1', outcome: 'stamped' })));
  const hangup = vi.fn<HangupFn>(o.hangup ?? (async () => undefined));
  const store: PlivoCallbackStore = { answer, digits, hangup };
  const touched = () => answer.mock.calls.length + digits.mock.calls.length + hangup.mock.calls.length;
  return { store, answer, digits, hangup, touched };
}

/** A store that follows §5.3's digit rules for one row per CallUUID. */
function sqlLikeStore(greeting: CallbackGreeting = 'open') {
  const rows = new Map<string, { step: 'greeted' | 'confirm_9' | 'done'; outcome: string | null }>();
  return makeStore({
    answer: async ({ callUuid }) => {
      const replay = rows.has(callUuid);
      if (!replay) rows.set(callUuid, { step: greeting === 'limited' ? 'done' : 'greeted', outcome: null });
      return { greeting, replay };
    },
    digits: async ({ callUuid, digits, from }) => {
      const r = rows.get(callUuid);
      if (r === undefined || r.step === 'done') return 'stale';
      const d = /^[0-9*#]$/.test(digits) ? digits : 'other';
      if (r.step === 'greeted') {
        if (d === '1' && greeting === 'open') {
          r.step = 'done';
          r.outcome = 'unmatched';
          return { say: 'press1', outcome: 'unmatched' };
        }
        if (d === '9') {
          r.step = 'confirm_9';
          return { say: 'confirm9', outcome: null };
        }
        r.step = 'done';
        r.outcome = 'no_key';
        return { say: 'goodbye', outcome: 'no_key' };
      }
      r.step = 'done';
      if (d !== '9') {
        r.outcome = 'opt_out_cancelled';
        return { say: 'goodbye', outcome: 'opt_out_cancelled' };
      }
      if (from === null) {
        r.outcome = 'opt_out_failed';
        return { say: 'goodbye', outcome: 'opt_out_failed' };
      }
      r.outcome = 'opted_out';
      return { say: 'optout_done', outcome: 'opted_out' };
    },
  });
}

// ── App and requests ────────────────────────────────────────────────────
function buildApp(deps: Parameters<typeof createPlivoCallbackRouter>[0]) {
  const app = express();
  app.use(MOUNT, createPlivoCallbackRouter(deps));
  return app;
}
function appWith(store: PlivoCallbackStore, over: Partial<PlivoCallbackConfig> = {}, audio: CallbackAudio = SPEAK) {
  return buildApp({ config: cfg(over), store, clock: () => NOW, audio });
}

type Route = 'answer' | 'digits' | 'hangup';
function post(
  app: express.Express,
  route: Route,
  params: Record<string, string> | string,
  opts: { key?: string; headers?: Record<string, string> } = {},
) {
  const key = opts.key ?? URL_KEY;
  let r = request(app).post(`${MOUNT}/${key}/${route}`).type('form');
  for (const [h, v] of Object.entries(opts.headers ?? {})) r = r.set(h, v);
  return r.send(params);
}
function signed(
  app: express.Express,
  route: Route,
  params: Record<string, string>,
  opts: { signUrl?: string; token?: string; nonce?: string; key?: string } = {},
) {
  const nonce = opts.nonce ?? 'nonce-12345';
  const url = opts.signUrl ?? `${BASE}/${URL_KEY}/${route}`;
  const signature = plivoV3Signature(opts.token ?? CARRIER_TOKEN, url, params, nonce);
  return post(app, route, params, {
    key: opts.key,
    headers: { 'X-Plivo-Signature-V3': signature, 'X-Plivo-Signature-V3-Nonce': nonce },
  });
}

const ANSWER_PARAMS = { CallUUID: CALL_UUID, From: CALLER_DIGITS, To: LINE_DIGITS, Direction: 'inbound' };
const DIGITS_PARAMS = (d: string) => ({ CallUUID: CALL_UUID, From: CALLER_DIGITS, To: LINE_DIGITS, Digits: d });
const HANGUP_PARAMS = { CallUUID: CALL_UUID, From: CALLER_DIGITS, To: LINE_DIGITS, BillDuration: '37', HangupCause: 'NORMAL_CLEARING' };

// ── Log capture (logger: warn -> console.warn, error -> console.error,
//    info/debug -> process.stdout.write) ─────────────────────────────────
interface LogEntry { level?: string; component?: string; event?: string; error_category?: string; error_type?: string }
function captureLogs() {
  const lines: string[] = [];
  const push = (...a: unknown[]) => {
    lines.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
  };
  const spies = [
    vi.spyOn(console, 'log').mockImplementation(push),
    vi.spyOn(console, 'info').mockImplementation(push),
    vi.spyOn(console, 'warn').mockImplementation(push),
    vi.spyOn(console, 'error').mockImplementation(push),
    vi.spyOn(console, 'debug').mockImplementation(push),
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      push(String(chunk));
      return true;
    }) as never),
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
      push(String(chunk));
      return true;
    }) as never),
  ];
  return {
    lines,
    restore: () => spies.forEach((s) => s.mockRestore()),
    entries(): LogEntry[] {
      const out: LogEntry[] = [];
      for (const raw of lines) {
        for (const line of raw.split('\n')) {
          const t = line.trim();
          if (!t.startsWith('{')) continue;
          try {
            const e = JSON.parse(t) as LogEntry;
            if (e.component === 'plivo-callback') out.push(e);
          } catch {
            /* not a logger line */
          }
        }
      }
      return out;
    },
  };
}
let logs: ReturnType<typeof captureLogs> | null = null;
function startLogs() {
  logs = captureLogs();
  return logs;
}
afterEach(() => {
  logs?.restore();
  logs = null;
});
function hasCode(entries: LogEntry[], code: string, level?: string): boolean {
  return entries.some((e) => e.error_category === code && (level === undefined || e.level === level));
}

function isXml(res: request.Response): void {
  expect(res.status).toBe(200);
  expect(res.headers['content-type']).toMatch(/^text\/xml/);
}

// ═══════════════════════════════════════════════════════════════════════
// Step 1 — the switch (AC-B1)
// ═══════════════════════════════════════════════════════════════════════
describe('M064 route step 1: not active -> 503 JSON, no store, no verify (AC-B1)', () => {
  const inactive: { label: string; config: PlivoCallbackConfig }[] = [
    { label: 'switch off (hand-built)', config: cfg({ enabled: false, active: false }) },
    {
      label: 'switch off (loader)',
      config: loadPlivoCallbackConfig({
        PLIVO_CALLBACK_URL_KEY: URL_KEY,
        PLIVO_CALLBACK_BASE_URL: BASE,
      } as NodeJS.ProcessEnv),
    },
    {
      label: 'key too short (loader)',
      config: loadPlivoCallbackConfig({
        PLIVO_CALLBACK_ENABLED: 'on',
        PLIVO_CALLBACK_URL_KEY: URL_KEY.slice(0, 42),
        PLIVO_CALLBACK_BASE_URL: BASE,
      } as NodeJS.ProcessEnv),
    },
    {
      label: 'base URL empty (loader)',
      config: loadPlivoCallbackConfig({
        PLIVO_CALLBACK_ENABLED: 'on',
        PLIVO_CALLBACK_URL_KEY: URL_KEY,
      } as NodeJS.ProcessEnv),
    },
  ];

  for (const c of inactive) {
    for (const route of ['answer', 'digits', 'hangup'] as const) {
      it(`${c.label}: /${route} answers 503 {"ok":false,"error":"plivo_callback_disabled"}`, async () => {
        const s = makeStore();
        const app = buildApp({ config: c.config, store: s.store, clock: () => NOW, audio: SPEAK });
        const res = await post(app, route, route === 'hangup' ? HANGUP_PARAMS : DIGITS_PARAMS('1'));
        expect(res.status).toBe(503);
        expect(res.headers['content-type']).toMatch(/^application\/json/);
        expect(res.body).toEqual({ ok: false, error: 'plivo_callback_disabled' });
        expect(s.touched()).toBe(0);
      });
    }
  }

  it('the switch is checked before the key: a wrong key while off is still 503, not 404', async () => {
    const s = makeStore();
    const app = appWith(s.store, { enabled: false, active: false });
    const res = await post(app, 'answer', ANSWER_PARAMS, { key: 'x'.repeat(45) });
    expect(res.status).toBe(503);
    expect(s.touched()).toBe(0);
  });

  it('off with a token configured: no signature is even looked at (no signature log)', async () => {
    const s = makeStore();
    const log = startLogs();
    const app = appWith(s.store, { enabled: false, active: false, authToken: CARRIER_TOKEN });
    const res = await post(app, 'answer', ANSWER_PARAMS, {
      headers: { 'X-Plivo-Signature-V3': 'AAAA', 'X-Plivo-Signature-V3-Nonce': 'n' },
    });
    expect(res.status).toBe(503);
    expect(hasCode(log.entries(), 'plivo_callback_signature_rejected')).toBe(false);
    expect(s.touched()).toBe(0);
  });

  it('the 503 body never carries the key', async () => {
    const s = makeStore();
    const res = await post(appWith(s.store, { enabled: false, active: false }), 'answer', ANSWER_PARAMS);
    expect(res.text).not.toContain(URL_KEY);
    expect(JSON.stringify(res.headers)).not.toContain(URL_KEY);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Step 2 — the URL key (AC-B2)
// ═══════════════════════════════════════════════════════════════════════
describe('M064 route step 2: the URL key (AC-B2)', () => {
  const flipLast = URL_KEY.slice(0, -1) + (URL_KEY.endsWith('w') ? 'v' : 'w');
  const wrongKeys: { label: string; key: string }[] = [
    { label: 'same length, last character differs', key: flipLast },
    { label: 'same length, first character differs', key: 'X' + URL_KEY.slice(1) },
    { label: 'a prefix of the key (one character short)', key: URL_KEY.slice(0, -1) },
    { label: 'the key plus one character', key: `${URL_KEY}w` },
    { label: 'the key in upper case', key: URL_KEY.toUpperCase() },
    { label: 'one character', key: 'a' },
    { label: 'over-long (300 characters)', key: 'k'.repeat(300) },
    { label: 'the key with an encoded trailing space', key: `${URL_KEY}%20` },
    { label: 'the key with an encoded NUL', key: `${URL_KEY}%00` },
    { label: 'the key twice', key: URL_KEY + URL_KEY },
  ];

  for (const w of wrongKeys) {
    for (const route of ['answer', 'digits', 'hangup'] as const) {
      it(`${w.label}: /${route} -> 404 with an empty body, no store call`, async () => {
        const s = makeStore();
        const res = await post(appWith(s.store), route, DIGITS_PARAMS('9'), { key: w.key });
        expect(res.status).toBe(404);
        expect(res.text).toBe('');
        expect(s.touched()).toBe(0);
      });
    }
  }

  it('an empty key segment hits the catch-all: 404, empty body, no store call (amendment S2)', async () => {
    const s = makeStore();
    const res = await request(appWith(s.store)).post(`${MOUNT}//answer`).type('form').send(ANSWER_PARAMS);
    expect(res.status).toBe(404);
    expect(res.text).toBe('');
    expect(s.touched()).toBe(0);
  });

  it('a missing key segment, an unknown sub-path or the bare mount: 404 empty (the catch-all)', async () => {
    const s = makeStore();
    const app = appWith(s.store);
    for (const path of [`${MOUNT}/answer`, `${MOUNT}/${URL_KEY}/other`, `${MOUNT}/${URL_KEY}`, `${MOUNT}/`, `${MOUNT}/${URL_KEY}/answer/extra`]) {
      const res = await request(app).post(path).type('form').send(ANSWER_PARAMS);
      expect(res.status, path).toBe(404);
      expect(res.text, path).toBe('');
      expect(res.text + JSON.stringify(res.headers), path).not.toContain(URL_KEY);
    }
    expect(s.touched()).toBe(0);
  });

  it('logs one fixed warn code and never the attempted key, the real key or the path', async () => {
    const s = makeStore();
    const log = startLogs();
    const attempted = 'Z'.repeat(20) + 'y'.repeat(25);
    await post(appWith(s.store), 'answer', ANSWER_PARAMS, { key: attempted });
    await post(appWith(s.store), 'digits', DIGITS_PARAMS('9'), { key: flipLast });
    log.restore();
    const entries = log.entries();
    expect(entries.filter((e) => e.error_category === 'plivo_callback_key_rejected')).toHaveLength(2);
    expect(entries.every((e) => e.level === 'warn' && e.event === 'unknown_event')).toBe(true);
    const blob = log.lines.join('\n');
    for (const secret of [attempted, flipLast, URL_KEY, MOUNT, CALLER_DIGITS, CALL_UUID]) {
      expect(blob).not.toContain(secret);
    }
  });

  it('a rejected key leaks neither key into the response body or headers', async () => {
    const s = makeStore();
    const res = await post(appWith(s.store), 'answer', ANSWER_PARAMS, { key: flipLast });
    const blob = res.text + JSON.stringify(res.headers);
    expect(blob).not.toContain(URL_KEY);
    expect(blob).not.toContain(flipLast);
  });

  it('a wrong key is rejected before the signature: a valid V3 over the real URL still gets 404', async () => {
    const s = makeStore();
    const log = startLogs();
    const app = appWith(s.store, { authToken: CARRIER_TOKEN });
    const res = await signed(app, 'answer', ANSWER_PARAMS, { key: flipLast });
    expect(res.status).toBe(404);
    expect(res.text).toBe('');
    expect(hasCode(log.entries(), 'plivo_callback_signature_rejected')).toBe(false);
    expect(s.touched()).toBe(0);
  });

  it('other methods on a route with the right key: 404 empty, no store (the catch-all)', async () => {
    const s = makeStore();
    const app = appWith(s.store);
    const responses = [
      await request(app).get(`${MOUNT}/${URL_KEY}/answer`),
      await request(app).put(`${MOUNT}/${URL_KEY}/digits`).type('form').send(DIGITS_PARAMS('9')),
      await request(app).delete(`${MOUNT}/${URL_KEY}/hangup`),
      await request(app).patch(`${MOUNT}/${URL_KEY}/answer`).type('form').send(ANSWER_PARAMS),
    ];
    for (const res of responses) {
      expect(res.status).toBe(404);
      expect(res.text).toBe('');
    }
    expect(s.touched()).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Step 3 — the signature (AC-B4)
// ═══════════════════════════════════════════════════════════════════════
describe('M064 route step 3: token not provisioned -> the key alone authenticates (AC-B4)', () => {
  it('no signature headers: a valid key passes and the store is called', async () => {
    const s = makeStore();
    const res = await post(appWith(s.store), 'answer', ANSWER_PARAMS);
    isXml(res);
    expect(res.text).toBe(greetingXml('open'));
    expect(s.answer).toHaveBeenCalledTimes(1);
  });

  it('garbage signature headers are ignored when no token is provisioned', async () => {
    const s = makeStore();
    const res = await post(appWith(s.store), 'answer', ANSWER_PARAMS, {
      headers: { 'X-Plivo-Signature-V3': 'garbage', 'X-Plivo-Signature-V3-Nonce': 'n' },
    });
    isXml(res);
    expect(s.answer).toHaveBeenCalledTimes(1);
  });

  it('a 15-character token behaves as unset; a 16-character one enforces V3 (loader)', async () => {
    const t15 = 'm'.repeat(14) + '5';
    const t16 = 'm'.repeat(15) + '6';
    const base = { PLIVO_CALLBACK_ENABLED: 'on', PLIVO_CALLBACK_URL_KEY: URL_KEY, PLIVO_CALLBACK_BASE_URL: BASE };
    const s15 = makeStore();
    const app15 = buildApp({
      config: loadPlivoCallbackConfig({ ...base, PLIVO_AUTH_TOKEN: t15 } as NodeJS.ProcessEnv),
      store: s15.store,
      clock: () => NOW,
      audio: SPEAK,
    });
    const r15 = await post(app15, 'answer', ANSWER_PARAMS);
    expect(r15.text).toBe(greetingXml('open'));
    expect(s15.answer).toHaveBeenCalledTimes(1);

    const s16 = makeStore();
    const app16 = buildApp({
      config: loadPlivoCallbackConfig({ ...base, PLIVO_AUTH_TOKEN: t16 } as NodeJS.ProcessEnv),
      store: s16.store,
      clock: () => NOW,
      audio: SPEAK,
    });
    const r16 = await post(app16, 'answer', ANSWER_PARAMS);
    isXml(r16);
    expect(r16.text).toBe(HANGUP);
    expect(s16.touched()).toBe(0);
    const ok16 = await signed(app16, 'answer', ANSWER_PARAMS, { token: t16 });
    expect(ok16.text).toBe(greetingXml('open'));
    expect(s16.answer).toHaveBeenCalledTimes(1);
  });
});

describe('M064 route step 3: token provisioned -> V3 is mandatory (AC-B4)', () => {
  const withToken = (s: PlivoCallbackStore) => appWith(s, { authToken: CARRIER_TOKEN });

  it('a valid V3 over `${base}/${key}/answer` passes', async () => {
    const s = makeStore();
    const res = await signed(withToken(s.store), 'answer', ANSWER_PARAMS);
    isXml(res);
    expect(res.text).toBe(greetingXml('open'));
    expect(s.answer).toHaveBeenCalledTimes(1);
  });

  it('valid V3 on /digits and /hangup over their own URLs pass', async () => {
    const s = makeStore();
    const app = withToken(s.store);
    const d = await signed(app, 'digits', DIGITS_PARAMS('1'));
    expect(d.text).toBe(sayXml('press1'));
    const h = await signed(app, 'hangup', HANGUP_PARAMS);
    expect(h.status).toBe(200);
    expect(h.body).toEqual({ ok: true });
    expect(s.digits).toHaveBeenCalledTimes(1);
    expect(s.hangup).toHaveBeenCalledTimes(1);
  });

  const failures: { label: string; send: (app: express.Express) => request.Test }[] = [
    { label: 'no headers at all', send: (app) => post(app, 'answer', ANSWER_PARAMS) },
    {
      label: 'missing nonce',
      send: (app) => post(app, 'answer', ANSWER_PARAMS, {
        headers: { 'X-Plivo-Signature-V3': plivoV3Signature(CARRIER_TOKEN, `${BASE}/${URL_KEY}/answer`, ANSWER_PARAMS, 'n1') },
      }),
    },
    {
      label: 'missing signature',
      send: (app) => post(app, 'answer', ANSWER_PARAMS, { headers: { 'X-Plivo-Signature-V3-Nonce': 'n1' } }),
    },
    {
      label: 'wrong signature',
      send: (app) => post(app, 'answer', ANSWER_PARAMS, {
        headers: { 'X-Plivo-Signature-V3': 'AAAAwrongAAAA=', 'X-Plivo-Signature-V3-Nonce': 'n1' },
      }),
    },
    { label: 'signed with another token', send: (app) => signed(app, 'answer', ANSWER_PARAMS, { token: 'o'.repeat(20) }) },
    { label: 'signed over the /digits URL', send: (app) => signed(app, 'answer', ANSWER_PARAMS, { signUrl: `${BASE}/${URL_KEY}/digits` }) },
    {
      label: 'signed over another host',
      send: (app) => signed(app, 'answer', ANSWER_PARAMS, {
        signUrl: `https://evil.example.test/api/integrations/plivo-callback/${URL_KEY}/answer`,
      }),
    },
    {
      label: 'signed over the URL the request appears to come from (http://127.0.0.1)',
      send: (app) => signed(app, 'answer', ANSWER_PARAMS, {
        signUrl: `http://127.0.0.1${MOUNT}/${URL_KEY}/answer`,
      }),
    },
    {
      label: 'signed over a URL with a trailing slash',
      send: (app) => signed(app, 'answer', ANSWER_PARAMS, { signUrl: `${BASE}/${URL_KEY}/answer/` }),
    },
    {
      label: 'params changed after signing (From swapped)',
      send: (app) => {
        const sig = plivoV3Signature(CARRIER_TOKEN, `${BASE}/${URL_KEY}/answer`, ANSWER_PARAMS, 'n1');
        return post(app, 'answer', { ...ANSWER_PARAMS, From: '91' + '7' + '000000001' }, {
          headers: { 'X-Plivo-Signature-V3': sig, 'X-Plivo-Signature-V3-Nonce': 'n1' },
        });
      },
    },
    {
      label: 'a param added after signing',
      send: (app) => {
        const sig = plivoV3Signature(CARRIER_TOKEN, `${BASE}/${URL_KEY}/answer`, ANSWER_PARAMS, 'n1');
        return post(app, 'answer', { ...ANSWER_PARAMS, Extra: '1' }, {
          headers: { 'X-Plivo-Signature-V3': sig, 'X-Plivo-Signature-V3-Nonce': 'n1' },
        });
      },
    },
  ];

  for (const f of failures) {
    it(`${f.label}: 200 <Response><Hangup/></Response>, no store call, signature log`, async () => {
      const s = makeStore();
      const log = startLogs();
      const res = await f.send(withToken(s.store));
      isXml(res);
      expect(res.text).toBe(HANGUP);
      expect(s.touched()).toBe(0);
      log.restore();
      expect(hasCode(log.entries(), 'plivo_callback_signature_rejected', 'warn')).toBe(true);
    });
  }

  it('/digits with a bad signature: hangup XML, no store call', async () => {
    const s = makeStore();
    const res = await post(withToken(s.store), 'digits', DIGITS_PARAMS('9'), {
      headers: { 'X-Plivo-Signature-V3': 'AAAAwrongAAAA=', 'X-Plivo-Signature-V3-Nonce': 'n1' },
    });
    isXml(res);
    expect(res.text).toBe(HANGUP);
    expect(s.touched()).toBe(0);
  });

  it('/hangup with a bad signature: 200 {"ok":true}, no store call', async () => {
    const s = makeStore();
    const res = await post(withToken(s.store), 'hangup', HANGUP_PARAMS, {
      headers: { 'X-Plivo-Signature-V3': 'AAAAwrongAAAA=', 'X-Plivo-Signature-V3-Nonce': 'n1' },
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.body).toEqual({ ok: true });
    expect(s.touched()).toBe(0);
  });

  it('a comma-separated list with one valid signature passes (Plivo rotates tokens)', async () => {
    const s = makeStore();
    const sig = plivoV3Signature(CARRIER_TOKEN, `${BASE}/${URL_KEY}/answer`, ANSWER_PARAMS, 'n9');
    const res = await post(withToken(s.store), 'answer', ANSWER_PARAMS, {
      headers: { 'X-Plivo-Signature-V3': `AAAAwrongAAAA=, ${sig}`, 'X-Plivo-Signature-V3-Nonce': 'n9' },
    });
    expect(res.text).toBe(greetingXml('open'));
  });

  it('the signature-failure response never carries the key or a caller value', async () => {
    const s = makeStore();
    const res = await post(withToken(s.store), 'answer', ANSWER_PARAMS);
    const blob = res.text + JSON.stringify(res.headers);
    expect(blob).not.toContain(URL_KEY);
    expect(blob).not.toContain(CALLER_DIGITS);
    expect(blob).not.toContain(CALL_UUID);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Step 4 — parameters (AC-B6, AC-B7, AC-B37)
// ═══════════════════════════════════════════════════════════════════════
describe('M064 route step 4: CallUUID (AC-B6)', () => {
  const bad: { label: string; body: Record<string, string> | string }[] = [
    { label: 'missing', body: { From: CALLER_DIGITS, To: LINE_DIGITS, Digits: '1' } },
    { label: 'empty', body: { CallUUID: '', From: CALLER_DIGITS, Digits: '1' } },
    { label: 'not a uuid', body: { CallUUID: 'not-a-uuid', From: CALLER_DIGITS, Digits: '1' } },
    { label: 'dash-free 32 hex', body: { CallUUID: CALL_UUID.replace(/-/g, ''), Digits: '1' } },
    { label: 'one character short', body: { CallUUID: CALL_UUID.slice(0, -1), Digits: '1' } },
    { label: 'one character long', body: { CallUUID: `${CALL_UUID}0`, Digits: '1' } },
    { label: 'non-hex letters', body: { CallUUID: CALL_UUID.replace(/^5f/, 'zz'), Digits: '1' } },
    { label: 'surrounded by spaces', body: { CallUUID: ` ${CALL_UUID} `, Digits: '1' } },
    { label: 'XML in it', body: { CallUUID: `<Hangup/>${CALL_UUID}`, Digits: '1' } },
    { label: 'over-long (2,000 characters)', body: { CallUUID: 'a'.repeat(2000), Digits: '1' } },
    { label: 'duplicated (two values)', body: `CallUUID=${CALL_UUID}&CallUUID=${OTHER_UUID}&Digits=1` },
    { label: 'duplicated with the same value', body: `CallUUID=${CALL_UUID}&CallUUID=${CALL_UUID}&Digits=1` },
  ];

  for (const b of bad) {
    it(`${b.label}: /answer and /digits say goodbye, /hangup {"ok":true}; no store call; bad-params log`, async () => {
      const s = makeStore();
      const log = startLogs();
      const app = appWith(s.store);
      for (const route of ['answer', 'digits'] as const) {
        const res = await post(app, route, b.body);
        isXml(res);
        expect(res.text, route).toBe(GOODBYE);
      }
      const h = await post(app, 'hangup', b.body);
      expect(h.status).toBe(200);
      expect(h.body).toEqual({ ok: true });
      expect(s.touched()).toBe(0);
      log.restore();
      expect(log.entries().filter((e) => e.error_category === 'plivo_callback_bad_params' && e.level === 'warn').length)
        .toBeGreaterThanOrEqual(3);
    });
  }

  it('an UPPER-CASE CallUUID is lower-cased before the store sees it', async () => {
    const s = makeStore();
    await post(appWith(s.store), 'answer', { ...ANSWER_PARAMS, CallUUID: CALL_UUID.toUpperCase() });
    expect(s.answer).toHaveBeenCalledTimes(1);
    expect(s.answer.mock.calls[0][0].callUuid).toBe(CALL_UUID);
  });

  it('parameter names are read case-insensitively', async () => {
    const s = makeStore();
    await post(appWith(s.store), 'answer', { calluuid: CALL_UUID, FROM: CALLER_DIGITS, to: LINE_DIGITS });
    expect(s.answer).toHaveBeenCalledTimes(1);
    expect(s.answer.mock.calls[0][0]).toEqual({ callUuid: CALL_UUID, from: CALLER_E164, to: LINE_E164, now: NOW });
  });

  it('a JSON body (not form-encoded) is not read: bad params, goodbye, no store call', async () => {
    const s = makeStore();
    const res = await request(appWith(s.store))
      .post(`${MOUNT}/${URL_KEY}/answer`)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify(ANSWER_PARAMS));
    isXml(res);
    expect(res.text).toBe(GOODBYE);
    expect(s.touched()).toBe(0);
  });
});

describe('M064 route step 4: From and To normalisation (AC-B6, AC-B7)', () => {
  async function fromSeen(from: string | undefined, route: 'answer' | 'digits' = 'answer') {
    const s = makeStore();
    const params: Record<string, string> = { CallUUID: CALL_UUID, To: LINE_DIGITS, Digits: '1' };
    if (from !== undefined) params.From = from;
    await post(appWith(s.store), route, params);
    const calls = route === 'answer' ? s.answer.mock.calls : s.digits.mock.calls;
    expect(calls).toHaveLength(1);
    return calls[0][0].from;
  }

  it('"91..." and "+91..." normalise identically to "+91..." (AC-B7)', async () => {
    expect(await fromSeen(CALLER_DIGITS)).toBe(CALLER_E164);
    expect(await fromSeen(CALLER_E164)).toBe(CALLER_E164);
    expect(await fromSeen(CALLER_DIGITS, 'digits')).toBe(CALLER_E164);
    expect(await fromSeen(CALLER_E164, 'digits')).toBe(CALLER_E164);
  });

  it('any 91 + 10 digits passes the route (the [6-9] rule is the database\'s, not the route\'s)', async () => {
    const low = '91' + '5' + '000000001';
    expect(await fromSeen(low)).toBe(`+${low}`);
  });

  it('a foreign, withheld, unparsable or malformed caller is passed to the store as null', async () => {
    for (const from of [
      '+1' + '555' + '0000001',
      '1' + '555' + '0000001',
      '9000000017',
      '0' + CALLER_DIGITS,
      `++${CALLER_DIGITS}`,
      `${CALLER_DIGITS}0`,
      CALLER_DIGITS.slice(0, -1),
      `+91 ${CALLER_DIGITS.slice(2)}`,
      'anonymous',
      'withheld',
      'Restricted',
      '',
      `<Speak>${CALLER_DIGITS}</Speak>`,
    ]) {
      expect(await fromSeen(from), JSON.stringify(from)).toBeNull();
    }
  });

  it('From absent: /answer and /digits pass from: null (AC-B37) and still answer normally', async () => {
    expect(await fromSeen(undefined, 'answer')).toBeNull();
    expect(await fromSeen(undefined, 'digits')).toBeNull();
  });

  it('a duplicated From is treated as absent (null), never one of the two', async () => {
    const s = makeStore();
    await post(appWith(s.store), 'answer', `CallUUID=${CALL_UUID}&From=${CALLER_DIGITS}&From=${LINE_DIGITS}`);
    expect(s.answer).toHaveBeenCalledTimes(1);
    expect(s.answer.mock.calls[0][0].from).toBeNull();
  });

  it('To follows the same rule on /answer', async () => {
    const s = makeStore();
    const app = appWith(s.store);
    await post(app, 'answer', { CallUUID: CALL_UUID, From: CALLER_DIGITS, To: LINE_E164 });
    await post(app, 'answer', { CallUUID: CALL_UUID, From: CALLER_DIGITS, To: LINE_DIGITS });
    await post(app, 'answer', { CallUUID: CALL_UUID, From: CALLER_DIGITS, To: 'sip:bounce@example.test' });
    await post(app, 'answer', { CallUUID: CALL_UUID, From: CALLER_DIGITS });
    expect(s.answer.mock.calls.map((c) => c[0].to)).toEqual([LINE_E164, LINE_E164, null, null]);
  });

  it('the store gets exactly { callUuid, from, to, now } on /answer with now from the injected clock', async () => {
    const s = makeStore();
    await post(appWith(s.store), 'answer', ANSWER_PARAMS);
    expect(s.answer.mock.calls[0][0]).toEqual({ callUuid: CALL_UUID, from: CALLER_E164, to: LINE_E164, now: NOW });
  });
});

describe('M064 route step 4: Digits and BillDuration', () => {
  it('Digits is passed through as posted (1, 9, several digits, symbols)', async () => {
    for (const d of ['1', '9', '0', '*', '#', '12', '99', '1#']) {
      const s = makeStore();
      await post(appWith(s.store), 'digits', DIGITS_PARAMS(d));
      expect(s.digits).toHaveBeenCalledTimes(1);
      expect(s.digits.mock.calls[0][0], d).toEqual({ callUuid: CALL_UUID, digits: d, from: CALLER_E164, now: NOW });
    }
  });

  it('Digits absent: the store is asked with digits "" (amendment S3), not a bad param', async () => {
    const s = makeStore({ digits: async () => ({ say: 'goodbye', outcome: 'no_key' }) });
    const res = await post(appWith(s.store), 'digits', { CallUUID: CALL_UUID, From: CALLER_DIGITS });
    expect(s.digits).toHaveBeenCalledTimes(1);
    expect(s.digits.mock.calls[0][0]).toEqual({ callUuid: CALL_UUID, digits: '', from: CALLER_E164, now: NOW });
    expect(res.text).toBe(GOODBYE);
  });

  it('a duplicated Digits field is never passed on as 1 or 9', async () => {
    const s = makeStore({ digits: async () => ({ say: 'goodbye', outcome: 'no_key' }) });
    await post(appWith(s.store), 'digits', `CallUUID=${CALL_UUID}&Digits=9&Digits=9`);
    expect(s.digits).toHaveBeenCalledTimes(1);
    expect(['1', '9']).not.toContain(s.digits.mock.calls[0][0].digits);
  });

  it('BillDuration "37" -> 37, "0" -> 0; absent or not a non-negative integer -> null (amendment S3)', async () => {
    const seen: (number | null)[] = [];
    for (const bill of ['37', '0', undefined, 'abc', '', '-5', '3.5']) {
      const s = makeStore();
      const params: Record<string, string> = { CallUUID: CALL_UUID };
      if (bill !== undefined) params.BillDuration = bill;
      const res = await post(appWith(s.store), 'hangup', params);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
      expect(s.hangup).toHaveBeenCalledTimes(1);
      seen.push(s.hangup.mock.calls[0][0].billSeconds);
      expect(s.hangup.mock.calls[0][0].callUuid).toBe(CALL_UUID);
      expect(s.hangup.mock.calls[0][0].now).toEqual(NOW);
    }
    expect(seen).toEqual([37, 0, null, null, null, null, null]);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Step 5 — the store's answers and errors
// ═══════════════════════════════════════════════════════════════════════
describe('M064 route /answer: XML by greeting (AC-B8, AC-B9, AC-B10)', () => {
  for (const g of ['open', 'closed', 'limited'] as const) {
    it(`greeting ${g}: the §5.2 document, text/xml, 200`, async () => {
      const s = makeStore({ answer: async () => ({ greeting: g, replay: false }) });
      const res = await post(appWith(s.store), 'answer', ANSWER_PARAMS);
      isXml(res);
      expect(res.text).toBe(greetingXml(g));
    });
  }

  it('closed carries validDigits="9" (AC-B8)', async () => {
    const s = makeStore({ answer: async () => ({ greeting: 'closed', replay: false }) });
    const res = await post(appWith(s.store), 'answer', ANSWER_PARAMS);
    expect(res.text).toContain('validDigits="9"');
    expect(res.text).not.toContain('validDigits="19"');
  });

  it('a replay answers the same XML as the first time (AC-B9)', async () => {
    const s = sqlLikeStore('open');
    const app = appWith(s.store);
    const first = await post(app, 'answer', ANSWER_PARAMS);
    const second = await post(app, 'answer', ANSWER_PARAMS);
    expect(s.answer).toHaveBeenCalledTimes(2);
    expect(await s.answer.mock.results[1].value).toEqual({ greeting: 'open', replay: true });
    expect(second.text).toBe(first.text);
    expect(second.headers['content-type']).toBe(first.headers['content-type']);
  });

  it('plays the clips when the audio says they are usable', async () => {
    const s = makeStore();
    const res = await post(appWith(s.store, {}, PLAY), 'answer', ANSWER_PARAMS);
    expect(res.text).toBe(greetingXml('open', PLAY));
    expect(res.text).toContain(`<Play>${AUDIO_BASE}/${FILE.greet_open}</Play>`);
  });

  it('a candidate and a stranger get byte-identical responses for the same greeting (AC-B12 at the route)', async () => {
    const s = makeStore();
    const app = appWith(s.store);
    const candidate = await post(app, 'answer', ANSWER_PARAMS);
    const stranger = await post(app, 'answer', { CallUUID: OTHER_UUID, From: '91' + '7' + '000000003', To: LINE_DIGITS });
    const withheld = await post(app, 'answer', { CallUUID: OTHER_UUID, To: LINE_DIGITS });
    expect(stranger.text).toBe(candidate.text);
    expect(withheld.text).toBe(candidate.text);
    expect(stranger.headers['content-type']).toBe(candidate.headers['content-type']);
    expect(stranger.status).toBe(candidate.status);
  });

  it('nothing the caller sends is echoed into the XML', async () => {
    const s = makeStore();
    const evil = '<Dial><Number>' + '9' + '1'.repeat(11) + '</Number></Dial>';
    const res = await post(appWith(s.store), 'answer', {
      CallUUID: CALL_UUID,
      From: evil,
      To: `"${evil}`,
      CallerName: evil,
      Digits: evil,
      Evil: '&lt;Hangup/&gt;',
    });
    expect(res.text).toBe(greetingXml('open'));
    expect(res.text).not.toContain('Dial');
    expect(res.text).not.toContain(CALL_UUID);
  });

  it('the store answering null (invalid): goodbye XML and plivo_callback_bad_params (amendment S3)', async () => {
    const s = makeStore({ answer: async () => null });
    const log = startLogs();
    const res = await post(appWith(s.store), 'answer', ANSWER_PARAMS);
    isXml(res);
    expect(res.text).toBe(GOODBYE);
    log.restore();
    expect(hasCode(log.entries(), 'plivo_callback_bad_params', 'warn')).toBe(true);
  });

  it('the store rejecting: 200 goodbye XML and plivo_callback_store_error (never 500)', async () => {
    const s = makeStore({ answer: async () => { throw new Error(`db ${CALLER_E164}`); } });
    const log = startLogs();
    const res = await post(appWith(s.store), 'answer', ANSWER_PARAMS);
    isXml(res);
    expect(res.text).toBe(GOODBYE);
    log.restore();
    expect(hasCode(log.entries(), 'plivo_callback_store_error', 'error')).toBe(true);
    expect(log.lines.join('\n')).not.toContain(CALLER_E164);
  });

  it('the store throwing synchronously: same goodbye, never 500', async () => {
    const s = makeStore({
      answer: (() => {
        throw new Error('sync boom');
      }) as unknown as AnswerFn,
    });
    startLogs();
    const res = await post(appWith(s.store), 'answer', ANSWER_PARAMS);
    isXml(res);
    expect(res.text).toBe(GOODBYE);
  });
});

describe('M064 route /digits: XML by say, stale, errors (AC-B16..B18, B25..B28)', () => {
  for (const say of ['press1', 'confirm9', 'optout_done', 'goodbye'] as const) {
    it(`say ${say}: the §5.2 document`, async () => {
      const s = makeStore({ digits: async () => ({ say, outcome: say === 'confirm9' ? null : 'no_key' }) });
      const res = await post(appWith(s.store), 'digits', DIGITS_PARAMS('1'));
      isXml(res);
      expect(res.text).toBe(sayXml(say));
    });
  }

  it('stale (no row, too old, already done, never answered): exactly <Response><Hangup/></Response>', async () => {
    const s = makeStore({ digits: async () => 'stale' });
    const res = await post(appWith(s.store), 'digits', DIGITS_PARAMS('1'));
    isXml(res);
    expect(res.text).toBe(HANGUP);
  });

  it('digits for a CallUUID that never had /answer -> stale hang-up (AC-B28)', async () => {
    const s = sqlLikeStore();
    const res = await post(appWith(s.store), 'digits', DIGITS_PARAMS('1'));
    expect(res.text).toBe(HANGUP);
  });

  it('the store rejecting on /digits: goodbye (never optout_done) and plivo_callback_store_error (AC-B26)', async () => {
    const s = makeStore({ digits: async () => { throw new Error('suppression raised'); } });
    const log = startLogs();
    const res = await post(appWith(s.store), 'digits', DIGITS_PARAMS('9'));
    isXml(res);
    expect(res.text).toBe(GOODBYE);
    expect(res.text).not.toContain(TEXT.optout_done);
    log.restore();
    expect(hasCode(log.entries(), 'plivo_callback_store_error', 'error')).toBe(true);
  });

  it('opt_out_failed: goodbye XML and plivo_callback_opt_out_failed logged as warn (AC-B26)', async () => {
    const s = makeStore({ digits: async () => ({ say: 'goodbye', outcome: 'opt_out_failed' }) });
    const log = startLogs();
    const res = await post(appWith(s.store), 'digits', DIGITS_PARAMS('9'));
    expect(res.text).toBe(GOODBYE);
    log.restore();
    expect(hasCode(log.entries(), 'plivo_callback_opt_out_failed', 'warn')).toBe(true);
  });

  it('one info outcome line per /digits that ends a call, with the closed code; none for confirm9 or stale (amendment S4)', async () => {
    for (const outcome of OUTCOMES) {
      const say: CallbackSay = outcome === 'opted_out' || outcome === 'opt_out_no_candidate'
        ? 'optout_done'
        : outcome === 'opt_out_failed' || outcome === 'opt_out_cancelled' || outcome === 'no_key'
          ? 'goodbye'
          : 'press1';
      const s = makeStore({ digits: async () => ({ say, outcome }) });
      const log = startLogs();
      await post(appWith(s.store), 'digits', DIGITS_PARAMS('1'));
      log.restore();
      const lines = log.entries().filter((e) => e.error_type === 'plivo_callback_outcome');
      expect(lines, outcome).toHaveLength(1);
      expect(lines[0].error_category, outcome).toBe(outcome);
      expect(lines[0].level, outcome).toBe('info');
      logs = null;
    }
    for (const answer of [{ say: 'confirm9' as const, outcome: null }, 'stale' as const]) {
      const s = makeStore({ digits: async () => answer });
      const log = startLogs();
      await post(appWith(s.store), 'digits', DIGITS_PARAMS('9'));
      log.restore();
      expect(log.entries().filter((e) => e.error_type === 'plivo_callback_outcome'), JSON.stringify(answer)).toHaveLength(0);
      logs = null;
    }
  });

  it('opt_out_failed emits both the warn line and the outcome line (amendment S4)', async () => {
    const s = makeStore({ digits: async () => ({ say: 'goodbye', outcome: 'opt_out_failed' }) });
    const log = startLogs();
    await post(appWith(s.store), 'digits', DIGITS_PARAMS('9'));
    log.restore();
    const e = log.entries();
    expect(hasCode(e, 'plivo_callback_opt_out_failed', 'warn')).toBe(true);
    expect(e.some((x) => x.error_type === 'plivo_callback_outcome' && x.error_category === 'opt_out_failed')).toBe(true);
  });
});

describe('M064 route /hangup', () => {
  it('answers 200 application/json {"ok":true} and calls the store once (AC-B29)', async () => {
    const s = makeStore();
    const res = await post(appWith(s.store), 'hangup', HANGUP_PARAMS);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.body).toEqual({ ok: true });
    expect(s.hangup.mock.calls[0][0]).toEqual({ callUuid: CALL_UUID, billSeconds: 37, now: NOW });
  });

  it('an unknown CallUUID (store resolves) is still {"ok":true}', async () => {
    const s = makeStore();
    const res = await post(appWith(s.store), 'hangup', { ...HANGUP_PARAMS, CallUUID: OTHER_UUID });
    expect(res.body).toEqual({ ok: true });
  });

  it('the store rejecting: still 200 {"ok":true} (Plivo must not re-post) and store_error logged', async () => {
    const s = makeStore({ hangup: async () => { throw new Error('down'); } });
    const log = startLogs();
    const res = await post(appWith(s.store), 'hangup', HANGUP_PARAMS);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    log.restore();
    expect(hasCode(log.entries(), 'plivo_callback_store_error', 'error')).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Whole calls through a store that follows §5.3
// ═══════════════════════════════════════════════════════════════════════
describe('M064 route: every key press, end to end through the router', () => {
  async function call(digits: (string | undefined)[], greeting: CallbackGreeting = 'open', from: string | null = CALLER_DIGITS) {
    const s = sqlLikeStore(greeting);
    const app = appWith(s.store);
    const base: Record<string, string> = { CallUUID: CALL_UUID, To: LINE_DIGITS };
    if (from !== null) base.From = from;
    const texts = [(await post(app, 'answer', base)).text];
    for (const d of digits) {
      const p = { ...base };
      if (d !== undefined) p.Digits = d;
      texts.push((await post(app, 'digits', p)).text);
    }
    return { texts, s, app, base };
  }

  it('press 1: press1, and a second press 1 is stale (AC-B17, AC-B18)', async () => {
    const { texts } = await call(['1', '1']);
    expect(texts).toEqual([greetingXml('open'), sayXml('press1'), HANGUP]);
  });

  it('9 then 9: confirm9 then optout_done', async () => {
    const { texts } = await call(['9', '9']);
    expect(texts).toEqual([greetingXml('open'), sayXml('confirm9'), sayXml('optout_done')]);
  });

  it('9 then another key: confirm9 then goodbye (AC-B25)', async () => {
    for (const k of ['1', '0', '*', '#', '3']) {
      const { texts } = await call(['9', k]);
      expect(texts, k).toEqual([greetingXml('open'), sayXml('confirm9'), GOODBYE]);
    }
  });

  it('9 then 9 with no caller number: goodbye, never optout_done (AC-B37)', async () => {
    const { texts, s } = await call(['9', '9'], 'open', null);
    for (const c of s.digits.mock.calls) expect(c[0].from).toBeNull();
    expect(texts).toEqual([greetingXml('open'), sayXml('confirm9'), GOODBYE]);
    // A From that is not an Indian mobile reaches the store as null too.
    const foreign = await call(['9', '9'], 'open', '1' + '555' + '0100' + '123');
    for (const c of foreign.s.digits.mock.calls) expect(c[0].from).toBeNull();
    expect(foreign.texts).toEqual([greetingXml('open'), sayXml('confirm9'), GOODBYE]);
  });

  it('another key first: goodbye; several digits at once count as another key', async () => {
    for (const k of ['2', '0', '*', '12', '19', '91']) {
      const { texts } = await call([k]);
      expect(texts, k).toEqual([greetingXml('open'), GOODBYE]);
    }
  });

  it('closed greeting, 1 posted anyway: goodbye (AC-B27)', async () => {
    const { texts } = await call(['1'], 'closed');
    expect(texts).toEqual([greetingXml('closed'), GOODBYE]);
  });

  it('after the call is done every further /digits is stale', async () => {
    const { texts } = await call(['9', '9', '9', '1']);
    expect(texts.slice(3)).toEqual([HANGUP, HANGUP]);
  });

  it('press 9 then silence: the hang-up callback is delivered to the store (AC-B25)', async () => {
    const { s, app, base } = await call(['9']);
    const res = await post(app, 'hangup', { ...base, BillDuration: '14' });
    expect(res.body).toEqual({ ok: true });
    expect(s.hangup.mock.calls[0][0]).toEqual({ callUuid: CALL_UUID, billSeconds: 14, now: NOW });
  });

  it('a full press-9 flow logs no key, number, CallUUID, path or XML (AC-B5)', async () => {
    const log = startLogs();
    const { app, base } = await call(['9', '9']);
    await post(app, 'hangup', { ...base, BillDuration: '20' });
    // And the failure paths, which are the ones most tempted to log context.
    await post(app, 'answer', base, { key: 'b'.repeat(45) });
    await post(app, 'answer', { From: CALLER_DIGITS });
    log.restore();
    const blob = log.lines.join('\n');
    for (const v of [URL_KEY, 'b'.repeat(45), CALLER_DIGITS, CALLER_E164, LINE_DIGITS, LINE_E164, CALL_UUID, MOUNT, BASE, '<Response', 'GetDigits', TEXT.goodbye]) {
      expect(blob, v).not.toContain(v);
    }
    // Every line the router writes uses the closed vocabulary.
    const entries = log.entries();
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      expect(e.event).toBe('unknown_event');
      const allowed = e.error_type === 'plivo_callback_outcome'
        ? (OUTCOMES as readonly string[]).includes(e.error_category ?? '')
        : FIXED_CODES.includes(e.error_category ?? '');
      expect(allowed, JSON.stringify(e)).toBe(true);
    }
    expect(entries.some((e) => e.error_type === 'plivo_callback_outcome' && e.error_category === 'opted_out')).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Body limits
// ═══════════════════════════════════════════════════════════════════════
describe('M064 route: the 16 kB form limit', () => {
  it('a body just under 16 kB is read and served', async () => {
    const s = makeStore();
    const res = await post(appWith(s.store), 'answer', { ...ANSWER_PARAMS, Pad: 'p'.repeat(15_000) });
    expect(res.text).toBe(greetingXml('open'));
    expect(s.answer).toHaveBeenCalledTimes(1);
  });

  it('a body over 16 kB never reaches the store and leaks neither the key nor the caller', async () => {
    const s = makeStore();
    startLogs();
    const res = await post(appWith(s.store), 'answer', { ...ANSWER_PARAMS, Pad: 'p'.repeat(17_000) });
    expect(s.touched()).toBe(0);
    expect(res.status).not.toBe(500);
    const blob = res.text + JSON.stringify(res.headers);
    expect(blob).not.toContain(URL_KEY);
    expect(blob).not.toContain(CALLER_DIGITS);
  });
});

describe('M064 route: the default router export exists', () => {
  it('plivoCallbackRouter is an express router (a function with a stack)', async () => {
    const mod = await import('../integrations/plivo-callback/router.js');
    expect(typeof mod.plivoCallbackRouter).toBe('function');
  });
});
