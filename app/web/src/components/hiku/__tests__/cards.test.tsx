/**
 * The chat's cards, from server data only (R33), each checked in full before it is drawn:
 *   - the confirmation card: body from `preview` only (title, facts, lines, else one neutral line), the
 *     button from the server's label, every state, the server's pending beats the local clock, focus and
 *     a status line when the state changes, the errors of the confirm contract;
 *   - the agent, test-call, report and digest cards;
 *   - `parseCard` with malformed payloads for every card: null (a neutral notice), never a throw.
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
import { parseCard, parseConfirmCard, type ConfirmCardData } from '../../../lib/hiku/cards';
import type { ActionOutcome } from '../../../lib/hiku/queries';
import type { HikuActionInfo } from '../../../lib/hiku/types';

const hikuReportCsv = vi.hoisted(() => vi.fn());
vi.mock('../../../api', () => ({ api: { hikuReportCsv: (...a: unknown[]) => hikuReportCsv(...a) } }));

const NOW = Date.parse('2026-12-14T06:30:00Z');
const now = () => NOW;

const RAW_CARD = {
  id: 'a1',
  tool: 'ashby.enable_mapping',
  label: 'Go live',
  state: 'pending',
  preview: {
    title: 'Ready to go live',
    facts: [
      { label: 'Agent', value: 'Asha · backend screens (Christy · TA screening)' },
      { label: 'Waiting in that stage now', value: '14 candidates' },
    ],
  },
  preview_hash: 'hash-1',
  expires_at: new Date(NOW + 9 * 60_000 + 12_000).toISOString(),
};
const goLive = parseConfirmCard(RAW_CARD) as ConfirmCardData;
const pending: HikuActionInfo = { id: 'a1', state: 'pending', expires_at: goLive.expires_at };
const ok = (state: ActionOutcome extends infer O ? (O extends { ok: true; state: infer S } ? S : never) : never): ActionOutcome => ({ ok: true, state });

function renderConfirm(over: Partial<Parameters<typeof ConfirmCard>[0]> = {}) {
  const onConfirm = vi.fn().mockResolvedValue(ok('executed'));
  const onDecline = vi.fn().mockResolvedValue(ok('declined'));
  const onExpired = vi.fn();
  const view = render(<ConfirmCard card={goLive} action={pending} onConfirm={onConfirm} onDecline={onDecline} onExpired={onExpired} now={now} {...over} />);
  return { ...view, onConfirm, onDecline, onExpired };
}

afterEach(() => vi.useRealTimers());

describe('ConfirmCard', () => {
  it('pending: the preview title and facts, the server label, "Not yet", a countdown, no checkbox', async () => {
    const { container } = renderConfirm();
    const region = screen.getByRole('region', { name: 'Ready to go live' });
    expect(within(region).getByText(HIKU_COPY.needsConfirmation)).toBeInTheDocument();
    expect(within(region).getByRole('button', { name: 'Go live' })).toBeInTheDocument();
    expect(within(region).getByRole('button', { name: 'Not yet' })).toBeInTheDocument();
    expect(within(region).getByText('14 candidates')).toBeInTheDocument();
    expect(within(region).getByText('Expires in 9:12')).toBeInTheDocument();
    expect(within(region).queryByRole('checkbox')).toBeNull();
    await expect(container).toHaveNoViolations();
  });

  it('confirm calls back; the label is whatever the server sent', async () => {
    const { onConfirm } = renderConfirm({ card: { ...goLive, label: 'Pause calls' } });
    await userEvent.click(screen.getByRole('button', { name: 'Pause calls' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('a preview with lines shows them; one with nothing shows the neutral line and the label as heading', () => {
    const { unmount } = renderConfirm({ card: { ...goLive, preview: { title: null, facts: [], lines: ['Christy calls you within 10 minutes.'] } } });
    expect(screen.getByText('Christy calls you within 10 minutes.')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Go live' })).toBeInTheDocument();
    unmount();
    renderConfirm({ card: { ...goLive, preview: { title: null, facts: [], lines: [] } } });
    expect(screen.getByText('Check the details in the progress panel')).toBeInTheDocument();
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
    it(`${state}${extra.decided_by ? ` (${extra.decided_by})` : ''}: no buttons, the fixed line as a status`, () => {
      renderConfirm({ action: { ...pending, ...extra, state } });
      expect(screen.queryByRole('button')).toBeNull();
      expect(screen.getByRole('status')).toHaveTextContent(line);
    });
  }

  it('unknown: neither success nor failure; the server sentence as a status with an icon; no button', async () => {
    const sentence = "I couldn't tell yet whether that went through. I'll check before doing anything else.";
    const { container } = renderConfirm({ action: { ...pending, state: 'unknown', message: sentence } });
    expect(screen.queryByRole('button')).toBeNull();
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent(sentence);
    expect(status.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(status).not.toHaveTextContent(HIKU_COPY.cardExecuted);
    expect(status).not.toHaveTextContent(HIKU_COPY.cardFailed);
    expect(container.querySelector('[data-hiku-card="confirm"]')).toHaveAttribute('data-hiku-card-state', 'unknown');
    await expect(container).toHaveNoViolations();
  });

  it('unknown with no server sentence: the fixed line', () => {
    renderConfirm({ action: null, card: { ...goLive, state: 'unknown' } });
    expect(screen.getByRole('status')).toHaveTextContent("Hiku couldn't confirm whether this went through yet.");
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('confirmed (still running) keeps its in-progress line', () => {
    renderConfirm({ action: { ...pending, state: 'confirmed' } });
    expect(screen.getByRole('status')).toHaveTextContent(HIKU_COPY.cardConfirmed);
  });

  it('500 hiku_error: the plain error line; the card stays pending', async () => {
    renderConfirm({ onConfirm: vi.fn().mockResolvedValue({ ok: false, error: 'hiku_error', message: null }) });
    await userEvent.click(screen.getByRole('button', { name: 'Go live' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_COPY.cardHikuError);
    expect(screen.getByRole('button', { name: 'Go live' })).toBeInTheDocument();
  });

  it('no known action and no card state: no longer waiting', () => {
    renderConfirm({ action: null, card: { ...goLive, state: null } });
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent(HIKU_COPY.cardClosed);
  });

  it('leaving pending moves focus to the heading and says the new state', () => {
    const { rerender, onConfirm, onDecline, onExpired } = renderConfirm();
    expect(screen.getByRole('heading', { name: 'Ready to go live' })).not.toHaveFocus();
    rerender(
      <ConfirmCard card={goLive} action={{ ...pending, state: 'executed' }} onConfirm={onConfirm} onDecline={onDecline} onExpired={onExpired} now={now} />,
    );
    expect(screen.getByRole('heading', { name: 'Ready to go live' })).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent('Done.');
  });

  const ERRORS: Array<[ActionOutcome, string]> = [
    [{ ok: false, error: 'unreachable', message: null }, HIKU_COPY.cardUnreachable],
    [{ ok: false, error: 'audit_unavailable', message: 'Nothing was done; try again in a minute.' }, 'Nothing was done; try again in a minute.'],
    [{ ok: false, error: 'failed', message: null }, HIKU_COPY.cardRequestFailed],
  ];
  for (const [outcome, text] of ERRORS) {
    it(`${outcome.ok ? '' : outcome.error}: the card stays pending and says "${text}"`, async () => {
      renderConfirm({ onConfirm: vi.fn().mockResolvedValue(outcome) });
      await userEvent.click(screen.getByRole('button', { name: 'Go live' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(text);
      expect(screen.getByRole('button', { name: 'Go live' })).toBeInTheDocument();
    });
  }

  it('the server says pending: the buttons stay at the local expiry, and the chat is read once', async () => {
    vi.useFakeTimers();
    let clock = NOW + 9 * 60_000 + 10_000;
    const { onExpired } = renderConfirm({ now: () => clock });
    expect(screen.getByText('Expires in 0:02')).toBeInTheDocument();
    clock += 3_000;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Go live' })).toBeInTheDocument();
    expect(screen.getByText('Expires in 0:00')).toBeInTheDocument();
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

  it('test call (F3): duration, verdict and score, levels, transcript link; a failed one "Did not finish"', async () => {
    const card = {
      type: 'test_call' as const, candidate_id: 'cand-1', state: 'done' as const, duration_s: 372, verdict: 'borderline' as const, overall_score: 71,
      subtitle: 'To your phone · scored on the 8-metric Scorebar',
      metrics: [{ name: 'Technical depth', level: 3, max: 4 }],
    };
    const { container, unmount } = render(
      <MemoryRouter>
        <TestCallCard card={card} onPrefill={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('heading', { name: 'Test call · 6 min 12 s' })).toBeInTheDocument();
    expect(screen.getByText('Borderline · 71')).toBeInTheDocument();
    expect(screen.getByText('3 of 4')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Read the transcript' })).toHaveAttribute('href', '/candidates/cand-1');
    expect(screen.getByRole('button', { name: 'Call me again' })).toBeInTheDocument();
    await expect(container).toHaveNoViolations();
    unmount();
    render(
      <MemoryRouter>
        <TestCallCard card={{ ...card, state: 'failed', verdict: null, overall_score: null }} onPrefill={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.getByText('Did not finish')).toBeInTheDocument();
  });

  it('report: figures from data, CSV download, Print off; a failed download says so in plain words', async () => {
    hikuReportCsv.mockResolvedValueOnce(new Blob(['a,b\n1,2'], { type: 'text/csv' })).mockRejectedValueOnce(new Error('x'));
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() });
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
    await userEvent.click(screen.getByRole('button', { name: 'Download CSV' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The download did not start. Try again.');
  });

  it('digest: the server date line and figures', () => {
    render(<DigestCard card={{ type: 'digest', date_label: 'Yesterday, 13 Dec', metrics: [{ key: 'calls', label: 'Calls', value: '31' }] }} />);
    expect(screen.getByRole('region', { name: 'Yesterday, 13 Dec' })).toBeInTheDocument();
    expect(screen.getByText('31')).toBeInTheDocument();
  });
});

describe('parseCard: malformed payloads never draw and never throw', () => {
  const AGENT = {
    type: 'agent_draft', role_id: 'r', agent_name: 'A', subtitle: 'S', status: 'draft', question_count: 2, questions: [{ text: 'Q' }], more_topics: ['x'],
  };
  const CALL = { type: 'test_call', candidate_id: 'c', state: 'done', duration_s: 10, verdict: 'select', overall_score: 80, subtitle: 's', metrics: [{ name: 'm', level: 1, max: 4 }] };
  const REPORT = {
    type: 'report', report_id: 'r', title: 't', range_label: 'r', data_as_of: '2026-12-14T03:30:00Z',
    metrics: [{ key: 'k', label: 'l', value: '1' }], proportions: [{ key: 'k', label: 'l', value: 1, total: 2 }],
  };
  const DIGEST = { type: 'digest', date_label: 'd', metrics: [{ key: 'k', label: 'l', value: '1' }] };

  it('the unknown state and the unresolved notice card parse', () => {
    expect(parseConfirmCard({ ...RAW_CARD, state: 'unknown' })?.state).toBe('unknown');
    expect(parseCard({ type: 'unresolved', pending_action_id: 'a1' })).toEqual({ kind: 'unresolved', card: { type: 'unresolved', pending_action_id: 'a1' } });
    expect(parseCard({ type: 'unresolved' })).toBeNull();
    expect(parseCard({ type: 'unresolved', pending_action_id: 7 })).toBeNull();
    // A state word from a future server still degrades to the neutral notice.
    expect(parseCard({ ...RAW_CARD, state: 'reconciling' })).toBeNull();
  });

  it('the well-formed ones parse', () => {
    expect(parseCard(RAW_CARD)?.kind).toBe('confirm');
    expect(parseCard(AGENT)?.kind).toBe('agent_draft');
    expect(parseCard(CALL)?.kind).toBe('test_call');
    expect(parseCard(REPORT)?.kind).toBe('report');
    expect(parseCard(DIGEST)?.kind).toBe('digest');
    expect(parseCard({ type: 'verify', status: 'verified' })?.kind).toBe('verify');
  });

  const BAD: Array<[string, unknown]> = [
    ['not an object', 'card'],
    ['an array', [RAW_CARD]],
    ['unknown type', { type: 'brand_new' }],
    ['confirm: no id', { ...RAW_CARD, id: '' }],
    ['confirm: label not a string', { ...RAW_CARD, label: 7 }],
    ['confirm: bad expiry', { ...RAW_CARD, expires_at: 'soon' }],
    ['confirm: unknown state', { ...RAW_CARD, state: 'maybe' }],
    ['confirm: preview not an object', { ...RAW_CARD, preview: 'x' }],
    ['confirm: facts not an array', { ...RAW_CARD, preview: { facts: 'x' } }],
    ['confirm: a fact with a number value', { ...RAW_CARD, preview: { facts: [{ label: 'a', value: 3 }] } }],
    ['confirm: lines with a non-string', { ...RAW_CARD, preview: { lines: ['ok', null] } }],
    ['confirm: title not a string', { ...RAW_CARD, preview: { title: ['x'] } }],
    ['agent: unknown status', { ...AGENT, status: 'gone' }],
    ['agent: question_count not finite', { ...AGENT, question_count: Number.POSITIVE_INFINITY }],
    ['agent: question_count fractional', { ...AGENT, question_count: 1.5 }],
    ['agent: questions not objects', { ...AGENT, questions: ['Q'] }],
    ['agent: topics with a number', { ...AGENT, more_topics: [1] }],
    ['call: unknown state', { ...CALL, state: 'ringing' }],
    ['call: unknown verdict', { ...CALL, verdict: 'great' }],
    ['call: NaN duration', { ...CALL, duration_s: Number.NaN }],
    ['call: negative duration', { ...CALL, duration_s: -1 }],
    ['call: metric with max 0', { ...CALL, metrics: [{ name: 'm', level: 1, max: 0 }] }],
    ['call: metric level a string', { ...CALL, metrics: [{ name: 'm', level: '1', max: 4 }] }],
    ['report: metrics not an array', { ...REPORT, metrics: {} }],
    ['report: a metric value a number', { ...REPORT, metrics: [{ key: 'k', label: 'l', value: 1 }] }],
    ['report: proportion total NaN', { ...REPORT, proportions: [{ key: 'k', label: 'l', value: 1, total: Number.NaN }] }],
    ['report: bad data_as_of', { ...REPORT, data_as_of: 'yesterday' }],
    ['digest: no date label', { ...DIGEST, date_label: 3 }],
    ['verify: unknown status', { type: 'verify', status: 'fine' }],
  ];
  for (const [name, raw] of BAD) {
    it(`${name}: null`, () => {
      expect(() => parseCard(raw)).not.toThrow();
      expect(parseCard(raw)).toBeNull();
    });
  }

  it('a getter that throws is caught', () => {
    const hostile = { type: 'agent_draft', get role_id(): string { throw new Error('boom'); } };
    expect(parseCard(hostile)).toBeNull();
  });

  it('strings on a card are cleaned', () => {
    const rlo = String.fromCharCode(0x202e);
    const parsed = parseConfirmCard({ ...RAW_CARD, preview: { title: `Ready${rlo} to go live`, facts: [{ label: 'A', value: `x${rlo}y` }] } });
    expect(parsed?.preview.title).toBe('Ready to go live');
    expect(parsed?.preview.facts[0].value).toBe('xy');
  });
});
