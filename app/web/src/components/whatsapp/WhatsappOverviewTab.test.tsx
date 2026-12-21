/**
 * M054 Overview rows: "Replies from the team" (its own settings read and switch) and M053's "Call me
 * now button" (the overview's `tap` field). Pins: both ask first and say what they do; each sends the
 * version it read; a version conflict reads again; no row when the read is not there (settings 404,
 * `tap` null or absent); the tap switch's 409 not_armed in its own words; the wait, the template hint
 * and today's four counts; non-admins see On or Off.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../lib/api-client';
import type { WhatsappOverview, WhatsappOverviewTap } from '../../lib/whatsapp';

const fns = vi.hoisted(() => ({
  setWhatsappSwitch: vi.fn(),
  setWhatsappTapSwitch: vi.fn(),
  getWhatsappStaffReplySettings: vi.fn(),
  setWhatsappStaffReplySwitch: vi.fn(),
  addLexyTestNumber: vi.fn(),
  clearLexyTestNumbers: vi.fn(),
}));
vi.mock('../../api', async () => ({ api: fns, ApiError: (await import('../../lib/api-client')).ApiError }));

import { WhatsappOverviewTab } from './WhatsappOverviewTab';

const TAP: WhatsappOverviewTap = { on: false, wait_minutes: 120, version: 4, template_ready: true, today: { taps: 5, dialled_2min: 3, missed: 1, lapsed: 2 } };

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
