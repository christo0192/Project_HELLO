/**
 * The Meet bridge's live room: the meeting's audio in, the interviewer's voice out (M034 S07,
 * decisions D-S07-6, D-S07-8, D-S07-9, D-S07-14 and D-S07-16).
 *
 * The bridge page runs inside the Recall bot's Output Media: a headless Chrome whose microphone
 * is the mixed meeting audio (without the bot's own voice) and whose page is the bot's camera
 * tile. This controller joins that page to the R1 room as the candidate participant. It is a
 * plain controller, not a hook, so the trust and teardown rules can be tested without rendering.
 * The page owns one controller per ticket.
 *
 * Invariants:
 *   - Audio only. The one published track is the meeting audio, as the MICROPHONE source with
 *     DTX off (the token grants the microphone only, and a quiet stretch must still stream
 *     packets). No camera track is created, only the interviewer's AUDIO is ever attached, and
 *     nothing is published on the data channel.
 *   - Only the interviewer agent drives the tile: its audio, and the attributes it publishes
 *     (`phase`, `leadname`, `rpleft`), are read from a participant whose kind is AGENT (see
 *     r1-agent.ts). Anyone else in the room is ignored. The `awaiting` flag is not read: the
 *     tile has no button, so the spoken "ready" is the only path.
 *   - Every attribute is optional. A worker that publishes only some of them (or none) leaves
 *     the others unreported, and the tile shows nothing for them rather than a guess.
 *   - `phase=ended` from the agent makes the bridge leave the room itself, so the worker's
 *     room deletion reads as a clean end instead of a dropped connection.
 *   - Ending is exactly-once. An agent end and an unexpected disconnect race each other;
 *     whichever arrives first reports its reason and every later signal is dropped.
 *   - The reason says what the tile should show. `aborted` is a technical stop on our side (the
 *     last phase the agent announced was `aborted`, whether or not `ended` followed); a room
 *     that was DELETED after the agent had reached `closing` or `finishing` is a finished
 *     interview whose `ended` attribute never arrived; every other loss is `disconnected`.
 *   - Whether the interviewer is in the room is reported separately from the phase, by counting
 *     AGENT-kind identities (a rejoining agent stays one).
 *   - There is NO mute, NO leave, NO data method and NO video here: nobody presses anything on
 *     the tile. The bridge leaves only on the agent's word, a lost room, no interviewer in the
 *     room for `R1_MEET_NO_AGENT_GRACE_MS`, or the page going away (`dispose`, which reports
 *     nothing). A full disconnect is terminal: there is no client rejoin (livekit-client's own
 *     reconnect handles blips).
 *   - No interviewer, no bridge (S07 review finding S07-R3): from the moment the meeting audio is
 *     published with no AGENT-kind participant in the room, and from the moment the last one
 *     leaves, a grace runs; an interviewer joining drops it. When it runs out the bridge leaves
 *     the room itself and reports a lost connection (`aborted` if that was the last phase). Left
 *     alone, the bridge would stream the meeting audio, DTX off, into a room no interviewer will
 *     join for as long as Recall keeps the page open, and the R1 SFU could never idle-stop.
 *   - A connect that fails is the page's to report (its "cannot join" tile), not an ending:
 *     livekit-client emits Disconnected for a failed first connect before it rejects, so a
 *     Disconnected while connecting is held back, and `connect` rejects if the room was lost
 *     even though the connect itself resolved.
 *   - There is NO completion call and no recorder. The R1 worker owns the recording and the
 *     terminal write; the bridge only leaves the room.
 *
 * The glow tile's feed (2026-12-03, optional handlers; the classic tile passes none): the
 * interviewer's `lk.agent.state`, the MediaStreamTrack her audio is played from (so the tile can
 * MEASURE what the meeting hears, read-only: r1-meet-levels.ts), LiveKit's reported levels as a
 * fallback, and her own transcription. All four come from AGENT-kind participants only, exactly
 * like the phase. They are reported through `feed`, which never throws back into livekit-client's
 * event loop: a failing tile cannot disturb the voice bridge.
 *
 * The audio numbers of the tile health report (2026-12-07, optional handler): when her audio track
 * is subscribed the page is handed a way to READ its receiver's statistics (livekit-client's public
 * `RemoteTrack.getRTCStatsReport()`), and null when it goes. Only the read is handed over, never
 * the track, through the same `feed` guard (r1-meet-audio-health.ts).
 *
 * The ending rules are REPLICATED from r1-room.ts, not shared with it: the live browser
 * controller stays untouched by the Meet work, and r1-meet-room.test.ts runs the same ending
 * scenarios to keep the two in step. Do not edit r1-room.ts for the bridge.
 */

