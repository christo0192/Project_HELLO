/**
 * PipelineBar + the role funnel decomposition.
 *
 * The load-bearing claim a stacked bar makes is that ITS PARTS SUM TO THE
 * WHOLE. The funnel totals it is fed do not satisfy that on their own —
 * `dialed`, `connected` and `scored` are nested cohorts — so most of this
 * file is about the arithmetic that turns them into disjoint buckets, and
 * about the one segment that must never render as a number at all.
 */

import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../api', () => ({
  api: {
    getScreeningFunnel: () =>
      Promise.resolve({
        totals: {
          entered_parse: 0, parsed_ok: 0, needs_review: 0, parse_failed: 0,
          dialed: 22, connected: 12, consent_passed: 0, consent_dropped: 0,
          answered_ge1: 0, scored: 5, qualified: 0, on_hold: 0, disqualified: 0,
          human_review: 0, reached_reference_check: 0, attempts_total: 0,
          connects_total: 0, total_call_seconds: 0, hr_qualified: 0,
          hr_disqualified: 0, hr_awaiting: 0, hr_unknown: 0, candidates_total: 30,
        },
      }),
  },
  ApiError: class extends Error {},
}));
import { PipelineBar, formatShare, type PipelineTone } from '../PipelineBar';
import { RolePipelinePanel, segmentsFor } from '../RolePipelinePanel';

/** One populated role, purely so `StageTotals` renders and can be read. */
const STAGE_PROBE_ROLE_ID = 'probe';
const STAGE_PROBE_ROLE = {
  id: STAGE_PROBE_ROLE_ID,
  title: 'Probe',
  jd: '',
  required_skills: [],
  screening_template: [],
} as never;
import { funnelTotals } from '../../../test/funnel';

/**
 * Segment widths from ONE bar.
 *
 * Scoped to a container and to the track's own data hook. The first version
 * queried `[aria-hidden="true"] > span` across the whole document, which
 * happens to be correct for a single bar but silently concatenates two — and
 * this file now renders components that draw one bar per role.
 */
function widths(container: HTMLElement): number[] {
  const track = container.querySelector('[data-pipeline-track]');
  if (!track) return [];
  return [...track.querySelectorAll<HTMLElement>(':scope > span')]
    .map((el) => Number.parseFloat(el.style.width))
    .filter((n) => Number.isFinite(n));
}

