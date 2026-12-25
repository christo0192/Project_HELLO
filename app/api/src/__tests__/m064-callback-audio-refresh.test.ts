/**
 * M064 amendment O3: the call-back line's clip probe refreshes itself.
 *
 * Before O3 a probe round started only when a request used a clip, so on a
 * quiet line every caller whose call came more than 10 minutes after the last
 * one heard the robot `<Speak>` voice instead of Christy's recorded clip. Now
 * `prime()` (from `primePlivoCallbackAudio`, called at server start) or the
 * first use starts a round and arms ONE unref'd `setInterval` that starts a
 * new round every 4 minutes; the 10-minute trust window is unchanged.
 *
 * The route tests drive `createPlivoCallbackRouter` on a bare express app with
 * a fake store and a probe holder whose fetch is a stub; no network. Only
 * `setInterval`, `clearInterval` and `Date` are faked, so supertest's sockets
 * keep their real timers.
 *
 * Fixture keys are built from parts (secret scanner); no real phone number.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import {
  createPlivoCallbackAudioHolder,
  createPlivoCallbackRouter,
  plivoCallbackRouter,
  primePlivoCallbackAudio,
  type PlivoCallbackAudioHolder,
} from '../integrations/plivo-callback/router.js';
import {
  CALLBACK_AUDIO_REFRESH_MS,
  CALLBACK_AUDIO_PROBE_INTERVAL_MS,
  createCallbackAudio,
} from '../integrations/plivo-callback/audio.js';
import type { PlivoCallbackStore } from '../integrations/plivo-callback/stores.js';
import { loadPlivoCallbackConfig } from '../integrations/plivo-callback/config.js';

const MOUNT = '/api/integrations/plivo-callback';
const BASE = 'https://api.example.test/api/integrations/plivo-callback';
const KEY = ['Kq', 'w'.repeat(30), '_-', 'z'.repeat(11)].join('');
const AUDIO = 'https://web.example.test/phone-callback';
const AUDIO_2 = 'https://web.example.test/phone-callback-v2';
const CALL_UUID = ['aaaaaaaa', 'bbbb', '4ccc', '8ddd', 'eeeeeeeeeeee'].join('-');
const FROM_DIGITS = ['91', '9', '000000001'].join('');
const TO_DIGITS = ['91', '80', '65530762'].join(''); // our own line 1
const MIN = 60 * 1000;
const T0 = new Date('2026-12-26T06:00:00.000Z').getTime();

const ON_ENV: NodeJS.ProcessEnv = {
  PLIVO_CALLBACK_ENABLED: 'on',
  PLIVO_CALLBACK_URL_KEY: KEY,
  PLIVO_CALLBACK_BASE_URL: BASE,
  PLIVO_CALLBACK_AUDIO_BASE_URL: AUDIO,
};

const PLAY_OPEN = `<Play>${AUDIO}/cb-greet-open-v1.wav</Play>`;
const PLAY_BYE = `<Play>${AUDIO}/cb-goodbye-v1.wav</Play>`;
const SPEAK_OPEN = '<Speak voice="WOMAN" language="en-US">Hello! This is Christy';

/** A stub fetch for the HEAD probes: healthy (audio/wav), broken (text/html) or hanging. */
function stubFetch() {
  let mode: 'ok' | 'html' | 'hang' = 'ok';
  const fn = vi.fn((_url: unknown, _init?: RequestInit) => {
    if (mode === 'hang') return new Promise<Response>(() => {});
    const type = mode === 'ok' ? 'audio/wav' : 'text/html; charset=utf-8';
    return Promise.resolve(new Response(null, { status: 200, headers: { 'content-type': type } }));
  });
  return {
    fetchImpl: fn as unknown as typeof fetch,
    fn,
    set(m: 'ok' | 'html' | 'hang') { mode = m; },
  };
}

function holderWith(fetchImpl: typeof fetch): PlivoCallbackAudioHolder {
  return createPlivoCallbackAudioHolder((baseUrl) => createCallbackAudio({ baseUrl, fetchImpl }));
}

function fakeStore(): PlivoCallbackStore {
  return {
    answer: vi.fn(async () => ({ greeting: 'open' as const, replay: false })),
    digits: vi.fn(async () => ({ say: 'press1' as const, outcome: 'unmatched' })),
    hangup: vi.fn(async () => {}),
  };
}

function appWith(router: express.Router) {
  const app = express();
  app.use(MOUNT, router);
  app.use((_req, res) => res.status(401).json({ error: 'unauthenticated' }));
  return app;
}

