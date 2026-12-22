/**
 * TranscriptionSyncWorkspace — the ONE unified candidate review workspace.
 *
 * A single authoritative place to review a completed screening session, laid
 * out as a log sheet (Logsheet, M026):
 *   - the log header: one ruled line of role, screening, length and where the
 *     candidate stands in Ashby, each beside its label, wrapping and never cut.
 *     The interviewer joins it only when there is no tape to name them
 *   - the call strip, drawn to scale, with its transport (ReviewTape)
 *   - two panes, side by side at 1024px and up and stacked below it, the
 *     recommendation first (owner, 2026-12-08): the reasoning (ReviewScorecard,
 *     or the older card for a legacy row), and the transcript as a log sheet
 *     (SeekableTranscript) in a box with its own scroll, sticky beside the
 *     reasoning. The page scrolls; the reasoning does not on its own.
 *
 * One clock and one cue. `reviewTimeline.ts` places every turn on a single
 * position along the session, and `cue` moves everything at once, instantly:
 * the playhead, the clock, the active turn, the pressed quote and the pane.
 * Pressing a moment also plays it (the signed URL is minted by that press, and
 * never on load). Review opens cued on the weakest metric's first quote, with
 * nothing playing and nothing minted.
 *
 * The reasoning pane stays clear as you work. A cue that lands on a metric closes
 * the row the last cue opened, and a row opened with its arrow is the reader's and
 * stays. A press inside the pane must not move what was pressed, so the page scrolls
 * by what the closing row gave back, and when it runs out of room, that row stays
 * open until the next cue. Stacked, below 1024px, the press brings its turn into
 * the window instead, so there is nothing to hold and the row closes.
 * Nor does a press scroll the pane to its quote, which is the control pressed or in
 * the row just opened under it.
 *
 * A cue outranks the audio until the audio catches up. Moving to another call
 * pauses the one playing, and that pause fires a last `timeupdate` from the old
 * position, so a report from any file but the cue's own is ignored until that
 * file reports, fails or something else is played (`cueWaitRef`).
 *
 * The phone players sit in the transcript pane, which opens scrolled to the cued
 * row, so the tape says what the recording is doing and offers its Try again
 * and Refresh link, and carries the consent tag of the call it stands on.
 *
 * Nothing plays on by itself. When a call's file runs out, "Play" moves to the
 * next call that can play, and after the last back to where playing starts,
 * which is never a clip from before consent while another can play.
 *
 * This replaces the previously duplicated recording/transcript/scorecard
 * presentations on the candidate page. All three artifacts come from a single
 * `GET /api/screening/:id` load, so they always correspond to the selected
 * session.
 *
 * Access: `GET /api/screening/:id` answers an admin, an interviewer and a shared
 * viewer. For a staff viewer the transcript/recording load returns 403; we degrade gracefully — showing a
 * truthful note plus the candidate's latest screening scorecard, never an R1
 * one (from the viewer-visible candidate detail) instead of an error.
 *
 * Sync logic:
 *   1. Press a timed moment → if URL not loaded, mint it, queue the offset, wait
 *      for readiness, then seek + play (latest offset wins on rapid clicks).
 *   2. Playhead → the last turn in start-time order at or before it → highlight
 *      (`activeTurnAt`).
 *   3. Selecting a new session resets everything; stale loads are discarded.
 *
 * This is the phone workspace. An R1 session is not in its picker: R1 has its
 * own review page (`/interviews/:roundId`), and the candidate page its own tab.
 *
 * Phone sessions (M013 S02): a phone session can span several LEGS (the first
 * call, then reconnects after a drop), each with its own recording file. When
 * the host passes `candidateId`, a phone session lists EVERY leg in order —
 * which call it was, when it was connected, how much was recorded, the
 * "end not observed" and "may end early" notes — each with its own player
 * minted on click. The transcript is grouped by leg, and a click seeks within
 * THAT leg's file (`recording_started_at_ms`; a legacy leg falls back to its
 * answer time + 1 s and its times read "≈"). If no leg can be played, the
 * session recording player is kept and turns seek it as before.
 *
 * Every recording seeks alike, the latest or an earlier one (owner, 2026-12-04). A session whose calls
 * were read and are gone, but whose own row still keeps its recording, plays its turns from that file,
 * placed from the first turn (`sessionFileEstimate`, reviewTimeline.ts): each time keeps its "≈" and a
 * note above the turns says so.
 *
 * Play follows the bar. "Play" plays the cued moment; with none it plays from wherever the playhead
 * stands, on the file under it (`seekTargetAt`); only a tape that has not moved starts where playing
 * starts. The bar is dragged, clicked or stepped from the keyboard (ReviewCallStrip). That never starts
 * audio and never mints a link: while something plays, letting go moves it there, and otherwise only the
 * position moves, for the next Play. While a drag is under way the audio's own reports are ignored, so
 * it cannot pull the playhead from under the pointer.
 */

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { api, ApiError } from '../../api';
import { readScorecardAssessmentV2, isAssessmentV2 } from '../../types';
import type {
  AshbyCandidateWorkflow,
  AshbyCandidateWorkflowOperation,
  Assessment,
  CandidatePhoneAttempt,
  CandidateResumeFacts,
  ResumeConflict,
  RoleFitScore,
  Session,
  TranscriptLine,
} from '../../types';
import { Combobox } from '../design/Combobox';
import type { ComboboxOption } from '../design/Combobox';
import { cx } from '../design/cx';
import { Skeleton, SkeletonText } from '../design/Skeleton';
import { CandidateButton, SurfaceCard } from '../design/candidate';
import { figureToneClass, ratingFamily } from '../design/tones';
import {
  CandidateScorecard,
  CandidateScorecardNarrative,
  CandidateScorecardRoleFit,
} from './CandidateScorecard';
import { CandidateScorecardV2 } from './CandidateScorecardV2';
import { ashbyLifecycleLabel } from './AshbyWorkflowCard';
import { EvidenceHoldNotice } from './EvidenceHoldNotice';
import { HeaderRatings, HeaderRatingsReserve, showsHeaderRatings } from './HeaderRatings';
import { RecordingPlayer } from './RecordingPlayer';
import type { RecordingPlayerHandle, RecordingPlayerStatus } from './RecordingPlayer';
import { FromTheResume, ReviewScorecard, metricDisplayName, weakestMetric } from './ReviewScorecard';
import { ReviewCallStripLegend } from '../recording/ReviewCallStrip';
import { ReviewTape } from './ReviewTape';
import type { ReviewTapeHandle } from './ReviewTape';
import { SeekableTranscript } from './SeekableTranscript';
import { ReviewNotes } from '../r1-review/ReviewNotes';
import { createNoteKeeper } from '../r1-review/noteKeeper';
import { useSessionNotes } from '../review/useSessionNotes';
import { attemptNotes, noteMediaMs } from '../../lib/r1-review';
import { clockText } from '../../lib/r1-recording';
import type { ConsentFold, TranscriptReveal, TurnEvidence } from './SeekableTranscript';
import { SessionLegRow } from './SessionLegRow';
import {
  buildReviewRows,
  consentSummary,
  dropWords,
  legAxisStartSec,
  legGaps,
  legTalkLimits,
  seekTargetAt,
  timelineBaseMs,
  timelineEnds,
} from './reviewTimeline';
import type { SeekTarget } from './reviewTimeline';
import { stripAlternative, stripEndSec, stripSegments, stripTalk, timecode } from '../recording/callStripGeometry';
import {
  FIRST_TURN_ESTIMATE_NOTE,
  PHONE_HIGHLIGHT_TOLERANCE_SEC,
  activeTurnAt,
  activeTurnIn,
  clockLegIndex,
  groupTurnsByLeg,
  legConsentTag,
  legNoAudioLabel,
  legPlayable,
  legRecordingShown,
  legTitle,
  legUnseekableReason,
  reconnectedLegs,
  sessionLengthLabel,
  sessionRecordingKept,
  sessionUnseekableReason,
  sortLegs,
} from './sessionLegs';
import type { LegGroup, LegSeekMode } from './sessionLegs';
import { ashbyLifecycleTone, formatDurationSec } from './status';
import { formatDateTime } from '../../lib/datetime';
import { isEvidenceInsufficient, isResultDisowned } from '../../lib/evidence-hold';
import { buildEvidence } from '../../lib/evidence-quotes';
import type { PlacedQuote } from '../../lib/evidence-quotes';
import { formatIstDateTime, formatIstTime, istDateOf } from '../../lib/ist-datetime';
import { latestScreeningAssessment } from '../../lib/latest-screening-assessment';
import { sessionModeLabel } from '../../lib/session-mode';
import { useSpaceToggle } from '../../lib/space-toggle';
import { drawnScale } from '../../lib/drawn-scale';
import { AI_SPEAKER_LABEL, presentTranscriptTurn } from '../../lib/transcript-presentation';
import { finiteNumber, readRoleScorecard } from '../session/scorecard-read';

/** The player's own words, unchanged: recording wording does not move without Legal. */
const RECORDING_NOTE = 'Recording loads on request; the link expires automatically.';

/** The session recording among the files the tape can be waiting on. A leg is its own id. */
const SESSION_FILE = 'session';
const NOTHING_ASKED: RecordingPlayerStatus = { phase: 'idle', message: null };

/** One leg page is plenty (a session has a handful of legs); follow a few. */
const LEG_PAGE_SIZE = 50;
const LEG_PAGES_MAX = 4;

type LegsState =
  | { sessionId: string; status: 'loading' }
  | { sessionId: string; status: 'ready'; legs: CandidatePhoneAttempt[] }
  | { sessionId: string; status: 'error' };

/** `legIndex`, or -1 for the "no timing" bucket. */
const groupKey = (g: LegGroup) => g.legIndex ?? -1;

/** A press inside the reasoning pane, and where things stood before it. `closing`: the rows it holds. */
interface PaneHold {
  control: HTMLElement;
  top: number;
  scrollTop: number;
  closing: readonly string[];
}

/** Whether the pane scrolls on its own. Since 2026-12-08 it does not: the page scrolls, and the hold follows the page. */
const scrollsOnItsOwn = (pane: HTMLElement): boolean => {
  const overflow = getComputedStyle(pane).overflowY;
  return overflow === 'auto' || overflow === 'scroll';
};

/**
 * The two panes stand side by side (the `lg` breakpoint, 1024px). Then a press in the recommendation is held
 * where it was pressed and the transcript box answers it on its own; stacked, the transcript is below, so
 * the press brings its row into the window instead and holds nothing. False where it cannot be asked.
 */
const panesSideBySide = (): boolean =>
  typeof window.matchMedia === 'function' && window.matchMedia('(min-width: 1024px)').matches;

/** Where a control stands in what scrolls: the pane when it scrolls on its own, else the window. */
const topInPane = (control: HTMLElement, pane: HTMLElement): number =>
  control.getBoundingClientRect().top - (scrollsOnItsOwn(pane) ? pane.getBoundingClientRect().top : 0);

/** How far what scrolls is scrolled. */
const scrolledBy = (pane: HTMLElement): number => (scrollsOnItsOwn(pane) ? pane.scrollTop : window.scrollY);

