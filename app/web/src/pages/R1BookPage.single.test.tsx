/**
 * The booking page with the ONE consent checkbox (owner 2026-12-07). The five-box behaviour is
 * pinned, unchanged, by R1BookPage.test.tsx. The notice text and labels here are test data.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { MemoryRouter } from 'react-router-dom';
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

import { formatIstTimeRange } from '../lib/ist-datetime';
import { R1ApiError } from '../lib/r1/r1-api';
import {
  parseBookConsentTemplate,
  parseBookSlots,
  parseBooked,
  type R1BookGrid,
  type R1BookSubmission,
} from '../lib/r1/r1-book-api';
import { r1BookClock } from '../lib/r1/r1-book';
import { R1_BOOK_COPY } from '../components/candidate-r1/r1-book-copy';
import { R1BookPage } from './R1BookPage';

// ── Fixtures (parsed like server answers; tokens built at run time, never token-shaped literals) ──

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
/** The same notice from an API without the one checkbox (an old instance during a restart). */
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

interface GridOptions {
  token?: string;
  fullyBooked?: boolean;
  /** Start times (HH:MM on day one) that are taken. */
  taken?: string[];
  allTaken?: boolean;
}

/** Three IST days: day one mixed, day two full, day three open. */
function makeGrid(options: GridOptions = {}): R1BookGrid {
  const taken = new Set(options.taken ?? []);
  const open = (time: string, base: boolean): boolean =>
    options.allTaken ? false : base && !taken.has(time);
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
      {
        date: '2026-09-17',
        slots: [slot('2026-09-17', '09:00', '09:45', false), slot('2026-09-17', '09:30', '10:15', false)],
      },
      { date: '2026-09-18', slots: [slot('2026-09-18', '11:00', '11:45', open('11:00', true))] },
    ],
  });
}

const GRID = makeGrid();
const FIRST_START = at('2026-09-16', '09:30');
const FIRST_END = at('2026-09-16', '10:15');
const BOOKED = parseBooked({ status: 'booked', start_at: FIRST_START, end_at: FIRST_END });

const NAME = 'Asha Rao';
const EMAIL = 'asha.rao@example.test';
const PHONE = '+91 98765 43210';
const TIME_LABEL = formatIstTimeRange(FIRST_START, FIRST_END);


// ── Helpers ─────────────────────────────────────────────────────────────────────────────────


/** The wall clock the tests start from (the monotonic clock starts at 100 000). */
const WALL_MS = 1_700_000_000_000;

function renderPage(strict = false) {
  window.history.replaceState(null, '', '/book');
  const page = (
    <MemoryRouter initialEntries={['/book']}>
      <R1BookPage />
    </MemoryRouter>
  );
  return render(strict ? <StrictMode>{page}</StrictMode> : page);
}

const findForm = () => screen.findByRole('heading', { level: 1, name: R1_BOOK_COPY.form.title });
const findH1 = (name: string) => screen.findByRole('heading', { level: 1, name });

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

const field = (id: string) => document.getElementById(id) as HTMLInputElement;
const nameInput = () => screen.getByLabelText(R1_BOOK_COPY.form.nameLabel) as HTMLInputElement;
const emailInput = () => screen.getByLabelText(R1_BOOK_COPY.form.emailLabel) as HTMLInputElement;
const phoneInput = () => screen.getByLabelText(R1_BOOK_COPY.form.phoneLabel) as HTMLInputElement;
const submitButton = () => screen.getByRole('button', { name: R1_BOOK_COPY.form.submit });
const liveRegion = () => document.querySelector('p[aria-live="polite"]') as HTMLElement;
const submissions = (): R1BookSubmission[] =>
  h.book.mock.calls.map((call) => call[0] as R1BookSubmission);

type User = ReturnType<typeof userEvent.setup>;

/** A user without a pause between keystrokes: the form re-renders on every key. */
const setupUser = (): User => userEvent.setup({ delay: null });

async function fillDetails(user: User, values = { name: NAME, email: EMAIL, phone: PHONE }) {
  await user.type(nameInput(), values.name);
  await user.type(emailInput(), values.email);
  await user.type(phoneInput(), values.phone);
}

async function tickEverything(user: User) {
  await user.click(field('r1-book-agreement'));
}

