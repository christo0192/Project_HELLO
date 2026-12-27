/**
 * plivo-callback/audio.ts — the six recorded clips of the call-back line and
 * the probe that decides whether a clip may be played.
 *
 * The clips are WAV files (PCM 16-bit, mono, 16 kHz) in Christy's production
 * phone voice, served by the web host at `<audio base>/<file>`. A clip is
 * USABLE only when the audio base URL is set AND the most recent background
 * `HEAD` probe of that clip, made within the last 10 minutes, answered status
 * 200 with a `content-type` starting `audio/`. Until then the XML falls back
 * to `<Speak>` with the same words (§5.5 of the design).
 *
 * ── WHY THE CONTENT-TYPE TEST IS MANDATORY ────────────────────────────
 * The web host answers an unknown path with `200 text/html` (its single-page
 * app fallback). A status-only probe would pass for a missing clip and Plivo
 * would be handed an HTML page to play.
 *
 * ── A REQUEST NEVER WAITS FOR A PROBE ─────────────────────────────────
 * `usable()` is synchronous: it returns at once with what the most recent
 * finished probe of that clip said. Probe rounds (one `HEAD` per clip) run in
 * the background and nothing awaits them.
 *
 * ── THE PROBE REFRESHES ITSELF (amendment O3) ─────────────────────────
 * The first round starts at `prime()` (called once at server start) or at the
 * first `usable()`, whichever comes first. That also arms ONE `setInterval`
 * that starts a new round every `CALLBACK_AUDIO_REFRESH_MS` (4 minutes),
 * shorter than the 10-minute trust window, so a healthy host keeps every
 * call on Christy's recorded voice however far apart calls are. A tick while
 * a round is in flight does nothing; a tick never throws; the interval is
 * `unref`'d so it never keeps the process alive. A failed refresh makes the
 * clip unusable at once; the next healthy refresh brings it back. `stop()`
 * clears the interval for good (tests, and the router when it replaces the
 * object after the audio base URL changed, so two timers never run).
 * Should the timer ever not run, `usable()` itself still starts a round when
 * the last one is 10 or more minutes old.
 *
 * An empty base URL never probes, never fetches and never arms a timer.
 */

export type CallbackClipKey = 'greet_open' | 'greet_closed' | 'press1' | 'confirm9' | 'optout_done' | 'goodbye';

/** The script, word for word (design §5.5): clip file and its Speak fallback text. */
export const CALLBACK_CLIPS: Readonly<Record<CallbackClipKey, { readonly file: string; readonly text: string }>> = Object.freeze({
  greet_open: Object.freeze({
    file: 'cb-greet-open-v1.wav',
    text: 'Hello! This is Christy, from the hiring team at Interview Kickstart. You may have missed our call about a job opportunity. For a call back now, press 1. To stop calls from us, press 9.',
  }),
  greet_closed: Object.freeze({
    file: 'cb-greet-closed-v1.wav',
    text: 'Hello! This is Christy, from the hiring team at Interview Kickstart. Our calling hours are 9 AM to 9 PM, India time. To stop calls from us, press 9.',
  }),
  press1: Object.freeze({
    file: 'cb-press1-v1.wav',
    text: 'Thank you. If a call back is possible right now, you will get a call from us within a couple of minutes. Please keep your phone nearby.',
  }),
  confirm9: Object.freeze({
    file: 'cb-confirm9-v1.wav',
    text: 'You pressed 9. To confirm that you do not want any more calls from us, press 9 again. To cancel, press any other key.',
  }),
  optout_done: Object.freeze({
    file: 'cb-optout-done-v1.wav',
    text: 'Thank you. Your request is noted. You will not get any more calls from us on this number. Goodbye.',
  }),
  goodbye: Object.freeze({
    file: 'cb-goodbye-v1.wav',
    text: 'Thank you for calling. Goodbye.',
  }),
});

/**
 * The two clips an unknown caller hears once PHONE_INBOUND_UNKNOWN_CLIPS is on. They are probed only then,
 * and have no Speak fallback: a clip that is not usable means today's greeting.
 */
export type InboundClipKey = 'inbound_pickup' | 'inbound_unknown';
export const INBOUND_CLIPS: Readonly<Record<InboundClipKey, { readonly file: string; readonly text: string }>> = Object.freeze({
  inbound_pickup: Object.freeze({
    file: 'cb-inbound-pickup-v1.wav',
    text: "Hello? Who's this?",
  }),
  inbound_unknown: Object.freeze({
    file: 'cb-inbound-unknown-v1.wav',
    text: "Thanks for calling Interview Kickstart, this is Christy from the hiring team. I can't find this number in our records, so I can't help on this call. If we called you on a different number, please call back from that one. Thanks, and goodbye.",
  }),
});

