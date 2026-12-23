/**
 * S9 (structured Lexy bots, web runtime): the candidate's browser join page.
 *
 * Written by the independent test writer from design v3 (1.2 item 6 "the bot's role name and About
 * {N} minutes, no role-play line", 3.5 `R1_STRUCTURED_FORMAT` and `role_title` = `role_name`, 7.6,
 * 10.2 decision 9 "consent notice unchanged; join page copy fixed", 10.3) and the API contract
 * (`/api/r1/status` `format.interview_mode: 'structured_v1'`), without the builder's code.
 *
 * The page runs on the real status reader (lib/r1/r1-api.ts) over the fetch router of
 * test/lexy-bots-harness.tsx, so what the server sends is what the page gets: a structured format
 * dropped by the reader fails here as it would for a candidate. Only the browser check, the room and
 * the Supabase client are stubbed, as in R1JoinPage.test.tsx.
 *
 *   - STRUCTURED. The role name and "About N minutes"; never the role-play line, the mock call or the
 *     sales role title, on the landing and on the notice, even when the server sends no role name.
 *   - CONSENT UNTOUCHED. The notice text, the purposes and the request are the role-play's own.
 *   - ROLE-PLAY UNCHANGED. The landing and the notice render the same text and make the same
 *     requests as today. The expected text and requests were taken before the change (2026-12-23).
 *     The candidate page has no `/api/me`, so there is no flag to vary here.
 */
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// ── The page under test (exists today; design 7.6) ──
import { R1JoinPage } from './R1JoinPage';
// ── Test harness ──
import { installLexyApi, ok, type LexyApi } from '../test/lexy-bots-harness';
import { ROLE_NAME, pageText, textItems } from '../test/r1-structured-runtime';

vi.mock('../lib/supabase', () => ({ supabase: { auth: { getSession: vi.fn() } } }));
vi.mock('../lib/capability-check', () => ({ useCapabilitySupport: () => 'supported' }));
vi.mock('../lib/r1/r1-room', () => ({
  createR1Room: vi.fn(() => ({
    connect: vi.fn(async () => undefined),
    setMicMuted: vi.fn(async (muted: boolean) => muted),
    setCameraOn: vi.fn(async (on: boolean) => on),
    leave: vi.fn(async () => undefined),
    dispose: vi.fn(),
  })),
}));

let api: LexyApi;

const LINK = 'd1'.repeat(32);

type Json = Record<string, unknown>;

/** `POST /api/r1/status` for a role-play round, as today's API sends it (wire names). */
const ROLEPLAY_STATUS: Json = {
  round_status: 'invited',
  expires_at: '2027-01-10T11:00:00.000Z',
  availability: 'open',
  attempts_allowed: 2,
  attempts_remaining: 2,
  starts_remaining: 3,
  consent: { state: 'granted', template_version: 'r1-2026-10' },
  live_attempt: false,
  can_start: true,
  role_title: 'Sales Program Advisor',
  format: { duration_minutes: 30, camera_required: true, microphone_required: true, interviewer: 'ai', includes_role_play: true },
  audience: 'candidate',
  channel: 'browser',
};

/** The same link on a structured round (design 3.5 `R1_STRUCTURED_FORMAT`, `role_title` = role name). */
const STRUCTURED_STATUS: Json = {
  ...ROLEPLAY_STATUS,
  role_title: ROLE_NAME,
  format: {
    duration_minutes: 25,
    camera_required: true,
    microphone_required: true,
    interviewer: 'ai',
    includes_role_play: false,
    interview_mode: 'structured_v1',
  },
};

const needsConsent = (status: Json): Json => ({ ...status, consent: { state: 'required', template_version: 'r1-2026-10' }, can_start: false });

const TEMPLATE: Json = {
  version: 'r1-2026-10',
  locale: 'en-IN',
  title: 'Notice and consent',
  body_md: '# Data\nCamera video and voice are recorded.\n\n# Your choices\n- You may stop at any time.\n- You may ask for your data to be deleted.',
  required_consents: ['ai_interview', 'video_audio_recording', 'ai_evaluation', 'data_processing'],
  consent_items: [],
};

function serve(status: Json) {
  api.on('POST', '/api/r1/status', ok(status));
  api.on('POST', '/api/r1/consent-template', ok(TEMPLATE));
}

async function quiet() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function openLanding(status: Json) {
  serve(status);
  window.history.replaceState(null, '', `/candidate/r1#${LINK}`);
  render(
    <MemoryRouter>
      <R1JoinPage />
    </MemoryRouter>,
  );
  await screen.findByRole('heading', { level: 1, name: 'Video interview' });
  await quiet();
}

async function openNotice(status: Json) {
  serve(needsConsent(status));
  window.history.replaceState(null, '', `/candidate/r1#${LINK}`);
  render(
    <MemoryRouter>
      <R1JoinPage />
    </MemoryRouter>,
  );
  await screen.findByRole('heading', { level: 1, name: 'Notice and consent' });
  await quiet();
}

const requests = () =>
  api.calls.map((c) => {
    const query = c.query.toString();
    return `${c.method} ${c.path}${query ? `?${query}` : ''}${c.body === null ? '' : ` ${JSON.stringify(c.body)}`}`;
  });

/** The notice and the purposes the candidate agrees to: the consent itself. */
function consentPart(): { notice: string[]; legend: string; purposes: string[] } {
  const notice = textItems(screen.getByRole('region', { name: 'Full notice' }));
  const fieldset = screen.getAllByRole('group').find((g) => g.tagName === 'FIELDSET') as HTMLElement;
  const legend = (fieldset.querySelector('legend')?.textContent ?? '').trim();
  const purposes = within(fieldset)
    .getAllByRole('checkbox')
    .map((box) => (box.closest('label')?.textContent ?? '').trim());
  return { notice, legend, purposes };
}