/** Type the details, pick 09:30 on the first day, tick the one box: a form ready to send. */
async function fillForm(user: User) {
  await fillDetails(user);
  await user.click(screen.getByRole('radio', { name: TIME_LABEL }));
  await tickEverything(user);
}

async function openAndFill(user: User) {
  renderPage();
  await findForm();
  await fillForm(user);
}

beforeEach(() => {
  for (const fn of Object.values(h)) fn.mockReset();
  h.consentTemplate.mockResolvedValue(TEMPLATE);
  h.slots.mockResolvedValue(GRID);
  h.book.mockResolvedValue(BOOKED);
  vi.spyOn(r1BookClock, 'now').mockReturnValue(100_000);
  vi.spyOn(r1BookClock, 'wallNow').mockReturnValue(WALL_MS);
  vi.spyOn(r1BookClock, 'sleep').mockResolvedValue(undefined);
});

// ── The one consent checkbox (owner 2026-12-07) ────────────────────────────────────────────

describe('R1BookPage with the one consent checkbox', () => {
  it('shows the four points as a list and ONE checkbox with the server sentence, tied by aria-describedby', async () => {
    renderPage();
    await findForm();
    const boxes = screen.getAllByRole('checkbox');
    expect(boxes).toHaveLength(1);
    const box = screen.getByRole('checkbox', { name: SENTENCE });
    expect(box).toBe(field('r1-book-agreement'));
    expect(box).not.toBeChecked();
    const group = screen.getByRole('group', { name: R1_BOOK_COPY.form.agreementLegend });
    expect(R1_BOOK_COPY.form.agreementLegend).toBe('Your consent');
    const list = document.getElementById('r1-book-agreement-points') as HTMLElement;
    expect(group).toContainElement(list);
    expect(within(list).getAllByRole('listitem').map((item) => item.textContent)).toEqual(LABELS.map((item) => item.label));
    expect(box.getAttribute('aria-describedby')).toBe('r1-book-agreement-points');
    expect(box).toHaveAccessibleDescription(LABELS.map((item) => item.label).join(' '));
    expect(document.getElementById('r1-book-in-india')).toBeNull();
    expect(screen.queryByText(R1_BOOK_COPY.form.indiaLabel)).toBeNull();
    expect(screen.queryByText(R1_BOOK_COPY.form.purposesLegend)).toBeNull();
  });

  it('unticked: the summary and the box carry the one error, its button focuses the box, nothing is sent', async () => {
    const user = setupUser();
    renderPage();
    await findForm();
    await fillDetails(user);
    await user.click(screen.getByRole('radio', { name: TIME_LABEL }));
    await user.click(submitButton());
    const summary = screen.getByRole('group', { name: R1_BOOK_COPY.errors.summaryTitle });
    await expectFocus(summary);
    const message = 'Tick the box to agree and to confirm that you are located in India.';
    expect(R1_BOOK_COPY.errors.agreement_required).toBe(message);
    const items = within(summary).getAllByRole('button');
    expect(items.map((item) => item.textContent)).toEqual([message]);
    const box = field('r1-book-agreement');
    expect(box).toHaveAttribute('aria-invalid', 'true');
    expect(box.getAttribute('aria-describedby')).toBe('r1-book-agreement-points r1-book-agreement-error');
    expect(document.getElementById('r1-book-agreement-error')).toHaveTextContent(message);
    await user.click(items[0]);
    await expectFocus(box);
    expect(h.book).not.toHaveBeenCalled();
  });

  it('ticked: posts the four keys, in_india true and the agreement id', async () => {
    const user = setupUser();
    await openAndFill(user);
    await user.click(submitButton());
    await findH1(R1_BOOK_COPY.states.booked.title);
    expect(submissions()).toHaveLength(1);
    expect(submissions()[0].consent).toEqual({
      template_version: TEMPLATE.version,
      consents: ['ai_interview', 'video_audio_recording', 'ai_evaluation', 'data_processing'],
      in_india: true,
      agreement_id: AGREEMENT_ID,
    });
  });

  it('consent_stale: reads the notice again, unticks the box and says "tick the box."', async () => {
    const user = setupUser();
    h.book.mockRejectedValueOnce(new R1ApiError('consent_stale', 409));
    h.consentTemplate.mockResolvedValueOnce(TEMPLATE).mockResolvedValueOnce(TEMPLATE_NEXT);
    await openAndFill(user);
    await user.click(submitButton());
    const text = 'The interview notice was updated while this page was open. Please read it again and tick the box.';
    const notice = await screen.findByText(text, { selector: '.r1-book__notice' });
    await expectFocus(notice);
    expect(field('r1-book-agreement')).not.toBeChecked();
    expect(liveRegion()).toHaveTextContent(text);
    await user.click(field('r1-book-agreement'));
    await user.click(submitButton());
    await findH1(R1_BOOK_COPY.states.booked.title);
    expect(submissions()[1].consent).toMatchObject({ template_version: TEMPLATE_NEXT.version, agreement_id: 'd'.repeat(64) });
  });

  it('the restart instant: a 400 to a body with agreement_id from an old API reads the notice again and shows the five boxes, typed values and time kept, nothing re-sent', async () => {
    const user = setupUser();
    h.book.mockRejectedValueOnce(new R1ApiError('invalid_request', 400));
    h.consentTemplate.mockResolvedValueOnce(TEMPLATE).mockResolvedValueOnce(TEMPLATE_FIVE);
    await openAndFill(user);
    await user.click(submitButton());
    const summary = await screen.findByRole('group', { name: R1_BOOK_COPY.errors.summaryTitle });
    await waitFor(() => expect(summary).toHaveFocus());
    expect(h.consentTemplate).toHaveBeenCalledTimes(2);
    expect(h.book).toHaveBeenCalledTimes(1);
    expect(within(summary).getByRole('button', { name: R1_BOOK_COPY.errors.serverInvalid })).toBeVisible();
    // Five boxes now, all unticked; the details and the time are kept.
    expect(document.getElementById('r1-book-agreement')).toBeNull();
    expect(screen.getAllByRole('checkbox')).toHaveLength(5);
    for (const box of screen.getAllByRole('checkbox')) expect(box).not.toBeChecked();
    expect(nameInput().value).toBe(NAME);
    expect(emailInput().value).toBe(EMAIL);
    expect(phoneInput().value).toBe(PHONE);
    expect(screen.getByRole('radio', { name: TIME_LABEL })).toBeChecked();
    // The person ticks the five boxes and sends again: the old five-box body, no agreement_id.
    for (const type of TEMPLATE_FIVE.required_consents) await user.click(field(`r1-book-consent-${type}`));
    await user.click(field('r1-book-in-india'));
    await user.click(submitButton());
    await findH1(R1_BOOK_COPY.states.booked.title);
    expect(submissions()[1].consent).toEqual({
      template_version: TEMPLATE_FIVE.version,
      consents: [...TEMPLATE_FIVE.required_consents],
      in_india: true,
    });
  });

  it('the restart instant, a new API answering the re-read: the same box stays ticked and the person sends again', async () => {
    const user = setupUser();
    h.book.mockRejectedValueOnce(new R1ApiError('invalid_request', 400));
    await openAndFill(user);
    await user.click(submitButton());
    await screen.findByRole('group', { name: R1_BOOK_COPY.errors.summaryTitle });
    await waitFor(() => expect(h.consentTemplate).toHaveBeenCalledTimes(2));
    expect(h.book).toHaveBeenCalledTimes(1);
    expect(field('r1-book-agreement')).toBeChecked();
    await user.click(submitButton());
    await findH1(R1_BOOK_COPY.states.booked.title);
    expect(submissions()[1].consent.agreement_id).toBe(AGREEMENT_ID);
  });

  it('a 400 on the five-box form reads nothing again (unchanged behaviour)', async () => {
    const user = setupUser();
    h.consentTemplate.mockResolvedValue(TEMPLATE_FIVE);
    h.book.mockRejectedValueOnce(new R1ApiError('invalid_request', 400));
    renderPage();
    await findForm();
    await fillDetails(user);
    await user.click(screen.getByRole('radio', { name: TIME_LABEL }));
    for (const type of TEMPLATE_FIVE.required_consents) await user.click(field(`r1-book-consent-${type}`));
    await user.click(field('r1-book-in-india'));
    await user.click(submitButton());
    await screen.findByRole('group', { name: R1_BOOK_COPY.errors.summaryTitle });
    expect(h.consentTemplate).toHaveBeenCalledTimes(1);
    expect(submissions()[0].consent).not.toHaveProperty('agreement_id');
  });
});
