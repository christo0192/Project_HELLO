/** Fix round 2, G1: the in-process question-parts cache. */
import { describe, it, expect, afterEach } from 'vitest';
import {
  cachedRow, cacheSize, claimRefresh, FAILED_TTL_MS, knownNoRow, markWarmFinished, MAX_ENTRIES, NO_ROW_TTL_MS,
  noteNoRow, peekRow, releaseRefresh, rememberRows, resetQuestionPartsCacheForTests, warmHasFinished, withPartsCache,
} from '../lib/question-parts-cache.js';
import type { QuestionPartsStore, StoredPartsRow } from '../lib/question-parts-jobs.js';

const ready: StoredPartsRow = { status: 'ready', parts: [] };
afterEach(() => resetQuestionPartsCacheForTests());

describe('question-parts cache', () => {
  it('keeps ready and single rows without expiry, failed rows for ten minutes', () => {
    let now = 0;
    resetQuestionPartsCacheForTests(() => now);
    rememberRows(new Map<string, StoredPartsRow>([
      ['h1', ready], ['h2', { status: 'single', parts: null }], ['h3', { status: 'failed', parts: null }]]));
    now = FAILED_TTL_MS - 1;
    expect(cachedRow('h3')?.status).toBe('failed');
    now = FAILED_TTL_MS + 1;
    expect(cachedRow('h3')).toBeUndefined();
    now = 365 * 24 * 3_600_000;
    expect(cachedRow('h1')).toBe(ready);
    expect(cachedRow('h2')?.status).toBe('single');
  });

  it('never caches a missing row', async () => {
    const inner = { readRows: async () => new Map<string, StoredPartsRow>() } as unknown as QuestionPartsStore;
    await withPartsCache(inner).readRows(['h9']);
    expect(cachedRow('h9')).toBeUndefined();
    expect(cacheSize()).toBe(0);
  });

  it('is bounded: the oldest entries go first', () => {
    for (let i = 0; i < MAX_ENTRIES + 10; i += 1) rememberRows(new Map([[`h${i}`, ready]]));
    expect(cacheSize()).toBe(MAX_ENTRIES);
    expect(cachedRow('h0')).toBeUndefined();
    expect(cachedRow(`h${MAX_ENTRIES + 9}`)).toBe(ready);
  });

  it('a write through the wrapper is remembered as written', async () => {
    const inner = { writeRows: async () => {} } as unknown as QuestionPartsStore;
    await withPartsCache(inner).writeRows([
      { textHash: 'hw', status: 'single', parts: null, errorReason: null, model: 'm' }]);
    expect(cachedRow('hw')?.status).toBe('single');
  });

  it('R1: an expired failed row is peeked as stale (kept), "no row" lasts 60 s, one refresh per hash', () => {
    let now = 0;
    resetQuestionPartsCacheForTests(() => now);
    rememberRows(new Map<string, StoredPartsRow>([['hf', { status: 'failed', parts: null }]]));
    now = FAILED_TTL_MS + 1;
    expect(peekRow('hf')).toEqual({ row: { status: 'failed', parts: null }, stale: true });
    noteNoRow(['hn']);
    expect(knownNoRow('hn')).toBe(true);
    now += NO_ROW_TTL_MS + 1;
    expect(knownNoRow('hn')).toBe(false);
    expect(claimRefresh('hx')).toBe(true);
    expect(claimRefresh('hx')).toBe(false);
    releaseRefresh('hx');
    expect(claimRefresh('hx')).toBe(true);
    expect(warmHasFinished()).toBe(false);
    markWarmFinished();
    expect(warmHasFinished()).toBe(true);
    resetQuestionPartsCacheForTests();
    expect(warmHasFinished()).toBe(false);
  });
});
