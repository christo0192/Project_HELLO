/**
 * M064 call-back line: the public webhook route (`integrations/plivo-callback/router.ts`),
 * driven through `createPlivoCallbackRouter` on a bare express app with injected config,
 * store, clock and audio (design §5.2, §5.7, §8 group B).
 *
 * Proven here: the switch gate (AC-B1, and the off state touches no store, no fetch),
 * the path-key gate (AC-B2, AC-B3), the V3 signature in both token states (AC-B4), the
 * parameter validation (AC-B6, AC-B7, AC-B37 route half), the greeting/say XML the route
 * sends (AC-B8, AC-B9, AC-B26 route halves, AC-B16/B17/B28 as the route sees them),
 * /hangup (AC-B29 route half), and that no log line carries the key, a number, the call
 * id or the XML (AC-B5).
 *
 * Fixture values are built from parts (secret scanner); no real phone number appears.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  createPlivoCallbackRouter,
  plivoCallbackRouter,
} from '../integrations/plivo-callback/router.js';
import { loadPlivoCallbackConfig, type PlivoCallbackConfig } from '../integrations/plivo-callback/config.js';
import type { PlivoCallbackStore } from '../integrations/plivo-callback/stores.js';
import type { CallbackAudio } from '../integrations/plivo-callback/audio.js';
import {
  buildCallbackGreetingXml,
  buildCallbackSayXml,
  CALLBACK_STALE_XML,
  type CallbackXmlContext,
} from '../integrations/plivo-callback/xml.js';
import { plivoV3Signature } from '../integrations/plivo-phone/verify.js';

const MOUNT = '/api/integrations/plivo-callback';
const BASE = 'https://api.example.test/api/integrations/plivo-callback';
/** A valid path key (43+ URL-safe characters), built from parts. */
const KEY = ['Kq', 'w'.repeat(30), '_-', 'z'.repeat(11)].join('');
const OTHER_KEY_SAME_LENGTH = ['Kq', 'w'.repeat(30), '_-', 'y'.repeat(11)].join('');
/** A provisioned Plivo token (>= 16 characters), built from parts. */
const TOKEN = ['tk', 'a'.repeat(20)].join('');
const CALL_UUID = ['aaaaaaaa', 'bbbb', '4ccc', '8ddd', 'eeeeeeeeeeee'].join('-');
/** Built numbers only: Plivo sends them as digits without '+'. */
const FROM_DIGITS = ['91', '9', '000000001'].join('');
const FROM_E164 = `+${FROM_DIGITS}`;
const TO_DIGITS = ['91', '80', '65530762'].join(''); // our own line 1
const TO_E164 = `+${TO_DIGITS}`;
const NOW = new Date('2026-12-26T06:00:00.000Z');

function config(env: Record<string, string | undefined>): PlivoCallbackConfig {
  return loadPlivoCallbackConfig(env as NodeJS.ProcessEnv);
}

const ON_ENV = {
  PLIVO_CALLBACK_ENABLED: 'on',
  PLIVO_CALLBACK_URL_KEY: KEY,
  PLIVO_CALLBACK_BASE_URL: BASE,
};
const ON = config(ON_ENV);
const ON_SIGNED = config({ ...ON_ENV, PLIVO_AUTH_TOKEN: TOKEN });

const SPEAK_AUDIO: CallbackAudio = { usable: () => false };

function ctx(c: PlivoCallbackConfig, audio: CallbackAudio = SPEAK_AUDIO): CallbackXmlContext {
  return { baseUrl: c.baseUrl, key: c.key, audioBaseUrl: c.audioBaseUrl, audio };
}

type StoreCalls = { answer: unknown[]; digits: unknown[]; hangup: unknown[] };

function fakeStore(over: Partial<PlivoCallbackStore> = {}): { store: PlivoCallbackStore; calls: StoreCalls } {
  const calls: StoreCalls = { answer: [], digits: [], hangup: [] };
  const store: PlivoCallbackStore = {
    answer: vi.fn(async (i) => {
      calls.answer.push(i);
      return over.answer ? over.answer(i) : { greeting: 'open' as const, replay: false };
    }),
    digits: vi.fn(async (i) => {
      calls.digits.push(i);
      return over.digits ? over.digits(i) : { say: 'press1' as const, outcome: 'unmatched' };
    }),
    hangup: vi.fn(async (i) => {
      calls.hangup.push(i);
      if (over.hangup) await over.hangup(i);
    }),
  };
  return { store, calls };
}

function buildApp(deps: Parameters<typeof createPlivoCallbackRouter>[0]) {
  const app = express();
  app.use(MOUNT, createPlivoCallbackRouter(deps));
  // What sits below the mount in the real app: anything that reaches it is a leak.
  app.use((_req, res) => res.status(401).json({ error: 'unauthenticated' }));
  return app;
}

function post(app: express.Express, route: string, params: Record<string, string>, key = KEY) {
  return request(app).post(`${MOUNT}/${key}/${route}`).type('form').send(params);
}