import {
  createLocalAudioTrack,
  DisconnectReason,
  Room,
  RoomEvent,
  Track,
  type AudioCaptureOptions,
  type LocalAudioTrack,
  type Participant,
  type TrackPublishOptions,
  type TranscriptionSegment,
} from 'livekit-client';
import {
  isAgentParticipant,
  R1_AGENT_ATTRIBUTES,
  R1_AGENT_STATE_ATTRIBUTE,
  R1_LEAD_NAME_ATTRIBUTE,
  R1_READ_TEXT_ATTRIBUTE,
  R1_ROLEPLAY_LEFT_ATTRIBUTE,
  trustedAgentState,
  trustedReadText,
  trustedSignals,
  type PhaseSource,
  type R1AgentState,
} from './r1-agent';
import type { R1MeetAudioStatsSource } from './r1-meet-audio-health';
import type { R1MeetCaptionSegment } from './r1-meet-caption';
import { R1_ROOM_OPTIONS } from './r1-media';
import type { R1ReadTextId } from './r1-read-texts';
import { R1_PHASE_ATTRIBUTE, type R1Phase } from './r1-phase';

/**
 * How the meeting audio is captured (D-S07-8). Echo cancellation stays ON as insurance against
 * the interviewer hearing himself (Recall documents that the mix excludes the bot's audio, but
 * R1 lets the candidate barge in from the first word). Noise suppression and gain control are
 * OFF: Meet already processed the mix, and a second pass can clip words before speech-to-text.
 */
export const R1_MEET_AUDIO_CAPTURE_OPTIONS: AudioCaptureOptions = Object.freeze({
  echoCancellation: true,
  noiseSuppression: false,
  autoGainControl: false,
});

/**
 * How the meeting audio is published (D-S07-9): as the microphone (the only source the token
 * grants), with Opus DTX off so a quiet stretch of the meeting still streams packets.
 */
export const R1_MEET_AUDIO_PUBLISH_OPTIONS: TrackPublishOptions = Object.freeze({
  source: Track.Source.Microphone,
  dtx: false,
});

/**
 * How long the bridge stays in the room with no interviewer in it before it leaves (S07-R3). The
 * worker gate has a worker on its way when the exchange answers 200, so a join takes seconds;
 * two minutes also covers an interviewer that drops and comes back.
 */
export const R1_MEET_NO_AGENT_GRACE_MS = 120_000;

/** The error `connect` rejects with when the room was lost while connecting. */
const LOST_WHILE_CONNECTING = 'r1_meet_room_lost_while_connecting';

/** Capture the meeting audio the bot's Chrome exposes as its microphone. */
export function captureMeetAudio(): Promise<LocalAudioTrack> {
  return createLocalAudioTrack(R1_MEET_AUDIO_CAPTURE_OPTIONS);
}

export type R1MeetEndReason = 'agent_ended' | 'aborted' | 'disconnected';