const ROLE_PLAY_WORDS = /role-?play|mock call|prospective learner/i;

beforeEach(() => {
  vi.clearAllMocks();
  api = installLexyApi();
});

afterEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// A structured interview
// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('a structured interview on the join page', () => {
  it('shows the role name and its length, and nothing of the role-play, on the landing', async () => {
    await openLanding(STRUCTURED_STATUS);
    const text = pageText();
    expect(text).toContain(ROLE_NAME);
    expect(text).toMatch(/About 25 minutes/);
    expect(text).not.toMatch(ROLE_PLAY_WORDS);
    expect(text).not.toContain('Sales Program Advisor');
    expect(text).not.toMatch(/About 30 minutes/);
  });

  it('shows the role name and its length, and no role-play line, on the notice', async () => {
    await openNotice(STRUCTURED_STATUS);
    // The consent purposes keep their words, which name the role-play (design 10.3: the consent is
    // unchanged and a structured candidate accepts it as it is). Everything the page says about THIS
    // interview, above the notice, must not.
    const expect_ = screen.getByRole('list', { name: 'What to expect' });
    const facts = pageText(expect_);
    expect(facts).toMatch(/About 25 minutes/);
    expect(facts).not.toMatch(ROLE_PLAY_WORDS);
    // The page outside the notice text and the purposes.
    const outside = document.body.cloneNode(true) as HTMLElement;
    outside.querySelectorAll('fieldset, [aria-label="Full notice"]').forEach((el) => el.remove());
    const intro = pageText(outside);
    expect(intro).toContain(`Interview for | ${ROLE_NAME}`);
    expect(intro).not.toMatch(ROLE_PLAY_WORDS);
    expect(pageText()).not.toContain('Sales Program Advisor');
  });

  it('never falls back to the sales role title when the server sends no role name', async () => {
    await openLanding({ ...STRUCTURED_STATUS, role_title: null });
    const text = pageText();
    expect(text).not.toContain('Sales Program Advisor');
    expect(text).not.toMatch(ROLE_PLAY_WORDS);
  });

  it('keeps the consent text, the purposes and the request exactly as for a role-play round', async () => {
    await openNotice(ROLEPLAY_STATUS);
    const roleplay = consentPart();
    const roleplayTemplateAsk = api.callsTo('POST', '/api/r1/consent-template').map((c) => c.body);
    cleanup();
    api = installLexyApi();
    await openNotice(STRUCTURED_STATUS);
    expect(consentPart()).toEqual(roleplay);
    expect(api.callsTo('POST', '/api/r1/consent-template').map((c) => c.body)).toEqual(roleplayTemplateAsk);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// A role-play interview: exactly as today
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** The role-play landing's text before the change (taken 2026-12-23 from this page). */
const ROLEPLAY_LANDING_TEXT: readonly string[] = [
  'Interview Kickstart',
  'Private candidate interview',
  'Your invitation',
  'Video interview',
  'Sales Program Advisor',
  'A conversation with our AI interviewer that includes a short sales role-play. Your consent is on file. Next we will check your camera, microphone and connection.',
  'About 30 minutes',
  'Camera and microphone on',
  'Private and secure',
  'You have 2 attempts left.',
  'Check my camera and microphone',
  'Withdraw my consent',
];
/** The role-play notice's text before the change. */
const ROLEPLAY_NOTICE_TEXT: readonly string[] = [
  'Interview Kickstart',
  'Private candidate interview',
  'Step 1 of 3 · Notice and consent',
  'Notice and consent',
  'Interview for',
  'Sales Program Advisor',
  'About 30 minutes with an AI interviewer',
  'Your camera and microphone stay on throughout',
  'Includes a short sales role-play in which the interviewer plays a prospective learner',
  'Data',
  'Camera video and voice are recorded.',
  'Your choices',
  'You may stop at any time.',
  'You may ask for your data to be deleted.',
  'Please agree to each purpose separately',
  'I agree to take part in an interview led by an AI interviewer, including a sales role-play.',
  'I agree to my camera video and voice being recorded, as this notice describes.',
  'I agree to an AI evaluation of my interview, as this notice describes.',
  "I agree to the providers listed in this notice, including DeepSeek in the People's Republic of China, processing my data.",
  'I agree and continue',
  'I do not agree',
  'Questions?',
  'Review the privacy notice',
  '.',
];
/** The requests of each, before the change. */
const ROLEPLAY_LANDING_REQUESTS: readonly string[] = [
  'POST /api/r1/status {"token":"d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1"}',
];
const ROLEPLAY_NOTICE_REQUESTS: readonly string[] = [
  'POST /api/r1/status {"token":"d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1"}',
  'POST /api/r1/consent-template {"token":"d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1"}',
];

describe('a role-play interview on the join page reads and asks exactly as today', () => {
  it('on the landing', async () => {
    await openLanding(ROLEPLAY_STATUS);
    expect(textItems()).toEqual(ROLEPLAY_LANDING_TEXT);
    expect(requests()).toEqual(ROLEPLAY_LANDING_REQUESTS);
  });

  it('on the notice', async () => {
    await openNotice(ROLEPLAY_STATUS);
    expect(textItems()).toEqual(ROLEPLAY_NOTICE_TEXT);
    expect(requests()).toEqual(ROLEPLAY_NOTICE_REQUESTS);
  });
});
