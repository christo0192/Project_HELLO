/**
 * M037 S07: the call map panel. Five stage rows with actual and planned times, what happened in each,
 * every place in the call a keyboard-reachable button with a name, and the incomplete, truncated,
 * unavailable and withheld states said in words.
 */
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { StagedCallMapView, StagedEvidence } from '../../lib/r1-staged-review';
import { STAGED_STAGE_IDS, STAGED_STAGES } from '../../lib/r1-staged-review';
import { CallMapPanel } from './CallMapPanel';
import type { CallMapChipProps } from './CallMapPanel';

const Chip = ({ turnIndex }: CallMapChipProps) => <span>T{turnIndex}</span>;
const at = (turnIndex: number | null, row: number | null, quote: string | null = null, wholeTurn = false): StagedEvidence => ({
  turnIndex, row, startSec: row === null ? null : 100 + row, quote, wholeTurn,
});

const VIEW: StagedCallMapView = {
  sessionId: 's1',
  state: 'complete',
  stages: STAGED_STAGE_IDS.map((id, index) => ({
    id, ...STAGED_STAGES[id], reached: index < 5, fromSec: index < 5 ? STAGED_STAGES[id].plannedFromSec + 10 : null,
    toSec: index < 5 ? STAGED_STAGES[id].plannedToSec - 5 : null, exitWords: index === 1 ? 'Cut short by the clock' : null,
    start: index < 5 ? at(10 + index, index) : null, end: null,
  })),
  facts: [
    { id: 'time', label: 'Study time', words: 'Asked before any cue', evidence: at(11, 1, 'What does your week look like?') },
    { id: 'value', label: 'Past learning', words: 'Hint 2 needed', evidence: at(13, 3) },
    { id: 'funding', label: 'Funding', words: 'Not explored', evidence: null },
    { id: 'decision', label: 'Decision and why now', words: 'Revealed without a question', evidence: null },
  ],
  objections: [
    { familyId: 'F2', stage: 'time', label: 'Time worry', reasonLabel: 'Study time', surface: at(14, 4), test: at(16, 6),
      answers: [{ words: 'Generic', evidence: at(15, 5) }, { words: 'Tailored', evidence: at(17, 7, 'We can plan evenings.') }],
      counted: { words: 'Tailored', evidence: at(17, 7, 'We can plan evenings.') }, resolved: true },
    { familyId: 'F3', stage: 'value', label: 'Value worry', reasonLabel: null, surface: null, test: null, answers: [], counted: null, resolved: false },
  ],
  pricingBranch: { words: 'Monthly payments (EMI)', evidence: [at(19, 9)] },
  earlyPrices: [{ key: 'p1', parkedAloud: false, evidence: at(13, 3) }],
  earlyPricesNotListed: 0,
  redFlags: [{ key: 'f1', words: 'A job or placement guarantee', certainty: 'Review this claim', evidence: at(19, null) }],
  redFlagsNotListed: 0,
  enrolment: { outcome: 'conditional_enrolment', words: 'Enrolment: conditional yes', conditions: [], reason: null, ask: at(19, 9) },
  aggregated: false,
  skipped: 0,
};

const panel = (view: StagedCallMapView, onOpen = vi.fn()) => {
  render(<CallMapPanel view={view} Chip={Chip} onOpen={onOpen} />);
  return onOpen;
};

