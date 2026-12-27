/**
 * M054 Overview rows: "Replies from the team" (its own settings read and switch) and M053's "Call me
 * now button" (the overview's `tap` field). Pins: both ask first and say what they do; each sends the
 * version it read; a version conflict reads again; no row when the read is not there (settings 404,
 * `tap` null or absent); the tap switch's 409 not_armed in its own words; the wait, the template hint
 * and today's four counts; non-admins see On or Off.
 *
 * M063 "Book a call time" (the overview's `book` field): drawn only when `book` is an object; asks first
 * with its on / off words; sends `{switch: 'book'}` with the book version; the hint while the server
 * setting is off; the 409 not_armed in its own words; non-admins see On or Off.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../lib/api-client';
import type { WhatsappOverview, WhatsappOverviewBook, WhatsappOverviewTap } from '../../lib/whatsapp';
import { BOOK_NOT_ARMED_HINT, BOOK_NOT_ARMED_LINE, EXTRA_SWITCH_COPY, NATURAL_NOT_ARMED_HINT, NATURAL_NOT_ARMED_LINE, NATURAL_PART_HINT } from '../../lib/whatsapp-staff-reply';

const fns = vi.hoisted(() => ({
  setWhatsappSwitch: vi.fn(),
  setWhatsappTapSwitch: vi.fn(),
  setWhatsappBookSwitch: vi.fn(),
  setWhatsappNaturalSwitch: vi.fn(),
  setWhatsappHinglishSwitch: vi.fn(),
  getWhatsappStaffReplySettings: vi.fn(),
  setWhatsappStaffReplySwitch: vi.fn(),
  addLexyTestNumber: vi.fn(),
  clearLexyTestNumbers: vi.fn(),
}));
vi.mock('../../api', async () => ({ api: fns, ApiError: (await import('../../lib/api-client')).ApiError }));

import { WhatsappOverviewTab } from './WhatsappOverviewTab';

const TAP: WhatsappOverviewTap = { on: false, wait_minutes: 120, version: 4, template_ready: true, today: { taps: 5, dialled_2min: 3, missed: 1, lapsed: 2 } };
const BOOK: WhatsappOverviewBook = { on: false, version: 6, armed: true };

function overview(over: Partial<WhatsappOverview> = {}): WhatsappOverview {
  return {
    switches: {
      christy: { warm: false, cold: false, tests: false, paused: false, pause_reason: null, cold_rule_in_force: false },
      lexy: { manual: false, auto: false, auto_held: false, auto_held_reason: null, auto_held_at: null, test_numbers_count: 0 },
      version: 7,
    },
    sender: { healthy: true, last_beat_at: '2026-12-18T05:00:00Z' },
    config: { can_send: true, webhook: true, chat_enabled: true, public_booking_on: true, lexy_reminder_on: true },
    today: { total_cap: 200, used: 12, christy: { warm: 5, cold: 3 }, lexy: { invites: 4, reminders: 0 }, lexy_cap: 100, reserve: 100 },
    needs_team: 2,
    open_questions: 3,
    jobs_without_r1: [],
    caller: { role: 'admin', can_switch: true, can_invite: true, can_edit_answers: true },
    tap: TAP,
    book: BOOK,
    ...over,
  };
}

function renderTab(o: WhatsappOverview = overview(), canSwitch = true) {
  const onChanged = vi.fn();
  const utils = render(
    <MemoryRouter>
      <WhatsappOverviewTab overview={o} canSwitch={canSwitch} onChanged={onChanged} onOpenTab={() => undefined} />
    </MemoryRouter>,
  );
  return { ...utils, onChanged };
}

beforeEach(() => {
  vi.clearAllMocks();
  fns.getWhatsappStaffReplySettings.mockResolvedValue({ on: false, version: 9, can_send: true });
  fns.setWhatsappStaffReplySwitch.mockResolvedValue({ status: 'ok', version: 10 });
  fns.setWhatsappTapSwitch.mockResolvedValue({ status: 'ok', version: 5 });
  fns.setWhatsappBookSwitch.mockResolvedValue({ status: 'ok', version: 7 });
  fns.setWhatsappNaturalSwitch.mockResolvedValue({ status: 'ok', version: 7 });
  fns.setWhatsappHinglishSwitch.mockResolvedValue({ status: 'ok', version: 7 });
  fns.setWhatsappSwitch.mockResolvedValue({ status: 'ok', version: 8 });
});

describe('Replies from the team', () => {
  it('asks first, says what it does, sends the version of its own read, then reads again', async () => {
    const user = userEvent.setup();
    const { onChanged } = renderTab();
    const sw = await screen.findByRole('switch', { name: 'Replies from the team' });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('Nobody can reply to WhatsApp chats from HIKU.')).toBeInTheDocument();
    await user.click(sw);
    const dialog = screen.getByRole('dialog', { name: 'Switch on: Replies from the team?' });
    expect(within(dialog).getByText(/TAs and admins can reply to candidates' WhatsApp chats from the Chats tab/)).toBeInTheDocument();
    expect(fns.setWhatsappStaffReplySwitch).not.toHaveBeenCalled();
    fns.getWhatsappStaffReplySettings.mockResolvedValue({ on: true, version: 10, can_send: true });
    await user.click(within(dialog).getByRole('button', { name: 'Switch on' }));
    expect(fns.setWhatsappStaffReplySwitch).toHaveBeenCalledWith(true, 9);
    expect(fns.setWhatsappSwitch).not.toHaveBeenCalled();
    expect(await screen.findByText('Replies from the team is now on.')).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Replies from the team' })).toHaveAttribute('aria-checked', 'true'));
  });

  it('someone else changed it first (409): says so, reads again', async () => {
    fns.setWhatsappStaffReplySwitch.mockRejectedValueOnce(new ApiError('version_conflict', 409, 'version_conflict'));
    const user = userEvent.setup();
    const { onChanged } = renderTab();
    await user.click(await screen.findByRole('switch', { name: 'Replies from the team' }));
    await user.click(screen.getByRole('button', { name: 'Switch on' }));
    expect(await screen.findByText(/Someone else changed this a moment ago/)).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalled();
    await waitFor(() => expect(fns.getWhatsappStaffReplySettings).toHaveBeenCalledTimes(2));
  });

  it('no row while the settings read is not there (404)', async () => {
    fns.getWhatsappStaffReplySettings.mockRejectedValue(new ApiError('not_found', 404, 'not_found'));
    renderTab();
    await screen.findByRole('switch', { name: 'Pause all first messages' });
    await waitFor(() => expect(fns.getWhatsappStaffReplySettings).toHaveBeenCalled());
    expect(screen.queryByText('Replies from the team')).toBeNull();
  });
});

describe('Call me now button (M053)', () => {
  it('the wait, today\'s four counts, and the switch asks first and sends the tap version', async () => {
    const user = userEvent.setup();
    renderTab();
    const sw = await screen.findByRole('switch', { name: 'Call me now button' });
    expect(screen.getByText("If the candidate doesn't tap, Christy calls after 120 minutes.")).toBeInTheDocument();
    const counts = screen.getByRole('group', { name: 'Call me now today' });
    expect(within(counts).getByText('Taps today').nextSibling).toHaveTextContent('5');
    expect(within(counts).getByText('Called within 2 minutes').nextSibling).toHaveTextContent('3');
    expect(within(counts).getByText('Missed after a tap').nextSibling).toHaveTextContent('1');
    expect(within(counts).getByText('Could not call').nextSibling).toHaveTextContent('2');
    expect(screen.queryByText(/new WhatsApp message isn't set up yet/)).toBeNull();
    await user.click(sw);
    const dialog = screen.getByRole('dialog', { name: 'Switch on: Call me now button?' });
    await user.click(within(dialog).getByRole('button', { name: 'Switch on' }));
    expect(fns.setWhatsappTapSwitch).toHaveBeenCalledWith(true, 4);
    expect(await screen.findByText('Call me now button is now on.')).toBeInTheDocument();
  });

  it('not armed (409 not_armed): its own sentence, never the code', async () => {
    const e = new ApiError('refused', 409, 'refused');
    e.refusal = 'not_armed';
    fns.setWhatsappTapSwitch.mockRejectedValueOnce(e);
    const user = userEvent.setup();
    renderTab();
    await user.click(await screen.findByRole('switch', { name: 'Call me now button' }));
    await user.click(screen.getByRole('button', { name: 'Switch on' }));
    expect(await screen.findByText("This can't be switched on yet: the server setting for Call me now is off.")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('not_armed');
  });

  it('not armed as a bare error code reads the same', async () => {
    fns.setWhatsappTapSwitch.mockRejectedValueOnce(new ApiError('not_armed', 409, 'not_armed'));
    const user = userEvent.setup();
    renderTab();
    await user.click(await screen.findByRole('switch', { name: 'Call me now button' }));
    await user.click(screen.getByRole('button', { name: 'Switch on' }));
    expect(await screen.findByText("This can't be switched on yet: the server setting for Call me now is off.")).toBeInTheDocument();
  });

  it('a tap version conflict reads like the other switches', async () => {
    fns.setWhatsappTapSwitch.mockRejectedValueOnce(new ApiError('version_conflict', 409, 'version_conflict'));
    const user = userEvent.setup();
    renderTab();
    await user.click(await screen.findByRole('switch', { name: 'Call me now button' }));
    await user.click(screen.getByRole('button', { name: 'Switch on' }));
    expect(await screen.findByText(/Someone else changed this a moment ago/)).toBeInTheDocument();
  });

  it('the template hint when the new message is not set up', async () => {
    renderTab(overview({ tap: { ...TAP, template_ready: false } }));
    expect(await screen.findByText("The new WhatsApp message isn't set up yet, so warm candidates still get today's message.")).toBeInTheDocument();
  });

  it.each([['null', null], ['absent (older API)', undefined]])('tap %s: no row', async (_label, tap) => {
    const o = overview();
    if (tap === undefined) delete o.tap;
    else o.tap = tap;
    renderTab(o);
    await screen.findByRole('switch', { name: 'Hello Christy message' });
    expect(screen.queryByText('Call me now button')).toBeNull();
    expect(screen.queryByText(/Taps today/)).toBeNull();
  });

  it('non-admins see On or Off, no switch to flip', async () => {
    renderTab(overview({ tap: { ...TAP, on: true } }), false);
    await waitFor(() => expect(screen.getByText('Replies from the team')).toBeInTheDocument());
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
    expect(screen.getByText('Call me now button').closest('[data-switch]')).toHaveTextContent('On');
  });

  it('has no axe violations with both rows', async () => {
    const { container } = renderTab();
    await screen.findByRole('switch', { name: 'Replies from the team' });
    await expect(container).toHaveNoViolations();
  });
});

describe('book row (M063): Book a call time', () => {
  const COPY = EXTRA_SWITCH_COPY.book;

  it('the row copy is the contract, word for word, in plain ASCII', () => {
    expect(COPY).toEqual({
      title: 'Book a call time',
      bot: 'christy',
      on: "Candidates can pick a time for Christy's call on WhatsApp, today or the next 3 days, between 9 AM and 9 PM. Christy asks them to confirm before she books it.",
      off: 'Candidates can no longer book a call time on WhatsApp. Calls already booked still go ahead.',
      whileOff: 'Candidates cannot book a call time on WhatsApp.',
    });
    expect(BOOK_NOT_ARMED_HINT).toBe("The server setting for booking a call time is off, so this switch can't be turned on yet.");
    expect(BOOK_NOT_ARMED_LINE).toBe("This can't be switched on yet: the server setting for booking a call time is off.");
    for (const line of [COPY.title, COPY.on, COPY.off, COPY.whileOff, BOOK_NOT_ARMED_HINT, BOOK_NOT_ARMED_LINE]) {
      expect(line).toMatch(/^[\x20-\x7e]+$/);
    }
  });

  it('sits in the Christy panel after the Call me now row', async () => {
    renderTab();
    const sw = await screen.findByRole('switch', { name: 'Book a call time' });
    const panel = screen.getByRole('region', { name: 'Christy' });
    expect(panel).toContainElement(sw);
    const rows = [...panel.querySelectorAll('[data-switch]')].map((el) => el.getAttribute('data-switch'));
    expect(rows.slice(-2)).toEqual(['tap', 'book']);
  });

  it('asks first with the on words, sends {switch: book} with the book version, then reads again', async () => {
    const user = userEvent.setup();
    const { onChanged } = renderTab();
    const sw = await screen.findByRole('switch', { name: 'Book a call time' });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(COPY.whileOff)).toBeInTheDocument();
    await user.click(sw);
    const dialog = screen.getByRole('dialog', { name: 'Switch on: Book a call time?' });
    expect(within(dialog).getByText(COPY.on)).toBeInTheDocument();
    expect(fns.setWhatsappBookSwitch).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Switch on' }));
    expect(fns.setWhatsappBookSwitch).toHaveBeenCalledWith(true, 6);
    expect(fns.setWhatsappSwitch).not.toHaveBeenCalled();
    expect(fns.setWhatsappTapSwitch).not.toHaveBeenCalled();
    expect(await screen.findByText('Book a call time is now on.')).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalled();
  });

  it('switching off asks with the off words and sends on: false', async () => {
    const user = userEvent.setup();
    renderTab(overview({ book: { ...BOOK, on: true } }));
    const sw = await screen.findByRole('switch', { name: 'Book a call time' });
    expect(sw).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText(COPY.on)).toBeInTheDocument();
    await user.click(sw);
    const dialog = screen.getByRole('dialog', { name: 'Switch off: Book a call time?' });
    expect(within(dialog).getByText(COPY.off)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Switch off' }));
    expect(fns.setWhatsappBookSwitch).toHaveBeenCalledWith(false, 6);
  });

  it('keyboard: Space on the focused switch opens the same question', async () => {
    const user = userEvent.setup();
    renderTab();
    const sw = await screen.findByRole('switch', { name: 'Book a call time' });
    sw.focus();
    await user.keyboard(' ');
    expect(screen.getByRole('dialog', { name: 'Switch on: Book a call time?' })).toBeInTheDocument();
  });

  it('the hint while the server setting is off, and none while it is on', async () => {
    const { unmount } = renderTab(overview({ book: { ...BOOK, armed: false } }));
    expect(await screen.findByText(BOOK_NOT_ARMED_HINT)).toBeInTheDocument();
    expect(screen.getByText(BOOK_NOT_ARMED_HINT).closest('[data-switch]')).toHaveAttribute('data-switch', 'book');
    unmount();
    renderTab();
    await screen.findByRole('switch', { name: 'Book a call time' });
    expect(screen.queryByText(BOOK_NOT_ARMED_HINT)).toBeNull();
  });

  it('not armed (409 not_armed): its own sentence, never the code, and reads again', async () => {
    const e = new ApiError('refused', 409, 'refused');
    e.refusal = 'not_armed';
    fns.setWhatsappBookSwitch.mockRejectedValueOnce(e);
    const user = userEvent.setup();
    const { onChanged } = renderTab(overview({ book: { ...BOOK, armed: false } }));
    await user.click(await screen.findByRole('switch', { name: 'Book a call time' }));
    await user.click(screen.getByRole('button', { name: 'Switch on' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(BOOK_NOT_ARMED_LINE);
    expect(document.body.textContent).not.toContain('not_armed');
    expect(document.body.textContent).not.toContain('Call me now is off');
    expect(onChanged).toHaveBeenCalled();
  });

  it('not armed as a bare error code reads the same', async () => {
    fns.setWhatsappBookSwitch.mockRejectedValueOnce(new ApiError('not_armed', 409, 'not_armed'));
    const user = userEvent.setup();
    renderTab();
    await user.click(await screen.findByRole('switch', { name: 'Book a call time' }));
    await user.click(screen.getByRole('button', { name: 'Switch on' }));
    expect(await screen.findByText(BOOK_NOT_ARMED_LINE)).toBeInTheDocument();
  });

  it('a book version conflict reads like the other switches', async () => {
    fns.setWhatsappBookSwitch.mockRejectedValueOnce(new ApiError('version_conflict', 409, 'version_conflict'));
    const user = userEvent.setup();
    renderTab();
    await user.click(await screen.findByRole('switch', { name: 'Book a call time' }));
    await user.click(screen.getByRole('button', { name: 'Switch on' }));
    expect(await screen.findByText(/Someone else changed this a moment ago/)).toBeInTheDocument();
  });

  it.each([['null', null], ['absent (older API)', undefined]])('book %s: no row, the page as before', async (_label, book) => {
    const o = overview();
    if (book === undefined) delete o.book;
    else o.book = book;
    renderTab(o);
    await screen.findByRole('switch', { name: 'Call me now button' });
    expect(screen.queryByText('Book a call time')).toBeNull();
    expect(screen.queryByText(BOOK_NOT_ARMED_HINT)).toBeNull();
    expect(document.querySelector('[data-switch="book"]')).toBeNull();
  });

  it('non-admins see On or Off, no switch to flip', async () => {
    renderTab(overview({ book: { ...BOOK, on: true } }), false);
    await waitFor(() => expect(screen.getByText('Book a call time')).toBeInTheDocument());
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
    expect(screen.getByText('Book a call time').closest('[data-switch]')).toHaveTextContent('On');
    expect(fns.setWhatsappBookSwitch).not.toHaveBeenCalled();
  });

  it('has no axe violations with the row and its hint', async () => {
    const { container } = renderTab(overview({ book: { ...BOOK, armed: false } }));
    await screen.findByRole('switch', { name: 'Book a call time' });
    await expect(container).toHaveNoViolations();
  });
});

describe('natural chat row (M066): Natural chat', () => {
  const COPY = EXTRA_SWITCH_COPY.natural;
  const NATURAL = { on: false, version: 9, armed: true };

  it('is drawn in the Both bots panel only when the overview carries it', async () => {
    const { unmount } = renderTab();
    await screen.findByRole('switch', { name: 'Book a call time' });
    expect(screen.queryByRole('switch', { name: 'Natural chat' })).toBeNull();
    unmount();
    renderTab(overview({ natural: NATURAL }));
    const sw = await screen.findByRole('switch', { name: 'Natural chat' });
    expect(screen.getByRole('region', { name: 'Both bots' })).toContainElement(sw);
    expect(screen.getByText(COPY.whileOff)).toBeInTheDocument();
    for (const line of [COPY.title, COPY.on, COPY.off, COPY.whileOff, NATURAL_NOT_ARMED_HINT, NATURAL_NOT_ARMED_LINE]) {
      expect(line).toMatch(/^[\x20-\x7e]+$/);
    }
  });

  it('asks first with the on and off words, and sends the natural version', async () => {
    const user = userEvent.setup();
    const { unmount } = renderTab(overview({ natural: NATURAL }));
    await user.click(await screen.findByRole('switch', { name: 'Natural chat' }));
    const dialog = screen.getByRole('dialog', { name: 'Switch on: Natural chat?' });
    expect(within(dialog).getByText(COPY.on)).toBeInTheDocument();
    expect(fns.setWhatsappNaturalSwitch).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Switch on' }));
    expect(fns.setWhatsappNaturalSwitch).toHaveBeenCalledWith(true, 9, 'natural');
    expect(fns.setWhatsappSwitch).not.toHaveBeenCalled();
    expect(await screen.findByText('Natural chat is now on.')).toBeInTheDocument();
    unmount();
    renderTab(overview({ natural: { ...NATURAL, on: true } }));
    await user.click(await screen.findByRole('switch', { name: 'Natural chat' }));
    const off = screen.getByRole('dialog', { name: 'Switch off: Natural chat?' });
    expect(within(off).getByText(COPY.off)).toBeInTheDocument();
    await user.click(within(off).getByRole('button', { name: 'Switch off' }));
    expect(fns.setWhatsappNaturalSwitch).toHaveBeenLastCalledWith(false, 9, 'natural');
  });

  it('not armed: the hint under the row, and its own sentence on a 409, never the code', async () => {
    const e = new ApiError('refused', 409, 'refused');
    e.refusal = 'not_armed';
    fns.setWhatsappNaturalSwitch.mockRejectedValueOnce(e);
    const user = userEvent.setup();
    renderTab(overview({ natural: { ...NATURAL, armed: false } }));
    expect(await screen.findByText(NATURAL_NOT_ARMED_HINT)).toBeInTheDocument();
    await user.click(await screen.findByRole('switch', { name: 'Natural chat' }));
    await user.click(screen.getByRole('button', { name: 'Switch on' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(NATURAL_NOT_ARMED_LINE);
    expect(document.body.textContent).not.toContain('not_armed');
  });
});

describe('everyday times row (M066 release B, N47)', () => {
  const COPY = EXTRA_SWITCH_COPY.natural_times;
  const NATURAL = { on: true, version: 9, armed: true, times: false };

  it('stands under Natural chat, only when the database has it; the hint while Natural chat is off', async () => {
    const { unmount } = renderTab(overview({ natural: { on: true, version: 9, armed: true } }));
    await screen.findByRole('switch', { name: 'Natural chat' });
    expect(screen.queryByRole('switch', { name: 'Everyday times' })).toBeNull();
    unmount();
    const on = renderTab(overview({ natural: NATURAL }));
    const sw = await screen.findByRole('switch', { name: 'Everyday times' });
    expect(screen.getByRole('region', { name: 'Both bots' })).toContainElement(sw);
    expect(screen.queryByText(NATURAL_PART_HINT)).toBeNull();
    for (const line of [COPY.title, COPY.on, COPY.off, COPY.whileOff, NATURAL_PART_HINT]) expect(line).toMatch(/^[\x20-\x7e]+$/);
    on.unmount();
    renderTab(overview({ natural: { ...NATURAL, on: false } }));
    expect(await screen.findByText(NATURAL_PART_HINT)).toBeInTheDocument();
  });

  it('asks first, sends its own name with the natural version, and has its own words', async () => {
    const user = userEvent.setup();
    renderTab(overview({ natural: NATURAL }));
    await user.click(await screen.findByRole('switch', { name: 'Everyday times' }));
    const dialog = screen.getByRole('dialog', { name: 'Switch on: Everyday times?' });
    expect(within(dialog).getByText(COPY.on)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Switch on' }));
    expect(fns.setWhatsappNaturalSwitch).toHaveBeenCalledWith(true, 9, 'natural_times');
    expect(await screen.findByText('Everyday times is now on.')).toBeInTheDocument();
  });
});

describe('N47: Hinglish replies, under Natural chat', () => {
  const COPY = EXTRA_SWITCH_COPY.natural_hinglish;
  const NATURAL = { on: true, version: 9, armed: true };

  it('is drawn only when the overview says whether it is on', async () => {
    const { unmount } = renderTab(overview({ natural: NATURAL }));
    await screen.findByRole('switch', { name: 'Natural chat' });
    expect(screen.queryByRole('switch', { name: 'Hinglish replies' })).toBeNull();
    unmount();
    renderTab(overview({ natural: { ...NATURAL, hinglish: false } }));
    const sw = await screen.findByRole('switch', { name: 'Hinglish replies' });
    expect(screen.getByRole('region', { name: 'Both bots' })).toContainElement(sw);
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(COPY.whileOff)).toBeInTheDocument();
    for (const line of [COPY.title, COPY.on, COPY.off, COPY.whileOff]) expect(line).toMatch(/^[ -~]+$/);
  });

  it('asks first, sends its own switch with the version of the read, and reads a refusal in words', async () => {
    const user = userEvent.setup();
    renderTab(overview({ natural: { ...NATURAL, hinglish: false } }));
    await user.click(await screen.findByRole('switch', { name: 'Hinglish replies' }));
    const dialog = screen.getByRole('dialog', { name: 'Switch on: Hinglish replies?' });
    expect(within(dialog).getByText(COPY.on)).toBeInTheDocument();
    const e = new ApiError('refused', 409, 'refused');
    e.refusal = 'not_armed';
    fns.setWhatsappHinglishSwitch.mockRejectedValueOnce(e);
    await user.click(within(dialog).getByRole('button', { name: 'Switch on' }));
    expect(fns.setWhatsappHinglishSwitch).toHaveBeenCalledWith(true, 9);
    expect(fns.setWhatsappNaturalSwitch).not.toHaveBeenCalled();
    expect(await screen.findByRole('alert')).toHaveTextContent(NATURAL_NOT_ARMED_LINE);
  });
});
