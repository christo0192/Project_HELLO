/**
 * How Lexy's voice ARRIVED at the Meet bridge page (owner 2026-12-07: "Audio numbers: may I add
 * measurements of broken or late audio to the health report? yes do this"). On a real call her
 * voice crackled in the meeting and nothing said where: the generated speech, the LiveKit link to
 * the page, Recall's capture of the page, or Meet. These numbers are the page's side of that.
 *
 * What is measured (read-only, nothing here can change what the meeting hears):
 *   - the WebRTC receiver statistics of the interviewer's audio track, through livekit-client's
 *     public `RemoteTrack.getRTCStatsReport()` (the receiver's own `getStats()`): packets received
 *     and lost, jitter, concealment (samples the browser invented to cover gaps, minus the silent
 *     ones), concealment events, and the jitter buffer delay. One `getStats` every 2 s while live.
 *     (`RemoteAudioTrack.getReceiverStats()` is public too, but in livekit-client 2.21 it leaves out
 *     the packet counts, `totalSamplesReceived` and the jitter buffer fields, so it is not used.)
 *   - the browser's playout glitches when the same report carries a `media-playout` entry
 *     (`synthesizedSamplesDuration` over `totalSamplesDuration`, and `synthesizedSamplesEvents`):
 *     feature-detected, null when absent. No AudioContext is created for it: the only Web Audio
 *     in the page is the glow tile's read-only meter (r1-meet-levels.ts), which is not connected to
 *     the speakers, so its `playbackStats` would not describe what the meeting hears.
 *   - main-thread long tasks (over 50 ms) from a `PerformanceObserver` of `longtask`, when the
 *     browser supports it: a blocked main thread is a classic cause of broken audio in a page.
 *
 * The rules are pure functions here (with tests): totals that survive a new track or a reset
 * receiver, the loss and concealment percentages, and the WORST 10-second window of concealment
 * with when it began (seconds since live), so "crackle at the start" can be told from "crackle
 * throughout". The sampler at the end of the file is the thin, impure part the page wires in: it
 * never throws, never touches the audio element, the room or the tile, and stops at the end.
 *
 * What leaves the page (the report's optional `audio` section, r1-meet-tile-report.ts): bounded
 * integers only, percentages as integers times 100. No stats id, no device label, no content.
 */

/** How often the sampler reads the receiver while live. */
export const R1_MEET_AUDIO_SAMPLE_MS = 2_000;
/** The window the worst concealment is measured over. */
export const R1_MEET_AUDIO_WINDOW_MS = 10_000;

/** Bounds of the report's `audio` section (the API schema and the 0161 CHECKs say the same). */
export const R1_MEET_AUDIO_BOUNDS = Object.freeze({
  samples: 100_000,
  packets: 10_000_000,
  x100: 10_000,
  ms: 10_000,
  events: 1_000_000,
  seconds: 86_400,
  longTaskMs: 86_400_000,
});

/** One look at the receiver: the numbers of its `inbound-rtp` entry (and `media-playout`, if any). */
export interface R1MeetAudioReading {
  /** The stats entry's id: compared to tell a new receiver, never sent. */
  streamId: string;
  packetsReceived: number;
  packetsLost: number;
  /** Seconds (as the browser reports it), or null when absent. */
  jitterS: number | null;
  /** Concealed samples that were not silence (concealedSamples minus silentConcealedSamples). */
  concealed: number;
  concealmentEvents: number;
  samplesReceived: number;
  jitterBufferDelayS: number;
  jitterBufferEmitted: number;
  playout: R1MeetPlayoutReading | null;
}

export interface R1MeetPlayoutReading {
  /** The entry's id: compared only, never sent. */
  id: string;
  synthesizedS: number;
  synthesizedEvents: number;
  totalS: number;
}

type StatsEntry = Readonly<Record<string, unknown>>;

const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;
const count = (value: unknown): number => Math.max(0, num(value) ?? 0);

/**
 * The interviewer's audio from one `getStats` answer (its entries), or null when it holds no
 * inbound audio entry with a packet count. Pure; missing counters read as 0, a missing jitter as null.
 */