function answer(app: express.Express) {
  return request(app).post(`${MOUNT}/${KEY}/answer`).type('form')
    .send({ CallUUID: CALL_UUID, From: FROM_DIGITS, To: TO_DIGITS });
}
/** No CallUUID: the route answers the goodbye XML without touching the store. */
function goodbye(app: express.Express) {
  return request(app).post(`${MOUNT}/${KEY}/answer`).type('form').send({});
}

/** Let the probe round's promises settle (setImmediate is real here). */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await new Promise((r) => setImmediate(r));
}

function fakeClockAndInterval(): void {
  vi.useFakeTimers({ now: T0, toFake: ['setInterval', 'clearInterval', 'Date'] });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('O3 the refresh interval', () => {
  it('exports a 4-minute refresh, inside the unchanged 10-minute trust window', () => {
    expect(CALLBACK_AUDIO_REFRESH_MS).toBe(4 * MIN);
    expect(CALLBACK_AUDIO_PROBE_INTERVAL_MS).toBe(10 * MIN);
  });

  it('primed: two /answer calls 30 minutes apart both play the greeting, and the goodbye plays too', async () => {
    fakeClockAndInterval();
    const f = stubFetch();
    const holder = holderWith(f.fetchImpl);
    const app = appWith(createPlivoCallbackRouter({ config: undefined, store: fakeStore(), audioHolder: holder }));
    vi.stubEnv('PLIVO_CALLBACK_ENABLED', 'on');
    vi.stubEnv('PLIVO_CALLBACK_URL_KEY', KEY);
    vi.stubEnv('PLIVO_CALLBACK_BASE_URL', BASE);
    vi.stubEnv('PLIVO_CALLBACK_AUDIO_BASE_URL', AUDIO);
    primePlivoCallbackAudio(ON_ENV, holder);
    await flush();
    expect(f.fn).toHaveBeenCalledTimes(6); // one round at start-up

    const first = await answer(app);
    expect(first.status).toBe(200);
    expect(first.text).toContain(PLAY_OPEN);
    expect(first.text).not.toContain('<Speak');

    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(f.fn).toHaveBeenCalledTimes(6 + 7 * 6); // refreshed at 4, 8, ... 28 minutes

    const second = await answer(app);
    expect(second.text).toContain(PLAY_OPEN);
    expect(second.text).not.toContain('<Speak');
    const bye = await goodbye(app);
    expect(bye.text).toBe(`<Response>${PLAY_BYE}<Hangup/></Response>`);
  });

  it('not primed: the first /answer speaks, 5 s later it plays, and 30 minutes later it still plays', async () => {
    fakeClockAndInterval();
    const f = stubFetch();
    const holder = holderWith(f.fetchImpl);
    vi.stubEnv('PLIVO_CALLBACK_ENABLED', 'on');
    vi.stubEnv('PLIVO_CALLBACK_URL_KEY', KEY);
    vi.stubEnv('PLIVO_CALLBACK_BASE_URL', BASE);
    vi.stubEnv('PLIVO_CALLBACK_AUDIO_BASE_URL', AUDIO);
    const app = appWith(createPlivoCallbackRouter({ store: fakeStore(), audioHolder: holder }));

    const first = await answer(app);
    expect(first.text).toContain(SPEAK_OPEN);
    expect(first.text).not.toContain('<Play>');
    await flush();
    await vi.advanceTimersByTimeAsync(5000);
    const soon = await answer(app);
    expect(soon.text).toContain(PLAY_OPEN);

    await vi.advanceTimersByTimeAsync(30 * MIN);
    const later = await answer(app);
    expect(later.text).toContain(PLAY_OPEN);
    expect(later.text).not.toContain('<Speak');
  });

  it('a failed refresh round speaks at once; the next healthy round plays again', async () => {
    fakeClockAndInterval();
    const f = stubFetch();
    const holder = holderWith(f.fetchImpl);
    const app = appWith(createPlivoCallbackRouter({
      config: loadPlivoCallbackConfig(ON_ENV),
      store: fakeStore(),
      audioHolder: holder,
    }));
    primePlivoCallbackAudio(ON_ENV, holder);
    await flush();
    expect((await answer(app)).text).toContain(PLAY_OPEN);

    f.set('html'); // the clip vanished: the host answers its SPA page
    await vi.advanceTimersByTimeAsync(CALLBACK_AUDIO_REFRESH_MS);
    const broken = await answer(app);
    expect(broken.text).toContain(SPEAK_OPEN);
    expect(broken.text).not.toContain('<Play>');

    f.set('ok');
    await vi.advanceTimersByTimeAsync(CALLBACK_AUDIO_REFRESH_MS);
    expect((await answer(app)).text).toContain(PLAY_OPEN);
  });

  it('a tick while a round is still in flight starts nothing new', async () => {
    fakeClockAndInterval();
    const f = stubFetch();
    f.set('hang');
    const audio = createCallbackAudio({ baseUrl: AUDIO, fetchImpl: f.fetchImpl });
    audio.prime();
    expect(f.fn).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(3 * CALLBACK_AUDIO_REFRESH_MS);
    expect(f.fn).toHaveBeenCalledTimes(6);
    expect(audio.usable('goodbye')).toBe(false);
    audio.stop();
  });

  it('prime is idempotent: one round and one timer however often it is called', async () => {
    fakeClockAndInterval();
    const f = stubFetch();
    const audio = createCallbackAudio({ baseUrl: AUDIO, fetchImpl: f.fetchImpl });
    audio.prime();
    audio.prime();
    audio.usable('press1');
    audio.prime();
    expect(f.fn).toHaveBeenCalledTimes(6);
    expect(vi.getTimerCount()).toBe(1);
    audio.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a tick never throws, even when fetch throws synchronously', async () => {
    fakeClockAndInterval();
    const throwing = vi.fn(() => { throw new Error('boom'); }) as unknown as typeof fetch;
    const audio = createCallbackAudio({ baseUrl: AUDIO, fetchImpl: throwing });
    expect(() => audio.prime()).not.toThrow();
    await vi.advanceTimersByTimeAsync(3 * CALLBACK_AUDIO_REFRESH_MS); // a throw would reject here
    expect(throwing).toHaveBeenCalledTimes(4 * 6); // the prime round and three ticks, each caught
    expect(audio.usable('goodbye')).toBe(false);
    audio.stop();
  });

  it('stopped: no more refresh, and a success older than 10 minutes is not played', async () => {
    fakeClockAndInterval();
    const f = stubFetch();
    const audio = createCallbackAudio({ baseUrl: AUDIO, fetchImpl: f.fetchImpl });
    audio.prime();
    await flush();
    expect(audio.usable('confirm9')).toBe(true);
    audio.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(CALLBACK_AUDIO_PROBE_INTERVAL_MS + 1);
    expect(f.fn).toHaveBeenCalledTimes(6); // nothing refreshed after stop
    expect(audio.usable('confirm9')).toBe(false);
    expect(vi.getTimerCount()).toBe(0); // usable() after stop does not re-arm
  });

  it('the interval is unref\'d: it never keeps the process alive', async () => {
    const handles: Array<ReturnType<typeof setInterval>> = [];
    const real = globalThis.setInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
      const h = real(fn, ms);
      handles.push(h);
      return h;
    }) as typeof setInterval);
    const f = stubFetch();
    const audio = createCallbackAudio({ baseUrl: AUDIO, fetchImpl: f.fetchImpl });
    audio.prime();
    try {
      expect(handles).toHaveLength(1);
      expect((handles[0] as unknown as { hasRef(): boolean }).hasRef()).toBe(false);
    } finally {
      audio.stop();
    }
    await flush();
  });
});