/** Scroll what scrolls, the pane or the page, by `delta` px. */
const scrollPaneBy = (pane: HTMLElement, delta: number): void => {
  // `delta` is in the window's pixels; a pane scrolls in its own (`drawnScale`), the window in the window's.
  if (scrollsOnItsOwn(pane)) pane.scrollTop += delta / drawnScale(pane);
  else window.scrollBy?.(0, delta);
};

export interface TranscriptionSyncWorkspaceProps {
  sessions: Session[];
  assessments: Assessment[];
  blocked: boolean;
  /**
   * M013 S02: the candidate whose phone legs to list (`/phone-attempts`
   * filtered to the selected session). Every page passes it: without it a phone
   * turn has no place in a file, and neither the bar nor Play can seek.
   */
  candidateId?: string;
  /**
   * Shown under the empty state when no session has completed: the
   * candidate's per-call recordings (calls that ended early, including at the
   * consent step). A slot rather than a candidate id so this component stays
   * free of a second data path; the Ashby scoped page passes nothing and is
   * unchanged. The host shares one attempt list between this copy and the
   * Profile's, so the Phone screening tab never fetches it a second time.
   */
  callRecordings?: React.ReactNode;
  /**
   * False while this tab is hidden and its panel stays mounted. The header above changes height with
   * the tab, so the room left for the panes is measured again when it shows. Default true.
   */
  active?: boolean;
  /** The candidate's name, for the transcript's speaker column. */
  candidateName?: string | null;
  /**
   * The role's title for the log header. null when the host looked and could not resolve it; left out
   * by a host that has no way to look (the scoped Ashby page), which drops the cell.
   */
  roleTitle?: string | null;
  /**
   * The candidate's Ashby workflow for the log header. null only when the read says there is no link;
   * undefined while it is not known, reading or failed, which must never read as "Not linked".
   */
  ashbyWorkflow?: AshbyCandidateWorkflow | null;
  /** The parsed resume, for "From the resume" under the rubric. */
  resumeFacts?: CandidateResumeFacts | null;
  /**
   * Where the page's header keeps a place for the rating summary (`HeaderRatings`). This workspace holds
   * the scorecard, below the header in the tree, so the summary is portalled up with no second read. A
   * host that offers none, as the scoped Ashby page does, shows none.
   */
  ratingsSlot?: HTMLElement | null;
  /**
   * The reader chose another session in the picker: the host's review mark follows it. Not called for
   * the session the workspace opens on, which is `initialSessionId` when it can show it.
   */
  onSelectedSessionChange?: (sessionId: string | null) => void;
  /**
   * The session to open on when it is one the picker can show: the host's session under review (0171,
   * the latest phone scorecard's), so the transcript, the picker and the review mark name one screening.
   * Otherwise the newest completed one, as before.
   */
  initialSessionId?: string | null;
  /**
   * 0171: notes on the phone screening, beside the transcript ("Transcript | Notes"), as the R1 review's.
   * A host that passes nothing (the scoped Ashby page, or an API that does not answer phone notes) shows
   * the transcript alone, as before.
   */
  notes?: PhoneNotesOptions;
}

export interface PhoneNotesOptions {
  /** The person reading, to say You. */
  reviewerId: string | null;
  /** The rule of a note: an admin or an interviewer. A viewer reads. */
  mayAdd: boolean;
}

/** How the transcript names the candidate: their first name, or the plain word. */
function candidateFirstName(name: string | null | undefined): string {
  return name?.trim().split(/\s+/)[0] || 'Candidate';
}

/** The AI's red flags, or null when this row does not say. An absent list is not "none". */
function redFlagsOf(assessment: Assessment | null): string[] | null {
  const flags = assessment?.role_fit?.red_flags;
  return Array.isArray(flags) ? flags.filter((flag) => typeof flag === 'string' && flag.trim() !== '') : null;
}

/** Résumé conflicts, whether they arrive on the column or (rarely) inside raw. */
function resumeConflictsOf(a: Assessment): ResumeConflict[] {
  const raw = a.raw as { resume_conflicts?: ResumeConflict[] } | null | undefined;
  const list = a.resume_conflicts ?? raw?.resume_conflicts;
  return Array.isArray(list) ? list : [];
}

/**
 * "AI scorecard sent 11:58 IST", only over the session the write came from. A link holds one write, so
 * a re-screen or an older session on screen is not what reached Ashby. The write's own state is the
 * truth: since request 2A a thin call's card can reach Ashby, so a thin row whose write succeeded reads
 * "AI scorecard sent ... (for a thin call)": it names the call, not the card, because a few cards written
 * before 0114 graded calls carry no thin line. One with no succeeded write says nothing. It
 * gives the date too when the write did not land on the session's own day.
 */
function scorecardSentNote(
  write: AshbyCandidateWorkflowOperation | undefined,
  sessionCreatedAt: string | null | undefined,
  thin: boolean,
): string | null {
  if (!write || !sessionCreatedAt || write.state !== 'succeeded') return null;
  if (Date.parse(write.sessionCreatedAt ?? '') !== Date.parse(sessionCreatedAt)) return null;
  const mark = thin ? ' (for a thin call)' : '';
  if (!write.updatedAt) return `AI scorecard sent${mark}`;
  const sameDay = istDateOf(write.updatedAt) === istDateOf(sessionCreatedAt);
  return `AI scorecard sent ${sameDay ? formatIstTime(write.updatedAt) : formatIstDateTime(write.updatedAt)}${mark}`;
}

/** Null-safe: a role_fit worth rendering has at least one tag or a note. */
function roleFitHasContent(rf: RoleFitScore | null | undefined): boolean {
  if (!rf || typeof rf !== 'object') return false;
  const filled = (x: unknown) => Array.isArray(x) && x.length > 0;
  return (
    filled(rf.matched_skills) ||
    filled(rf.gaps) ||
    filled(rf.red_flags) ||
    (typeof rf.notes === 'string' && rf.notes.trim().length > 0)
  );
}