export function readR1MeetAudioReading(entries: readonly unknown[]): R1MeetAudioReading | null {
  const objects = entries.filter((entry): entry is StatsEntry => typeof entry === 'object' && entry !== null);
  const inbound = objects.find((entry) =>
    entry.type === 'inbound-rtp' && (entry.kind === 'audio' || entry.mediaType === 'audio'));
  if (!inbound || num(inbound.packetsReceived) === null) return null;
  const playouts = objects.filter((entry) => entry.type === 'media-playout');
  // The one the inbound entry points at (by its id, in one of the inbound entry's fields), else the
  // page's only one.
  const pointed = new Set(Object.values(inbound).filter((value) => typeof value === 'string'));
  const playoutEntry = playouts.find((entry) => pointed.has(entry.id as string)) ?? playouts[0] ?? null;
  let playout: R1MeetPlayoutReading | null = null;
  if (playoutEntry) {
    const synthesizedS = num(playoutEntry.synthesizedSamplesDuration);
    const synthesizedEvents = num(playoutEntry.synthesizedSamplesEvents);
    const totalS = num(playoutEntry.totalSamplesDuration);
    if (synthesizedS !== null && synthesizedEvents !== null && totalS !== null) {
      playout = {
        id: typeof playoutEntry.id === 'string' ? playoutEntry.id : '',
        synthesizedS: Math.max(0, synthesizedS),
        synthesizedEvents: Math.max(0, synthesizedEvents),
        totalS: Math.max(0, totalS),
      };
    }
  }
  const jitter = num(inbound.jitter);
  return {
    streamId: typeof inbound.id === 'string' ? inbound.id : '',
    packetsReceived: count(inbound.packetsReceived),
    // May go DOWN on a real receiver (a late packet un-loses one): never below zero here.
    packetsLost: count(inbound.packetsLost),
    jitterS: jitter === null ? null : Math.max(0, jitter),
    concealed: Math.max(0, count(inbound.concealedSamples) - count(inbound.silentConcealedSamples)),
    concealmentEvents: count(inbound.concealmentEvents),
    samplesReceived: count(inbound.totalSamplesReceived),
    jitterBufferDelayS: count(inbound.jitterBufferDelay),
    jitterBufferEmitted: count(inbound.jitterBufferEmittedCount),
    playout,
  };
}

/** The cumulative counters, as one receiver reports them since it started. */
interface Totals {
  packetsReceived: number;
  packetsLost: number;
  concealed: number;
  concealmentEvents: number;
  samplesReceived: number;
  jitterBufferDelayS: number;
  jitterBufferEmitted: number;
}

const ZERO: Readonly<Totals> = Object.freeze({
  packetsReceived: 0,
  packetsLost: 0,
  concealed: 0,
  concealmentEvents: 0,
  samplesReceived: 0,
  jitterBufferDelayS: 0,
  jitterBufferEmitted: 0,
});

const addTotals = (a: Totals, b: Totals): Totals => ({
  packetsReceived: a.packetsReceived + b.packetsReceived,
  packetsLost: a.packetsLost + b.packetsLost,
  concealed: a.concealed + b.concealed,
  concealmentEvents: a.concealmentEvents + b.concealmentEvents,
  samplesReceived: a.samplesReceived + b.samplesReceived,
  jitterBufferDelayS: a.jitterBufferDelayS + b.jitterBufferDelayS,
  jitterBufferEmitted: a.jitterBufferEmitted + b.jitterBufferEmitted,
});

const totalsOf = (reading: R1MeetAudioReading): Totals => ({
  packetsReceived: reading.packetsReceived,
  packetsLost: reading.packetsLost,
  concealed: reading.concealed,
  concealmentEvents: reading.concealmentEvents,
  samplesReceived: reading.samplesReceived,
  jitterBufferDelayS: reading.jitterBufferDelayS,
  jitterBufferEmitted: reading.jitterBufferEmitted,
});

/** Concealment between two readings, for the worst-window rule. */
interface WindowPart {
  from: number;
  to: number;
  concealed: number;
  received: number;
}

interface PlayoutTotals {
  synthesizedS: number;
  synthesizedEvents: number;
  totalS: number;
}

