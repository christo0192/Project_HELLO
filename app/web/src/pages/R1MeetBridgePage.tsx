import { useCallback, useEffect, useRef, useState } from 'react';
import type { LocalAudioTrack } from 'livekit-client';
import { R1MeetTile, type MeetStage } from '../components/candidate-r1/R1MeetTile';
import { R1Shell } from '../components/candidate-r1/R1Screens';
import { R1MeetGlowBoundary, R1MeetGlowTile } from '../components/r1-meet-glow/R1MeetGlowTile';
import { logR1GlowFallback, type R1GlowFailure } from '../components/r1-meet-glow/glow-fallback';
import { checkCapabilitySupport } from '../lib/capability-check';
import { r1Api } from '../lib/r1/r1-api';
import { anchorClock, retimeClock, type R1Clock } from '../lib/r1/r1-clock';
import { captureMeetTicket, readMeetTileChoice, readMeetTileTuning } from '../lib/r1/r1-link';
import { runMeetExchange } from '../lib/r1/r1-meet';
import { createR1MeetAudioSampler, observeR1MeetLongTasks } from '../lib/r1/r1-meet-audio-health';
import { clearR1MeetFeed, createR1MeetFeed, pushR1MeetSegments } from '../lib/r1/r1-meet-feed';
import {
  captureMeetAudio,
  createR1MeetRoom,
  type R1MeetEndReason,
  type R1MeetRoomController,
  type R1MeetRoomHandlers,
} from '../lib/r1/r1-meet-room';
import {
  createR1MeetTileReportSender,
  readR1MeetTileSnapshot,
  R1_MEET_TILE_REPORT_MAX,
  R1_MEET_TILE_REPORT_TICK_MS,
  R1_MEET_TILE_REPORTER_START,
  stepR1MeetTileReporter,
  type R1MeetTileReporter,
} from '../lib/r1/r1-meet-tile-report';
import { isLeadCardVisible, isR1ResumingPause, type R1Phase } from '../lib/r1/r1-phase';
import type { R1ReadTextId } from '../lib/r1/r1-read-texts';

/**
 * The Meet bridge page, `/candidate/r1/meet#t=<ticket>` (M034 S07; contract sections 4 and 9,
 * decisions D-S07-7 and D-S07-10 to D-S07-16).
 *
 * The Recall bot's Output Media loads this page in a headless Chrome: its microphone is the
 * mixed meeting audio (without the bot's own voice) and the page is the bot's camera tile. The
 * page joins the R1 room as the candidate participant, so the interviewer hears the meeting and
 * the meeting hears the interviewer.
 *
 * Invariants:
 *   - The ticket is read from the URL fragment and the fragment is stripped at once, before the
 *     ticket is even validated. It lives in a ref only: never state, storage, a URL or a log.
 *   - No ticket (or a malformed one) means no API call and no media request at all: the tile
 *     idles.
 *   - Capture before exchange (D-S07-7): the browser check and the meeting-audio capture come
 *     first, so a browser or audio failure spends no ticket and boots no worker.
 *   - The exchange is `r1Api.meetExchange`, sent through the bounded runner of r1-meet.ts
 *     (at most ten calls, never less than 3 s apart; a short-lived refusal answered before the
 *     ticket is claimed is asked again inside that bound, every other one is terminal and quiet). Under
 *     StrictMode's double effect it still starts exactly once: a second exchange would be
 *     refused as already claimed.
 *   - The server's Meet switch off (503 `meet_disabled`) idles the tile; every other failure
 *     shows the one "cannot join" tile. Each stops the meeting audio.
 *   - Audio only: the one published track is the meeting audio (r1-meet-room.ts); nothing is
 *     published on the data channel and no camera is ever asked for.
 *   - After a room token the ticket is never presented to the exchange again: a lost room is a
 *     terminal tile (livekit-client's own reconnect handles blips; recovery is a new ticket from the
 *     server).
 *   - The one other call is the tile health report (owner 2026-12-04; r1-meet-tile-report.ts):
 *     `r1Api.meetTileReport`, the same ticket in the body, closed words and bounded numbers about
 *     the camera tile only, about 15 s after the interview is live, on a change, every 120 s and
 *     at the end, at most 30 per page. Fire and forget from a timer: never awaited, nothing thrown
 *     into React, no ticket no report. The glow tile's report also carries what its governor did
 *     (`governor`), and from live on every report carries how her voice arrived (`audio`, owner
 *     2026-12-07: lost packets, jitter, concealment, the worst 10-second window, the jitter buffer
 *     delay, playout glitches and long tasks when the browser has them; r1-meet-audio-health.ts).
 *     An API that predates a section answers 400, and that report is re-sent without the newest
 *     section, once per section per page load (createR1MeetTileReportSender), the only answer the
 *     page reads and the only re-sends. It reads the tile's own `data-*` numbers and, every 2 s
 *     while live, one `getStats` of her audio receiver; it never touches the audio element, the
 *     room or the tile, and the sampling stops when the interview is no longer live.
 *   - The tile never shows the candidate's name (there is no source for it) and the page loads
 *     no third-party script, font, image or stylesheet. Every request already carries no
 *     referrer; the page also declares a no-referrer policy while it is mounted.
 *   - Which tile (2026-12-03): the glow tile (components/r1-meet-glow) unless the API's
 *     `R1_MEET_TILE` switch put `tile=classic` in the fragment (read before the strip). Any failure
 *     of the glow tile (its chunk, Rive, a canvas, a frame, a render) brings the classic tile back
 *     for the rest of the call, with one log line `r1_meet_tile_fallback <label>`. The hidden
 *     <audio> element sits OUTSIDE both tiles, so switching tiles never re-creates it: the voice
 *     the meeting hears is never interrupted by the picture. The glow tile only READS levels
 *     (r1-meet-levels.ts) from the tracks the feed points at.
 *   - The glow tile's governor (2026-12-18): `gov=gentle` and `tmax=<1..4>` in the same fragment
 *     (the API's `R1_MEET_TILE_GOVERNOR` and `R1_MEET_TILE_MAX_QUALITY`, read before the strip) tune
 *     it (glow-governor.ts D); without them the tile gets no tuning at all, as before.
 */

