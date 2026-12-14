/**
 * The chat's cards, from server data only (R33): the confirmation card in every state (pending,
 * confirmed, executed, declined, declined by a new message, expired, superseded, failed), its label from
 * the server, the preview hash on confirm, 409 / 410, the go-live digest checkbox unchecked, the test-call
 * wording of design 2.3; the agent, test-call, report and digest cards.
 */
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfirmCard } from '../cards/ConfirmCard';
import { AgentDraftCard } from '../cards/AgentDraftCard';
import { TestCallCard } from '../cards/TestCallCard';
import { DigestCard, ReportCard } from '../cards/FiguresCards';
import { HIKU_COPY } from '../../../lib/hiku/copy';
import type { HikuActionInfo, HikuConfirmCard } from '../../../lib/hiku/types';

const hikuReportCsv = vi.hoisted(() => vi.fn());
vi.mock('../../../api', () => ({ api: { hikuReportCsv: (...a: unknown[]) => hikuReportCsv(...a) } }));

const NOW = Date.parse('2026-12-14T06:30:00Z');
const now = () => NOW;

const goLive: HikuConfirmCard = {
  type: 'confirm',
  pending_action_id: 'a1',
  tool_call_id: 'c1',
  tool: 'ashby.enable_mapping',
  label: 'Go live',
  preview: {
    kind: 'go_live',
    facts: [
      { label: 'Agent', value: 'Asha · backend screens (Christy · TA screening)' },
      { label: 'Waiting in that stage now', value: '14 candidates' },
    ],
  },
  preview_hash: 'hash-1',
  expires_at: new Date(NOW + 9 * 60_000 + 12_000).toISOString(),
};

const pending: HikuActionInfo = { id: 'a1', state: 'pending', expires_at: goLive.expires_at };

function renderConfirm(over: Partial<Parameters<typeof ConfirmCard>[0]> = {}) {
  const onConfirm = vi.fn().mockResolvedValue({ action: { ...pending, state: 'executed' }, error: null });
  const onDecline = vi.fn().mockResolvedValue({ action: { ...pending, state: 'declined' }, error: null });
  const onExpired = vi.fn();
  const view = render(<ConfirmCard card={goLive} action={pending} onConfirm={onConfirm} onDecline={onDecline} onExpired={onExpired} now={now} {...over} />);
  return { ...view, onConfirm, onDecline, onExpired };
}

afterEach(() => vi.useRealTimers());