function signedPost(
  app: express.Express,
  route: string,
  params: Record<string, string>,
  opts: { signedUrl?: string; nonce?: string; token?: string } = {},
) {
  const nonce = opts.nonce ?? 'nonce-1';
  const signedUrl = opts.signedUrl ?? `${BASE}/${KEY}/${route}`;
  const signature = plivoV3Signature(opts.token ?? TOKEN, signedUrl, params, nonce);
  return request(app)
    .post(`${MOUNT}/${KEY}/${route}`)
    .type('form')
    .set('X-Plivo-Signature-V3', signature)
    .set('X-Plivo-Signature-V3-Nonce', nonce)
    .send(params);
}

/** Every log line the logger can write: warn/error go to console, info/debug to stdout. */
function captureLogs() {
  const lines: string[] = [];
  const spies = [
    vi.spyOn(console, 'log').mockImplementation((...a) => { lines.push(a.join(' ')); }),
    vi.spyOn(console, 'info').mockImplementation((...a) => { lines.push(a.join(' ')); }),
    vi.spyOn(console, 'warn').mockImplementation((...a) => { lines.push(a.join(' ')); }),
    vi.spyOn(console, 'error').mockImplementation((...a) => { lines.push(a.join(' ')); }),
  ];
  const realWrite = process.stdout.write.bind(process.stdout);
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
    const text = typeof chunk === 'string' ? chunk : String(chunk);
    if (text.startsWith('{"timestamp"')) {
      lines.push(text);
      return true;
    }
    return (realWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write);
  return {
    lines,
    parsed: () => lines.filter((l) => l.trim().startsWith('{')).map((l) => JSON.parse(l.trim()) as Record<string, unknown>),
    restore: () => { for (const s of spies) s.mockRestore(); out.mockRestore(); },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ── AC-B1: the switch ────────────────────────────────────────────────────

describe('AC-B1 switch off, key invalid or base URL empty: 503 and no store call', () => {
  const offConfigs: Array<[string, PlivoCallbackConfig]> = [
    ['switch unset', config({ PLIVO_CALLBACK_URL_KEY: KEY, PLIVO_CALLBACK_BASE_URL: BASE })],
    ['switch "true" (only exactly "on" counts)', config({ ...ON_ENV, PLIVO_CALLBACK_ENABLED: 'true' })],
    ['key too short', config({ ...ON_ENV, PLIVO_CALLBACK_URL_KEY: 'k'.repeat(42) })],
    ['key with a bad character', config({ ...ON_ENV, PLIVO_CALLBACK_URL_KEY: `${KEY.slice(0, 43)}!` })],
    ['base URL empty', config({ ...ON_ENV, PLIVO_CALLBACK_BASE_URL: '' })],
    ['base URL http', config({ ...ON_ENV, PLIVO_CALLBACK_BASE_URL: BASE.replace('https:', 'http:') })],
    ['empty env', config({})],
  ];
  for (const [label, c] of offConfigs) {
    it(`${label}: all three routes answer 503 JSON, nothing else runs`, async () => {
      expect(c.active).toBe(false);
      const { store, calls } = fakeStore();
      const usable = vi.fn(() => false);
      const app = buildApp({ config: c, store, clock: () => NOW, audio: { usable } });
      for (const route of ['answer', 'digits', 'hangup']) {
        const res = await post(app, route, { CallUUID: CALL_UUID, From: FROM_DIGITS, Digits: '1' }, c.key || KEY);
        expect(res.status).toBe(503);
        expect(res.body).toEqual({ ok: false, error: 'plivo_callback_disabled' });
      }
      expect(calls).toEqual({ answer: [], digits: [], hangup: [] });
      expect(usable).not.toHaveBeenCalled();
    });
  }

  it('off state: the default router with PLIVO_CALLBACK_ENABLED unset makes no network call (no store, no probe)', async () => {
    const names = [
      'PLIVO_CALLBACK_ENABLED', 'PLIVO_CALLBACK_URL_KEY', 'PLIVO_CALLBACK_BASE_URL', 'PLIVO_CALLBACK_AUDIO_BASE_URL',
    ] as const;
    const saved = names.map((n) => process.env[n]);
    delete process.env.PLIVO_CALLBACK_ENABLED;
    process.env.PLIVO_CALLBACK_URL_KEY = KEY;
    process.env.PLIVO_CALLBACK_BASE_URL = BASE;
    process.env.PLIVO_CALLBACK_AUDIO_BASE_URL = 'https://web.example.test/phone-callback';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const app = express();
      app.use(MOUNT, plivoCallbackRouter);
      for (const route of ['answer', 'digits', 'hangup']) {
        const res = await post(app, route, { CallUUID: CALL_UUID, From: FROM_DIGITS });
        expect(res.status).toBe(503);
        expect(res.body).toEqual({ ok: false, error: 'plivo_callback_disabled' });
      }
      // Other paths under the mount: the catch-all's empty 404 (S2).
      const other = await request(app).post(`${MOUNT}/x`);
      expect(other.status).toBe(404);
      expect(other.text).toBe('');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      names.forEach((n, i) => {
        const v = saved[i];
        if (v === undefined) delete process.env[n];
        else process.env[n] = v;
      });
    }
  });

  it('a disabled route does not even parse the body (an oversize body still answers 503)', async () => {
    const { store, calls } = fakeStore();
    const app = buildApp({ config: config({}), store, clock: () => NOW, audio: SPEAK_AUDIO });
    const res = await post(app, 'answer', { CallUUID: CALL_UUID, Pad: 'p'.repeat(40_000) });
    expect(res.status).toBe(503);
    expect(calls.answer).toEqual([]);
  });
});

// ── AC-B2, AC-B3: the key ────────────────────────────────────────────────

describe('AC-B2 a wrong or missing key: 404, empty body, no store call, the key never logged', () => {
  const wrong: Array<[string, string]> = [
    ['same length, one character different', OTHER_KEY_SAME_LENGTH],
    ['shorter', KEY.slice(0, 20)],
    ['longer', `${KEY}x`],
    ['the key plus an encoded NUL', `${KEY}%00`],
  ];
  for (const [label, key] of wrong) {
    it(`${label}`, async () => {
      const logs = captureLogs();
      const { store, calls } = fakeStore();
      const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
      try {
        for (const route of ['answer', 'digits', 'hangup']) {
          const res = await post(app, route, { CallUUID: CALL_UUID }, key);
          expect(res.status).toBe(404);
          expect(res.text).toBe('');
        }
      } finally {
        logs.restore();
      }
      expect(calls).toEqual({ answer: [], digits: [], hangup: [] });
      const blob = logs.lines.join('\n');
      expect(blob).not.toContain(KEY);
      expect(blob).not.toContain(KEY.slice(0, 20));
      expect(blob).not.toContain('plivo-callback/');
      expect(logs.parsed().map((l) => l.error_category)).toEqual([
        'plivo_callback_key_rejected', 'plivo_callback_key_rejected', 'plivo_callback_key_rejected',
      ]);
    });
  }

  it('S2 catch-all: empty key segment, unknown sub-paths, other methods → 404 empty, no log, never the auth layer below', async () => {
    const logs = captureLogs();
    const { store, calls } = fakeStore();
    try {
      for (const c of [ON, config({})]) {
        const app = buildApp({ config: c, store, clock: () => NOW, audio: SPEAK_AUDIO });
        for (const p of [`${MOUNT}//answer`, `${MOUNT}/answer`, `${MOUNT}/`, `${MOUNT}/${KEY}`, `${MOUNT}/${KEY}/other`]) {
          const res = await request(app).post(p).type('form').send({ CallUUID: CALL_UUID });
          expect(res.status, p).toBe(404);
          expect(res.text, p).toBe('');
        }
        for (const method of ['get', 'put', 'delete'] as const) {
          const res = await request(app)[method](`${MOUNT}/${KEY}/answer`);
          expect(res.status, method).toBe(404);
          expect(res.text, method).toBe('');
        }
      }
    } finally {
      logs.restore();
    }
    expect(logs.lines).toEqual([]);
    expect(calls).toEqual({ answer: [], digits: [], hangup: [] });
  });

  it('a key that is not valid percent-encoding: the same empty 404 (the error is never rendered)', async () => {
    const { store, calls } = fakeStore();
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    const res = await request(app).post(`${MOUNT}/%E0%A4%A/answer`).type('form').send({ CallUUID: CALL_UUID });
    expect(res.status).toBe(404);
    expect(res.text).toBe('');
    expect(calls.answer).toEqual([]);
  });

  it('the right key passes (control for the cases above)', async () => {
    const { store, calls } = fakeStore();
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    const res = await post(app, 'answer', { CallUUID: CALL_UUID });
    expect(res.status).toBe(200);
    expect(calls.answer).toHaveLength(1);
  });
});

describe('AC-B3 the key compare is timingSafeEqual over sha256 digests', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(path.resolve(here, '../integrations/plivo-callback/router.ts'), 'utf8');

  it('the router compares two sha256 digests with timingSafeEqual and never the raw strings', () => {
    expect(src).toMatch(/import \{ createHash, timingSafeEqual \} from 'node:crypto';/);
    expect(src).toMatch(/createHash\('sha256'\)/);
    expect(src).toMatch(/timingSafeEqual\(digest\(p\), digest\(configured\)\)/);
    // No direct string comparison of the key anywhere.
    expect(src).not.toMatch(/req\.params\.key\s*[!=]==/);
    expect(src).not.toMatch(/===\s*config\.key/);
  });

  it('digests are 32 bytes whatever the key length (no length oracle)', () => {
    for (const k of ['', 'a', KEY, `${KEY}${KEY}`]) {
      expect(createHash('sha256').update(k, 'utf8').digest()).toHaveLength(32);
    }
  });
});

