/**
 * M037 S07: the staged score is labelled uncalibrated, takes no verdict family, never prints a total it
 * does not have, and says the enrolment outcome separately, with any red flags for HR beside it.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { StagedEnrolment, StagedScore } from '../../lib/r1-staged-review';
import { StagedScoreBlock } from './StagedScoreBlock';

const SCORE: StagedScore = {
  status: 'complete', overall: 71, facts: 3, answers: 4, administrationFailed: false,
  components: [
    { key: 'discovery', label: 'Discovery across the call', earned: 18.75, max: 25, turnIndices: [11], partial: false },
    { key: 'objection_fit', label: 'Objection fit', earned: 25, max: 40, turnIndices: [], partial: false },
    { key: 'pricing_fit', label: 'Pricing fit', earned: null, max: 20, turnIndices: [], partial: false },
    { key: 'next_step', label: 'Next step', earned: 10, max: 15, turnIndices: [99], partial: false },
  ],
};
const CONDITIONAL: StagedEnrolment = {
  outcome: 'conditional_enrolment', words: 'Enrolment: conditional yes', conditions: ['Confirm the payment schedule'], reason: null, ask: null,
};

describe('StagedScoreBlock', () => {
  it('labels itself uncalibrated and prints its total and components', () => {
    const { container } = render(<StagedScoreBlock score={SCORE} enrolment={null} redFlags={0} />);
    expect(screen.getByText('Staged score · uncalibrated')).toBeInTheDocument();
    expect(screen.getByText('71')).toBeInTheDocument();
    expect(screen.getByText('18.75/25')).toBeInTheDocument();
    expect(screen.getByText('25/40')).toBeInTheDocument();
    // Unknown is not a zero.
    expect(screen.getByText('No evidence')).toBeInTheDocument();
    expect(screen.queryByText('0/20')).not.toBeInTheDocument();
    expect(screen.getByText('Facts with evidence: 3 of 4 · Objection answers classified: 4 of 4')).toBeInTheDocument();
    expect(screen.getByText(/does not change the recommendation/)).toBeInTheDocument();
    // No verdict family: it is not a verdict.
    expect(container.innerHTML).not.toMatch(/(?:bg|text|border)-(?:ready|unresolved|closed)/);
  });

  it('never prints a total for an incomplete score', () => {
    render(<StagedScoreBlock score={{ ...SCORE, status: 'insufficient_evidence', overall: null }} enrolment={null} redFlags={0} />);
    expect(screen.getByText('Insufficient evidence')).toBeInTheDocument();
    expect(screen.queryByText('/100')).not.toBeInTheDocument();
  });

  it('prints the points known for a partly known component, never as a low score out of its maximum', () => {
    const partial: StagedScore = {
      ...SCORE, status: 'insufficient_evidence', overall: null,
      components: SCORE.components.map((part) => (part.key === 'objection_fit' ? { ...part, earned: 12.5, partial: true } : part)),
    };
    render(<StagedScoreBlock score={partial} enrolment={null} redFlags={0} />);
    const row = screen.getByText('Objection fit').closest('div')!;
    expect(row).toHaveTextContent('12.5 points known, rest unavailable');
    expect(screen.queryByText('12.5/40')).not.toBeInTheDocument();
    // Whole components keep their figure out of the maximum.
    expect(screen.getByText('18.75/25')).toBeInTheDocument();
    expect(screen.queryByText(/did not run as designed/)).not.toBeInTheDocument();
  });

  it('says there is no total when the role-play did not run as designed', () => {
    render(<StagedScoreBlock score={{ ...SCORE, status: 'insufficient_evidence', overall: null, administrationFailed: true }} enrolment={null} redFlags={0} />);
    expect(screen.getByText('Insufficient evidence')).toBeInTheDocument();
    expect(screen.getByText('No total: the role-play did not run as designed.')).toBeInTheDocument();
    expect(screen.queryByText('/100')).not.toBeInTheDocument();
  });

  it('says unavailable when the score could not be computed', () => {
    render(<StagedScoreBlock score={{ ...SCORE, status: 'unavailable', overall: null }} enrolment={null} redFlags={0} />);
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
  });

  it('says the enrolment outcome on its own line, with red flags for HR beside a yes', () => {
    render(<StagedScoreBlock score={SCORE} enrolment={CONDITIONAL} redFlags={2} />);
    expect(screen.getByText('Enrolment: conditional yes')).toBeInTheDocument();
    expect(screen.getByText('Conditions: Confirm the payment schedule.')).toBeInTheDocument();
    expect(screen.getByText('2 red flags for HR to check')).toBeInTheDocument();
  });

  it('opens a turn it can place by keyboard, and prints one it cannot', () => {
    const onOpenTurn = vi.fn();
    render(<StagedScoreBlock score={SCORE} enrolment={null} redFlags={0} canOpenTurn={(turn) => turn === 11} onOpenTurn={onOpenTurn} />);
    const button = screen.getByRole('button', { name: 'Open turn 11 in the recording' });
    button.focus();
    expect(button).toHaveFocus();
    fireEvent.click(button);
    expect(onOpenTurn).toHaveBeenCalledWith(11);
    expect(screen.queryByRole('button', { name: 'Open turn 99 in the recording' })).not.toBeInTheDocument();
    expect(screen.getByText('T99')).toBeInTheDocument();
  });
});
