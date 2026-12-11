/**
 * "Next not reviewed →" and what replaces it when no other one is left, in one room.
 */
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { NextNotReviewed } from '../NextNotReviewed';

const draw = (props: Partial<Parameters<typeof NextNotReviewed>[0]> = {}) =>
  render(
    <MemoryRouter>
      <NextNotReviewed next={{ to: '/candidates/c-2?tab=phone' }} others={3} currentOpen list={{ to: '/candidates?x=1' }} {...props} />
    </MemoryRouter>,
  );

const showing = () => document.querySelector('[data-next-not-reviewed]')?.getAttribute('data-next-not-reviewed');

describe('NextNotReviewed', () => {
  it('is a real link, its count said as its description', () => {
    draw();
    const link = screen.getByRole('link', { name: 'Next not reviewed' });
    expect(link).toHaveAttribute('href', '/candidates/c-2?tab=phone');
    expect(link).toHaveAccessibleDescription('3 others not reviewed in this list');
    expect(link.className).toContain('focus-visible:ring-2');
    expect(screen.queryByRole('link', { name: 'Back to the list' })).toBeNull();
  });

  it('with none left and this one not among the not reviewed: "All reviewed in this list" and the way back', () => {
    draw({ next: null, others: 0, currentOpen: false });
    expect(showing()).toBe('all');
    expect(screen.queryByRole('link', { name: 'Next not reviewed' })).toBeNull();
    expect(screen.getByText('All reviewed in this list')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to the list' })).toHaveAttribute('href', '/candidates?x=1');
  });

  it('with only this one left: "All others reviewed"', () => {
    draw({ next: null, others: 0, currentOpen: true });
    expect(showing()).toBe('only');
    expect(screen.getByText('All others reviewed')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Back to the list' })).toHaveLength(1);
  });

  it('with none left here but more on the list\'s other pages: says so, and claims nothing is all reviewed', () => {
    draw({ next: null, others: 12, currentOpen: true });
    expect(showing()).toBe('more');
    expect(screen.getByText('More on other pages')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Back to the list' })).toHaveLength(1);
  });

  it('says one other in the singular', () => {
    draw({ others: 1 });
    expect(screen.getByRole('link', { name: 'Next not reviewed' })).toHaveAccessibleDescription('1 other not reviewed in this list');
  });

  it('says "at least" when the count is a floor', () => {
    draw({ others: 40, othersAtLeast: true });
    const link = screen.getByRole('link', { name: 'Next not reviewed' });
    expect(link).toHaveAccessibleDescription('At least 40 others not reviewed in this list');
    expect(link).toHaveAttribute('title', 'At least 40 others not reviewed in this list');
  });
});
