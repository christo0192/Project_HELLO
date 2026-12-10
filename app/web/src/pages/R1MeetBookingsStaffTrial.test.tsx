/**
 * The Meet bookings page's staff-trial switch (M044 S01): admins only; one switch per booking that has
 * no interview bot yet, labelled with its slot; keyboard; its state announced; the answer replaces the
 * row in place (nothing is read again); a refusal is said in words, in a line that is always there, so
 * the row never changes height. Once the bot exists the switch goes and the cell says what was chosen.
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
vi.mock('../lib/auth', () => ({ useAuthRole: () => mockRole.value }));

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
  it.each(['viewer', 'interviewer', null] as const)('%s: no column, no switch, the list as before', async (role) => {
    mockRole.value = role;
    mockApi.listR1MeetBookings.mockResolvedValue(body([booking()]));
    open();
    await table();
    expect(screen.queryByRole('columnheader', { name: 'Staff trial' })).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('an admin: a Staff trial column with one switch per booking that has no bot yet', async () => {
    const open1 = booking();
    const open2 = booking({ id: uuid(2), status: 'blocked', reason: 'bot_cap_reached', start_at: '2026-11-25T10:00:00.000Z', end_at: '2026-11-25T10:30:00.000Z' });
    const withBot = booking({ id: uuid(3), status: 'bot_scheduled', start_at: '2026-11-25T11:00:00.000Z', end_at: '2026-11-25T11:30:00.000Z' });
    mockApi.listR1MeetBookings.mockResolvedValue(body([open1, open2, withBot]));
    open();
    await table();
    expect(screen.getByRole('columnheader', { name: 'Staff trial' })).toBeInTheDocument();
    expect(screen.getAllByRole('switch')).toHaveLength(2);
    expect(switchFor(open1)).toHaveAttribute('aria-checked', 'false');
    expect(switchFor(open2)).toHaveAttribute('aria-checked', 'false');
  });

  it('an older API that does not say the marker: no switch for that row', async () => {
    mockApi.listR1MeetBookings.mockResolvedValue(body([booking({ staff_trial: null })]));
    open();
    await table();
    expect(screen.queryByRole('switch')).toBeNull();
  });
});

describe('changing it', () => {
  it('a click marks it: one PUT, the answer replaces the row, the state is announced, nothing is read again', async () => {
    const row = booking();
    mockApi.listR1MeetBookings.mockResolvedValue(body([row]));
    mockApi.setR1MeetStaffTrial.mockResolvedValue({ ...row, staff_trial: true });
    const user = userEvent.setup();
    open();
    await table();
    await user.click(switchFor(row));
    expect(mockApi.setR1MeetStaffTrial).toHaveBeenCalledTimes(1);
    expect(mockApi.setR1MeetStaffTrial).toHaveBeenCalledWith(row.id, true);
    await waitFor(() => expect(switchFor(row)).toHaveAttribute('aria-checked', 'true'));
    expect(switchFor(row)).not.toBeDisabled();
    expect(mockApi.listR1MeetBookings).toHaveBeenCalledTimes(1);
  });

  it('works from the keyboard (Tab to it, Space and Enter)', async () => {
    const row = booking();
    mockApi.listR1MeetBookings.mockResolvedValue(body([row]));
    mockApi.setR1MeetStaffTrial
      .mockResolvedValueOnce({ ...row, staff_trial: true })
      .mockResolvedValueOnce({ ...row, staff_trial: false });
    const user = userEvent.setup();
    open();
    await table();
    switchFor(row).focus();
    expect(switchFor(row)).toHaveFocus();
    await user.keyboard(' ');
    await waitFor(() => expect(switchFor(row)).toHaveAttribute('aria-checked', 'true'));
    expect(switchFor(row)).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(switchFor(row)).toHaveAttribute('aria-checked', 'false'));
    expect(mockApi.setR1MeetStaffTrial.mock.calls).toEqual([[row.id, true], [row.id, false]]);
  });

  it('while it saves: the switch is off-limits and says so; a second click asks nothing', async () => {
    const row = booking();
    mockApi.listR1MeetBookings.mockResolvedValue(body([row]));
    let finish: (value: R1MeetBooking) => void = () => undefined;
    mockApi.setR1MeetStaffTrial.mockReturnValue(new Promise<R1MeetBooking>((resolve) => { finish = resolve; }));
    const user = userEvent.setup();
    open();
    await table();
    await user.click(switchFor(row));
    expect(switchFor(row)).toBeDisabled();
    expect(switchFor(row)).toHaveAttribute('aria-busy', 'true');
    const cell = switchFor(row).closest('td')!;
    expect(within(cell).getByRole('status')).toHaveTextContent('Saving…');
    await user.click(switchFor(row));
    expect(mockApi.setR1MeetStaffTrial).toHaveBeenCalledTimes(1);
    finish({ ...row, staff_trial: true });
    await waitFor(() => expect(switchFor(row)).not.toBeDisabled());
    expect(within(cell).getByRole('status')).toHaveTextContent('');
  });

  it.each([
    [409, 'This booking already has its interview bot, so it can no longer change.'],
    [403, 'Only admins can change this.'],
    [404, 'This booking is no longer available.'],
  ])('a %s refusal: said in words, the switch unchanged and usable again', async (status, words) => {
    const row = booking();
    mockApi.listR1MeetBookings.mockResolvedValue(body([row]));
    mockApi.setR1MeetStaffTrial.mockRejectedValue(failure(status, 'refused'));
    const user = userEvent.setup();
    open();
    await table();
    await user.click(switchFor(row));
    const cell = switchFor(row).closest('td')!;
    await waitFor(() => expect(within(cell).getByRole('status')).toHaveTextContent(words));
    expect(switchFor(row)).toHaveAttribute('aria-checked', 'false');
    expect(switchFor(row)).not.toBeDisabled();
  });

  it('the line for "Saving" and refusals is there before anything happens, so the row does not grow', async () => {
    const row = booking();
    mockApi.listR1MeetBookings.mockResolvedValue(body([row]));
    open();
    await table();
    const line = within(switchFor(row).closest('td')!).getByRole('status');
    expect(line).toHaveTextContent('');
    expect(line.className).toContain('min-h-4');
    expect(line).toHaveAttribute('aria-live', 'polite');
  });
});

describe('once the bot exists', () => {
  it('a marked booking says so, and what its bot records; no switch', async () => {
    mockApi.listR1MeetBookings.mockResolvedValue(
      body([
        booking({ status: 'bot_scheduled', staff_trial: true, video_source: 'candidate' }),
        booking({ id: uuid(2), status: 'completed', reason: 'attempt_settled', staff_trial: true, video_source: 'speaker', start_at: '2026-11-25T10:00:00.000Z', end_at: '2026-11-25T10:30:00.000Z' }),
      ]),
    );
    open();
    await table();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.getAllByText('Staff trial', { selector: 'p' })).toHaveLength(2);
    expect(screen.getByText('Video shows the candidate only')).toBeInTheDocument();
    expect(screen.getByText('Video shows the usual speaker view')).toBeInTheDocument();
  });

  it('an unmarked booking with a usual bot: an empty cell', async () => {
    const row = booking({ status: 'bot_scheduled', video_source: 'speaker' });
    mockApi.listR1MeetBookings.mockResolvedValue(body([row]));
    open();
    await table();
    expect(screen.queryByText('Video shows the usual speaker view')).toBeNull();
    expect(screen.queryByText('Staff trial', { selector: 'p' })).toBeNull();
  });
});