/** Same meaning and call order as the browser room's handlers, minus what the tile never shows. */
export interface R1MeetRoomHandlers {
  onPhase: (phase: R1Phase) => void;
  /** The learner's display name, or null when the interviewer has none (yet, or any more). */
  onLeadName: (name: string | null) => void;
  /**
   * Seconds of role-play budget left, as of this call, or null once the interviewer stops
   * publishing it. Called AFTER `onPhase` when both arrive together, so the page can freeze
   * its local count for the old phase before it takes the new number.
   */
  onRoleplayLeft: (seconds: number | null) => void;
  /** Whether at least one AGENT-kind participant is in the room (reported on change). */
  onAgentPresent: (present: boolean) => void;
  onEnded: (reason: R1MeetEndReason) => void;
  /**
   * Both tiles: the read-aloud passage id the interviewer publishes (`readtext`, design v2 section
   * 0.5), or null when it is empty, unknown or the interviewer has left. Optional: a page that does
   * not pass it shows nothing.
   */
  onReadText?: (id: R1ReadTextId | null) => void;
  /** The glow tile only: the interviewer's `lk.agent.state`, or null when absent or gone. */
  onAgentState?: (state: R1AgentState | null) => void;
  /** The glow tile only: the track her voice is played from (to measure, never to touch), or null. */
  onAgentAudioTrack?: (track: MediaStreamTrack | null) => void;
  /** The glow tile only: LiveKit's reported levels (0..1), the interviewer's and the bridge's own. */
  onReportedLevels?: (agent: number, local: number) => void;
  /** The glow tile only: the interviewer's own transcription segments (never anyone else's). */
  onAgentTranscript?: (segments: R1MeetCaptionSegment[]) => void;
  /** The health report only: a read of her audio receiver's statistics, or null when it goes. */
  onAgentAudioStats?: (source: R1MeetAudioStatsSource | null) => void;
}

export interface R1MeetRoomController {
  /** Join the room, publish the meeting audio and start following the interviewer. */
  connect: (url: string, token: string, audio: LocalAudioTrack) => Promise<void>;
  /** Tear down silently (page unmount); reports nothing. */
  dispose: () => void;
}

/** The participant fields presence tracking reads; `identity` keeps a rejoining agent single. */
interface PresenceSource {
  kind: unknown;
  identity?: string;
}

