/**
 * R1Section: the Send R1 card and the R1 rounds panel on the candidate page.
 *
 * Pins, in order: who sees what by role; the disabled state for every
 * availability answer; a server that does not run R1 (no card at all, and no
 * flash of one); the send flow (attestation, one-time link, copy, dismissal,
 * focus); what Send does beside existing rounds, including the one-retake
 * rule for a round that ended after counting an attempt; the lifecycle
 * actions, their confirmations and who is offered them (an admin, or the
 * interviewer who created the round); the results placeholder; failure
 * handling; and keyboard and axe coverage of every visible state.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { R1ListedAttempt, R1Round } from '../../../lib/r1-types';
import { ApiError } from '../../../api';
import { R1_RESULT_WITHHELD, r1ResultLine } from '../../../lib/r1';
import { R1Section } from '../R1Section';

const api = vi.hoisted(() => ({
  listR1Rounds: vi.fn(),
  getR1Availability: vi.fn(),
  sendR1Round: vi.fn(),
  cancelR1Round: vi.fn(),
  reissueR1Round: vi.fn(),
  grantR1Retake: vi.fn(),
}));

vi.mock('../../../api', () => ({
  api,
  ApiError: class extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
}));

const LINK = `https://app.example.test/candidate/r1#${'ab12'.repeat(16)}`;

function round(over: Partial<R1Round> = {}): R1Round {
  return {
    id: 'round-1',
    status: 'invited',
    expires_at: '2099-10-09T10:00:00.000Z',
    attempts_allowed: 2,
    attempts_counted: 0,
    recommendation: null,
    overall: null,
    created_at: '2026-10-06T10:00:00.000Z',
    created_by: 'user-1',
    ...over,
  };
}

function listed(over: Partial<R1ListedAttempt> = {}): R1ListedAttempt {
  return {
    session_id: 'session-1',
    attempt_number: 1,
    counted: true,
    outcome: 'complete',
    in_progress: false,
    session_status: 'completed',
    started_at: null,
    ended_at: '2026-10-07T10:00:00.000Z',
    consent_withdrawn: false,
    recording: { state: 'none' },
    ...over,
  };
}

function renderSection(
  role: 'admin' | 'interviewer' | 'viewer' = 'interviewer',
  userId: string | null = 'user-1',
) {
  return render(
    <MemoryRouter>
      <R1Section candidateId="cand-1" candidateName="Ava Rao" role={role} userId={userId} />
    </MemoryRouter>,
  );
}

/** The card has finished its reads and is on screen (it draws nothing before that). */
async function settled() {
  await screen.findByRole('heading', { name: 'R1 interview' });
}

const sendButton = () => screen.getByRole('button', { name: 'Send R1' });

beforeEach(() => {
  vi.clearAllMocks();
  api.listR1Rounds.mockResolvedValue({ rounds: [] });
  api.getR1Availability.mockResolvedValue({ state: 'ready', hold_minutes: 55 });
  api.sendR1Round.mockResolvedValue({
    id: 'round-9',
    status: 'invited',
    expires_at: '2026-10-09T10:00:00.000Z',
    join_url: LINK,
  });
  api.cancelR1Round.mockResolvedValue({ ok: true });
  api.reissueR1Round.mockResolvedValue({ id: 'round-1', join_url: LINK });
  api.grantR1Retake.mockResolvedValue({ ok: true });
});

describe('who sees what', () => {
  it('shows an interviewer the card with Send R1 and the plan facts', async () => {
    renderSection('interviewer');
    expect(await screen.findByRole('heading', { name: 'R1 interview' })).toBeInTheDocument();
    await settled();
    expect(sendButton()).toBeEnabled();
    expect(screen.getByText(/shown once, valid for 72 hours, with one retake/)).toBeInTheDocument();
    expect(screen.getByText('No R1 round has been sent yet.')).toBeInTheDocument();
  });

  it('renders nothing for a viewer with no rounds, and never reads availability', async () => {
    const { container } = renderSection('viewer');
    await waitFor(() => expect(api.listR1Rounds).toHaveBeenCalledWith('cand-1'));
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    expect(api.getR1Availability).not.toHaveBeenCalled();
  });

  it('shows a viewer the rounds read-only, with no buttons at all', async () => {
    api.listR1Rounds.mockResolvedValue({ rounds: [round()] });
    renderSection('viewer');
    expect(await screen.findByRole('list', { name: 'R1 rounds' })).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    // The one link reads: it opens the review, which a viewer may read.
    expect(screen.getAllByRole('link').map((link) => link.textContent)).toEqual(['Open R1 review']);
  });

  it('renders nothing when the API says the candidate is not theirs (403)', async () => {
    api.listR1Rounds.mockRejectedValue(new ApiError('access_denied', 403));
    const { container } = renderSection('interviewer');
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });
});

describe('the disabled state', () => {
  it.each([
    ['disabled', 'R1 is switched off'],
    ['paused', 'R1 is paused'],
    ['capacity_exhausted', 'This month’s R1 allowance is used up'],
    ['role_not_configured', 'R1 is not set up yet'],
    ['config_invalid', 'R1 is off because of a configuration problem'],
  ])('shows why for %s and keeps the button inert but focusable', async (state, title) => {
    api.getR1Availability.mockResolvedValue({ state, hold_minutes: 55 });
    const user = userEvent.setup();
    renderSection('interviewer');
    expect(await screen.findByText(title)).toBeInTheDocument();
    const button = sendButton();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).not.toBeDisabled();
    // The reason is the button's description, so it is read, not just seen.
    const reasonId = button.getAttribute('aria-describedby')!;
    expect(document.getElementById(reasonId)).toHaveTextContent(title);
    await user.click(button);
    expect(screen.queryByRole('group', { name: /Send R1 to/ })).not.toBeInTheDocument();
  });

  it('points an admin at R1 settings when the fix lives there, and nobody else', async () => {
    api.getR1Availability.mockResolvedValue({ state: 'paused', hold_minutes: 55 });
    const { unmount } = renderSection('admin');
    const link = await screen.findByRole('link', { name: 'Open R1 settings' });
    expect(link).toHaveAttribute('href', '/admin/r1');
    unmount();
    renderSection('interviewer');
    await screen.findByText('R1 is paused');
    expect(screen.queryByRole('link', { name: 'Open R1 settings' })).not.toBeInTheDocument();
  });

  it('offers no settings link for states an admin cannot fix there', async () => {
    api.getR1Availability.mockResolvedValue({ state: 'role_not_configured', hold_minutes: 55 });
    renderSection('admin');
    await screen.findByText('R1 is not set up yet');
    expect(screen.queryByRole('link', { name: 'Open R1 settings' })).not.toBeInTheDocument();
  });

  it('shows why, beside a past unused round, when the server is not deployed', async () => {
    api.getR1Availability.mockResolvedValue({ state: 'not_deployed', hold_minutes: 55 });
    api.listR1Rounds.mockResolvedValue({ rounds: [round({ status: 'expired' })] });
    renderSection('admin');
    expect(await screen.findByText('R1 is not live on this server yet')).toBeInTheDocument();
    expect(sendButton()).toHaveAttribute('aria-disabled', 'true');
    // Flipping the switch in R1 settings would do nothing, so an admin is not sent there.
    expect(screen.queryByRole('link', { name: 'Open R1 settings' })).not.toBeInTheDocument();
    expect(screen.queryByText(/switch R1 on in R1 settings/)).not.toBeInTheDocument();
  });

  it('treats an unreadable availability as unknown: no reason, Send still offered', async () => {
    api.getR1Availability.mockRejectedValue(new ApiError('service_unavailable', 503));
    renderSection('interviewer');
    await settled();
    expect(sendButton()).not.toHaveAttribute('aria-disabled');
    expect(screen.queryByText(/R1 is (switched off|paused)/)).not.toBeInTheDocument();
  });
});

