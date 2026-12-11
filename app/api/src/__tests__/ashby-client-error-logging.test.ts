/**
 * M045 S1: a refused Ashby call names Ashby's error code in ONE log line.
 *
 * From 2026-12-01 the reconcile logged `schema: application.list,
 * error_category: logical_failure, http_status: 200` once a minute for ten days
 * and nobody could tell WHICH refusal it was: the code was extracted into the
 * error and never logged. The failure line now carries `error_type` = the first
 * sanitized endpoint code. These tests pin that, and that nothing else of the
 * answer (a sync token, a cursor, a message) can reach a log line.
 *
 * Zero network: the transport is scripted. Made-up values only.
 */
import { describe, it, expect } from 'vitest';
import {
  AshbyClient,
  AshbyError,
  createMetadataLogger,
  type AshbyTransportResponse,
  type AshbyLogRecord,
} from '../integrations/ashby/index.js';
import { loggableEndpointCode } from '../integrations/ashby/client.js';

function res(status: number, body: string): AshbyTransportResponse {
  return { status, ok: status >= 200 && status < 300, headers: { get: () => null }, text: async () => body };
}

// Token- and cursor-shaped canaries: long enough and mixed enough that a leak is unmistakable,
// but low-entropy and hyphenated so the repository secret scanner does not flag this file.
const TOKEN_CANARY = 'canary-sync-token-do-not-log-0001';
const CURSOR_CANARY = 'canary-cursor-do-not-log-0002';
const MESSAGE_CANARY = 'Canary message: the sync token canary-sync-token-do-not-log-0001 is too old';

function client(body: string, status = 200) {
  const records: AshbyLogRecord[] = [];
  const c = new AshbyClient({
    apiKey: 'synthetic-key',
    transport: async () => res(status, body),
    random: () => 0.5,
    sleep: async () => {},
    maxAttempts: 1,
    logger: { event: (r) => records.push(r) },
  });
  return { c, records };
}

/** Capture what the repository logger actually writes for a set of client records. */
function emitted(records: AshbyLogRecord[]): string[] {
  const lines: string[] = [];
  const origOut = process.stdout.write;
  const origWarn = console.warn;
  process.stdout.write = ((s: string | Uint8Array) => { lines.push(String(s)); return true; }) as typeof process.stdout.write;
  console.warn = ((s?: unknown) => { lines.push(String(s)); }) as typeof console.warn;
  try {
    const logger = createMetadataLogger('ashby-runtime');
    for (const r of records) logger.event(r);
  } finally {
    process.stdout.write = origOut;
    console.warn = origWarn;
  }
  return lines;
}

describe('error_type on a refused call', () => {
  it.each(['incremental_sync_too_large', 'sync_token_invalid', 'sync_token_expired'])(
    'a 200 success:false names %s and nothing else of the answer',
    async (code) => {
      const body = JSON.stringify({
        success: false,
        errors: [code, MESSAGE_CANARY],
        errorInfo: { code, message: MESSAGE_CANARY, requestId: 'req-canary' },
        syncToken: TOKEN_CANARY,
        nextCursor: CURSOR_CANARY,
      });
      const { c, records } = client(body);
      const err = await c.applicationList({ syncToken: TOKEN_CANARY, cursor: CURSOR_CANARY }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AshbyError);
      expect((err as AshbyError).category).toBe('logical_failure');
      expect((err as AshbyError).endpointCodes[0]).toBe(code);

      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        operation: 'application.list', outcome: 'failure', category: 'logical_failure', httpStatus: 200, errorType: code,
      });

      const lines = emitted(records);
      expect(lines).toHaveLength(1);
      const line = JSON.parse(lines[0]!);
      expect(line).toMatchObject({
        level: 'warn', component: 'ashby-runtime', schema: 'application.list',
        error_category: 'logical_failure', error_type: code, http_status: 200,
      });
      const blob = lines.join('\n') + JSON.stringify(records);
      for (const canary of [TOKEN_CANARY, CURSOR_CANARY, 'Canary message', 'req-canary', 'synthetic-key']) {
        expect(blob).not.toContain(canary);
      }
    },
  );

  it('the documented object shape (errors: [{code, message}]) names the code and drops the message', async () => {
    // Ashby's incremental-limit refusal, as its "Pagination and Incremental Synchronization" page shows it.
    const body = JSON.stringify({
      success: false,
      errors: [{ code: 'incremental_sync_too_large', message: MESSAGE_CANARY }],
    });
    const { c, records } = client(body);
    const err = await c.applicationList({ syncToken: TOKEN_CANARY }).catch((e: unknown) => e);
    expect((err as AshbyError).endpointCodes).toEqual(['incremental_sync_too_large']);
    expect(records[0]!.errorType).toBe('incremental_sync_too_large');
    expect(emitted(records).join('\n') + JSON.stringify(records)).not.toContain('Canary message');
  });

  it('a permanent 4xx names its code too (missing permission vs. a dead key)', async () => {
    const { c, records } = client(JSON.stringify({ errors: ['missing_endpoint_permission'] }), 403);
    await expect(c.applicationList({ syncToken: TOKEN_CANARY })).rejects.toMatchObject({ category: 'http_client_error' });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ category: 'http_client_error', httpStatus: 403, errorType: 'missing_endpoint_permission' });
    expect(JSON.stringify(records)).not.toContain(TOKEN_CANARY);
  });

  it('a refusal with no code logs no error_type (the record keeps its old shape)', async () => {
    const { c, records } = client(JSON.stringify({ success: false }));
    await expect(c.applicationList({})).rejects.toBeInstanceOf(AshbyError);
    expect(records).toHaveLength(1);
    expect(records[0]).not.toHaveProperty('errorType');
    const line = JSON.parse(emitted(records)[0]!);
    expect(line).not.toHaveProperty('error_type');
    expect(line.error_category).toBe('logical_failure');
  });

  it('a code that is not a plain identifier is logged as unrecognized_code, never verbatim', async () => {
    // Passes the error sanitizer (safe characters, <= 64) but is not an identifier.
    const odd = '9-canary.cursor-like:value';
    const { c, records } = client(JSON.stringify({ success: false, errors: [odd] }));
    await expect(c.applicationList({})).rejects.toBeInstanceOf(AshbyError);
    expect(records[0]!.errorType).toBe('unrecognized_code');
    expect(emitted(records).join('\n')).not.toContain(odd);
  });

  it('a success carries no error_type', async () => {
    const { c, records } = client(JSON.stringify({ success: true, results: [], moreDataAvailable: false, syncToken: TOKEN_CANARY }));
    await c.applicationList({});
    expect(records).toHaveLength(1);
    expect(records[0]).not.toHaveProperty('errorType');
    expect(emitted(records).join('\n')).not.toContain(TOKEN_CANARY);
  });
});

describe('loggableEndpointCode', () => {
  it('takes the first code when it is an identifier', () => {
    expect(loggableEndpointCode(['sync_token_invalid', 'other'])).toBe('sync_token_invalid');
    expect(loggableEndpointCode(['invalidInput'])).toBe('invalidInput');
  });

  it('is undefined without codes and unrecognized_code for anything else', () => {
    expect(loggableEndpointCode([])).toBeUndefined();
    expect(loggableEndpointCode(['has-dash'])).toBe('unrecognized_code');
    expect(loggableEndpointCode(['a'.repeat(65)])).toBe('unrecognized_code');
    expect(loggableEndpointCode(['1leading_digit'])).toBe('unrecognized_code');
  });
});
