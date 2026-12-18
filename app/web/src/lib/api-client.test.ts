import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./supabase', () => ({
  supabase: {
    auth: {
      getSession: vi.fn().mockResolvedValue({ data: { session: null } }),
    },
  },
}));

import { ApiError, apiClient, dispositionFilename } from './api-client';

describe('apiClient error parsing', () => {
  beforeEach(() => {
    (globalThis as any).__resetNetworkCount?.();
  });

  it('uses nested error.message instead of rendering [object Object]', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ error: { type: 'maintenance_mode', message: 'Service temporarily unavailable' } }),
      { status: 503, statusText: 'Service Unavailable', headers: { 'content-type': 'application/json' } },
    )) as unknown as typeof fetch;

    await expect(apiClient.request('/api/admin/sessions')).rejects.toMatchObject({
      name: 'ApiError',
      status: 503,
      message: 'Service temporarily unavailable',
    } satisfies Partial<ApiError>);
    (globalThis as any).__resetNetworkCount?.();
  });

  it('falls back to nested error.type when message is absent', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ error: { type: 'quota_exceeded' } }),
      { status: 429, statusText: 'Too Many Requests', headers: { 'content-type': 'application/json' } },
    )) as unknown as typeof fetch;

    await expect(apiClient.request('/api/admin/sessions')).rejects.toMatchObject({
      status: 429,
      message: 'quota_exceeded',
    });
    (globalThis as any).__resetNetworkCount?.();
  });

  it('keeps the field a refusal names (M044), and only a short dotted name', async () => {
    const refuse = (body: unknown) =>
      vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status: 400, statusText: 'Bad Request', headers: { 'content-type': 'application/json' } }));
    globalThis.fetch = refuse({ error: 'invalid_r1_settings', field: 'integrity_rules.face_absent.thresholds.absent_s' }) as unknown as typeof fetch;
    await expect(apiClient.request('/api/admin/r1/settings', { method: 'PUT', body: '{}' })).rejects.toMatchObject({
      status: 400,
      code: 'invalid_r1_settings',
      field: 'integrity_rules.face_absent.thresholds.absent_s',
    });
    for (const field of ['<script>', 'a b', 7, null]) {
      globalThis.fetch = refuse({ error: 'invalid_r1_settings', field }) as unknown as typeof fetch;
      await expect(apiClient.request('/api/admin/r1/settings')).rejects.toMatchObject({ field: null });
    }
    expect(new ApiError('x', 500).field).toBeNull();
    (globalThis as any).__resetNetworkCount?.();
  });

  it('reads the code of an {error: {code, message}} envelope (M047), identifier-like only', async () => {
    const refuse = (body: unknown) =>
      vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status: 409, statusText: 'Conflict', headers: { 'content-type': 'application/json' } }));
    globalThis.fetch = refuse({ error: { code: 'busy_user', message: 'Fixed server words.' } }) as unknown as typeof fetch;
    await expect(apiClient.request('/api/hiku/conversations/x/messages')).rejects.toMatchObject({ status: 409, code: 'busy_user', message: 'Fixed server words.' });
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: 'poll_cap' } }), {
      status: 429, statusText: 'Too Many Requests', headers: { 'content-type': 'application/json', 'Retry-After': '4' },
    })) as unknown as typeof fetch;
    await expect(apiClient.request('/api/hiku/conversations/x/events')).rejects.toMatchObject({ status: 429, retryAfterMs: 4000 });
    // The scanner's status as error.reason (the Hiku upload): kept when identifier-like, else null.
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: 'not_clean', reason: 'infected', message: 'm' } }), {
      status: 422, statusText: 'Unprocessable Entity', headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
    await expect(apiClient.request('/api/hiku/conversations/x/attachments')).rejects.toMatchObject({ status: 422, code: 'not_clean', reason: 'infected' });
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: 'not_clean', reason: '<img src=x>' } }), {
      status: 422, statusText: 'Unprocessable Entity', headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
    await expect(apiClient.request('/api/hiku/conversations/x/attachments')).rejects.toMatchObject({ code: 'not_clean', reason: null });
    globalThis.fetch = refuse({ error: { code: 'not a code' } }) as unknown as typeof fetch;
    await expect(apiClient.request('/api/hiku/health')).rejects.toMatchObject({ code: null, message: '409 Conflict' });
    (globalThis as any).__resetNetworkCount?.();
  });

  it('keeps the keys a refusal names (M045), identifier-like strings only', async () => {
    const refuse = (body: unknown) =>
      vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status: 422, statusText: 'Unprocessable Entity', headers: { 'content-type': 'application/json' } }));
    globalThis.fetch = refuse({ error: 'unsupported_filter', keys: ['rubric_group', '<b>', 7] }) as unknown as typeof fetch;
    await expect(apiClient.request('/api/candidates/facets')).rejects.toMatchObject({ status: 422, code: 'unsupported_filter', keys: ['rubric_group'] });
    globalThis.fetch = refuse({ error: 'unsupported_filter' }) as unknown as typeof fetch;
    await expect(apiClient.request('/api/candidates/facets')).rejects.toMatchObject({ keys: null });
    expect(new ApiError('x', 500).keys).toBeNull();
    (globalThis as any).__resetNetworkCount?.();
  });

  it('M052: keeps the refusal code next to a bare error, identifier-like only; nothing else changes', async () => {
    const refuse = (body: unknown) =>
      vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status: 422, statusText: 'Unprocessable Entity', headers: { 'content-type': 'application/json' } }));
    globalThis.fetch = refuse({ error: 'refused', code: 'too_many' }) as unknown as typeof fetch;
    await expect(apiClient.request('/api/whatsapp/answers')).rejects.toMatchObject({ status: 422, code: 'refused', refusal: 'too_many' });
    globalThis.fetch = refuse({ error: 'refused', code: '<b>x</b>' }) as unknown as typeof fetch;
    await expect(apiClient.request('/api/whatsapp/answers')).rejects.toMatchObject({ code: 'refused', refusal: null });
    globalThis.fetch = refuse({ error: { code: 'not_clean' } }) as unknown as typeof fetch;
    await expect(apiClient.request('/api/hiku/health')).rejects.toMatchObject({ code: 'not_clean', refusal: null });
    expect(new ApiError('x', 500).refusal).toBeNull();
    (globalThis as any).__resetNetworkCount?.();
  });
});

