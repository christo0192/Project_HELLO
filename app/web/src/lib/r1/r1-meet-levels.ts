/**
 * Read-only loudness meters for the Meet glow tile: how loud the interviewer is on the track the
 * page plays into the meeting, and how loud the meeting audio is that the page captured.
 *
 * Why Web Audio and not LiveKit's `audioLevel`: LiveKit's level for a remote participant comes
 * from the SFU's speaker updates, which are smoothed and arrive a few hundred milliseconds late
 * and stop arriving on silence; the tile must start "speaking" within ~120 ms and stop within
 * ~0.5 s. An AnalyserNode on the same MediaStreamTrack the hidden <audio> element plays reads the
 * decoded audio itself (a ~21 ms window, sampled once a frame).
 *
 * What the meeting hears is never touched:
 *   - the graph is `MediaStreamAudioSourceNode -> AnalyserNode` and NOTHING ELSE: no node is ever
 *     connected to `context.destination`, so the meter adds no sound;
 *   - the source is built from a NEW MediaStream around the same track. The track is never
 *     stopped, cloned, muted or re-routed, and the <audio> element is never handed to Web Audio
 *     (`createMediaElementSource` would take its playback over: it is not used anywhere);
 *   - dispose only disconnects this meter's two nodes.
 * When the context is not running (an autoplay policy, an exception), `read` answers null and the
 * caller falls back to LiveKit's reported level.
 */

/** dBFS (RMS) at which a level reads 0, and the span up to 1 (so -10 dBFS reads 1). */
const FLOOR_DB = -60;
const SPAN_DB = 50;
const FFT_SIZE = 1024;

/** 0..1 from an RMS amplitude (0..1 full scale). */
export function r1MeetLevelFromRms(rms: number): number {
  if (!Number.isFinite(rms) || rms <= 0) return 0;
  const db = 20 * Math.log10(rms);
  return Math.max(0, Math.min(1, (db - FLOOR_DB) / SPAN_DB));
}

/** The minimal Web Audio surface the meter uses (so tests can hand in a fake). */
export interface R1MeetAudioContextLike {
  readonly state: string;
  createMediaStreamSource(stream: MediaStream): {
    connect(destination: unknown): unknown;
    disconnect(): void;
  };
  createAnalyser(): {
    fftSize: number;
    smoothingTimeConstant: number;
    getFloatTimeDomainData(array: Float32Array<ArrayBuffer>): void;
    disconnect(): void;
  };
}

export interface R1MeetLevelMeter {
  /** 0..1 now, or null when the meter cannot read (the context is not running). */
  read(): number | null;
  dispose(): void;
}

/**
 * A meter on `track`. Throws only if Web Audio itself refuses to build the nodes; the caller
 * catches that and uses LiveKit's levels instead.
 */
export function createR1MeetLevelMeter(
  context: R1MeetAudioContextLike,
  track: MediaStreamTrack,
  makeStream: (tracks: MediaStreamTrack[]) => MediaStream = (tracks) => new MediaStream(tracks),
): R1MeetLevelMeter {
  const source = context.createMediaStreamSource(makeStream([track]));
  const analyser = context.createAnalyser();
  analyser.fftSize = FFT_SIZE;
  analyser.smoothingTimeConstant = 0;
  // The ONLY connection this module ever makes. Never to `context.destination`.
  source.connect(analyser);
  const buffer = new Float32Array(new ArrayBuffer(FFT_SIZE * 4));
  let disposed = false;
  return {
    read() {
      if (disposed || context.state !== 'running') return null;
      if (track.readyState === 'ended') return 0;
      analyser.getFloatTimeDomainData(buffer);
      let sum = 0;
      for (let i = 0; i < buffer.length; i += 1) sum += buffer[i] * buffer[i];
      return r1MeetLevelFromRms(Math.sqrt(sum / buffer.length));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        source.disconnect();
        analyser.disconnect();
      } catch {
        // Already disconnected, or the context is closed: nothing is left to undo.
      }
    },
  };
}