describe('O3 off state and the empty audio base URL', () => {
  it('switch unset, switch not exactly "on", or an empty env: zero fetches, zero timers', async () => {
    fakeClockAndInterval();
    const f = stubFetch();
    vi.stubGlobal('fetch', f.fetchImpl);
    const offs: NodeJS.ProcessEnv[] = [
      {},
      { ...ON_ENV, PLIVO_CALLBACK_ENABLED: undefined },
      { ...ON_ENV, PLIVO_CALLBACK_ENABLED: 'true' },
      { ...ON_ENV, PLIVO_CALLBACK_URL_KEY: 'short' },
    ];
    for (const env of offs) {
      const holder = holderWith(f.fetchImpl);
      expect(() => primePlivoCallbackAudio(env, holder)).not.toThrow();
      expect(() => primePlivoCallbackAudio(env)).not.toThrow(); // the default holder too
    }
    await flush();
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(f.fn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('active but the audio base URL empty or invalid: zero fetches, zero timers, Speak', async () => {
    fakeClockAndInterval();
    const f = stubFetch();
    vi.stubGlobal('fetch', f.fetchImpl);
    for (const audioBase of [undefined, '', 'http://web.example.test/phone-callback']) {
      const holder = holderWith(f.fetchImpl);
      primePlivoCallbackAudio({ ...ON_ENV, PLIVO_CALLBACK_AUDIO_BASE_URL: audioBase }, holder);
      expect(holder.get('').usable('greet_open')).toBe(false);
    }
    await flush();
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(f.fn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the off state prime never logs', async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const out = vi.spyOn(process.stdout, 'write');
    primePlivoCallbackAudio({});
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect(out.mock.calls.filter((c) => String(c[0]).startsWith('{"timestamp"'))).toHaveLength(0);
  });

  it('a holder whose probe factory throws: prime still never throws', () => {
    const holder = createPlivoCallbackAudioHolder(() => { throw new Error('boom'); });
    expect(() => primePlivoCallbackAudio(ON_ENV, holder)).not.toThrow();
  });
});

describe('O3 exactly one live timer', () => {
  it('changing the audio base URL stops the old probe: one live timer, and the new URL is probed', async () => {
    fakeClockAndInterval();
    const f = stubFetch();
    const holder = holderWith(f.fetchImpl);
    vi.stubEnv('PLIVO_CALLBACK_ENABLED', 'on');
    vi.stubEnv('PLIVO_CALLBACK_URL_KEY', KEY);
    vi.stubEnv('PLIVO_CALLBACK_BASE_URL', BASE);
    vi.stubEnv('PLIVO_CALLBACK_AUDIO_BASE_URL', AUDIO);
    const app = appWith(createPlivoCallbackRouter({ store: fakeStore(), audioHolder: holder }));
    primePlivoCallbackAudio(process.env, holder);
    await flush();
    expect(vi.getTimerCount()).toBe(1);
    expect((await answer(app)).text).toContain(PLAY_OPEN);

    vi.stubEnv('PLIVO_CALLBACK_AUDIO_BASE_URL', AUDIO_2);
    const switched = await answer(app);
    expect(switched.text).toContain(SPEAK_OPEN); // the new host is not proven yet
    expect(vi.getTimerCount()).toBe(1);
    await flush();
    expect((await answer(app)).text).toContain(`<Play>${AUDIO_2}/cb-greet-open-v1.wav</Play>`);
    expect(vi.getTimerCount()).toBe(1);

    const before = f.fn.mock.calls.length;
    await vi.advanceTimersByTimeAsync(CALLBACK_AUDIO_REFRESH_MS);
    const refreshed = f.fn.mock.calls.slice(before).map((c) => String(c[0]));
    expect(refreshed).toHaveLength(6); // one round, not two
    expect(refreshed.every((u) => u.startsWith(`${AUDIO_2}/`))).toBe(true);
    holder.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('holder.get on the same URL returns the same probe; a new URL stops the old one first', () => {
    fakeClockAndInterval();
    const f = stubFetch();
    const holder = holderWith(f.fetchImpl);
    const a = holder.get(AUDIO);
    expect(holder.get(AUDIO)).toBe(a);
    a.prime();
    expect(vi.getTimerCount()).toBe(1);
    const b = holder.get(AUDIO_2);
    expect(b).not.toBe(a);
    expect(vi.getTimerCount()).toBe(0);
    b.prime();
    a.prime(); // a stopped probe never re-arms
    expect(vi.getTimerCount()).toBe(1);
    holder.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('O3 the default router plays from the probe primed at start-up', () => {
  it('primePlivoCallbackAudio() then the mounted default router: the very first goodbye is <Play>', async () => {
    fakeClockAndInterval();
    const f = stubFetch();
    vi.stubGlobal('fetch', f.fetchImpl);
    for (const [k, v] of Object.entries(ON_ENV)) vi.stubEnv(k, v as string);
    vi.spyOn(console, 'warn').mockImplementation(() => {}); // the bad-params line of the goodbye path
    primePlivoCallbackAudio();
    expect(f.fn).toHaveBeenCalledTimes(6);
    await flush();
    const res = await goodbye(appWith(plivoCallbackRouter));
    expect(res.status).toBe(200);
    expect(res.text).toBe(`<Response>${PLAY_BYE}<Hangup/></Response>`);
    expect(f.fn).toHaveBeenCalledTimes(6); // the router used the primed probe, no second round
    expect(vi.getTimerCount()).toBe(1);
  });
});