describe('ConfirmCard', () => {
  it('pending: the server label, "Not yet", the facts, a countdown, and the digest box UNCHECKED', async () => {
    const { container } = renderConfirm();
    const region = screen.getByRole('region', { name: 'Ready to go live' });
    expect(within(region).getByText(HIKU_COPY.needsConfirmation)).toBeInTheDocument();
    expect(within(region).getByRole('button', { name: 'Go live' })).toBeInTheDocument();
    expect(within(region).getByRole('button', { name: 'Not yet' })).toBeInTheDocument();
    expect(within(region).getByText('14 candidates')).toBeInTheDocument();
    expect(within(region).getByText('Expires in 9:12')).toBeInTheDocument();
    const box = within(region).getByRole('checkbox', { name: HIKU_COPY.digestOptIn });
    expect(box).not.toBeChecked();
    await expect(container).toHaveNoViolations();
  });

  it('confirm sends the digest choice; the label is whatever the server sent', async () => {
    const { onConfirm } = renderConfirm({ card: { ...goLive, label: 'Pause calls' } });
    await userEvent.click(screen.getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: 'Pause calls' }));
    expect(onConfirm).toHaveBeenCalledWith(true);
  });

  it('a generic card sends no digest field', async () => {
    const onConfirm = vi.fn().mockResolvedValue({ action: null, error: null });
    renderConfirm({ card: { ...goLive, preview: { kind: 'generic', title: 'Pause calling', facts: [{ label: 'Reason', value: 'Holiday' }] } }, onConfirm });
    expect(screen.queryByRole('checkbox')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Go live' }));
    expect(onConfirm).toHaveBeenCalledWith(undefined);
  });

  it('the test-call card uses design 2.3 word for word with the server job and stage', () => {
    renderConfirm({ card: { ...goLive, label: 'Call me', preview: { kind: 'test_call', job: 'Senior Backend Engineer', stage: 'Christy' } } });
    const region = screen.getByRole('region', { name: 'Test call: needs your confirmation' });
    expect(region).toHaveTextContent(
      "This turns the mapping for Senior Backend Engineer on for up to 10 minutes so Christy can call you. Right now you are the only person in the Christy stage. I'll switch the mapping back off as soon as your call starts, or after 10 minutes if it doesn't.",
    );
    expect(region).toHaveTextContent(
      'What could still go wrong: if someone moves another candidate into Christy in the next few minutes, they could be called by this agent before you have approved it. I check every 5 seconds and switch the mapping off the moment I see anyone else, but a call that starts in between would go ahead.',
    );
    expect(within(region).getByRole('button', { name: 'Call me' })).toBeInTheDocument();
  });

  const STATES: Array<[HikuActionInfo['state'], Partial<HikuActionInfo>, string]> = [
    ['confirmed', {}, HIKU_COPY.cardConfirmed],
    ['executed', {}, HIKU_COPY.cardExecuted],
    ['declined', { decided_by: 'button' }, HIKU_COPY.cardDeclined],
    ['declined', { decided_by: 'new_message' }, HIKU_COPY.cardDeclinedByMessage],
    ['expired', {}, HIKU_COPY.cardExpired],
    ['superseded', {}, HIKU_COPY.cardSuperseded],
    ['failed', {}, HIKU_COPY.cardFailed],
  ];
  for (const [state, extra, line] of STATES) {
    it(`${state}${extra.decided_by ? ` (${extra.decided_by})` : ''}: no buttons, the fixed line`, () => {
      renderConfirm({ action: { ...pending, ...extra, state } });
      expect(screen.queryByRole('button')).toBeNull();
      expect(screen.getByText(line)).toBeInTheDocument();
    });
  }

  it('410 shows the card expired; a failed request says so and can be pressed again', async () => {
    const onConfirm = vi
      .fn()
      .mockResolvedValueOnce({ action: null, error: 'failed' })
      .mockResolvedValueOnce({ action: null, error: 'expired' });
    renderConfirm({ onConfirm });
    await userEvent.click(screen.getByRole('button', { name: 'Go live' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That did not go through. Try again.');
    await userEvent.click(screen.getByRole('button', { name: 'Go live' }));
    expect(await screen.findByText(HIKU_COPY.cardExpired)).toBeInTheDocument();
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it('counts down and, at expiry, shows expired and asks for one read', async () => {
    vi.useFakeTimers();
    let clock = NOW + 9 * 60_000 + 10_000;
    const { onExpired } = renderConfirm({ now: () => clock });
    expect(screen.getByText('Expires in 0:02')).toBeInTheDocument();
    clock += 3_000;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(screen.getByText(HIKU_COPY.cardExpired)).toBeInTheDocument();
    expect(onExpired).toHaveBeenCalledTimes(1);
  });

  it('a card that just arrived takes focus on its heading', () => {
    renderConfirm({ focusOnMount: true });
    expect(screen.getByRole('heading', { name: 'Ready to go live' })).toHaveFocus();
  });
});

describe('the other cards', () => {
  it('agent draft (F2): name, line, Draft, the first questions, the rest, and its two buttons', async () => {
    const onPrefill = vi.fn();
    const { container } = render(
      <MemoryRouter>
        <AgentDraftCard
          card={{
            type: 'agent_draft', role_id: 'r1', agent_name: 'Asha · backend screens',
            subtitle: 'Christy · TA screening · Cold call · Senior Backend Engineer', status: 'draft', question_count: 7,
            questions: [{ text: 'Walk me through your current role.' }, { text: 'Which Go services have you owned in production?' }],
            more_topics: ['notice period', 'location'],
          }}
          onPrefill={onPrefill}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole('heading', { name: 'Asha · backend screens' })).toBeInTheDocument();
    expect(screen.getByText('Draft')).toBeInTheDocument();
    expect(screen.getByText('5 more: notice period, location')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review all 7 questions' })).toHaveAttribute('href', '/roles');
    await userEvent.click(screen.getByRole('button', { name: 'Change the opener' }));
    expect(onPrefill).toHaveBeenCalledWith('Change the opener');
    await expect(container).toHaveNoViolations();
  });

  it('test call (F3): duration, verdict and score, levels, transcript link', async () => {
    const { container } = render(
      <MemoryRouter>
        <TestCallCard
          card={{
            type: 'test_call', candidate_id: 'cand-1', state: 'done', duration_s: 372, verdict: 'borderline', overall_score: 71,
            subtitle: 'To your phone · scored on the 8-metric Scorebar',
            metrics: [{ name: 'Technical depth', level: 3, max: 4 }],
          }}
          onPrefill={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole('heading', { name: 'Test call · 6 min 12 s' })).toBeInTheDocument();
    expect(screen.getByText('Borderline · 71')).toBeInTheDocument();
    expect(screen.getByText('3 of 4')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Read the transcript' })).toHaveAttribute('href', '/candidates/cand-1');
    expect(screen.getByRole('button', { name: 'Call me again' })).toBeInTheDocument();
    await expect(container).toHaveNoViolations();
  });

  it('report: figures from data, CSV download, Print off', async () => {
    hikuReportCsv.mockResolvedValue(new Blob(['a,b\n1,2'], { type: 'text/csv' }));
    const createObjectURL = vi.fn(() => 'blob:x');
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const { container } = render(
      <ReportCard
        card={{
          type: 'report', report_id: 'rep-1', title: 'Weekly summary', range_label: '1 to 7 Dec', data_as_of: '2026-12-14T03:30:00Z',
          metrics: [{ key: 'calls', label: 'Calls', value: '142' }],
          proportions: [{ key: 'connect', label: 'Connected', value: 87, total: 142 }],
        }}
      />,
    );
    expect(screen.getByText('142')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Print/ })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Download CSV' }));
    expect(hikuReportCsv).toHaveBeenCalledWith('rep-1');
    expect(click).toHaveBeenCalled();
    await expect(container).toHaveNoViolations();
  });

  it('digest: the server date line and figures', () => {
    render(<DigestCard card={{ type: 'digest', date_label: 'Yesterday, 13 Dec', metrics: [{ key: 'calls', label: 'Calls', value: '31' }] }} />);
    expect(screen.getByRole('region', { name: 'Yesterday, 13 Dec' })).toBeInTheDocument();
    expect(screen.getByText('31')).toBeInTheDocument();
  });
});
