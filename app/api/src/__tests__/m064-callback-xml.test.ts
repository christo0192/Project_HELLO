/**
 * M064 call-back line: the XML (`xml.ts`), the clips and their probe (`audio.ts`), the
 * config (`config.ts`) and the store's RPC mapping (`stores.ts`). Design §5.2, §5.5, §5.6,
 * §5.7; acceptance AC-B8 (string compare), AC-B31, AC-B32, the store contract, AC-B1's
 * `active` rule and AC-B4's 15-character token.
 *
 * Fixture keys and tokens are built from parts (secret scanner); no real phone number.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  buildCallbackGreetingXml,
  buildCallbackSayXml,
  CALLBACK_STALE_XML,
  type CallbackXmlContext,
} from '../integrations/plivo-callback/xml.js';
import {
  CALLBACK_CLIPS,
  createCallbackAudio,
  type CallbackAudio,
  type CallbackClipKey,
} from '../integrations/plivo-callback/audio.js';
import {
  describePlivoCallbackConfig,
  loadPlivoCallbackConfig,
} from '../integrations/plivo-callback/config.js';
import {
  createPlivoCallbackStore,
  CALLBACK_OUTCOMES,
} from '../integrations/plivo-callback/stores.js';

const BASE = 'https://api.example.test/api/integrations/plivo-callback';
const KEY = ['Kq', 'w'.repeat(30), '_-', 'z'.repeat(11)].join('');
const AUDIO = 'https://web.example.test/phone-callback';
const SPEAK: CallbackAudio = { usable: () => false };
const PLAY: CallbackAudio = { usable: () => true };

const TEXT = {
  greet_open: 'Hello! This is Christy, from the hiring team at Interview Kickstart. You may have missed our call about a job opportunity. For a call back now, press 1. To stop calls from us, press 9.',
  greet_closed: 'Hello! This is Christy, from the hiring team at Interview Kickstart. Our calling hours are 9 AM to 9 PM, India time. To stop calls from us, press 9.',
  press1: 'Thank you. If a call back is possible right now, you will get a call from us within a couple of minutes. Please keep your phone nearby.',
  confirm9: 'You pressed 9. To confirm that you do not want any more calls from us, press 9 again. To cancel, press any other key.',
  optout_done: 'Thank you. Your request is noted. You will not get any more calls from us on this number. Goodbye.',
  goodbye: 'Thank you for calling. Goodbye.',
} as const;

const FILE = {
  greet_open: 'cb-greet-open-v1.wav',
  greet_closed: 'cb-greet-closed-v1.wav',
  press1: 'cb-press1-v1.wav',
  confirm9: 'cb-confirm9-v1.wav',
  optout_done: 'cb-optout-done-v1.wav',
  goodbye: 'cb-goodbye-v1.wav',
} as const;

const speak = (k: keyof typeof TEXT) => `<Speak voice="WOMAN" language="en-US">${TEXT[k]}</Speak>`;
const play = (k: keyof typeof FILE) => `<Play>${AUDIO}/${FILE[k]}</Play>`;

function ctx(audio: CallbackAudio, audioBaseUrl = AUDIO, baseUrl = BASE): CallbackXmlContext {
  return { baseUrl, key: KEY, audioBaseUrl, audio };
}

const GD = (valid: string) =>
  `<GetDigits action="${BASE}/${KEY}/digits" method="POST" timeout="8" digitTimeout="2" numDigits="1" retries="1" validDigits="${valid}" redirect="true" log="false">`;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ── the script ─────────────────────────────────────────────────────────

describe('CALLBACK_CLIPS is the §5.5 table, word for word', () => {
  it('six clips, their files and their texts', () => {
    expect(Object.keys(CALLBACK_CLIPS).sort()).toEqual(Object.keys(TEXT).sort());
    for (const k of Object.keys(TEXT) as CallbackClipKey[]) {
      expect(CALLBACK_CLIPS[k]).toEqual({ file: FILE[k], text: TEXT[k] });
    }
  });

  it('the table is frozen', () => {
    expect(Object.isFrozen(CALLBACK_CLIPS)).toBe(true);
    expect(Object.isFrozen(CALLBACK_CLIPS.goodbye)).toBe(true);
  });
});

// ── AC-B8, AC-B31: the XML, exact strings ─────────────────────────────

describe('AC-B8 / AC-B31 the XML with Speak (audio not usable)', () => {
  it('open', () => {
    expect(buildCallbackGreetingXml('open', ctx(SPEAK))).toBe(
      `<Response>${GD('19')}${speak('greet_open')}</GetDigits>${speak('goodbye')}<Hangup/></Response>`,
    );
  });
  it('closed: validDigits="9" and the closed greeting', () => {
    expect(buildCallbackGreetingXml('closed', ctx(SPEAK))).toBe(
      `<Response>${GD('9')}${speak('greet_closed')}</GetDigits>${speak('goodbye')}<Hangup/></Response>`,
    );
  });
  it('limited', () => {
    expect(buildCallbackGreetingXml('limited', ctx(SPEAK))).toBe('<Response><Hangup reason="busy"/></Response>');
  });
  it('confirm9', () => {
    expect(buildCallbackSayXml('confirm9', ctx(SPEAK))).toBe(
      `<Response>${GD('0123456789*#')}${speak('confirm9')}</GetDigits>${speak('goodbye')}<Hangup/></Response>`,
    );
  });
  it('press1, optout_done, goodbye', () => {
    expect(buildCallbackSayXml('press1', ctx(SPEAK))).toBe(`<Response>${speak('press1')}<Hangup/></Response>`);
    expect(buildCallbackSayXml('optout_done', ctx(SPEAK))).toBe(`<Response>${speak('optout_done')}<Hangup/></Response>`);
    expect(buildCallbackSayXml('goodbye', ctx(SPEAK))).toBe(`<Response>${speak('goodbye')}<Hangup/></Response>`);
  });
  it('stale', () => {
    expect(CALLBACK_STALE_XML).toBe('<Response><Hangup/></Response>');
  });
  it('AC-B31: an empty audio base URL speaks every prompt even if the audio says usable', () => {
    expect(buildCallbackSayXml('press1', ctx(PLAY, ''))).toBe(`<Response>${speak('press1')}<Hangup/></Response>`);
    expect(buildCallbackGreetingXml('open', ctx(PLAY, ''))).not.toContain('<Play>');
  });
});

describe('AC-B31 the XML with Play (audio usable)', () => {
  it('open and closed', () => {
    expect(buildCallbackGreetingXml('open', ctx(PLAY))).toBe(
      `<Response>${GD('19')}${play('greet_open')}</GetDigits>${play('goodbye')}<Hangup/></Response>`,
    );
    expect(buildCallbackGreetingXml('closed', ctx(PLAY))).toBe(
      `<Response>${GD('9')}${play('greet_closed')}</GetDigits>${play('goodbye')}<Hangup/></Response>`,
    );
  });
  it('the says', () => {
    expect(buildCallbackSayXml('confirm9', ctx(PLAY))).toBe(
      `<Response>${GD('0123456789*#')}${play('confirm9')}</GetDigits>${play('goodbye')}<Hangup/></Response>`,
    );
    expect(buildCallbackSayXml('press1', ctx(PLAY))).toBe(`<Response>${play('press1')}<Hangup/></Response>`);
    expect(buildCallbackSayXml('optout_done', ctx(PLAY))).toBe(`<Response>${play('optout_done')}<Hangup/></Response>`);
    expect(buildCallbackSayXml('goodbye', ctx(PLAY))).toBe(`<Response>${play('goodbye')}<Hangup/></Response>`);
  });
  it('per clip: a clip that is not usable falls back alone', () => {
    const onlyGoodbye: CallbackAudio = { usable: (k) => k === 'goodbye' };
    expect(buildCallbackGreetingXml('open', ctx(onlyGoodbye))).toBe(
      `<Response>${GD('19')}${speak('greet_open')}</GetDigits>${play('goodbye')}<Hangup/></Response>`,
    );
  });
  it('one closing line for everybody: the press-1 and optout XML do not depend on who called', () => {
    // The builders take no caller input at all: same context, same bytes.
    expect(buildCallbackSayXml('press1', ctx(SPEAK))).toBe(buildCallbackSayXml('press1', ctx(SPEAK)));
    expect(buildCallbackSayXml.length).toBe(2);
    expect(buildCallbackGreetingXml.length).toBe(2);
  });
});

describe('AC-B32 every dynamic value is escaped', () => {
  it('a base URL and an audio base URL containing & < > " \' are escaped in action and <Play>', () => {
    const base = 'https://api.example.test/a&b<c>"d\'e';
    const audioBase = 'https://web.example.test/p&q';
    const xml = buildCallbackGreetingXml('open', ctx(PLAY, audioBase, base));
    expect(xml).toContain(`action="https://api.example.test/a&amp;b&lt;c&gt;&quot;d&apos;e/${KEY}/digits"`);
    expect(xml).toContain(`<Play>https://web.example.test/p&amp;q/${FILE.greet_open}</Play>`);
    expect(xml).not.toContain('a&b');
    expect(xml).not.toContain('p&q');
  });
});

// ── AC-B31: the probe ───────────────────────────────────────────────────

function headResponse(status: number, type: string | null): Response {
  const headers = new Headers();
  if (type !== null) headers.set('content-type', type);
  return new Response(null, { status, headers });
}

/** Let the background probe's promises settle. */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await new Promise((r) => setImmediate(r));
}