/** Everything the page has learned about her audio this page load. */
export interface R1MeetAudioHealth {
  /** Readings taken (each one `getStats` that held her inbound audio). */
  samples: number;
  /** Totals of receivers that are gone (a new track, or a receiver that reset). */
  carried: Totals;
  /** The current receiver: who it is (compared only) and its latest counters. */
  source: unknown;
  streamId: string | null;
  current: Totals;
  /** carried + current at the previous reading, and when that was. */
  lastTotals: Totals | null;
  lastAt: number | null;
  jitterMsLast: number | null;
  jitterMsMax: number | null;
  /** The parts that make up the latest window (at most about 10 s of them). */
  window: WindowPart[];
  worstX100: number | null;
  worstFrom: number | null;
  /** Playout glitches: the same carry rule, keyed by the media-playout entry's id. */
  playoutCarried: PlayoutTotals | null;
  playoutKey: string | null;
  playoutCurrent: PlayoutTotals | null;
}

export const R1_MEET_AUDIO_HEALTH_START: Readonly<R1MeetAudioHealth> = Object.freeze({
  samples: 0,
  carried: ZERO,
  source: null,
  streamId: null,
  current: ZERO,
  lastTotals: null,
  lastAt: null,
  jitterMsLast: null,
  jitterMsMax: null,
  window: [],
  worstX100: null,
  worstFrom: null,
  playoutCarried: null,
  playoutKey: null,
  playoutCurrent: null,
});

/** `part / whole` as a percentage times 100, rounded and capped at 100 %; 0 when `whole` is 0. */
export function r1MeetAudioX100(part: number, whole: number): number {
  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0 || part <= 0) return 0;
  return Math.min(R1_MEET_AUDIO_BOUNDS.x100, Math.round((part / whole) * 10_000));
}

/**
 * Take one reading of `source` (the receiver's identity: a new one starts a new receiver) at `now`
 * (ms). Counters are cumulative per receiver: a new source, a new stats id, or a packet or sample
 * count that went backwards means a new receiver, whose counters are added on top of what the old
 * one had reached. Pure.
 */
export function stepR1MeetAudioHealth(
  state: Readonly<R1MeetAudioHealth>,
  source: unknown,
  reading: R1MeetAudioReading,
  now: number,
): R1MeetAudioHealth {
  if (!Number.isFinite(now)) return { ...state };
  const sameReceiver = state.samples > 0
    && state.source === source
    && state.streamId === reading.streamId
    && reading.packetsReceived >= state.current.packetsReceived
    && reading.samplesReceived >= state.current.samplesReceived;
  const carried = sameReceiver ? state.carried : addTotals(state.carried, state.current);
  const current = totalsOf(reading);
  const totals = addTotals(carried, current);

  // The window: the concealment since the previous reading (the first reading only sets the start).
  let window = state.window;
  let worstX100 = state.worstX100;
  let worstFrom = state.worstFrom;
  if (state.lastTotals !== null && state.lastAt !== null && now > state.lastAt) {
    window = [...window, {
      from: state.lastAt,
      to: now,
      concealed: Math.max(0, totals.concealed - state.lastTotals.concealed),
      received: Math.max(0, totals.samplesReceived - state.lastTotals.samplesReceived),
    }];
    // Keep the shortest tail that still spans the window.
    while (window.length > 1 && now - window[1]!.from >= R1_MEET_AUDIO_WINDOW_MS) window = window.slice(1);
    const span = now - window[0]!.from;
    const concealed = window.reduce((sum, part) => sum + part.concealed, 0);
    const received = window.reduce((sum, part) => sum + part.received, 0);
    if (span >= R1_MEET_AUDIO_WINDOW_MS && received > 0) {
      const x100 = r1MeetAudioX100(concealed, received);
      // Strictly worse only: of two equal windows the earlier one is kept.
      if (worstX100 === null || x100 > worstX100) {
        worstX100 = x100;
        worstFrom = window[0]!.from;
      }
    }
  }

  const jitterMsLast = reading.jitterS === null ? state.jitterMsLast : reading.jitterS * 1000;
  const jitterMsMax = jitterMsLast === null
    ? state.jitterMsMax
    : Math.max(state.jitterMsMax ?? 0, jitterMsLast);

  // Playout: the page has one output, so its entry outlives a track; a new id or a total that went
  // backwards starts a new count on top of the old one.
  let playoutCarried = state.playoutCarried;
  let playoutKey = state.playoutKey;
  let playoutCurrent = state.playoutCurrent;
  if (reading.playout) {
    const next = { synthesizedS: reading.playout.synthesizedS, synthesizedEvents: reading.playout.synthesizedEvents, totalS: reading.playout.totalS };
    const continues = playoutCurrent !== null && playoutKey === reading.playout.id && next.totalS >= playoutCurrent.totalS;
    if (!continues && playoutCurrent !== null) {
      playoutCarried = {
        synthesizedS: (playoutCarried?.synthesizedS ?? 0) + playoutCurrent.synthesizedS,
        synthesizedEvents: (playoutCarried?.synthesizedEvents ?? 0) + playoutCurrent.synthesizedEvents,
        totalS: (playoutCarried?.totalS ?? 0) + playoutCurrent.totalS,
      };
    }
    playoutKey = reading.playout.id;
    playoutCurrent = next;
  }

  return {
    samples: state.samples + 1,
    carried,
    source,
    streamId: reading.streamId,
    current,
    lastTotals: totals,
    lastAt: now,
    jitterMsLast,
    jitterMsMax,
    window,
    worstX100,
    worstFrom,
    playoutCarried,
    playoutKey,
    playoutCurrent,
  };
}