describe('CallMapPanel', () => {
  it('draws five stage rows with actual and planned times, and no row for the finish', () => {
    panel(VIEW);
    const rows = within(screen.getByRole('list', { name: 'Stages' })).getAllByRole('listitem');
    expect(rows).toHaveLength(5);
    expect(rows[0]).toHaveTextContent('Discovery');
    expect(rows[0]).toHaveTextContent('0:10 to 5:55');
    expect(rows[0]).toHaveTextContent('(planned 0:00 to 6:00)');
    expect(rows[1]).toHaveTextContent('Cut short by the clock.');
    expect(screen.queryByText('Finish')).not.toBeInTheDocument();
  });

  it('says how each fact was found, the objection progression, the pricing path, early price and the outcome', () => {
    panel(VIEW);
    expect(screen.getByText('Discovery across the call')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Study time: Asked before any cue “What does your week look like\?”/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Past learning: Hint 2 needed/ })).toBeInTheDocument();
    expect(screen.getByText('Funding: Not explored')).toBeInTheDocument();
    expect(screen.getByText('Answers: Generic, then Tailored.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Raised, reason: Study time/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Her test question/ })).toBeInTheDocument();
    expect(screen.getByText('Not resolved')).toBeInTheDocument();
    expect(screen.getByText('Monthly payments (EMI)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Early price mention, noted for HR/ })).toBeInTheDocument();
    expect(screen.getByText('Enrolment: conditional yes')).toBeInTheDocument();
  });

  it('says the enrolment conditions and why there was no decision, without the second score beside it', () => {
    const { unmount } = render(
      <CallMapPanel
        view={{ ...VIEW, enrolment: { ...VIEW.enrolment!, conditions: ['Confirm the payment schedule', 'Share a study plan'] } }}
        Chip={Chip}
        onOpen={vi.fn()}
      />,
    );
    expect(screen.getByText('Conditions: Confirm the payment schedule; Share a study plan.')).toBeInTheDocument();
    unmount();
    panel({
      ...VIEW,
      enrolment: { outcome: 'not_reached', words: 'Enrolment: not reached', conditions: [], reason: 'The candidate did not ask her to enrol.', ask: null },
    });
    expect(screen.getByText('Enrolment: not reached')).toBeInTheDocument();
    expect(screen.getByText('The candidate did not ask her to enrol.')).toBeInTheDocument();
    expect(screen.queryByText(/Conditions:/)).not.toBeInTheDocument();
  });

  it('opens the recording from the keyboard with the existing seek action', async () => {
    const user = userEvent.setup();
    const onOpen = panel(VIEW);
    const answer = screen.getByRole('button', { name: /Answer 2: Tailored/ });
    answer.focus();
    await user.keyboard('{Enter}');
    expect(onOpen).toHaveBeenCalledWith(VIEW.objections[0].answers[1].evidence);
    await user.tab();
    expect(document.activeElement?.tagName).toBe('BUTTON');
  });

  it('lists red flags first, and a flag on a turn it cannot place is text, not a button', () => {
    panel(VIEW);
    expect(screen.getByText('Red flags for HR')).toBeInTheDocument();
    expect(screen.getByText('1 claim to check')).toBeInTheDocument();
    expect(screen.getByText(/A job or placement guarantee\. Review this claim\./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /A job or placement guarantee/ })).not.toBeInTheDocument();
  });

  it.each([
    ['incomplete', /incomplete/],
    ['truncated', /cut short to fit its size limit/],
    ['unavailable', /missing or could not be read/],
  ] as const)('says %s plainly', (state, words) => {
    panel({ ...VIEW, state });
    expect(screen.getByText(words)).toBeInTheDocument();
  });

  it('shows only stage timings when withheld', () => {
    panel({ ...VIEW, state: 'withheld', facts: [], objections: [], pricingBranch: null, earlyPrices: [], redFlags: [], enrolment: null });
    expect(screen.getByText(/only the stage timings are shown/)).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Stages' })).getAllByRole('listitem')).toHaveLength(5);
    expect(screen.queryByText('Discovery across the call')).not.toBeInTheDocument();
    expect(screen.queryByText(/Pricing path/)).not.toBeInTheDocument();
    expect(screen.queryByText('Red flags for HR')).not.toBeInTheDocument();
  });

  it('names the answer counted for each worry beside the whole progression', () => {
    panel(VIEW);
    expect(screen.getByRole('button', { name: /Answer counted for this worry: Tailored “We can plan evenings\.”/ })).toBeInTheDocument();
  });

  it('says a whole-turn quote is the whole turn, so it is never read as the claim itself', () => {
    panel({
      ...VIEW,
      redFlags: [{ key: 'f1', words: 'An offer that is not on the deck', certainty: 'Review this claim', evidence: at(19, 9, 'I can also give you a free laptop.', true) }],
    });
    expect(screen.getByRole('button', { name: /An offer that is not on the deck\. Review this claim\. “I can also give you a free laptop\.” \(the whole turn\)/ })).toBeInTheDocument();
  });

  it('counts the red flags and early price mentions it was sent as numbers only', () => {
    panel({ ...VIEW, redFlagsNotListed: 3, earlyPricesNotListed: 1 });
    expect(screen.getByText('4 claims to check')).toBeInTheDocument();
    expect(screen.getByText('3 more red flags were counted but not listed.')).toBeInTheDocument();
    expect(screen.getByText('1 more early price mention was counted but not listed.')).toBeInTheDocument();
  });

  it('labels aggregated and skipped entries', () => {
    panel({ ...VIEW, aggregated: true, skipped: 2 });
    expect(screen.getByText('Repeated entries are counted rather than listed.')).toBeInTheDocument();
    expect(screen.getByText('2 entries could not be read and are left out.')).toBeInTheDocument();
  });
});