describe('segmentsFor — nested funnel stages become disjoint buckets', () => {
  it('SUMS TO THE COHORT, never double-counting a nested stage', () => {
    // The bug this exists to prevent: stacking dialed + connected + scored
    // side by side counts a screened candidate three times and draws a bar
    // 3x wider than the role's actual cohort.
    const totals = funnelTotals({
      candidates_total: 10,
      dialed: 8,
      connected: 6,
      scored: 4,
    });
    const segs = segmentsFor(totals);
    const counted = segs.filter((s) => !s.unavailable);
    expect(counted.reduce((n, s) => n + s.value, 0)).toBe(10);
  });

  it('puts each candidate in the bucket they actually stopped at', () => {
    // FOUR DISTINCT VALUES, deliberately. The old fixture (10/8/6/4) produced
    // 2, 2, 2, 4 — so permuting the bucket expressions was invisible, and a
    // verified mutation swapping `not_dialed` with `connected` passed all 277
    // tests. The sum-based assertions cannot catch it either: the telescoping
    // identity holds for ANY arrangement of the four expressions.
    const segs = segmentsFor(
      funnelTotals({ candidates_total: 30, dialed: 22, connected: 12, scored: 5 }),
    );
    const by = new Map(segs.map((s) => [s.key, s.value]));
    expect(by.get('not_dialed')).toBe(8); // 30 - 22
    expect(by.get('no_answer')).toBe(10); // 22 - 12
    expect(by.get('connected')).toBe(7); // 12 -  5
    expect(by.get('scored')).toBe(5);
  });

  it('never yields NaN from a NON-NUMERIC payload', () => {
    // The values here must be ones `?? 0` CANNOT rescue. The first version of
    // this test used `undefined` and `null`, which the pre-fix
    // `Math.max(0, x ?? 0)` already coerced to 0 — so the guard it was written
    // to defend could be deleted and the test stayed green.
    for (const partial of [
      { candidates_total: 10, dialed: NaN } as never,
      { candidates_total: 10, connected: 'many' } as never,
      { candidates_total: 10, scored: Infinity } as never,
      { candidates_total: 10, dialed: undefined, connected: null } as never,
    ]) {
      const segs = segmentsFor(partial);
      for (const seg of segs) expect(Number.isFinite(seg.value)).toBe(true);
      const counted = segs.filter((x) => !x.unavailable);
      expect(counted.reduce((n, x) => n + x.value, 0)).toBe(10);
    }
  });

  it('shares no LABEL WORD between the buckets and the RENDERED stage line', async () => {
    // The stage words are read out of what `StageTotals` actually renders, not
    // retyped here. A hardcoded `['dialled','connected','screened']` passes
    // even after someone renames the stage line — change "Reached: dialled" to
    // "Reached: called" and the bar reads "Called, no answer 10" directly above
    // "Reached: called 22", the exact collision this guards, with the test
    // still green. Asserting a lookup table never tests what reads it.
    const { container } = render(
      <RolePipelinePanel roles={[STAGE_PROBE_ROLE]} roleId={STAGE_PROBE_ROLE_ID} />,
    );
    fireEvent.click(await screen.findByRole('button', { name: /^Show 1 role/ }));
    const stageLine = container.querySelector('[data-stage-totals]');
    expect(stageLine, 'StageTotals must be rendered to derive its words').not.toBeNull();
    const stageWords = new Set(
      stageLine!.textContent!.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 3),
    );
    expect(stageWords.size).toBeGreaterThan(2);

    for (const seg of segmentsFor(funnelTotals({ candidates_total: 1 }))) {
      for (const w of seg.label.toLowerCase().split(/[^a-z]+/).filter(Boolean)) {
        expect(stageWords.has(w), `bucket "${seg.label}" reuses stage word "${w}"`).toBe(false);
      }
    }
  });

  it('STILL SUMS TO THE COHORT WHEN A NESTED PAIR INVERTS', () => {
    // THE bug this suite exists for, and the one its earlier version walked
    // past by asserting only `value >= 0`. Differencing each pair
    // independently turns every inversion into an OVER-count: this exact input
    // used to produce 3 + 0 + 4 + 0 = SEVEN people in a five-person role, four
    // of them labelled "Connected" where only two were ever dialled.
    // Inversions are reachable — the rollup and the list are read at different
    // instants — so this is live, not theoretical.
    const segs = segmentsFor(
      funnelTotals({ candidates_total: 5, dialed: 2, connected: 4, scored: 0 }),
    );
    const counted = segs.filter((s) => !s.unavailable);
    for (const s of counted) expect(s.value).toBeGreaterThanOrEqual(0);
    expect(counted.reduce((n, s) => n + s.value, 0)).toBe(5);
  });

  it('sums to the cohort across a sweep of adversarial stage shapes', () => {
    // Property check rather than three hand-picked cases: any ordering of the
    // nested stages, including every inversion, must still partition exactly.
    for (const total of [0, 1, 5, 10]) {
      for (const dialed of [0, 2, 5, 12]) {
        for (const connected of [0, 3, 5, 12]) {
          for (const scored of [0, 1, 7, 12]) {
            const shape = { candidates_total: total, dialed, connected, scored };
            const counted = segmentsFor(funnelTotals(shape)).filter((s) => !s.unavailable);
            for (const s of counted) {
              expect(s.value, JSON.stringify(shape)).toBeGreaterThanOrEqual(0);
            }
            expect(
              counted.reduce((n, s) => n + s.value, 0),
              JSON.stringify(shape),
            ).toBe(total);
          }
        }
      }
    }
  });

  it('marks Selected UNAVAILABLE rather than zero', () => {
    // `reached_reference_check` is derived from a stage id written once at
    // import and never updated, and needs a mapping field that is unset in
    // production. A 0 here would read as "nobody was selected" — an outcome
    // — when the truth is that no signal exists.
    const selected = segmentsFor(funnelTotals({ candidates_total: 9, scored: 9 })).find(
      (s) => s.key === 'selected',
    );
    expect(selected?.unavailable).toBe('Not tracked yet');
  });
});