/** The ringing while the bot is made ready (PHONE_INBOUND_EARLY_RING). Probed only then; not usable: no ringing. */
export const RING_CLIP = Object.freeze({ key: 'inbound_ring', file: 'cb-inbound-ring-v1.wav' } as const);
type AnyClipKey = CallbackClipKey | InboundClipKey | typeof RING_CLIP.key;

/**
 * What the XML builder needs. `prime` and `stop` are optional here so a test
 * double of `{ usable }` stays a valid `CallbackAudio`; the object made by
 * `createCallbackAudio` always has both (`RefreshingCallbackAudio`).
 */
export interface CallbackAudio {
  usable(key: AnyClipKey): boolean;
  /** Start the first round now and arm the refresh interval (idempotent). */
  prime?(): void;
  /** Clear the refresh interval for good. */
  stop?(): void;
}

/** The probe made by `createCallbackAudio`: prime and stop always present. */
export interface RefreshingCallbackAudio extends CallbackAudio {
  prime(): void;
  stop(): void;
}

/** A probe result is trusted this long, and a new round starts at most this often. */
export const CALLBACK_AUDIO_PROBE_INTERVAL_MS = 10 * 60 * 1000;
/** A new probe round starts this often once primed (shorter than the trust window). */
export const CALLBACK_AUDIO_REFRESH_MS = 4 * 60 * 1000;
/** Each HEAD probe gives up after this long. */
export const CALLBACK_AUDIO_PROBE_TIMEOUT_MS = 2000;

export function createCallbackAudio(opts: { baseUrl: string; fetchImpl?: typeof fetch;
  clock?: () => number; inboundClips?: boolean; ringClip?: boolean }): RefreshingCallbackAudio {
  const baseUrl = typeof opts.baseUrl === 'string' ? opts.baseUrl : '';
  if (baseUrl === '') {
    // Speak only: no probe, no fetch, no timer, ever.
    return { usable: () => false, prime: () => undefined, stop: () => undefined };
  }
  const clock = opts.clock ?? (() => Date.now());
  // Resolved at probe time, not at creation, so a test can install a global fake.
  const fetchFn = (): typeof fetch => opts.fetchImpl ?? fetch;

  const files: Array<readonly [AnyClipKey, string]> = Object
    .entries({ ...CALLBACK_CLIPS, ...(opts.inboundClips === true ? INBOUND_CLIPS : {}) })
    .map(([key, clip]) => [key as AnyClipKey, clip.file]);
  if (opts.ringClip === true) files.push([RING_CLIP.key, RING_CLIP.file]);

  /** When the most recent probe of each clip succeeded; null = failed or never. */
  const okAt = new Map<AnyClipKey, number | null>();
  let lastRoundAt: number | null = null;
  let inFlight = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  async function probe(key: AnyClipKey, file: string): Promise<void> {
    let ok = false;
    try {
      const res = await fetchFn()(`${baseUrl}/${file}`, {
        method: 'HEAD',
        signal: AbortSignal.timeout(CALLBACK_AUDIO_PROBE_TIMEOUT_MS),
      });
      const type = res.headers.get('content-type') ?? '';
      ok = res.status === 200 && type.toLowerCase().startsWith('audio/');
    } catch {
      ok = false; // network error, timeout or abort: not usable
    }
    okAt.set(key, ok ? clock() : null);
  }

  /** Start one round unless one is in flight. Never throws. */
  function startRound(): void {
    if (inFlight) return;
    try {
      lastRoundAt = clock();
      inFlight = true;
      // Never awaited by a request; every probe swallows its own failure.
      void Promise.all(files.map(([key, file]) => probe(key, file))).finally(() => {
        inFlight = false;
      });
    } catch {
      inFlight = false;
    }
  }

  /** Arm the one refresh interval (unless already armed or stopped). Never throws. */
  function arm(): void {
    if (timer !== null || stopped) return;
    try {
      timer = setInterval(startRound, CALLBACK_AUDIO_REFRESH_MS);
      (timer as { unref?: () => void }).unref?.();
    } catch {
      timer = null;
    }
  }

  return {
    usable(key: AnyClipKey): boolean {
      const now = clock();
      if (lastRoundAt === null || now - lastRoundAt >= CALLBACK_AUDIO_PROBE_INTERVAL_MS) startRound();
      arm();
      const at = okAt.get(key);
      return typeof at === 'number' && now - at <= CALLBACK_AUDIO_PROBE_INTERVAL_MS;
    },
    prime(): void {
      if (lastRoundAt === null) startRound();
      arm();
    },
    stop(): void {
      stopped = true;
      if (timer !== null) {
        try {
          clearInterval(timer);
        } catch {
          // nothing to do: the handle is gone either way
        }
        timer = null;
      }
    },
  };
}