export function R1MeetBridgePage() {
  const [stage, setStage] = useState<MeetStage>({ name: 'connecting', preparing: false });
  // What the interviewer publishes beside the phase (all optional; see r1-agent.ts).
  const [phase, setPhase] = useState<R1Phase | null>(null);
  const [agentPresent, setAgentPresent] = useState(false);
  const [leadName, setLeadName] = useState<string | null>(null);
  // Design v2 section 0.5: the read-aloud passage id (`readtext`); null shows nothing.
  const [readText, setReadText] = useState<R1ReadTextId | null>(null);
  const [roleplayClock, setRoleplayClock] = useState<R1Clock | null>(null);
  const [lastActive, setLastActive] = useState<R1Phase | null>(null);
  // Read during the first render, before the capture effect strips the fragment.
  const [tileChoice] = useState(() => readMeetTileChoice());
  // The glow tile governor's tuning (`gov`, `tmax`; null = today's governor), read the same way.
  const [tileTuning] = useState(() => readMeetTileTuning());
  const [glowFailure, setGlowFailure] = useState<R1GlowFailure | null>(null);
  /** The glow tile's live inputs: written by the room, read by the tile's frame loop. */
  const feedRef = useRef(createR1MeetFeed());

  const ticketRef = useRef<string | null>(null);
  const mountedRef = useRef(false);
  /** The exchange has been started for this page: StrictMode's second effect run must not repeat it. */
  const startedRef = useRef(false);
  const endedRef = useRef(false);
  const controllerRef = useRef<R1MeetRoomController | null>(null);
  const audioTrackRef = useRef<LocalAudioTrack | null>(null);
  const audioElementRef = useRef<HTMLAudioElement | null>(null);
  /** The phase last reported, so the role-play clock can tell when the role-play starts or stops. */
  const phaseRef = useRef<R1Phase | null>(null);
  /** What the tile health report reads on each tick (refs: the timer never re-renders anything). */
  const reportViewRef = useRef({ stage: stage.name as string, tile: tileChoice, fallback: glowFailure });
  reportViewRef.current = { stage: stage.name, tile: tileChoice, fallback: glowFailure };
  const reporterRef = useRef<R1MeetTileReporter>(R1_MEET_TILE_REPORTER_START);
  const reportTickRef = useRef<(() => void) | null>(null);
  /** One sender per page load: it remembers which sections (`audio`, `governor`) the API refused. */
  const sendReportRef = useRef(createR1MeetTileReportSender((ticket, report, sections) =>
    r1Api.meetTileReport(ticket, report, sections.governor, sections.audio)));
  /** How her voice arrives (read-only receiver statistics; it starts when live, stops after). */
  const [audioSampler] = useState(() => createR1MeetAudioSampler({
    now: () => performance.now(),
    setInterval: (callback, ms) => window.setInterval(callback, ms),
    clearInterval: (handle) => window.clearInterval(handle as number),
    observeLongTasks: observeR1MeetLongTasks,
  }));

  // Ticket capture. The fragment is stripped at once, whatever it held. Safe under StrictMode's
  // double effect: the second capture finds the fragment already stripped and must not
  // overwrite the ticket the first one kept.
  useEffect(() => {
    const captured = captureMeetTicket();
    if (captured) ticketRef.current = captured;
    if (!ticketRef.current) setStage({ name: 'idle', reason: 'no_ticket' });
  }, []);

  // The bridge is a chain of awaits. Once the page is gone nothing further may connect a room
  // or publish a track, so every step checks `mountedRef` before it acts.
  useEffect(() => {
    mountedRef.current = true;
    const feed = feedRef.current;
    return () => {
      mountedRef.current = false;
      controllerRef.current?.dispose();
      controllerRef.current = null;
      audioTrackRef.current?.stop();
      audioTrackRef.current = null;
      clearR1MeetFeed(feed);
    };
  }, []);

  // One start per page. StrictMode runs this effect twice on the same refs, and the chain the
  // first run starts outlives the cleanup between the two (it re-checks `mountedRef` after every
  // await), so the second run only has to do nothing. Everything the chain needs is a ref, a state
  // setter or the page's one audio sampler (made once), so it lives inside the effect and the effect
  // never runs again.
  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    const ticket = ticketRef.current;
    if (!ticket) return;

    const feed = feedRef.current;
    const stopAudio = (): void => {
      audioTrackRef.current?.stop();
      audioTrackRef.current = null;
      feed.meetingTrack = null;
    };

    const endInterview = (reason: R1MeetEndReason): void => {
      endedRef.current = true;
      stopAudio();
      controllerRef.current = null;
      setStage({ name: 'ended', reason });
    };

    const handlers: R1MeetRoomHandlers = {
      onPhase: (next) => {
        // The role-play clock freezes when the role-play stops and restarts when it starts.
        const previous = phaseRef.current;
        phaseRef.current = next;
        const now = performance.now();
        setRoleplayClock((clock) => retimeClock(clock, previous, next, now));
        setPhase(next);
        if (!isR1ResumingPause(next) && next !== 'ended') setLastActive(next);
      },
      onLeadName: setLeadName,
      onReadText: setReadText,
      onRoleplayLeft: (seconds) => {
        const now = performance.now();
        setRoleplayClock(seconds === null ? null : anchorClock(seconds, now));
      },
      onAgentPresent: setAgentPresent,
      onEnded: endInterview,
      // The glow tile's feed: plain writes, no re-render (r1-meet-feed.ts).
      onAgentState: (state) => {
        feed.agentState = state;
      },
      onAgentAudioTrack: (track) => {
        feed.agentTrack = track;
      },
      onReportedLevels: (agent, local) => {
        feed.reportedAgentLevel = agent;
        feed.reportedLocalLevel = local;
      },
      onAgentTranscript: (segments) => pushR1MeetSegments(feed, segments),
      // The health report's audio numbers: a read of her receiver's statistics, never the track.
      onAgentAudioStats: (source) => audioSampler.setSource(source),
    };

    const start = async (): Promise<void> => {
      // An unsupported browser sends the ticket nowhere and asks for no audio.
      if (!checkCapabilitySupport().supported) {
        setStage({ name: 'unavailable', reason: 'unsupported' });
        return;
      }
      let audio: LocalAudioTrack;
      try {
        audio = await captureMeetAudio();
      } catch {
        if (mountedRef.current) setStage({ name: 'unavailable', reason: 'no_audio' });
        return;
      }
      if (!mountedRef.current) {
        audio.stop();
        return;
      }
      audioTrackRef.current = audio;
      feed.meetingTrack = audio.mediaStreamTrack ?? null;
      const outcome = await runMeetExchange({
        ticket,
        exchange: (value, resumeToken) => r1Api.meetExchange(value, resumeToken),
        sleep: (ms) => new Promise<void>((resolve) => {
          window.setTimeout(resolve, ms);
        }),
        now: () => performance.now(),
        isCancelled: () => !mountedRef.current,
        onPreparing: () => {
          if (mountedRef.current) setStage({ name: 'connecting', preparing: true });
        },
      });
      if (!mountedRef.current || outcome.kind === 'cancelled') {
        stopAudio();
        return;
      }
      if (outcome.kind === 'disabled') {
        stopAudio();
        setStage({ name: 'idle', reason: 'disabled' });
        return;
      }
      if (outcome.kind === 'failed') {
        stopAudio();
        setStage({ name: 'unavailable', reason: outcome.reason });
        return;
      }
      const controller = createR1MeetRoom(handlers, () => audioElementRef.current);
      controllerRef.current = controller;
      try {
        await controller.connect(outcome.grant.url, outcome.grant.livekit_token, audio);
      } catch {
        // Gone, or the room already ended while connecting: that tile (or none) stands.
        if (!mountedRef.current || endedRef.current) return;
        controller.dispose();
        controllerRef.current = null;
        stopAudio();
        setStage({ name: 'unavailable', reason: 'connect_failed' });
        return;
      }
      // The room may have ended while connecting: never replace an ending with the live tile.
      if (!mountedRef.current || endedRef.current) return;
      setStage({ name: 'live' });
    };

    void start();
  }, [audioSampler]);

  // The tile health report (r1-meet-tile-report.ts). A timer looks at the tile once a second and the
  // pure step decides; a send is fire and forget. Everything is inside try/catch: a report can never
  // throw into React, and it never touches the audio, the room or the tile.
  useEffect(() => {
    const tick = (): void => {
      try {
        const ticket = ticketRef.current;
        if (!ticket) return;
        const reporter = reporterRef.current;
        if (reporter.done || reporter.sent >= R1_MEET_TILE_REPORT_MAX) return;
        const view = reportViewRef.current;
        const now = performance.now();
        const glowRoot = view.tile === 'glow' && view.fallback === null
          ? document.querySelector<HTMLElement>('section[data-tile="glow"]')
          : null;
        const snapshot = readR1MeetTileSnapshot({
          tile: view.tile === 'glow' && view.fallback === null ? 'glow' : 'classic',
          fallback: view.fallback,
          stage: view.stage,
          glow: glowRoot ? { ...glowRoot.dataset } : null,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          devicePixelRatio: window.devicePixelRatio,
          hardwareConcurrency: navigator.hardwareConcurrency,
          nowMs: now,
          audio: audioSampler.section(),
        });
        const step = stepR1MeetTileReporter(reporter, snapshot, now);
        reporterRef.current = step.state;
        if (step.send) void sendReportRef.current(ticket, step.send).catch(() => undefined);
      } catch {
        // A report is never worth anything that could reach the call.
      }
    };
    reportTickRef.current = tick;
    const timer = window.setInterval(tick, R1_MEET_TILE_REPORT_TICK_MS);
    return () => {
      window.clearInterval(timer);
      reportTickRef.current = null;
    };
  }, [audioSampler]);

  // The audio numbers are sampled only while the interview is live: leaving live (the end, or the
  // page going) stops the sampler for good. (StrictMode's double effect runs at mount, before live.)
  useEffect(() => {
    if (stage.name !== 'live') return undefined;
    audioSampler.start();
    return () => audioSampler.stop();
  }, [stage.name, audioSampler]);

  // The end report goes at once, not on the next tick.
  useEffect(() => {
    if (stage.name === 'ended') reportTickRef.current?.();
  }, [stage.name]);

  const onGlowFallback = useCallback((reason: R1GlowFailure): void => {
    logR1GlowFallback(reason);
    setGlowFailure((current) => current ?? reason);
  }, []);

  const tile = {
    stage,
    phase,
    agentPresent,
    leadName,
    leadVisible: isLeadCardVisible(phase, lastActive),
    roleplayClock,
    readText,
  };
  const glow = tileChoice === 'glow' && glowFailure === null;

  // The <audio> element is the last child in BOTH branches' parent, so changing tiles never
  // unmounts it (the interviewer's voice keeps playing into the meeting).
  return (
    <>
      <meta name="referrer" content="no-referrer" />
      {glow ? (
        <R1MeetGlowBoundary onFallback={onGlowFallback}>
          <R1MeetGlowTile
            {...tile}
            feed={feedRef.current}
            onFallback={onGlowFallback}
            {...(tileTuning ? { tuning: tileTuning } : {})}
          />
        </R1MeetGlowBoundary>
      ) : (
        <R1Shell>
          <div className="contents" data-tile="classic" data-fallback={glowFailure ?? undefined}>
            <R1MeetTile {...tile} />
          </div>
        </R1Shell>
      )}
      <audio ref={audioElementRef} autoPlay playsInline className="hidden" aria-hidden="true" />
    </>
  );
}