describe('a server that does not run R1 (not_deployed: production today)', () => {
  beforeEach(() => {
    api.getR1Availability.mockResolvedValue({ state: 'not_deployed', hold_minutes: 55 });
  });

  it.each(['admin', 'interviewer'] as const)('draws no card for %s, no rounds', async (role) => {
    const { container } = renderSection(role);
    await waitFor(() => expect(api.getR1Availability).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(api.listR1Rounds).toHaveBeenCalledTimes(1));
    // Let both answers land; the card must never have been drawn for them.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole('heading', { name: 'R1 interview' })).not.toBeInTheDocument();
    expect(screen.queryByText('R1 is not live on this server yet')).not.toBeInTheDocument();
  });

  it('keeps the card, with its reason, when a round already exists to show', async () => {
    api.listR1Rounds.mockResolvedValue({ rounds: [round({ status: 'completed' })] });
    renderSection('interviewer');
    expect(await screen.findByRole('list', { name: 'R1 rounds' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'R1 interview' })).toBeInTheDocument();
  });

  it('never flashes the card while availability is still unknown', async () => {
    let answer: (value: unknown) => void = () => undefined;
    api.getR1Availability.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const { container } = renderSection('interviewer');
    await waitFor(() => expect(api.listR1Rounds).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The rounds are in; the card waits for what decides whether it exists at all.
    expect(container).toBeEmptyDOMElement();
    answer({ state: 'not_deployed', hold_minutes: 55 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(container).toBeEmptyDOMElement();
  });

  it('draws the card once a live server answers ready', async () => {
    let answer: (value: unknown) => void = () => undefined;
    api.getR1Availability.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const { container } = renderSection('interviewer');
    await waitFor(() => expect(api.listR1Rounds).toHaveBeenCalledTimes(1));
    expect(container).toBeEmptyDOMElement();
    answer({ state: 'ready', hold_minutes: 55 });
    expect(await screen.findByRole('heading', { name: 'R1 interview' })).toBeInTheDocument();
    expect(sendButton()).toBeEnabled();
  });

  it('still draws the card, with Send offered, when availability cannot be read', async () => {
    api.getR1Availability.mockRejectedValue(new ApiError('service_unavailable', 503));
    renderSection('interviewer');
    await settled();
    expect(sendButton()).toBeEnabled();
  });

  it('shows a rounds failure at once, without waiting for availability', async () => {
    api.getR1Availability.mockReturnValue(new Promise(() => undefined));
    api.listR1Rounds.mockRejectedValue(new ApiError('service_unavailable', 503));
    renderSection('interviewer');
    expect(await screen.findByRole('alert')).toHaveTextContent('R1 rounds could not be loaded.');
  });
});

describe('sending R1', () => {
  it('asks for the India attestation before it will create a link', async () => {
    const user = userEvent.setup();
    renderSection();
    await settled();
    await user.click(sendButton());

    const well = await screen.findByRole('group', { name: 'Send R1 to Ava Rao' });
    expect(within(well).getByText(/valid for 72 hours and allows one retake/)).toBeInTheDocument();
    expect(within(well).getByText(/reserves 55 minutes/)).toBeInTheDocument();
    const attest = within(well).getByRole('checkbox', {
      name: 'I confirm this candidate is located in India.',
    });
    expect(attest).toHaveFocus();
    const create = within(well).getByRole('button', { name: 'Create link' });
    expect(create).toBeDisabled();
    await user.click(attest);
    expect(create).toBeEnabled();
    expect(api.sendR1Round).not.toHaveBeenCalled();
  });

  it('closes on Escape and on Cancel, returning focus to Send R1', async () => {
    const user = userEvent.setup();
    renderSection();
    await settled();
    await user.click(sendButton());
    await screen.findByRole('group', { name: /Send R1 to/ });
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: /Send R1 to/ })).not.toBeInTheDocument();
    expect(sendButton()).toHaveFocus();

    await user.click(sendButton());
    await user.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('group', { name: /Send R1 to/ })).not.toBeInTheDocument();
    expect(sendButton()).toHaveFocus();
  });

  it('can be driven by keyboard alone', async () => {
    const user = userEvent.setup();
    renderSection();
    await settled();
    sendButton().focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('checkbox')).toHaveFocus();
    await user.keyboard(' ');
    await user.tab();
    expect(screen.getByRole('button', { name: 'Create link' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(await screen.findByLabelText('R1 link for the candidate')).toHaveFocus();
    expect(api.sendR1Round).toHaveBeenCalledWith('cand-1', { india_location_attested: true });
  });

  it('shows the link once, selected and focused, with the 72-hour warning', async () => {
    const user = userEvent.setup();
    renderSection();
    await settled();
    await user.click(sendButton());
    await user.click(await screen.findByRole('checkbox'));
    api.listR1Rounds.mockResolvedValue({ rounds: [round({ id: 'round-9' })] });
    await user.click(screen.getByRole('button', { name: 'Create link' }));

    expect(api.sendR1Round).toHaveBeenCalledTimes(1);
    expect(api.sendR1Round).toHaveBeenCalledWith('cand-1', { india_location_attested: true });
    const field = await screen.findByLabelText('R1 link for the candidate');
    expect(field).toHaveValue(LINK);
    expect(field).toHaveAttribute('readonly');
    expect(field).toHaveFocus();
    const group = screen.getByRole('group', { name: 'Candidate link' });
    expect(group).toHaveTextContent(/shown once/);
    expect(group).toHaveTextContent(/valid for 72 hours/);
    expect(screen.getByText('R1 link created. Copy it now: it is shown once.')).toBeInTheDocument();
    // The new round is read back, and Send R1 gives way to the round's actions.
    await waitFor(() => expect(api.listR1Rounds).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('button', { name: 'Send R1' })).not.toBeInTheDocument();
  });

  it('copies the link, and drops it for good once the person says they have it', async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText');
    renderSection();
    await settled();
    await user.click(sendButton());
    await user.click(await screen.findByRole('checkbox'));
    api.listR1Rounds.mockResolvedValue({ rounds: [round({ id: 'round-9' })] });
    await user.click(screen.getByRole('button', { name: 'Create link' }));
    await screen.findByLabelText('R1 link for the candidate');

    await user.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(writeText).toHaveBeenCalledWith(LINK);
    expect(await screen.findByText('Link copied to the clipboard.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'I have copied the link' }));
    expect(screen.queryByLabelText('R1 link for the candidate')).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue(LINK)).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(LINK);
    // Focus lands on the card, not on a control that just vanished.
    expect(screen.getByRole('heading', { name: 'R1 interview' })).toHaveFocus();
  });

  it('says so, and keeps the link selected, when the clipboard is refused', async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
    renderSection();
    await settled();
    await user.click(sendButton());
    await user.click(await screen.findByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Create link' }));
    await screen.findByLabelText('R1 link for the candidate');
    await user.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(await screen.findByText(/Copy failed/)).toBeInTheDocument();
    expect(screen.getByLabelText('R1 link for the candidate')).toHaveFocus();
  });

  it.each([
    ['r1_capacity_exhausted', /allowance is used up/],
    ['r1_paused', /R1 is paused/],
    ['phone_engagement_active', /phone screening is in progress or scheduled/],
    ['phone_assessment_pending', /still being scored/],
    ['decision_use_blocked', /Decision use is blocked/],
    ['candidate_ownership_conflict', /claimed this candidate/],
    ['Insufficient permissions', /Your role cannot do this/],
    ['something_new', /R1 could not be sent/],
  ])('explains a refusal of %s in words, never the raw code', async (code, words) => {
    api.sendR1Round.mockRejectedValue(new ApiError(code, 409));
    const user = userEvent.setup();
    renderSection();
    await settled();
    await user.click(sendButton());
    await user.click(await screen.findByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Create link' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(words);
    expect(alert).not.toHaveTextContent(code === 'something_new' ? 'something_new' : `${code}_`);
    expect(screen.queryByLabelText('R1 link for the candidate')).not.toBeInTheDocument();
  });

  it('re-reads availability when the refusal says the card was out of date', async () => {
    api.sendR1Round.mockRejectedValue(new ApiError('r1_capacity_exhausted', 409));
    const user = userEvent.setup();
    renderSection();
    await settled();
    await user.click(sendButton());
    await user.click(await screen.findByRole('checkbox'));
    api.getR1Availability.mockResolvedValue({ state: 'capacity_exhausted', hold_minutes: 55 });
    await user.click(screen.getByRole('button', { name: 'Create link' }));
    expect(await screen.findByText('This month’s R1 allowance is used up')).toBeInTheDocument();
    expect(sendButton()).toHaveAttribute('aria-disabled', 'true');
    // The confirmation for a send that cannot happen is gone.
    expect(screen.queryByRole('group', { name: /Send R1 to/ })).not.toBeInTheDocument();
  });

  it('reads the rounds again when another tab already sent one (round_active)', async () => {
    api.sendR1Round.mockRejectedValue(new ApiError('round_active', 409));
    const user = userEvent.setup();
    renderSection();
    await settled();
    await user.click(sendButton());
    await user.click(await screen.findByRole('checkbox'));
    api.listR1Rounds.mockResolvedValue({ rounds: [round()] });
    await user.click(screen.getByRole('button', { name: 'Create link' }));
    await waitFor(() => expect(api.listR1Rounds).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('list', { name: 'R1 rounds' })).toBeInTheDocument();
  });
});

describe('what Send R1 does beside existing rounds', () => {
  it('offers no Send beside a live round', async () => {
    api.listR1Rounds.mockResolvedValue({ rounds: [round({ status: 'in_progress' })] });
    renderSection();
    await screen.findByRole('list', { name: 'R1 rounds' });
    expect(screen.queryByRole('button', { name: 'Send R1' })).not.toBeInTheDocument();
  });

  it('offers a new Send after a round expired or was cancelled', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [round({ id: 'r-b', status: 'cancelled' }), round({ id: 'r-a', status: 'expired' })],
    });
    renderSection();
    await screen.findByRole('list', { name: 'R1 rounds' });
    expect(sendButton()).toBeEnabled();
  });

  it('does not offer a new Send once a round has completed, and says why', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [round({ status: 'completed', attempts_counted: 2 })],
    });
    renderSection();
    await screen.findByRole('list', { name: 'R1 rounds' });
    expect(screen.queryByRole('button', { name: 'Send R1' })).not.toBeInTheDocument();
    expect(screen.getByText(/has completed R1, so a new link cannot be sent/)).toBeInTheDocument();
  });

  describe('a round that ended without completing but counted an attempt (one retake)', () => {
    // A granted retake the candidate never took expires with attempts_counted 1, and a call
    // cancelled mid-way keeps its counted attempt. The server would accept a new round, so
    // Send would hand the candidate two fresh attempts: this card is the only guard.
    it.each(['expired', 'cancelled'] as const)(
      'offers no Send after a %s round that counted an attempt, and says why',
      async (status) => {
        api.listR1Rounds.mockResolvedValue({
          rounds: [round({ status, attempts_counted: 1 })],
        });
        renderSection('admin');
        await screen.findByRole('list', { name: 'R1 rounds' });
        expect(screen.queryByRole('button', { name: 'Send R1' })).not.toBeInTheDocument();
        expect(
          screen.getByText(/already used an R1 attempt, so a new link cannot be sent/),
        ).toBeInTheDocument();
      },
    );

    it.each(['expired', 'cancelled'] as const)(
      'still offers Send after a %s round that never counted an attempt',
      async (status) => {
        api.listR1Rounds.mockResolvedValue({
          rounds: [round({ status, attempts_counted: 0 })],
        });
        renderSection('admin');
        await screen.findByRole('list', { name: 'R1 rounds' });
        expect(sendButton()).toBeEnabled();
        expect(screen.queryByText(/already used an R1 attempt/)).not.toBeInTheDocument();
      },
    );

    it('offers no retake grant either (only a completed round can grant one)', async () => {
      api.listR1Rounds.mockResolvedValue({
        rounds: [round({ status: 'expired', attempts_counted: 1 })],
      });
      renderSection('admin');
      await screen.findByRole('list', { name: 'R1 rounds' });
      expect(screen.queryByRole('button', { name: 'Grant retake' })).not.toBeInTheDocument();
    });

    it('says nothing about it to a viewer, who has no Send to withhold', async () => {
      api.listR1Rounds.mockResolvedValue({
        rounds: [round({ status: 'expired', attempts_counted: 1 })],
      });
      renderSection('viewer');
      await screen.findByRole('list', { name: 'R1 rounds' });
      expect(screen.queryByText(/already used an R1 attempt/)).not.toBeInTheDocument();
    });
  });
});