export function TranscriptionSyncWorkspace({
  sessions,
  assessments,
  blocked,
  candidateId,
  callRecordings,
  active = true,
  candidateName = null,
  roleTitle,
  ashbyWorkflow,
  resumeFacts = null,
  ratingsSlot = null,
  onSelectedSessionChange,
  initialSessionId = null,
  notes: notesOptions,
}: TranscriptionSyncWorkspaceProps) {
  const selectableSessions = useMemo(
    () => sessions.filter((s) => s.status === 'completed' && s.interview_round_id == null),
    [sessions],
  );

  /** The session to open on: the host's preferred one when the picker can show it, else the newest. */
  const openingSessionId =
    (initialSessionId && selectableSessions.some((s) => s.id === initialSessionId) ? initialSessionId : null)
    ?? selectableSessions[0]?.id
    ?? null;
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(() => openingSessionId);
  const [transcript, setTranscript] = useState<TranscriptLine[]>([]);
  const [sessionAssessment, setSessionAssessment] = useState<Assessment | null>(null);
  const [loadedSession, setLoadedSession] = useState<Session | null>(null);
  // Which session the transcript state belongs to, once its read has answered.
  const [settledSessionId, setSettledSessionId] = useState<string | null>(null);
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [transcriptError, setTranscriptError] = useState<string | null>(null);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [activeTurnIndex, setActiveTurnIndex] = useState<number | null>(null);
  // The evidence number that was cued. It stays pressed while its turn is the active one.
  const [activeEvidence, setActiveEvidence] = useState<number | null>(null);
  // True while the active row is only where Review opened: nothing is playing, so nothing is said.
  const [quietCue, setQuietCue] = useState(false);
  const [openMetrics, setOpenMetrics] = useState<ReadonlySet<string>>(() => new Set());
  const [consentOpen, setConsentOpen] = useState(false);
  const [playing, setPlaying] = useState(false);
  // Each new value brings the active row into view, whether or not the row changed.
  const [reveal, setReveal] = useState<TranscriptReveal>({ seq: 0, intoWindow: false });
  const bringRowIntoView = useCallback((intoWindow: boolean) => {
    setReveal((current) => ({ seq: current.seq + 1, intoWindow }));
  }, []);
  // Counts evidence presses: the one thing that moves the reasoning pane.
  const [quotePress, setQuotePress] = useState(0);
  // A press whose closing rows had to reopen: where the pane goes back to, once they have.
  const [reopened, setReopened] = useState<{ scrollTop: number } | null>(null);
  // What each recording is doing, and the one the tape speaks for.
  const [fileStatus, setFileStatus] = useState<Readonly<Record<string, RecordingPlayerStatus>>>({});
  const [tapeFile, setTapeFile] = useState<string | null>(null);

  // refreshKey counter for retry — changing it re-triggers the effect
  const [refreshKey, setRefreshKey] = useState(0);

  const playerRef = useRef<RecordingPlayerHandle>(null);
  const tapeRef = useRef<ReviewTapeHandle>(null);
  // Where "Play from" starts: the cued moment, or the playhead once it has moved. `named`: it can say so.
  // `approximate`: the moment was placed by an estimate, and says "≈".
  const playFromRef = useRef<{ sec: number; target: SeekTarget | null; named: boolean; approximate: boolean }>({
    sec: 0,
    target: null,
    named: false,
    approximate: false,
  });
  // True while the strip is being dragged: the audio's reports must not move the playhead under the pointer.
  const scrubbingRef = useRef(false);
  // The file a cue is waiting to hear from: a leg id, null for the session recording, false for none
  // (the cued moment has no audio). See the file header.
  const cueWaitRef = useRef<{ file: string | null | false } | null>(null);
  const playingLegRef = useRef<string | null>(null);
  // What Review has already opened cued, so a re-render never cues it again. See `openKey`.
  const openedOnRef = useRef<string | null>(null);
  // The rows a cue opened, for the next cue to close. A row opened with its arrow is never here.
  const cueOpenedRef = useRef(new Set<string>());
  const paneHoldRef = useRef<PaneHold | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const transcriptPaneRef = useRef<HTMLDivElement | null>(null);
  const reasoningPaneRef = useRef<HTMLDivElement | null>(null);
  const transcriptHeadingId = useId();
  const sessionLabelId = useId();

  const selectedSession = useMemo(
    () => selectableSessions.find((s) => s.id === selectedSessionId) ?? null,
    [selectableSessions, selectedSessionId],
  );


  // 0171: the phone screening's notes. One keeper for the page, so a draft or a save on its way outlives a
  // switch of session, as the R1 review's does.
  const notesEnabled = notesOptions !== undefined && candidateId !== undefined;
  const [sideTab, setSideTab] = useState<'transcript' | 'notes'>('transcript');
  const noteKeeper = useMemo(() => createNoteKeeper(), []);
  const noteClockRef = useRef<HTMLSpanElement | null>(null);
  const { state: sessionNotes, retry: readNotesAgain } = useSessionNotes(notesEnabled ? selectedSessionId : null, noteKeeper);
  const shownNotes = useMemo(
    () => (sessionNotes.status === 'ready' && selectedSessionId ? attemptNotes(sessionNotes.notes, selectedSessionId) : null),
    [sessionNotes, selectedSessionId],
  );

  // Load transcript + assessment + session meta when session/refreshKey changes
  const loadTranscript = useCallback((sessionId: string) => {
    let cancelled = false;
    setTranscriptLoading(true);
    setTranscriptError(null);
    setPermissionDenied(false);
    setTranscript([]);
    setSessionAssessment(null);
    setLoadedSession(null);
    setActiveTurnIndex(null);
    setActiveEvidence(null);
    setQuietCue(false);
    setConsentOpen(false);
    setOpenMetrics(new Set());
    cueOpenedRef.current.clear();
    paneHoldRef.current = null;
    setPlaying(false);
    setTapeFile(null);
    playingLegRef.current = null;
    openedOnRef.current = null;
    playFromRef.current = { sec: 0, target: null, named: false, approximate: false };
    scrubbingRef.current = false;
    cueWaitRef.current = null;

    api
      .getSession(sessionId)
      .then((detail) => {
        if (cancelled) return;
        setTranscript(detail.transcript);
        setSessionAssessment(detail.assessment ?? null);
        setLoadedSession(detail.session ?? null);
        setSettledSessionId(sessionId);
        setTranscriptLoading(false);
      })
      .catch((e: ApiError) => {
        if (cancelled) return;
        // A staff viewer cannot read the per-session transcript; degrade
        // gracefully rather than surfacing a raw error.
        if (e.status === 403) {
          setPermissionDenied(true);
          setTranscriptLoading(false);
          return;
        }
        setTranscriptError(e.message || 'Failed to load transcript');
        setTranscriptLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  // If the sessions prop changes (candidate reload) and the selected session
  // is no longer completable, fall back to the first available one so the
  // <select> never shows a blank value and the effect never fetches a session
  // that has vanished from the list.
  useEffect(() => {
    const stillPresent =
      selectedSessionId != null && selectableSessions.some((s) => s.id === selectedSessionId);
    if (stillPresent) return;
    // Also covers mounting with zero completed sessions: the first one that
    // arrives later (a call that just finished) is adopted automatically.
    const next = openingSessionId;
    if (next !== selectedSessionId) setSelectedSessionId(next);
  }, [selectableSessions, selectedSessionId, openingSessionId]);

  useEffect(() => {
    if (!selectedSessionId) {
      setTranscript([]);
      setTranscriptError(null);
      setPermissionDenied(false);
      setActiveTurnIndex(null);
      return;
    }
    return loadTranscript(selectedSessionId);
  }, [selectedSessionId, refreshKey, loadTranscript]);

  /* ── Phone legs (M013 S02) ─────────────────────────────────── */

  const legsEnabled =
    !!candidateId &&
    selectedSession?.mode === 'live' &&
    typeof api.getCandidatePhoneAttempts === 'function';
  const [legsState, setLegsState] = useState<LegsState | null>(null);
  const [legsRefreshKey, setLegsRefreshKey] = useState(0);
  const legPlayers = useRef(new Map<string, RecordingPlayerHandle>());

  useEffect(() => {
    if (!legsEnabled || !candidateId || !selectedSessionId) {
      setLegsState(null);
      return;
    }
    let cancelled = false;
    const sessionId = selectedSessionId;
    setLegsState({ sessionId, status: 'loading' });
    (async () => {
      const all: CandidatePhoneAttempt[] = [];
      let before: string | undefined;
      for (let page = 0; page < LEG_PAGES_MAX; page++) {
        const res = await api.getCandidatePhoneAttempts(candidateId, before, {
          sessionId,
          limit: LEG_PAGE_SIZE,
        });
        all.push(...res.attempts);
        if (!res.next_cursor) break;
        before = res.next_cursor;
      }
      return all;
    })()
      .then((all) => {
        if (!cancelled) setLegsState({ sessionId, status: 'ready', legs: sortLegs(all) });
      })
      .catch(() => {
        if (!cancelled) setLegsState({ sessionId, status: 'error' });
      });
    return () => {
      cancelled = true;
    };
  }, [legsEnabled, candidateId, selectedSessionId, legsRefreshKey]);

  // The legs of THIS session only: a response for the previous selection is
  // never shown against the next one.
  const currentLegs = legsState && legsState.sessionId === selectedSessionId ? legsState : null;
  const legsLoading = legsEnabled && (currentLegs === null || currentLegs.status === 'loading');
  const legsFailed = legsEnabled && currentLegs?.status === 'error';
  const legs = useMemo(
    () => (currentLegs?.status === 'ready' ? currentLegs.legs : []),
    [currentLegs],
  );
  const legsMode = legs.length > 0;
  const seekMode: LegSeekMode = legs.some(legPlayable) ? 'leg' : 'session';
  // The call t = 0 stands on: the calls before it are listed and play, and have no place on the strip.
  const clockLeg = useMemo(() => clockLegIndex(legs), [legs]);
  const reconnects = useMemo(() => reconnectedLegs(legs), [legs]);
  // The session player stays whenever no leg can be played (or there are no
  // legs to list): an egress-era session's recording lives on the session.
  const showSessionPlayer = !legsLoading && (!legsMode || seekMode === 'session');

  const legGroups = useMemo(
    () =>
      legsMode
        ? groupTurnsByLeg(transcript, legs, loadedSession?.recording_egress_started_at_ms, seekMode)
        : [],
    [legsMode, transcript, legs, loadedSession, seekMode],
  );

  const baseMs = useMemo(
    () => timelineBaseMs(legs, loadedSession?.recording_egress_started_at_ms, transcript),
    [legs, loadedSession, transcript],
  );

  // The calls were read and there are none, on a live call: the session's own row is what is left. When
  // it keeps its recording, the turns play from it, placed from the first turn; when it does not, they
  // say why in the words a call's would.
  const legsReadEmpty =
    legsEnabled && currentLegs?.status === 'ready' && currentLegs.legs.length === 0 && selectedSession?.mode === 'live';
  const sessionFileEstimate = legsReadEmpty && sessionRecordingKept(loadedSession);

  /* ── The one clock, the evidence and the cue ────────────────────── */

  const rows = useMemo(
    () => buildReviewRows({ transcript, legs, groups: legGroups, seekMode, baseMs, sessionFileEstimate }),
    [transcript, legs, legGroups, seekMode, baseMs, sessionFileEstimate],
  );

  // With no calls, the session recording's offsets: a turn's own, or the estimate.
  const turnStarts = useMemo(
    () => rows.map((row) => (row.target && row.target.legId === null ? row.target.offsetSec : null)),
    [rows],
  );
  // Turns with only their stamps, on a session whose recording is gone or withheld: they say why.
  const sessionFileWithheld =
    legsReadEmpty
    && loadedSession !== null
    && !sessionRecordingKept(loadedSession)
    && rows.some((row) => row.approximate && row.atSec !== null);
  // The flat transcript seeks by offset, so an estimated turn carries its estimate as one.
  const flatTranscript = useMemo(
    () =>
      sessionFileEstimate
        ? transcript.map((turn, index) => {
            const target = rows[index]?.target;
            return turn.start_offset_sec != null || !target ? turn : { ...turn, start_offset_sec: target.offsetSec };
          })
        : transcript,
    [sessionFileEstimate, transcript, rows],
  );
  // The words over the flat transcript: the estimate, or why the turns cannot play.
  const flatNote = sessionFileEstimate && rows.some((row) => row.approximate && row.target !== null)
    ? FIRST_TURN_ESTIMATE_NOTE
    : sessionFileWithheld
      ? sessionUnseekableReason(loadedSession)
      : null;

  /** The tag of the call a target plays, in the words the call's own row uses. */
  const consentTagOn = useCallback(
    (target: SeekTarget | null) => {
      const leg = target?.legId ? legs.find((candidate) => candidate.id === target.legId) : undefined;
      return leg && legRecordingShown(leg) ? (legConsentTag(leg.consent_stage)?.label ?? null) : null;
    },
    [legs],
  );

  /**
   * Move the playhead and the clock, and remember where "Play from" now stands. A moment on a call before
   * t = 0 has no place on the strip, so the tape stands at its start and "Play" names no moment there:
   * reading that call's file onto the strip would light a time in the interview that nothing was said at.
   */
  const moveTape = useCallback(
    (sec: number | null, target: SeekTarget | null, approximate = false) => {
      const beforeClock = legs.slice(0, clockLeg).some((leg) => leg.id === target?.legId);
      const placed = sec !== null && !beforeClock;
      const at = placed ? sec : target ? 0 : playFromRef.current.sec;
      const named = placed && target !== null;
      const estimated = named && approximate;
      playFromRef.current = { sec: at, target, named, approximate: estimated };
      tapeRef.current?.setPosition(at, named, consentTagOn(target), estimated);
      // "Add note at m:ss" follows the playhead, written to the DOM as the tape's clock is (0171).
      if (noteClockRef.current) noteClockRef.current.textContent = clockText(at);
    },
    [legs, clockLeg, consentTagOn],
  );

  /** Where "Play" starts with nothing cued: a clip from before consent only if no other can play. */
  const playStart = useMemo(() => {
    const playable = legs.filter(legPlayable);
    const leg = playable.find((candidate) => candidate.consent_stage !== 'before_consent') ?? playable[0];
    if (!leg) return { sec: 0, target: { legId: null, offsetSec: 0 } };
    const sec = legAxisStartSec(leg, loadedSession?.recording_egress_started_at_ms, baseMs);
    return { sec, target: { legId: leg.id, offsetSec: 0 } };
  }, [legs, loadedSession, baseMs]);

  /** A file reported its position. True when that is left over from before a cue, and means nothing. */
  const reportIsStale = useCallback((file: string | null) => {
    const waiting = cueWaitRef.current;
    if (waiting === null) return false;
    if (waiting.file !== file) return true;
    cueWaitRef.current = null;
    return false;
  }, []);

  /** Something started playing. A cue waiting on a different file was overtaken by it. */
  const releaseCueFor = useCallback((file: string | null) => {
    if (cueWaitRef.current?.file !== file) cueWaitRef.current = null;
  }, []);

  /** A recording's state, from its player. A file that failed will never answer the cue. */
  const reportFile = useCallback((file: string, status: RecordingPlayerStatus) => {
    setFileStatus((known) => {
      const was = known[file];
      return was?.phase === status.phase && was.message === status.message ? known : { ...known, [file]: status };
    });
    if (status.message !== null && (cueWaitRef.current?.file ?? SESSION_FILE) === file) cueWaitRef.current = null;
  }, []);

  const handleSessionPlayState = useCallback(
    (sessionPlaying: boolean) => {
      setPlaying(sessionPlaying);
      if (!sessionPlaying) return;
      releaseCueFor(null);
      setTapeFile(SESSION_FILE);
    },
    [releaseCueFor],
  );

  const handleTimeUpdate = useCallback(
    (currentTime: number) => {
      if (scrubbingRef.current || reportIsStale(null)) return;
      setQuietCue(false);
      if (legsMode) {
        // Session seek mode: every group carries session offsets, so the
        // playing turn is the last one (in reading order) at or before t.
        let found: number | null = null;
        for (const g of legGroups) {
          const index = activeTurnIn(g.turns, currentTime);
          if (index !== null) found = g.turns[index].index;
        }
        setActiveTurnIndex(found);
        moveTape(currentTime, { legId: null, offsetSec: currentTime });
        return;
      }
      setActiveTurnIndex(activeTurnAt(turnStarts, currentTime, PHONE_HIGHLIGHT_TOLERANCE_SEC));
      moveTape(currentTime, { legId: null, offsetSec: currentTime });
    },
    [turnStarts, legsMode, legGroups, moveTape, reportIsStale],
  );

  /** A leg's playhead moved: highlight within that leg's group only, and read it onto the clock. */
  const handleLegTimeUpdate = useCallback(
    (legIndex: number, currentTime: number) => {
      const leg = legs[legIndex];
      if (scrubbingRef.current) return;
      if (leg && reportIsStale(leg.id)) return;
      setQuietCue(false);
      const group = legGroups.find((g) => g.legIndex === legIndex);
      const index = group ? activeTurnIn(group.turns, currentTime) : null;
      setActiveTurnIndex(group && index !== null ? group.turns[index].index : null);
      if (!leg) return;
      const startSec = legAxisStartSec(leg, loadedSession?.recording_egress_started_at_ms, baseMs);
      moveTape(startSec + currentTime, { legId: leg.id, offsetSec: currentTime });
    },
    [legGroups, legs, loadedSession, baseMs, moveTape, reportIsStale],
  );

  /** One leg plays at a time: starting one pauses the others. */
  const handleLegPlayState = useCallback(
    (legId: string, legPlaying: boolean) => {
      if (!legPlaying) {
        if (playingLegRef.current !== legId) return;
        playingLegRef.current = null;
        setPlaying(false);
        return;
      }
      releaseCueFor(legId);
      playingLegRef.current = legId;
      setPlaying(true);
      setTapeFile(legId);
      legPlayers.current.forEach((player, id) => {
        if (id !== legId) player.pause();
      });
    },
    [releaseCueFor],
  );

  /**
   * A file ran out. A cue still on its way outranks this (see the file header). The lit row stays: a
   * press on a file's last moment ends it at once, and must not unlight the moment that was pressed.
   */
  const handleFileEnded = useCallback(
    (legId: string | null) => {
      if (cueWaitRef.current !== null) return;
      const after = legs.findIndex((leg) => leg.id === legId);
      const next = after < 0 ? undefined : legs.slice(after + 1).find(legPlayable);
      if (next) {
        const startSec = legAxisStartSec(next, loadedSession?.recording_egress_started_at_ms, baseMs);
        moveTape(startSec, { legId: next.id, offsetSec: 0 });
      } else {
        moveTape(playStart.sec, playStart.target);
      }
    },
    [legs, loadedSession, baseMs, playStart, moveTape],
  );

  const handleTranscriptRetry = useCallback(() => {
    setRefreshKey((k) => k + 1);
  }, []);

  const handleSessionChange = useCallback((id: string) => {
    setSelectedSessionId(id || null);
    // The reader's choice: the host's review mark follows it (0171).
    onSelectedSessionChange?.(id || null);
  }, [onSelectedSessionChange]);

  // The scorecard shown is the selected session's own assessment when
  // available; for non-admins it falls back to the candidate's latest SCREENING
  // (the header's rule): "Latest scorecard" is never an R1 role-play result.
  // When the read failed the candidate payload still has the session's own row,
  // so a transcript that would not load does not take the scorecard with it.
  const latestScreening = latestScreeningAssessment(assessments, sessions);
  const ownAssessment = useMemo(
    () => assessments.find((a) => a.session_id != null && a.session_id === selectedSessionId) ?? null,
    [assessments, selectedSessionId],
  );
  const scorecardAssessment =
    sessionAssessment ?? (permissionDenied ? latestScreening : transcriptError ? ownAssessment : null);
  // The fallback row can be another call's, and must then never read as this one's.
  const otherCallScorecard =
    sessionAssessment === null && scorecardAssessment !== null && scorecardAssessment.session_id !== selectedSessionId;
  const scorecardHeld = isEvidenceInsufficient(scorecardAssessment);

  const reviewCard = useMemo(() => {
    if (blocked || !scorecardAssessment) return null;
    const card = readRoleScorecard(scorecardAssessment);
    if (!card) return null;
    return { ...card, metrics: card.metrics.map((m, i) => ({ ...m, name: metricDisplayName(m, i) })) };
  }, [blocked, scorecardAssessment]);

  // The header's rating summary, from the panel's own card and so behind its every rule. Another call's
  // scorecard is named as that in the panel, and the header has nowhere to say so, so it prints nothing.
  // A picked session's first render still holds the last one's row until its read starts: that is not
  // this session's either, however briefly.
  const ownScorecard =
    !otherCallScorecard && (sessionAssessment === null || settledSessionId === selectedSessionId);
  const headerCard = ownScorecard && reviewCard && showsHeaderRatings(reviewCard) ? reviewCard : null;
  // What the candidate payload says is coming, for the height alone: nothing is printed from it.
  const expectedCard = useMemo(() => {
    if (blocked || !ownAssessment) return null;
    const card = readRoleScorecard(ownAssessment);
    return card && showsHeaderRatings(card) ? card : null;
  }, [blocked, ownAssessment]);

  // A quote is placed only on the session it scored: a fallback row is another call's words.
  const placesQuotes = sessionAssessment !== null;
  const evidence = useMemo(
    () =>
      buildEvidence(
        reviewCard?.metrics ?? [],
        placesQuotes
          ? rows.map((r) => ({
              row: r.row,
              speaker: r.turn.speaker,
              text: r.turn.text,
              isGate: r.turn.is_gate === true,
              // Only for the order of the numbers: a call before t = 0 came first, with no time to give.
              atSec: r.legIndex !== null && r.legIndex < clockLeg ? 0 : r.atSec,
            }))
          : [],
      ),
    [reviewCard, placesQuotes, rows, clockLeg],
  );
  const quoteNamed = useCallback(
    (number: number) => evidence.placed.find((quote) => quote.number === number) ?? null,
    [evidence],
  );
  // Each number takes the family of the rating of the metric it cites. A held scorecard's stay ink.
  const familyOfMetric = useMemo(
    () =>
      new Map(
        (reviewCard?.metrics ?? []).map((metric) => [
          metric.id,
          scorecardHeld ? null : ratingFamily(finiteNumber(metric.score), reviewCard?.scoreScaleMax),
        ]),
      ),
    [reviewCard, scorecardHeld],
  );

  /** A placed quote's moment, printed the way its row prints it. */
  const momentOf = useCallback(
    (quote: PlacedQuote) => {
      const row = rows[quote.row];
      const approx = row?.approximate ? '≈' : '';
      return {
        turn: quote.row + 1,
        clock: row?.atSec == null ? null : `${approx}${timecode(row.atSec)}`,
        playable: row?.target != null,
      };
    },
    [rows],
  );

  /** Play a moment on the file it lives in. One call plays at a time. */
  const playTarget = useCallback((target: SeekTarget) => {
    setTapeFile(target.legId ?? SESSION_FILE);
    if (target.legId === null) {
      playerRef.current?.playFrom(target.offsetSec);
      return;
    }
    legPlayers.current.forEach((player, id) => {
      if (id !== target.legId) player.pause();
    });
    legPlayers.current.get(target.legId)?.playFrom(target.offsetSec);
  }, []);

  const handlePause = useCallback(() => {
    playerRef.current?.pause();
    legPlayers.current.forEach((player) => player.pause());
  }, []);

  /**
   * THE one way a moment is cued, for a tick, a quote button, a margin number or a timecode. Everything
   * the screen can show moves here, in this commit, before any audio answers: the playhead, the clock,
   * the active turn, the pressed quote and the pane. The recording is minted by this press if it has
   * to be. A row with nowhere to play still cues, and stops what was playing, which would otherwise
   * carry the screen straight back.
   */
  const cue = useCallback(
    (rowIndex: number, evidenceNumber: number | null, intoWindow = !panesSideBySide()) => {
      const row = rows[rowIndex];
      if (!row) return;
      setQuietCue(false);
      setActiveEvidence(evidenceNumber);
      setActiveTurnIndex(rowIndex);
      moveTape(row.atSec, row.target, row.approximate);
      bringRowIntoView(intoWindow);
      cueWaitRef.current = { file: row.target ? row.target.legId : false };
      if (row.target) playTarget(row.target);
      else handlePause();
    },
    [rows, moveTape, bringRowIntoView, playTarget, handlePause],
  );

  /** `pressed`: the control, when it stands in the reasoning pane and so must not move under the pointer. */
  const cueEvidence = useCallback(
    (number: number, pressed?: HTMLElement) => {
      const quote = quoteNamed(number);
      if (!quote) return;
      const cueOpened = cueOpenedRef.current;
      const closing = [...cueOpened].filter((id) => id !== quote.metricId);
      for (const id of closing) cueOpened.delete(id);
      if (!openMetrics.has(quote.metricId)) cueOpened.add(quote.metricId);
      const pane = reasoningPaneRef.current;
      const holds = Boolean(pressed && pane && (scrollsOnItsOwn(pane) || panesSideBySide()));
      // A press in the pane never brings its own quote into view. Stacked, it holds no row open either.
      paneHoldRef.current =
        pressed && pane
          ? {
              control: pressed,
              top: topInPane(pressed, pane),
              scrollTop: scrolledBy(pane),
              closing: holds ? closing : [],
            }
          : null;
      setOpenMetrics((open) => {
        const next = new Set(open);
        for (const id of closing) next.delete(id);
        return next.add(quote.metricId);
      });
      setQuotePress((count) => count + 1);
      // Side by side the transcript box stands beside the pane (sticky), so it answers in its own scroll and the
      // window stays. Stacked, the press brings its turn into the window.
      cue(quote.row, number, !holds && !panesSideBySide());
    },
    [quoteNamed, cue, openMetrics],
  );

  // What a press does to the reasoning pane. Only a press: Review opens with this pane at its top on the
  // recommendation, and playing leaves it where the reader left it. Keyboard focus never moves.
  //
  // A press inside the pane moves nothing in it, or a second press at the same spot would cue another
  // quote. Its quote is the control pressed, or in the row that just opened under it, so it is not brought
  // into view. Rows the press closed give back their height, and the page scrolls by it so the control
  // stays under the pointer: measured after they close, and before the paint, so a row that has to reopen
  // never shows. The pane no longer scrolls on its own (2026-12-08), so the page is what scrolls.
  //
  // A press from anywhere else, a tick or a margin number, brings its quote in, only as far as it needs.
  useLayoutEffect(() => {
    if (quotePress === 0 || activeEvidence === null) return;
    const hold = paneHoldRef.current;
    const pane = reasoningPaneRef.current;
    paneHoldRef.current = null;
    if (!pane) return;
    if (hold) {
      if (hold.closing.length === 0) return;
      const moved = () => topInPane(hold.control, pane) - hold.top;
      if (moved() !== 0) scrollPaneBy(pane, moved());
      if (Math.abs(moved()) >= 1) {
        // The pane ran out of room. They stay open until the next cue.
        for (const id of hold.closing) cueOpenedRef.current.add(id);
        setOpenMetrics((open) => new Set([...open, ...hold.closing]));
        setReopened({ scrollTop: hold.scrollTop });
      }
      return;
    }
    const quote = pane.querySelector<HTMLElement>(`[data-quote-button="${activeEvidence}"]`);
    if (!quote) return;
    const own = scrollsOnItsOwn(pane);
    // Side by side a press never scrolls the window: the quote's row is open, and the reader scrolls to it.
    if (!own && panesSideBySide()) return;
    // Stacked, the app bar sticks over the top of the page: the row's own scroll margin says where view starts.
    const row = quote.closest<HTMLElement>('[data-rubric-row]');
    // The scroll margin is in the row's own pixels and the boxes are on screen (`drawnScale`).
    const clearance = row ? (Number.parseFloat(getComputedStyle(row).scrollMarginTop) || 0) * drawnScale(row) : 0;
    const paneBox = own ? pane.getBoundingClientRect() : { top: clearance, bottom: window.innerHeight };
    const quoteBox = quote.getBoundingClientRect();
    if (quoteBox.top < paneBox.top) scrollPaneBy(pane, quoteBox.top - paneBox.top - 16);
    else if (quoteBox.bottom > paneBox.bottom) scrollPaneBy(pane, quoteBox.bottom - paneBox.bottom + 16);
    // Keyed on the press alone: what it reads changes for other reasons, and those must not scroll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quotePress]);

  useLayoutEffect(() => {
    if (reopened === null) return;
    const pane = reasoningPaneRef.current;
    if (!pane) return;
    if (scrollsOnItsOwn(pane)) pane.scrollTop = reopened.scrollTop;
    else window.scrollTo?.(window.scrollX, reopened.scrollTop);
  }, [reopened]);

  const handleToggleMetric = useCallback((metricId: string) => {
    // Touched by hand, a row is the reader's, and no cue closes it.
    cueOpenedRef.current.delete(metricId);
    setOpenMetrics((open) => {
      const next = new Set(open);
      if (!next.delete(metricId)) next.add(metricId);
      return next;
    });
  }, []);

  // A press in the header's summary. It opens the row the row's own toggle opens and stays open on a
  // second press, because a reader asking to see a row never wants it shut. It cues nothing: no audio, no
  // link minted, no moment pressed.
  const [ratingPress, setRatingPress] = useState<{ metricId: string } | null>(null);
  const handleOpenRating = useCallback((metricId: string) => {
    setOpenMetrics((open) => (open.has(metricId) ? open : new Set(open).add(metricId)));
    setRatingPress({ metricId });
  }, []);

  // In the commit, with the row already open. It moves only a row that is out of view: the page scrolls, and
  // the pane only if it ever scrolls on its own again. The app bar sticks over the top of
  // the page below `lg`, so a row under it is out of view too: the row's own scroll margin says how far down
  // view starts, and it is what `scrollIntoView` keeps clear.
  useLayoutEffect(() => {
    const pane = reasoningPaneRef.current;
    if (!ratingPress || !pane) return;
    const row = [...pane.querySelectorAll<HTMLElement>('[data-rubric-row]')].find(
      (candidate) => candidate.getAttribute('data-rubric-row') === ratingPress.metricId,
    );
    if (!row) return;
    const rowBox = row.getBoundingClientRect();
    if (pane.scrollHeight > pane.clientHeight) {
      const paneBox = pane.getBoundingClientRect();
      if (rowBox.top < paneBox.top || rowBox.bottom > paneBox.bottom) pane.scrollTop += (rowBox.top - paneBox.top - 16) / drawnScale(pane);
    } else {
      // The scroll margin is in the row's own pixels and the box is on screen: 16px drawn at 0.8 is 12.8.
      const clearance = (Number.parseFloat(getComputedStyle(row).scrollMarginTop) || 0) * drawnScale(row);
      if (rowBox.top < clearance || rowBox.bottom > window.innerHeight) row.scrollIntoView?.({ block: 'start' });
    }
    (row.querySelector<HTMLElement>('h4 button') ?? row).focus({ preventScroll: true });
  }, [ratingPress]);

  // Review opens cued on the weakest metric's first quote, as the sheet was left: nothing plays and
  // nothing is minted. In the commit, so the first paint is already there, and only once per session.
  // The calls arriving late (a Retry) open it again: the rows come back on another clock, and any target
  // left on the session recording would point at a player that has gone.
  const detailReady = settledSessionId === selectedSessionId && !transcriptLoading && !legsLoading;
  const openKey = `${selectedSessionId}:${legsMode}`;
  useLayoutEffect(() => {
    if (!detailReady || openedOnRef.current === openKey) return;
    openedOnRef.current = openKey;
    cueWaitRef.current = null;
    const weakest = reviewCard ? weakestMetric(reviewCard.metrics) : null;
    const first = weakest ? evidence.placed.find((quote) => quote.metricId === weakest.id) : null;
    const row = first ? rows[first.row] : null;
    if (!first || !row) {
      setActiveEvidence(null);
      setActiveTurnIndex(null);
      moveTape(0, null);
      return;
    }
    setQuietCue(true);
    setActiveEvidence(first.number);
    setActiveTurnIndex(first.row);
    moveTape(row.atSec, row.target, row.approximate);
    bringRowIntoView(false);
  }, [detailReady, openKey, reviewCard, evidence, rows, moveTape, bringRowIntoView]);

  // The strip. Only a phone session has one, and only when its turns have times.
  const speakers = useMemo(() => ({ bot: AI_SPEAKER_LABEL, candidate: candidateFirstName(candidateName) }), [candidateName]);
  // A line that was cut off is a turn the estimate overshoots, so each stops where its call stopped.
  const talkLimits = useMemo(
    () => legTalkLimits(legs, loadedSession?.recording_egress_started_at_ms, baseMs),
    [legs, loadedSession, baseMs],
  );
  const segments = useMemo(
    () =>
      stripSegments(
        rows.flatMap((r) =>
          r.atSec === null
            ? []
            : [
                {
                  speaker: r.turn.speaker === 'bot' ? ('ai' as const) : ('candidate' as const),
                  startSec: r.atSec,
                  text: presentTranscriptTurn(r.turn.speaker, r.turn.text).text,
                  gate: r.turn.is_gate === true,
                  limitSec: r.legIndex === null ? null : talkLimits[r.legIndex],
                },
              ],
        ),
      ),
    [rows, talkLimits],
  );
  const gaps = useMemo(() => legGaps(legs, baseMs), [legs, baseMs]);
  const drops = useMemo(() => gaps.filter((gap) => gap.dropped), [gaps]);
  const plainGaps = useMemo(() => gaps.filter((gap) => !gap.dropped), [gaps]);
  const knownEnds = useMemo(
    () => (legsMode ? timelineEnds(legs, loadedSession?.recording_egress_started_at_ms, baseMs) : []),
    [legsMode, legs, loadedSession, baseMs],
  );
  const endSec = useMemo(() => stripEndSec(segments, knownEnds), [segments, knownEnds]);
  // The strip ends on talk whose length is estimated, not on an end the call is known to have had.
  const endEstimated = knownEnds.length === 0 || endSec > Math.max(...knownEnds);
  const consent = useMemo(() => consentSummary(rows, legs), [rows, legs]);
  const consentAt = consent ? `${consent.approximate ? '≈' : ''}${timecode(consent.atSec)}` : null;
  // The strip leads with what is being read: the weakest metric's ticks and an open metric's. With no
  // scored metric nothing leads, so nothing steps back. A pressed tick stands on its own, in the strip.
  const weakestId = reviewCard ? (weakestMetric(reviewCard.metrics)?.id ?? null) : null;
  const ticks = useMemo(
    () =>
      evidence.placed.flatMap((quote) => {
        const at = rows[quote.row]?.atSec;
        if (at == null) return [];
        return [{
          number: quote.number,
          sec: at,
          label: `Evidence ${quote.number}: turn ${quote.row + 1} at ${rows[quote.row]?.approximate ? 'about ' : ''}${timecode(at)}, ${quote.metricName}`,
          family: familyOfMetric.get(quote.metricId) ?? null,
          quiet: weakestId !== null && quote.metricId !== weakestId && !openMetrics.has(quote.metricId),
        }];
      }),
    [evidence, rows, familyOfMetric, weakestId, openMetrics],
  );

  // Turns folded into the consent line, and how a row of a list finds its quotes.
  const evidenceIn = useCallback(
    (toListIndex: (row: number) => number) => {
      const byRow = new Map<number, TurnEvidence[]>();
      for (const quote of evidence.placed) {
        const index = toListIndex(quote.row);
        if (index < 0) continue;
        byRow.set(index, [
          ...(byRow.get(index) ?? []),
          {
            number: quote.number,
            metricName: quote.metricName,
            start: quote.start,
            end: quote.end,
            family: familyOfMetric.get(quote.metricId) ?? null,
          },
        ]);
      }
      return byRow;
    },
    [evidence, familyOfMetric],
  );

  const foldIn = (toListIndex: (row: number) => number): ConsentFold | null => {
    if (!consent || !consentAt || consentOpen) return null;
    const firstIndex = toListIndex(consent.firstRow);
    const lastIndex = toListIndex(consent.lastRow);
    if (firstIndex < 0 || lastIndex < 0) return null;
    const first = consent.firstRow + 1;
    const last = consent.lastRow + 1;
    return {
      firstIndex,
      lastIndex,
      line: `Consent given at ${consentAt}`,
      showLabel: `Show ${consent.count} ${consent.count === 1 ? 'turn' : 'turns'}`,
      atSec: rows[consent.firstRow]?.atSec ?? null,
      approximate: consent.approximate,
      turnsLabel: first === last ? `T${first}` : `T${first}–${last}`,
      onShow: () => setConsentOpen(true),
    };
  };

  // Opening the consent line takes the button that was pressed with it, so focus goes to the first turn:
  // its timecode, or on a call with no audio, which has none, the row itself.
  useLayoutEffect(() => {
    if (!consentOpen || !consent) return;
    const row = transcriptPaneRef.current?.querySelector<HTMLElement>(`[data-turn-row="${consent.firstRow + 1}"]`);
    (row?.querySelector<HTMLElement>('button') ?? row)?.focus({ preventScroll: true });
    // Only on the transition to open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [consentOpen]);

  // The quote stays pressed while its turn is the active one.
  const pressedEvidence =
    activeEvidence !== null && quoteNamed(activeEvidence)?.row === activeTurnIndex ? activeEvidence : null;

  const talk = useMemo(() => stripTalk(segments), [segments]);
  const dropForLeg = useMemo(() => new Map(drops.map((drop) => [drop.legIndex, drop])), [drops]);

  // Worker-era calls keep their audio per call, so with none playable and no session anchor there is no
  // file to ask for. A simulation never has one.
  const hasSessionFile =
    selectedSession?.mode !== 'simulation'
    && (!legsMode || loadedSession?.recording_egress_started_at_ms != null);
  const canPlay = seekMode === 'leg' || hasSessionFile;

  // The clock is the session recording's own, and it can play: an offset of the file, or the estimate.
  const sessionFileOnClock =
    seekMode === 'session' && hasSessionFile && rows.some((row) => row.target !== null && row.target.legId === null);
  /** The file and moment under a position on the strip, or null when nothing there can play. */
  const targetAt = useCallback(
    (sec: number) =>
      seekTargetAt(sec, {
        legs,
        seekMode,
        sessionAnchorMs: loadedSession?.recording_egress_started_at_ms,
        baseMs,
        sessionFileOnClock,
      }),
    [legs, seekMode, loadedSession, baseMs, sessionFileOnClock],
  );

  /**
   * Play follows the bar: the cued moment, else wherever the playhead stands. Only a tape that has not
   * moved from its start plays from where playing starts, which keeps a clip from before consent last.
   */
  const handlePlay = useCallback(() => {
    setQuietCue(false);
    const { sec, target } = playFromRef.current;
    const from = target ?? (sec > 0 ? targetAt(sec) : null);
    if (from) {
      playTarget(from);
      return;
    }
    moveTape(playStart.sec, playStart.target);
    playTarget(playStart.target);
  }, [playStart, moveTape, playTarget, targetAt]);

  const handleScrubbing = useCallback((active: boolean) => {
    scrubbingRef.current = active;
  }, []);

  // The space bar plays and pauses, as on any player (owner, 2026-12-08): the shared rules in
  // lib/space-toggle (a field keeps its space, and so does a control reached by the keyboard).
  useSpaceToggle(active && canPlay, () => {
    if (playing) handlePause();
    else handlePlay();
  });

  /**
   * A position chosen on the strip: a press, the end of a drag, or a key. It is a place in the file, so
   * the clock names it with no "≈". It lights the turn there and brings it into its pane, never the
   * window. A press or a drag plays from there, as a moment pressed anywhere else does (owner,
   * 2026-12-08): the recording is minted by that press if it has to be. A key moves the position only,
   * unless something is playing. A place with no audio stops what was playing.
   */
  const handleStripSeek = useCallback(
    (sec: number, via: 'pointer' | 'key' = 'pointer') => {
      scrubbingRef.current = false;
      const target = targetAt(sec);
      moveTape(sec, target);
      setActiveEvidence(null);
      setActiveTurnIndex(activeTurnAt(rows.map((row) => row.atSec), sec, PHONE_HIGHLIGHT_TOLERANCE_SEC));
      bringRowIntoView(false);
      // A key steps the position only, as it always has: a play per step would be noise. While something
      // plays, the audio follows the step.
      if (via === 'key' && !playing) {
        setQuietCue(true);
        return;
      }
      setQuietCue(false);
      cueWaitRef.current = { file: target ? target.legId : false };
      if (target) playTarget(target);
      else handlePause();
    },
    [targetAt, moveTape, rows, bringRowIntoView, playing, playTarget, handlePause],
  );

  const fileNamed = useCallback(
    (file: string | null) => (file === SESSION_FILE ? playerRef.current : file ? legPlayers.current.get(file) : null),
    [],
  );
  const handleTapeRetry = useCallback(() => void fileNamed(tapeFile)?.load(), [fileNamed, tapeFile]);
  const handleTapeRefresh = useCallback(() => fileNamed(tapeFile)?.refresh(), [fileNamed, tapeFile]);

  // The page scrolls at every width (2026-12-08); only the transcript has its own scroll area. A hidden tab
  // scrolls nothing, so a cue made while another tab is open reaches the transcript only when this one
  // shows, and that is watched here.
  const rootShownRef = useRef(false);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const measure = () => {
      const shown = root.getClientRects().length > 0;
      if (shown && !rootShownRef.current) bringRowIntoView(false);
      rootShownRef.current = shown;
    };
    measure();
    window.addEventListener('resize', measure);
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    observer?.observe(root);
    const sheet = root.closest('main');
    if (sheet) observer?.observe(sheet);
    // The header above can change height, which moves this box without resizing it: the summary takes a
    // line of its own, or the facts beside the name wrap.
    if (ratingsSlot?.parentElement) observer?.observe(ratingsSlot.parentElement);
    return () => {
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
    // `active`: the header above changes height with the tab.
  }, [selectableSessions.length, active, bringRowIntoView, ratingsSlot]);

  const turnCount = transcript.length;

  if (selectableSessions.length === 0) {
    return (
      <div className="space-y-4 sm:space-y-6">
        <div className="grid grid-cols-1 gap-4 sm:gap-6 lg:grid-cols-12 lg:items-start">
          <div className="min-w-0 space-y-4 sm:space-y-6 lg:col-span-7">
            <SurfaceCard className="p-4 sm:p-5">
              <h2 className="mb-1 text-section text-[var(--c-ink)]">
                Review workspace
              </h2>
              <p className="max-w-prose text-sm leading-relaxed text-[var(--c-ink-secondary)]">
                {callRecordings ? (
                  <>
                    No completed screening yet. Recordings of calls that ended
                    early are listed below; a completed screening shows its
                    transcript with synchronized playback and its scorecard here.
                  </>
                ) : (
                  <>
                    No completed sessions with recordings yet. Complete a live voice
                    screening to review the transcript with synchronized playback and
                    the session scorecard here.
                  </>
                )}
              </p>
            </SurfaceCard>
            {callRecordings}
            {!blocked && latestScreening && resumeConflictsOf(latestScreening).length > 0 && (
              <CandidateScorecardNarrative assessment={latestScreening} parts="conflicts" headingLevel={2} />
            )}
          </div>
          <div className="min-w-0 lg:col-span-5">
            <ScorecardBlock
              blocked={blocked}
              assessment={latestScreening}
              heading={latestScreening ? 'Latest scorecard' : undefined}
            />
          </div>
        </div>
        <ScorecardNarrative assessment={blocked ? null : latestScreening} conflicts={false} />
      </div>
    );
  }

  const options: ComboboxOption[] = selectableSessions.map((s) => ({
    // Named by WHEN and WHAT KIND, never by a uuid prefix: two sessions on one
    // day are told apart by their time and length. The value is an opaque key.
    value: s.id,
    label: [formatDateTime(s.created_at), sessionModeLabel(s.mode)]
      .filter(Boolean)
      .join(' · '),
    // M013 S02: a phone session reads its RECORDED total across its calls,
    // never `duration_sec` (which leaves out a dropped call whose end was not observed).
    description: sessionLengthLabel(s) ?? undefined,
  }));

  /* The strip and its transport. Always the same height, loading or not. */
  const tapeShown = !permissionDenied && !transcriptError && detailReady && segments.length > 0;
  // Nothing stands for the tape: the read failed, or the session settled with no times to draw.
  const noTape = permissionDenied || Boolean(transcriptError) || (detailReady && !tapeShown);

  const dropCount = drops.length;
  // The list row, never the loaded one: the recorded roll-ups are computed for the candidate read, and
  // GET /api/screening/:id sends the bare call_sessions row, which has none. The scoped Ashby read sends
  // bare rows too, so there the strip's own length stands in, marked as an estimate.
  const lengthWords = selectedSession ? sessionLengthLabel(selectedSession) : null;
  const lengthShown = lengthWords ?? (tapeShown ? `≈${formatDurationSec(endSec)}` : 'Not known');
  const dropNote =
    dropCount === 0 ? null : `line dropped ${dropCount === 1 ? 'once' : dropCount === 2 ? 'twice' : `${dropCount} times`}`;

  const scorecardSent = scorecardSentNote(
    ashbyWorkflow?.operations.find((op) => op.type === 'scorecard_write'),
    selectedSession?.created_at,
    scorecardHeld,
  );

  // The same word in the same family as the workflow card. Consent lines take no colour.
  const lifecycleTone = ashbyWorkflow ? ashbyLifecycleTone(ashbyWorkflow.lifecycle) : 'neutral';

  /* The log header: one ruled line of labelled cells, which wraps and is never cut. Each cell's rule
     stands before it, in the gap, and the list clips the rule of a cell that starts a line: a line
     that wraps never ends on a rule with nothing beside it. */
  const logHeader = (
    <div data-log-header="">
      <dl className="flex flex-col sm:flex-row sm:flex-wrap sm:gap-x-[2.0625rem] sm:overflow-x-clip">
        {roleTitle !== undefined && <LogCell label="Role">{roleTitle ?? 'Not available'}</LogCell>}
        <LogCell label="Screening" labelId={sessionLabelId}>
          {/* One session has nothing to choose between, so it is a line of text. Two or more are a
              picker: never the operating system's list, which is the control the owner screenshotted.
              It floats, or opening it would push the tape and both panes down the page. */}
          {options.length === 1 ? (
            <span data-session-text="">{options[0].label}</span>
          ) : (
            <Combobox
              id="sync-session-select"
              labelId={sessionLabelId}
              compact
              floating
              searchable={options.length > 6}
              value={selectedSessionId ?? ''}
              onChange={handleSessionChange}
              options={options}
              placeholder="Choose a session"
              searchLabel="Search sessions"
              listLabel="Sessions"
              noun={['session', 'sessions']}
            />
          )}
        </LogCell>
        {/* The tape's key and every AI turn print it, so only a page with no tape needs it here. */}
        {noTape && <LogCell label="Interviewer">{AI_SPEAKER_LABEL}</LogCell>}
        <LogCell label="Length">
          {lengthShown}
          {dropNote && <span className="text-ink-tertiary"> · {dropNote}</span>}
        </LogCell>
        <LogCell label="In Ashby">
          {ashbyWorkflow ? (
            <>
              <span className={lifecycleTone === 'neutral' ? undefined : figureToneClass(lifecycleTone)}>
                {ashbyLifecycleLabel(ashbyWorkflow.lifecycle)}
              </span>
              {scorecardSent && (
                <span className="text-ink-tertiary">
                  {' · '}
                  <span className="text-ready-text">{scorecardSent}</span>
                </span>
              )}
            </>
          ) : ashbyWorkflow === null ? (
            'Not linked'
          ) : (
            'Not available'
          )}
        </LogCell>
      </dl>
    </div>
  );

  // A cued moment with no audio says why, in the words its call's group already uses.
  const cuedRow = activeTurnIndex === null ? null : (rows[activeTurnIndex] ?? null);
  const silentLeg = cuedRow && cuedRow.target === null && cuedRow.legIndex !== null ? legs[cuedRow.legIndex] : null;
  const tape =
    noTape ? null : tapeShown ? (
      <ReviewTape
        key={selectedSessionId}
        ref={tapeRef}
        startSec={playFromRef.current.sec}
        startPlayable={playFromRef.current.named}
        startApproximate={playFromRef.current.approximate}
        startConsentTag={consentTagOn(playFromRef.current.target)}
        canPlay={canPlay}
        playing={playing}
        onPlay={handlePlay}
        onPause={handlePause}
        recording={tapeFile === null ? NOTHING_ASKED : (fileStatus[tapeFile] ?? NOTHING_ASKED)}
        onRetry={handleTapeRetry}
        onRefresh={handleTapeRefresh}
        segments={segments}
        endSec={endSec}
        drops={drops}
        gaps={plainGaps}
        ticks={ticks}
        notes={drops.map((drop) => ({ sec: drop.fromSec ?? drop.toSec, text: 'Line dropped' }))}
        activeTick={pressedEvidence}
        onTick={cueEvidence}
        onSeek={handleStripSeek}
        onScrubbing={handleScrubbing}
        aboutEnd={endEstimated}
        alternative={stripAlternative({
          endSec,
          calls: Math.max(1, legs.slice(clockLeg).filter((leg) => leg.connected_from ?? leg.answered_at).length),
          candidateName: speakers.candidate,
          talk,
          consentAt,
          drops,
          gaps: plainGaps,
          quotes: ticks.length,
          estimated: rows.some((row) => row.approximate),
        })}
        candidateName={speakers.candidate}
        candidateTalk={talk.candidateShare === null ? null : `≈${timecode(talk.candidateSec)} · ≈${talk.candidateShare}% of talk`}
        aiName={speakers.bot}
        aiTalk={talk.aiSec > 0 ? `≈${timecode(talk.aiSec)}` : null}
        note={
          !canPlay
            ? legNoAudioLabel(legs[0]?.recording.reason)
            : silentLeg
              ? legUnseekableReason(silentLeg)
              : sessionFileWithheld
                ? sessionUnseekableReason(loadedSession)
                : RECORDING_NOTE
        }
      />
    ) : (
      <TapePlaceholder candidateName={speakers.candidate} aiName={speakers.bot} />
    );

  // Stage 6: the session's only call, with a tape that can play it, folds its block to its first line.
  // Several calls, or no working tape, keep the full block: there its player is how a call is played.
  // The placeholder counts as the tape, so a block whose calls are read before the transcript is closed
  // from its first paint and never folds under the reader; it opens only if the read settles with no tape.
  const oneCall = legs.length === 1;
  const callFolds = oneCall && !noTape && canPlay;

  const players = (
    <div id="sync-workspace-player" className={cx('border-b border-rule px-4 empty:hidden', callFolds ? 'py-2' : 'py-3')}>
      {selectedSessionId && legsLoading && (
        <p className="text-label text-[var(--c-ink-secondary)]">Loading the calls in this session…</p>
      )}
      {selectedSessionId && legsMode && (
        /* Every leg of the session, in order, even when it completed. */
        <ol aria-label="Calls in this session" className="divide-y divide-[var(--c-border-light)]">
          {legs.map((leg, i) => (
            <SessionLegRow
              key={leg.id}
              ref={(handle) => {
                if (handle) legPlayers.current.set(leg.id, handle);
                else legPlayers.current.delete(leg.id);
              }}
              leg={leg}
              index={i}
              total={legs.length}
              reconnect={reconnects.has(i)}
              sessionId={selectedSessionId}
              onTimeUpdate={(t) => handleLegTimeUpdate(i, t)}
              onPlayState={(state) => handleLegPlayState(leg.id, state)}
              onEnded={() => handleFileEnded(leg.id)}
              onStatus={(status) => reportFile(leg.id, status)}
              tapeDriven={tapeShown}
              foldable={callFolds}
              beforeClock={i < clockLeg}
            />
          ))}
        </ol>
      )}
      {selectedSessionId && legsFailed && (
        <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1" role="alert">
          <p className="text-label text-[var(--c-ink-secondary)]">
            The calls in this session could not be listed. The session recording is below.
          </p>
          <button
            type="button"
            onClick={() => setLegsRefreshKey((k) => k + 1)}
            className="textlink text-xs font-medium text-[var(--c-accent)]"
          >
            Retry
          </button>
        </div>
      )}
      {selectedSessionId && showSessionPlayer && (
        <div className={legsMode ? 'mt-3 border-t border-[var(--c-border-light)] pt-3' : undefined}>
          {legsMode && (
            <p className="mb-1 text-xs text-[var(--c-ink-secondary)]">
              No call above can be played on its own; the session recording follows.
            </p>
          )}
          <RecordingPlayer
            ref={playerRef}
            sessionId={selectedSessionId}
            onTimeUpdate={handleTimeUpdate}
            onPlayState={handleSessionPlayState}
            onEnded={() => handleFileEnded(null)}
            onStatus={(status) => reportFile(SESSION_FILE, status)}
            tapeDriven={tapeShown}
          />
        </div>
      )}
    </div>
  );

  const flatEvidence = evidenceIn((row) => row);

  const transcriptRows =
    legsMode && !transcriptLoading && legGroups.length > 0 ? (
      /* Turns grouped by the call they were spoken in. */
      legGroups.map((group) => {
        const key = groupKey(group);
        const leg = group.legIndex === null ? null : legs[group.legIndex];
        const headingId = `${transcriptHeadingId}-leg-${key}`;
        const indexOf = (row: number) => group.turns.findIndex((t) => t.index === row);
        const drop = group.legIndex === null ? undefined : dropForLeg.get(group.legIndex);
        const activeHere = activeTurnIndex === null ? -1 : indexOf(activeTurnIndex);
        // On one call the call block above already prints this title, so here it names the group for a
        // screen reader only. A note about the call keeps its bar.
        const titleRepeats = oneCall && leg !== null;
        const notes = Boolean(drop) || group.approximate || Boolean(group.unseekableReason);
        return (
          <div key={key} role="group" aria-labelledby={headingId}>
            <div className={titleRepeats && !notes ? 'sr-only' : 'border-b border-rule bg-field px-4 py-1.5'}>
              <h3 id={headingId} className={cx('text-meta font-semibold text-ink-secondary', titleRepeats && 'sr-only')}>
                {leg && group.legIndex !== null
                  ? legTitle(group.legIndex, legs.length, reconnects.has(group.legIndex))
                  : 'Turns without timing'}
              </h3>
              {drop && <p className="text-meta text-ink-secondary">{dropWords(drop)}</p>}
              {group.approximate && (
                <p className="text-meta text-ink-secondary">
                  Times in this call (≈) are estimated from when it was answered.
                </p>
              )}
              {group.unseekableReason && <p className="text-meta text-ink-secondary">{group.unseekableReason}</p>}
            </div>
            <SeekableTranscript
              transcript={group.turns.map((t) => t.turn)}
              turnNumbers={group.turns.map((t) => t.index + 1)}
              activeTurnIndex={activeHere < 0 ? null : activeHere}
              onSeek={(_offset, index) => cue(group.turns[index].index, null)}
              recordingReady={true}
              approximateTiming={group.approximate}
              turnTimes={group.turns.map((t) => ({ sec: t.callSec, atMs: t.atMs }))}
              unseekableReason={group.unseekableReason}
              speakers={speakers}
              clock={group.turns.map((t) => rows[t.index]?.atSec)}
              evidence={evidenceIn(indexOf)}
              activeEvidence={pressedEvidence}
              onEvidence={cueEvidence}
              consent={foldIn(indexOf)}
              announce={!quietCue}
              reveal={reveal}
            />
          </div>
        );
      })
    ) : (
      <>
        {flatNote && !transcriptLoading && !legsLoading && (
          <div data-transcript-note="" className="border-b border-rule bg-field px-4 py-1.5">
            <p className="text-meta text-ink-secondary">{flatNote}</p>
          </div>
        )}
        <SeekableTranscript
          transcript={flatTranscript}
          activeTurnIndex={activeTurnIndex}
          onSeek={(_offset, index) => cue(index, null)}
          recordingReady={true}
          isLoading={transcriptLoading || legsLoading}
          onRetry={handleTranscriptRetry}
          speakers={speakers}
          clock={rows.map((row) => row.atSec)}
          approximateTiming={rows.some((row) => row.approximate)}
          unseekableReason={sessionFileWithheld ? sessionUnseekableReason(loadedSession) : null}
          evidence={flatEvidence}
          activeEvidence={pressedEvidence}
          onEvidence={cueEvidence}
          consent={foldIn((row) => row)}
          announce={!quietCue}
          reveal={reveal}
        />
      </>
    );

  const transcriptPane = transcriptError ? (
    <div className="px-6 py-5" role="alert">
      <h2 className="text-section text-ink">Transcript</h2>
      <p className="mt-1 text-sm text-ink-secondary">The transcript could not be loaded.</p>
      <CandidateButton variant="secondary" size="md" className="mt-3" onClick={handleTranscriptRetry}>
        Retry
      </CandidateButton>
    </div>
  ) : permissionDenied ? (
    <div className="px-6 py-5">
      <h2 className="mb-1 text-section text-[var(--c-ink)]">
        Transcript &amp; recording
      </h2>
      <p className="max-w-prose text-sm leading-relaxed text-[var(--c-ink-secondary)]">
        Detailed transcript playback and recording review require admin
        access.
        {otherCallScorecard && !blocked
          ? ' The latest scorecard is shown alongside.'
          : ' The session scorecard is shown alongside.'}
      </p>
    </div>
  ) : (
    <>
      {/* The sticky head stays over the rows as the pane scrolls. Quieter than the recommendation's: the
          transcript is the second pane (owner, 2026-12-08). */}
      {notesEnabled ? (
        <div role="tablist" aria-label="Transcript and notes" className="sticky top-0 z-10 flex items-end gap-5 border-b border-rule bg-paper px-4 pt-2">
          {(['transcript', 'notes'] as const).map((id) => {
            const selected = sideTab === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                id={`${transcriptHeadingId}-${id}-tab`}
                aria-selected={selected}
                aria-controls={`${transcriptHeadingId}-${id}`}
                tabIndex={selected ? 0 : -1}
                onClick={() => setSideTab(id)}
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                  event.preventDefault();
                  const next = id === 'transcript' ? 'notes' : 'transcript';
                  setSideTab(next);
                  document.getElementById(`${transcriptHeadingId}-${next}-tab`)?.focus();
                }}
                className={cx(
                  '-mb-px flex items-baseline gap-2 border-b-2 pb-1.5 text-label font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)]',
                  selected ? 'border-ink text-ink' : 'border-transparent text-ink-secondary hover:text-ink',
                )}
              >
                {id === 'transcript' ? 'Transcript' : 'Notes'}
                <span className="text-meta font-normal tabular-nums text-ink-tertiary">
                  {id === 'transcript'
                    ? `${turnCount} ${turnCount === 1 ? 'turn' : 'turns'}${legs.length > 1 ? ` · ${legs.length} calls` : ''}`
                    : shownNotes ? shownNotes.length : ''}
                </span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="sticky top-0 z-10 flex items-baseline gap-3 border-b border-rule bg-paper px-4 py-2">
          <h2 id={transcriptHeadingId} className="text-label font-medium text-ink-secondary">
            Transcript
          </h2>
          <span className="text-meta tabular-nums text-ink-tertiary">
            {turnCount} {turnCount === 1 ? 'turn' : 'turns'}
            {legs.length > 1 ? ` · ${legs.length} calls` : ''}
          </span>
        </div>
      )}
      {/* The players stay mounted under Notes: switching tabs never stops a recording. */}
      {notesEnabled ? (
        <div
          id={`${transcriptHeadingId}-transcript`}
          role="tabpanel"
          aria-labelledby={`${transcriptHeadingId}-transcript-tab`}
          hidden={sideTab !== 'transcript'}
        >
          {players}
          {transcriptRows}
        </div>
      ) : (
        <>
          {players}
          {transcriptRows}
        </>
      )}
      {notesEnabled && selectedSessionId && (
        <div
          id={`${transcriptHeadingId}-notes`}
          role="tabpanel"
          aria-labelledby={`${transcriptHeadingId}-notes-tab`}
          hidden={sideTab !== 'notes'}
          className="pt-3"
        >
          <ReviewNotes
            notes={shownNotes}
            failed={sessionNotes.status === 'failed'}
            reviewerId={notesOptions!.reviewerId}
            mayAdd={notesOptions!.mayAdd}
            positionSec={tapeShown ? () => playFromRef.current.sec : null}
            clockRef={noteClockRef}
            cue={null}
            sessionId={selectedSessionId}
            keeper={noteKeeper}
            onSeek={(sec) => handleStripSeek(sec, 'key')}
            onSend={(text, sec) =>
              api.addNote(candidateId!, text, sec === null
                ? { session_id: selectedSessionId }
                : { session_id: selectedSessionId, media_ms: noteMediaMs(sec) })}
            onRetry={readNotesAgain}
          />
        </div>
      )}
    </>
  );

  const reasoningPane = (
    <div className="space-y-4">
      {!blocked && <EvidenceHoldNotice assessment={scorecardAssessment} />}
      {reviewCard ? (
        <ReviewScorecard
          scorecard={reviewCard}
          evidence={evidence}
          momentOf={momentOf}
          activeEvidence={pressedEvidence}
          onCue={cueEvidence}
          openMetrics={openMetrics}
          onToggleMetric={handleToggleMetric}
          checks={otherCallScorecard ? [] : drops.map(dropWords)}
          redFlags={redFlagsOf(scorecardAssessment)}
          otherCall={otherCallScorecard}
          held={scorecardHeld}
        />
      ) : !detailReady && !transcriptError && !permissionDenied && !blocked ? (
        <div role="status" aria-label="Loading the scorecard">
          <SkeletonText lines={12} gap={18} />
          <span className="sr-only">Loading the scorecard…</span>
        </div>
      ) : (
        <ScorecardBlock
          blocked={blocked}
          assessment={scorecardAssessment}
          heading={
            sessionAssessment
              ? 'Scorecard for this session'
              : permissionDenied && scorecardAssessment
                ? 'Latest scorecard'
                : undefined
          }
          // Empty copy only after the read succeeded: while it runs or when it
          // fails, "no scorecard" is a false statement beside a real score.
          emptyText={
            transcriptError
              ? "This scorecard couldn't load. Press Retry on the transcript."
              : undefined
          }
          holdNotice={false}
        />
      )}
      <ScorecardNarrative assessment={blocked ? null : scorecardAssessment} />
      <FromTheResume facts={resumeFacts} />
    </div>
  );

  // Only on the Phone screening tab: every panel stays mounted, and Profile has `HeaderScore`. While the
  // panel holds its skeleton the place is kept, blank, so the summary arriving does not move the panes.
  const reservedCard = !detailReady && !transcriptError && !permissionDenied ? expectedCard : null;
  const summaryCard = ratingsSlot && active ? (headerCard ?? reservedCard) : null;
  const headerRatings =
    ratingsSlot && summaryCard
      ? createPortal(
          headerCard ? (
            <HeaderRatings scorecard={headerCard} held={scorecardHeld} onOpen={handleOpenRating} />
          ) : (
            <HeaderRatingsReserve
              metrics={summaryCard.metrics.length}
              provisional={summaryCard.status === 'incomplete_evidence'}
            />
          ),
          ratingsSlot,
        )
      : null;

  return (
    <div
      ref={rootRef}
      data-review-workspace=""
      // One sheet that scrolls with the page, its blocks parted by space rather than rules (owner,
      // 2026-12-08): the log header, the tape, then the two panes. The tab panel above sets the 24px over it.
      className="flex flex-col gap-6"
    >
      {headerRatings}
      {logHeader}
      {tape}
      <nav aria-label="Skip to a pane" className="contents">
        <a
          href="#review-reasoning"
          className="sr-only focus:not-sr-only focus:my-1 focus:inline-block focus:text-meta focus:text-ink"
        >
          Skip to AI recommendation
        </a>
        <a
          href="#review-transcript"
          className="sr-only focus:not-sr-only focus:my-1 focus:inline-block focus:text-meta focus:text-ink"
        >
          Skip to transcript
        </a>
      </nav>
      {/* The recommendation leads, on the left and first on a phone; the transcript is the second pane, with
          its own scroll area so a long call never makes the page longer than the recommendation. `relative`
          on each pane: a visually hidden element inside one is absolutely positioned, and with no positioned
          ancestor it escapes the pane's clip and gives the page a scrollbar. */}
      <div className="mt-2 grid min-h-0 grid-cols-1 gap-8 lg:grid-cols-[minmax(0,58fr)_minmax(0,42fr)] lg:items-start">
        <div
          ref={reasoningPaneRef}
          id="review-reasoning"
          data-review-pane="reasoning"
          role="region"
          aria-label="AI recommendation"
          // Not a scroll area any more, so not a tab stop; the skip link still lands here.
          tabIndex={-1}
          className="relative min-w-0 pb-8 [overflow-anchor:none] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)]"
        >
          {reasoningPane}
        </div>
        <div
          ref={transcriptPaneRef}
          id="review-transcript"
          data-review-pane="transcript"
          role="region"
          aria-label="Transcript"
          tabIndex={0}
          // At most 36rem, so a long call never lengthens the page and a short one leaves no empty box. Side by
          // side it is sticky, so it stays in view while the recommendation scrolls and a press scrolls only it.
          // Never the page's scroll anchor: a sticky box moves as the recommendation grows, and the browser
          // would scroll the page to follow it.
          className="type-denser relative max-h-[36rem] [overflow-anchor:none] min-w-0 overflow-y-auto rounded-card border border-rule-2 bg-paper focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--c-accent)] lg:sticky lg:top-4 lg:max-h-[min(36rem,calc(100dvh/var(--app-zoom,1)-2rem))]"
        >
          {transcriptPane}
        </div>
      </div>
    </div>
  );
}

/* ── The log header's cell, the tape's placeholder ────────────────── */

function LogCell({ label, labelId, children }: { label: string; labelId?: string; children: ReactNode }) {
  return (
    // In the 33px gap the rule stands 16px from either value, as before; at the start of a line it falls
    // outside the list, which clips it.
    <div className="flex min-w-0 items-baseline gap-1.5 border-b border-rule py-1 last:border-b-0 sm:-ml-[1.0625rem] sm:border-b-0 sm:border-l sm:pl-4">
      <dt id={labelId} className="form-label whitespace-nowrap">
        {label}
      </dt>
      <dd className="min-w-0 text-sm text-ink">{children}</dd>
    </div>
  );
}

/**
 * The tape's own height, so nothing below it moves when the session arrives. Its top row wraps at some
 * widths, so the note and the key stand here too, unseen, and wrap at the same width.
 */
function TapePlaceholder({ candidateName, aiName }: { candidateName: string; aiName: string }) {
  return (
    <div aria-hidden="true" data-tape-placeholder="">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <p className="invisible min-w-40 flex-1 basis-0 text-meta">{RECORDING_NOTE}</p>
        <ReviewCallStripLegend
          className="invisible ml-auto"
          candidateName={candidateName}
          candidateTalk="≈00:00 · ≈00% of talk"
          aiName={aiName}
          aiTalk="≈00:00"
        />
      </div>
      <div className="mt-3 grid grid-cols-1 gap-y-2 sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-x-4 sm:gap-y-0">
        <div className="flex h-10 items-center gap-3 sm:mt-3.5">
          <Skeleton height={40} width={40} className="block rounded-full" />
          <Skeleton height={16} width={88} className="block" />
        </div>
        {/* The strip's own rows: the boxes (22), the bar (24), the axis (6 + 16). */}
        <div>
          <Skeleton height={24} width="100%" className="mt-[1.375rem] block" />
          <span className="mt-1.5 block h-4" />
        </div>
      </div>
    </div>
  );
}

/* ── Scorecard block ──────────────────────────────────────── */

function ScorecardNarrative({ assessment, conflicts = true }: {
  assessment: Assessment | null;
  /** False where the host has already placed the conflicts. */
  conflicts?: boolean;
}) {
  // v1 shows the full legacy narrative (résumé conflicts, role fit, summary).
  // A v2 (role-scorecard) row historically carried none of these; since the
  // scorer was extended it now ALSO persists résumé conflicts + role fit (the
  // v1-shaped columns), so those two sections are shown for a v2 row too —
  // gated on the data actually being present, and null-safe for older v2 rows
  // that predate the change. The 1–10 `summary` remains v1-only.
  if (!assessment) return null;
  const v2 = isAssessmentV2(assessment);
  return (
    <>
      {conflicts && resumeConflictsOf(assessment).length > 0 && (
        <CandidateScorecardNarrative assessment={assessment} parts="conflicts" headingLevel={2} />
      )}
      {!v2 && <CandidateScorecardRoleFit assessment={assessment} headingLevel={2} />}
      {v2 && roleFitHasContent(assessment.role_fit) && (
        <CandidateScorecardRoleFit assessment={assessment} supplementary headingLevel={2} />
      )}
      {!v2 && <CandidateScorecardNarrative assessment={assessment} parts="summary" headingLevel={2} />}
    </>
  );
}

function ScorecardBlock({
  blocked,
  assessment,
  heading,
  emptyText = 'No scorecard for this session yet. One is generated when a screening completes.',
  holdNotice = true,
}: {
  blocked: boolean;
  assessment: Assessment | null;
  heading?: string;
  /** What to say when there is no assessment to show. */
  emptyText?: string;
  /** False where the host has already shown it. */
  holdNotice?: boolean;
}) {
  const headingId = useId();
  // v2 (role-scorecard) assessments render the metric-based card; everything
  // else renders the legacy 1–10 card unchanged.
  const v2 = assessment ? readScorecardAssessmentV2(assessment) : null;
  // A plain section, not a card: the scorecard's own sections are the first
  // card level and their sunken blocks the second, so wrapping the whole
  // thing in another card would make three — the nesting the owner flagged.
  return (
    <section aria-labelledby={headingId}>
      <h2
        id={headingId}
        className="mb-3 text-section text-[var(--c-ink)]"
      >
        {heading ?? 'Scorecard'}
      </h2>
      {/* C3: a scorecard held for thin interview evidence says so first. */}
      {!blocked && holdNotice && <EvidenceHoldNotice assessment={assessment} />}
      {blocked ? (
        <p className="max-w-prose text-sm leading-relaxed text-[var(--c-ink-secondary)]">
          Scorecards are suppressed while an appeal is under review.
        </p>
      ) : v2 ? (
        <CandidateScorecardV2 scorecard={v2} held={isResultDisowned(assessment)} />
      ) : assessment ? (
        <CandidateScorecard assessment={assessment} narrative="none" roleFit="none" />
      ) : (
        <p className="max-w-prose text-sm leading-relaxed text-[var(--c-ink-secondary)]">
          {emptyText}
        </p>
      )}
    </section>
  );
}