describe('PipelineBar', () => {
  const SEGMENTS = [
    { key: 'a', label: 'Alpha', value: 3, tone: 'moving' as const },
    { key: 'b', label: 'Beta', value: 1, tone: 'ready' as const },
  ];

  it('sizes each segment against the stated total, not the parts', () => {
    const { container } = render(<PipelineBar label="t" total={8} segments={SEGMENTS} />);
    // 3/8 and 1/8 — NOT 3/4 and 1/4. Rescaling to the parts would draw a full
    // bar for a half-empty cohort.
    expect(widths(container)).toEqual([37.5, 12.5]);
  });

  it('names the UNACCOUNTED remainder instead of stretching to fill', () => {
    const { container } = render(<PipelineBar label="t" total={8} segments={SEGMENTS} />);
    expect(screen.getByText('Unaccounted')).toBeInTheDocument();
    expect(
      container.querySelector('[data-segment-value="__remainder"]')?.textContent,
    ).toBe('4');
  });

  it('draws no remainder when the parts do add up', () => {
    render(<PipelineBar label="t" total={4} segments={SEGMENTS} />);
    expect(screen.queryByText('Unaccounted')).not.toBeInTheDocument();
  });

  it('keeps a zero segment in the LEGEND but out of the bar', () => {
    // "Rejected 0" is a fact worth reading; a zero-width sliver is a
    // rendering artifact.
    const { container } = render(
      <PipelineBar
        label="t"
        segments={[...SEGMENTS, { key: 'z', label: 'Zero', value: 0, tone: 'danger' as const }]}
      />,
    );
    expect(screen.getByText('Zero')).toBeInTheDocument();
    expect(container.querySelector('[data-segment-value="z"]')?.textContent).toBe('0');
    expect(widths(container)).toHaveLength(2); // only Alpha and Beta are drawn
  });

  it('EXCLUDES AN UNAVAILABLE SEGMENT THAT CARRIES A VALUE', () => {
    // The case the `unavailable` filter actually protects. A stale or
    // placeholder number on an unmeasurable segment must not reach the bar:
    // it would take width from the real segments and render an outcome that
    // was explicitly declared unknowable. (An unavailable segment valued 0 —
    // what `segmentsFor` produces today — exercises none of this, which is
    // why the earlier version of this test passed with the filter deleted.)
    render(
      <PipelineBar
        label="t"
        total={4}
        segments={[
          ...SEGMENTS,
          { key: 'u', label: 'Selected', value: 99, tone: 'ready' as const, unavailable: 'Not tracked yet' },
        ]}
      />,
    );
    expect(screen.getByText('Not tracked yet')).toBeInTheDocument();
    expect(screen.queryByText('99')).not.toBeInTheDocument();
    // ...and it must not inflate the sum, or the remainder would vanish.
    expect(document.querySelector('[data-segment-value="__remainder"]')).toBeNull();
  });

  it('paints the neutral bucket light, inside an outline that gives it a 3:1 edge', () => {
    // This value has been wrong in both directions: an ink step made the
    // usually-dominant "not dialled" bucket the heaviest block on the bar, and a
    // light step with no outline made it vanish into its own track. The approved
    // mock takes the light step and prints an edge round the bar.
    const { container } = render(
      <PipelineBar
        label="t"
        total={4}
        segments={[{ key: 'n', label: 'Neutral', value: 4, tone: 'neutral' }]}
      />,
    );
    const fill = container.querySelector<HTMLElement>('[data-pipeline-track] > span');
    expect(fill?.style.backgroundColor).toBe('var(--rule-2)');
    const track = container.querySelector('[data-pipeline-track]');
    expect(track?.className).toContain('border-[var(--c-control-border)]');
    expect(track?.className).toContain('bg-[var(--c-surface)]');
  });

  it('DRAWS EVERY TONE DIFFERENTLY, because the swatch is the only link to the bar', () => {
    // Screening and Rejected once shared a fill, and so did their swatches.
    const tones: PipelineTone[] = [
      'neutral',
      'moving-light',
      'moving',
      'moving-deep',
      'ready-light',
      'ready',
      'unresolved-light',
      'unresolved',
      'closed-light',
      'closed',
      'danger',
    ];
    const { container } = render(
      <PipelineBar
        label="t"
        segments={tones.map((tone) => ({ key: tone, label: tone, value: 1, tone }))}
      />,
    );
    const fills = [...container.querySelectorAll<HTMLElement>('[data-pipeline-segment]')].map(
      (segment) => segment.style.backgroundColor,
    );
    expect(fills).toHaveLength(tones.length);
    expect(fills.every(Boolean)).toBe(true);
    expect(new Set(fills).size).toBe(tones.length);
  });

  it.each([
    ['moving-light', 'var(--moving-light)'],
    ['moving', 'var(--moving)'],
    ['moving-deep', 'var(--moving-deep)'],
    ['ready-light', 'var(--ready-light)'],
    ['ready', 'var(--ready)'],
    ['unresolved-light', 'var(--unresolved-light)'],
    ['unresolved', 'var(--unresolved)'],
    ['closed-light', 'var(--closed-light)'],
    ['closed', 'var(--closed)'],
    ['danger', 'var(--danger)'],
  ] as Array<[PipelineTone, string]>)('fills a %s segment and its key with %s', (tone, fill) => {
    const { container } = render(
      <PipelineBar label="t" segments={[{ key: 'k', label: 'Key', value: 1, tone }]} />,
    );
    expect(container.querySelector<HTMLElement>('[data-pipeline-segment]')?.style.backgroundColor).toBe(fill);
    const key = within(container).getByText('Key').parentElement!.querySelector<HTMLElement>('[aria-hidden="true"]');
    expect(key?.style.backgroundColor).toBe(fill);
  });

  it('never draws a stage in the voice hue: orange means the candidate speaking', () => {
    const { container } = render(
      <PipelineBar
        label="t"
        segments={[
          { key: 'a', label: 'Alpha', value: 1, tone: 'moving-deep' },
          { key: 'b', label: 'Beta', value: 1, tone: 'danger' },
        ]}
      />,
    );
    expect(container.innerHTML).not.toMatch(/voice/);
  });

  it('leaves an unmeasured key hollow, so it cannot be read as a block of the bar', () => {
    const { container } = render(
      <PipelineBar
        label="t"
        total={4}
        segments={[
          ...SEGMENTS,
          { key: 'u', label: 'Selected', value: 0, tone: 'ready', unavailable: 'Not tracked yet' },
        ]}
      />,
    );
    const legend = within(container).getByText('Selected').parentElement!;
    const swatch = legend.querySelector<HTMLElement>('[aria-hidden="true"]')!;
    expect(swatch.style.backgroundColor).toBe('');
    expect(swatch.className).not.toContain('data-fill');
  });

  it('sets a later segment off with a real border, so forced colours keep the gap', () => {
    const { container } = render(<PipelineBar label="t" total={4} segments={SEGMENTS} />);
    const [first, second] = container.querySelectorAll<HTMLElement>('[data-pipeline-segment]');
    expect(first.getAttribute('style')).not.toContain('border-left');
    // 2px, and 2px on screen in the app drawn at 80% (`--app-zoom`).
    expect(second.getAttribute('style')).toMatch(/border-left: calc\(2px \/ var\(--app-zoom, 1\)\) solid/);
    expect(second.getAttribute('style')).not.toContain('box-shadow');
  });

  it('exposes the legend as a named list, since the bar is decorative', () => {
    const { container } = render(
      <PipelineBar label="Pipeline for Sales" total={4} segments={SEGMENTS} />,
    );
    expect(screen.getByRole('list', { name: 'Pipeline for Sales' })).toBeInTheDocument();
    // Asserted on THE TRACK specifically. `document.querySelector('span[aria-hidden]')`
    // matched any legend swatch, so removing aria-hidden from the track — which
    // makes a screen reader read every segment twice — left the test green.
    const track = container.querySelector('[data-pipeline-track]');
    expect(track).not.toBeNull();
    expect(track).toHaveAttribute('aria-hidden', 'true');
  });

  it('SURFACES an over-sum instead of letting flexbox squash it into a full bar', () => {
    // Segments are flex children; with the default `flex-shrink: 1` a 140%
    // sum was quietly renormalised to a plausible, proportionally wrong bar —
    // the exact failure the component documents that it prevents.
    const { container } = render(
      <PipelineBar
        label="t"
        total={5}
        segments={[
          { key: 'a', label: 'Alpha', value: 3, tone: 'moving' },
          { key: 'b', label: 'Beta', value: 4, tone: 'ready' },
        ]}
      />,
    );
    expect(screen.getByText('Figures disagree, over by')).toBeInTheDocument();
    expect(container.querySelector('[data-segment-value="__overflow"]')?.textContent).toBe('2');
    // Scaled against the SUM (7), exactly — `toBeLessThanOrEqual(100)` was
    // one-sided and a half-scale mutation passed it.
    const drawn = widths(container);
    expect(drawn).toHaveLength(2);
    expect(drawn[0]).toBeCloseTo((3 / 7) * 100, 6);
    expect(drawn[1]).toBeCloseTo((4 / 7) * 100, 6);
    expect(drawn.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 6);
    // jsdom applies no CSS, so the flex behaviour this guards cannot be
    // observed by layout here. The class is the only assertable proxy, and
    // without it the browser silently squashes an over-sum into a full bar.
    const track = container.querySelector('[data-pipeline-track]');
    expect(track?.firstElementChild?.className).toContain('shrink-0');
  });

  it('makes the legend THE FILTER when onToggle is given', () => {
    // Replaces the old chip row rather than sitting above it.
    const onToggle = vi.fn();
    render(
      <PipelineBar
        label="Filter by status"
        total={4}
        segments={SEGMENTS}
        onToggle={onToggle}
        selectedKeys={['a']}
      />,
    );
    const group = screen.getByRole('group', { name: 'Filter by status' });
    const alpha = within(group).getByRole('button', { name: /Alpha/ });
    expect(alpha).toHaveAttribute('aria-pressed', 'true');
    // The 44px target the filter contract requires survives the move.
    expect(alpha.className).toContain('min-h-11');
    expect(within(group).getByRole('button', { name: /Beta/ })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    fireEvent.click(alpha);
    expect(onToggle).toHaveBeenCalledWith('a');
  });

  it('never offers an UNMEASURABLE segment as a filter', () => {
    // There is nothing to filter to, and a pressed state would imply a cohort.
    const onToggle = vi.fn();
    render(
      <PipelineBar
        label="Filter by status"
        total={4}
        segments={[
          ...SEGMENTS,
          { key: 'u', label: 'Selected', value: 0, tone: 'ready', unavailable: 'Not tracked yet' },
        ]}
        onToggle={onToggle}
      />,
    );
    const group = screen.getByRole('group', { name: 'Filter by status' });
    expect(within(group).queryByRole('button', { name: /Selected/ })).toBeNull();
    expect(screen.getByText('Not tracked yet')).toBeInTheDocument();
    // ...and it is not an ORPHAN LISTITEM. The interactive shell is a
    // `div role="group"`, so an `li` here is invalid markup that AT reports
    // as a listitem outside any list.
    expect(group.querySelector('li')).toBeNull();
    expect(within(group).queryAllByRole('listitem')).toHaveLength(0);
  });
});

describe('PipelineBar hover detail', () => {
  const SEGS = [
    { key: 'a', label: 'Alpha', value: 3, tone: 'moving' as const },
    { key: 'b', label: 'Beta', value: 1, tone: 'ready' as const },
    { key: 'z', label: 'Zero', value: 0, tone: 'neutral' as const },
  ];
  const tooltip = (c: HTMLElement) => c.querySelector('[data-pipeline-tooltip]');
  const seg = (c: HTMLElement, key: string) =>
    c.querySelector<HTMLElement>(`[data-pipeline-segment="${key}"]`)!;

  it('formats shares: rounded, one decimal under 10%, <1% for a sliver', () => {
    expect(formatShare(7, 43)).toBe('16%');
    expect(formatShare(2, 43)).toBe('4.7%');
    expect(formatShare(1, 500)).toBe('<1%');
    expect(formatShare(0, 10)).toBe('0%');
    expect(formatShare(3, 0)).toBe('0%');
  });

  it('shows label, count and percentage on segment hover, and hides on leave', () => {
    const { container } = render(<PipelineBar label="t" total={4} segments={SEGS} />);
    expect(tooltip(container)).toBeNull();
    fireEvent.mouseEnter(seg(container, 'a'), { clientX: 10 });
    const tip = tooltip(container)!;
    expect(tip).not.toBeNull();
    expect(tip.textContent).toBe('Alpha·3·75%');
    // Outside the overflow-hidden track, and decorative.
    expect(container.querySelector('[data-pipeline-track]')!.contains(tip)).toBe(false);
    expect(tip).toHaveAttribute('aria-hidden', 'true');
    fireEvent.mouseLeave(container.querySelector('[data-pipeline-track]')!.parentElement!);
    expect(tooltip(container)).toBeNull();
  });

  it('dims the other segments while one is active', () => {
    const { container } = render(<PipelineBar label="t" total={4} segments={SEGS} />);
    fireEvent.mouseEnter(seg(container, 'b'));
    expect(seg(container, 'a').style.opacity).toBe('0.45');
    expect(seg(container, 'b').style.opacity).toBe('1');
  });

  it('legend focus and hover show the same tooltip (no new tab stops)', () => {
    const { container } = render(
      <PipelineBar label="Filter" total={4} segments={SEGS} onToggle={() => {}} />,
    );
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(3);
    fireEvent.focus(buttons[1]);
    expect(tooltip(container)!.textContent).toBe('Beta·1·25%');
    fireEvent.blur(buttons[1]);
    expect(tooltip(container)).toBeNull();
    fireEvent.mouseEnter(buttons[0]);
    expect(tooltip(container)!.textContent).toBe('Alpha·3·75%');
    // Segments themselves are not focusable.
    expect(container.querySelectorAll('[data-pipeline-track] [tabindex]')).toHaveLength(0);
  });

  it('shows nothing for a zero segment, which has no drawn block', () => {
    const { container } = render(
      <PipelineBar label="Filter" total={4} segments={SEGS} onToggle={() => {}} />,
    );
    fireEvent.focus(screen.getAllByRole('button')[2]);
    expect(tooltip(container)).toBeNull();
  });

  it('in the app drawn at 80% the bubble still sits at the pointer, clamped inside the bar', () => {
    const { container } = render(<PipelineBar label="t" total={4} segments={SEGS} />);
    const wrap = container.querySelector<HTMLElement>('[data-pipeline-track]')!.parentElement!;
    const box = (width: number, height: number) =>
      ({ x: 0, y: 0, top: 0, left: 0, width, height, right: width, bottom: height, toJSON: () => ({}) }) as DOMRect;
    // 500 x 20 CSS pixels drawn as 400 x 16 screen pixels inside the 0.8 shell; the bubble is 100 wide.
    wrap.style.setProperty('--app-zoom', '0.8');
    wrap.getBoundingClientRect = () => box(400, 16);
    const original = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      return this.hasAttribute('data-pipeline-tooltip') ? box(100, 24) : original.call(this);
    };
    try {
      fireEvent.mouseEnter(seg(container, 'a'), { clientX: 300 });
      expect((tooltip(container) as HTMLElement).style.left).toBe(`${300 / 0.8}px`);
      // Near the end it stops half a bubble short of the bar's drawn end.
      fireEvent.mouseMove(seg(container, 'a'), { clientX: 395 });
      expect((tooltip(container) as HTMLElement).style.left).toBe(`${(400 - 50) / 0.8}px`);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = original;
    }
  });

  it('measures the share against the stated total when parts fall short', () => {
    const { container } = render(<PipelineBar label="t" total={8} segments={SEGS} />);
    fireEvent.mouseEnter(seg(container, 'a'));
    expect(tooltip(container)!.textContent).toBe('Alpha·3·38%');
  });
});