describe('the rounds panel', () => {
  it('links each round to its review, for every role', async () => {
    api.listR1Rounds.mockResolvedValue({ rounds: [round({ id: 'round-9' })] });
    renderSection('viewer');
    const link = await screen.findByRole('link', { name: 'Open R1 review' });
    expect(link).toHaveAttribute('href', '/interviews/round-9');
  });

  it('lists status, sent time, attempts and expiry', async () => {
    api.listR1Rounds.mockResolvedValue({ rounds: [round()] });
    renderSection();
    const list = await screen.findByRole('list', { name: 'R1 rounds' });
    const row = within(list).getByRole('listitem');
    expect(row).toHaveTextContent(/Sent .*2026/);
    expect(row).toHaveTextContent('Status: Link sent');
    expect(row).toHaveTextContent('0 of 2 attempts used');
    expect(row).toHaveTextContent(/Link valid until .*2099/);
  });

  it.each([
    ['invited', 'Link sent', 'bg-moving-soft'],
    ['in_progress', 'Link open', 'bg-moving-soft'],
    ['completed', 'Completed', 'bg-ready-soft'],
    ['expired', 'Expired', 'bg-closed-soft'],
    ['cancelled', 'Cancelled', 'bg-closed-soft'],
  ] as const)('prints a %s round as "%s" on the wash %s, not a grey outline', async (status, word, wash) => {
    api.listR1Rounds.mockResolvedValue({ rounds: [round({ status })] });
    renderSection();
    const list = await screen.findByRole('list', { name: 'R1 rounds' });
    expect(within(list).getByText(word)).toHaveClass(wash);
  });

  it('prints a round with someone in it as "In progress" on the same wash', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [round({ status: 'in_progress', attempts: [listed({ counted: false, in_progress: true, session_status: 'in_progress', ended_at: null })] })],
    });
    renderSection();
    const list = await screen.findByRole('list', { name: 'R1 rounds' });
    expect(within(list).getByText('In progress')).toHaveClass('bg-moving-soft');
  });

  it('shows a results placeholder until scoring has produced something', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [round({ status: 'completed', attempts_counted: 1 })],
    });
    renderSection();
    expect(
      await screen.findByText(/No results yet\. The scorecard and recommendation will appear here/),
    ).toBeInTheDocument();
  });

  it('shows the recommendation and score once the scorer has written them', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [
        round({ status: 'completed', attempts_counted: 1, recommendation: 'hold', overall: 58 }),
      ],
    });
    renderSection();
    expect(
      await screen.findByText('AI recommendation: Borderline · Overall 58 of 100'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/No results yet/)).not.toBeInTheDocument();
  });

  describe('the result line prints a verdict in its family', () => {
    it.each([
      ['advance', 72, 'AI recommendation: Select · Overall 72 of 100', 'text-ready-text'],
      ['hold', 58.5, 'AI recommendation: Borderline · Overall 59 of 100', 'text-unresolved-text'],
      ['reject', 31, 'AI recommendation: Reject · Overall 31 of 100', 'text-closed-text'],
    ] as const)('%s, the recommendation and the figure together', async (recommendation, overall, words, shade) => {
      api.listR1Rounds.mockResolvedValue({ rounds: [round({ status: 'completed', attempts_counted: 1, recommendation, overall })] });
      renderSection();
      expect(await screen.findByText(words)).toHaveClass(shade);
    });

    it('has no hue on a round with no verdict, whose figure does not print', async () => {
      api.listR1Rounds.mockResolvedValue({ rounds: [round({ status: 'completed', attempts_counted: 1, recommendation: null, overall: 72 })] });
      renderSection();
      const line = await screen.findByText('AI result: not scored. Open the R1 review for the reason.');
      expect(line.className).not.toMatch(/ready|unresolved|closed/);
      expect(screen.queryByText(/of 100/)).not.toBeInTheDocument();
    });

    it('leaves the withheld sentence as it is', async () => {
      api.listR1Rounds.mockResolvedValue({
        rounds: [round({ status: 'completed', attempts_counted: 1, recommendation: 'reject', overall: 31, scores_withheld: true })],
      });
      renderSection();
      const line = await screen.findByText(R1_RESULT_WITHHELD);
      expect(line.tagName).toBe('P');
      expect(line).toHaveClass('text-ink-secondary');
      expect(line.innerHTML).not.toMatch(/ready|unresolved|closed/);
    });
  });

  it.each([
    [58.4, 58],
    [58.5, 59],
  ])('prints a score of %s as %s, the whole figure the candidate header shows', async (overall, shown) => {
    const scored = round({ status: 'completed', attempts_counted: 1, recommendation: 'hold', overall });
    api.listR1Rounds.mockResolvedValue({ rounds: [scored] });
    renderSection();
    expect(await screen.findByText(`AI recommendation: Borderline · Overall ${shown} of 100`)).toBeInTheDocument();
    expect(r1ResultLine([scored])).toBe(`R1 role-play: Borderline ${shown} (AI)`);
  });

  it('shows the R1 interview’s own status as R1’s, never as the candidate’s status (0156)', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [round({ status: 'completed', attempts_counted: 1, recommendation: 'reject', overall: 30,
        status_write: 'pending_reject', pending_reject_until: '2026-12-04T10:00:00.000Z' })],
    });
    renderSection();
    expect(await screen.findByText(/^R1 status: Reject pending until /)).toBeInTheDocument();
  });

  it('adds no R1 status while automatic R1 status is off (flag_off)', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [round({ status: 'completed', attempts_counted: 1, recommendation: 'advance', overall: 80, status_write: 'flag_off' })],
    });
    renderSection();
    expect(await screen.findByText(/AI recommendation: Select/)).toBeInTheDocument();
    expect(screen.queryByText(/R1 status:/)).not.toBeInTheDocument();
  });

  it('says a round the scorer would not score was not scored, not that scoring is on its way', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [round({ status: 'completed', attempts_counted: 1, status_write: 'human_review' })],
    });
    renderSection();
    expect(await screen.findByText('AI result: not scored. Open the R1 review for the reason.')).toBeInTheDocument();
    expect(screen.queryByText(/No results yet/)).not.toBeInTheDocument();
  });

  it('prints no figure the checks refused: a score with no recommendation is not a result', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [round({ status: 'completed', attempts_counted: 1, overall: 42, status_write: 'human_review' })],
    });
    renderSection();
    expect(await screen.findByText('AI result: not scored. Open the R1 review for the reason.')).toBeInTheDocument();
    expect(screen.queryByText(/42/)).not.toBeInTheDocument();
  });

  it('says not scored for a figure whose status write has not landed yet', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [round({ status: 'completed', attempts_counted: 1, overall: 42 })],
    });
    renderSection();
    expect(await screen.findByText('AI result: not scored. Open the R1 review for the reason.')).toBeInTheDocument();
    expect(screen.queryByText(/No results yet/)).not.toBeInTheDocument();
  });

  it('keeps the result on the row after a retake re-opens the round', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [round({ status: 'invited', attempts_counted: 1, recommendation: 'hold', overall: 58 })],
    });
    renderSection();
    expect(await screen.findByText('AI recommendation: Borderline · Overall 58 of 100')).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'R1 rounds' })).getByRole('listitem')).toHaveTextContent('Status: Link sent');
  });

  it('says nothing about results on a link nobody has used', async () => {
    api.listR1Rounds.mockResolvedValue({ rounds: [round({ status: 'invited' })] });
    renderSection();
    await screen.findByRole('list', { name: 'R1 rounds' });
    expect(screen.queryByText(/No results yet/)).not.toBeInTheDocument();
    expect(screen.queryByText(/AI re/)).not.toBeInTheDocument();
  });

  describe('a link past its expiry, which nothing writes as expired', () => {
    const LAPSED = '2026-10-09T10:00:00.000Z';
    const row = async () => within(await screen.findByRole('list', { name: 'R1 rounds' })).getByRole('listitem');

    it('reads Expired, as the queue does, and does not say how long the link is valid', async () => {
      api.listR1Rounds.mockResolvedValue({ rounds: [round({ expires_at: LAPSED, attempts: [] })] });
      renderSection();
      const item = await row();
      expect(item).toHaveTextContent('Status: Expired');
      expect(item).not.toHaveTextContent('Link sent');
      expect(item).not.toHaveTextContent('Link valid until');
    });

    it('paints its tag as the Expired it reads, not as the live link it is stored as', async () => {
      api.listR1Rounds.mockResolvedValue({
        rounds: [
          round({ id: 'lapsed', expires_at: LAPSED, attempts: [] }),
          round({ id: 'stored', status: 'expired', expires_at: LAPSED, attempts: [] }),
          round({ id: 'live', attempts: [] }),
        ],
      });
      renderSection();
      const list = await screen.findByRole('list', { name: 'R1 rounds' });
      const [lapsed, stored] = within(list).getAllByText('Expired');
      expect(lapsed.className).toBe(stored.className);
      expect(lapsed.className).not.toBe(within(list).getByText('Link sent').className);
    });

    it('still offers the reissue that revives it', async () => {
      api.listR1Rounds.mockResolvedValue({ rounds: [round({ expires_at: LAPSED, attempts: [] })] });
      renderSection();
      expect(await screen.findByRole('button', { name: 'Reissue link' })).toBeInTheDocument();
    });

    it('reads Expired from in_progress with nobody in it, and promises nothing', async () => {
      api.listR1Rounds.mockResolvedValue({
        rounds: [round({ status: 'in_progress', expires_at: LAPSED, attempts: [listed({ counted: false, session_status: 'failed' })] })],
      });
      renderSection();
      const item = await row();
      expect(item).toHaveTextContent('Status: Expired');
      expect(item).not.toHaveTextContent('No results yet');
    });

    it('reads In progress while an interview outlasts its link', async () => {
      api.listR1Rounds.mockResolvedValue({
        rounds: [round({ status: 'in_progress', expires_at: LAPSED, attempts: [listed({ counted: false, in_progress: true, session_status: 'in_progress', ended_at: null })] })],
      });
      renderSection();
      expect(await row()).toHaveTextContent('Status: In progress');
    });

    it('keeps a completed round as it is', async () => {
      api.listR1Rounds.mockResolvedValue({ rounds: [round({ status: 'completed', expires_at: LAPSED, attempts_counted: 1, recommendation: 'hold', overall: 58 })] });
      renderSection();
      expect(await row()).toHaveTextContent('Status: Completed');
    });

    it('reads Expired even when the list could not read the attempts', async () => {
      api.listR1Rounds.mockResolvedValue({ rounds: [round({ expires_at: LAPSED })] });
      renderSection();
      expect(await row()).toHaveTextContent('Status: Expired');
    });
  });

  it('reads a live link nobody is in as an open link, as the queue does', async () => {
    api.listR1Rounds.mockResolvedValue({ rounds: [round({ status: 'in_progress', attempts: [listed({ counted: false, session_status: 'failed' })] })] });
    renderSection();
    expect(await screen.findByRole('list', { name: 'R1 rounds' })).toHaveTextContent('Status: Link open');
  });

  describe('a completed round with no result', () => {
    const NOT_SCORED = 'AI result: not scored. Open the R1 review for the reason.';
    const completed = (attempts: R1Round['attempts']) => round({ status: 'completed', attempts_counted: 1, attempts });

    it('says a score is coming only while one can arrive', async () => {
      api.listR1Rounds.mockResolvedValue({ rounds: [completed([listed({ ended_at: new Date(Date.now() - 60_000).toISOString() })])] });
      renderSection();
      expect(await screen.findByText(/No results yet/)).toBeInTheDocument();
      expect(screen.queryByText(NOT_SCORED)).not.toBeInTheDocument();
    });

    it('says not scored once consent is withdrawn, which stops the scoring', async () => {
      api.listR1Rounds.mockResolvedValue({ rounds: [completed([listed({ ended_at: new Date(Date.now() - 60_000).toISOString(), consent_withdrawn: true })])] });
      renderSection();
      expect(await screen.findByText(NOT_SCORED)).toBeInTheDocument();
      expect(screen.queryByText(/No results yet/)).not.toBeInTheDocument();
    });

    it('says not scored once the wait for a score has passed', async () => {
      api.listR1Rounds.mockResolvedValue({ rounds: [completed([listed({ ended_at: '2026-10-07T10:00:00.000Z' })])] });
      renderSection();
      expect(await screen.findByText(NOT_SCORED)).toBeInTheDocument();
      expect(screen.queryByText(/No results yet/)).not.toBeInTheDocument();
    });

    it('does not claim either way when the list could not read the attempts', async () => {
      api.listR1Rounds.mockResolvedValue({ rounds: [round({ status: 'completed', attempts_counted: 1 })] });
      renderSection();
      expect(await screen.findByText(/No results yet/)).toBeInTheDocument();
      expect(screen.queryByText(NOT_SCORED)).not.toBeInTheDocument();
    });
  });

  it('marks a staff dry run, and only that', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [
        round({ id: 'dry', status: 'completed', attempts_counted: 1, is_staff_dry_run: true }),
        round({ id: 'real', status: 'completed', attempts_counted: 1, is_staff_dry_run: false }),
      ],
    });
    renderSection();
    const list = await screen.findByRole('list', { name: 'R1 rounds' });
    const [dry, real] = within(list).getAllByRole('listitem');
    expect(dry).toHaveTextContent('Staff dry run');
    expect(real).not.toHaveTextContent('Staff dry run');
  });

  describe('while an appeal blocks decision use', () => {
    const WITHHELD = 'Scorecards are suppressed while an appeal is under review.';

    const renderBlocked = () =>
      render(
        <MemoryRouter>
          <R1Section candidateId="cand-1" candidateName="Ava Rao" role="admin" userId="user-1" decisionBlocked />
        </MemoryRouter>,
      );

    it('a round whose scores the API nulled reads as withheld, not as "no results yet"', async () => {
      api.listR1Rounds.mockResolvedValue({
        rounds: [round({ status: 'completed', attempts_counted: 1, recommendation: null, overall: null })],
      });
      renderBlocked();
      expect(await screen.findByText(WITHHELD)).toBeInTheDocument();
      expect(screen.queryByText(/No results yet/)).not.toBeInTheDocument();
    });

    it('never prints a score, even from an API that has not started nulling them yet', async () => {
      api.listR1Rounds.mockResolvedValue({
        rounds: [round({ status: 'completed', attempts_counted: 1, recommendation: 'reject', overall: 31 })],
      });
      renderBlocked();
      expect(await screen.findByText(WITHHELD)).toBeInTheDocument();
      expect(screen.queryByText(/AI recommendation:/)).not.toBeInTheDocument();
      expect(screen.queryByText(/of 100/)).not.toBeInTheDocument();
    });

    it('says nothing about scores for a round that has none to withhold', async () => {
      api.listR1Rounds.mockResolvedValue({ rounds: [round({ status: 'expired' })] });
      renderBlocked();
      await screen.findByRole('list', { name: 'R1 rounds' });
      expect(screen.queryByText(WITHHELD)).not.toBeInTheDocument();
    });

    it('has no axe violations', async () => {
      api.listR1Rounds.mockResolvedValue({
        rounds: [round({ status: 'completed', attempts_counted: 1 })],
      });
      const { container } = renderBlocked();
      await screen.findByText(WITHHELD);
      await expect(container).toHaveNoViolations();
    });
  });

  describe('an appeal opened after the page loaded', () => {
    const WITHHELD = 'Scorecards are suppressed while an appeal is under review.';
    const withheld = { recommendation: null, overall: null, scores_withheld: true };

    it('the round itself says so: withheld, with no decisionBlocked prop', async () => {
      api.listR1Rounds.mockResolvedValue({
        rounds: [round({ status: 'completed', attempts_counted: 1, ...withheld })],
      });
      renderSection();
      expect(await screen.findByText(WITHHELD)).toBeInTheDocument();
      expect(screen.queryByText(/No results yet/)).not.toBeInTheDocument();
    });

    it('a re-read after an action turns the shown result into withheld, not into "no results yet"', async () => {
      const scored = round({ status: 'completed', attempts_counted: 1, recommendation: 'reject', overall: 31 });
      api.listR1Rounds.mockResolvedValueOnce({ rounds: [scored] });
      api.listR1Rounds.mockResolvedValue({ rounds: [{ ...scored, ...withheld }] });
      const user = userEvent.setup();
      renderSection();
      expect(await screen.findByText('AI recommendation: Reject · Overall 31 of 100')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Grant retake' }));
      const well = await screen.findByRole('group', { name: 'Grant the one retake?' });
      await user.click(within(well).getByRole('button', { name: 'Grant retake' }));

      expect(await screen.findByText(WITHHELD)).toBeInTheDocument();
      expect(screen.queryByText(/No results yet/)).not.toBeInTheDocument();
      expect(screen.queryByText(/of 100/)).not.toBeInTheDocument();
    });
  });

  it('without an appeal the withheld line never shows', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [round({ status: 'completed', attempts_counted: 1, recommendation: 'hold', overall: 58 })],
    });
    renderSection();
    await screen.findByText('AI recommendation: Borderline · Overall 58 of 100');
    expect(screen.queryByText(/suppressed while an appeal/)).not.toBeInTheDocument();
  });

  it('shows no results line for a round that never started', async () => {
    api.listR1Rounds.mockResolvedValue({ rounds: [round({ status: 'expired' })] });
    renderSection();
    await screen.findByRole('list', { name: 'R1 rounds' });
    expect(screen.queryByText(/No results yet/)).not.toBeInTheDocument();
  });

  it('orders rows as the API did, newest first', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [
        round({ id: 'new', status: 'invited', created_at: '2026-10-06T10:00:00.000Z' }),
        round({ id: 'old', status: 'expired', created_at: '2026-09-01T10:00:00.000Z' }),
      ],
    });
    renderSection();
    const list = await screen.findByRole('list', { name: 'R1 rounds' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('Link sent');
    expect(rows[1]).toHaveTextContent('Expired');
  });
});