/** Long tasks seen on the main thread while live (null fields when the browser has no `longtask`). */
export interface R1MeetLongTasks {
  count: number;
  totalMs: number;
}

/** The report's optional `audio` section: bounded integers only. */
export interface R1MeetTileAudio {
  /** Readings taken (0: live, but her audio could not be read). */
  samples: number;
  packets_received: number;
  packets_lost: number;
  /** Lost over (received + lost), percent times 100. */
  loss_x100: number;
  /** Jitter at the latest reading and the highest seen, ms (0 when never reported). */
  jitter_ms: number;
  jitter_ms_max: number;
  /** Concealed (not silent) over received samples for the whole call, percent times 100. */
  conceal_x100: number;
  conceal_events: number;
  /** The worst 10-second window's concealment, and when it began (s since live); null before one. */
  worst_x100: number | null;
  worst_at_live_s: number | null;
  /** Average jitter buffer delay, ms; null before any sample was played out. */
  jb_ms: number | null;
  /** Playout glitches (`media-playout`): synthesized over played duration and its events; null when absent. */
  playout_synth_x100: number | null;
  playout_synth_events: number | null;
  /** Main-thread long tasks while live: how many and their total ms; null without `longtask`. */
  long_tasks: number | null;
  long_task_ms: number | null;
}

/** The keys of `audio`, in the order the API documents them. */
export const R1_MEET_TILE_AUDIO_KEYS: readonly (keyof R1MeetTileAudio)[] = Object.freeze([
  'samples',
  'packets_received',
  'packets_lost',
  'loss_x100',
  'jitter_ms',
  'jitter_ms_max',
  'conceal_x100',
  'conceal_events',
  'worst_x100',
  'worst_at_live_s',
  'jb_ms',
  'playout_synth_x100',
  'playout_synth_events',
  'long_tasks',
  'long_task_ms',
]);

const bounded = (value: number, max: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.min(max, Math.round(value))) : 0;

/**
 * The report section from what was measured, `liveAt` (ms) being when the interview went live.
 * Pure. Every number is a bounded integer; pairs are both null or both set.
 */
