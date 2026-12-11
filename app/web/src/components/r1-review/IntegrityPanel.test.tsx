/**
 * M044: the Integrity tab on its own. Its states, the structure a screen reader walks, every part of a
 * flag (sentence, origin, Lexy, frames, the moment, the decision) and the rules on colour and words.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { readR1Integrity } from '../../lib/r1-integrity';
import type { IntegrityRead, IntegrityReview } from '../../lib/r1-integrity';
import type { R1RecordingSummary, R1ReviewAttempt } from '../../lib/r1-types';
import { INTEGRITY_GUIDANCE, IntegrityPanel } from './IntegrityPanel';
import type { IntegrityLoad } from './IntegrityPanel';
import { NEVER_CONNECTED_HEALTH } from '../../test/integrity-fixtures';

const mockApi = vi.hoisted(() => ({
  getR1IntegrityFrame: vi.fn(),
  saveR1IntegrityReview: vi.fn(),
}));

vi.mock('../../api', () => ({
  api: mockApi,
  ApiError: class extends Error {
    status = 0;
  },
}));

const ROUND = '44444444-4444-4444-8444-444444444444';
const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '55555555-5555-4555-8555-555555555555';
const F1 = '22222222-2222-4222-8222-222222222222';
const F2 = '33333333-3333-4333-8333-333333333333';
const START = '2026-12-14T09:42:05.000Z';

const recording = (over: Partial<R1RecordingSummary> = {}): R1RecordingSummary => ({
  state: 'ready', reason: null, mode: 'single', has_video: true, started_at_ms: 1_800_000_000_000, duration_ms: 1_500_000,
  camera_off_ms: 0, degraded_at_ms: null, retention_until: '2027-02-01T00:00:00.000Z', deleted_at: null, ...over,
});

const attempt = (sessionId: string, over: Partial<R1ReviewAttempt> = {}): R1ReviewAttempt => ({
  session_id: sessionId, attempt_number: 1, counted: true, outcome: 'complete', recording: recording(), persona_id: 'p1', persona_label: 'P',
  learner_name: 'Priya Nair', session_status: 'completed', started_at: '2026-12-14T09:30:00.000Z', ended_at: '2026-12-14T09:55:00.000Z',
  consent_withdrawn: false, transcript_hidden: false, in_progress: false, turns: [], ...over,
});

const wireFlag = (over: Record<string, unknown> = {}) => ({
  flag_id: F1, rule_id: 'face_absent', engine: 'pb', origin: 'live', post_call_status: 'none', participant_role: 'candidate',
  started_at: START, ended_at: '2026-12-14T09:42:47.000Z', offset_ms: 723_000, offset_estimated: false, phase: 'icebreaker',
  excluded: false, calibrating: true, measured: { absent_ratio: 0.96, frame_coverage: 0.9, window_s: 5, duration_s: 42, ended_by: 'face_back' }, thresholds: { absent_s: 5 },
  evidence_frames: 3, interventions: [], review: null, ...over,
});

const HEALTH = {
  status: 'ended', call_s: 1440, live_watched_s: 1380, post_call: 'verified', post_call_video_s: 1440, post_call_audio_s: 1440,
  face_enrol: 'done', voice_enrol: 'done', cam_src_height_p50: 540, share_src_height_p50: 1080, stored_height: 720, prewake: 'ok',
};

const readOf = (flags: unknown[], over: Record<string, unknown> = {}, health: unknown = HEALTH): IntegrityRead =>
  readR1Integrity({ round_id: ROUND, can_review: true, attempts: [{ session_id: S1, health, flags }], ...over });

const ready = (read: IntegrityRead): IntegrityLoad => ({ status: 'ready', read });

interface Opened {
  onPlay: ReturnType<typeof vi.fn>;
  onRetry: ReturnType<typeof vi.fn>;
  announce: ReturnType<typeof vi.fn>;
  container: HTMLElement;
}

/** The panel with a parent that keeps a saved decision, as the page does. */
function open(load: IntegrityLoad, attempts: R1ReviewAttempt[] = [attempt(S1)]): Opened {
  const onPlay = vi.fn();
  const onRetry = vi.fn();
  const announce = vi.fn();
  function Host() {
    const [current, setCurrent] = useState(load);
    const saved = (flagId: string, review: IntegrityReview) =>
      setCurrent((value) =>
        value.status === 'ready' && value.read.state === 'ready'
          ? ready({
              ...value.read,
              attempts: value.read.attempts.map((entry) => ({
                ...entry,
                flags: entry.flags.map((flag) => (flag.flag_id === flagId ? { ...flag, review } : flag)),
              })),
            })
          : value,
      );
    return (
      <IntegrityPanel
        roundId={ROUND}
        load={current}
        attempts={attempts}
        labels={attempts.map((_, index) => `Attempt ${index + 1} (counted)`)}
        onRetry={onRetry}
        onPlay={onPlay}
        onReviewSaved={saved}
        announce={announce}
      />
    );
  }
  const { container } = render(<Host />);
  return { onPlay, onRetry, announce, container };
}

const card = (name: RegExp | string) => screen.getByRole('article', { name });