describe('reissue, cancel and grant retake', () => {
  it('reissues after a confirmation, showing the new link once', async () => {
    api.listR1Rounds.mockResolvedValue({ rounds: [round()] });
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole('button', { name: 'Reissue link' }));
    const well = await screen.findByRole('group', { name: 'Reissue the link?' });
    expect(well).toHaveFocus();
    expect(well).toHaveTextContent(/current link stops working immediately/);
    expect(api.reissueR1Round).not.toHaveBeenCalled();

    await user.click(within(well).getByRole('button', { name: 'Reissue link' }));
    expect(api.reissueR1Round).toHaveBeenCalledWith('round-1');
    const group = await screen.findByRole('group', { name: 'New candidate link' });
    expect(group).toHaveTextContent(/previous link has stopped working/);
    // The reissue answer carries no expiry, so it is read from the refreshed round.
    expect(group).toHaveTextContent(/valid for 72 hours \(until .*2099.*\)/);
    expect(screen.getByLabelText('R1 link for the candidate')).toHaveValue(LINK);
  });

  it('keeps the current link when the person backs out, and refocuses the opener', async () => {
    api.listR1Rounds.mockResolvedValue({ rounds: [round()] });
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole('button', { name: 'Reissue link' }));
    await user.click(await screen.findByRole('button', { name: 'Keep current link' }));
    expect(api.reissueR1Round).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Reissue link' })).toHaveFocus();
  });

  it('closes a confirmation on Escape and returns focus to the button that opened it', async () => {
    api.listR1Rounds.mockResolvedValue({ rounds: [round()] });
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole('button', { name: 'Cancel round' }));
    await screen.findByRole('group', { name: 'Cancel this R1 round?' });
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'Cancel this R1 round?' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel round' })).toHaveFocus();
  });

  it('cancels after a confirmation, announces it, and re-reads both sources', async () => {
    api.listR1Rounds.mockResolvedValue({ rounds: [round()] });
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole('button', { name: 'Cancel round' }));
    const well = await screen.findByRole('group', { name: 'Cancel this R1 round?' });
    expect(well).toHaveTextContent(/reserved minutes are released/);
    expect(well).not.toHaveTextContent(/does not end a call/);
    api.listR1Rounds.mockResolvedValue({ rounds: [round({ status: 'cancelled' })] });
    await user.click(within(well).getByRole('button', { name: 'Cancel round' }));
    expect(api.cancelR1Round).toHaveBeenCalledWith('round-1');
    expect(
      await screen.findByText('R1 round cancelled. Its reserved minutes were released.'),
    ).toBeInTheDocument();
    await waitFor(() => expect(api.listR1Rounds).toHaveBeenCalledTimes(2));
    expect(api.getR1Availability).toHaveBeenCalledTimes(2);
    // A new round can be sent afterwards.
    expect(await screen.findByRole('button', { name: 'Send R1' })).toBeEnabled();
    expect(screen.getByRole('heading', { name: 'R1 interview' })).toHaveFocus();
  });

  it('warns that cancelling does not end a call that is already running', async () => {
    api.listR1Rounds.mockResolvedValue({ rounds: [round({ status: 'in_progress' })] });
    const user = userEvent.setup();
    renderSection();
    expect(screen.queryByRole('button', { name: 'Reissue link' })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Cancel round' }));
    expect(
      await screen.findByRole('group', { name: 'Cancel this R1 round?' }),
    ).toHaveTextContent(/does not end a call that is already running/);
  });

  it('offers the one retake only for a completed round with one counted attempt', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [round({ status: 'completed', attempts_counted: 1 })],
    });
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole('button', { name: 'Grant retake' }));
    const well = await screen.findByRole('group', { name: 'Grant the one retake?' });
    expect(well).toHaveTextContent(/original link again for 72 hours/);
    api.listR1Rounds.mockResolvedValue({
      rounds: [round({ status: 'invited', attempts_counted: 1 })],
    });
    await user.click(within(well).getByRole('button', { name: 'Grant retake' }));
    expect(api.grantR1Retake).toHaveBeenCalledWith('round-1');
    expect(await screen.findByText(/Retake granted\. The candidate’s original link works again/))
      .toBeInTheDocument();
  });

  it.each([
    ['status', round({ status: 'completed', attempts_counted: 2 })],
    ['attempt count', round({ status: 'completed', attempts_counted: 0 })],
    ['attempts allowed', round({ status: 'completed', attempts_counted: 1, attempts_allowed: 1 })],
    ['status', round({ status: 'expired', attempts_counted: 1 })],
  ])('offers no retake when the %s rules it out', async (_why, candidate) => {
    api.listR1Rounds.mockResolvedValue({ rounds: [candidate] });
    renderSection();
    await screen.findByRole('list', { name: 'R1 rounds' });
    expect(screen.queryByRole('button', { name: 'Grant retake' })).not.toBeInTheDocument();
  });

  it('explains a retake the server refuses and re-reads the round', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [round({ status: 'completed', attempts_counted: 1 })],
    });
    api.grantR1Retake.mockRejectedValue(new ApiError('retake_not_allowed', 409));
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole('button', { name: 'Grant retake' }));
    const well = await screen.findByRole('group', { name: 'Grant the one retake?' });
    await user.click(within(well).getByRole('button', { name: 'Grant retake' }));
    expect(await within(well).findByRole('alert')).toHaveTextContent(/retake can be granted once/);
    await waitFor(() => expect(api.listR1Rounds).toHaveBeenCalledTimes(2));
  });

  it('closes a confirmation whose action stopped being possible after a refresh', async () => {
    api.listR1Rounds.mockResolvedValue({ rounds: [round()] });
    api.cancelR1Round.mockRejectedValue(new ApiError('round_transition_conflict', 409));
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole('button', { name: 'Cancel round' }));
    const well = await screen.findByRole('group', { name: 'Cancel this R1 round?' });
    api.listR1Rounds.mockResolvedValue({ rounds: [round({ status: 'expired' })] });
    await user.click(within(well).getByRole('button', { name: 'Cancel round' }));
    await waitFor(() =>
      expect(
        screen.queryByRole('group', { name: 'Cancel this R1 round?' }),
      ).not.toBeInTheDocument(),
    );
  });

  describe('who is offered the actions (an admin and an interviewer, on every round)', () => {
    const THEIRS = 'someone-else';
    const rows = () => ({
      rounds: [
        round({ id: 'r-live', status: 'invited', created_by: THEIRS }),
        round({ id: 'r-done', status: 'completed', attempts_counted: 1, created_by: THEIRS }),
      ],
    });
    const ACTIONS = ['Reissue link', 'Cancel round', 'Grant retake'];

    it('offers every action to an interviewer on another person’s round, as to an admin', async () => {
      api.listR1Rounds.mockResolvedValue(rows());
      renderSection('interviewer', 'user-1');
      await screen.findByRole('list', { name: 'R1 rounds' });
      for (const name of ACTIONS) {
        expect(screen.getByRole('button', { name })).toBeInTheDocument();
      }
    });

    it('lists that round with its status', async () => {
      api.listR1Rounds.mockResolvedValue(rows());
      renderSection('interviewer', 'user-1');
      const list = await screen.findByRole('list', { name: 'R1 rounds' });
      expect(within(list).getAllByRole('listitem')).toHaveLength(2);
      expect(within(list).getByText('Link sent')).toBeInTheDocument();
    });

    it('offers every action to an admin, on a round an interviewer created', async () => {
      api.listR1Rounds.mockResolvedValue(rows());
      renderSection('admin', 'admin-1');
      for (const name of ACTIONS) {
        expect(await screen.findByRole('button', { name })).toBeInTheDocument();
      }
    });

    it('offers the actions to the interviewer who created the round', async () => {
      api.listR1Rounds.mockResolvedValue({
        rounds: [round({ id: 'r-mine', created_by: 'user-1' })],
      });
      renderSection('interviewer', 'user-1');
      expect(await screen.findByRole('button', { name: 'Reissue link' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Cancel round' })).toBeInTheDocument();
    });

    it('offers them to an interviewer whose identity is not known: the role alone decides', async () => {
      api.listR1Rounds.mockResolvedValue({ rounds: [round({ created_by: 'user-1' })] });
      renderSection('interviewer', null);
      await screen.findByRole('list', { name: 'R1 rounds' });
      expect(screen.getByRole('button', { name: 'Cancel round' })).toBeInTheDocument();
    });
  });

  it('shows no actions to a viewer', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [round(), round({ id: 'r2', status: 'completed', attempts_counted: 1 })],
    });
    renderSection('viewer');
    await screen.findByRole('list', { name: 'R1 rounds' });
    for (const name of ['Reissue link', 'Cancel round', 'Grant retake', 'Send R1']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
  });
});