// ── AC-B4: the signature ─────────────────────────────────────────────────

describe('AC-B4 the V3 signature', () => {
  it('token unset: a valid key alone passes', async () => {
    expect(ON.authToken).toBeNull();
    const { store, calls } = fakeStore();
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    const res = await post(app, 'answer', { CallUUID: CALL_UUID, From: FROM_DIGITS, To: TO_DIGITS });
    expect(res.status).toBe(200);
    expect(calls.answer).toHaveLength(1);
  });

  it('a 15-character token behaves as unset', async () => {
    const c = config({ ...ON_ENV, PLIVO_AUTH_TOKEN: 'a'.repeat(15) });
    expect(c.authToken).toBeNull();
    const { store, calls } = fakeStore();
    const app = buildApp({ config: c, store, clock: () => NOW, audio: SPEAK_AUDIO });
    const res = await post(app, 'answer', { CallUUID: CALL_UUID });
    expect(res.status).toBe(200);
    expect(calls.answer).toHaveLength(1);
  });

  it('token set: a valid V3 signature over ${base}/${key}/<route> passes on each route', async () => {
    const { store, calls } = fakeStore();
    const app = buildApp({ config: ON_SIGNED, store, clock: () => NOW, audio: SPEAK_AUDIO });
    const a = await signedPost(app, 'answer', { CallUUID: CALL_UUID, From: FROM_DIGITS, To: TO_DIGITS });
    const d = await signedPost(app, 'digits', { CallUUID: CALL_UUID, Digits: '1', From: FROM_DIGITS });
    const h = await signedPost(app, 'hangup', { CallUUID: CALL_UUID, BillDuration: '12' });
    expect([a.status, d.status, h.status]).toEqual([200, 200, 200]);
    expect(calls.answer).toHaveLength(1);
    expect(calls.digits).toHaveLength(1);
    expect(calls.hangup).toHaveLength(1);
    expect(a.text).toBe(buildCallbackGreetingXml('open', ctx(ON_SIGNED)));
    expect(h.body).toEqual({ ok: true });
  });

  const failures: Array<[string, (app: express.Express) => request.Test]> = [
    ['missing nonce', (app) => request(app).post(`${MOUNT}/${KEY}/answer`).type('form')
      .set('X-Plivo-Signature-V3', plivoV3Signature(TOKEN, `${BASE}/${KEY}/answer`, { CallUUID: CALL_UUID }, 'n'))
      .send({ CallUUID: CALL_UUID })],
    ['missing signature', (app) => request(app).post(`${MOUNT}/${KEY}/answer`).type('form')
      .set('X-Plivo-Signature-V3-Nonce', 'n')
      .send({ CallUUID: CALL_UUID })],
    ['wrong signature', (app) => request(app).post(`${MOUNT}/${KEY}/answer`).type('form')
      .set('X-Plivo-Signature-V3', 'AAAAwrongAAAA=')
      .set('X-Plivo-Signature-V3-Nonce', 'n')
      .send({ CallUUID: CALL_UUID })],
    ['signed over another route', (app) => signedPost(app, 'answer', { CallUUID: CALL_UUID },
      { signedUrl: `${BASE}/${KEY}/digits` })],
    ['signed over another host', (app) => signedPost(app, 'answer', { CallUUID: CALL_UUID },
      { signedUrl: `https://evil.example.test/api/integrations/plivo-callback/${KEY}/answer` })],
    ['signed with another token', (app) => signedPost(app, 'answer', { CallUUID: CALL_UUID },
      { token: ['tk', 'b'.repeat(20)].join('') })],
    ['params changed after signing', (app) => {
      const sig = plivoV3Signature(TOKEN, `${BASE}/${KEY}/answer`, { CallUUID: CALL_UUID }, 'n');
      return request(app).post(`${MOUNT}/${KEY}/answer`).type('form')
        .set('X-Plivo-Signature-V3', sig).set('X-Plivo-Signature-V3-Nonce', 'n')
        .send({ CallUUID: CALL_UUID, From: FROM_DIGITS });
    }],
  ];
  for (const [label, send] of failures) {
    it(`token set, ${label}: the hangup XML, no store call, signature_rejected logged`, async () => {
      const logs = captureLogs();
      const { store, calls } = fakeStore();
      const app = buildApp({ config: ON_SIGNED, store, clock: () => NOW, audio: SPEAK_AUDIO });
      let res: request.Response;
      try {
        res = await send(app);
      } finally {
        logs.restore();
      }
      expect(res.status).toBe(200);
      expect(res.type).toMatch(/xml/);
      expect(res.text).toBe('<Response><Hangup/></Response>');
      expect(calls.answer).toEqual([]);
      expect(logs.parsed().map((l) => l.error_category)).toEqual(['plivo_callback_signature_rejected']);
    });
  }

  it('token set, unsigned /digits answers the hangup XML and /hangup answers {"ok":true}; no store call', async () => {
    const { store, calls } = fakeStore();
    const app = buildApp({ config: ON_SIGNED, store, clock: () => NOW, audio: SPEAK_AUDIO });
    const d = await post(app, 'digits', { CallUUID: CALL_UUID, Digits: '9' });
    expect(d.status).toBe(200);
    expect(d.text).toBe(CALLBACK_STALE_XML);
    const h = await post(app, 'hangup', { CallUUID: CALL_UUID });
    expect(h.status).toBe(200);
    expect(h.body).toEqual({ ok: true });
    expect(calls).toEqual({ answer: [], digits: [], hangup: [] });
  });
});

