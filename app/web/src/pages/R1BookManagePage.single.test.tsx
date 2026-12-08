/**
 * The manage page's re-consent with the ONE consent checkbox (owner 2026-12-07). The five-box
 * behaviour is pinned, unchanged, by R1BookManagePage.test.tsx. The notice text and labels here
 * are test data.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  consentTemplate: vi.fn(),
  slots: vi.fn(),
  book: vi.fn(),
  manage: vi.fn(),
  move: vi.fn(),
  cancel: vi.fn(),
  consent: vi.fn(),
}));

vi.mock('../lib/supabase', () => ({ supabase: { auth: { getSession: vi.fn() } } }));
// The real parsers and `classifyBookFailure` stay; only the calls are replaced.
vi.mock('../lib/r1/r1-book-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/r1/r1-book-api')>()),
  r1BookApi: {
    consentTemplate: h.consentTemplate,
    slots: h.slots,
    book: h.book,
    manage: h.manage,
    move: h.move,
    cancel: h.cancel,
    consent: h.consent,
  },
}));

import { R1ApiError } from '../lib/r1/r1-api';
import {
  parseBookConsentTemplate,
  parseBookSlots,
  parseManage,
  parseMoved,
  type R1BookGrid,
  type R1BookManageView,
} from '../lib/r1/r1-book-api';
import { r1BookClock } from '../lib/r1/r1-book';
import { R1_BOOK_COPY, R1_BOOK_MANAGE_COPY } from '../components/candidate-r1/r1-book-copy';
import { R1BookManagePage } from './R1BookManagePage';

// ── Fixtures (parsed like server answers; tokens built at run time, never token-shaped literals) ──

/** The manage token of the invite: 43 base64url characters. */
const TOKEN = 'm'.repeat(43);

const FIVE_BOX = parseBookConsentTemplate({
  version: 'r1-candidate-2026-11',
  locale: 'en-IN',
  title: 'Notice and consent for your AI interview',
  body_md: [
    '# What we collect',
    'Camera video, voice, transcript and scores.',
    '',
    '# Who processes it',
    '- Sarvam AI (speech)',
  ].join('\n'),
  required_consents: ['ai_interview', 'video_audio_recording', 'ai_evaluation', 'data_processing'],
  consent_items: [{ type: 'ai_evaluation', label: 'I agree to the AI evaluation of my interview.' }],
});

const LABELS = [
  { type: 'ai_interview', label: 'I agree to take part in an interview led by an AI interviewer.' },
  { type: 'video_audio_recording', label: 'I agree to my camera video and voice being recorded.' },
  { type: 'ai_evaluation', label: 'I agree to an AI evaluation of my interview.' },
  { type: 'data_processing', label: 'I agree to the providers listed in this notice processing my data.' },
];
const SENTENCE =
  'I have read and understood the notice above, I agree to each of the points listed, and I confirm I am located in India.';
const AGREEMENT_ID = 'c'.repeat(64);
/** The notice as the API serves it with the one checkbox (test data, not the live notice). */
const TEMPLATE = parseBookConsentTemplate({
  ...FIVE_BOX,
  consent_items: LABELS,
  agreement: { id: AGREEMENT_ID, version: '2026-12-07.1', text: SENTENCE },
});
const TEMPLATE_FIVE = parseBookConsentTemplate({ ...FIVE_BOX, consent_items: LABELS });
const TEMPLATE_NEXT = parseBookConsentTemplate({
  ...FIVE_BOX,
  version: 'r1-candidate-2026-12',
  consent_items: LABELS,
  agreement: { id: 'd'.repeat(64), version: '2026-12-07.1', text: SENTENCE },
});

const at = (date: string, time: string): string => `${date}T${time}:00+05:30`;
const slot = (date: string, start: string, end: string, available: boolean) => ({
  start_at: at(date, start),
  end_at: at(date, end),
  available,
});
const gridToken = (n: number, fill: string): string =>
  `g1.${Date.UTC(2026, 8, 16) + n}.${fill.repeat(43)}`;

const CURRENT_START = at('2026-09-16', '10:00');
const CURRENT_END = at('2026-09-16', '10:45');
const TARGET_START = at('2026-09-16', '09:30');
const TARGET_END = at('2026-09-16', '10:15');

interface GridOptions {
  token?: string;
  fullyBooked?: boolean;
  /** Start times (HH:MM on day one) that are taken. */
  taken?: string[];
}