export function createR1MeetRoom(
  handlers: R1MeetRoomHandlers,
  getAudioElement: () => HTMLAudioElement | null,
): R1MeetRoomController {
  let room: Room | null = null;
  let audio: LocalAudioTrack | null = null;
  let finished = false;
  let currentPhase: R1Phase | null = null;
  const agents = new Set<unknown>();
  /** Between `room.connect` starting and settling: a Disconnected then is a failed connect. */
  let connecting = false;
  let lostWhileConnecting = false;
  /** True once the meeting audio is published: only then does the no-interviewer grace run. */
  let joined = false;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;

  function stopGrace(): void {
    if (graceTimer === null) return;
    clearTimeout(graceTimer);
    graceTimer = null;
  }

  /** Start the no-interviewer grace when the bridge is in the room alone (and none is running). */
  function armGrace(): void {
    if (!joined || finished || agents.size > 0 || graceTimer !== null) return;
    graceTimer = setTimeout(() => {
      graceTimer = null;
      leaveWithoutInterviewer();
    }, R1_MEET_NO_AGENT_GRACE_MS);
  }

  /** Claim the single ending. Everything that ends the interview goes through this first. */
  function claimEnd(): boolean {
    if (finished) return false;
    finished = true;
    stopGrace();
    return true;
  }

  /** Report to the glow tile. A tile that throws is its own problem, never the bridge's. */
  function feed(report: () => void): void {
    if (finished) return;
    try {
      report();
    } catch {
      // The tile falls back on its own; the room carries on.
    }
  }

  function clampLevel(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
  }

  function finish(reason: R1MeetEndReason): void {
    if (claimEnd()) handlers.onEnded(reason);
  }

  /** The grace ran out: leave the room, release the audio, and report it once. */
  function leaveWithoutInterviewer(): void {
    // Claimed before leaving, so the room's own Disconnected is not a second ending.
    if (!claimEnd()) return;
    void room?.disconnect();
    audio?.stop();
    handlers.onEnded(currentPhase === 'aborted' ? 'aborted' : 'disconnected');
  }

  /** Count a participant in or out; only AGENT-kind participants are ever counted. */
  function trackAgent(participant: PresenceSource, present: boolean): void {
    if (!isAgentParticipant(participant)) return;
    const before = agents.size > 0;
    const key = participant.identity ?? participant;
    if (present) agents.add(key);
    else agents.delete(key);
    const after = agents.size > 0;
    if (after) stopGrace();
    else armGrace();
    if (before !== after && !finished) handlers.onAgentPresent(after);
    if (!after) feed(() => handlers.onAgentState?.(null));
  }

  function applyPhase(phase: R1Phase | null): void {
    if (phase === null || finished) return;
    const previous = currentPhase;
    currentPhase = phase;
    handlers.onPhase(phase);
    if (phase !== 'ended') return;
    // Claim the ending BEFORE leaving: a room reports its own Disconnected event,
    // and it can do so synchronously inside disconnect(). If that event got in
    // first it would be read as a dropped connection instead of a clean end.
    if (!claimEnd()) return;
    void room?.disconnect();
    audio?.stop();
    // The worker speaks its apology and then sets `ended` after `aborted`: that is a
    // stop on our side, not a finished interview.
    handlers.onEnded(previous === 'aborted' ? 'aborted' : 'agent_ended');
  }

  /**
   * Report what an agent participant publishes. `changed` names the attributes that moved (an
   * attributes event); without it every attribute is reported (the agent just appeared, or the
   * bridge just connected), absent ones as null. Reporting only what moved matters for the clock:
   * re-reporting an unchanged `rpleft` later would restart the local count from a stale number.
   */
  function applySignals(
    participant: PhaseSource | null | undefined,
    changed?: Readonly<Record<string, string>>,
  ): void {
    const signals = trustedSignals(participant);
    if (!signals || finished) return;
    const moved = (key: string): boolean => changed === undefined || key in changed;
    if (moved(R1_PHASE_ATTRIBUTE)) applyPhase(signals.phase);
    // `phase=ended` leaves the room: nothing after it is news.
    if (finished) return;
    if (moved(R1_LEAD_NAME_ATTRIBUTE)) handlers.onLeadName(signals.leadName);
    if (moved(R1_ROLEPLAY_LEFT_ATTRIBUTE)) handlers.onRoleplayLeft(signals.rpleft);
    if (moved(R1_AGENT_STATE_ATTRIBUTE)) {
      const state = trustedAgentState(participant);
      feed(() => handlers.onAgentState?.(state));
    }
    if (moved(R1_READ_TEXT_ATTRIBUTE)) {
      const id = trustedReadText(participant);
      feed(() => handlers.onReadText?.(id));
    }
  }

  function syncAgents(target: Room): void {
    for (const participant of target.remoteParticipants.values()) {
      trackAgent(participant, true);
      applySignals(participant);
    }
  }

  /** Why the room went away with no `ended` attribute. */
  function reasonForDisconnect(cause: DisconnectReason | undefined): R1MeetEndReason {
    if (currentPhase === 'aborted') return 'aborted';
    const wrappingUp = currentPhase === 'closing' || currentPhase === 'finishing';
    return wrappingUp && cause === DisconnectReason.ROOM_DELETED ? 'agent_ended' : 'disconnected';
  }

  /** A read of `track`'s receiver statistics (a fresh one per subscription), or null without one. */
  function statsSource(track: unknown): R1MeetAudioStatsSource | null {
    const read = (track as { getRTCStatsReport?: unknown } | null)?.getRTCStatsReport;
    if (typeof read !== 'function') return null;
    return { read: () => (read as () => ReturnType<R1MeetAudioStatsSource['read']>).call(track) };
  }

  /** Ask the browser to play remote audio. Best effort: Recall's Chrome needs no gesture. */
  function startPlayback(target: Room): void {
    if (typeof target.startAudio !== 'function') return;
    try {
      void Promise.resolve(target.startAudio()).catch(() => undefined);
    } catch {
      // A synchronous failure is as harmless as a rejected one: the attached element plays.
    }
  }

  function wire(target: Room): void {
    target.on(RoomEvent.TrackSubscribed, (track, _publication, participant) => {
      const element = getAudioElement();
      if (track.kind === Track.Kind.Audio && isAgentParticipant(participant) && element) {
        track.attach(element);
        const played = track.mediaStreamTrack;
        feed(() => handlers.onAgentAudioTrack?.(played ?? null));
        feed(() => handlers.onAgentAudioStats?.(statsSource(track)));
      }
    });
    target.on(RoomEvent.TrackUnsubscribed, (track, _publication, participant) => {
      if (track.kind === Track.Kind.Audio && isAgentParticipant(participant)) {
        feed(() => handlers.onAgentAudioTrack?.(null));
        feed(() => handlers.onAgentAudioStats?.(null));
      }
    });
    target.on(RoomEvent.ActiveSpeakersChanged, (speakers: Participant[]) => {
      const agent = speakers.find((speaker) => isAgentParticipant(speaker));
      const local = speakers.find((speaker) => speaker === target.localParticipant);
      const levels = [clampLevel(agent?.audioLevel), clampLevel(local?.audioLevel)] as const;
      feed(() => handlers.onReportedLevels?.(levels[0], levels[1]));
    });
    target.on(
      RoomEvent.TranscriptionReceived,
      (segments: TranscriptionSegment[], participant?: Participant) => {
        if (!isAgentParticipant(participant)) return;
        const lines = segments.map(({ id, text, final }) => ({ id, text, final }));
        feed(() => handlers.onAgentTranscript?.(lines));
      },
    );
    target.on(RoomEvent.ParticipantConnected, (participant) => {
      trackAgent(participant, true);
      applySignals(participant);
    });
    target.on(RoomEvent.ParticipantDisconnected, (participant) => {
      trackAgent(participant, false);
      if (isAgentParticipant(participant)) feed(() => handlers.onReadText?.(null));
    });
    target.on(
      RoomEvent.ParticipantAttributesChanged,
      (changed: Record<string, string>, participant: Participant) => {
        const watched = R1_AGENT_ATTRIBUTES.some((key) => key in changed);
        const tileOnly = R1_AGENT_STATE_ATTRIBUTE in changed || R1_READ_TEXT_ATTRIBUTE in changed;
        if (!watched && !tileOnly) return;
        applySignals(participant, changed);
      },
    );
    target.on(RoomEvent.Disconnected, (cause?: DisconnectReason) => {
      // A failed first connect emits Disconnected before it rejects: the page reports that one.
      if (connecting) {
        lostWhileConnecting = true;
        return;
      }
      finish(reasonForDisconnect(cause));
    });
  }

  return {
    async connect(url, token, meetingAudio) {
      audio = meetingAudio;
      const next = new Room(R1_ROOM_OPTIONS);
      room = next;
      wire(next);
      connecting = true;
      try {
        await next.connect(url, token);
      } finally {
        connecting = false;
      }
      // Ended or disposed while connecting: publish nothing into a room that is going away.
      if (finished) return;
      // Lost while connecting, yet the connect resolved: never joined, so no ending to report.
      if (lostWhileConnecting) throw new Error(LOST_WHILE_CONNECTING);
      await next.localParticipant.publishTrack(meetingAudio, R1_MEET_AUDIO_PUBLISH_OPTIONS);
      if (finished) return;
      startPlayback(next);
      syncAgents(next);
      joined = true;
      armGrace();
    },

    dispose() {
      finished = true;
      stopGrace();
      room?.removeAllListeners();
      void room?.disconnect();
      audio?.stop();
      room = null;
    },
  };
}
