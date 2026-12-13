/**
 * M045 S14: the Phone calendar on the browser data cache. The week (GET /api/phone/calendar) writes an
 * audit row when read: it is read once on every visit, never on focus, and a revisit paints the held
 * rows while that read runs. The Agent picker's names (GET /api/roles) write nothing: a revisit inside
 * five minutes asks nothing. A booking, a reschedule or a cancellation marks what it changed stale
 * (every calendar week, the candidate, the Candidates lists, the Dashboard) and reads the week on screen
 * again exactly once. The booking form's candidate list is the shared legacy list key: an opening
 * inside 30 seconds asks nothing, and the candidate picked survives a read of the list behind it.
 *
 * Every id and name here is made up (phoneFixtures).
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClientProvider, focusManager } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signedIn } from '../test/signed-in';
import { pickOption, stubMatchMedia } from '../components/design/__tests__/helpers';
import {
  ADMIN_ME,
  PHONE_BOOKING_CANDIDATES,
  PHONE_ROLES,
  apiFns,
  calendarResponse,
  phoneApi,
  slotsResponse,
} from '../components/phone-calendar/__tests__/phoneFixtures';
import { createAppQueryClient } from '../lib/query/client';
import { areaKeys, queryKeys, queryPrefix } from '../lib/query/keys';

vi.mock('../api', () => ({ api: phoneApi.api, ApiError: phoneApi.ApiError }));
vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/signed-in')).authModuleWith(await importOriginal()),
);

import { PhoneCalendarPage } from './PhoneCalendarPage';

/** The key prefix these pages use here: no session user outside the provider, the admin's role. */
const PREFIX = queryPrefix(null, 'admin');

let client: QueryClient;

