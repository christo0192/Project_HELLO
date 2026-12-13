/**
 * ScreeningKpis — the rules that make this block safe in front of an HR head
 * who cannot audit the SQL behind it.
 *
 * These assert on MEANING, not markup. Three independent reviews found that an
 * earlier version of this suite named behaviours it did not pin — the rate
 * arithmetic, the role filter, the charts and the never-computed state were all
 * unasserted, and one fixture collision (`disqualified: 3` next to an expected
 * `'3'`) let a wrong "Needs review" through green. Every fixture below uses
 * DISTINCT values so a card cannot pass by borrowing its neighbour's number.
 */

import { optionsOf, pickOption } from '../design/__tests__/helpers';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { defaultScheduler, notifyManager } from '@tanstack/react-query';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ScreeningKpis } from './ScreeningKpis';
import { buildRateSeries } from './rates';
import {
  stubMatchMedia,
  stubResizeObserver,
  stubCanvasContext,
  allowEchartsInitWarnings,
} from '../design/__tests__/helpers';

// The class must be hoisted WITH the spies: `vi.mock` is lifted above every
// top-level declaration, so a plain `class` here is still in its temporal dead
// zone when the factory runs.
const { getScreeningFunnel, listRoles, listAshbyMappings, listCandidateAshbyJobs, FakeApiError } = vi.hoisted(() => ({
  getScreeningFunnel: vi.fn(),
  listRoles: vi.fn(),
  listAshbyMappings: vi.fn(),
  listCandidateAshbyJobs: vi.fn(),
  FakeApiError: class extends Error {
    status: number;
    constructor(m: string, s: number) {
      super(m);
      this.status = s;
    }
  },
}));

vi.mock('../../api', () => ({
  api: {
    getScreeningFunnel: (...args: any[]) => getScreeningFunnel(...args),
    listRoles: (...args: any[]) => listRoles(...args),
    // Not used by the panel any more (the role filter reads
    // `has_ashby_mapping` off the roles); a spy so tests can prove it.
    listAshbyMappings: (...args: any[]) => listAshbyMappings(...args),
    // The Ashby jobs the dropdown lists (the Candidates page's read).
    listCandidateAshbyJobs: (...args: any[]) => listCandidateAshbyJobs(...args),
  },
  ApiError: FakeApiError,
}));

function totalsOf(overrides: Record<string, number> = {}) {
  return {
    entered_parse: 0, parsed_ok: 0, needs_review: 0, parse_failed: 0,
    dialed: 0, connected: 0, consent_passed: 0, consent_dropped: 0, answered_ge1: 0,
    scored: 0, qualified: 0, on_hold: 0, disqualified: 0, human_review: 0,
    reached_reference_check: 0, attempts_total: 0, connects_total: 0,
    total_call_seconds: 0, hr_qualified: 0, hr_disqualified: 0, hr_awaiting: 0,
    hr_unknown: 0, candidates_total: 0,
    ...overrides,
  };
}

function funnel(
  overrides: Record<string, number> = {},
  opts: { series?: any[]; refreshedAt?: string | null; meta?: any } = {},
) {
  const totals = totalsOf(overrides);
  return {
    range: { from: '2026-08-18', to: '2026-09-16' },
    totals,
    conversions: {
      parse_to_dial: null, dial_to_connect: null, connect_to_consent: null,
      consent_to_answered: null, answered_to_scored: null, scored_to_qualified: null,
      qualified_to_reference_check: null,
      hr_advance_rate:
        totals.hr_qualified + totals.hr_disqualified > 0
          ? totals.hr_qualified / (totals.hr_qualified + totals.hr_disqualified)
          : null,
    },
    series: opts.series ?? [],
    refreshed_at: opts.refreshedAt === undefined ? '2026-09-16T06:00:00Z' : opts.refreshedAt,
    // The panel reads these instead of inferring state from the numbers.
    // Default is a healthy, fully-configured tenant so a test that cares about
    // a degraded state has to say so explicitly.
    meta: {
      hr_tracking_configured: true,
      schema_current: true,
      rollup_refreshed_at: '2026-09-16T06:00:00Z',
      rollup_freshness_known: true,
      refresh_window_days: 30,
      ...(opts.meta ?? {}),
    },
  };
}

/**
 * Text of the ONE FIGURE with this label: its label, number and context line,
 * and nothing of its neighbours. The explanation list reuses the same
 * wording, so a bare text query matches twice.
 *
 * The figures are cells of a description list (`dl > div`: term = label,
 * definition = number). Scoping to the cell matters: the scoreboard row holds
 * three or four figures, and a helper that returned the whole row would let
 * `toContain('4')` pass on a neighbour's number.
 */
async function cardText(label: string): Promise<string> {
  await screen.findAllByText(label);
  const node = screen.getAllByText(label).find((n) => !n.closest('details'));
  if (!node) throw new Error(`no figure labelled "${label}"`);
  const cell = node.closest('dl > div');
  if (!cell) throw new Error(`"${label}" is not inside a figure cell`);
  return cell.textContent ?? '';
}

function renderKpis() {
  return render(
      <ScreeningKpis />,  );
}

/**
 * M045 S14: the page reads through the data cache, which tells its watchers on a timer by default; here
 * on a microtask, when the page's own promise used to land, so every assertion below waits exactly as it
 * did before the cache.
 */
beforeAll(() => notifyManager.setScheduler((callback) => queueMicrotask(callback)));
afterAll(() => notifyManager.setScheduler(defaultScheduler));