// ── AC-B6, AC-B7, AC-B37: parameters ─────────────────────────────────────

describe('AC-B6 / AC-B7 / AC-B37 parameters are validated before use', () => {
  it('a bad CallUUID: the goodbye XML (answer, digits) or {"ok":true} (hangup); no store call', async () => {
    for (const bad of [undefined, '', 'not-a-uuid', `${CALL_UUID}x`, CALL_UUID.replace(/-/g, ''), "'; drop table x; --"]) {
      const logs = captureLogs();
      const { store, calls } = fakeStore();
      const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
      const params: Record<string, string> = bad === undefined ? {} : { CallUUID: bad };
      let a: request.Response; let d: request.Response; let h: request.Response;
      try {
        a = await post(app, 'answer', params);
        d = await post(app, 'digits', { ...params, Digits: '1' });
        h = await post(app, 'hangup', params);
      } finally {
        logs.restore();
      }
      expect(a.status).toBe(200);
      expect(a.text).toBe(buildCallbackSayXml('goodbye', ctx(ON)));
      expect(d.text).toBe(buildCallbackSayXml('goodbye', ctx(ON)));
      expect(h.body).toEqual({ ok: true });
      expect(calls).toEqual({ answer: [], digits: [], hangup: [] });
      expect(logs.parsed().map((l) => l.error_category)).toEqual([
        'plivo_callback_bad_params', 'plivo_callback_bad_params', 'plivo_callback_bad_params',
      ]);
    }
  });

  it('an upper-case CallUUID is lower-cased; param names are read case-insensitively', async () => {
    const { store, calls } = fakeStore();
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    await post(app, 'answer', { calluuid: CALL_UUID.toUpperCase(), FROM: FROM_DIGITS, to: TO_DIGITS });
    expect(calls.answer).toEqual([{ callUuid: CALL_UUID, from: FROM_E164, to: TO_E164, now: NOW }]);
  });

  it('AC-B7: 91… and +91… normalise identically, for From and To', async () => {
    const { store, calls } = fakeStore();
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    await post(app, 'answer', { CallUUID: CALL_UUID, From: FROM_DIGITS, To: TO_DIGITS });
    await post(app, 'answer', { CallUUID: CALL_UUID, From: FROM_E164, To: TO_E164 });
    expect(calls.answer).toEqual([
      { callUuid: CALL_UUID, from: FROM_E164, to: TO_E164, now: NOW },
      { callUuid: CALL_UUID, from: FROM_E164, to: TO_E164, now: NOW },
    ]);
  });

  it('AC-B6: a From or To of any other shape reaches the store as null (and the call goes on)', async () => {
    const others = [
      ['+1', '555', '0100', '123'].join(''), // a US-shaped number
      ['1', '555', '0100', '123'].join(''),
      ['91', '9', '00000000'].join(''), // one digit short
      ['91', '9', '0000000012'].join(''), // one digit long
      `++${FROM_DIGITS}`,
      ` ${FROM_DIGITS}`,
      'anonymous',
      '',
    ];
    for (const value of others) {
      const { store, calls } = fakeStore();
      const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
      const res = await post(app, 'answer', { CallUUID: CALL_UUID, From: value, To: value });
      expect(res.status).toBe(200);
      expect(calls.answer).toEqual([{ callUuid: CALL_UUID, from: null, to: null, now: NOW }]);
    }
  });

  it('AC-B37 route half: From absent on /digits → the store receives from: null', async () => {
    const { store, calls } = fakeStore();
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    await post(app, 'digits', { CallUUID: CALL_UUID, Digits: '9' });
    expect(calls.digits).toEqual([{ callUuid: CALL_UUID, digits: '9', from: null, now: NOW }]);
  });

  it('Digits: a keypad run is passed as is; anything else is passed as "" (the SQL reads it as other)', async () => {
    const { store, calls } = fakeStore();
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    for (const v of ['1', '9', '*', '#', '12']) await post(app, 'digits', { CallUUID: CALL_UUID, Digits: v, From: FROM_DIGITS });
    for (const v of ['', 'a', '1 ', '<x/>']) await post(app, 'digits', { CallUUID: CALL_UUID, Digits: v, From: FROM_DIGITS });
    await post(app, 'digits', { CallUUID: CALL_UUID, From: FROM_DIGITS });
    expect((calls.digits as Array<{ digits: string }>).map((c) => c.digits))
      .toEqual(['1', '9', '*', '#', '12', '', '', '', '', '']);
  });

  it('a duplicated param (array) is treated as absent', async () => {
    const { store, calls } = fakeStore();
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    const res = await request(app).post(`${MOUNT}/${KEY}/answer`).type('form')
      .send(`CallUUID=${CALL_UUID}&From=${FROM_DIGITS}&From=${FROM_DIGITS}`);
    expect(res.status).toBe(200);
    expect(calls.answer).toEqual([{ callUuid: CALL_UUID, from: null, to: null, now: NOW }]);
  });

  it('an oversize body (> 16 kb) is a refused step: goodbye XML, no store call', async () => {
    const { store, calls } = fakeStore();
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    const res = await post(app, 'answer', { CallUUID: CALL_UUID, Pad: 'p'.repeat(20_000) });
    expect(res.status).toBe(200);
    expect(res.text).toBe(buildCallbackSayXml('goodbye', ctx(ON)));
    expect(calls.answer).toEqual([]);
  });
});

