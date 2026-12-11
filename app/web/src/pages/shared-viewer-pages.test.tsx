/**
 * M039 (revision 2): a shared viewer (organisation Google account, no app role) reads the REAL candidate
 * page and the REAL R1 review. For them only:
 *   - the candidate page has no Profile tab, and `?tab=profile` opens another tab;
 *   - no control that writes is drawn and no write call is made;
 *   - no link leaves the two page shapes (links between the two stay);
 *   - every read an admin's page makes for these tabs is made, the phone transcript included;
 *   - no API function outside the reads the server allows a shared viewer is called.
 *
 * The API module is a Proxy that records every function the pages touch, so a call to anything outside
 * the allowed list (a list route, a write) fails here even if no test looked for it by name. The same
 * pages for staff are covered by their own suites, unchanged.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockCandidateDetail, mockSessionDetail } from '../test/helpers';
import type { R1ReviewResponse } from '../lib/r1-types';
import { CandidateDetailPage } from './CandidateDetailPage';
import { R1ReviewPage } from './R1ReviewPage';
import { SHARED_VIEWER, signedIn } from '../test/signed-in';

/** What GET /api/me answers a shared viewer: the read-only role, and the principal. */
const SHARED_ME = { userId: 'shared-1', email: 'person@interviewkickstart.com', role: 'viewer', active: true, principal: 'shared_viewer' };

/**
 * The API functions behind the reads the server lets a shared viewer make (app/api SHARED_VIEWER_ROUTES):
 * /api/me, the candidate, phone attempts, the Ashby workflow, the candidate's R1 rounds, the phone
 * transcript (`GET /api/screening/:id`), the two recording links, the R1 review, R1 playback, round notes.
 */
const ALLOWED = new Set([
  'getMe',
  'getCandidate',
  'getCandidatePhoneAttempts',
  'getCandidateAshbyWorkflow',
  'listR1Rounds',
  'getSession',
  'getRecordingDownloadUrl',
  'getAttemptRecordingDownloadUrl',
  'getR1Review',
  'getR1Recording',
  'listRoundNotes',
]);