beforeEach(() => {
  mockApi.getR1IntegrityFrame.mockReset();
  mockApi.saveR1IntegrityReview.mockReset();
});

describe('the states', () => {
  it('loads, without a jump', () => {
    open({ status: 'loading' });
    expect(screen.getByRole('status', { name: 'Loading the integrity observations' })).toBeInTheDocument();
  });

  it('says a failed read and offers Try again', async () => {
    const { onRetry } = open({ status: 'error' });
    expect(screen.getByRole('alert')).toHaveTextContent('The integrity observations could not be loaded.');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('keeps a read on screen when a re-read failed, says it may be out of date, and offers Try again', async () => {
    const onRetry = vi.fn();
    render(
      <IntegrityPanel roundId={ROUND} load={ready(readOf([wireFlag()]))} stale attempts={[attempt(S1)]} labels={['Attempt 1 (counted)']}
        onRetry={onRetry} onPlay={vi.fn()} onReviewSaved={vi.fn()} announce={vi.fn()} />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('The integrity observations could not be refreshed, so they may be out of date.');
    expect(screen.getByRole('article')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('says an unreadable answer, rather than show part of it', () => {
    open(ready({ state: 'malformed' }));
    expect(screen.getByText(/could not be read, so none are shown/)).toBeInTheDocument();
    expect(screen.queryByRole('article')).not.toBeInTheDocument();
  });

  it('says nothing was observed', () => {
    open(ready(readOf([], {}, null)));
    expect(screen.getByText('Nothing was observed in this interview.')).toBeInTheDocument();
  });

  it('says nothing was flagged in an attempt that was watched', () => {
    open(ready(readOf([])));
    expect(screen.getByText('Nothing was flagged in this attempt.')).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Coverage of Attempt 1 (counted)' })).toHaveTextContent('Watched live 23 of 24 min.');
  });
});

describe('an attempt whose checks did not run (R32 `never_connected`)', () => {
  const NOT_RUN = 'The integrity checks did not run for this attempt, so there is nothing to review here.';

  it.each([
    ['nothing else reported', NEVER_CONNECTED_HEALTH],
    ['zeros and the after-call check off', { ...NEVER_CONNECTED_HEALTH, call_s: 1440, live_watched_s: 0, post_call: 'off' }],
  ])('is shown under its name with one plain line and nothing to act on (%s)', (_label, health) => {
    const { container } = open(ready(readOf([], {}, health)));
    const section = screen.getByRole('region', { name: 'Attempt 1 (counted)' });
    expect(within(section).getByRole('heading', { level: 2, name: 'Attempt 1 (counted)' })).toBeInTheDocument();
    expect(section).toHaveTextContent(new RegExp(`^Attempt 1 \\(counted\\)${NOT_RUN.replace(/[.()]/g, '\\$&')}$`));
    // No coverage, no flag list, no frames, no decision, no Play, and no "nothing was flagged" (it never looked).
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(screen.queryByRole('article')).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(screen.queryByRole('group')).not.toBeInTheDocument();
    expect(screen.queryByText('Nothing was flagged in this attempt.')).not.toBeInTheDocument();
    expect(screen.queryByText('Nothing was observed in this interview.')).not.toBeInTheDocument();
    // The guidance is about moments to watch and decide on: there are none.
    expect(screen.queryByText(INTEGRITY_GUIDANCE)).not.toBeInTheDocument();
    expect(container.textContent).not.toMatch(/never_connected|watcher|socket|candidate/i);
    expect(container.innerHTML).not.toMatch(/error|negative|danger|crimson|red-/);
  });

  it('leaves the other attempt exactly as it was, and counts nothing for this one', () => {
    open(
      ready(readR1Integrity({
        round_id: ROUND,
        can_review: true,
        attempts: [
          { session_id: S1, health: HEALTH, flags: [wireFlag()] },
          { session_id: S2, health: NEVER_CONNECTED_HEALTH, flags: [] },
        ],
      })),
      [attempt(S1), attempt(S2, { attempt_number: 2 })],
    );
    const first = screen.getByRole('region', { name: 'Attempt 1 (counted)' });
    const second = screen.getByRole('region', { name: 'Attempt 2 (counted)' });
    expect(within(first).getByText('1 observation.')).toBeInTheDocument();
    expect(within(first).getByRole('list', { name: 'Coverage of Attempt 1 (counted)' })).toHaveTextContent('Watched live 23 of 24 min.');
    expect(within(first).getAllByRole('article')).toHaveLength(1);
    expect(within(first).getAllByRole('radio')).toHaveLength(3);
    expect(screen.getByText(INTEGRITY_GUIDANCE)).toBeInTheDocument();
    expect(second).toHaveTextContent(NOT_RUN);
    expect(within(second).queryByText(/observation/)).not.toBeInTheDocument();
    expect(within(second).queryByRole('article')).not.toBeInTheDocument();
    expect(within(second).queryByRole('button')).not.toBeInTheDocument();
    // In the reading order: the first attempt, then the second's one line.
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows a flag the after-call check found as any other, saying the live checks did not run', () => {
    open(ready(readOf([wireFlag({ origin: 'post_call' })], {}, { ...NEVER_CONNECTED_HEALTH, call_s: 1440, post_call: 'verified', post_call_video_s: 1440 })));
    expect(screen.queryByText(NOT_RUN)).not.toBeInTheDocument();
    expect(screen.getByRole('article')).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Coverage of Attempt 1 (counted)' })).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Not watched live: the live checks did not run.',
      'Checked again after the call: 24 of 24 min.',
    ]);
  });

  it('has no axe violations', async () => {
    const { container } = open(ready(readOf([], {}, NEVER_CONNECTED_HEALTH)));
    await expect(container).toHaveNoViolations();
  });
});

describe('the page of observations', () => {
  it('opens with the guidance, says nothing changes a status or score, and explains Calibrating', () => {
    open(ready(readOf([wireFlag()])));
    expect(screen.getByText(INTEGRITY_GUIDANCE)).toBeInTheDocument();
    expect(INTEGRITY_GUIDANCE).toBe(
      'Automatic observations of camera and audio. They describe behaviour, not misconduct. Watch each moment before deciding.',
    );
    expect(screen.getByText('Nothing on this tab changes the candidate’s status or score.')).toBeInTheDocument();
    expect(screen.getByText(/^Calibrating: the limits for that check are still being tuned/)).toBeInTheDocument();
  });

  it('shows coverage in plain lines', () => {
    open(ready(readOf([wireFlag()])));
    const coverage = screen.getByRole('list', { name: 'Coverage of Attempt 1 (counted)' });
    expect(within(coverage).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Watched live 23 of 24 min.',
      'Checked again after the call: 24 of 24 min.',
      'Stored 720p. Camera source mostly 540p. Screen share source 1080p.',
    ]);
  });

  it('says, in the coverage, when the live checks were not confirmed ready before the interview started', () => {
    const { container } = open(ready(readOf([wireFlag()], {}, { ...HEALTH, prewake: 'failed' })));
    const coverage = screen.getByRole('list', { name: 'Coverage of Attempt 1 (counted)' });
    expect(within(coverage).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Watched live 23 of 24 min.',
      'The live checks were not confirmed ready before the interview started, so its first part may not have been watched live.',
      'Checked again after the call: 24 of 24 min.',
      'Stored 720p. Camera source mostly 540p. Screen share source 1080p.',
    ]);
    // Plain text in the list, in the same colour as every other coverage line: nothing alarming.
    expect(coverage.innerHTML).not.toMatch(/error|negative|danger|warning|crimson|red-/);
    // The observation is still shown in full under it.
    expect(screen.getByRole('article')).toBeInTheDocument();
    expect(coverage.compareDocumentPosition(screen.getByRole('article')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.textContent).not.toMatch(/prewake|watcher|wake/i);
  });

  it('lists observations oldest first, in an ordered list of named articles', () => {
    open(ready(readOf([
      wireFlag({ flag_id: F2, rule_id: 'faces_multiple', started_at: '2026-12-14T09:50:00.000Z', offset_ms: 1_198_000, measured: { faces_max: 2, duration_s: 14 } }),
      wireFlag(),
    ])));
    const list = screen.getByRole('list', { name: 'Observations in Attempt 1 (counted), oldest first' });
    expect(list.tagName).toBe('OL');
    const articles = within(list).getAllByRole('article');
    expect(articles.map((article) => article.getAttribute('aria-labelledby'))).toEqual(articles.map((article) => article.querySelector('h3')?.id));
    expect(articles[0]).toHaveAccessibleName('12:03, Face not in view');
    expect(articles[1]).toHaveAccessibleName('19:58, More than one face');
    expect(screen.getByText('2 observations.')).toBeInTheDocument();
  });

  it('names each attempt in the review’s order', () => {
    const read = readR1Integrity({
      can_review: true,
      attempts: [
        { session_id: S2, health: HEALTH, flags: [wireFlag({ flag_id: F2 })] },
        { session_id: S1, health: HEALTH, flags: [] },
      ],
    });
    open(ready(read), [attempt(S1), attempt(S2, { attempt_number: 2 })]);
    expect(screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent)).toEqual(['Attempt 1 (counted)', 'Attempt 2 (counted)']);
  });

  it('writes the flag: its sentence, where it came from, its phase and its tags', () => {
    open(ready(readOf([wireFlag({ origin: 'live', post_call_status: 'not_confirmed' })])));
    const flag = card('12:03, Face not in view');
    expect(flag).toHaveTextContent('No face was seen on the camera for 42 s. When it began, there was no face in 96% of the frames that arrived over 5 s, and 90% of the expected frames arrived. It ended when a face was back in view.');
    expect(flag).toHaveTextContent('Seen live. Not confirmed when checked again after the call. Phase: Icebreaker.');
    expect(within(flag).getByText('Calibrating')).toBeInTheDocument();
    expect(flag).toHaveTextContent('Lexy did not speak about this.');
  });

  it('marks an estimated moment with ≈ and says "about" to a screen reader', () => {
    open(ready(readOf([wireFlag({ offset_estimated: true })])));
    const flag = card('about 12:03, Face not in view');
    expect(within(flag).getByRole('heading')).toHaveTextContent('≈12:03');
    // The visible words are the button's name (WCAG 2.5.3 label in name).
    expect(within(flag).getByRole('button', { name: 'Play from about 12:00' })).toHaveTextContent(/^Play from about 12:00$/);
  });

  it('places a moment with no recording position by its India time, with no Play', () => {
    open(ready(readOf([wireFlag({ offset_ms: null })])));
    const flag = card(/Face not in view/);
    expect(within(flag).getByRole('heading')).toHaveTextContent('IST');
    expect(within(flag).queryByRole('button', { name: /Play from/ })).not.toBeInTheDocument();
    expect(flag).toHaveTextContent('This moment is not placed on the recording.');
  });

  it('collapses an observation during the briefing, and opens it on a press', async () => {
    open(ready(readOf([wireFlag({ rule_id: 'eyes_away_while_speaking', phase: 'transition', excluded: true })])));
    const flag = card(/Eyes away while answering/);
    expect(flag).toHaveTextContent('Not counted: during the briefing.');
    const toggle = within(flag).getByRole('button', { name: 'Show details' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(document.getElementById(toggle.getAttribute('aria-controls')!)).not.toBeVisible();
    expect(screen.getByText('0 observations, and 1 not counted.')).toBeInTheDocument();
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(flag).getByRole('button', { name: 'Hide details' })).toBe(toggle);
    expect(document.getElementById(toggle.getAttribute('aria-controls')!)).toBeVisible();
  });

  it('notes the scenario card beside a head flag in the role-play', () => {
    open(ready(readOf([wireFlag({ rule_id: 'head_turned_while_speaking', phase: 'roleplay', measured: { speech_s: 20, visible_s: 19, turned_s: 12, turned_ratio: 0.63, baseline: 'ready' } })])));
    expect(card(/Head turned while answering/)).toHaveTextContent('Lexy’s video showed a short scenario card at this point in the role-play.');
  });

  it('shows the fused same-person result, the weaker one as such, and what was measured under the watcher’s names', () => {
    // `measured` as the watcher sends it (app/r1-watch/README.md, ruling R25); thresholds at their defaults.
    open(ready(readOf([
      wireFlag({
        rule_id: 'voice_mismatch',
        measured: { sim_med: 0.21, sim_min: 0.12, bad_windows: 8, windows: 10, engine: 'ecapa', enrol: 'done', other_modality: 'differs', other_checks: 3, other_ok_ratio: 0 },
        thresholds: { sim: 0.3, bad: 8, window: 10, clear: 6 },
      }),
      wireFlag({
        flag_id: F2, rule_id: 'face_mismatch', started_at: '2026-12-14T09:44:00.000Z',
        measured: { sim_med: 0.18, sim_min: 0.1, bad_checks: 4, face_px_med: 142, gallery_n: 8, enrol: 'done', other_modality: 'matches', other_checks: 6, other_ok_ratio: 0.833 },
        thresholds: { sim: 0.3, bad: 4 },
      }),
    ])));
    const voice = card(/Voice differs from the start/);
    expect(within(voice).getByText('Voice and face both differ')).toBeInTheDocument();
    expect(voice).toHaveTextContent('It differed in 8 of the last 10 three-second stretches of speech. Similarity to the start of the call: median 0.21, lowest 0.12.');
    expect(voice).toHaveTextContent('voice and face both differ.');
    const face = card(/Face differs from the start/);
    expect(within(face).getByText('Only the face differs')).toBeInTheDocument();
    expect(face).toHaveTextContent('It began when 4 checks in a row differed.');
    expect(face).toHaveTextContent('only the face differs, which is a weaker result.');
  });

  it('says what Lexy did, her line, the routine check and what came after', () => {
    open(ready(readOf([
      wireFlag({
        rule_id: 'voice_mismatch',
        interventions: [{ outcome: 'spoken', spoken_at: '2026-12-14T09:42:12.000Z', neutral_answer_used: true, after_check: 'resolved', liveness_response: 'done' }],
      }),
    ])));
    const flag = card(/Voice differs from the start/);
    expect(flag).toHaveTextContent('Lexy spoke at 12:10.');
    expect(flag).toHaveTextContent('The candidate asked about it, and Lexy gave her routine answer once.');
    expect(flag).toHaveTextContent('Routine check: the head turned and came back, and a voice answered, within 15 s.');
    expect(flag).toHaveTextContent('After the routine check, the measurements matched the start of the call.');
    expect(flag).toHaveTextContent('Her line: “Before we go on, a quick routine check.');
  });

  it('says when Lexy said nothing, with no line', () => {
    open(ready(readOf([wireFlag({ interventions: [{ outcome: 'observe_only', spoken_at: null }] })])));
    const flag = card(/Face not in view/);
    expect(flag).toHaveTextContent('Lexy would have spoken here, but the checks were only observing, so she said nothing.');
    expect(flag).not.toHaveTextContent('Her line');
  });

  it('says nothing about Lexy for a rule she never speaks about', () => {
    open(ready(readOf([wireFlag({ rule_id: 'candidate_unclear', participant_role: 'provisional', measured: { humans: 3, guests: 2 } })])));
    expect(card(/Candidate not clear/)).not.toHaveTextContent('Lexy');
  });
});

describe('neutral by design', () => {
  it('draws no red and no word of guilt, whatever it shows', () => {
    const rules = ['face_absent', 'faces_multiple', 'still_face_in_view', 'head_turned_while_speaking', 'eyes_away_while_speaking',
      'speech_without_lip_movement', 'voice_mismatch', 'face_mismatch', 'identity_after_rejoin', 'candidate_unclear', 'participant_joined',
      'other_participant_speech'];
    const ids = rules.map((_, index) => `${String(index + 10).padStart(8, '0')}-0000-4000-8000-000000000000`);
    const { container } = open(ready(readOf(rules.map((rule_id, index) => wireFlag({
      rule_id, flag_id: ids[index], started_at: `2026-12-14T09:${String(10 + index).padStart(2, '0')}:00.000Z`,
      interventions: [{ outcome: 'spoken', spoken_at: null, after_check: 'persisted', liveness_response: 'not_done' }],
      review: { decision: 'concern', note: '', reviewer_label: 'You', at: START },
    })))));
    expect(screen.getAllByRole('article')).toHaveLength(12);
    expect(container.innerHTML).not.toMatch(/error|negative|danger|crimson|red-/);
    expect(container.textContent).not.toMatch(/\b(cheat\w*|suspicio\w*|fraud\w*|impersonat\w*|misconduct by|dishonest\w*|guilt\w*|caught)\b/i);
    expect(container.textContent).not.toMatch(/status (was|is) changed|score (was|is) changed|will change/i);
  });
});

describe('camera frames', () => {
  it('loads frames only on a press, with alt text that names the moment and never the person', async () => {
    mockApi.getR1IntegrityFrame.mockImplementation((_r: string, _f: string, n: number) =>
      Promise.resolve({ url: `https://storage.example/f${n}.jpg?sig=x`, expiresInSec: 300 }));
    open(ready(readOf([wireFlag()])));
    expect(mockApi.getR1IntegrityFrame).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Show 3 camera frames' }));
    const images = await screen.findAllByRole('img');
    expect(images.map((image) => image.getAttribute('alt'))).toEqual([
      'Camera frame 1 of 3 at 12:03',
      'Camera frame 2 of 3 at 12:03',
      'Camera frame 3 of 3 at 12:03',
    ]);
    expect(images[0]).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(mockApi.getR1IntegrityFrame.mock.calls).toEqual([[ROUND, F1, 1], [ROUND, F1, 2], [ROUND, F1, 3]]);
    // No link is ever printed.
    expect(document.body.textContent).not.toContain('storage.example');
    await userEvent.click(screen.getByRole('button', { name: 'Hide camera frames' }));
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });

  it('drops the frames when their links expire, and offers them again', async () => {
    // The link's own life (300 s) is jumped over on a fake clock that still moves with real time, so the
    // test never waits for it and never races it.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    mockApi.getR1IntegrityFrame.mockImplementation((_r: string, _f: string, n: number) =>
      n === 1 ? Promise.resolve({ url: 'https://storage.example/f.jpg', expiresInSec: 300 }) : Promise.reject(Object.assign(new Error('x'), { status: 404 })));
    open(ready(readOf([wireFlag({ evidence_frames: 1 })])));
    fireEvent.click(screen.getByRole('button', { name: 'Show the camera frame' }));
    expect(await screen.findByRole('img', { name: 'Camera frame 1 of 1 at 12:03' })).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(299_000);
    });
    expect(screen.getByRole('img')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(screen.getByText('The links to these camera frames have expired.')).toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show them again' }));
    expect(await screen.findByRole('img')).toBeInTheDocument();
    // All three stills are asked for each time: the mask may set any of them.
    expect(mockApi.getR1IntegrityFrame).toHaveBeenCalledTimes(6);
  });

  it('says a frame that could not be made, and drops one that is not there quietly', async () => {
    mockApi.getR1IntegrityFrame
      .mockResolvedValueOnce({ url: 'https://storage.example/1.jpg', expiresInSec: 300 })
      .mockRejectedValueOnce(Object.assign(new Error('x'), { status: 404 }))
      .mockRejectedValueOnce(Object.assign(new Error('x'), { status: 503 }));
    open(ready(readOf([wireFlag()])));
    await userEvent.click(screen.getByRole('button', { name: 'Show 3 camera frames' }));
    expect(await screen.findByText('Frame 2 of 2 could not be shown.')).toBeInTheDocument();
    expect(screen.getByRole('img')).toHaveAccessibleName('Camera frame 1 of 2 at 12:03');
    expect(screen.queryByText(/no longer available/)).not.toBeInTheDocument();
  });

  it('shows the stills a mask kept, in order, numbered as shown: mask 5 is stills 1 and 3 (S1)', async () => {
    // `evidence_frames` is the count of set bits, not the highest still: 2 here, with still 2 absent.
    mockApi.getR1IntegrityFrame.mockImplementation((_r: string, _f: string, n: number) =>
      n === 2 ? Promise.reject(Object.assign(new Error('x'), { status: 404 })) : Promise.resolve({ url: `https://storage.example/f${n}.jpg`, expiresInSec: 300 }));
    open(ready(readOf([wireFlag({ evidence_frames: 2 })])));
    await userEvent.click(screen.getByRole('button', { name: 'Show 2 camera frames' }));
    const images = await screen.findAllByRole('img');
    expect(mockApi.getR1IntegrityFrame.mock.calls).toEqual([[ROUND, F1, 1], [ROUND, F1, 2], [ROUND, F1, 3]]);
    expect(images.map((image) => image.getAttribute('src'))).toEqual(['https://storage.example/f1.jpg', 'https://storage.example/f3.jpg']);
    expect(images.map((image) => image.getAttribute('alt'))).toEqual(['Camera frame 1 of 2 at 12:03', 'Camera frame 2 of 2 at 12:03']);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/could not be shown|no longer available/)).not.toBeInTheDocument();
  });

  describe('the stills the API lists (R31 `evidence_frame_numbers`)', () => {
    const stillAt = (_r: string, _f: string, n: number) => Promise.resolve({ url: `https://storage.example/f${n}.jpg`, expiresInSec: 300 });

    it('asks for exactly the listed stills, and numbers them as shown', async () => {
      mockApi.getR1IntegrityFrame.mockImplementation(stillAt);
      open(ready(readOf([wireFlag({ evidence_frames: 2, evidence_frame_numbers: [1, 3] })])));
      await userEvent.click(screen.getByRole('button', { name: 'Show 2 camera frames' }));
      const images = await screen.findAllByRole('img');
      expect(mockApi.getR1IntegrityFrame.mock.calls).toEqual([[ROUND, F1, 1], [ROUND, F1, 3]]);
      expect(images.map((image) => image.getAttribute('src'))).toEqual(['https://storage.example/f1.jpg', 'https://storage.example/f3.jpg']);
      expect(images.map((image) => image.getAttribute('alt'))).toEqual(['Camera frame 1 of 2 at 12:03', 'Camera frame 2 of 2 at 12:03']);
    });

    it('asks for one still only, when only still 2 was kept', async () => {
      mockApi.getR1IntegrityFrame.mockImplementation(stillAt);
      open(ready(readOf([wireFlag({ evidence_frames: 1, evidence_frame_numbers: [2] })])));
      await userEvent.click(screen.getByRole('button', { name: 'Show the camera frame' }));
      expect(await screen.findByRole('img', { name: 'Camera frame 1 of 1 at 12:03' })).toHaveAttribute('src', 'https://storage.example/f2.jpg');
      expect(mockApi.getR1IntegrityFrame.mock.calls).toEqual([[ROUND, F1, 2]]);
    });

    it('drops a listed still that is gone quietly, and says one that could not be made', async () => {
      mockApi.getR1IntegrityFrame.mockImplementation((_r: string, _f: string, n: number) =>
        n === 1 ? stillAt(_r, _f, n) : Promise.reject(Object.assign(new Error('x'), { status: n === 2 ? 404 : 503 })));
      open(ready(readOf([wireFlag({ evidence_frames: 3, evidence_frame_numbers: [1, 2, 3] })])));
      await userEvent.click(screen.getByRole('button', { name: 'Show 3 camera frames' }));
      expect(await screen.findByText('Frame 2 of 2 could not be shown.')).toBeInTheDocument();
      expect(screen.getByRole('img')).toHaveAccessibleName('Camera frame 1 of 2 at 12:03');
    });

    it('asks for 1 to 3 as before when the list is not well formed', async () => {
      mockApi.getR1IntegrityFrame.mockImplementation((_r: string, _f: string, n: number) =>
        n === 2 ? Promise.reject(Object.assign(new Error('x'), { status: 404 })) : stillAt(_r, _f, n));
      open(ready(readOf([wireFlag({ evidence_frames: 2, evidence_frame_numbers: [3, 1] })])));
      await userEvent.click(screen.getByRole('button', { name: 'Show 2 camera frames' }));
      expect(await screen.findAllByRole('img')).toHaveLength(2);
      expect(mockApi.getR1IntegrityFrame.mock.calls).toEqual([[ROUND, F1, 1], [ROUND, F1, 2], [ROUND, F1, 3]]);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  it('moves focus with the frames, by keyboard alone (S6)', async () => {
    mockApi.getR1IntegrityFrame.mockImplementation((_r: string, _f: string, n: number) =>
      n === 1 ? Promise.resolve({ url: 'https://storage.example/f1.jpg', expiresInSec: 300 }) : Promise.reject(Object.assign(new Error('x'), { status: 404 })));
    open(ready(readOf([wireFlag({ evidence_frames: 1 })])));
    screen.getByRole('button', { name: 'Show the camera frame' }).focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('list', { name: 'Camera frames' })));
    await userEvent.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Hide camera frames' }));
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Show the camera frame' })));
    // A set that cannot be shown: focus waits on its Try again.
    mockApi.getR1IntegrityFrame.mockReset();
    mockApi.getR1IntegrityFrame.mockRejectedValue(Object.assign(new Error('x'), { status: 503 }));
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Try again' })));
  });

  it('says when every frame is gone, and offers Try again when they failed', async () => {
    mockApi.getR1IntegrityFrame.mockRejectedValue(Object.assign(new Error('x'), { status: 404 }));
    open(ready(readOf([wireFlag({ evidence_frames: 2 })])));
    await userEvent.click(screen.getByRole('button', { name: 'Show 2 camera frames' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('These camera frames are no longer available.');
    mockApi.getR1IntegrityFrame.mockRejectedValue(Object.assign(new Error('x'), { status: 500 }));
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('The camera frames could not be loaded.'));
  });

  it('says when no frames were kept', () => {
    open(ready(readOf([wireFlag({ evidence_frames: 0 })])));
    expect(screen.getByText('No camera frames were kept for this moment.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /camera frame/ })).not.toBeInTheDocument();
  });
});

describe('the moment on the recording', () => {
  it('plays from three seconds before the moment, for its attempt', async () => {
    const { onPlay } = open(ready(readOf([wireFlag()])));
    await userEvent.click(screen.getByRole('button', { name: 'Play from 12:00' }));
    expect(onPlay).toHaveBeenCalledWith(S1, 720, false);
  });

  it('clamps a moment past the end of the recording before it plays, and says so', async () => {
    // The recording is 25 min (1500 s); the moment is at 26:40.
    const { onPlay } = open(ready(readOf([wireFlag({ offset_ms: 1_600_000 })])));
    const flag = card(/Face not in view/);
    expect(flag).toHaveTextContent('This moment is after the end of the recording, so Play starts at its last seconds.');
    await userEvent.click(within(flag).getByRole('button', { name: 'Play from 24:57' }));
    expect(onPlay).toHaveBeenCalledWith(S1, 1497, false);
  });

  it('offers no Play where the recording cannot play, and says why', () => {
    open(ready(readOf([wireFlag()])), [attempt(S1, { consent_withdrawn: true })]);
    expect(screen.queryByRole('button', { name: /Play from/ })).not.toBeInTheDocument();
    expect(screen.getByText('The recording is not available: consent was withdrawn.')).toBeInTheDocument();
  });

  it('offers no Play for a deleted recording', () => {
    open(ready(readOf([wireFlag()])), [attempt(S1, { recording: recording({ state: 'deleted' }) })]);
    expect(screen.getByText('The recording is not available.')).toBeInTheDocument();
  });

  it('is reached by keyboard alone', async () => {
    const { onPlay } = open(ready(readOf([wireFlag({ evidence_frames: 0 })])));
    const play = screen.getByRole('button', { name: 'Play from 12:00' });
    play.focus();
    await userEvent.keyboard('{Enter}');
    expect(onPlay).toHaveBeenCalledTimes(1);
  });
});

describe('the decision', () => {
  it('is a fieldset with a legend, three choices and a note with a counter', () => {
    open(ready(readOf([wireFlag()])));
    const group = screen.getByRole('group', { name: 'Your decision' });
    expect(group.tagName).toBe('FIELDSET');
    expect(within(group).getAllByRole('radio').map((radio) => radio.closest('label')?.textContent)).toEqual(['No concern', 'Concern', 'Unclear']);
    const note = within(group).getByRole('textbox', { name: 'Note (optional)' });
    expect(note).toHaveAttribute('maxlength', '1000');
    expect(note).toHaveAccessibleDescription('0 / 1000 characters');
    expect(within(group).getByRole('button', { name: 'Save decision' })).toBeDisabled();
    expect(screen.getByText('No decision yet.')).toBeInTheDocument();
  });

  it('saves a decision and a note, says so, and shows it as the latest', async () => {
    mockApi.saveR1IntegrityReview.mockResolvedValue({ decision: 'concern', note: 'Looked away to read.', reviewer_label: 'You', at: '2026-12-14T10:30:00.000Z' });
    const { announce } = open(ready(readOf([wireFlag()])));
    const group = screen.getByRole('group', { name: 'Your decision' });
    await userEvent.click(within(group).getByRole('radio', { name: 'Concern' }));
    await userEvent.type(within(group).getByRole('textbox', { name: 'Note (optional)' }), 'Looked away to read.');
    expect(within(group).getByRole('textbox', { name: 'Note (optional)' })).toHaveAccessibleDescription('20 / 1000 characters');
    await userEvent.click(within(group).getByRole('button', { name: 'Save decision' }));
    expect(mockApi.saveR1IntegrityReview).toHaveBeenCalledWith(ROUND, F1, { decision: 'concern', note: 'Looked away to read.' });
    expect(await screen.findByText(/^Latest decision: Concern, by you, /)).toBeInTheDocument();
    expect(screen.getByText('Note: Looked away to read.')).toBeInTheDocument();
    expect(announce).toHaveBeenCalledWith('Decision saved: Concern.');
    // Saved as it stands: nothing to save again until it changes.
    expect(within(group).getByRole('button', { name: 'Save decision' })).toBeDisabled();
  });

  it('starts from the latest decision and who made it', () => {
    open(ready(readOf([wireFlag({ review: { decision: 'unclear', note: '', reviewer_label: 'Reviewer 1a2b', at: '2026-12-14T10:30:00.000Z' } })])));
    expect(screen.getByRole('radio', { name: 'Unclear' })).toBeChecked();
    expect(screen.getByText(/^Latest decision: Unclear, by Reviewer 1a2b, /)).toBeInTheDocument();
  });

  it.each([
    [403, 'Your role cannot record a decision on this interview.', false],
    [404, 'This observation is no longer available, so the decision was not saved.', false],
    [409, 'The decision could not be saved. Nothing was changed; try again.', false],
    // A server error may come after the decision was recorded: never "Nothing was changed", and the
    // decisions are read again so the latest one on screen is the truth.
    [500, 'The save could not be confirmed, so the decision may or may not have been recorded.', true],
    [undefined, 'The save could not be confirmed, so the decision may or may not have been recorded.', true],
  ])('says a failed save (%s), keeps the choice, and puts focus back on Save', async (status, text, readsAgain) => {
    mockApi.saveR1IntegrityReview.mockRejectedValue(Object.assign(new Error('x'), { status }));
    const { announce, onRetry } = open(ready(readOf([wireFlag()])));
    await userEvent.click(screen.getByRole('radio', { name: 'No concern' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save decision' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    if (readsAgain) expect(screen.getByRole('alert')).not.toHaveTextContent('Nothing was changed');
    expect(onRetry).toHaveBeenCalledTimes(readsAgain ? 1 : 0);
    expect(screen.getByRole('radio', { name: 'No concern' })).toBeChecked();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Save decision' })));
    expect(announce).not.toHaveBeenCalled();
  });

  it('puts focus on the saved choice once a decision is saved by keyboard (S6)', async () => {
    mockApi.saveR1IntegrityReview.mockResolvedValue({ decision: 'unclear', note: '', reviewer_label: 'You', at: '2026-12-14T10:30:00.000Z' });
    open(ready(readOf([wireFlag()])));
    screen.getByRole('radio', { name: 'No concern' }).focus();
    await userEvent.keyboard('{ArrowRight}{ArrowRight}');
    expect(screen.getByRole('radio', { name: 'Unclear' })).toBeChecked();
    screen.getByRole('button', { name: 'Save decision' }).focus();
    await userEvent.keyboard('{Enter}');
    await screen.findByText(/^Latest decision: Unclear, by you, /);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Unclear' })));
  });

  it('is disabled, with the reason, for a reader who may not decide', () => {
    open(ready(readOf([wireFlag({ review: { decision: 'no_concern', note: '', reviewer_label: 'Reviewer 9f9f', at: START } })], { can_review: false })));
    const group = screen.getByRole('group', { name: 'Your decision' });
    expect(group).toBeDisabled();
    expect(group).toHaveAccessibleDescription('Only interviewers and admins can record a decision.');
    for (const radio of within(group).getAllByRole('radio')) expect(radio).toBeDisabled();
    // What was decided is still shown.
    expect(screen.getByText(/^Latest decision: No concern, by Reviewer 9f9f/)).toBeInTheDocument();
  });
});

describe('accessibility', () => {
  it('has no axe violations with every part of a flag on screen', async () => {
    mockApi.getR1IntegrityFrame.mockResolvedValue({ url: 'https://storage.example/f.jpg', expiresInSec: 300 });
    const { container } = open(ready(readOf([
      wireFlag({ interventions: [{ outcome: 'spoken', spoken_at: '2026-12-14T09:42:12.000Z', after_check: 'resolved' }] }),
      wireFlag({ flag_id: F2, rule_id: 'eyes_away_while_speaking', phase: 'transition', excluded: true, started_at: '2026-12-14T09:44:00.000Z' }),
    ])));
    await userEvent.click(screen.getAllByRole('button', { name: 'Show 3 camera frames' })[0]);
    await screen.findAllByRole('img');
    await expect(container).toHaveNoViolations();
  });

  it('has no axe violations with the decision disabled and a failed read', async () => {
    const first = open(ready(readOf([wireFlag()], { can_review: false })));
    await expect(first.container).toHaveNoViolations();
    first.container.remove();
    const second = open({ status: 'error' });
    await expect(second.container).toHaveNoViolations();
  });

  it('walks every control by Tab in reading order, each with a text label', async () => {
    open(ready(readOf([wireFlag({ evidence_frames: 1 })])));
    const nameOf = (el: HTMLElement): string => {
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        return (el.labels?.[0]?.textContent ?? '').trim();
      }
      return (el.getAttribute('aria-label') ?? el.textContent ?? '').trim();
    };
    const names: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      await userEvent.tab();
      names.push(nameOf(document.activeElement as HTMLElement));
    }
    // Save decision is disabled until a choice is made, so Tab passes it.
    expect(names).toEqual(['Show the camera frame', 'Play from 12:00', 'No concern', 'Note (optional)']);
  });
});