describe('ScreeningKpis', () => {
  beforeEach(() => {
    stubResizeObserver();
    stubCanvasContext();
    stubMatchMedia(true, '(prefers-reduced-motion: reduce)');
    allowEchartsInitWarnings();
    vi.clearAllMocks();
    listRoles.mockResolvedValue([]);
    getScreeningFunnel.mockResolvedValue(funnel());
    // Default: an API older than the jobs route (404), so the suites below
    // that predate the job filter run against the ROLE dropdown, the fallback
    // they pin. The job filter has its own describe block.
    listCandidateAshbyJobs.mockRejectedValue(new FakeApiError('Not found', 404));
  });

  // ── Colour that carries meaning ────────────────────────────────────────

  describe('colour that carries meaning', () => {
    const DISTINCT = {
      candidates_total: 900, dialed: 800, connected: 700, attempts_total: 600, connects_total: 500,
      answered_ge1: 400, scored: 300, qualified: 110, disqualified: 120, on_hold: 30, human_review: 40,
      hr_qualified: 13, hr_disqualified: 7,
    };
    /** The figure and the label's dot in the cell with this label. */
    const cell = async (label: string) => {
      await screen.findAllByText(label);
      const node = screen.getAllByText(label).find((n) => !n.closest('details'))!;
      const figure = node.closest('dl > div')!;
      return { figure: figure.querySelector('dd')!, dot: figure.querySelector('dt [aria-hidden="true"]') };
    };

    it.each([
      ['Candidates', 'text-ink'],
      ['Dialled', 'text-moving-text'],
      ['Reached', 'text-moving-text'],
      ['Connect rate', 'text-moving-text'],
      ['Call attempts', 'text-ink'],
      ['Connects', 'text-ink'],
      ['Answered questions', 'text-success-text'],
      ['Reached, no answers', 'text-warning-text'],
      ['Never reached', 'text-warning-text'],
      ['Bot qualified', 'text-success-text'],
      ['Bot disqualified', 'text-closed-text'],
      ['Needs review', 'text-warning-text'],
      // The same words as Pipeline by stage and Recent candidates on this page.
      ['Advanced', 'text-success-text'],
      ['Not advanced', 'text-closed-text'],
      ['Advance rate', 'text-ink'],
    ])('prints %s in %s', async (label, shade) => {
      getScreeningFunnel.mockResolvedValue(funnel(DISTINCT));
      renderKpis();
      await waitFor(async () => expect((await cell('Dialled')).figure).toHaveTextContent('800'));
      expect((await cell(label)).figure).toHaveClass(shade);
    });

    it('dots the three verdict counts by their family, and no other figure', async () => {
      getScreeningFunnel.mockResolvedValue(funnel(DISTINCT));
      renderKpis();
      await waitFor(async () => expect((await cell('Dialled')).figure).toHaveTextContent('800'));
      expect((await cell('Bot qualified')).dot).toHaveClass('bg-success');
      expect((await cell('Bot disqualified')).dot).toHaveClass('bg-closed');
      expect((await cell('Needs review')).dot).toHaveClass('bg-warning');
      expect((await cell('Dialled')).dot).toBeNull();
      expect((await cell('Answered questions')).dot).toBeNull();
      expect((await cell('Advanced')).dot).toBeNull();
    });

    it.each([
      'Dialled',
      'Reached',
      'Connect rate',
      'Answered questions',
      'Reached, no answers',
      'Never reached',
      'Bot qualified',
      'Bot disqualified',
      'Needs review',
      'Advanced',
      'Not advanced',
    ])('prints %s in ink at zero: a bucket with nobody in it says nothing', async (label) => {
      getScreeningFunnel.mockResolvedValue(funnel({ candidates_total: 3 }));
      renderKpis();
      await waitFor(async () => expect((await cell('Candidates')).figure).toHaveTextContent('3'));
      expect((await cell(label)).figure).toHaveClass('text-ink');
    });

    it('prints a real 0% connect rate in ink, beside the dials it measured', async () => {
      getScreeningFunnel.mockResolvedValue(funnel({ dialed: 9, connected: 0 }));
      renderKpis();
      await waitFor(async () => expect((await cell('Connect rate')).figure).toHaveTextContent('0%'));
      expect((await cell('Connect rate')).figure).toHaveClass('text-ink');
      expect((await cell('Dialled')).figure).toHaveClass('text-moving-text');
    });

    it('keeps a verdict count on its dot at zero, since the dot names the category', async () => {
      getScreeningFunnel.mockResolvedValue(funnel({ candidates_total: 3 }));
      renderKpis();
      await waitFor(async () => expect((await cell('Candidates')).figure).toHaveTextContent('3'));
      expect((await cell('Needs review')).dot).toHaveClass('bg-warning');
    });
  });

  // ── The HR band: the numbers most likely to be read as judgement ──────

  it('never counts an untouched candidate as a rejection', async () => {
    // 2 advanced, 1 not advanced, 7 not looked at yet. The 7 must not inflate
    // "Not advanced", or the rejection rate rises when screening speeds UP.
    // Distinct values throughout: with `hr_disqualified: 1` next to
    // `scored: 10`, `toContain('1')` matched the 1 in "10", so a card rendering
    // ANY wrong value containing the digit 1 passed.
    getScreeningFunnel.mockResolvedValue(
      funnel({ scored: 26, hr_qualified: 2, hr_disqualified: 4, hr_awaiting: 7 }),
    );
    renderKpis();

    const card = await cardText('Not advanced');
    expect(card).toContain('4');
    expect(card).not.toContain('11');   // 4 + 7, the folded-in version
    expect(
      await screen.findByText(/7 screened candidates are still waiting/i),
    ).toBeInTheDocument();
  });

  it('hides the HR band when Ashby stage tracking is not configured', async () => {
    // THE shape that defeated the previous guard: `reference_check_stage_id`
    // is NULL (how 0090 ships it), so no HR DECISION is reachable — but
    // candidates still sit in the screening stage, so `hr_awaiting > 0`.
    // Inferring "configured" from "some state is non-zero" rendered
    // "Advanced 0 / Not advanced 0" as measured fact. The API now says so.
    getScreeningFunnel.mockResolvedValue(
      funnel(
        { scored: 9, hr_awaiting: 9 },
        { meta: { hr_tracking_configured: false } },
      ),
    );
    renderKpis();

    expect(await screen.findByText(/Not tracked yet/i)).toBeInTheDocument();
    // The cause must be the one an operator can act on — stage data not being
    // kept up to date — not a database or server version.
    expect(screen.queryAllByText(/older database version/i)).toHaveLength(0);
    // The definitions list still documents the card; what must be absent is
    // the CARD itself showing a fabricated 0%.
    const cards = screen.queryAllByText('Advance rate').filter((n) => !n.closest('details'));
    expect(cards).toHaveLength(0);
  });

  it('hides candidate totals and the HR band when the server predates the migration', async () => {
    // The 42703 fallback zero-fills 0098's columns. Rendering those zeros
    // would put "Total candidates 0" beside "Candidates dialled 80" — a funnel
    // narrower at the top than the middle — under a fresh timestamp.
    getScreeningFunnel.mockResolvedValue(
      funnel({ dialed: 80, connected: 20 }, { meta: { schema_current: false } }),
    );
    renderKpis();

    expect(await screen.findByText(/older database version/i)).toBeInTheDocument();
    const totals = screen.queryAllByText('Candidates').filter((n) => !n.closest('details'));
    expect(totals).toHaveLength(0);
    const rates = screen.queryAllByText('Advance rate').filter((n) => !n.closest('details'));
    expect(rates).toHaveLength(0);
  });

  it('does not call an EMPTY window "never calculated"', async () => {
    // A quiet week returns no rows, so the window has no timestamp — but the
    // roll-up ran an hour ago. Inferring freshness from the returned slice
    // announced that a working system had never computed anything.
    getScreeningFunnel.mockResolvedValue(
      funnel({}, { refreshedAt: null, meta: { rollup_refreshed_at: '2026-09-16T06:00:00Z' } }),
    );
    renderKpis();
    await screen.findAllByText('Candidates');
    expect(screen.queryAllByText(/have not been calculated yet/i)).toHaveLength(0);
  });

  it('computes the advance rate over decided candidates only', async () => {
    // 2 advanced, 1 not = 67%. NOT 2/23 — an untouched backlog and untrackable
    // candidates must not drag it down.
    getScreeningFunnel.mockResolvedValue(
      funnel({ hr_qualified: 2, hr_disqualified: 1, hr_awaiting: 20, hr_unknown: 5 }),
    );
    renderKpis();
    expect(await cardText('Advance rate')).toContain('67%');
  });

  it('does not call the advance rate "agreement"', async () => {
    // It never compares the team's decision to the bot's recommendation, so a
    // team that overrode every bot rejection would score 100%.
    getScreeningFunnel.mockResolvedValue(funnel({ hr_qualified: 1, hr_disqualified: 1 }));
    renderKpis();
    await screen.findAllByText('Advance rate');
    expect(screen.queryByText(/Team agreement/i)).toBeNull();
  });

  // ── Rates ─────────────────────────────────────────────────────────────

  it('shows a rate with no denominator as unknown, not as zero', async () => {
    getScreeningFunnel.mockResolvedValue(funnel({ candidates_total: 5, dialed: 0, connected: 0 }));
    renderKpis();
    const card = await cardText('Connect rate');
    expect(card).toContain('—');
    expect(card).not.toContain('0%');
  });

  it('computes the connect rate the right way up', async () => {
    // Pins the ARITHMETIC, not just the zero-denominator branch: inverting the
    // ratio would give 400%, dropping the ×100 would give 0%.
    getScreeningFunnel.mockResolvedValue(funnel({ dialed: 80, connected: 20 }));
    renderKpis();
    expect(await cardText('Connect rate')).toContain('25%');
  });

  it('puts the rate next to its own numerator and denominator', async () => {
    // A reader must be able to reproduce the percentage from adjacent cards.
    // Attempt-level counts live in their own band for exactly this reason.
    getScreeningFunnel.mockResolvedValue(
      funnel({ dialed: 80, connected: 20, attempts_total: 250, connects_total: 60 }),
    );
    renderKpis();
    expect(await cardText('Dialled')).toContain('80');
    expect(await cardText('Reached')).toContain('20');
    expect(await cardText('Call attempts')).toContain('250');
  });

  // ── Derived counts ────────────────────────────────────────────────────

  it('separates connected-but-silent from never-connected', async () => {
    getScreeningFunnel.mockResolvedValue(
      funnel({ dialed: 31, connected: 17, answered_ge1: 12 }),
    );
    renderKpis();
    expect(await cardText('Reached, no answers')).toContain('5');  // 17 − 12
    expect(await cardText('Never reached')).toContain('14');       // 31 − 17
  });

  it('surfaces hold and no-recommendation as one reviewable bucket', async () => {
    // Distinct values throughout so this cannot pass by matching a neighbour.
    getScreeningFunnel.mockResolvedValue(
      funnel({ scored: 30, qualified: 11, disqualified: 12, on_hold: 4, human_review: 3 }),
    );
    renderKpis();
    expect(await cardText('Needs review')).toContain('7'); // 4 + 3
    expect(await cardText('Needs review')).toContain('Borderline or no verdict');
  });

  // ── States that must not look like data ───────────────────────────────

  it('says so when the roll-up has genuinely never run', async () => {
    getScreeningFunnel.mockResolvedValue(
      funnel({}, { refreshedAt: null, meta: { rollup_refreshed_at: null } }),
    );
    renderKpis();
    // Stated up top, not only inside the collapsed explanation block — a reader
    // must not have to expand anything to learn the numbers are not real yet.
    const banners = (await screen.findAllByText(/have not been calculated yet/i))
      .filter((n) => !n.closest('details'));
    expect(banners).toHaveLength(1);
  });

  it('shows freshness OUTSIDE the collapsed explanation block', async () => {
    // jsdom renders <details> children regardless of open state, so a bare
    // text query passes even if the line is buried inside it — where a reader
    // would never see it.
    getScreeningFunnel.mockResolvedValue(funnel({ candidates_total: 4 }));
    renderKpis();
    const line = await screen.findByText(/last recalculated/i);
    expect(line.closest('details')).toBeNull();
  });

  it('warns that older days stop being recalculated on a long range', async () => {
    // HR disposition changes weeks after intake, but the roll-up only
    // recomputes a trailing window, so a 90-day view shows frozen HR counts
    // for its older portion.
    getScreeningFunnel.mockResolvedValue(
      funnel({ candidates_total: 4 }, { meta: { refresh_window_days: 30 } }),
    );
    renderKpis();
    await screen.findAllByText('Candidates');
    fireEvent.click(screen.getByRole('button', { name: '90 days' }));
    expect(await screen.findByText(/no longer recalculated/i)).toBeInTheDocument();
  });

  it('renders nothing at all for a role that cannot read screening metrics', async () => {
    // A viewer gets 403. A red panel with an unusable "Try again" would make
    // the whole dashboard look broken.
    getScreeningFunnel.mockRejectedValue(new FakeApiError('Insufficient permissions', 403));
    const { container } = renderKpis();
    await waitFor(() => expect(container.querySelector('section')).toBeNull());
    expect(screen.queryByText(/unavailable/i)).toBeNull();
  });

  it('survives a payload that predates the new fields', async () => {
    // Web and API deploy independently; an older API omits `meta` and the
    // hr_*/candidates_total totals entirely. Reading `.toLocaleString()` off
    // undefined would throw during render and take the whole dashboard page
    // down with it — and with no `meta` to read, every derived fact has to fall
    // back to "unknown", never to a confident zero.
    const legacy = funnel({ dialed: 5, connected: 3 });
    delete (legacy as Record<string, unknown>).meta;
    delete (legacy.totals as Record<string, unknown>).hr_awaiting;
    delete (legacy.totals as Record<string, unknown>).hr_unknown;
    delete (legacy.totals as Record<string, unknown>).candidates_total;
    getScreeningFunnel.mockResolvedValue(legacy);
    renderKpis();

    expect(await cardText('Dialled')).toContain('5');

    // FAIL CLOSED on every derived fact. `schemaCurrent` used to be
    // `meta?.schema_current !== false`, which reads `undefined` as "the columns
    // are present" — so the single deploy window this flag exists to survive
    // was the one window in which it asserted the opposite, rendering
    // "Total candidates 0" beside "Candidates dialled 5".
    const totals = screen.queryAllByText('Candidates').filter((n) => !n.closest('details'));
    expect(totals).toHaveLength(0);

    const rates = screen.queryAllByText('Advance rate').filter((n) => !n.closest('details'));
    expect(rates).toHaveLength(0);

    // And it must name the RIGHT cause. Telling the reader to go link a stage
    // in Ashby sends them to fix a correctly-configured job; the actual problem
    // is that the page is ahead of the server.
    // TWO places say it: the panel-level notice explaining the missing totals,
    // and the Team-decision band explaining its own absence. Both are needed —
    // a reader who scrolls to the band should not have to find the banner.
    expect(await screen.findAllByText(/newer than the server/i)).toHaveLength(2);
    // …and not the "go wire up Ashby" message, which would send someone to fix
    // a correctly-configured job. Filtered past the definitions list, which
    // legitimately still documents the card.
    expect(
      screen.queryAllByText(/kept up to date here/i).filter((n) => !n.closest('details')),
    ).toHaveLength(0);

    // …and an absent `meta` is not evidence that nothing was ever computed.
    expect(screen.queryAllByText(/have not been calculated yet/i)).toHaveLength(0);
  });

  // ── Charts ────────────────────────────────────────────────────────────

  it('leaves a gap for a day with no denominator instead of plotting 0%', () => {
    // Asserted on the pure builder, NOT through a rendered chart: the chart's
    // sr-only data table may not exist under jsdom, which would silently turn
    // this into a no-op — the exact vacuity that let an earlier `?? 0` survive.
    const rows = [
      { cohort_day: '2026-09-14', dialed: 10, connected: 5 },
      { cohort_day: '2026-09-15', dialed: 0, connected: 0 },   // nobody dialled
      { cohort_day: '2026-09-16', dialed: 8, connected: 6 },
    ] as any[];

    const series = buildRateSeries(rows, (r) => r.connected, (r) => r.dialed);

    // The empty day is ABSENT, not present as 0.
    expect(series).toHaveLength(2);
    expect(series.map((p) => p.value)).toEqual([50, 75]);
    expect(series.some((p) => p.value === 0)).toBe(false);
  });

  it('keeps a genuine 0% — a real zero is not the same as an unknown', () => {
    // 10 dialled, nobody reached: that IS 0% and must be plotted.
    const rows = [{ cohort_day: '2026-09-14', dialed: 10, connected: 0 }] as any[];
    const series = buildRateSeries(rows, (r) => r.connected, (r) => r.dialed);
    expect(series).toEqual([{ label: expect.any(String), value: 0 }]);
  });

  // ── Controls ──────────────────────────────────────────────────────────

  it('requests a different window when the range changes', async () => {
    renderKpis();
    await waitFor(() => expect(getScreeningFunnel).toHaveBeenCalled());
    const first = getScreeningFunnel.mock.calls[0][0];
    expect(first.to).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '7 days' }));
    await waitFor(() => expect(getScreeningFunnel).toHaveBeenCalledTimes(2));
    const second = getScreeningFunnel.mock.calls[1][0];

    expect(second.from > first.from).toBe(true);
    expect(second.to).toBe(first.to);   // the window shortens from the start
  });

  it('passes the selected role through to the request', async () => {
    listRoles.mockResolvedValue([{ id: 'role-1', title: 'Sales Program Advisor', has_ashby_mapping: true }]);
    renderKpis();
    await waitFor(() => expect(getScreeningFunnel).toHaveBeenCalled());

    await screen.findByRole('button', { name: /^Filter by role/ });
    await pickOption(userEvent.setup(), /^Filter by role/, 'Sales Program Advisor');
    await waitFor(() => expect(getScreeningFunnel).toHaveBeenCalledTimes(2));
    expect(getScreeningFunnel.mock.calls[1][0].role_id).toBe('role-1');
  });

  // The SERVER flags each role `has_ashby_mapping`: true for any non-archived
  // mapping, live, paused or drift alike. The panel reads it off the roles.
  it('lists every role flagged MAPPED by role title, under "All roles"; never one flagged false', async () => {
    listRoles.mockResolvedValue([
      { id: 'r1', title: 'Sales Program Advisor', agent_name: 'Gopu', has_ashby_mapping: true }, // live
      { id: 'r2', title: 'Customer Support', agent_name: 'Meera', has_ashby_mapping: true }, // paused-only
      { id: 'r3', title: 'Data Analyst', has_ashby_mapping: true }, // drift
      { id: 'r4', title: 'Backend Engineer', has_ashby_mapping: true }, // two mappings, one option
      { id: 'r5', title: 'Unmapped Role', has_ashby_mapping: false },
    ]);
    renderKpis();
    await screen.findByRole('button', { name: /^Filter by role/ });
    const options = await optionsOf(userEvent.setup(), /^Filter by role/);
    // Sorted by label; the role TITLE, never the agent name. A role flagged
    // unmapped is not offered.
    expect(options).toEqual([
      'All roles',
      'Backend Engineer',
      'Customer Support',
      'Data Analyst',
      'Sales Program Advisor',
    ]);
    expect(screen.queryByText('All agents')).not.toBeInTheDocument();
    // Display only: the values are still the role ids the endpoint filters on.
    await waitFor(() => expect(getScreeningFunnel).toHaveBeenCalled());
    await pickOption(userEvent.setup(), /^Filter by role/, 'Backend Engineer');
    await waitFor(() => expect(getScreeningFunnel.mock.lastCall?.[0].role_id).toBe('r4'));
    // The flag comes with the roles: no mappings request of its own.
    expect(listAshbyMappings).not.toHaveBeenCalled();
  });

  it('tells same-titled mapped roles apart as "Title — Agent", then by number', async () => {
    // Production today: two roles titled "Sales Program Advisor". Two
    // identical options meaning different things is a picker nobody can use
    // correctly. An agent name says which role; a bare title can only be
    // numbered. A clash with a role that is NOT listed (unmapped) is no clash.
    listRoles.mockResolvedValue([
      { id: 'r1', title: 'Sales Program Advisor', agent_name: '  Gopu ', has_ashby_mapping: true },
      { id: 'r2', title: 'Sales Program Advisor', agent_name: 'Meera', has_ashby_mapping: true },
      { id: 'r3', title: 'Support', agent_name: null, has_ashby_mapping: true },
      { id: 'r4', title: 'Support', agent_name: '   ', has_ashby_mapping: true },
      { id: 'r5', title: 'Ops', agent_name: 'Nova', has_ashby_mapping: true },
      // r6 has no mapping at all.
      { id: 'r6', title: 'Ops', agent_name: 'Other', has_ashby_mapping: false },
    ]);
    renderKpis();
    await screen.findByRole('button', { name: /^Filter by role/ });
    expect(await optionsOf(userEvent.setup(), /^Filter by role/)).toEqual([
      'All roles',
      'Ops',
      'Sales Program Advisor — Gopu',
      'Sales Program Advisor — Meera',
      'Support',
      'Support · 2',
    ]);

    // Picking the SECOND duplicate filters on the second role, not the first.
    await waitFor(() => expect(getScreeningFunnel).toHaveBeenCalled());
    await pickOption(userEvent.setup(), /^Filter by role/, 'Support · 2');
    await waitFor(() => expect(getScreeningFunnel).toHaveBeenCalledTimes(2));
    expect(getScreeningFunnel.mock.calls[1][0].role_id).toBe('r4');
  });

  it('falls back to EVERY role when the roles carry no flag (an API older than it)', async () => {
    listRoles.mockResolvedValue([
      { id: 'r1', title: 'Sales Program Advisor' },
      { id: 'r2', title: 'Customer Support' },
    ]);
    renderKpis();
    await screen.findByRole('button', { name: /^Filter by role/ });
    expect(await optionsOf(userEvent.setup(), /^Filter by role/)).toEqual([
      'All roles',
      'Customer Support',
      'Sales Program Advisor',
    ]);
  });

  it('hides the role filter when no role is mapped (no lonely "All roles")', async () => {
    render(
      <ScreeningKpis
          roles={[
            { id: 'r1', title: 'Sales Program Advisor', has_ashby_mapping: false },
            { id: 'r2', title: 'Customer Support', has_ashby_mapping: false },
          ] as any[]}
        />,    );
    await waitFor(() => expect(getScreeningFunnel).toHaveBeenCalled());
    // The range control renders in the same row, so the row is there.
    await screen.findByRole('button', { name: '7 days' });
    expect(screen.queryByRole('button', { name: /^Filter by role/ })).not.toBeInTheDocument();
    expect(screen.queryByText('All roles')).not.toBeInTheDocument();
  });

  it('shows no role control until the roles load, then only the mapped ones', async () => {
    let release: (v: unknown) => void = () => {};
    listRoles.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    renderKpis();
    await screen.findByRole('button', { name: '7 days' });
    expect(screen.queryByRole('button', { name: /^Filter by role/ })).not.toBeInTheDocument();

    release([
      { id: 'r1', title: 'Sales Program Advisor', has_ashby_mapping: false },
      { id: 'r2', title: 'Customer Support', has_ashby_mapping: true },
    ]);
    await screen.findByRole('button', { name: /^Filter by role/ });
    expect(await optionsOf(userEvent.setup(), /^Filter by role/)).toEqual(['All roles', 'Customer Support']);
    expect(listAshbyMappings).not.toHaveBeenCalled();
  });

  it('drops a selection that is no longer offered back to "All roles"', async () => {
    const roles = [
      { id: 'r1', title: 'Sales Program Advisor', has_ashby_mapping: true },
      { id: 'r2', title: 'Customer Support', has_ashby_mapping: true },
    ] as any[];
    const view = render(
      <ScreeningKpis roles={roles} />,    );
    await screen.findByRole('button', { name: /^Filter by role/ });
    await pickOption(userEvent.setup(), /^Filter by role/, 'Sales Program Advisor');
    await waitFor(() =>
      expect(getScreeningFunnel.mock.calls.some((c) => c[0].role_id === 'r1')).toBe(true),
    );
    const before = getScreeningFunnel.mock.calls.length;

    // r1 loses its mapping (the caller's roles changed): the filter must not
    // keep filtering on a role it can no longer show.
    view.rerender(
      <ScreeningKpis roles={[{ ...roles[0], has_ashby_mapping: false }, roles[1]]} />,    );
    await screen.findByRole('button', { name: 'Filter by role All roles' });
    await waitFor(() => expect(getScreeningFunnel.mock.calls.length).toBeGreaterThan(before));
    expect(getScreeningFunnel.mock.calls.at(-1)![0].role_id).toBeUndefined();
  });

  // ── The Ashby job filter (owner request 2026-12-07) ────────────────────
  //
  // One role mapped to two Ashby jobs (the India / US case) cannot be told
  // apart by role, so the dropdown lists JOBS, by the Candidates page's read
  // and labels, and asks the summary for `job_id`. Every id and name here is
  // made up.
  describe('the Ashby job filter', () => {
    const ROLE_ADVISOR = 'role-advisor';
    const JOB_INDIA = 'aaaaaaaa-0000-4000-8000-000000000001';
    const JOB_US = 'aaaaaaaa-0000-4000-8000-000000000002';
    const JOB_UNNAMED = 'aaaaaaaa-0000-4000-8000-000000000003';
    const ROLES = [{ id: ROLE_ADVISOR, title: 'Advisor Example', has_ashby_mapping: true }];
    const JOBS = [
      { id: JOB_INDIA, name: 'Advisor - India', status: 'enabled', role_id: ROLE_ADVISOR },
      { id: JOB_US, name: 'Advisor - US', status: 'paused', role_id: ROLE_ADVISOR },
      { id: JOB_UNNAMED, name: null, status: 'drift', role_id: ROLE_ADVISOR },
    ];
    /** A summary that SAYS which job it was computed for. */
    const forJob = (job: string | null, overrides: Record<string, number> = {}) => ({
      ...funnel(overrides),
      filters: { role_id: null, job_id: job },
    });

    beforeEach(() => {
      listRoles.mockResolvedValue(ROLES);
      listCandidateAshbyJobs.mockResolvedValue({ jobs: JOBS });
      getScreeningFunnel.mockImplementation(async (params: { job_id?: string }) =>
        forJob(params.job_id ?? null, { candidates_total: params.job_id === JOB_US ? 41 : 900 }),
      );
    });

    it('lists every Ashby job, live and paused, by the Candidates page labels, under "All jobs"; no role control', async () => {
      renderKpis();
      await screen.findByRole('button', { name: /^Filter by Ashby job/ });
      expect(await optionsOf(userEvent.setup(), /^Filter by Ashby job/)).toEqual([
        'All jobs',
        'Advisor - India',
        'Advisor - US',
        // No saved name: the role title, as on the Candidates page.
        'Advisor Example',
      ]);
      expect(screen.queryByRole('button', { name: /^Filter by role/ })).not.toBeInTheDocument();
      expect(listCandidateAshbyJobs).toHaveBeenCalledTimes(1);
    });

    it('sends job_id (and no role_id) for the chosen job and shows that job’s figures', async () => {
      renderKpis();
      await screen.findByRole('button', { name: /^Filter by Ashby job/ });
      expect(await cardText('Candidates')).toContain('900');
      await pickOption(userEvent.setup(), /^Filter by Ashby job/, 'Advisor - US');
      await waitFor(() => expect(getScreeningFunnel.mock.lastCall?.[0].job_id).toBe(JOB_US));
      expect(getScreeningFunnel.mock.lastCall?.[0]).not.toHaveProperty('role_id');
      await waitFor(async () => expect(await cardText('Candidates')).toContain('41'));
      expect(screen.getByRole('button', { name: /^Filter by Ashby job/ })).toHaveAccessibleName(/Advisor - US/);
    });

    it('falls back to the ROLE dropdown when the jobs read fails', async () => {
      listCandidateAshbyJobs.mockRejectedValue(new FakeApiError('Not found', 404));
      renderKpis();
      await screen.findByRole('button', { name: /^Filter by role/ });
      expect(screen.queryByRole('button', { name: /^Filter by Ashby job/ })).not.toBeInTheDocument();
      await pickOption(userEvent.setup(), /^Filter by role/, 'Advisor Example');
      await waitFor(() => expect(getScreeningFunnel.mock.lastCall?.[0].role_id).toBe(ROLE_ADVISOR));
      expect(getScreeningFunnel.mock.calls.every((c) => c[0].job_id === undefined)).toBe(true);
    });

    it('keeps the ROLE dropdown when the jobs read lists no job (an interviewer who owns no mapping)', async () => {
      listCandidateAshbyJobs.mockResolvedValue({ jobs: [] });
      renderKpis();
      await screen.findByRole('button', { name: /^Filter by role/ });
      expect(screen.queryByRole('button', { name: /^Filter by Ashby job/ })).not.toBeInTheDocument();
    });

    it('shows neither control until the jobs read settles', async () => {
      let release: (v: unknown) => void = () => {};
      listCandidateAshbyJobs.mockReturnValue(new Promise((resolve) => { release = resolve; }));
      renderKpis();
      await screen.findByRole('button', { name: '7 days' });
      await waitFor(() => expect(listRoles).toHaveBeenCalled());
      expect(screen.queryByRole('button', { name: /^Filter by role/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Filter by Ashby job/ })).not.toBeInTheDocument();
      release({ jobs: JOBS });
      await screen.findByRole('button', { name: /^Filter by Ashby job/ });
    });

    it('never shows figures under a job’s name when the answer does not SAY it applied that job: back to the role dropdown, unfiltered', async () => {
      // An API older than the job filter (or one that ignored it) answers with
      // org-wide figures and no `filters`. Those must not appear as the job's.
      getScreeningFunnel.mockImplementation(async (params: { job_id?: string }) =>
        params.job_id ? funnel({ candidates_total: 777 }) : forJob(null, { candidates_total: 900 }),
      );
      renderKpis();
      await screen.findByRole('button', { name: /^Filter by Ashby job/ });
      expect(await cardText('Candidates')).toContain('900');
      await pickOption(userEvent.setup(), /^Filter by Ashby job/, 'Advisor - India');

      await screen.findByRole('button', { name: 'Filter by role All roles' });
      expect(screen.queryByRole('button', { name: /^Filter by Ashby job/ })).not.toBeInTheDocument();
      // Reloaded with no filter at all, and the job's answer was never painted.
      await waitFor(() => expect(getScreeningFunnel.mock.lastCall?.[0]).not.toHaveProperty('job_id'));
      expect(getScreeningFunnel.mock.lastCall?.[0]).not.toHaveProperty('role_id');
      expect(await cardText('Candidates')).toContain('900');
      expect(screen.queryByText('777')).not.toBeInTheDocument();
    });

    it('also falls back when the answer names ANOTHER job', async () => {
      getScreeningFunnel.mockImplementation(async (params: { job_id?: string }) =>
        params.job_id ? forJob(JOB_US, { candidates_total: 777 }) : forJob(null, { candidates_total: 900 }),
      );
      renderKpis();
      await screen.findByRole('button', { name: /^Filter by Ashby job/ });
      await pickOption(userEvent.setup(), /^Filter by Ashby job/, 'Advisor - India');
      await screen.findByRole('button', { name: 'Filter by role All roles' });
      expect(screen.queryByText('777')).not.toBeInTheDocument();
    });

    it('falls back to the role dropdown, not an error panel, when a job summary is refused (an API older than 0162 answers 400)', async () => {
      getScreeningFunnel.mockImplementation(async (params: { job_id?: string }) => {
        if (params.job_id) throw new FakeApiError('Query parameter validation failed', 400);
        return forJob(null, { candidates_total: 900 });
      });
      renderKpis();
      await screen.findByRole('button', { name: /^Filter by Ashby job/ });
      await pickOption(userEvent.setup(), /^Filter by Ashby job/, 'Advisor - US');
      await screen.findByRole('button', { name: 'Filter by role All roles' });
      expect(screen.queryByText(/Screening metrics unavailable/)).not.toBeInTheDocument();
      await waitFor(() => expect(getScreeningFunnel.mock.lastCall?.[0]).not.toHaveProperty('job_id'));
      expect(await cardText('Candidates')).toContain('900');
    });

    it('keeps the job selected and shows the usual error when a job summary fails for a PASSING reason (a 5xx is not an old API)', async () => {
      let failing = true;
      getScreeningFunnel.mockImplementation(async (params: { job_id?: string }) => {
        if (params.job_id && failing) throw new FakeApiError('Service unavailable', 503);
        return forJob(params.job_id ?? null, { candidates_total: params.job_id ? 41 : 900 });
      });
      renderKpis();
      await screen.findByRole('button', { name: /^Filter by Ashby job/ });
      await pickOption(userEvent.setup(), /^Filter by Ashby job/, 'Advisor - US');
      await screen.findByText(/Screening metrics unavailable/);
      // The job filter is still there, still on the job: nothing was taken away.
      expect(screen.getByRole('button', { name: /^Filter by Ashby job/ })).toHaveAccessibleName(/Advisor - US/);
      expect(screen.queryByRole('button', { name: /^Filter by role/ })).not.toBeInTheDocument();
      // No silent unfiltered reload behind the error.
      expect(getScreeningFunnel.mock.lastCall?.[0].job_id).toBe(JOB_US);
      // And Try again asks for the same job, which now answers.
      failing = false;
      await userEvent.setup().click(screen.getByRole('button', { name: /try again/i }));
      await waitFor(async () => expect(await cardText('Candidates')).toContain('41'));
      expect(getScreeningFunnel.mock.lastCall?.[0].job_id).toBe(JOB_US);
    });

    it('a slow answer for one job never paints under the job chosen after it', async () => {
      let releaseIndia!: () => void;
      const indiaHeld = new Promise<void>((resolve) => { releaseIndia = resolve; });
      getScreeningFunnel.mockImplementation(async (params: { job_id?: string }) => {
        if (params.job_id === JOB_INDIA) {
          await indiaHeld;
          return forJob(JOB_INDIA, { candidates_total: 555 });
        }
        return forJob(params.job_id ?? null, { candidates_total: params.job_id === JOB_US ? 41 : 900 });
      });
      renderKpis();
      await screen.findByRole('button', { name: /^Filter by Ashby job/ });
      await pickOption(userEvent.setup(), /^Filter by Ashby job/, 'Advisor - India');
      await waitFor(() => expect(getScreeningFunnel.mock.lastCall?.[0].job_id).toBe(JOB_INDIA));
      await pickOption(userEvent.setup(), /^Filter by Ashby job/, 'Advisor - US');
      await waitFor(async () => expect(await cardText('Candidates')).toContain('41'));
      // India's answer lands late: it is discarded, and it is not a refusal.
      releaseIndia();
      await new Promise((r) => setTimeout(r, 30));
      expect(await cardText('Candidates')).toContain('41');
      expect(screen.queryByText('555')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /^Filter by Ashby job/ })).toHaveAccessibleName(/Advisor - US/);
    });

    it('still renders nothing for a 403 on a job summary (a viewer), as on any other', async () => {
      getScreeningFunnel.mockImplementation(async (params: { job_id?: string }) => {
        if (params.job_id) throw new FakeApiError('Insufficient permissions', 403);
        return forJob(null, { candidates_total: 900 });
      });
      const view = renderKpis();
      await screen.findByRole('button', { name: /^Filter by Ashby job/ });
      await pickOption(userEvent.setup(), /^Filter by Ashby job/, 'Advisor - US');
      await waitFor(() => expect(view.container.querySelector('section')).toBeNull());
    });

    it('goes back to every job with "All jobs"', async () => {
      renderKpis();
      await screen.findByRole('button', { name: /^Filter by Ashby job/ });
      await pickOption(userEvent.setup(), /^Filter by Ashby job/, 'Advisor - US');
      await waitFor(() => expect(getScreeningFunnel.mock.lastCall?.[0].job_id).toBe(JOB_US));
      await pickOption(userEvent.setup(), /^Filter by Ashby job/, 'All jobs');
      await waitFor(() => expect(getScreeningFunnel.mock.lastCall?.[0]).not.toHaveProperty('job_id'));
      expect(getScreeningFunnel.mock.lastCall?.[0]).not.toHaveProperty('role_id');
    });
  });

  it('groups each band for assistive tech, not just visually', async () => {
    renderKpis();
    const groups = await screen.findAllByRole('group');
    const named = groups.map((g) => g.getAttribute('aria-labelledby')).filter(Boolean);
    expect(named.length).toBeGreaterThanOrEqual(3);
  });

  it('does not let a 403 poison a load that overtakes it', async () => {
    // `forbidden` is deliberately terminal for the mount — the range and role
    // controls are inside the suppressed subtree, so there is nothing to retry
    // with, and a 403 here is a fact about the viewer's role. What must NOT
    // happen is a 403 arriving late and blanking a panel that has already
    // rendered real figures: without `setForbidden(false)` per attempt the flag
    // is sticky, and the reverse order would take a working panel away.
    getScreeningFunnel.mockRejectedValueOnce(new FakeApiError('Insufficient permissions', 403));
    getScreeningFunnel.mockResolvedValue(funnel({ candidates_total: 6 }));

    // Second mount = the state the user lands in after a refresh.
    const first = renderKpis();
    await waitFor(() => expect(first.container.querySelector('section')).toBeNull());
    first.unmount();

    renderKpis();
    expect((await screen.findAllByText('Candidates')).length).toBeGreaterThan(0);
  });

  it('ignores a slow response that lands after a newer one', async () => {
    // Click 90 days, then 7 before it returns. Without the sequence guard the
    // 90-day payload repaints the panel while the control and the explanation
    // notes both still read "7 days" — 90 days of numbers under a 7-day label,
    // with nothing on screen indicating anything went wrong.
    let releaseSlow: (v: unknown) => void = () => {};
    const slow = new Promise((r) => { releaseSlow = r; });

    getScreeningFunnel.mockReset();
    getScreeningFunnel
      .mockImplementationOnce(() => slow.then(() => funnel({ candidates_total: 900 })))
      .mockResolvedValue(funnel({ candidates_total: 7 }));

    renderKpis();
    await waitFor(() => expect(getScreeningFunnel).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: '7 days' }));
    await waitFor(() => expect(getScreeningFunnel).toHaveBeenCalledTimes(2));
    expect(await cardText('Candidates')).toContain('7');

    // …now let the stale one land, and give its continuation real ticks to run
    // so "nothing happened" means the guard fired, not that the test finished
    // before the promise chain did.
    releaseSlow(null);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));

    const card = await cardText('Candidates');
    expect(card).toContain('7');
    expect(card).not.toContain('900');
  });

  it('requests exactly the number of days the control names', async () => {
    // `dayOffset(rangeDays - 1)` — an off-by-one here silently widens every
    // window by a day and nothing else would notice.
    renderKpis();
    await waitFor(() => expect(getScreeningFunnel).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: '7 days' }));
    await waitFor(() => expect(getScreeningFunnel).toHaveBeenCalledTimes(2));

    const { from, to } = getScreeningFunnel.mock.calls[1][0];
    const days = Math.round(
      (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000,
    ) + 1;
    expect(days).toBe(7);
  });

  it('never prints a negative count when the underlying figures disagree', async () => {
    // `answered_ge1` and `connected` are independent columns; a crashed job can
    // record answers on an attempt whose `answered_at` was never written.
    // `dialed: 11`, not 10: '0' is a substring of '10', so the old fixture let
    // a card rendering `dialed` pass the `toContain('0')` assertion.
    getScreeningFunnel.mockResolvedValue(
      funnel({ dialed: 11, connected: 3, answered_ge1: 5 }),
    );
    renderKpis();
    const card = await cardText('Reached, no answers');
    expect(card).not.toContain('-');
    expect(card).toContain('0');
    expect(card).not.toContain('11');
  });

  it('clamps the OTHER subtraction too', async () => {
    // `neverConnected = dialed - connected` is the same shape as the clamp
    // above and had no fixture at all, so deleting its `Math.max` survived the
    // whole suite. `connected > dialed` happens when a webhook lands for an
    // attempt whose dial row was never written.
    getScreeningFunnel.mockResolvedValue(funnel({ dialed: 3, connected: 8, answered_ge1: 8 }));
    renderKpis();
    const card = await cardText('Never reached');
    expect(card).not.toContain('-');
    expect(card).toContain('0');
  });

  it('says so when the two call counts contradict each other', async () => {
    // Clamping `connectedNoAnswer` to 0 hides the arithmetic but not the
    // contradiction: "Candidates reached 3" still sits above "Answered
    // questions 8". Silence there asks the reader to believe both.
    getScreeningFunnel.mockResolvedValue(funnel({ dialed: 11, connected: 3, answered_ge1: 8 }));
    renderKpis();
    expect(await screen.findByText(/cannot be split cleanly/i)).toBeInTheDocument();
  });

  it('does not cry contradiction on ordinary figures', async () => {
    getScreeningFunnel.mockResolvedValue(funnel({ dialed: 11, connected: 8, answered_ge1: 3 }));
    renderKpis();
    await cardText('Reached');
    expect(screen.queryAllByText(/cannot be split cleanly/i)).toHaveLength(0);
  });

  it('survives a payload whose series is missing entirely', async () => {
    // The `t` memo guards `totals`; nothing guarded `series`. `rows.map` on
    // undefined throws during RENDER, taking the whole DashboardPage down —
    // a worse outcome than the missing-fields case it sits beside.
    const legacy = funnel({ dialed: 5 });
    delete (legacy as Record<string, unknown>).series;
    getScreeningFunnel.mockResolvedValue(legacy);
    renderKpis();
    expect(await cardText('Dialled')).toContain('5');
  });

  it('does not warn when the range EQUALS the refresh window', async () => {
    // The boundary, and the only fixture that separates `>` from `>=`. The
    // default range is 30 and the default window is 30: `30 > 30` is false,
    // `30 >= 30` is true. A `>=` mutation fires this warning on the default
    // view for every user, forever — and a fixture of 90 (as this test first
    // used) is false under both, so it proved nothing.
    getScreeningFunnel.mockResolvedValue(
      funnel({ candidates_total: 4 }, { meta: { refresh_window_days: 30 } }),
    );
    renderKpis();
    await cardText('Candidates');
    expect(screen.queryAllByText(/no longer recalculated/i)).toHaveLength(0);
  });

  it('warns using the window the SERVER reports, not a hardcoded 30', async () => {
    getScreeningFunnel.mockResolvedValue(
      funnel({ candidates_total: 4 }, { meta: { refresh_window_days: 7 } }),
    );
    renderKpis();
    await cardText('Candidates');
    expect(await screen.findByText(/Days older than 7 are no longer recalculated/i))
      .toBeInTheDocument();
  });

  it('treats a failed freshness probe as unknown, not as "never calculated"', async () => {
    getScreeningFunnel.mockResolvedValue(
      funnel({ candidates_total: 4, dialed: 3 }, { meta: { rollup_freshness_known: false } }),
    );
    renderKpis();
    await cardText('Candidates');
    // The banner claims "everything below will read zero" — printed above
    // figures that are plainly not zero.
    expect(screen.queryAllByText(/have not been calculated yet/i)).toHaveLength(0);
    // "Figures last recalculated <date>" specifically — the new "we could not
    // check when these figures were last recalculated" line legitimately
    // contains the same phrase, so a loose matcher rejects the right answer.
    expect(screen.queryAllByText(/Figures last recalculated/i)).toHaveLength(0);
    // …and "unknown" must not render as SILENCE. A reader cannot tell a failed
    // check from a deliberate omission.
    expect(await screen.findByText(/could not check when these figures/i)).toBeInTheDocument();
  });

  it('still warns about frozen days when freshness is unknown', async () => {
    // The warning was nested inside the freshness paragraph, so a failed probe
    // silently took it along — yet how far back the roll-up reaches has nothing
    // to do with whether we could read when it last ran.
    getScreeningFunnel.mockResolvedValue(
      funnel({ candidates_total: 4 }, { meta: { rollup_freshness_known: false, refresh_window_days: 7 } }),
    );
    renderKpis();
    await cardText('Candidates');
    expect(await screen.findByText(/Days older than 7 are no longer recalculated/i))
      .toBeInTheDocument();
  });

  it('does not cry "never calculated" over figures that are plainly not zero', async () => {
    // The heartbeat is written by the refresh, which 0098's backfill does not
    // call — so a tenant whose roll-up has run for weeks has an empty heartbeat
    // from the moment the migration lands until the next 15-minute pass. The
    // banner would announce "everything below will read zero" above 4,812 dials.
    getScreeningFunnel.mockResolvedValue(
      funnel({ candidates_total: 4812, dialed: 4812 }, { meta: { rollup_refreshed_at: null } }),
    );
    renderKpis();
    await cardText('Candidates');
    expect(screen.queryAllByText(/have not been calculated yet/i)).toHaveLength(0);
  });

  it('DOES say so when the figures are all zero and the roll-up never ran', async () => {
    getScreeningFunnel.mockResolvedValue(funnel({}, { meta: { rollup_refreshed_at: null } }));
    renderKpis();
    const banners = (await screen.findAllByText(/have not been calculated yet/i))
      .filter((n) => !n.closest('details'));
    expect(banners).toHaveLength(1);
  });

  it('shows Total candidates while loading, not only after the response', async () => {
    // `schema_current === true` fails closed — correct — but on the FIRST paint
    // there is no `meta` at all, so the card disappeared until the response
    // landed: a 4th card popping into a 3-card row, and loading rendered
    // identically to a server too old to answer.
    let release: (v: unknown) => void = () => {};
    getScreeningFunnel.mockReset();
    getScreeningFunnel.mockImplementation(
      () => new Promise((r) => { release = r; }).then(() => funnel({ candidates_total: 9 })),
    );
    renderKpis();

    expect((await screen.findAllByText('Candidates')).filter((n) => !n.closest('details')))
      .toHaveLength(1);
    release(null);
    expect(await cardText('Candidates')).toContain('9');
  });

  it('suppresses a rate that exceeds its own denominator', async () => {
    // `connected > dialed` is reachable when a carrier webhook lands for an
    // attempt whose dial row was never written. "Connect rate 267%" beside
    // "Candidates dialled 3" is not a number anyone should interpret, and
    // clamping it to 100% would read as a real, perfect result.
    getScreeningFunnel.mockResolvedValue(funnel({ dialed: 3, connected: 8 }));
    renderKpis();
    const card = await cardText('Connect rate');
    expect(card).toContain('—');
    expect(card).not.toContain('267');
    expect(card).not.toContain('100%');
    // …and the contradiction is named, not just hidden.
    expect(await screen.findByText(/cannot be split cleanly/i)).toBeInTheDocument();
  });

  it('names every band group and resolves each label', async () => {
    // `>= 3` against 5 actual groups let two bands lose their labelling, and
    // an aria-labelledby pointing at a non-existent id passed too.
    const { container } = renderKpis();
    await cardText('Candidates');
    const groups = Array.from(container.querySelectorAll('[role="group"][aria-labelledby]'));
    expect(groups).toHaveLength(5);
    for (const g of groups) {
      const id = g.getAttribute('aria-labelledby')!;
      expect(document.getElementById(id), `dangling aria-labelledby: ${id}`).not.toBeNull();
    }
  });

  it('explains the metrics on the page, not in a wiki', async () => {
    renderKpis();
    expect(await screen.findByText(/How these numbers are calculated/i)).toBeInTheDocument();
    expect(
      screen.getByText(/rejection rate would climb every time screening got faster/i),
    ).toBeInTheDocument();
    // The two definitions most likely to be misread.
    expect(screen.getByText(/counts DIALS, not people/i)).toBeInTheDocument();
    expect(screen.getByText(/NOT a measure of agreement/i)).toBeInTheDocument();
  });

  // ── Presentation contracts (S05 redesign) ─────────────────────────────

  it('prints the rate formulas with a real division sign, never an escape sequence', async () => {
    // The advance-rate hint was a JSX ATTRIBUTE string, and JSX attribute
    // strings do not process escapes: the page printed the six characters of
    // a unicode escape where the division sign belonged, in front of an HR head.
    getScreeningFunnel.mockResolvedValue(funnel({ hr_qualified: 2, hr_disqualified: 1, dialed: 8, connected: 4 }));
    const { container } = renderKpis();
    const advance = await cardText('Advance rate');
    expect(advance).toContain('Advanced ÷ decided');
    expect(advance).not.toContain('\\u00f7');
    expect(await cardText('Connect rate')).toContain('Reached ÷ dialled');
    // Nowhere on the panel, including the definitions.
    expect(container.textContent).not.toMatch(/\\u[0-9a-f]{4}/i);
  });

  it('names every row in sentence case, never an uppercase eyebrow', async () => {
    const { container } = renderKpis();
    await cardText('Candidates');
    expect(container.querySelector('.uppercase')).toBeNull();
    const headings = Array.from(container.querySelectorAll('h3')).map((h) => h.textContent);
    expect(headings).toEqual(
      expect.arrayContaining(['Reach', 'Call volume', 'Conversation', 'Screening decision', 'Team decision']),
    );
  });

  it('labels chart days "d MMM", the one date format every chart on the page uses', () => {
    // The screening charts said "18 Aug" (locale-dependent, "Sept" in en-IN)
    // while the intake chart beside them said "09/03".
    const series = buildRateSeries(
      [{ cohort_day: '2026-09-03', dialed: 4, connected: 2 }] as any[],
      (r) => r.connected,
      (r) => r.dialed,
    );
    expect(series).toEqual([{ label: '3 Sep', value: 50 }]);
  });

  it('keeps each figure in its own cell of a description list', async () => {
    // One surface, figures divided by hairlines: a screen reader hears
    // "Reach, group", then term and definition pairs, not loose numbers.
    getScreeningFunnel.mockResolvedValue(funnel({ dialed: 31, connected: 17 }));
    const { container } = renderKpis();
    await cardText('Dialled');
    const reach = screen.getByRole('group', { name: 'Reach' });
    const terms = Array.from(reach.querySelectorAll('dt')).map((dt) => dt.textContent);
    expect(terms).toEqual(['Candidates', 'Dialled', 'Reached', 'Connect rate']);
    // No card per number any more.
    expect(container.querySelectorAll('[role="group"] .glass')).toHaveLength(0);
  });

  it('names the call buckets so they cannot be read as their opposites', async () => {
    // "No answers" sat one letter from the candidate page's call outcome
    // "No answer" (NOT picked up), and "Answered" reads as "picked up the
    // phone". Each bucket's context line says what it actually counts.
    getScreeningFunnel.mockResolvedValue(funnel({ dialed: 31, connected: 17, answered_ge1: 12 }));
    renderKpis();
    await cardText('Dialled');
    const terms = (name: string) =>
      Array.from(screen.getByRole('group', { name }).querySelectorAll('dt')).map((dt) => dt.textContent);
    expect(terms('Conversation')).toEqual(['Answered questions', 'Reached, no answers', 'Never reached']);
    expect(await cardText('Reached, no answers')).toContain('Picked up, gave no usable answer');
    expect(await cardText('Never reached')).toContain('Dialled, never picked up');
    // No figure is labelled with the bare call-outcome words.
    const labels = Array.from(document.querySelectorAll('[role="group"] dt')).map((dt) => dt.textContent);
    expect(labels).not.toContain('Answered');
    expect(labels).not.toContain('No answers');
  });

  it('marks the screening verdict as the bot’s, apart from the team’s decision', async () => {
    getScreeningFunnel.mockResolvedValue(funnel({ scored: 30, qualified: 11, disqualified: 12 }));
    renderKpis();
    await cardText('Dialled');
    const terms = Array.from(
      screen.getByRole('group', { name: 'Screening decision' }).querySelectorAll('dt'),
    ).map((dt) => dt.textContent);
    expect(terms).toEqual(['Bot qualified', 'Bot disqualified', 'Needs review']);
    expect(await cardText('Bot qualified')).toContain('11');
    expect(await cardText('Bot disqualified')).toContain('12');
  });

  it('words the bot’s verdict as Select and Borderline, in the figures and the glossary', async () => {
    getScreeningFunnel.mockResolvedValue(funnel({ scored: 30, qualified: 11, disqualified: 12 }));
    renderKpis();
    expect(await cardText('Bot qualified')).toContain('Recommended: Select');
    expect(screen.getByText('The automated scorecard recommended Select for this candidate.')).toBeInTheDocument();
    expect(screen.getByText(/^The scorecard marked the candidate Borderline, or could not/)).toBeInTheDocument();
  });

  it('says in plain words what "Reached" counts', async () => {
    getScreeningFunnel.mockResolvedValue(funnel({ dialed: 31, connected: 17 }));
    renderKpis();
    const card = await cardText('Reached');
    expect(card).toContain('Picked up, may be voicemail');
    expect(card).not.toMatch(/machines can count/i);
  });

  it('survives a payload with no conversions block', async () => {
    // The split-deploy window again: `conversions.hr_advance_rate` on an
    // absent block threw during render and took the whole dashboard down.
    const legacy = funnel({ dialed: 5, hr_qualified: 2, hr_disqualified: 1 }) as Record<string, unknown>;
    delete legacy.conversions;
    getScreeningFunnel.mockResolvedValue(legacy);
    renderKpis();
    expect(await cardText('Dialled')).toContain('5');
    expect(await cardText('Advance rate')).toContain('—');
  });

  it('says a failed read in plain words, never the raw code', async () => {
    getScreeningFunnel.mockRejectedValue(new FakeApiError('service_unavailable', 503));
    renderKpis();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Screening metrics unavailable/i);
    expect(alert).toHaveTextContent(/could not complete this/i);
    expect(alert).not.toHaveTextContent('service_unavailable');
  });

  it('degrades to a retryable error instead of a blank panel', async () => {
    getScreeningFunnel.mockRejectedValue(new FakeApiError('boom', 500));
    renderKpis();
    expect(await screen.findByText(/Screening metrics unavailable/i)).toBeInTheDocument();

    getScreeningFunnel.mockResolvedValue(funnel({ candidates_total: 3 }));
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect((await screen.findAllByText('Candidates')).length).toBeGreaterThan(0);
  });
});
