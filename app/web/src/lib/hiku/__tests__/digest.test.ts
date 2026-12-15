/**
 * The morning digest rules (lib/hiku/digest.ts): the switch is saved on the server and its answer is
 * the truth (no browser copy of the switch); one request per opening that is not repeated the same IST
 * day once the server has answered for the day, kept in this page's memory when storage is blocked.
 * Every `posted: false` is ignored. Clocks are passed in; nothing depends on today.
 */
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api-client';
import { askDigest, istDay, resetDigestForTests, saveDigestOptIn, useDigestOnOpen } from '../digest';

const api = vi.hoisted(() => ({ hikuDigest: vi.fn(), hikuDigestOptIn: vi.fn() }));
vi.mock('../../../api', () => ({ api }));

const CID = '11111111-2222-4333-8444-555555555555';
// 10:00 IST on some day, and 23:59 IST the same day, and 00:01 IST the next.
const MORNING = Date.parse('2030-01-10T04:30:00Z');
const LATE = Date.parse('2030-01-10T18:29:00Z');
const NEXT = Date.parse('2030-01-10T18:31:00Z');

beforeEach(() => {
  api.hikuDigest.mockReset();
  api.hikuDigestOptIn.mockReset();
  window.localStorage.clear();
  resetDigestForTests();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('digest: the IST day', () => {
  it('turns over at midnight IST, not UTC', () => {
    expect(istDay(MORNING)).toBe('2030-01-10');
    expect(istDay(LATE)).toBe('2030-01-10');
    expect(istDay(NEXT)).toBe('2030-01-11');
  });
});

describe('digest: the switch', () => {
  it('the server answer is the truth, and nothing about the switch is kept in the browser', async () => {
    api.hikuDigestOptIn.mockResolvedValueOnce({ conversation_id: CID, digest_opt_in: false });
    expect(await saveDigestOptIn(CID, true)).toEqual({ ok: true, optIn: false });
    expect(api.hikuDigestOptIn).toHaveBeenCalledWith(CID, true);
    api.hikuDigestOptIn.mockResolvedValueOnce({ conversation_id: CID, digest_opt_in: true });
    expect(await saveDigestOptIn(CID, true)).toEqual({ ok: true, optIn: true });
    expect(Object.keys(window.localStorage).filter((k) => k.includes('opt-in'))).toEqual([]);
  });

  it('a failure (a 404 included) is returned, nothing else changes', async () => {
    api.hikuDigestOptIn.mockRejectedValueOnce(new ApiError('not_found', 404, 'not_found'));
    const failed = await saveDigestOptIn(CID, true);
    expect(failed.ok).toBe(false);
    api.hikuDigest.mockResolvedValue({ posted: false, reason: 'too_early' });
    await askDigest(CID, MORNING);
    expect(api.hikuDigest).toHaveBeenCalledTimes(1);
  });
});

describe('digest: asking for it', () => {
  it('posted: true is reported and settles the day; the next IST day asks again', async () => {
    api.hikuDigest.mockResolvedValue({ posted: true, message: { seq: 9 } });
    expect(await askDigest(CID, MORNING)).toBe(true);
    expect(await askDigest(CID, LATE)).toBe(false);
    expect(api.hikuDigest).toHaveBeenCalledTimes(1);
    await askDigest(CID, NEXT);
    expect(api.hikuDigest).toHaveBeenCalledTimes(2);
  });

  for (const reason of ['not_due', 'nothing_to_report', 'not_posted']) {
    it(`posted: false (${reason}) is ignored and settles the day`, async () => {
      api.hikuDigest.mockResolvedValue({ posted: false, reason });
      expect(await askDigest(CID, MORNING)).toBe(false);
      expect(await askDigest(CID, LATE)).toBe(false);
      expect(api.hikuDigest).toHaveBeenCalledTimes(1);
    });
  }

  for (const reason of ['too_early', 'unavailable', 'switched_off']) {
    it(`posted: false (${reason}) is ignored and asked again on a later opening`, async () => {
      api.hikuDigest.mockResolvedValue({ posted: false, reason });
      expect(await askDigest(CID, MORNING)).toBe(false);
      expect(await askDigest(CID, LATE)).toBe(false);
      expect(api.hikuDigest).toHaveBeenCalledTimes(2);
    });
  }

  it('a failure (no answer, a 404) is swallowed and settles nothing', async () => {
    api.hikuDigest.mockRejectedValueOnce(new ApiError('Could not reach the server.', 0));
    expect(await askDigest(CID, MORNING)).toBe(false);
    api.hikuDigest.mockRejectedValueOnce(new ApiError('not_found', 404, 'not_found'));
    expect(await askDigest(CID, MORNING)).toBe(false);
    api.hikuDigest.mockResolvedValueOnce({ posted: false, reason: 'not_due' });
    expect(await askDigest(CID, MORNING)).toBe(false);
    expect(api.hikuDigest).toHaveBeenCalledTimes(3);
  });

  it('storage blocked: the day is kept in the page memory, nothing throws', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    api.hikuDigest.mockResolvedValue({ posted: true, message: { seq: 2 } });
    expect(await askDigest(CID, MORNING)).toBe(true);
    expect(await askDigest(CID, LATE)).toBe(false);
    expect(api.hikuDigest).toHaveBeenCalledTimes(1);
    api.hikuDigestOptIn.mockResolvedValue({ conversation_id: CID, digest_opt_in: true });
    await expect(saveDigestOptIn(CID, true)).resolves.toEqual({ ok: true, optIn: true });
  });

  it('switching on later the same day lets today be asked again', async () => {
    api.hikuDigest.mockResolvedValue({ posted: false, reason: 'not_due' });
    await askDigest(CID, MORNING);
    api.hikuDigestOptIn.mockResolvedValue({ conversation_id: CID, digest_opt_in: true });
    await saveDigestOptIn(CID, true);
    await askDigest(CID, MORNING);
    expect(api.hikuDigest).toHaveBeenCalledTimes(2);
  });
});

describe('digest: on opening a chat', () => {
  it('asks once per opening when the switch is on and the chat is ready; a posted digest reads the chat', async () => {
    api.hikuDigest.mockResolvedValue({ posted: true, message: { seq: 4 } });
    const onPosted = vi.fn();
    const { rerender } = renderHook(({ ready, optIn }) => useDigestOnOpen(CID, ready, optIn, onPosted), {
      initialProps: { ready: false, optIn: true },
    });
    expect(api.hikuDigest).not.toHaveBeenCalled();
    rerender({ ready: true, optIn: true });
    await waitFor(() => expect(onPosted).toHaveBeenCalledTimes(1));
    rerender({ ready: true, optIn: true });
    rerender({ ready: false, optIn: true });
    rerender({ ready: true, optIn: true });
    expect(api.hikuDigest).toHaveBeenCalledTimes(1);
  });

  it('one ask per opening even when the server never settles the day (the opening guard alone)', async () => {
    api.hikuDigest.mockResolvedValue({ posted: false, reason: 'too_early' });
    const { rerender } = renderHook(({ ready, optIn }) => useDigestOnOpen(CID, ready, optIn, vi.fn()), {
      initialProps: { ready: true, optIn: true },
    });
    await waitFor(() => expect(api.hikuDigest).toHaveBeenCalledTimes(1));
    rerender({ ready: false, optIn: true });
    rerender({ ready: true, optIn: true });
    rerender({ ready: true, optIn: false });
    rerender({ ready: true, optIn: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(api.hikuDigest).toHaveBeenCalledTimes(1);
  });

  it('asks nothing while the switch is off, or with no chat', () => {
    renderHook(() => useDigestOnOpen(CID, true, false, vi.fn()));
    renderHook(() => useDigestOnOpen(null, true, true, vi.fn()));
    expect(api.hikuDigest).not.toHaveBeenCalled();
  });
});