describe('PipelineBar legend (the Candidates strip and the Filters panel bar)', () => {
  const SEGS = [
    { key: 'a', label: 'Alpha', value: 3, tone: 'moving' as PipelineTone },
    { key: 'b', label: 'Beta', value: 5, tone: 'ready' as PipelineTone },
  ];

  it('prints the legend by default', () => {
    render(<PipelineBar label="Shown" total={8} segments={SEGS} />);
    expect(screen.getByRole('list', { name: 'Shown' }).className).not.toContain('sr-only');
  });

  it('keeps a hidden legend for assistive tech only, with its figures', () => {
    const { container } = render(<PipelineBar label="Strip" total={8} segments={SEGS} legend="hidden" />);
    const list = screen.getByRole('list', { name: 'Strip' });
    expect(list.className).toBe('sr-only');
    expect(list.querySelector('[data-segment-value="a"]')?.textContent).toBe('3');
    // The bar and its hover bubble are untouched.
    fireEvent.mouseEnter(container.querySelector('[data-pipeline-segment="a"]')!);
    expect(container.querySelector('[data-pipeline-tooltip]')).not.toBeNull();
  });

  it('keeps a gap and an overflow on screen when the legend is hidden or absent', () => {
    for (const legend of ['hidden', 'none'] as const) {
      const gap = render(<PipelineBar label={`Gap ${legend}`} total={10} segments={SEGS} legend={legend} />);
      const named = gap.container.querySelector('[data-pipeline-discrepancy]') as HTMLElement;
      expect(named, legend).not.toBeNull();
      expect(named.className).not.toContain('sr-only');
      expect(within(named).getByText('Unaccounted')).toBeVisible();
      expect(named.querySelector('[data-segment-value="__remainder"]')?.textContent).toBe('2');
      gap.unmount();
      const over = render(<PipelineBar label={`Over ${legend}`} total={6} segments={SEGS} legend={legend} />);
      const said = over.container.querySelector('[data-pipeline-discrepancy]') as HTMLElement;
      expect(within(said).getByText('Figures disagree, over by')).toBeInTheDocument();
      expect(said.querySelector('[data-segment-value="__overflow"]')?.textContent).toBe('2');
      over.unmount();
    }
    // Shown legend: the entries stay inside it, as before, and nothing extra is drawn.
    const shown = render(<PipelineBar label="Gap shown" total={10} segments={SEGS} />);
    expect(shown.container.querySelector('[data-pipeline-discrepancy]')).toBeNull();
    expect(within(screen.getByRole('list', { name: 'Gap shown' })).getByText('Unaccounted')).toBeInTheDocument();
    shown.unmount();
  });

  it('draws a thinner track when slim, with the same segments', () => {
    const { container } = render(<PipelineBar label="Slim" total={8} segments={SEGS} size="slim" />);
    const track = container.querySelector('[data-pipeline-track]')!;
    expect(track.className).toContain('h-2.5');
    expect(track.className).not.toContain('h-4');
    expect(container.querySelectorAll('[data-pipeline-segment]')).toHaveLength(2);
  });

  it('draws no legend at all with legend="none"', () => {
    const { container } = render(<PipelineBar label="Bare" total={8} segments={SEGS} legend="none" />);
    expect(screen.queryByRole('list', { name: 'Bare' })).toBeNull();
    expect(container.querySelector('[data-segment-value]')).toBeNull();
    expect(container.querySelector('[data-pipeline-track]')).not.toBeNull();
  });
});
