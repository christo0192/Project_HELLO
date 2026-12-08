/**
 * ReviewTape: the call strip with its transport, above the two panes of the phone Review screen.
 *
 * One round button at the strip's left end, as SoundCloud has it (owner, 2026-12-08): "Play" while
 * paused, "Pause" while the audio plays, and busy while the first press fetches the recording. The
 * clock beside it says where the tape stands and the whole length; a moment placed by an estimate
 * reads "≈03:13" there. Nothing plays until it, a moment or the strip is pressed: the recording's link
 * is minted on that press and never on load. The playhead and the clock live here, behind a handle, so
 * a report from the audio four times a second repaints this strip and not the transcript.
 *
 * A drag on the strip is this tape's own preview: the playhead and the clock follow the pointer and
 * nothing else renders. The host hears that a drag is under way (`onScrubbing`), so the audio's reports
 * cannot pull the playhead from under the pointer, and gets the one commit (`onSeek`). A drag given up
 * puts the tape back where it stood.
 *
 * The players sit in the transcript pane, which Review opens scrolled to the cued row, so this row is
 * the only place sure to be on screen after a press. It therefore says what the recording is doing:
 * loading, failed with Try again, or ready with Refresh link. For the same reason a call's consent tag
 * stands here too, word for word, beside the control that plays that call.
 */

import { forwardRef, useCallback, useImperativeHandle, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ReviewCallStrip, ReviewCallStripLegend } from '../recording/ReviewCallStrip';
import type { ReviewCallStripProps } from '../recording/ReviewCallStrip';
import { timecode } from '../recording/callStripGeometry';
import { plainErrorText } from '../../lib/api-error-copy';
import type { RecordingPlayerStatus } from './RecordingPlayer';

export interface ReviewTapeHandle {
  /**
   * Move the playhead and the clock. No animation: a cue is instant. `approximate`: the moment was placed
   * by an estimate, and "Play from" says "≈".
   */
  setPosition: (sec: number, playable: boolean, consentTag: string | null, approximate?: boolean) => void;
}

export interface ReviewTapeProps extends Omit<ReviewCallStripProps, 'positionSec' | 'onScrub'> {
  /** Where the tape stands when it first draws. */
  startSec: number;
  /** Whether "Play from" can name that moment: it has audio, and a place on the strip. */
  startPlayable: boolean;
  /** That moment was placed by an estimate. */
  startApproximate?: boolean;
  /** A drag on the strip started (true) or ended either way (false). */
  onScrubbing?: (active: boolean) => void;
  /** The consent tag of the call it stands on. */
  startConsentTag: string | null;
  /** A recording can be asked for. */
  canPlay: boolean;
  playing: boolean;
  onPlay: () => void;
  onPause: () => void;
  candidateName: string;
  candidateTalk: string | null;
  aiName: string;
  aiTalk: string | null;
  /** Said beside the clock: how the recording loads, or why there is none. */
  note: ReactNode;
  /** The recording the tape last asked for. */
  recording: RecordingPlayerStatus;
  onRetry: () => void;
  onRefresh: () => void;
}

const LOADING_RECORDING = 'Loading recording…';

function PlayGlyph() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16">
      <path d="M5 2.75v10.5l8.5-5.25z" fill="currentColor" />
    </svg>
  );
}

function PauseGlyph() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16">
      <rect x="3.5" y="2.5" width="3" height="11" rx="0.5" fill="currentColor" />
      <rect x="9.5" y="2.5" width="3" height="11" rx="0.5" fill="currentColor" />
    </svg>
  );
}

/** The first press is fetching the recording. Decorative: the button's `aria-busy` and the status line say so. */
function TapeSpinner() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" className="animate-spin">
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" opacity="0.25" />
      <path d="M12 2a10 10 0 0 1 10 10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

