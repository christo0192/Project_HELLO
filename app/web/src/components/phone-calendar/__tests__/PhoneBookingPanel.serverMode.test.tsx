/**
 * M045 S11: the booking panel in SERVER mode reads no candidate list: its candidate field is the
 * type-ahead on `/api/candidates/pick`. In legacy mode it reads the list exactly as before (the
 * PhoneCalendarPage suites cover that path unchanged).
 *
 * Every name here is made up.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { listCandidates, getPhoneSlots, pick } = vi.hoisted(() => ({
  listCandidates: vi.fn(),
  getPhoneSlots: vi.fn(),
  pick: vi.fn(),
}));

vi.mock('../../../lib/auth', async (importOriginal) =>
  (await import('../../../test/signed-in')).authModuleWith(await importOriginal()),
);
vi.mock('../../../api', () => ({
  api: {
    listCandidates: (...args: unknown[]) => listCandidates(...args),
    getPhoneSlots: (...args: unknown[]) => getPhoneSlots(...args),
  },
  ApiError: class extends Error {},
}));
vi.mock('../../../lib/candidate-list-server', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/candidate-list-server')>('../../../lib/candidate-list-server');
  return { ...actual, fetchCandidatePick: (...args: unknown[]) => pick(...args) };
});

import { act } from '@testing-library/react';
import { PhoneBookingPanel } from '../PhoneBookingPanel';
import { signedIn } from '../../../test/signed-in';
import { fallBackToLegacyList, resetServerListForTests, ServerListOff } from '../../../lib/candidate-list-server';

beforeEach(() => {
  vi.clearAllMocks();
  resetServerListForTests();
  getPhoneSlots.mockReturnValue(new Promise(() => undefined));
  listCandidates.mockResolvedValue([]);
  pick.mockResolvedValue([{ id: 'c1', name: 'Made Up One', role_id: null, status_key: 'screened' }]);
});

const panel = () => (
  <PhoneBookingPanel id="book" today="2026-06-04" onClose={() => undefined} onCreate={async () => true} />
);

describe('PhoneBookingPanel', () => {
  it('server mode: a type-ahead, and no candidate list is read', async () => {
    signedIn.me = { userId: 'u', email: null, role: 'admin', active: true, serverCandidateList: true };
    const user = userEvent.setup();
    render(panel());
    const field = screen.getByRole('combobox', { name: 'Candidate' });
    await user.type(field, 'made');
    await user.click(await screen.findByRole('option', { name: /Made Up One/ }));
    expect(field).toHaveValue('Made Up One');
    expect(listCandidates).not.toHaveBeenCalled();
  });

  it('legacy mode: the candidate list is read as before', async () => {
    signedIn.me = { userId: 'u', email: null, role: 'admin', active: true };
    render(panel());
    await waitFor(() => expect(listCandidates).toHaveBeenCalledTimes(1));
    expect(pick).not.toHaveBeenCalled();
  });

  it('a 404 from the pick switches the panel to the legacy list', async () => {
    signedIn.me = { userId: 'u', email: null, role: 'admin', active: true, serverCandidateList: true };
    pick.mockImplementation(async () => {
      fallBackToLegacyList();
      throw new ServerListOff();
    });
    const user = userEvent.setup();
    render(panel());
    await user.type(screen.getByRole('combobox', { name: 'Candidate' }), 'made');
    await waitFor(() => expect(listCandidates).toHaveBeenCalledTimes(1));
  });

  it('the candidate chosen stays chosen when the mode changes while the panel is open', async () => {
    signedIn.me = { userId: 'u', email: null, role: 'admin', active: true, serverCandidateList: true };
    listCandidates.mockResolvedValue([{ id: 'c1', name: 'Made Up One', email: null, phone_e164: null, phone_valid: false, skills: [], experience_years: null, status: 'screened', role_id: null, created_at: '2026-06-01T00:00:00Z' }]);
    const user = userEvent.setup();
    render(panel());
    await user.type(screen.getByRole('combobox', { name: 'Candidate' }), 'made');
    await user.click(await screen.findByRole('option', { name: /Made Up One/ }));
    act(() => fallBackToLegacyList());
    // The legacy picker, its list read, and the same candidate chosen.
    await waitFor(() => expect(listCandidates).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('button', { name: /Made Up One/ })).toBeInTheDocument();
  });
});