/** Two IST days: day one holds the booking's own time (10:00), a free 09:30 and a taken 09:00. */
function makeGrid(options: GridOptions = {}): R1BookGrid {
  const taken = new Set(options.taken ?? []);
  const open = (time: string, base: boolean): boolean => base && !taken.has(time);
  return parseBookSlots({
    timezone: 'Asia/Kolkata',
    slot_minutes: 45,
    generated_at: '2026-09-16T06:30:00Z',
    grid_token: options.token ?? gridToken(0, 'g'),
    fully_booked: options.fullyBooked ?? false,
    days: [
      {
        date: '2026-09-16',
        slots: [
          slot('2026-09-16', '09:00', '09:45', open('09:00', false)),
          slot('2026-09-16', '09:30', '10:15', open('09:30', true)),
          slot('2026-09-16', '10:00', '10:45', open('10:00', true)),
        ],
      },
      { date: '2026-09-17', slots: [slot('2026-09-17', '11:00', '11:45', open('11:00', true))] },
    ],
  });
}

const GRID = makeGrid();

function makeView(overrides: Partial<R1BookManageView> = {}): R1BookManageView {
  return parseManage({
    state: 'booked',
    start_at: CURRENT_START,
    end_at: CURRENT_END,
    can_move: true,
    can_cancel: true,
    moves_left: 2,
    consent_current: true,
    ...overrides,
  });
}

const VIEW = makeView();
const MOVED = parseMoved({ status: 'moved', start_at: TARGET_START, end_at: TARGET_END });

const copy = R1_BOOK_MANAGE_COPY;

// ── Helpers ─────────────────────────────────────────────────────────────────────────────────


/** The wall clock the tests start from (the monotonic clock starts at 100 000). */
const WALL_MS = 1_700_000_000_000;

type User = ReturnType<typeof userEvent.setup>;

/** A user without a pause between keystrokes. */
const setupUser = (): User => userEvent.setup({ delay: null });

function setUrl(hash: string): void {
  window.history.replaceState(null, '', `/book/manage${hash}`);
}

function renderPage(strict = false) {
  const page = <R1BookManagePage />;
  return render(strict ? <StrictMode>{page}</StrictMode> : page);
}

function openPage(hash = `#m=${TOKEN}`, strict = false) {
  setUrl(hash);
  return renderPage(strict);
}

const findH1 = (name: string) => screen.findByRole('heading', { level: 1, name });
const findView = () => findH1(copy.view.title);

/**
 * Waits for focus to land on the element. The pages move focus in a layout effect, in the commit
 * that mounts the element (pinned in R1BookComponents.test.tsx). The check still waits instead of
 * reading focus once: a one-shot read right after a find* raced on CI (PR #447) while the move
 * ran in a passive effect, and a check should not depend on when effects are flushed.
 */
async function expectFocus(target: HTMLElement | null | Promise<HTMLElement>): Promise<void> {
  const element = await target;
  await waitFor(() => expect(element).toHaveFocus());
}

const button = (name: string) => screen.getByRole('button', { name });
const liveRegion = () => document.querySelector('p[aria-live="polite"]') as HTMLElement;
/** The visible copy of a line the live region also announces. */
const NOTICE = { selector: '.r1-book__notice' };
const field = (id: string) => document.getElementById(id) as HTMLInputElement;


async function openReconsent() {
  h.manage.mockResolvedValueOnce(makeView({ consent_current: false }));
  openPage();
  await findView();
  await screen.findByRole('heading', { level: 2, name: copy.reconsent.title });
}

async function tickEverything(user: User) {
  await user.click(field('r1-manage-agreement'));
}

beforeEach(() => {
  for (const fn of Object.values(h)) fn.mockReset();
  h.manage.mockResolvedValue(VIEW);
  h.consentTemplate.mockResolvedValue(TEMPLATE);
  h.slots.mockResolvedValue(GRID);
  h.move.mockResolvedValue(MOVED);
  h.cancel.mockResolvedValue('cancelled');
  h.consent.mockResolvedValue('consented');
  vi.spyOn(r1BookClock, 'now').mockReturnValue(100_000);
  vi.spyOn(r1BookClock, 'wallNow').mockReturnValue(WALL_MS);
  vi.spyOn(r1BookClock, 'sleep').mockResolvedValue(undefined);
});

