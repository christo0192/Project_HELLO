/**
 * HikuReviewPanel (M047): nothing for 404 and `none`, one muted line for `withheld`, the review closed to one header
 * line, the verdict only when the API sent it, the stale badge, and every word shown as text. All words are invented.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HikuReviewPanel } from './HikuReviewPanel';
import { createAppQueryClient } from '../../lib/query/client';
import type { HikuReviewResponse } from '../../types';

const mockApi = { getCandidateHikuReview: vi.fn() };
vi.mock('../../api', () => ({
  api: new Proxy({}, {
    get: (_t, prop: string) => (prop in mockApi
      ? (...args: unknown[]) => (mockApi as Record<string, (...a: unknown[]) => unknown>)[prop](...args)
      : undefined),
  }),
}));

let client: QueryClient;
let errorSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks();
  errorSpy = vi.spyOn(console, 'error');
  warnSpy = vi.spyOn(console, 'warn');
  client = createAppQueryClient();
});
afterEach(() => client.clear());

const review = (over: Record<string, unknown> = {}): HikuReviewResponse => ({
  state: 'review',
  stale: false,
  reviewed_at: '2026-12-19T10:00:00.000Z',
  confidence: 'medium',
  confidence_basis: { answered_ratio: 0.89, decisive_total: 3, decisive_with_quote: 3, transcript_cut: false, session_completed: true, quotes_dropped: 0 },
  verdict_shown: true,
  verdict: 'borderline',
  agreement: 'more_negative',
  scorer_recommendation: 'advance',
  summary: 'A steady, short reply.',
  metrics: [{ key: 'communication', name: 'Communication', level: 3, scorer_level: 4, finding: 'Clear but brief.', evidence: [{ turn: 12, quote: 'I can start in a month' }] }],
  criteria: [
    { key: 'night_shift_ok', label: 'Okay with night shifts?', result: 'meets', finding: 'Said yes.', evidence: [{ turn: 20, quote: 'night shifts are fine' }], confidence: 'high' },
    { key: 'pay', label: 'Expected pay', result: 'not_asked', finding: '', evidence: [], confidence: 'low' },
  ],
  quotes_dropped: 0,
  model: 'invented-model-1',
  ...over,
} as HikuReviewResponse);

function renderPanel(enabled = true) {
  return render(
    <QueryClientProvider client={client}>
      <HikuReviewPanel candidateId="candidate-1" enabled={enabled} />
    </QueryClientProvider>,
  );
}

describe('HikuReviewPanel', () => {
  it('renders nothing (no box) on a 404', async () => {
    mockApi.getCandidateHikuReview.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    const { container } = renderPanel();
    await waitFor(() => expect(mockApi.getCandidateHikuReview).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(container).toBeEmptyDOMElement();
    // Not retried, and nothing logged by the page's own code.
    expect(mockApi.getCandidateHikuReview).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('renders nothing for none', async () => {
    mockApi.getCandidateHikuReview.mockResolvedValue({ state: 'none' });
    const { container } = renderPanel();
    await waitFor(() => expect(mockApi.getCandidateHikuReview).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(container).toBeEmptyDOMElement();
  });

  it('is not read at all when not enabled', async () => {
    mockApi.getCandidateHikuReview.mockResolvedValue(review());
    const { container } = renderPanel(false);
    await new Promise((r) => setTimeout(r, 30));
    expect(mockApi.getCandidateHikuReview).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });

  it('says one muted line for withheld', async () => {
    mockApi.getCandidateHikuReview.mockResolvedValue({ state: 'withheld' });
    renderPanel();
    expect(await screen.findByText("Hiku’s review is withheld while an appeal is open.")).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('heading')).toBeNull();
  });

  it('is closed by default to one header line, and opens with its button', async () => {
    const user = userEvent.setup();
    mockApi.getCandidateHikuReview.mockResolvedValue(review());
    renderPanel();
    const heading = await screen.findByRole('heading', { level: 2, name: "Hiku’s review" });
    const section = heading.closest('section') as HTMLElement;
    expect(within(section).getByText('Hiku: Borderline')).toBeInTheDocument();
    expect(within(section).getByText(/^Reviewed on /)).toBeInTheDocument();
    const toggle = within(section).getByRole('button', { name: 'Show review' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(section.querySelector('[data-hiku-review-body]')).toHaveAttribute('hidden');
    await user.click(toggle);
    expect(within(section).getByRole('button', { name: 'Hide review' })).toHaveAttribute('aria-expanded', 'true');
    const body = section.querySelector('[data-hiku-review-body]') as HTMLElement;
    expect(body).not.toHaveAttribute('hidden');
    expect(within(body).getByText(/It changes nothing in the scorecard or in Ashby/)).toBeInTheDocument();
    expect(within(body).getByText('Hiku is more negative than Christy')).toBeInTheDocument();
    expect(within(body).getByText('Not yet measured against TA decisions.')).toBeInTheDocument();
    expect(within(body).getByText('Medium')).toBeInTheDocument();
    expect(within(body).getByText(/89% of the planned answers covered; every finding has a quote/)).toBeInTheDocument();
    expect(within(body).getByText('A steady, short reply.')).toBeInTheDocument();
    // Levels with the page's own labels, Hiku beside Christy.
    expect(within(body).getByText(/Hiku: Good/)).toHaveTextContent(/Christy: Excellent/);
    // Headings in order: 2, then 3s, then 4s.
    const levels = Array.from(section.querySelectorAll('h2,h3,h4')).map((h) => h.tagName);
    expect(levels[0]).toBe('H2');
    expect(levels).toContain('H3');
    expect(levels).toContain('H4');
    // Questions asked, in plain words.
    const questions = within(body).getByRole('heading', { name: 'Questions asked' }).parentElement as HTMLElement;
    expect(within(questions).getByText('Okay with night shifts?')).toBeInTheDocument();
    expect(within(questions).getByText('Meets')).toBeInTheDocument();
    expect(within(questions).getByText('Not asked')).toBeInTheDocument();
    // Quotes are text, with the turn number.
    expect(within(body).getByText('T12:')).toBeInTheDocument();
    expect(within(body).getByText('I can start in a month')).toBeInTheDocument();
    expect(within(body).queryAllByRole('button')).toHaveLength(0);
  });

  it('shows the confidence, not a verdict, when the API sent none', async () => {
    mockApi.getCandidateHikuReview.mockResolvedValue(review({ verdict_shown: false, verdict: undefined, agreement: undefined, scorer_recommendation: undefined }));
    renderPanel();
    const heading = await screen.findByRole('heading', { level: 2, name: "Hiku’s review" });
    const section = heading.closest('section') as HTMLElement;
    expect(within(section).getByText('Confidence: Medium')).toBeInTheDocument();
    expect(section.textContent).not.toMatch(/Borderline|Select|Reject|Christy: no recommendation|more negative|Not yet measured/);
    expect(section.querySelector('[data-hiku-verdict]')).toBeNull();
  });

  it('shows "May be out of date" only when stale', async () => {
    mockApi.getCandidateHikuReview.mockResolvedValue(review({ stale: true }));
    const first = renderPanel();
    expect(await screen.findByText('May be out of date')).toBeInTheDocument();
    first.unmount();
    client.clear();
    mockApi.getCandidateHikuReview.mockResolvedValue(review({ stale: false }));
    renderPanel();
    await screen.findByRole('heading', { level: 2, name: "Hiku’s review" });
    expect(screen.queryByText('May be out of date')).toBeNull();
  });

  it('renders the candidate’s words as text, never as HTML', async () => {
    mockApi.getCandidateHikuReview.mockResolvedValue(review({
      summary: 'Said <b>hello</b> and **bold**',
      metrics: [{ key: 'communication', name: 'Communication', level: 2, scorer_level: null, finding: '<i>finding</i>', evidence: [{ turn: 3, quote: 'I am <b>ready</b> to join' }] }],
    }));
    const { container } = renderPanel();
    await screen.findByRole('heading', { level: 2, name: "Hiku’s review" });
    expect(screen.getByText('I am <b>ready</b> to join')).toBeInTheDocument();
    expect(screen.getByText('Said <b>hello</b> and **bold**')).toBeInTheDocument();
    expect(screen.getByText('<i>finding</i>')).toBeInTheDocument();
    expect(container.querySelector('b, i, strong')).toBeNull();
    expect(screen.getByText(/Christy: not scored/)).toBeInTheDocument();
  });

  it('isolates and wraps the candidate\u2019s words', async () => {
    const long = 'x'.repeat(300);
    mockApi.getCandidateHikuReview.mockResolvedValue(review({
      summary: long,
      metrics: [{ key: 'communication', name: long, level: 2, scorer_level: 3, finding: long, evidence: [{ turn: 3, quote: `\u202Eevil ${long}` }] }],
      criteria: [{ key: 'c', label: long, result: 'unclear', finding: long, evidence: [], confidence: 'low' }],
    }));
    const { container } = renderPanel();
    await screen.findByRole('heading', { level: 2, name: "Hiku\u2019s review" });
    // Every element holding the candidate's words is its own isolated, wrapping box.
    const holders = Array.from(container.querySelectorAll('[dir="auto"]'));
    expect(holders.length).toBeGreaterThanOrEqual(6);
    for (const el of holders) {
      const wraps = el.matches('.break-words') || el.closest('.break-words') !== null;
      expect(wraps).toBe(true);
    }
    // The quote's words sit in their own isolate, outside the quote marks and the turn label.
    const quote = Array.from(container.querySelectorAll('[data-hiku-quotes] [dir="auto"]'))[0] as HTMLElement;
    expect(quote.textContent?.startsWith('\u202Eevil')).toBe(true);
    expect(quote.parentElement?.textContent?.startsWith('T3: \u201C')).toBe(true);
  });
});
