/**
 * lib/db-checked.ts: a failed database call throws or is logged, "no such row" stays an answer, and no line or
 * message carries anything from the call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DbCallError, dbErrorCode, mustRead, mustWrite, tryWrite } from '../lib/db-checked.js';

const failed = { data: null, error: { code: '57014', message: 'canceling statement: name = Asha', details: 'row (Asha)' } };
const lines: string[] = [];

beforeEach(() => {
  lines.length = 0;
  vi.spyOn(console, 'warn').mockImplementation((l: unknown) => { lines.push(String(l)); });
  vi.spyOn(console, 'error').mockImplementation((l: unknown) => { lines.push(String(l)); });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('mustRead', () => {
  it('gives the data back', async () => {
    expect(await mustRead('x_read', Promise.resolve({ data: { id: 1 }, error: null }))).toEqual({ id: 1 });
    // Fakes and older adapters may leave `error` out altogether.
    expect(await mustRead('x_read', Promise.resolve({ data: [], error: undefined }))).toEqual([]);
  });

  it('throws its own name, not the driver\'s text', async () => {
    const err = await mustRead('x_read', Promise.resolve(failed)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DbCallError);
    expect((err as DbCallError).message).toBe('x_read');
    expect((err as DbCallError).dbCode).toBe('57014');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ event: 'db_error', error_category: 'x_read', error_type: '57014', level: 'error' });
    expect(lines[0]).not.toContain('Asha');
  });

  it('"no such row" is null, several rows are a failure', async () => {
    const none = { data: null, error: { code: 'PGRST116', details: 'The result contains 0 rows' } };
    const three = { data: null, error: { code: 'PGRST116', details: 'Results contain 3 rows, application/vnd.pgrst.object+json requires 1 row' } };
    const bare = { data: null, error: { code: 'PGRST116' } };
    expect(await mustRead('x_read', Promise.resolve(none))).toBeNull();
    expect(await mustRead('x_read', Promise.resolve(bare))).toBeNull();
    expect(lines).toEqual([]);
    await expect(mustRead('x_read', Promise.resolve(three))).rejects.toThrow('x_read');
  });
});

describe('mustWrite', () => {
  it('returns what was written, and throws when it was not', async () => {
    expect(await mustWrite('x_write', Promise.resolve({ data: { id: 2 }, error: null }))).toEqual({ id: 2 });
    await expect(mustWrite('x_write', Promise.resolve(failed))).rejects.toThrow(/^x_write$/);
    // A write that had to return its row and did not is not a write.
    await expect(mustWrite('x_write', Promise.resolve({ data: null, error: { code: 'PGRST116', details: '0 rows' } }))).rejects.toThrow('x_write');
  });
});

describe('tryWrite', () => {
  it('says whether it was saved and never throws', async () => {
    expect(await tryWrite('x_side', Promise.resolve({ error: null }))).toBe(true);
    expect(await tryWrite('x_side', Promise.resolve(failed))).toBe(false);
    expect(await tryWrite('x_side', Promise.reject(new Error('socket for Asha closed')))).toBe(false);
    expect(await tryWrite('x_side', Promise.reject(undefined))).toBe(false);
    expect(lines).toHaveLength(3);
    for (const l of lines) {
      expect(JSON.parse(l)).toMatchObject({ event: 'db_error', error_category: 'x_side', level: 'warn' });
      expect(l).not.toContain('Asha');
    }
  });
});

it('only a code of the known shape is taken from an error', () => {
  expect(dbErrorCode({ code: '23505' })).toBe('23505');
  expect(dbErrorCode({ code: 'PGRST202' })).toBe('PGRST202');
  expect(dbErrorCode({ code: 'fetch failed for Asha' })).toBeNull();
  expect(dbErrorCode(new Error('x'))).toBeNull();
  expect(dbErrorCode(null)).toBeNull();
});