function renderPage(search = '?week=2026-08-24') {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/phone-calendar${search}`]}>
        <PhoneCalendarPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  client = createAppQueryClient();
  signedIn.me = ADMIN_ME;
  apiFns.getPhoneCalendar.mockResolvedValue(calendarResponse());
  apiFns.getPhoneSlots.mockResolvedValue(slotsResponse());
  apiFns.listCandidates.mockResolvedValue(PHONE_BOOKING_CANDIDATES);
  apiFns.listRoles.mockResolvedValue(PHONE_ROLES);
  apiFns.scheduleCandidatePhoneAppointment.mockResolvedValue({
    ok: true,
    appointment_id: 'new-1',
    version: 1,
    engagement_state: 'scheduled',
    prereqs_pending: false,
    superseded_appointment_id: null,
  });
  apiFns.cancelPhoneAppointment.mockResolvedValue({ ok: true, appointment_id: 'appt-1', version: 2, already_cancelled: false });
  stubMatchMedia(false, '(max-width: 639px)');
});

afterEach(() => {
  client.clear();
  expect(apiFns.getMe).not.toHaveBeenCalled();
});

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

describe('a revisit', () => {
  it('paints the held week at once, reads the audited week once more, and asks nothing for the names', async () => {
    const first = renderPage();
    await screen.findByRole('table');
    await settle();
    expect(apiFns.getPhoneCalendar).toHaveBeenCalledTimes(1);
    expect(apiFns.listRoles).toHaveBeenCalledTimes(1);
    first.unmount();

    renderPage();
    // At once, before the visit's own read answers: the held rows, no loading state.
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.queryByText('Loading the phone calendar…')).not.toBeInTheDocument();
    // A quiet read behind the rows: not the "Refreshing…" of an explicit re-read.
    expect(screen.queryByText('Refreshing…')).not.toBeInTheDocument();
    await settle();
    expect(apiFns.getPhoneCalendar).toHaveBeenCalledTimes(2);
    expect(apiFns.listRoles).toHaveBeenCalledTimes(1);
  });

  it('never reads the week again on focus', async () => {
    renderPage();
    await screen.findByRole('table');
    await settle();
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await settle();
    expect(apiFns.getPhoneCalendar).toHaveBeenCalledTimes(1);
    expect(apiFns.listRoles).toHaveBeenCalledTimes(1);
    act(() => focusManager.setFocused(undefined));
  });

  it('shows a week not read yet in its loading state, as before', async () => {
    renderPage();
    await screen.findByRole('table');
    apiFns.getPhoneCalendar.mockReturnValue(new Promise(() => {}));
    await userEvent.click(screen.getByRole('button', { name: 'Next week' }));
    expect(await screen.findByText('Loading the phone calendar…')).toBeInTheDocument();
  });
});

describe('after a write', () => {
  it('marks what a cancellation changed stale and reads the week on screen again exactly once', async () => {
    // Held answers of other pages, all fresh: the write must mark each of them stale.
    const otherWeek = queryKeys.phoneCalendar(PREFIX, '2026-08-30T18:30:00.000Z', '2026-09-06T18:30:00.000Z');
    client.setQueryData(otherWeek, calendarResponse());
    client.setQueryData(queryKeys.candidateList(PREFIX, null), PHONE_BOOKING_CANDIDATES);
    client.setQueryData(queryKeys.dashboardSummary(PREFIX, 'legacy'), { assessed_count: 0 });
    client.setQueryData(queryKeys.phoneHalt(PREFIX), { halted: false });

    renderPage();
    await screen.findByRole('table');
    await settle();
    expect(apiFns.getPhoneCalendar).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole('button', { name: /ATS-4417/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel appointment' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel it' }));
    await waitFor(() => expect(apiFns.cancelPhoneAppointment).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(apiFns.getPhoneCalendar).toHaveBeenCalledTimes(2));
    await settle();
    // One re-read of the week on screen, no second one from the invalidation.
    expect(apiFns.getPhoneCalendar).toHaveBeenCalledTimes(2);

    expect(client.getQueryState(otherWeek)?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.candidateList(PREFIX, null))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.dashboardSummary(PREFIX, 'legacy'))?.isInvalidated).toBe(true);
    // The halt switch is not the calendar's: left alone.
    expect(client.getQueryState(queryKeys.phoneHalt(PREFIX))?.isInvalidated).toBe(false);
    // Nothing else was read because of it.
    expect(apiFns.listCandidates).not.toHaveBeenCalled();
  });

  it('marks the booked candidate’s record stale', async () => {
    const candidateKey = queryKeys.candidate(PREFIX, 'cand-1');
    client.setQueryData(candidateKey, { id: 'cand-1' });
    client.setQueryData(queryKeys.candidateSub(PREFIX, 'cand-1', 'phone-cycles'), { cycles: [] });

    renderPage();
    await screen.findByRole('table');
    await userEvent.click(screen.getByRole('button', { name: 'Book a screening' }));
    await screen.findByRole('button', { name: /^Candidate/ });
    await pickOption(userEvent.setup(), /^Candidate/, /./);
    await userEvent.click((await screen.findAllByRole('radio'))[0]);
    await userEvent.click(screen.getByRole('button', { name: 'Book' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(apiFns.scheduleCandidatePhoneAppointment).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(client.getQueryState(candidateKey)?.isInvalidated).toBe(true));
    expect(client.getQueryState(queryKeys.candidateSub(PREFIX, 'cand-1', 'phone-cycles'))?.isInvalidated).toBe(true);
    expect(areaKeys.candidate(PREFIX, 'cand-1')).toEqual(candidateKey);
  });
});

describe('the booking form’s candidate list', () => {
  it('asks nothing when the form opens again inside 30 seconds', async () => {
    renderPage();
    await screen.findByRole('table');
    const book = screen.getByRole('button', { name: 'Book a screening' });
    await userEvent.click(book);
    await screen.findByRole('button', { name: /^Candidate/ });
    expect(apiFns.listCandidates).toHaveBeenCalledTimes(1);
    await userEvent.click(book);
    expect(screen.queryByRole('region', { name: 'Book a phone screening' })).not.toBeInTheDocument();
    await userEvent.click(book);
    // The held list at once: no "Loading candidates…".
    const panel = screen.getByRole('region', { name: 'Book a phone screening' });
    expect(within(panel).getByRole('button', { name: /^Candidate/ })).toBeInTheDocument();
    await settle();
    expect(apiFns.listCandidates).toHaveBeenCalledTimes(1);
  });

  it('keeps the candidate picked through a read of the list behind it', async () => {
    renderPage();
    await screen.findByRole('table');
    await userEvent.click(screen.getByRole('button', { name: 'Book a screening' }));
    await screen.findByRole('button', { name: /^Candidate/ });
    await pickOption(userEvent.setup(), /^Candidate/, 'Asha Rao');
    expect(screen.getByRole('button', { name: /^Candidate/ })).toHaveAccessibleName(/Asha Rao/);

    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.candidateList(PREFIX, null) });
    });
    await settle();
    expect(apiFns.listCandidates).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: /^Candidate/ })).toHaveAccessibleName(/Asha Rao/);
    // Still ready to book: the slot grid did not lose its candidate either.
    expect(screen.getAllByRole('radio').length).toBeGreaterThan(0);
  });
});
