/**
 * M045 S14 (design 4d): what each write on the Candidates and candidate pages marks stale. A mark never
 * reads anything at once (the page re-reads what it always re-read); the next visit to a marked read
 * asks again instead of taking the held answer as fresh.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { QueryKey } from '@tanstack/react-query';
import { createAppQueryClient } from './client';
import { queryKeys, queryPrefix } from './keys';
import { markCandidateWritten, markReviewMarkWritten } from './candidate-detail';
import { markCandidateAdded } from './candidates';
import { r1Keys, r1SettingsSaved } from './r1';
import type { R1SettingsResponse } from '../r1-types';

const p = queryPrefix('u1', 'admin');
const other = queryPrefix('u2', 'admin');
const client = createAppQueryClient();
afterEach(() => client.clear());

const KEYS = {
  record: queryKeys.candidate(p, 'c1'),
  otherRecord: queryKeys.candidate(p, 'c2'),
  notes: queryKeys.candidateSub(p, 'c1', 'notes'),
  cycles: queryKeys.candidateSub(p, 'c1', 'phone-cycles'),
  calls: queryKeys.candidateSub(p, 'c1', 'phone-attempts'),
  r1Settings: r1Keys.settings(p),
  r1Availability: r1Keys.availability(p),
  list: queryKeys.candidateList(p, null),
  roleList: queryKeys.candidateList(p, 'role-1'),
  page: queryKeys.candidatePage(p, '', { size: 10, sort: null, dir: 'desc', page: 1 }),
  facets: queryKeys.candidateFacets(p, ''),
  reviewNext: queryKeys.candidateReviewNext(p, '?review=not_reviewed', 'c1'),
  dashboard: queryKeys.dashboardSummary(p, 'legacy'),
  intents: queryKeys.dashboardIntents(p),
  roles: queryKeys.roles(p),
  otherUsersList: queryKeys.candidateList(other, null),
} satisfies Record<string, QueryKey>;

function seed() {
  for (const key of Object.values(KEYS)) client.setQueryData(key, { held: true });
}

function staleKeys(): string[] {
  return Object.entries(KEYS)
    .filter(([, key]) => client.getQueryState(key)?.isInvalidated)
    .map(([name]) => name)
    .sort();
}

describe('after a write', () => {
  it('a review mark: every list read, its counts, next-not-reviewed and the Dashboard', () => {
    seed();
    markReviewMarkWritten(client, p);
    expect(staleKeys()).toEqual(['dashboard', 'facets', 'intents', 'list', 'page', 'reviewNext', 'roleList'].sort());
    // The record holds the API's answer (the page puts it there); another person's cache is not touched.
    expect(client.getQueryState(KEYS.record)?.isInvalidated).toBe(false);
  });

  it('a phone cycle write (call, re-screen, booking, move, cancel, release, number): the record, its calls, the lists, the Dashboard', () => {
    seed();
    markCandidateWritten(client, p, 'c1');
    expect(staleKeys()).toEqual(['calls', 'dashboard', 'facets', 'intents', 'list', 'page', 'record', 'reviewNext', 'roleList'].sort());
    // Not the audited cycles read (the card reads it again itself) nor the notes, nor another candidate.
    expect(client.getQueryState(KEYS.cycles)?.isInvalidated).toBe(false);
    expect(client.getQueryState(KEYS.otherRecord)?.isInvalidated).toBe(false);
  });

  it('a resume upload (a new candidate): every list read and the Dashboard', () => {
    seed();
    markCandidateAdded(client, p);
    expect(staleKeys()).toEqual(['dashboard', 'facets', 'intents', 'list', 'page', 'reviewNext', 'roleList'].sort());
  });

  it('saved R1 settings: whether R1 can be sent is asked again, the settings themselves are held', () => {
    seed();
    r1SettingsSaved({ client, caching: true }, p, { settings: {} } as unknown as R1SettingsResponse);
    expect(staleKeys()).toEqual(['r1Availability']);
  });

  it('marks without reading anything now', () => {
    seed();
    markReviewMarkWritten(client, p);
    markCandidateWritten(client, p, 'c1');
    markCandidateAdded(client, p);
    expect(client.getQueryCache().getAll().filter((query) => query.state.fetchStatus !== 'idle')).toEqual([]);
  });
});
