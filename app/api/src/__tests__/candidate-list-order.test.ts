/**
 * The Candidates list's sort, read on the server (lib/candidate-list-query.ts). The Date column
 * (formerly "Waiting") sorts by the date added, which the read model stores in `waiting_since` since
 * facts version 5; 0191's orders keep their names, so the mapping crosses over: date asc (oldest first)
 * is 0191's `waiting_desc` (waiting_since ascending), date desc (newest first) its `waiting_asc`.
 * An old `sort=waiting` address is no sort at all, as any unknown value is.
 */
import { describe, expect, it } from 'vitest';
import {
  buildCandidateListQuery,
  candidateListOrder,
  candidateListQuerySchema,
  NO_CANDIDATE_FILTERS,
  parseCandidateListQuery,
  type CandidateListPrincipal,
} from '../lib/candidate-list-query.js';

const ADMIN: CandidateListPrincipal = { id: '0a000000-0000-4000-8000-0000000000aa', appRole: 'admin' };

function read(query: Record<string, string>) {
  const raw = candidateListQuerySchema.parse(query);
  const parsed = parseCandidateListQuery(raw);
  if (!parsed.ok) throw new Error(`refused: ${parsed.field}`);
  return parsed;
}

const orderOf = (query: Record<string, string>) => {
  const { filters, view } = read(query);
  return buildCandidateListQuery(ADMIN, filters, view).order;
};

describe('the Date sort', () => {
  it('reads sort=date with its direction; no direction is descending', () => {
    expect(read({ sort: 'date' }).view).toMatchObject({ sort: 'date', dir: 'desc' });
    expect(read({ sort: 'date', dir: 'asc' }).view).toMatchObject({ sort: 'date', dir: 'asc' });
    expect(read({ sort: 'date', dir: 'sideways' }).view).toMatchObject({ sort: 'date', dir: 'desc' });
  });

  it('maps newest first and oldest first onto the 0191 orders by waiting_since', () => {
    // waiting_asc = waiting_since desc (newest first); waiting_desc = waiting_since asc (oldest first).
    expect(orderOf({ sort: 'date' })).toBe('waiting_asc');
    expect(orderOf({ sort: 'date', dir: 'asc' })).toBe('waiting_desc');
    // A filter or a search changes the rows, never the order's name.
    expect(orderOf({ sort: 'date', dir: 'asc', q: 'up', arriving: '1' })).toBe('waiting_desc');
  });

  it('leaves the score sort as it was', () => {
    expect(orderOf({ sort: 'score' })).toBe('score_desc');
    expect(orderOf({ sort: 'score', dir: 'asc' })).toBe('score_asc');
  });

  it('reads an old sort=waiting address as no sort: the list order', () => {
    expect(read({ sort: 'waiting' }).view).toMatchObject({ sort: null, dir: 'desc' });
    expect(read({ sort: 'waiting', dir: 'asc' }).view).toMatchObject({ sort: null, dir: 'desc' });
    expect(orderOf({ sort: 'waiting' })).toBe('default');
    expect(orderOf({ sort: 'waiting', dir: 'asc', arriving: '1' })).toBe('arrivals_in_place');
  });

  it('answers only orders the SQL takes, for every sort and direction', () => {
    // 0191 candidate_list_order_sql raises 22023 for any other name.
    const SQL_ORDERS = new Set(['default', 'arrivals_in_place', 'score_desc', 'score_asc', 'waiting_desc', 'waiting_asc']);
    for (const sort of [null, 'score', 'date'] as const) {
      for (const dir of ['asc', 'desc'] as const) {
        expect(SQL_ORDERS.has(candidateListOrder(NO_CANDIDATE_FILTERS, { sort, dir })), `${sort} ${dir}`).toBe(true);
      }
    }
  });

  it('refuses at run time a sort the switch does not map, never a made-up order name', () => {
    expect(() => candidateListOrder(NO_CANDIDATE_FILTERS, { sort: 'waiting' as never, dir: 'desc' })).toThrow(/unmapped/);
    expect(() => candidateListOrder(NO_CANDIDATE_FILTERS, { sort: 'date', dir: 'up' as never })).toThrow(/unmapped/);
  });
});