const h = vi.hoisted(() => ({
  impl: new Map<string, (...args: unknown[]) => unknown>(),
  calls: [] as string[],
  fns: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock('../api', () => {
  const api = new Proxy(
    {},
    {
      get(_target, name) {
        if (typeof name !== 'string') return undefined;
        if (!h.fns.has(name)) {
          h.fns.set(name, (...args: unknown[]) => {
            h.calls.push(name);
            const impl = h.impl.get(name);
            return impl ? impl(...args) : Promise.reject(Object.assign(new Error('forbidden'), { status: 403 }));
          });
        }
        return h.fns.get(name);
      },
    },
  );
  return {
    api,
    ApiError: class extends Error {
      status: number;
      constructor(m: string, s: number) {
        super(m);
        this.status = s;
      }
    },
  };
});

// M045 S8: the pages read who is asking, and that it is a shared viewer, from the sign-in check (which
// itself asked /api/me once); neither page asks /api/me again.
vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/signed-in')).authModuleWith(await importOriginal()),
);

// A shared viewer has no membership row, so the browser database client must never be reached.
const supabaseTouched = vi.hoisted(() => ({ count: 0 }));
vi.mock('../lib/supabase', () => {
  const touch = () => {
    supabaseTouched.count += 1;
    throw new Error('the database client must not be used for a shared viewer');
  };
  return { supabase: { from: touch, channel: touch, removeChannel: () => undefined } };
});


const CANDIDATE = mockCandidateDetail.candidate.id;
const ROUND_ID = '22222222-2222-4222-8222-222222222222';

const phoneAttempt = {
  id: 'attempt-1',
  attempt_seq: 1,
  admitted_at: '2026-06-01T00:00:00Z',
  answered_at: '2026-06-01T00:00:05Z',
  ended_at: '2026-06-01T00:06:00Z',
  state: 'completed',
  abandon_reason: null,
  outcome_class: 'completed',
  duration_sec: 355,
  recording: { state: 'ready' },
  // A transcript link to the session page, which a shared viewer may not open.
  transcript: { href: '/sessions/session-1', scope: 'session', kind: 'session', shared_session: false },
};

const r1Round = {
  id: ROUND_ID,
  status: 'completed',
  expires_at: '2099-10-09T10:00:00.000Z',
  attempts_allowed: 2,
  attempts_counted: 1,
  recommendation: 'hold',
  overall: 58,
  created_at: '2026-10-06T10:00:00.000Z',
  // The shared viewer did not send it; even so, no row action is offered.
  created_by: 'user-1',
  attempts: [],
};

function reviewBody(): R1ReviewResponse {
  const START = 1_800_000_000_000;
  const turns = [
    { turn_index: 0, speaker: 'bot', text: 'Hello, I am Dex.', turn_started_at_ms: START + 5_000, is_gate: false, phase: 'opening', interrupted: false },
    { turn_index: 1, speaker: 'candidate', text: 'Happy to be here today.', turn_started_at_ms: START + 30_000, is_gate: false, phase: 'icebreaker', interrupted: false },
  ];
  const metrics = ['Probing & discovery', 'Objection handling'];
  return {
    round: {
      id: ROUND_ID, candidate_id: CANDIDATE, status: 'completed', expires_at: '2099-01-01T00:00:00.000Z', attempts_allowed: 2,
      attempts_counted: 1, recommendation: 'hold', overall: 58, status_write: 'pending_reject',
      pending_reject_until: '2099-01-01T00:00:00.000Z', scores_withheld: false, is_staff_dry_run: false,
      created_at: '2026-11-01T00:00:00.000Z', created_by: 'user-1',
    },
    candidate: {
      id: CANDIDATE, name: 'Jane Doe', role_title: 'Sales Program Advisor', skills: ['Sales'], experience_years: 4,
      resume: { summary: 'Sold courses for four years.', recent_role: { title: 'Advisor', employer: 'Example Co' }, education: ['BA Economics'] },
    },
    attempts: [{
      session_id: 's1', attempt_number: 1, counted: true, outcome: 'complete',
      recording: { state: 'ready', reason: null, mode: 'single', has_video: true, started_at_ms: START, duration_ms: 1_500_000, camera_off_ms: 0, degraded_at_ms: null, retention_until: '2027-02-01T00:00:00.000Z', deleted_at: null },
      persona_id: 'p1_career_switcher', persona_label: 'Career switcher', learner_name: 'Priya Nair', session_status: 'completed',
      started_at: '2026-11-02T10:00:00.000Z', ended_at: '2026-11-02T10:30:00.000Z', consent_withdrawn: false, transcript_hidden: false,
      in_progress: false, turns,
    }],
    assessment: {
      id: 'a1', session_id: 's1', recommendation: 'hold', raw_recommendation: 'hold', overall_score: 58, scoring_status: 'complete',
      score_scale_max: 4, created_at: '2026-11-02T10:40:00.000Z',
      metric_results: metrics.map((name, index) => ({
        metric_id: `m${index}`, name, weight_bps: 5000, score: 3, evidence_status: 'scored', rationale: `${name} rationale.`,
        evidence: index === 0 ? [{ turn_index: 1, quote: 'Happy to be here' }] : [],
      })),
      r1: { outcome: 'scored', valid: true, code: null, gate: { passed: true, failures: [] }, administration_quality: { status: 'ok', failures: [] }, agreement: { runs_agree: true, disagreement: 0 }, thresholds: { advance: 65, hold: 45 } },
    },
    events: [],
    phone_screening: { recommendation: 'advance', overall_score: 78, score_scale_max: 4, evidence_grade: 'decision' },
    rubric: metrics.map((name, index) => ({ key: `m${index}`, name, weight_bps: 5000, levels: { 1: `${name} one.`, 2: 'Two.', 3: 'Three.', 4: 'Four.' } })),
  } as unknown as R1ReviewResponse;
}

function allowRead(name: string, impl: (...args: unknown[]) => unknown) {
  expect(ALLOWED.has(name), `${name} is not a read a shared viewer may make`).toBe(true);
  h.impl.set(name, impl);
}

beforeEach(() => {
  signedIn.me = SHARED_VIEWER;
  h.calls.length = 0;
  h.impl.clear();
  supabaseTouched.count = 0;
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.load = vi.fn();
  allowRead('getMe', () => Promise.resolve(SHARED_ME));
  allowRead('getCandidate', () => Promise.resolve(mockCandidateDetail));
  allowRead('getSession', () => Promise.resolve(mockSessionDetail));
  allowRead('getCandidatePhoneAttempts', () => Promise.resolve({ attempts: [phoneAttempt], next_cursor: null }));
  allowRead('getCandidateAshbyWorkflow', () => Promise.resolve({ ok: true, workflow: null }));
  allowRead('listR1Rounds', () => Promise.resolve({ rounds: [r1Round] }));
  allowRead('getAttemptRecordingDownloadUrl', () => Promise.resolve({ url: 'https://media.example.com/a.mp3?sig=1' }));
  allowRead('getRecordingDownloadUrl', () => Promise.resolve({ url: 'https://media.example.com/s.mp3?sig=1' }));
  allowRead('getR1Review', () => Promise.resolve(reviewBody()));
  allowRead('getR1Recording', () => Promise.resolve({ state: 'ready', url: 'https://media.example.com/r1.mp4?sig=abc', content_type: 'video/mp4', expires_in_sec: 300 }));
  allowRead('listRoundNotes', () => Promise.resolve({ notes: [] }));
});

afterEach(() => {
  const outside = [...new Set(h.calls)].filter((name) => !ALLOWED.has(name));
  expect(outside, 'API functions called outside the shared viewer\'s allowed reads').toEqual([]);
  expect(supabaseTouched.count, 'the browser database client was used').toBe(0);
  expect(h.calls, 'a page asked /api/me itself').not.toContain('getMe');
});

function openCandidate(search = '') {
  return render(
    <MemoryRouter initialEntries={[`/candidates/${CANDIDATE}${search}`]}>
      <Routes>
        <Route path="/candidates/:id" element={<CandidateDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

function openReview(search = '') {
  return render(
    <MemoryRouter initialEntries={[`/interviews/${ROUND_ID}${search}`]}>
      <Routes>
        <Route path="/interviews/:roundId" element={<R1ReviewPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

/** Every in-app link on screen goes to one of the two page shapes; nothing else. */
function expectOnlyLinksBetweenTheTwoShapes() {
  const shapes = /^\/(candidates|interviews)\/[0-9a-z-]+(\?.*)?$/;
  for (const anchor of document.querySelectorAll('a[href]')) {
    const href = anchor.getAttribute('href')!;
    if (href.startsWith('#')) continue;
    // A recording's own signed media link (play/download) is the evidence itself, not a page.
    if (href.startsWith('https://media.example.com/')) continue;
    expect(href, `a link leaves the two page shapes: ${anchor.textContent}`).toMatch(shapes);
  }
}

const WRITE_WORDS = /^(call candidate|re-?screen|request|schedule|book|verify|send r1|cancel|reissue|retake|grant|add note|save note|export|create invite|appeal|change status|advance|reject|release)/i;

function expectNoWriteControl() {
  for (const button of screen.queryAllByRole('button')) {
    expect(button.textContent?.trim() ?? '', 'a write control is drawn').not.toMatch(WRITE_WORDS);
  }
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
}

describe('the candidate page for a shared viewer', () => {
  it('shows Phone screening and R1 interview only, no Profile, and reads the transcript', async () => {
    openCandidate('?tab=phone');
    await screen.findByText('Jane Doe');
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Phone screening', 'R1 interview']);
    expect(screen.getByRole('tab', { name: 'Phone screening' })).toHaveAttribute('aria-selected', 'true');
    // The phone transcript, through the same read an admin's page makes.
    await waitFor(() => expect(h.calls).toContain('getSession'));
    expect(await screen.findByText('Welcome to the screening.')).toBeInTheDocument();
    // No back link, no export, no Ashby, no roles list.
    expect(screen.queryByText('← Back to candidates')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Export/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Open in Ashby/ })).not.toBeInTheDocument();
    expect(h.calls).not.toContain('listRoles');
    expectNoWriteControl();
    expectOnlyLinksBetweenTheTwoShapes();
  });

  it('lists the call recordings with their players, without the session page link', async () => {
    // No completed screening yet: the Phone screening tab lists the calls that ended early.
    allowRead('getCandidate', () => Promise.resolve({ ...mockCandidateDetail, sessions: [], assessments: [] }));
    openCandidate('?tab=phone');
    await screen.findByText('Jane Doe');
    const play = await screen.findByRole('button', { name: 'Play recording' });
    expect(screen.queryByRole('link', { name: /Session transcript/ })).not.toBeInTheDocument();
    play.click();
    await waitFor(() => expect(h.calls).toContain('getAttemptRecordingDownloadUrl'));
    expectNoWriteControl();
    expectOnlyLinksBetweenTheTwoShapes();
  });

  it.each(['?tab=profile', '?tab=overview'])('falls back from %s to a tab it has', async (search) => {
    openCandidate(search);
    await screen.findByText('Jane Doe');
    const selected = screen.getAllByRole('tab').find((t) => t.getAttribute('aria-selected') === 'true');
    expect(selected?.textContent).toBe('Phone screening');
    expect(screen.queryByRole('tabpanel', { name: 'Profile' })).not.toBeInTheDocument();
    // Profile's reads (notes, appeals, phone cycles) are never made.
    expect(h.calls).not.toContain('listNotes');
    expect(h.calls).not.toContain('listAppeals');
  });

  it('lists the R1 rounds read-only, each with its link to the R1 review', async () => {
    openCandidate('?tab=r1');
    await screen.findByText('Jane Doe');
    const link = await screen.findByRole('link', { name: 'Open R1 review' });
    expect(link).toHaveAttribute('href', `/interviews/${ROUND_ID}`);
    const panel = screen.getByRole('tabpanel', { name: 'R1 interview' });
    expect(within(panel).queryByRole('button', { name: /Send R1|Cancel|Reissue|Retake|Grant/i })).not.toBeInTheDocument();
    expect(h.calls).not.toContain('getR1Availability');
    expectNoWriteControl();
    expectOnlyLinksBetweenTheTwoShapes();
  });

  it('says a refused read in words and never asks for the scorecard-only view', async () => {
    h.impl.set('getCandidate', () => Promise.reject(Object.assign(new Error('forbidden'), { status: 403 })));
    openCandidate();
    expect(await screen.findByText('Your role does not give you access to this. Ask an administrator if you need it.')).toBeInTheDocument();
    expect(h.calls.filter((name) => name.startsWith('getShared'))).toEqual([]);
    expect(screen.queryByText('← Back to candidates')).not.toBeInTheDocument();
  });
});

describe('the R1 review for a shared viewer', () => {
  it('shows all four tabs, the crumb as plain text, the candidate link, and no write control', async () => {
    openReview();
    await screen.findByRole('tablist', { name: 'R1 review sections' });
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Overview', 'Briefing', 'Resume', 'Recording']);
    const crumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(crumb).queryByRole('link')).not.toBeInTheDocument();
    expect(crumb).toHaveTextContent('R1 interviews');
    // The links between the two shapes stay.
    for (const link of screen.getAllByRole('link', { name: /Jane Doe|Open the candidate/ })) {
      expect(link.getAttribute('href')).toMatch(new RegExp(`^/candidates/${CANDIDATE}`));
    }
    // A pending rejection is shown, but not offered for cancelling.
    expect(screen.queryByRole('button', { name: 'Cancel rejection' })).not.toBeInTheDocument();
    expectNoWriteControl();
    expectOnlyLinksBetweenTheTwoShapes();
  });

  it('opens the Recording tab from the link with its player and read-only notes', async () => {
    openReview('?tab=recording');
    await screen.findByRole('tablist', { name: 'R1 review sections' });
    expect(screen.getByRole('tab', { name: 'Recording' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('button', { name: 'Play' })).toBeInTheDocument();
    await waitFor(() => expect(h.calls).toContain('listRoundNotes'));
    expectNoWriteControl();
    expectOnlyLinksBetweenTheTwoShapes();
  });

  it('M044: reads what the stored Meet video shows from the review it has, and still never asks for integrity', async () => {
    const body = reviewBody();
    // The API's `withMeetVideo` with 0174's file facts: the same summary a staff reader gets.
    Object.assign(body.attempts[0].recording, { meet_video: 'ready', meet_video_content: 'mixed_multi', meet_video_width: 1280, meet_video_height: 720 });
    allowRead('getR1Review', () => Promise.resolve(body));
    openReview('?tab=recording');
    const player = await screen.findByRole('group', { name: 'Recording player' });
    expect(within(player).getByText(
      'This video is not limited to the candidate: other people in the call may appear in it. A version showing the candidate only was not made.',
    )).toBeInTheDocument();
    await waitFor(() => expect(h.calls).toContain('listRoundNotes'));
    expect(h.calls.filter((name) => /integrity/i.test(name))).toEqual([]);
    expectNoWriteControl();
  });

  it('M044: never asks for integrity observations, and an Integrity link opens Overview with four tabs', async () => {
    openReview('?tab=integrity');
    await screen.findByRole('tablist', { name: 'R1 review sections' });
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Overview', 'Briefing', 'Resume', 'Recording']);
    expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(h.calls).toContain('getR1Review'));
    expect(h.calls.filter((name) => /integrity/i.test(name))).toEqual([]);
    expect(screen.queryByText(/Integrity check|integrity/i)).not.toBeInTheDocument();
    expect(document.querySelector('[data-review-announcer]')).toBeNull();
  });

  it('a refused review is "not available" with no way back to the staff list', async () => {
    h.impl.set('getR1Review', () => Promise.reject(Object.assign(new Error('forbidden'), { status: 403 })));
    openReview();
    expect(await screen.findByText('This interview is not available.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Back to candidates' })).not.toBeInTheDocument();
    expect(h.calls.filter((name) => name.startsWith('getShared'))).toEqual([]);
  });
});
