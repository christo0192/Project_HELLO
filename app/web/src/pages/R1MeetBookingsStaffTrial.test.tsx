/**
 * The Meet bookings page's staff-trial switch (M044 S01): admins and interviewers; one switch per booking, labelled
 * with its slot; keyboard; its state announced. Enabled while the booking has no interview bot or its
 * bot is scheduled and not yet due (the API may then replace that bot, and the cell says so); disabled
 * with a plain reason once the interview is about to start, has started or is over. The answer replaces
 * the row in place (nothing is read again); a refusal is said in words. Both lines under the switch are
 * always there, so the row never changes height.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { R1MeetBooking, R1MeetBookingsBody } from '../lib/r1-meet-bookings';
import { meetBookingSlot } from '../lib/r1-meet-bookings';
import { R1MeetBookingsPage } from './R1MeetBookingsPage';

const mockApi = vi.hoisted(() => ({ listR1MeetBookings: vi.fn(), setR1MeetStaffTrial: vi.fn() }));
const mockRole = vi.hoisted(() => ({ value: 'admin' as 'admin' | 'interviewer' | 'viewer' | null }));

vi.mock('../api', () => ({
  api: mockApi,
  ApiError: class extends Error {
    status = 0;
  },
}));
// The page also asks whose cache it reads (lib/query/scope.ts): the rest of the module is the real one.
vi.mock('../lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/auth')>()),
  useAuthRole: () => mockRole.value,
}));

/** 10:30 on Tuesday 24 November 2026 in India. */
const NOW = new Date('2026-11-24T05:00:00.000Z');
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const booking = (over: Partial<R1MeetBooking> = {}): R1MeetBooking => ({
  id: uuid(1),
  candidate_id: '22222222-2222-4222-8222-222222222222',
  round_id: null,
  status: 'pending',
  reason: 'eligible',
  start_at: '2026-11-25T09:00:00.000Z',
  end_at: '2026-11-25T09:30:00.000Z',
  created_at: '2026-11-20T05:00:00.000Z',
  updated_at: '2026-11-21T06:15:00.000Z',
  version: 0,
  source: 'public_page',
  staff_trial: false,
  video_source: null,
  ...over,
});

const body = (bookings: R1MeetBooking[]): R1MeetBookingsBody => ({ meet_enabled: true, bookings, next_cursor: null });
const failure = (status: number, code: string) => Object.assign(new Error(code), { status, code });
const answer = (b: R1MeetBooking, botReplaced = false) => ({ booking: b, bot_replaced: botReplaced });