export function r1MeetTileAudioSection(
  state: Readonly<R1MeetAudioHealth>,
  liveAt: number,
  longTasks: R1MeetLongTasks | null,
): R1MeetTileAudio {
  const b = R1_MEET_AUDIO_BOUNDS;
  const totals = addTotals(state.carried, state.current);
  const playout = state.playoutCurrent === null
    ? null
    : {
      synthesizedS: (state.playoutCarried?.synthesizedS ?? 0) + state.playoutCurrent.synthesizedS,
      synthesizedEvents: (state.playoutCarried?.synthesizedEvents ?? 0) + state.playoutCurrent.synthesizedEvents,
      totalS: (state.playoutCarried?.totalS ?? 0) + state.playoutCurrent.totalS,
    };
  const worst = state.worstX100 !== null && state.worstFrom !== null && Number.isFinite(liveAt);
  return {
    samples: bounded(state.samples, b.samples),
    packets_received: bounded(totals.packetsReceived, b.packets),
    packets_lost: bounded(totals.packetsLost, b.packets),
    loss_x100: r1MeetAudioX100(totals.packetsLost, totals.packetsReceived + totals.packetsLost),
    jitter_ms: bounded(state.jitterMsLast ?? 0, b.ms),
    jitter_ms_max: bounded(state.jitterMsMax ?? 0, b.ms),
    conceal_x100: r1MeetAudioX100(totals.concealed, totals.samplesReceived),
    conceal_events: bounded(totals.concealmentEvents, b.events),
    worst_x100: worst ? bounded(state.worstX100!, b.x100) : null,
    worst_at_live_s: worst ? bounded(Math.floor((state.worstFrom! - liveAt) / 1000), b.seconds) : null,
    jb_ms: totals.jitterBufferEmitted > 0
      ? bounded((totals.jitterBufferDelayS / totals.jitterBufferEmitted) * 1000, b.ms)
      : null,
    playout_synth_x100: playout ? r1MeetAudioX100(playout.synthesizedS, playout.totalS) : null,
    playout_synth_events: playout ? bounded(playout.synthesizedEvents, b.events) : null,
    long_tasks: longTasks ? bounded(longTasks.count, b.events) : null,
    long_task_ms: longTasks ? bounded(longTasks.totalMs, b.longTaskMs) : null,
  };
}

/** Each key's ceiling, and whether it may be null. */
const AUDIO_SHAPE: Readonly<Record<keyof R1MeetTileAudio, readonly [number, boolean]>> = Object.freeze({
  samples: [R1_MEET_AUDIO_BOUNDS.samples, false],
  packets_received: [R1_MEET_AUDIO_BOUNDS.packets, false],
  packets_lost: [R1_MEET_AUDIO_BOUNDS.packets, false],
  loss_x100: [R1_MEET_AUDIO_BOUNDS.x100, false],
  jitter_ms: [R1_MEET_AUDIO_BOUNDS.ms, false],
  jitter_ms_max: [R1_MEET_AUDIO_BOUNDS.ms, false],
  conceal_x100: [R1_MEET_AUDIO_BOUNDS.x100, false],
  conceal_events: [R1_MEET_AUDIO_BOUNDS.events, false],
  worst_x100: [R1_MEET_AUDIO_BOUNDS.x100, true],
  worst_at_live_s: [R1_MEET_AUDIO_BOUNDS.seconds, true],
  jb_ms: [R1_MEET_AUDIO_BOUNDS.ms, true],
  playout_synth_x100: [R1_MEET_AUDIO_BOUNDS.x100, true],
  playout_synth_events: [R1_MEET_AUDIO_BOUNDS.events, true],
  long_tasks: [R1_MEET_AUDIO_BOUNDS.events, true],
  long_task_ms: [R1_MEET_AUDIO_BOUNDS.longTaskMs, true],
});

/** The pairs that are both null or both set (the API checks the same). */
export const R1_MEET_TILE_AUDIO_PAIRS: readonly (readonly [keyof R1MeetTileAudio, keyof R1MeetTileAudio])[] = Object.freeze([
  ['worst_x100', 'worst_at_live_s'],
  ['playout_synth_x100', 'playout_synth_events'],
  ['long_tasks', 'long_task_ms'],
] as const);

/**
 * `value` as a report section when it is exactly one (every key, bounded integers, pairs whole),
 * else null: then nothing of it is sent, rather than half of it. Pure.
 */
export function closeR1MeetTileAudio(value: unknown): R1MeetTileAudio | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const out: Record<string, number | null> = {};
  for (const key of R1_MEET_TILE_AUDIO_KEYS) {
    const [max, nullable] = AUDIO_SHAPE[key];
    const item = record[key];
    if (item === null && nullable) {
      out[key] = null;
    } else if (typeof item === 'number' && Number.isInteger(item) && item >= 0 && item <= max) {
      out[key] = item;
    } else {
      return null;
    }
  }
  for (const [a, b] of R1_MEET_TILE_AUDIO_PAIRS) if ((out[a] === null) !== (out[b] === null)) return null;
  return out as unknown as R1MeetTileAudio;
}

// ── The sampler (thin, impure) ─────────────────────────────────────────────────────────────────