describe('failure and reload', () => {
  it('shows a retryable error when the rounds cannot be read', async () => {
    api.listR1Rounds.mockRejectedValueOnce(new ApiError('service_unavailable', 503));
    const user = userEvent.setup();
    renderSection();
    expect(await screen.findByRole('alert')).toHaveTextContent('R1 rounds could not be loaded.');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No R1 round has been sent yet.')).toBeInTheDocument();
  });

  it('survives an API adapter that lacks the R1 endpoints (the page must stay up)', async () => {
    api.listR1Rounds.mockImplementation(() => {
      throw new TypeError('api.listR1Rounds is not a function');
    });
    renderSection();
    expect(await screen.findByRole('alert')).toHaveTextContent('R1 rounds could not be loaded.');
  });

  it('starts over when the candidate changes, dropping a link held for the last one', async () => {
    const user = userEvent.setup();
    const view = renderSection();
    await settled();
    await user.click(sendButton());
    await user.click(await screen.findByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Create link' }));
    await screen.findByLabelText('R1 link for the candidate');
    view.rerender(
      <MemoryRouter>
        <R1Section
          candidateId="cand-2"
          candidateName="Ben Iyer"
          role="interviewer"
          userId="user-1"
        />
      </MemoryRouter>,
    );
    await waitFor(() => expect(api.listR1Rounds).toHaveBeenCalledWith('cand-2'));
    await waitFor(() =>
      expect(screen.queryByLabelText('R1 link for the candidate')).not.toBeInTheDocument(),
    );
    expect(document.body.textContent).not.toContain(LINK);
  });
});

describe('what the page learns from the card', () => {
  const open = (props: Partial<React.ComponentProps<typeof R1Section>> = {}) =>
    render(
      <MemoryRouter>
        <R1Section candidateId="cand-1" candidateName="Ava Rao" role="admin" userId="user-1" {...props} />
      </MemoryRouter>,
    );

  it('reports the rounds it read, and again after a re-read', async () => {
    const first = round({ status: 'completed', attempts_counted: 1, recommendation: 'hold', overall: 58 });
    const second = { ...first, status: 'invited' as const };
    api.listR1Rounds.mockResolvedValueOnce({ rounds: [first] });
    api.listR1Rounds.mockResolvedValue({ rounds: [second] });
    const onRoundsChange = vi.fn();
    const user = userEvent.setup();
    open({ onRoundsChange });
    await waitFor(() => expect(onRoundsChange).toHaveBeenCalledWith([first]));
    await user.click(await screen.findByRole('button', { name: 'Grant retake' }));
    const well = await screen.findByRole('group', { name: 'Grant the one retake?' });
    await user.click(within(well).getByRole('button', { name: 'Grant retake' }));
    await waitFor(() => expect(onRoundsChange).toHaveBeenLastCalledWith([second]));
  });

  it.each([
    ['fails', () => new Error('service_unavailable')],
    ['is refused', () => new ApiError('forbidden', 403)],
  ])('says when its read %s, and reports no rounds for it', async (_what, failure) => {
    api.listR1Rounds.mockRejectedValue(failure());
    const onRoundsChange = vi.fn();
    const onRoundsFailed = vi.fn();
    open({ onRoundsChange, onRoundsFailed });
    await waitFor(() => expect(onRoundsFailed).toHaveBeenCalledTimes(1));
    expect(onRoundsChange).not.toHaveBeenCalled();
  });

  it('says nothing failed when the read worked', async () => {
    const onRoundsChange = vi.fn();
    const onRoundsFailed = vi.fn();
    open({ onRoundsChange, onRoundsFailed });
    await waitFor(() => expect(onRoundsChange).toHaveBeenCalledWith([]));
    expect(onRoundsFailed).not.toHaveBeenCalled();
  });

  it('draws what the page gives it when it has no card to draw', async () => {
    api.getR1Availability.mockResolvedValue({ state: 'not_deployed', hold_minutes: 55 });
    api.listR1Rounds.mockResolvedValue({ rounds: [] });
    open({ empty: <p>Nothing here</p> });
    expect(await screen.findByText('Nothing here')).toBeInTheDocument();
  });

  it('draws it for a viewer with no round too', async () => {
    api.listR1Rounds.mockResolvedValue({ rounds: [] });
    open({ role: 'viewer', empty: <p>Nothing here</p> });
    expect(await screen.findByText('Nothing here')).toBeInTheDocument();
  });
});

describe('accessibility', () => {
  it('has no axe violations when ready', async () => {
    const { container } = renderSection();
    await settled();
    await screen.findByText('No R1 round has been sent yet.');
    await expect(container).toHaveNoViolations();
  });

  it.each([
    ['disabled', 'R1 is switched off'],
    ['paused', 'R1 is paused'],
    ['capacity_exhausted', 'This month’s R1 allowance is used up'],
    ['role_not_configured', 'R1 is not set up yet'],
    ['config_invalid', 'R1 is off because of a configuration problem'],
  ])('has no axe violations in the %s state', async (state, title) => {
    api.getR1Availability.mockResolvedValue({ state, hold_minutes: 55 });
    const { container } = renderSection('admin');
    await screen.findByText(title);
    await expect(container).toHaveNoViolations();
  });

  it('has no axe violations with the send confirmation open', async () => {
    const user = userEvent.setup();
    const { container } = renderSection();
    await settled();
    await user.click(sendButton());
    await screen.findByRole('group', { name: /Send R1 to/ });
    await expect(container).toHaveNoViolations();
  });

  it('has no axe violations with the one-time link showing', async () => {
    const user = userEvent.setup();
    const { container } = renderSection();
    await settled();
    await user.click(sendButton());
    await user.click(await screen.findByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Create link' }));
    await screen.findByLabelText('R1 link for the candidate');
    await expect(container).toHaveNoViolations();
  });

  it('has no axe violations for a populated panel with a confirmation open', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [
        round({ id: 'a', status: 'completed', attempts_counted: 1 }),
        round({ id: 'b', status: 'expired', created_at: '2026-09-01T10:00:00.000Z' }),
      ],
    });
    const user = userEvent.setup();
    const { container } = renderSection();
    await user.click(await screen.findByRole('button', { name: 'Grant retake' }));
    await screen.findByRole('group', { name: 'Grant the one retake?' });
    await expect(container).toHaveNoViolations();
  });
});

