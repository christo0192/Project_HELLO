/**
 * RolePipelinePanel — the component, not just its arithmetic.
 *
 * This file exists because the component previously had NO coverage at all:
 * every page suite feeds `EMPTY_FUNNEL_TOTALS`, whose zeroed `candidates_total`
 * makes the panel's own "drop roles with no candidates" guard return `null`.
 * The fan-out, the staleness counter, the partial-failure path and the error
 * path were all unreachable by any test, so the one guard keeping the panel
 * out of those suites was the single thing that could never fail one.
 */

import { act, render, screen, waitFor, within, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockApi = { getScreeningFunnel: vi.fn(), getScreeningFunnelByRole: vi.fn() };
vi.mock('../../../api', () => ({
  api: {
    getScreeningFunnel: (...a: unknown[]) => mockApi.getScreeningFunnel(...a),
    getScreeningFunnelByRole: (...a: unknown[]) => mockApi.getScreeningFunnelByRole(...a),
  },
  ApiError: class extends Error {},
}));

import { RolePipelinePanel, resetRoleBreakdownSupportForTests } from '../RolePipelinePanel';
import { funnelTotals } from '../../../test/funnel';

const ROLE = (id: string, title: string, agent_name?: string | null) =>
  ({ id, title, agent_name, jd: '', required_skills: [], screening_template: [] }) as never;

const ROLES = [ROLE('r1', 'Sales'), ROLE('r2', 'Support')];

function totalsFor(role_id: string) {
  return role_id === 'r1'
    ? funnelTotals({ candidates_total: 10, dialed: 8, connected: 6, scored: 4 })
    : funnelTotals({ candidates_total: 4, dialed: 2, connected: 1, scored: 1 });
}

/** Settle the pooled fan-out. A bare `waitFor` on a NEGATIVE assertion is
 *  satisfied by its first synchronous check, before any microtask has run —
 *  which is how the staleness test used to pass with the counter deleted. */
async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

/** The panel ships collapsed; open it before asserting on any bar. */
async function expand() {
  fireEvent.click(await screen.findByRole('button', { name: /^Show \d+ role/ }));
}

describe('RolePipelinePanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRoleBreakdownSupportForTests();
    mockApi.getScreeningFunnel.mockImplementation(({ role_id }: { role_id: string }) =>
      Promise.resolve({ totals: totalsFor(role_id) }),
    );
    // The suites below predate the one-request breakdown (M045 S6) and pin the
    // per-role path, which is what an API without the breakdown gets: it
    // refuses the parameter. The breakdown has its own describe at the end.
    mockApi.getScreeningFunnelByRole.mockRejectedValue(new Error('400 unknown parameter'));
  });

  it('asks the funnel for EACH role, once, and never exceeds the pool', async () => {
    // The old version compared call COUNT only, which an unbounded fan-out
    // satisfies identically. Eight roles against a pool of six is the smallest
    // fixture where the bound is observable.
    const many = Array.from({ length: 8 }, (_, i) => ROLE(`p${i}`, `Role ${i}`));
    let inFlight = 0;
    let peak = 0;
    const release: Array<() => void> = [];
    mockApi.getScreeningFunnel.mockImplementation(() => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      return new Promise((res) => {
        release.push(() => {
          inFlight -= 1;
          res({ totals: funnelTotals({ candidates_total: 1 }) });
        });
      });
    });

    render(<RolePipelinePanel roles={many} />);
    await waitFor(() => expect(release.length).toBeGreaterThan(0));
    // Exactly six, not seven and not one: an unbounded map would peak at 8,
    // and a pool of 1 would peak at 1.
    expect(peak).toBe(6);
    while (release.length) release.shift()!();
    await settle();
    expect(mockApi.getScreeningFunnel).toHaveBeenCalledTimes(8);
  });

  it('draws ONE BAR PER ROLE, each summing to its own cohort', async () => {
    // `populated.slice(0, 1)` used to pass everything here: no test counted
    // bars, and every other test had at most one populated role.
    render(<RolePipelinePanel roles={ROLES} />);
    await expand();
    expect(document.querySelectorAll('[data-role-pipeline]')).toHaveLength(2);

    for (const [id, cohort] of [
      ['r1', 10],
      ['r2', 4],
    ] as const) {
      const bar = document.querySelector(`[data-role-pipeline="${id}"]`)!;
      const values = [...bar.querySelectorAll('[data-segment-value]')]
        .filter((el) => !el.getAttribute('data-segment-value')!.startsWith('__'))
        .map((el) => Number(el.textContent!.replace(/,/g, '')));
      expect(values.reduce((a, b) => a + b, 0)).toBe(cohort);
      expect(bar.querySelector('[data-segment-value="__remainder"]')).toBeNull();
      expect(bar.querySelector('[data-segment-value="__overflow"]')).toBeNull();
    }
    // ...and in the order the roles were given.
    expect(
      [...document.querySelectorAll('[data-role-pipeline]')].map((el) =>
        el.getAttribute('data-role-pipeline'),
      ),
    ).toEqual(['r1', 'r2']);
  });

  it('draws each bucket by what it means', async () => {
    render(<RolePipelinePanel roles={ROLES} />);
    await expand();
    const bar = document.querySelector('[data-role-pipeline="r1"]')!;
    const fills = Object.fromEntries(
      [...bar.querySelectorAll<HTMLElement>('[data-pipeline-segment]')].map((segment) => [
        segment.getAttribute('data-pipeline-segment'),
        segment.style.backgroundColor,
      ]),
    );
    expect(fills).toEqual({
      not_dialed: 'var(--moving-light)',
      // Rung and not reached: unfinished, and nobody on our side failed.
      no_answer: 'var(--unresolved)',
      connected: 'var(--moving)',
      scored: 'var(--ready-light)',
    });
  });

  it('PRINTS THE CUMULATIVE STAGE FIGURES under the bar', async () => {
    // Read off the <strong> nodes. `textContent.toContain('Screened')` was
    // satisfied by the LEGEND, so deleting a stage figure passed; and
    // `/of\s*10/` with no right boundary also matched "of 100".
    render(<RolePipelinePanel roles={ROLES} />);
    await expand();
    const sales = document.querySelector('[data-role-pipeline="r1"]')!;
    expect([...sales.querySelectorAll('strong')].map((e) => e.textContent)).toEqual([
      '8',
      '6',
      '4',
    ]);
    expect(sales.textContent).toMatch(/of\s*10\b/);
  });

  it('NAMES the roles it could not read instead of quietly omitting them', async () => {
    // A chart missing roles reads as "those roles have no pipeline".
    mockApi.getScreeningFunnel.mockImplementation(({ role_id }: { role_id: string }) =>
      role_id === 'r2'
        ? Promise.reject(new Error('boom'))
        : Promise.resolve({ totals: totalsFor(role_id) }),
    );
    render(<RolePipelinePanel roles={ROLES} />);
    await expand();
    expect(screen.queryByText('Support')).not.toBeInTheDocument();
    const notice = await screen.findByText(/1 role could not be read/);
    expect(notice).toHaveAttribute('data-failed-roles', '1');
    // Visibility is asserted by the sibling test below, which does NOT expand.
    // Asserting it here — after `expand()` — would pass with the notice back
    // inside the collapsed body, which is the defect it is meant to guard.
  });

  it('still reports a failure when every SURVIVING role has no candidates', async () => {
    // The notice sat after `if (populated.length === 0) return null`, so this
    // shape hid the whole panel — silence, which is the one thing the counter
    // exists to prevent.
    mockApi.getScreeningFunnel.mockImplementation(({ role_id }: { role_id: string }) =>
      role_id === 'r2'
        ? Promise.reject(new Error('boom'))
        : Promise.resolve({ totals: funnelTotals({ candidates_total: 0 }) }),
    );
    render(<RolePipelinePanel roles={ROLES} />);
    // VISIBLE, not merely present. `findByText` does not filter hidden
    // content, so this passed while the notice sat inside the collapsed body
    // — behind a toggle reading "Show 0 roles", which is the silence the
    // counter exists to break.
    expect(await screen.findByText(/1 role could not be read/)).toBeVisible();
    // ...and no toggle is offered when there is nothing to expand.
    expect(screen.queryByRole('button', { name: /^Show/ })).not.toBeInTheDocument();
  });

  it('SURVIVES a synchronous throw from the client', async () => {
    // `work` absorbs rejections, not sync throws — those escaped the pool,
    // rejected Promise.all, and left the panel blank for ever with an
    // unhandled rejection.
    mockApi.getScreeningFunnel.mockImplementation(() => {
      throw new TypeError('not a function');
    });
    render(<RolePipelinePanel roles={ROLES} />);
    expect(await screen.findByText(/Pipeline figures are unavailable/)).toBeInTheDocument();
  });

  it('reports an outage QUIETLY — status, not an assertive alert', async () => {
    // This panel is supplementary. An alert would interrupt a recruiter before
    // they reach the candidate list, about a chart they did not ask for.
    mockApi.getScreeningFunnel.mockRejectedValue(new Error('down'));
    render(<RolePipelinePanel roles={ROLES} />);
    const notice = await screen.findByText(/Pipeline figures are unavailable/);
    expect(notice.closest('[role="alert"]')).toBeNull();
    expect(notice.closest('[role="status"]')).not.toBeNull();
  });

  it('renders NOTHING once settled with no role having candidates', async () => {
    // Asserted AFTER a real settle. `waitFor` on an empty container is
    // satisfied by its first synchronous check, i.e. by the loading state, so
    // the old version never reached the guard it was named for.
    mockApi.getScreeningFunnel.mockResolvedValue({ totals: funnelTotals() });
    const { container } = render(<RolePipelinePanel roles={ROLES} />);
    await settle();
    expect(mockApi.getScreeningFunnel).toHaveBeenCalledTimes(2);
    expect(container).toBeEmptyDOMElement();
  });

  it('DOES render once settled when a role has candidates (the control)', async () => {
    // Proves the emptiness above is the guard, not just "nothing happened yet".
    const { container } = render(<RolePipelinePanel roles={ROLES} />);
    await settle();
    expect(container).not.toBeEmptyDOMElement();
  });

  it('charts ONLY the selected role when the page filter is set', async () => {
    render(<RolePipelinePanel roles={ROLES} roleId="r2" />);
    await expand();
    expect(screen.getByText('Support')).toBeInTheDocument();
    expect(screen.queryByText('Sales')).not.toBeInTheDocument();
    expect(mockApi.getScreeningFunnel).toHaveBeenCalledTimes(1);
    expect(mockApi.getScreeningFunnel).toHaveBeenCalledWith({ role_id: 'r2' });
  });

  it('IGNORES A STALE FAN-OUT that lands after the selection changed', async () => {
    // Deleting the generation counter used to pass this: the negative
    // assertion was already true when `waitFor` ran its first synchronous
    // check, before the released promise's microtask chain had run at all.
    // The `settle()` is what makes the stale write observable.
    let releaseSlow: (v: unknown) => void = () => {};
    mockApi.getScreeningFunnel.mockImplementation(({ role_id }: { role_id: string }) =>
      role_id === 'r1'
        ? new Promise((res) => {
            releaseSlow = res;
          })
        : Promise.resolve({ totals: totalsFor(role_id) }),
    );

    const { rerender } = render(<RolePipelinePanel roles={ROLES} roleId="r1" />);
    rerender(<RolePipelinePanel roles={ROLES} roleId="gone" />);
    releaseSlow({ totals: totalsFor('r1') });
    await settle();

    expect(screen.queryByText('Sales')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Show \d+ role/ })).not.toBeInTheDocument();
  });

  it('DOES paint when the fan-out is NOT stale (the control)', async () => {
    // Without this, a component that never paints at all would satisfy the
    // staleness test above.
    let release: (v: unknown) => void = () => {};
    mockApi.getScreeningFunnel.mockImplementation(
      () =>
        new Promise((res) => {
          release = res;
        }),
    );
    render(<RolePipelinePanel roles={[ROLES[0]]} roleId="r1" />);
    release({ totals: totalsFor('r1') });
    await settle();
    expect(screen.getByText('Sales')).toBeInTheDocument();
  });

  it('SHIPS COLLAPSED, and says how many roles are behind the toggle', async () => {
    // Expanded this panel is ~290px for one role and 1100px for six, which put
    // the candidate table below the fold.
    render(<RolePipelinePanel roles={ROLES} />);
    const toggle = await screen.findByRole('button', { name: 'Show 2 roles' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    // Queried by ROLE, and by visibility. The body stays MOUNTED behind
    // `hidden` so `aria-controls` always resolves (same as the upload panel),
    // and `queryByText` does not filter hidden content — only role queries do.
    expect(screen.queryByRole('heading', { name: 'Sales' })).not.toBeInTheDocument();
    expect(screen.getByText('Sales')).not.toBeVisible();

    fireEvent.click(toggle);
    expect(screen.getByRole('heading', { name: 'Sales' })).toBeVisible();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(toggle);
    expect(screen.queryByRole('heading', { name: 'Sales' })).not.toBeInTheDocument();
  });

  it('names each bar’s legend after its own role', async () => {
    render(<RolePipelinePanel roles={ROLES} />);
    await expand();
    const legend = screen.getByRole('list', { name: 'Pipeline for Sales' });
    // Selected is present but carries the caveat, never a figure.
    expect(within(legend).getByText('Not tracked yet')).toBeInTheDocument();
    expect(legend.querySelector('[data-segment-value="selected"]')).toBeNull();
  });

  it('leads each role with its AGENT name, the job in brackets — heading and legend alike', async () => {
    // Owner request: agent name primary, role name in brackets.
    mockApi.getScreeningFunnel.mockImplementation(() =>
      Promise.resolve({ totals: funnelTotals({ candidates_total: 3, dialed: 1 }) }),
    );
    render(
      <RolePipelinePanel
        roles={[
          ROLE('r1', 'Sales', '  Gopu  '),
          ROLE('r2', 'Support', null),
          ROLE('r3', 'Ops', '   '),
          ROLE('r4', 'Finance'),
        ]}
      />,
    );
    await expand();

    expect(screen.getByRole('heading', { level: 3, name: 'Gopu (Sales)' })).toBeVisible();
    expect(screen.getByRole('list', { name: 'Pipeline for Gopu (Sales)' })).toBeInTheDocument();
    // The bare title is no longer the heading when an agent exists.
    expect(screen.queryByRole('heading', { level: 3, name: 'Sales' })).not.toBeInTheDocument();

    // No agent name (null, blank, or absent) → the title alone, never "()".
    for (const title of ['Support', 'Ops', 'Finance']) {
      expect(screen.getByRole('heading', { level: 3, name: title })).toBeVisible();
      expect(screen.getByRole('list', { name: `Pipeline for ${title}` })).toBeInTheDocument();
    }
    expect(screen.queryByText(/\(\s*\)/)).not.toBeInTheDocument();
  });
});