// ── /answer ───────────────────────────────────────────────────────────────

describe('/answer sends the XML of the greeting (AC-B8, AC-B9, AC-B10 route halves)', () => {
  for (const greeting of ['open', 'closed', 'limited'] as const) {
    it(`${greeting}: exactly buildCallbackGreetingXml('${greeting}')`, async () => {
      const { store } = fakeStore({ answer: async () => ({ greeting, replay: false }) });
      const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
      const res = await post(app, 'answer', { CallUUID: CALL_UUID, From: FROM_DIGITS, To: TO_DIGITS });
      expect(res.status).toBe(200);
      expect(res.type).toMatch(/xml/);
      expect(res.text).toBe(buildCallbackGreetingXml(greeting, ctx(ON)));
    });
  }

  it('limited is <Response><Hangup reason="busy"/></Response>', async () => {
    const { store } = fakeStore({ answer: async () => ({ greeting: 'limited', replay: false }) });
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    expect((await post(app, 'answer', { CallUUID: CALL_UUID })).text).toBe('<Response><Hangup reason="busy"/></Response>');
  });

  it('AC-B9 a replay answers the same XML as the first answer', async () => {
    let n = 0;
    const { store } = fakeStore({ answer: async () => ({ greeting: 'open', replay: n++ > 0 }) });
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    const first = await post(app, 'answer', { CallUUID: CALL_UUID, From: FROM_DIGITS });
    const again = await post(app, 'answer', { CallUUID: CALL_UUID, From: FROM_DIGITS });
    expect(again.text).toBe(first.text);
  });

  it('S3: the store answering invalid (null): the goodbye XML and plivo_callback_bad_params', async () => {
    const logs = captureLogs();
    const { store } = fakeStore({ answer: async () => null });
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    let res: request.Response;
    try {
      res = await post(app, 'answer', { CallUUID: CALL_UUID });
    } finally {
      logs.restore();
    }
    expect(res.text).toBe(buildCallbackSayXml('goodbye', ctx(ON)));
    expect(logs.parsed()).toEqual([expect.objectContaining({ level: 'warn', error_category: 'plivo_callback_bad_params' })]);
  });

  it('S4: every log line carries only error_category (plus error_type on the outcome line)', async () => {
    const logs = captureLogs();
    const { store } = fakeStore({ digits: async () => ({ say: 'goodbye', outcome: 'opt_out_failed' }) });
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    try {
      await post(app, 'digits', { CallUUID: CALL_UUID, Digits: '9', From: FROM_DIGITS });
      await post(app, 'answer', { CallUUID: 'bad' });
      await post(app, 'answer', { CallUUID: CALL_UUID }, OTHER_KEY_SAME_LENGTH);
    } finally {
      logs.restore();
    }
    const envelope = ['timestamp', 'level', 'component', 'event', 'correlationId'];
    for (const line of logs.parsed()) {
      const extra = Object.keys(line).filter((k) => !envelope.includes(k)).sort();
      expect(line.component).toBe('plivo-callback');
      expect(line.event).toBe('unknown_event');
      if (line.error_type !== undefined) {
        expect(extra).toEqual(['error_category', 'error_type']);
        expect(line.error_type).toBe('plivo_callback_outcome');
      } else {
        expect(extra).toEqual(['error_category']);
      }
    }
    expect(logs.parsed()).toHaveLength(4);
  });

  it('the injected clock is the store\'s now', async () => {
    const { store, calls } = fakeStore();
    const t = new Date('2027-01-02T03:04:05.000Z');
    const app = buildApp({ config: ON, store, clock: () => t, audio: SPEAK_AUDIO });
    await post(app, 'answer', { CallUUID: CALL_UUID });
    expect((calls.answer[0] as { now: Date }).now).toBe(t);
  });

  it('the XML is the same whoever calls and never echoes a parameter', async () => {
    const { store } = fakeStore({ answer: async () => ({ greeting: 'open', replay: false }) });
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    const a = await post(app, 'answer', { CallUUID: CALL_UUID, From: FROM_DIGITS });
    const b = await post(app, 'answer', { CallUUID: CALL_UUID, From: ['91', '9', '000000002'].join('') });
    const c = await post(app, 'answer', { CallUUID: CALL_UUID });
    expect(b.text).toBe(a.text);
    expect(c.text).toBe(a.text);
    expect(a.text).not.toContain(FROM_DIGITS);
    expect(a.text).not.toContain(CALL_UUID);
  });
});

