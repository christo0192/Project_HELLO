/**
 * The generic report card (ready-made reports, `table_report`): parsed defensively, drawn as real tables.
 * Held here: a caption and header scopes, the first column as row headers, counts and shares right-aligned,
 * zero shown as 0, a dash for a share with no base and "n/a" for a count that could not be read, footnotes as
 * text, a narrow-screen scroll box, and that anything malformed is null (never a throw).
 */
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { TableReportCard } from '../cards/TableReportCard';
import { parseTableReportCard, tableCellText } from '../../../lib/hiku/table-report';

const GOOD = {
  type: 'table_report',
  v: 1,
  report: 'daily_funnel',
  title: 'Daily funnel, Tue 22 Dec 2026',
  covers: 'Tue 22 Dec 2026 (IST day) · All jobs · read 22 Dec 2026, 18:40 IST',
  model_note: 'not drawn',
  tables: [
    {
      title: 'Funnel',
      columns: [
        { label: 'Step', format: 'text', align: 'left' },
        { label: 'Candidates', format: 'count', align: 'right' },
        { label: 'Share of previous step', format: 'percent', align: 'right' },
      ],
      rows: [
        { cells: ['Imported', 1240, null] },
        { cells: ['Dialled', 0, null] },
        { cells: ['Connected', null, 65] },
        { cells: ['Scored', 20, 0], total: true },
      ],
    },
  ],
  footnotes: ['Unique candidates, counted by what happened on that IST day.'],
};

describe('parseTableReportCard', () => {
  it('reads a good card and drops what it does not draw', () => {
    const card = parseTableReportCard(GOOD);
    expect(card?.title).toBe('Daily funnel, Tue 22 Dec 2026');
    expect(card?.tables[0].rows[3].total).toBe(true);
    expect(JSON.stringify(card)).not.toContain('not drawn');
  });
  it.each([
    ['another card type', { ...GOOD, type: 'report' }],
    ['another version', { ...GOOD, v: 2 }],
    ['a fractional count', { ...GOOD, tables: [{ ...GOOD.tables[0], rows: [{ cells: ['A', 1.5, null] }] }] }],
    ['a negative share', { ...GOOD, tables: [{ ...GOOD.tables[0], rows: [{ cells: ['A', 1, -1] }] }] }],
    ['a text cell that is a number', { ...GOOD, tables: [{ ...GOOD.tables[0], rows: [{ cells: [4, 1, 1] }] }] }],
    ['too few cells', { ...GOOD, tables: [{ ...GOOD.tables[0], rows: [{ cells: ['A', 1] }] }] }],
    ['an unknown column format', { ...GOOD, tables: [{ ...GOOD.tables[0], columns: [{ label: 'x', format: 'money', align: 'left' }, GOOD.tables[0].columns[1], GOOD.tables[0].columns[2]] }] }],
    ['no tables', { ...GOOD, tables: [] }],
    ['footnotes that are not text', { ...GOOD, footnotes: [1] }],
  ])('is null for %s', (_name, raw) => {
    expect(parseTableReportCard(raw)).toBeNull();
  });
  it('never throws', () => {
    for (const v of [null, undefined, 3, 'x', [], { tables: 'x' }, { ...GOOD, tables: [null] }]) expect(parseTableReportCard(v)).toBeNull();
  });
  it('writes cells: separators, percent sign, zero, a dash and n/a', () => {
    expect(tableCellText('count', 1240)).toBe('1,240');
    expect(tableCellText('count', 0)).toBe('0');
    expect(tableCellText('percent', 0)).toBe('0%');
    expect(tableCellText('percent', 120)).toBe('120%');
    expect(tableCellText('percent', null)).toBe('–');
    expect(tableCellText('count', null)).toBe('n/a');
    expect(tableCellText('text', 'Imported')).toBe('Imported');
  });
});

describe('TableReportCard', () => {
  const card = parseTableReportCard(GOOD)!;
  it('draws a titled region, the one-line cover and a real table with a caption and column scopes', () => {
    render(<TableReportCard card={card} />);
    const region = screen.getByRole('region', { name: 'Daily funnel, Tue 22 Dec 2026' });
    expect(within(region).getByText(/All jobs · read 22 Dec 2026, 18:40 IST/)).toBeTruthy();
    const table = within(region).getByRole('table', { name: 'Funnel' });
    expect(table.querySelector('caption')?.textContent).toBe('Funnel');
    const headers = within(table).getAllByRole('columnheader');
    expect(headers.map((h) => h.getAttribute('scope'))).toEqual(['col', 'col', 'col']);
    expect(headers.map((h) => h.textContent)).toEqual(['Step', 'Candidates', 'Share of previous step']);
    const rowHeaders = within(table).getAllByRole('rowheader').map((h) => h.textContent);
    expect(rowHeaders).toEqual(['Imported', 'Dialled', 'Connected', 'Scored']);
  });
  it('right-aligns figures in tabular figures, shows 0 as 0, a dash for a share with no base and n/a for a missing count', () => {
    render(<TableReportCard card={card} />);
    const table = screen.getByRole('table', { name: 'Funnel' });
    const rows = within(table).getAllByRole('row').slice(1);
    const cells = (i: number) => within(rows[i]).getAllByRole('cell').map((c) => c.textContent);
    expect(cells(0)).toEqual(['1,240', '–']);
    expect(cells(1)).toEqual(['0', '–']);
    expect(cells(2)).toEqual(['n/a', '65%']);
    expect(cells(3)).toEqual(['20', '0%']);
    for (const td of within(rows[0]).getAllByRole('cell')) expect(td.className).toContain('text-right');
    expect(table.className).toContain('tabular-nums');
    // The total row is bold.
    expect(within(rows[3]).getByRole('rowheader').className).toContain('font-semibold');
  });
  it('scrolls a wide table inside its own focusable box and draws the footnotes as text', () => {
    render(<TableReportCard card={card} />);
    const box = screen.getByRole('region', { name: 'Funnel' });
    expect(box.getAttribute('tabindex')).toBe('0');
    expect(box.className).toContain('overflow-x-auto');
    expect(screen.getByText('Unique candidates, counted by what happened on that IST day.')).toBeTruthy();
  });
});