/** What the page hands the sampler for her audio: a way to read its receiver's statistics. */
export interface R1MeetAudioStatsSource {
  read: () => Promise<{ forEach: (callback: (entry: unknown) => void) => void } | undefined>;
}

/** The browser surface the sampler uses (so tests can hand in fakes). */
export interface R1MeetAudioSamplerDeps {
  now: () => number;
  setInterval: (callback: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
  /** Start observing long tasks; answers a stop function, or null when the browser has none. */
  observeLongTasks: (onTask: (durationMs: number) => void) => (() => void) | null;
}

export interface R1MeetAudioSampler {
  /** Her audio's statistics source, or null when it is gone. */
  setSource: (source: R1MeetAudioStatsSource | null) => void;
  /** The interview is live: start sampling (once; a later call does nothing). */
  start: () => void;
  /** The interview ended (or the page is going): stop for good. */
  stop: () => void;
  /** The report section, or null before the interview was live. Never throws. */
  section: () => R1MeetTileAudio | null;
}

/** `PerformanceObserver` of `longtask`, when the browser has it. Never throws. */
export function observeR1MeetLongTasks(onTask: (durationMs: number) => void): (() => void) | null {
  try {
    if (typeof PerformanceObserver === 'undefined') return null;
    const types = (PerformanceObserver as unknown as { supportedEntryTypes?: readonly string[] }).supportedEntryTypes;
    if (!Array.isArray(types) || !types.includes('longtask')) return null;
    const observer = new PerformanceObserver((list) => {
      try {
        for (const entry of list.getEntries()) onTask(entry.duration);
      } catch {
        // A measurement is never worth anything that could reach the call.
      }
    });
    observer.observe({ type: 'longtask' });
    return () => {
      try {
        observer.disconnect();
      } catch {
        // Already gone.
      }
    };
  } catch {
    return null;
  }
}

/**
 * The sampler: every 2 s while live, one `getStats` of her receiver (never two at once), folded
 * into the pure state above. Every failure is swallowed; it never touches the audio element, the
 * room or the tile, and after `stop` it does nothing more.
 */
export function createR1MeetAudioSampler(deps: R1MeetAudioSamplerDeps): R1MeetAudioSampler {
  let state: R1MeetAudioHealth = { ...R1_MEET_AUDIO_HEALTH_START };
  let source: R1MeetAudioStatsSource | null = null;
  let liveAt: number | null = null;
  let stopped = false;
  let timer: unknown = null;
  let inFlight = false;
  let longTasks: R1MeetLongTasks | null = null;
  let stopLongTasks: (() => void) | null = null;

  const sample = (): void => {
    if (stopped || inFlight || source === null) return;
    const from = source;
    inFlight = true;
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(from.read()).then((report) => {
        if (stopped || !report || typeof report.forEach !== 'function') return;
        const entries: unknown[] = [];
        report.forEach((entry) => {
          entries.push(entry);
        });
        const reading = readR1MeetAudioReading(entries);
        if (reading) state = stepR1MeetAudioHealth(state, from, reading, deps.now());
      });
    } catch {
      pending = Promise.resolve();
    }
    void pending.catch(() => undefined).then(() => {
      inFlight = false;
    });
  };

  return {
    setSource(next) {
      source = next;
    },
    start() {
      if (stopped || liveAt !== null) return;
      try {
        liveAt = deps.now();
        timer = deps.setInterval(sample, R1_MEET_AUDIO_SAMPLE_MS);
        stopLongTasks = deps.observeLongTasks((durationMs) => {
          if (stopped || longTasks === null || !Number.isFinite(durationMs)) return;
          longTasks = { count: longTasks.count + 1, totalMs: longTasks.totalMs + Math.max(0, durationMs) };
        });
        if (stopLongTasks) longTasks = { count: 0, totalMs: 0 };
        sample();
      } catch {
        // Nothing measured is the worst outcome.
      }
    },
    stop() {
      if (stopped) return;
      stopped = true;
      source = null;
      try {
        if (timer !== null) deps.clearInterval(timer);
        stopLongTasks?.();
      } catch {
        // Nothing left to undo.
      }
      timer = null;
      stopLongTasks = null;
    },
    section() {
      try {
        return liveAt === null ? null : r1MeetTileAudioSection(state, liveAt, longTasks);
      } catch {
        return null;
      }
    },
  };
}