function open() {
  return render(
    <MemoryRouter initialEntries={['/interviews/meet-bookings']}>
      <Routes>
        <Route path="/interviews/meet-bookings" element={<R1MeetBookingsPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

const table = () => screen.findByRole('table', { name: 'Meet bookings' });
const slotText = (b: R1MeetBooking) => meetBookingSlot(b.start_at, b.end_at).text;
const switchFor = (b: R1MeetBooking) => screen.getByRole('switch', { name: `Staff trial for ${slotText(b)}` });
const statusLine = (b: R1MeetBooking) => within(switchFor(b).closest('td')!).getByRole('status');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  mockRole.value = 'admin';
  mockApi.listR1MeetBookings.mockReset();
  mockApi.setR1MeetStaffTrial.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('who sees it', () => {
  it('an interviewer: the column and a working switch, as an admin has', async () => {
    mockRole.value = 'interviewer';
    const row = booking();
    mockApi.listR1MeetBookings.mockResolvedValue(body([row]));
    mockApi.setR1MeetStaffTrial.mockResolvedValue(answer(booking({ staff_trial: true })));
    open();
    await table();
    expect(screen.getByRole('columnheader', { name: 'Staff trial' })).toBeInTheDocument();
    expect(switchFor(row)).not.toBeDisabled();
    await userEvent.setup().click(switchFor(row));
    expect(mockApi.setR1MeetStaffTrial).toHaveBeenCalledWith(row.id, true);
    await waitFor(() => expect(switchFor(row)).toHaveAttribute('aria-checked', 'true'));
  });

  it.each(['viewer', null] as const)('%s: no column, no switch, the list as before', async (role) => {
    mockRole.value = role;
    mockApi.listR1MeetBookings.mockResolvedValue(body([booking()]));
    open();
    await table();
    expect(screen.queryByRole('columnheader', { name: 'Staff trial' })).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('an older API that does not say the marker: no switch for that row', async () => {
    mockApi.listR1MeetBookings.mockResolvedValue(body([booking({ staff_trial: null })]));
    open();
    await table();
    expect(screen.getByRole('columnheader', { name: 'Staff trial' })).toBeInTheDocument();
    expect(screen.queryByRole('switch')).toBeNull();
  });
});

describe('which switches work', () => {
  const at = (n: number, status: string, startAt: string, over: Partial<R1MeetBooking> = {}) =>
    booking({ id: uuid(n), status, start_at: startAt, end_at: new Date(Date.parse(startAt) + 30 * 60_000).toISOString(), ...over });

  it('enabled: no bot yet, or a scheduled bot more than 30 minutes before the slot', async () => {
    const noBot = at(1, 'blocked', '2026-11-25T09:00:00.000Z', { reason: 'bot_cap_reached' });
    const scheduled = at(2, 'bot_scheduled', '2026-11-25T10:00:00.000Z', { video_source: 'speaker' });
    mockApi.listR1MeetBookings.mockResolvedValue(body([noBot, scheduled]));
    open();
    await table();
    expect(switchFor(noBot)).not.toBeDisabled();
    expect(switchFor(scheduled)).not.toBeDisabled();
    // What the scheduled bot records, as its description.
    expect(switchFor(scheduled)).toHaveAccessibleDescription('Video shows the usual speaker view');
  });

  it.each([
    ['bot_scheduled', '2026-11-24T05:20:00.000Z', 'The interview is about to start.'],
    ['in_call', '2026-11-24T04:50:00.000Z', 'The interview has started.'],
    ['completed', '2026-11-23T09:00:00.000Z', 'This booking is finished.'],
  ])('%s: disabled, with the reason as its description', async (status, startAt, reason) => {
    const row = at(3, status, startAt, { staff_trial: true, video_source: 'candidate' });
    mockApi.listR1MeetBookings.mockResolvedValue(body([row]));
    const user = userEvent.setup();
    open();
    await table();
    expect(switchFor(row)).toBeDisabled();
    expect(switchFor(row)).toHaveAttribute('aria-checked', 'true');
    expect(switchFor(row)).toHaveAccessibleDescription(reason);
    await user.click(switchFor(row));
    expect(mockApi.setR1MeetStaffTrial).not.toHaveBeenCalled();
  });
});

describe('changing it', () => {
  it('a click marks a booking with no bot: one PUT, the row replaced in place, nothing read again', async () => {
    const row = booking();
    mockApi.listR1MeetBookings.mockResolvedValue(body([row]));
    mockApi.setR1MeetStaffTrial.mockResolvedValue(answer({ ...row, staff_trial: true }));
    const user = userEvent.setup();
    open();
    await table();
    await user.click(switchFor(row));
    expect(mockApi.setR1MeetStaffTrial).toHaveBeenCalledWith(row.id, true);
    await waitFor(() => expect(switchFor(row)).toHaveAttribute('aria-checked', 'true'));
    expect(switchFor(row)).not.toBeDisabled();
    expect(statusLine(row)).toHaveTextContent('');
    expect(mockApi.listR1MeetBookings).toHaveBeenCalledTimes(1);
  });

  it('a scheduled bot: "may be replaced" while saving, then that it is being replaced', async () => {
    const row = booking({ status: 'bot_scheduled', video_source: 'speaker' });
    mockApi.listR1MeetBookings.mockResolvedValue(body([row]));
    let finish: (value: unknown) => void = () => undefined;
    mockApi.setR1MeetStaffTrial.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const user = userEvent.setup();
    open();
    await table();
    await user.click(switchFor(row));
    expect(switchFor(row)).toBeDisabled();
    expect(switchFor(row)).toHaveAttribute('aria-busy', 'true');
    expect(statusLine(row)).toHaveTextContent('Saving… the interview bot may be replaced.');
    // The API replaced it: the booking is back to "Booked" with no bot yet.
    finish(answer({ ...row, status: 'pending', staff_trial: true, video_source: 'speaker' }, true));
    await waitFor(() => expect(switchFor(row)).toHaveAttribute('aria-checked', 'true'));
    expect(statusLine(row)).toHaveTextContent('The interview bot is being replaced with one that records as chosen.');
    expect(switchFor(row)).not.toBeDisabled();
  });

  it('works from the keyboard (Space and Enter); focus stays on the switch', async () => {
    const row = booking();
    mockApi.listR1MeetBookings.mockResolvedValue(body([row]));
    mockApi.setR1MeetStaffTrial
      .mockResolvedValueOnce(answer({ ...row, staff_trial: true }))
      .mockResolvedValueOnce(answer({ ...row, staff_trial: false }));
    const user = userEvent.setup();
    open();
    await table();
    switchFor(row).focus();
    await user.keyboard(' ');
    await waitFor(() => expect(switchFor(row)).toHaveAttribute('aria-checked', 'true'));
    expect(switchFor(row)).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(switchFor(row)).toHaveAttribute('aria-checked', 'false'));
    expect(mockApi.setR1MeetStaffTrial.mock.calls).toEqual([[row.id, true], [row.id, false]]);
  });

  it.each([
    [409, 'This can no longer change: the interview bot is on its way or the interview is about to start.'],
    [403, 'Only admins can change this.'],
    [404, 'This booking is no longer available.'],
  ])('a %s refusal: said in words, the switch unchanged and usable again', async (status, words) => {
    const row = booking({ status: 'bot_scheduled' });
    mockApi.listR1MeetBookings.mockResolvedValue(body([row]));
    mockApi.setR1MeetStaffTrial.mockRejectedValue(failure(status, 'refused'));
    const user = userEvent.setup();
    open();
    await table();
    await user.click(switchFor(row));
    await waitFor(() => expect(statusLine(row)).toHaveTextContent(words));
    expect(switchFor(row)).toHaveAttribute('aria-checked', 'false');
    expect(switchFor(row)).not.toBeDisabled();
  });

  it('both lines are there before anything happens, so the row does not grow', async () => {
    const row = booking();
    mockApi.listR1MeetBookings.mockResolvedValue(body([row]));
    open();
    await table();
    expect(statusLine(row)).toHaveTextContent('');
    expect(statusLine(row).className).toContain('min-h-4');
    expect(statusLine(row)).toHaveAttribute('aria-live', 'polite');
    const description = document.getElementById(switchFor(row).getAttribute('aria-describedby')!)!;
    expect(description.querySelector('.min-h-4')).not.toBeNull();
  });
});