describe('a round held over Google Meet', () => {
  const rowOf = async (over: Partial<R1Round>, role: 'admin' | 'interviewer' | 'viewer' = 'interviewer') => {
    api.listR1Rounds.mockResolvedValue({ rounds: [round(over)] });
    renderSection(role);
    const list = await screen.findByRole('list', { name: 'R1 rounds' });
    return within(list).getAllByRole('listitem')[0];
  };

  it('is marked Via Meet on the R1 tab, in words a screen reader hears on their own', async () => {
    const row = await rowOf({ channel: 'meet' });
    const marker = within(row).getByText('Via Meet');
    expect(marker).toHaveTextContent('Interview: Via Meet');
    expect(within(marker).getByText('Interview:')).toHaveClass('sr-only');
    expect(marker.className).toContain('--c-border-light');
  });

  it.each<[string, Partial<R1Round>]>([
    ['a browser round', { channel: 'browser' }],
    ['a null channel', { channel: null }],
    ['no channel at all (an older API)', {}],
    ['a channel this page does not know', { channel: 'zoom' as unknown as R1Round['channel'] }],
  ])('is not marked for %s, which keeps its link words and its Reissue', async (_name, over) => {
    const row = await rowOf(over);
    expect(row).not.toHaveTextContent('Via Meet');
    expect(row).toHaveTextContent('Status: Link sent');
    expect(row).toHaveTextContent(/Link valid until .*2099/);
    expect(within(row).getByRole('button', { name: 'Reissue link' })).toBeInTheDocument();
  });

  it('says nobody has started and when it closes, with no link, and offers no Reissue', async () => {
    const row = await rowOf({ channel: 'meet' }, 'admin');
    expect(row).toHaveTextContent('Status: Not started');
    expect(row).toHaveTextContent(/Open until .*2099/);
    expect(row).not.toHaveTextContent(/link/i);
    expect(within(row).queryByRole('button', { name: 'Reissue link' })).not.toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Cancel round' })).toBeInTheDocument();
  });

  it('says it is open when nobody is in it, on the same wash as a link nobody is on', async () => {
    const row = await rowOf({ channel: 'meet', status: 'in_progress', attempts: [listed({ counted: false })] });
    expect(within(row).getByText('Open')).toHaveClass('bg-moving-soft');
    expect(row).not.toHaveTextContent('Link open');
  });

  it('cancels with words true for both ways it can be booked, never about its own link', async () => {
    const user = userEvent.setup();
    await rowOf({ channel: 'meet' });
    await user.click(await screen.findByRole('button', { name: 'Cancel round' }));
    const well = await screen.findByRole('group', { name: 'Cancel this R1 round?' });
    // Nobody started it and no attempt counted, so it is not an R1: the public link takes the candidate
    // again, and HR is told so (with the flag hedge, as the panel cannot read the public booking flag).
    expect(well).toHaveTextContent(
      'Its reserved minutes are released. If the candidate booked it on the public booking link, it comes ' +
        'off Lexy’s calendar unless the slot has started. If it was scheduled in Ashby, it stays there until ' +
        'it is cancelled there. The candidate can still book a new interview on the public booking link if ' +
        'public booking is switched on and their Ashby application is active.',
    );
    // The public booking link is where it is booked, not a link of the round's own: no browser-link words.
    expect(well).not.toHaveTextContent(/link stops working|original link|reissue/i);
    expect(well).not.toHaveTextContent(/does not end a call/);
  });

  it('warns that cancelling does not end a call that is already running, for both ways it can be booked', async () => {
    const user = userEvent.setup();
    await rowOf({ channel: 'meet', status: 'in_progress' });
    await user.click(await screen.findByRole('button', { name: 'Cancel round' }));
    const well = await screen.findByRole('group', { name: 'Cancel this R1 round?' });
    expect(well).toHaveTextContent(
      'Its reserved minutes are released. This does not end a call that is already running. ' +
        'If the candidate booked it on the public booking link, it comes off Lexy’s calendar unless the ' +
        'slot has started. If it was scheduled in Ashby, it stays there until it is cancelled there.',
    );
    // A round in progress may count its attempt before the cancel lands: no promise of a new booking.
    expect(well).not.toHaveTextContent(/book a new interview/);
  });

  it('promises no new booking when cancelling a retake: its counted attempt ends the public path', async () => {
    const user = userEvent.setup();
    await rowOf({ channel: 'meet', status: 'invited', attempts_counted: 1 });
    await user.click(await screen.findByRole('button', { name: 'Cancel round' }));
    const well = await screen.findByRole('group', { name: 'Cancel this R1 round?' });
    expect(well).toHaveTextContent('If it was scheduled in Ashby, it stays there until it is cancelled there.');
    expect(well).not.toHaveTextContent(/book a new interview/);
  });

  it('tells nothing of the public link when cancelling a browser round', async () => {
    const user = userEvent.setup();
    await rowOf({ channel: 'browser' });
    await user.click(await screen.findByRole('button', { name: 'Cancel round' }));
    const well = await screen.findByRole('group', { name: 'Cancel this R1 round?' });
    expect(well).toHaveTextContent(
      'The link stops working and its reserved minutes are released. A new round can be sent afterwards.',
    );
    expect(well).not.toHaveTextContent(/public booking/);
  });

  it('grants the retake with words true for both ways it can be booked, never about its own link', async () => {
    const user = userEvent.setup();
    await rowOf({ channel: 'meet', status: 'completed', attempts_counted: 1 });
    await user.click(await screen.findByRole('button', { name: 'Grant retake' }));
    const well = await screen.findByRole('group', { name: 'Grant the one retake?' });
    // The panel cannot read the public booking flag, so the public path is said with its condition.
    expect(well).toHaveTextContent(
      'The round opens again for 72 hours. Before then, you can schedule the retake in Ashby with Lexy, or ' +
        'the candidate can book it on the public booking link if public booking is switched on.',
    );
    expect(well).not.toHaveTextContent(/original link|reissue/i);
    api.listR1Rounds.mockResolvedValue({ rounds: [round({ channel: 'meet', status: 'invited', attempts_counted: 1 })] });
    await user.click(within(well).getByRole('button', { name: 'Grant retake' }));
    expect(api.grantR1Retake).toHaveBeenCalledWith('round-1');
    expect(
      await screen.findByText(
        'Retake granted. Within 72 hours, you can schedule it in Ashby with Lexy, or the candidate can book ' +
          'it on the public booking link if public booking is switched on.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/original link works again/)).not.toBeInTheDocument();
  });

  it('keeps a browser round beside it in the link words, with its Reissue', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [
        round({ id: 'meet-1', channel: 'meet', status: 'cancelled' }),
        round({ id: 'browser-1', created_at: '2026-10-07T10:00:00.000Z' }),
      ],
    });
    renderSection('admin');
    const list = await screen.findByRole('list', { name: 'R1 rounds' });
    const [meet, browser] = within(list).getAllByRole('listitem');
    expect(meet).toHaveTextContent('Via Meet');
    expect(browser).not.toHaveTextContent('Via Meet');
    expect(browser).toHaveTextContent('Status: Link sent');
    expect(within(browser).getByRole('button', { name: 'Reissue link' })).toBeInTheDocument();
  });

  it('has no axe violations for the R1 tab list with a Meet round, and with its confirmation open', async () => {
    api.listR1Rounds.mockResolvedValue({
      rounds: [
        round({ id: 'a', channel: 'meet' }),
        round({ id: 'b', status: 'expired', channel: 'meet', created_at: '2026-09-01T10:00:00.000Z' }),
      ],
    });
    const user = userEvent.setup();
    const { container } = renderSection('admin');
    await screen.findByRole('list', { name: 'R1 rounds' });
    await expect(container).toHaveNoViolations();
    await user.click(await screen.findByRole('button', { name: 'Cancel round' }));
    await screen.findByRole('group', { name: 'Cancel this R1 round?' });
    await expect(container).toHaveNoViolations();
  });
});
