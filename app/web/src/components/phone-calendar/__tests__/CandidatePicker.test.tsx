/**
 * M045 S11: the booking panel's candidate type-ahead (server mode). It asks `/api/candidates/pick`
 * only for a word of 3 characters or more, 250 ms after the typing stops, cancels the question in
 * flight, never lets an older answer win, and is a keyboard combobox (arrows, Enter, Escape) with one
 * polite live region.
 *
 * Every name here is made up.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pick = vi.fn();
vi.mock('../../../lib/candidate-list-server', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/candidate-list-server')>('../../../lib/candidate-list-server');
  return { ...actual, fetchCandidatePick: (...args: unknown[]) => pick(...args) };
});

import { CandidatePicker } from '../CandidatePicker';
import type { CandidatePickRow } from '../../../lib/candidate-list-server';

const ROWS: CandidatePickRow[] = [
  { id: 'c1', name: 'Made Up One', role_id: null, status_key: 'screened' },
  { id: 'c2', name: 'Made Up Two', role_id: null, status_key: 'new' },
];

let picked: CandidatePickRow | null = null;
function Host() {
  const [value, setValue] = useState<CandidatePickRow | null>(null);
  return (
    <div>
      <label id="who-label" htmlFor="who">Candidate</label>
      <CandidatePicker
        id="who"
        labelId="who-label"
        value={value}
        onChange={(next) => {
          picked = next;
          setValue(next);
        }}
      />
    </div>
  );
}

beforeEach(() => {
  pick.mockReset();
  picked = null;
});
afterEach(() => vi.useRealTimers());

describe('CandidatePicker', () => {
  it('asks nothing below 3 characters in a word, and says what to type', async () => {
    const user = userEvent.setup();
    render(<Host />);
    const field = screen.getByRole('combobox', { name: 'Candidate' });
    await user.type(field, 'ab cd');
    await new Promise((r) => setTimeout(r, 400));
    expect(pick).not.toHaveBeenCalled();
    expect(screen.getAllByText('Type at least 3 letters of a name or email.').length).toBeGreaterThan(0);
  });

  it('asks once after the typing settles, lists the matches with their status, and Enter picks the active one', async () => {
    pick.mockResolvedValue(ROWS);
    const user = userEvent.setup();
    render(<Host />);
    const field = screen.getByRole('combobox', { name: 'Candidate' });
    await user.type(field, 'made');
    await waitFor(() => expect(pick).toHaveBeenCalledTimes(1));
    expect(pick.mock.calls[0]![0]).toBe('made');
    const list = await screen.findByRole('listbox', { name: 'Candidate' });
    expect(list).toBeVisible();
    expect(field).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('option', { name: /Made Up One/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('2 candidates match.')).toBeInTheDocument();
    await user.keyboard('{ArrowDown}');
    expect(field).toHaveAttribute('aria-activedescendant', 'who-option-1');
    expect(screen.getByRole('option', { name: /Made Up Two/ })).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Enter}');
    expect(picked).toEqual(ROWS[1]);
    expect(field).toHaveValue('Made Up Two');
    expect(field).toHaveAttribute('aria-expanded', 'false');
  });

  it('cancels the question in flight, and an older answer arriving last never wins', async () => {
    let resolveFirst!: (rows: CandidatePickRow[]) => void;
    pick
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockResolvedValueOnce([ROWS[1]!]);
    const user = userEvent.setup();
    render(<Host />);
    const field = screen.getByRole('combobox', { name: 'Candidate' });
    await user.type(field, 'mad');
    await waitFor(() => expect(pick).toHaveBeenCalledTimes(1));
    await user.type(field, 'e up t');
    await waitFor(() => expect(pick).toHaveBeenCalledTimes(2));
    expect((pick.mock.calls[0]![1] as AbortSignal).aborted).toBe(true);
    await screen.findByRole('option', { name: /Made Up Two/ });
    await act(async () => resolveFirst(ROWS));
    expect(screen.queryByRole('option', { name: /Made Up One/ })).not.toBeInTheDocument();
  });

  it('says when nothing matches, and Escape closes the list then clears the text', async () => {
    pick.mockResolvedValue([]);
    const user = userEvent.setup();
    render(<Host />);
    const field = screen.getByRole('combobox', { name: 'Candidate' });
    await user.type(field, 'zzz');
    expect(await screen.findByText('No candidate matches “zzz”.')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(field).toHaveValue('');
  });

  it('says a failure and offers Try again', async () => {
    pick.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 503 })).mockResolvedValueOnce(ROWS);
    const user = userEvent.setup();
    render(<Host />);
    await user.type(screen.getByRole('combobox', { name: 'Candidate' }), 'made');
    expect(await screen.findByText(/Candidates couldn't be searched/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(pick).toHaveBeenCalledTimes(2));
  });

  it('words the status line as the legacy panel does, "(dialed N)" included', async () => {
    pick.mockResolvedValue([
      { id: 'c3', name: 'Made Up Three', role_id: null, status_key: 'queued', status: 'queued', phone_state: 'awaiting_retry', phone_state_reason: null, dial_count: 2 },
      { id: 'c4', name: 'Made Up Four', role_id: null, status_key: 'screened' },
    ]);
    const { candidateDisplayStatus } = await import('../../talent/status');
    const user = userEvent.setup();
    render(<Host />);
    await user.type(screen.getByRole('combobox', { name: 'Candidate' }), 'made');
    const three = await screen.findByRole('option', { name: /Made Up Three/ });
    const expected = candidateDisplayStatus({ status: 'queued', phone_state: 'awaiting_retry', phone_state_reason: null, dial_count: 2 }).label;
    expect(expected).toContain('dialed 2');
    expect(three).toHaveTextContent(expected);
    expect(screen.getByRole('option', { name: /Made Up Four/ })).toHaveTextContent('Screened');
  });
});