// ── The one consent checkbox (owner 2026-12-07) ────────────────────────────────────────────

describe('R1BookManagePage re-consent with the one consent checkbox', () => {
  it('shows the notice, the four points as a list and ONE checkbox with the server sentence', async () => {
    await openReconsent();
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    const box = screen.getByRole('checkbox', { name: SENTENCE });
    expect(box).toBe(field('r1-manage-agreement'));
    expect(screen.getByRole('group', { name: 'Your consent' })).toBeVisible();
    const list = document.getElementById('r1-manage-agreement-points') as HTMLElement;
    expect(within(list).getAllByRole('listitem').map((item) => item.textContent)).toEqual(LABELS.map((item) => item.label));
    expect(box.getAttribute('aria-describedby')).toBe('r1-manage-agreement-points');
    expect(document.getElementById('r1-manage-in-india')).toBeNull();
  });

  it('unticked: one error in a focused summary whose button focuses the box; nothing is sent', async () => {
    const user = setupUser();
    await openReconsent();
    await user.click(button(copy.reconsent.submit));
    const summary = screen.getByRole('group', { name: R1_BOOK_COPY.errors.summaryTitle });
    await expectFocus(summary);
    const items = within(summary).getAllByRole('button');
    expect(items.map((item) => item.textContent)).toEqual([
      'Tick the box to agree and to confirm that you are located in India.',
    ]);
    await user.click(items[0]);
    await expectFocus(field('r1-manage-agreement'));
    expect(field('r1-manage-agreement')).toHaveAttribute('aria-invalid', 'true');
    expect(field('r1-manage-agreement').getAttribute('aria-describedby'))
      .toBe('r1-manage-agreement-points r1-manage-agreement-error');
    expect(h.consent).not.toHaveBeenCalled();
  });

  it('ticked: records the four keys, in_india true and the agreement id', async () => {
    const user = setupUser();
    await openReconsent();
    await tickEverything(user);
    await user.click(button(copy.reconsent.submit));
    await waitFor(() => expect(liveRegion()).toHaveTextContent(copy.reconsent.done));
    expect(h.consent.mock.calls).toEqual([[TOKEN, {
      template_version: TEMPLATE.version,
      consents: TEMPLATE.required_consents,
      in_india: true,
      agreement_id: AGREEMENT_ID,
    }]]);
  });

  it('consent_stale: reads the notice again, unticks the box and says "tick the box."', async () => {
    const user = setupUser();
    h.consent.mockRejectedValueOnce(new R1ApiError('consent_stale', 409));
    await openReconsent();
    h.consentTemplate.mockResolvedValue(TEMPLATE_NEXT);
    await tickEverything(user);
    await user.click(button(copy.reconsent.submit));
    const text = 'The interview notice was updated while this page was open. Please read it again and tick the box.';
    const notice = await screen.findByText(text, NOTICE);
    await expectFocus(notice);
    expect(field('r1-manage-agreement')).not.toBeChecked();
    expect(liveRegion()).toHaveTextContent(text);
  });

  it('the restart instant: a 400 to a consent with agreement_id is never re-sent; "Try again" reads the notice and asks again in its mode', async () => {
    const user = setupUser();
    h.consent.mockRejectedValueOnce(new R1ApiError('invalid_request', 400));
    await openReconsent();
    await tickEverything(user);
    await user.click(button(copy.reconsent.submit));
    await expectFocus(findH1(copy.unavailable.title));
    h.consentTemplate.mockResolvedValue(TEMPLATE_FIVE);
    await user.click(button(copy.unavailable.action));
    await screen.findByRole('heading', { level: 2, name: copy.reconsent.title });
    expect(h.consent).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole('checkbox')).toHaveLength(5);
    for (const box of screen.getAllByRole('checkbox')) expect(box).not.toBeChecked();
    for (const type of TEMPLATE_FIVE.required_consents) await user.click(field(`r1-manage-consent-${type}`));
    await user.click(field('r1-manage-in-india'));
    await user.click(button(copy.reconsent.submit));
    await waitFor(() => expect(h.consent).toHaveBeenCalledTimes(2));
    expect(h.consent.mock.calls[1][1]).toEqual({
      template_version: TEMPLATE_FIVE.version,
      consents: TEMPLATE_FIVE.required_consents,
      in_india: true,
    });
  });
});