describe('AC-B31 the audio probe', () => {
  it('base URL empty: never usable and never fetches', async () => {
    const fetchImpl = vi.fn();
    const audio = createCallbackAudio({ baseUrl: '', fetchImpl: fetchImpl as unknown as typeof fetch });
    for (const k of Object.keys(TEXT) as CallbackClipKey[]) expect(audio.usable(k)).toBe(false);
    await flush();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('creating the audio does not probe; the first use starts one HEAD round of the six clips', async () => {
    const fetchImpl = vi.fn(async () => headResponse(200, 'audio/wav'));
    const audio = createCallbackAudio({ baseUrl: AUDIO, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(audio.usable('greet_open')).toBe(false); // the request never waits for the probe
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    const urls = fetchImpl.mock.calls.map((c) => (c as unknown[])[0]).sort();
    expect(urls).toEqual(Object.values(FILE).map((f) => `${AUDIO}/${f}`).sort());
    for (const c of fetchImpl.mock.calls) {
      const init = (c as unknown[])[1] as RequestInit;
      expect(init.method).toBe('HEAD');
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }
    await flush();
    expect(audio.usable('greet_open')).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(6); // no new round inside 10 minutes
  });

  it('a request never waits for a probe that hangs (fake timers)', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(() => new Promise<Response>(() => { /* never settles */ }));
    const audio = createCallbackAudio({ baseUrl: AUDIO, fetchImpl: fetchImpl as unknown as typeof fetch });
    const xml = buildCallbackGreetingXml('open', ctx(audio));
    expect(xml).toContain(speak('greet_open'));
    expect(fetchImpl).toHaveBeenCalled();
  });

  it('probe failing → Speak: status not 200, text/html (the SPA fallback), no type, or a network error', async () => {
    const answers: Array<() => Promise<Response>> = [
      async () => headResponse(404, 'audio/wav'),
      async () => headResponse(200, 'text/html; charset=utf-8'),
      async () => headResponse(200, null),
      async () => { throw new TypeError('network'); },
    ];
    for (const answer of answers) {
      const fetchImpl = vi.fn(answer);
      const audio = createCallbackAudio({ baseUrl: AUDIO, fetchImpl: fetchImpl as unknown as typeof fetch });
      audio.usable('press1');
      await flush();
      expect(audio.usable('press1')).toBe(false);
      expect(buildCallbackSayXml('press1', ctx(audio))).toBe(`<Response>${speak('press1')}<Hangup/></Response>`);
    }
  });

  it('probe ok → <Play>; the result lasts 10 minutes, then a new round; a failed round switches to Speak', async () => {
    let now = 1_000_000;
    let ok = true;
    const fetchImpl = vi.fn(async () => (ok ? headResponse(200, 'audio/x-wav') : headResponse(200, 'text/html')));
    const audio = createCallbackAudio({ baseUrl: AUDIO, fetchImpl: fetchImpl as unknown as typeof fetch, clock: () => now });
    audio.usable('goodbye');
    await flush();
    expect(buildCallbackSayXml('goodbye', ctx(audio))).toBe(`<Response>${play('goodbye')}<Hangup/></Response>`);
    now += 9 * 60 * 1000;
    expect(audio.usable('goodbye')).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    now += 60 * 1000; // 10 minutes after the first round: a new round starts
    ok = false;
    audio.usable('goodbye');
    expect(fetchImpl).toHaveBeenCalledTimes(12);
    await flush();
    expect(audio.usable('goodbye')).toBe(false);
  });

  it('a success older than 10 minutes is not trusted while the next round is still running', async () => {
    let now = 0;
    let hang = false;
    const fetchImpl = vi.fn(() => (hang ? new Promise<Response>(() => {}) : Promise.resolve(headResponse(200, 'audio/wav'))));
    const audio = createCallbackAudio({ baseUrl: AUDIO, fetchImpl: fetchImpl as unknown as typeof fetch, clock: () => now });
    audio.usable('confirm9');
    await flush();
    expect(audio.usable('confirm9')).toBe(true);
    hang = true;
    now = 10 * 60 * 1000 + 1;
    expect(audio.usable('confirm9')).toBe(false);
  });
});

// ── the config ──────────────────────────────────────────────────────────

describe('loadPlivoCallbackConfig / describePlivoCallbackConfig', () => {
  const on = { PLIVO_CALLBACK_ENABLED: 'on', PLIVO_CALLBACK_URL_KEY: KEY, PLIVO_CALLBACK_BASE_URL: BASE };
  const load = (env: Record<string, string>) => loadPlivoCallbackConfig(env as NodeJS.ProcessEnv);

  it('all valid: active', () => {
    const c = load({ ...on, PLIVO_CALLBACK_AUDIO_BASE_URL: AUDIO });
    expect(c).toEqual({ enabled: true, key: KEY, baseUrl: BASE, audioBaseUrl: AUDIO, authToken: null, active: true });
  });

  it('defaults (empty env): everything off and empty', () => {
    expect(load({})).toEqual({ enabled: false, key: '', baseUrl: '', audioBaseUrl: '', authToken: null, active: false });
  });

  it('enabled only for exactly "on"', () => {
    for (const v of ['ON', 'true', '1', ' on', 'on ', 'yes']) {
      expect(load({ ...on, PLIVO_CALLBACK_ENABLED: v }).enabled, v).toBe(false);
      expect(load({ ...on, PLIVO_CALLBACK_ENABLED: v }).active, v).toBe(false);
    }
  });

  it('the key: 43 to 128 of [A-Za-z0-9_-], else empty', () => {
    expect(load({ ...on, PLIVO_CALLBACK_URL_KEY: 'a'.repeat(43) }).key).toBe('a'.repeat(43));
    expect(load({ ...on, PLIVO_CALLBACK_URL_KEY: 'a'.repeat(128) }).key).toBe('a'.repeat(128));
    for (const bad of ['a'.repeat(42), 'a'.repeat(129), `${'a'.repeat(43)}=`, `${'a'.repeat(43)}/`, `${'a'.repeat(43)} `]) {
      const c = load({ ...on, PLIVO_CALLBACK_URL_KEY: bad });
      expect(c.key).toBe('');
      expect(c.active).toBe(false);
    }
  });

  it('the base URL: https, no query, no fragment, no trailing slash', () => {
    for (const bad of [
      'http://api.example.test/x', `${BASE}/`, `${BASE}?a=1`, `${BASE}?`, `${BASE}#f`, 'not a url', 'ftp://x.test/y',
    ]) {
      const c = load({ ...on, PLIVO_CALLBACK_BASE_URL: bad });
      expect(c.baseUrl, bad).toBe('');
      expect(c.active, bad).toBe(false);
    }
  });

  it('the audio base URL: https, no query; empty or invalid = Speak only (does not change active)', () => {
    expect(load({ ...on, PLIVO_CALLBACK_AUDIO_BASE_URL: `${AUDIO}?v=1` }).audioBaseUrl).toBe('');
    expect(load({ ...on, PLIVO_CALLBACK_AUDIO_BASE_URL: 'http://web.example.test/p' }).audioBaseUrl).toBe('');
    expect(load({ ...on, PLIVO_CALLBACK_AUDIO_BASE_URL: 'http://web.example.test/p' }).active).toBe(true);
  });

  it('the token: >= 16 characters (trimmed) or null; 15 is null', () => {
    expect(load({ ...on, PLIVO_AUTH_TOKEN: 'a'.repeat(16) }).authToken).toBe('a'.repeat(16));
    expect(load({ ...on, PLIVO_AUTH_TOKEN: 'a'.repeat(15) }).authToken).toBeNull();
    expect(load({ ...on, PLIVO_AUTH_TOKEN: ` ${'a'.repeat(15)} ` }).authToken).toBeNull();
  });

  it('describe gives booleans only', () => {
    const c = load({ ...on, PLIVO_CALLBACK_AUDIO_BASE_URL: AUDIO, PLIVO_AUTH_TOKEN: 'b'.repeat(20) });
    const d = describePlivoCallbackConfig(c);
    expect(d).toEqual({
      enabled: true, keyValid: true, baseUrlValid: true, audioConfigured: true, tokenProvisioned: true, active: true,
    });
    expect(JSON.stringify(d)).not.toContain(KEY);
    expect(describePlivoCallbackConfig(load({}))).toEqual({
      enabled: false, keyValid: false, baseUrlValid: false, audioConfigured: false, tokenProvisioned: false, active: false,
    });
  });
});

// ── the store ───────────────────────────────────────────────────────────

describe('createPlivoCallbackStore: exact RPC names, argument names and answer mapping', () => {
  type Call = { name: string; args: Record<string, unknown> };
  const CALL_UUID = ['aaaaaaaa', 'bbbb', '4ccc', '8ddd', 'eeeeeeeeeeee'].join('-');
  const FROM = ['+91', '9', '000000001'].join('');
  const TO = ['+91', '80', '65530762'].join('');
  const NOW = new Date('2026-12-26T06:00:00.000Z');

  function client(answer: unknown, calls: Call[]): SupabaseClient {
    return {
      rpc: async (name: string, args: Record<string, unknown>) => {
        calls.push({ name, args });
        if (answer instanceof Error) throw answer;
        return answer;
      },
    } as unknown as SupabaseClient;
  }

  it('answer → phone_callback_answer(p_call_uuid, p_from, p_to, p_now ISO)', async () => {
    const calls: Call[] = [];
    const s = createPlivoCallbackStore(client({ data: { status: 'ok', greeting: 'closed', replay: true }, error: null }, calls));
    expect(await s.answer({ callUuid: CALL_UUID, from: FROM, to: TO, now: NOW })).toEqual({ greeting: 'closed', replay: true });
    expect(calls).toEqual([{
      name: 'phone_callback_answer',
      args: { p_call_uuid: CALL_UUID, p_from: FROM, p_to: TO, p_now: '2026-12-26T06:00:00.000Z' },
    }]);
  });

  it('answer: {"status":"invalid"} → null; nulls are passed as null', async () => {
    const calls: Call[] = [];
    const s = createPlivoCallbackStore(client({ data: { status: 'invalid' }, error: null }, calls));
    expect(await s.answer({ callUuid: CALL_UUID, from: null, to: null, now: NOW })).toBeNull();
    expect(calls[0]!.args).toEqual({ p_call_uuid: CALL_UUID, p_from: null, p_to: null, p_now: NOW.toISOString() });
  });

  it('digits → phone_callback_digits(p_call_uuid, p_digits, p_from, p_now); ok maps say and outcome', async () => {
    const calls: Call[] = [];
    const s = createPlivoCallbackStore(client({ data: { status: 'ok', say: 'optout_done', outcome: 'opted_out' }, error: null }, calls));
    expect(await s.digits({ callUuid: CALL_UUID, digits: '9', from: FROM, now: NOW })).toEqual({ say: 'optout_done', outcome: 'opted_out' });
    expect(calls).toEqual([{
      name: 'phone_callback_digits',
      args: { p_call_uuid: CALL_UUID, p_digits: '9', p_from: FROM, p_now: NOW.toISOString() },
    }]);
  });

  it('digits: a null outcome → null (confirm9); a MISSING outcome key is a store error (v5 S1); stale → "stale"', async () => {
    const a = createPlivoCallbackStore(client({ data: { status: 'ok', say: 'confirm9', outcome: null }, error: null }, []));
    expect(await a.digits({ callUuid: CALL_UUID, digits: '9', from: FROM, now: NOW })).toEqual({ say: 'confirm9', outcome: null });
    const b = createPlivoCallbackStore(client({ data: { status: 'ok', say: 'confirm9' }, error: null }, []));
    await expect(b.digits({ callUuid: CALL_UUID, digits: '9', from: FROM, now: NOW })).rejects.toThrow(/^plivo_callback_store_error$/);
    const c = createPlivoCallbackStore(client({ data: { status: 'stale' }, error: null }, []));
    expect(await c.digits({ callUuid: CALL_UUID, digits: '1', from: null, now: NOW })).toBe('stale');
  });

  it('hangup → phone_callback_hangup(p_call_uuid, p_bill_seconds, p_now); the answer is ignored', async () => {
    const calls: Call[] = [];
    for (const data of ['ok', 'unknown', null]) {
      const s = createPlivoCallbackStore(client({ data, error: null }, calls));
      await expect(s.hangup({ callUuid: CALL_UUID, billSeconds: 12, now: NOW })).resolves.toBeUndefined();
    }
    expect(calls[0]).toEqual({
      name: 'phone_callback_hangup',
      args: { p_call_uuid: CALL_UUID, p_bill_seconds: 12, p_now: NOW.toISOString() },
    });
    const s = createPlivoCallbackStore(client({ data: 'ok', error: null }, calls));
    await s.hangup({ callUuid: CALL_UUID, billSeconds: null, now: NOW });
    expect(calls.at(-1)!.args.p_bill_seconds).toBeNull();
  });

  it('any RPC error, a throw, or another shape rejects with the bare plivo_callback_store_error', async () => {
    const bad: unknown[] = [
      { data: null, error: { message: `detail ${FROM}` } },
      new Error(`network ${FROM}`),
      { data: null, error: null },
      { data: [], error: null },
      { data: 'ok', error: null },
      { data: { status: 'weird' }, error: null },
      { data: { status: 'ok' }, error: null },
      { data: { status: 'ok', greeting: 'nope', replay: false, say: 'nope' }, error: null },
      { data: { status: 'ok', greeting: 'open', say: 'press1', outcome: 5 }, error: null },
    ];
    for (const answer of bad) {
      const s = createPlivoCallbackStore(client(answer, []));
      await expect(s.answer({ callUuid: CALL_UUID, from: FROM, to: TO, now: NOW })).rejects.toThrow(/^plivo_callback_store_error$/);
      await expect(s.digits({ callUuid: CALL_UUID, digits: '1', from: FROM, now: NOW })).rejects.toThrow(/^plivo_callback_store_error$/);
    }
    // answer needs a boolean replay
    const noReplay = createPlivoCallbackStore(client({ data: { status: 'ok', greeting: 'open' }, error: null }, []));
    await expect(noReplay.answer({ callUuid: CALL_UUID, from: FROM, to: TO, now: NOW })).rejects.toThrow(/^plivo_callback_store_error$/);
    for (const answer of [{ data: null, error: { message: 'x' } }, new Error('y')]) {
      const s = createPlivoCallbackStore(client(answer, []));
      await expect(s.hangup({ callUuid: CALL_UUID, billSeconds: 1, now: NOW })).rejects.toThrow(/^plivo_callback_store_error$/);
    }
  });

  it('the outcome codes are exactly those of chk_phone_inbound_outcome (0250, widened by 0257)', () => {
    expect([...CALLBACK_OUTCOMES]).toEqual([
      'stamped', 'again', 'in_call', 'closed', 'booked', 'soon', 'out_of_hours', 'tomorrow',
      'unmatched', 'opted_out', 'opt_out_no_candidate', 'opt_out_failed', 'opt_out_cancelled',
      'no_key', 'rate_limited', 'bridged', 'caller_left',
    ]);
  });
});