export const ReviewTape = forwardRef<ReviewTapeHandle, ReviewTapeProps>(function ReviewTape(
  {
    startSec,
    startPlayable,
    startApproximate = false,
    startConsentTag,
    canPlay,
    playing,
    onPlay,
    onPause,
    candidateName,
    candidateTalk,
    aiName,
    aiTalk,
    note,
    recording,
    onRetry,
    onRefresh,
    onScrubbing,
    onSeek,
    ...strip
  },
  ref,
) {
  const [position, setPosition] = useState({
    sec: startSec,
    playable: startPlayable,
    consentTag: startConsentTag,
    approximate: startApproximate,
  });
  useImperativeHandle(
    ref,
    () => ({
      setPosition: (sec, playable, consentTag, approximate = false) => setPosition({ sec, playable, consentTag, approximate }),
    }),
    [],
  );
  const positionRef = useRef(position);
  positionRef.current = position;
  // Where the tape stood when a drag began, to go back to if it is given up.
  const dragFromRef = useRef<typeof position | null>(null);
  const scrub = useCallback(
    (sec: number | null) => {
      if (sec === null) {
        const from = dragFromRef.current;
        dragFromRef.current = null;
        if (from) setPosition(from);
        onScrubbing?.(false);
        return;
      }
      dragFromRef.current ??= positionRef.current;
      // A place on the strip is the file's own, so the clock drops any "≈" while it is dragged.
      setPosition({ ...positionRef.current, sec, approximate: false });
      onScrubbing?.(true);
    },
    [onScrubbing],
  );
  const seek = useCallback(
    (sec: number, via: 'pointer' | 'key') => {
      dragFromRef.current = null;
      onScrubbing?.(false);
      onSeek?.(sec, via);
    },
    [onScrubbing, onSeek],
  );
  const at = timecode(position.sec);
  const failed = recording.phase === 'error' || (recording.phase === 'ready' && recording.message !== null);
  const loading = recording.phase === 'loading';

  return (
    <section aria-label="Call recording and strip">
      {/* One status line. A failure is an alert, and the loading word replaces the note beside it. */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <div data-tape-status={recording.phase} className="flex min-w-40 flex-1 basis-0 flex-wrap items-baseline gap-x-2.5">
          {position.consentTag && (
            <p data-tape-consent="" className="text-meta font-medium text-ink">
              {position.consentTag}
            </p>
          )}
          {/* The note's room is kept while a shorter word stands in its place, so the line never re-wraps
              and nothing below it moves when loading starts. Kept by an unseen copy that no one reads. */}
          <span
            data-tape-room={typeof note === 'string' ? note : undefined}
            className="grid after:invisible after:col-start-1 after:row-start-1 after:text-meta after:content-[attr(data-tape-room)]"
          >
            {loading ? (
              <p role="status" className="col-start-1 row-start-1 text-meta text-ink-secondary">
                {LOADING_RECORDING}
              </p>
            ) : failed ? (
              <p role="alert" className="col-start-1 row-start-1 text-meta text-ink">
                {plainErrorText(recording.message ?? '')}
              </p>
            ) : (
              <p className="col-start-1 row-start-1 text-meta text-ink-tertiary">{note}</p>
            )}
          </span>
          {recording.phase === 'error' && (
            <button type="button" onClick={onRetry} className="textlink text-meta font-medium text-ink">
              Try again
            </button>
          )}
          {recording.phase === 'ready' && (
            <button type="button" onClick={onRefresh} className="textlink text-meta font-medium text-ink">
              Refresh link
            </button>
          )}
        </div>
        <ReviewCallStripLegend
          className="ml-auto"
          candidateName={candidateName}
          candidateTalk={candidateTalk}
          aiName={aiName}
          aiTalk={aiTalk}
        />
      </div>
      {/* The transport at the strip's left end, as SoundCloud has it: one round button, and the clock. On a
          phone they stand on their own row above, so the strip keeps the full width and its times stay apart. */}
      <div className="mt-3 grid grid-cols-1 gap-y-2 sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-x-4 sm:gap-y-0">
        <div className="flex h-10 items-center gap-3 sm:mt-3.5">
          {canPlay && (
            <button
              type="button"
              data-tape-toggle={playing ? 'pause' : 'play'}
              onClick={playing ? onPause : onPlay}
              aria-label={playing ? 'Pause' : 'Play'}
              aria-busy={loading || undefined}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-ink text-paper transition-colors duration-hover ease-out hover:bg-ink-secondary focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2 focus-visible:ring-offset-paper"
            >
              {loading ? <TapeSpinner /> : playing ? <PauseGlyph /> : <PlayGlyph />}
            </button>
          )}
          <span data-tape-clock="" className="font-mono text-meta text-ink">
            <span className="whitespace-nowrap font-medium">{position.approximate ? `≈${at}` : at}</span>
            <span className="whitespace-nowrap text-ink-tertiary"> / {timecode(strip.endSec)}</span>
          </span>
        </div>
        {/* The strip fits the width on a phone: a sideways swipe on a scrolling track would seek and play. */}
        <div data-tape-track="" className="min-w-0">
          <ReviewCallStrip
            {...strip}
            positionSec={position.sec}
            onSeek={onSeek ? seek : undefined}
            onScrub={onSeek ? scrub : undefined}
          />
        </div>
      </div>
    </section>
  );
});