// ── /digits ───────────────────────────────────────────────────────────────

describe('/digits sends the XML of the say (AC-B16/B17/B18/B24/B25/B26/B28 route halves)', () => {
  for (const say of ['press1', 'confirm9', 'optout_done', 'goodbye'] as const) {
    it(`${say}: exactly buildCallbackSayXml('${say}')`, async () => {
      const { store } = fakeStore({ digits: async () => ({ say, outcome: say === 'confirm9' ? null : 'unmatched' }) });
      const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
      const res = await post(app, 'digits', { CallUUID: CALL_UUID, Digits: '1', From: FROM_DIGITS });
      expect(res.status).toBe(200);
      expect(res.type).toMatch(/xml/);
      expect(res.text).toBe(buildCallbackSayXml(say, ctx(ON)));
    });
  }

  it('stale: <Response><Hangup/></Response>', async () => {
    const { store } = fakeStore({ digits: async () => 'stale' });
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    const res = await post(app, 'digits', { CallUUID: CALL_UUID, Digits: '1' });
    expect(res.status).toBe(200);
    expect(res.text).toBe('<Response><Hangup/></Response>');
  });

  it('AC-B26: a store that rejects on digits → 200 goodbye XML and plivo_callback_store_error, never optout_done', async () => {
    const logs = captureLogs();
    const { store } = fakeStore({ digits: async () => { throw new Error('plivo_callback_store_error'); } });
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    let res: request.Response;
    try {
      res = await post(app, 'digits', { CallUUID: CALL_UUID, Digits: '9', From: FROM_DIGITS });
    } finally {
      logs.restore();
    }
    expect(res.status).toBe(200);
    expect(res.text).toBe(buildCallbackSayXml('goodbye', ctx(ON)));
    expect(res.text).not.toBe(buildCallbackSayXml('optout_done', ctx(ON)));
    expect(logs.parsed().map((l) => [l.level, l.error_category])).toEqual([['error', 'plivo_callback_store_error']]);
  });

  it('AC-B26: a store answering { say: goodbye, outcome: opt_out_failed } → goodbye XML and opt_out_failed warned', async () => {
    const logs = captureLogs();
    const { store } = fakeStore({ digits: async () => ({ say: 'goodbye', outcome: 'opt_out_failed' }) });
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    let res: request.Response;
    try {
      res = await post(app, 'digits', { CallUUID: CALL_UUID, Digits: '9', From: FROM_DIGITS });
    } finally {
      logs.restore();
    }
    expect(res.text).toBe(buildCallbackSayXml('goodbye', ctx(ON)));
    const parsed = logs.parsed();
    expect(parsed).toContainEqual(expect.objectContaining({ level: 'warn', error_category: 'plivo_callback_opt_out_failed' }));
    expect(parsed).toContainEqual(expect.objectContaining({
      level: 'info', error_type: 'plivo_callback_outcome', error_category: 'opt_out_failed',
    }));
  });

  it('one info line per /digits that ends a call, with the closed outcome code; none while confirming', async () => {
    const answers = [
      { say: 'confirm9' as const, outcome: null },
      { say: 'optout_done' as const, outcome: 'opted_out' },
      { say: 'press1' as const, outcome: 'stamped' },
      { say: 'goodbye' as const, outcome: 'opt_out_cancelled' },
      { say: 'press1' as const, outcome: 'not_a_code' }, // not in the closed list: not logged
    ];
    let i = 0;
    const logs = captureLogs();
    const { store } = fakeStore({ digits: async () => answers[i++]! });
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    try {
      for (let k = 0; k < answers.length; k++) await post(app, 'digits', { CallUUID: CALL_UUID, Digits: '9', From: FROM_DIGITS });
    } finally {
      logs.restore();
    }
    const info = logs.parsed().filter((l) => l.level === 'info');
    expect(info.map((l) => [l.error_type, l.error_category])).toEqual([
      ['plivo_callback_outcome', 'opted_out'],
      ['plivo_callback_outcome', 'stamped'],
      ['plivo_callback_outcome', 'opt_out_cancelled'],
    ]);
  });

  it('a store error on /answer: 200 goodbye XML; on /hangup: 200 {"ok":true}; never 500', async () => {
    const { store } = fakeStore({
      answer: async () => { throw new Error('boom detail'); },
      hangup: async () => { throw new Error('boom'); },
    });
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    const a = await post(app, 'answer', { CallUUID: CALL_UUID });
    expect(a.status).toBe(200);
    expect(a.text).toBe(buildCallbackSayXml('goodbye', ctx(ON)));
    expect(a.text).not.toContain('boom');
    const h = await post(app, 'hangup', { CallUUID: CALL_UUID });
    expect(h.status).toBe(200);
    expect(h.body).toEqual({ ok: true });
  });

  it('an audio that throws while the goodbye XML is built: still 200 and a hangup, never a 500', async () => {
    const { store } = fakeStore({ answer: async () => { throw new Error('x'); } });
    const app = buildApp({
      config: config({ ...ON_ENV, PLIVO_CALLBACK_AUDIO_BASE_URL: 'https://web.example.test/phone-callback' }),
      store, clock: () => NOW,
      audio: { usable: () => { throw new Error('audio broke'); } },
    });
    const res = await post(app, 'answer', { CallUUID: CALL_UUID });
    expect(res.status).toBe(200);
    expect(res.text).toBe(CALLBACK_STALE_XML);
  });
});