describe('apiClient file downloads (Ask Hiku report CSV)', () => {
  it('reads the file name from Content-Disposition, plain or RFC 5987, never a path', () => {
    expect(dispositionFilename('attachment; filename="hiku-report-9b7e.csv"')).toBe('hiku-report-9b7e.csv');
    expect(dispositionFilename('attachment; filename=report.csv')).toBe('report.csv');
    expect(dispositionFilename("attachment; filename*=UTF-8''r%C3%A9port.csv")).toBe(`r${String.fromCharCode(0xe9)}port.csv`);
    expect(dispositionFilename('attachment; filename="../../etc/passwd"')).toBe('passwd');
    expect(dispositionFilename('attachment; filename=".."')).toBeNull();
    expect(dispositionFilename('attachment')).toBeNull();
    expect(dispositionFilename(null)).toBeNull();
  });

  it('returns the body and the server file name; an error answer is an ApiError', async () => {
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response('report,scope\n', { status: 200, headers: { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="hiku-report-1.csv"' } }),
    ).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'not_found' } }), { status: 404, headers: { 'content-type': 'application/json' } }),
    ) as unknown as typeof fetch;
    const file = await apiClient.requestFile('/api/hiku/reports/1/export?format=csv');
    expect(file.filename).toBe('hiku-report-1.csv');
    expect(await file.blob.text()).toBe('report,scope\n');
    await expect(apiClient.requestFile('/api/hiku/reports/1/export?format=csv')).rejects.toMatchObject({ status: 404, code: 'not_found' });
    (globalThis as any).__resetNetworkCount?.();
  });
});