describe('RolePipelinePanel — one request for every role (M045 S6)', () => {
  const byRole = (entries: Array<[string | null, ReturnType<typeof funnelTotals>]>) => ({
    totals: funnelTotals(),
    by_role: entries.map(([role_id, totals]) => ({ role_id, totals })),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resetRoleBreakdownSupportForTests();
    mockApi.getScreeningFunnel.mockImplementation(({ role_id }: { role_id: string }) =>
      Promise.resolve({ totals: totalsFor(role_id) }),
    );
  });

  it('asks ONCE for two or more roles and never per role', async () => {
    mockApi.getScreeningFunnelByRole.mockResolvedValue(
      byRole([['r1', totalsFor('r1')], ['r2', totalsFor('r2')], [null, funnelTotals({ candidates_total: 5 })]]),
    );
    const many = [...ROLES, ...Array.from({ length: 8 }, (_, i) => ROLE(`p${i}`, `Role ${i}`))];
    render(<RolePipelinePanel roles={many} />);
    await expand();
    expect(mockApi.getScreeningFunnelByRole).toHaveBeenCalledTimes(1);
    expect(mockApi.getScreeningFunnel).not.toHaveBeenCalled();
    // The same bars the per-role path drew, from the same totals; roles the
    // answer does not list (no rows in the window) and the no-role bucket are
    // not drawn.
    expect(
      [...document.querySelectorAll('[data-role-pipeline]')].map((el) => el.getAttribute('data-role-pipeline')),
    ).toEqual(['r1', 'r2']);
    const sales = document.querySelector('[data-role-pipeline="r1"]')!;
    expect([...sales.querySelectorAll('strong')].map((e) => e.textContent)).toEqual(['8', '6', '4']);
    expect(sales.textContent).toMatch(/of\s*10\b/);
  });

  it('falls back to one request per role when the breakdown is refused', async () => {
    mockApi.getScreeningFunnelByRole.mockRejectedValue(new Error('400 unknown parameter'));
    render(<RolePipelinePanel roles={ROLES} />);
    await expand();
    expect(mockApi.getScreeningFunnelByRole).toHaveBeenCalledTimes(1);
    expect(mockApi.getScreeningFunnel).toHaveBeenCalledTimes(2);
    expect(document.querySelectorAll('[data-role-pipeline]')).toHaveLength(2);
  });

  it('falls back when the answer carries no breakdown', async () => {
    mockApi.getScreeningFunnelByRole.mockResolvedValue({ totals: funnelTotals() });
    render(<RolePipelinePanel roles={ROLES} />);
    await expand();
    expect(mockApi.getScreeningFunnel).toHaveBeenCalledTimes(2);
    expect(document.querySelectorAll('[data-role-pipeline]')).toHaveLength(2);
  });

  it('falls back when the client has no breakdown method at all (a synchronous throw)', async () => {
    mockApi.getScreeningFunnelByRole.mockImplementation(() => {
      throw new TypeError('not a function');
    });
    render(<RolePipelinePanel roles={ROLES} />);
    await expand();
    expect(mockApi.getScreeningFunnel).toHaveBeenCalledTimes(2);
  });

  it('keeps the single request it always made for ONE charted role', async () => {
    mockApi.getScreeningFunnelByRole.mockResolvedValue(byRole([['r2', totalsFor('r2')]]));
    render(<RolePipelinePanel roles={ROLES} roleId="r2" />);
    await expand();
    expect(mockApi.getScreeningFunnelByRole).not.toHaveBeenCalled();
    expect(mockApi.getScreeningFunnel).toHaveBeenCalledTimes(1);
    expect(mockApi.getScreeningFunnel).toHaveBeenCalledWith({ role_id: 'r2' });
  });

  it('renders nothing when no listed role has candidates', async () => {
    mockApi.getScreeningFunnelByRole.mockResolvedValue(byRole([]));
    const { container } = render(<RolePipelinePanel roles={ROLES} />);
    await settle();
    expect(mockApi.getScreeningFunnel).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });

  it('after a 400 (an API without the breakdown) it never asks again this page session', async () => {
    mockApi.getScreeningFunnelByRole.mockRejectedValue(Object.assign(new Error('validation_error'), { status: 400 }));
    const first = render(<RolePipelinePanel roles={ROLES} />);
    await settle();
    first.unmount();
    render(<RolePipelinePanel roles={ROLES} />);
    await expand();
    expect(mockApi.getScreeningFunnelByRole).toHaveBeenCalledTimes(1);
    expect(mockApi.getScreeningFunnel).toHaveBeenCalledTimes(4); // two roles, two mounts, per-role path
  });

  it('a server error is not remembered: the next mount tries the breakdown again', async () => {
    mockApi.getScreeningFunnelByRole.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 503 }));
    mockApi.getScreeningFunnelByRole.mockResolvedValue(byRole([['r1', totalsFor('r1')], ['r2', totalsFor('r2')]]));
    const first = render(<RolePipelinePanel roles={ROLES} />);
    await settle();
    first.unmount();
    render(<RolePipelinePanel roles={ROLES} />);
    await expand();
    expect(mockApi.getScreeningFunnelByRole).toHaveBeenCalledTimes(2);
  });

  it('draws the same bars from the breakdown as from the per-role path', async () => {
    const barsOf = () =>
      [...document.querySelectorAll('[data-role-pipeline]')].map((el) => ({
        role: el.getAttribute('data-role-pipeline'),
        values: [...el.querySelectorAll('[data-segment-value]')].map((v) => v.textContent),
        reached: [...el.querySelectorAll('strong')].map((v) => v.textContent),
      }));
    mockApi.getScreeningFunnelByRole.mockResolvedValue(byRole([['r1', totalsFor('r1')], ['r2', totalsFor('r2')]]));
    const one = render(<RolePipelinePanel roles={ROLES} />);
    await expand();
    const fromBreakdown = barsOf();
    one.unmount();
    mockApi.getScreeningFunnelByRole.mockRejectedValue(new Error('down'));
    render(<RolePipelinePanel roles={ROLES} />);
    await expand();
    expect(barsOf()).toEqual(fromBreakdown);
    expect(fromBreakdown).toHaveLength(2);
  });
});