// ── /hangup ───────────────────────────────────────────────────────────────

describe('/hangup (AC-B29 route half)', () => {
  it('passes CallUUID and the integer BillDuration; answers {"ok":true}', async () => {
    const { store, calls } = fakeStore();
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    const res = await post(app, 'hangup', { CallUUID: CALL_UUID, BillDuration: '37', From: FROM_DIGITS });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(calls.hangup).toEqual([{ callUuid: CALL_UUID, billSeconds: 37, now: NOW }]);
  });

  it('a BillDuration that is not a whole number reaches the store as null', async () => {
    const { store, calls } = fakeStore();
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    for (const v of ['', '-3', '1.5', 'abc', '9'.repeat(12)]) {
      await post(app, 'hangup', { CallUUID: CALL_UUID, BillDuration: v });
    }
    await post(app, 'hangup', { CallUUID: CALL_UUID });
    expect((calls.hangup as Array<{ billSeconds: number | null }>).map((c) => c.billSeconds))
      .toEqual([null, null, null, null, null, null]);
  });
});

// ── AC-B5: nothing sensitive in any log line ─────────────────────────────

describe('AC-B5 a full press-9 flow logs no key, number, call id, URL or XML', () => {
  it('answer → 9 → 9 → hangup, plus a wrong key, a bad signature, a store error and a bad call id', async () => {
    const logs = captureLogs();
    const steps = [
      { say: 'confirm9' as const, outcome: null },
      { say: 'optout_done' as const, outcome: 'opted_out' },
    ];
    let i = 0;
    const { store } = fakeStore({ digits: async () => steps[i++] ?? 'stale' });
    const app = buildApp({ config: ON, store, clock: () => NOW, audio: SPEAK_AUDIO });
    const signedApp = buildApp({ config: ON_SIGNED, store, clock: () => NOW, audio: SPEAK_AUDIO });
    const failing = buildApp({
      config: ON, clock: () => NOW, audio: SPEAK_AUDIO,
      store: fakeStore({ digits: async () => { throw new Error(`fail ${FROM_E164}`); } }).store,
    });
    const responses: string[] = [];
    try {
      responses.push((await post(app, 'answer', { CallUUID: CALL_UUID, From: FROM_DIGITS, To: TO_DIGITS })).text);
      responses.push((await post(app, 'digits', { CallUUID: CALL_UUID, Digits: '9', From: FROM_DIGITS, To: TO_DIGITS })).text);
      responses.push((await post(app, 'digits', { CallUUID: CALL_UUID, Digits: '9', From: FROM_DIGITS, To: TO_DIGITS })).text);
      await post(app, 'hangup', { CallUUID: CALL_UUID, From: FROM_DIGITS, To: TO_DIGITS, BillDuration: '20' });
      await post(app, 'answer', { CallUUID: CALL_UUID, From: FROM_DIGITS }, OTHER_KEY_SAME_LENGTH);
      await post(signedApp, 'answer', { CallUUID: CALL_UUID, From: FROM_DIGITS });
      await post(failing, 'digits', { CallUUID: CALL_UUID, Digits: '9', From: FROM_DIGITS });
      await post(app, 'answer', { CallUUID: 'bad', From: FROM_DIGITS });
    } finally {
      logs.restore();
    }
    const blob = logs.lines.join('\n');
    expect(logs.lines.length).toBeGreaterThanOrEqual(5);
    for (const secret of [KEY, OTHER_KEY_SAME_LENGTH, FROM_DIGITS, FROM_E164, TO_DIGITS, TO_E164, CALL_UUID, BASE, 'plivo-callback/', '<Response', 'Christy']) {
      expect(blob, `a log line holds ${secret.slice(0, 12)}…`).not.toContain(secret);
    }
    for (const xml of responses) expect(blob).not.toContain(xml);
    const codes = new Set(logs.parsed().map((l) => l.error_category));
    for (const code of codes) {
      expect([
        'plivo_callback_key_rejected', 'plivo_callback_signature_rejected', 'plivo_callback_bad_params',
        'plivo_callback_store_error', 'plivo_callback_opt_out_failed', 'opted_out',
      ]).toContain(code);
    }
    expect(responses[1]).toBe(buildCallbackSayXml('confirm9', ctx(ON)));
    expect(responses[2]).toBe(buildCallbackSayXml('optout_done', ctx(ON)));
  });
});

// ── the module is inert at import ───────────────────────────────────────

describe('import-time inertness and isolation', () => {
  it('no static supabase import, one timer only (the audio refresh), nothing from lib/phone-screening or livekit-phone-dial', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const file of ['router.ts', 'stores.ts', 'xml.ts', 'audio.ts', 'config.ts']) {
      const src = readFileSync(path.resolve(here, '../integrations/plivo-callback', file), 'utf8');
      expect(src, file).not.toMatch(/^import [^;]*lib\/supabase/m);
      expect(src, file).not.toMatch(/\bset(Timeout|Immediate)\(/);
      // Amendment O3: audio.ts arms ONE refresh interval, and only on prime() or first use
      // (m064-callback-audio-refresh.test.ts proves it is unref'd and absent when off).
      const intervals = src.match(/\bsetInterval\(/g) ?? [];
      expect(intervals.length, file).toBe(file === 'audio.ts' ? 1 : 0);
      expect(src, file).not.toMatch(/lib\/phone-screening|livekit-phone-dial/);
    }
  });
});
