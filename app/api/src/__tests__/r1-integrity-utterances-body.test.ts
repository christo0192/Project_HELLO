/**
 * Lexy vision PR 2: the utterance route's body through the REAL mount in app.ts.
 *  - The largest body the schema accepts (20 rows of 2,000 characters) is never a 413, even in
 *    Devanagari or emoji and even with every character escaped the way Python's `json.dumps` sends
 *    it by default (`ensure_ascii`): the mount sits ahead of `/api/internal/r1` and its 64 kB parser.
 *  - A lone UTF-16 surrogate in `text` (valid JSON, refused by Postgres text) is stored as U+FFFD,
 *    never a 503 that a client would retry forever.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

const shared = vi.hoisted(() => ({ from: null as null | ((table: string) => unknown) }));
vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (table: string) => {
      if (!shared.from) throw new Error('no fake database');
      return shared.from(table);
    },
  },
  RESUME_BUCKET: 'resumes_v2',
}));

import {
  R1_INTEGRITY_UTTERANCES_BODY_LIMIT,
  r1IntegrityStoredText,
} from '../routes/r1-integrity-utterances.js';

const SECRET = 'b'.repeat(48);
const BEARER = { Authorization: `Bearer ${SECRET}` };
const PATH = '/api/internal/r1/integrity-utterances/v1/utterances';
const SESSION = '42000000-0000-4000-8000-000000000001';
const ROUND = '52000000-0000-4000-8000-000000000001';

let stored: Record<string, unknown>[] = [];

/** The two reads/writes the store makes, answered from memory. */
function fakeDb(table: string): unknown {
  const q: Record<string, unknown> = {};
  let answer: unknown = { data: [], error: null };
  for (const method of ['select', 'eq', 'limit']) q[method] = () => q;
  if (table === 'call_sessions') answer = { data: [{ id: SESSION, interview_round_id: ROUND }], error: null };
  if (table === 'r1_integrity_utterances') {
    q.upsert = (rows: Record<string, unknown>[]) => {
      stored.push(...rows);
      answer = { data: rows.map((_r, i) => ({ id: i + 1 })), error: null };
      return q;
    };
  }
  q.then = (resolve: (value: unknown) => unknown) => Promise.resolve(answer).then(resolve);
  return q;
}

/** JSON with every non-ASCII code unit escaped, as Python's `json.dumps` sends it by default. */
function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function rows(text: string) {
  return Array.from({ length: 20 }, (_v, i) => ({
    speaker: 'bot', kind: 'face_repeat', source: 'generated', episode_id: `ep-${i}`, transcript_turn_index: 500 + i, text,
    flag_id: null, spoken_at: null, played_ms: 3_600_000, interrupted: false,
  }));
}

async function realApp() {
  const { createApp } = await import('../app.js');
  return createApp({ nodeEnv: 'test', webOrigin: 'http://localhost:5173', auditSinkOverride: async () => {} } as never);
}

beforeEach(() => {
  stored = [];
  shared.from = fakeDb;
  vi.stubEnv('WORKER_CONTEXT_SECRET', SECRET);
  vi.stubEnv('R1_MEET_INTEGRITY', 'on');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('the utterance body limit fits the schema maximum', { timeout: 120_000 }, () => {
  it('is 512 kB', () => {
    expect(R1_INTEGRITY_UTTERANCES_BODY_LIMIT).toBe('512kb');
  });

  for (const [name, char] of [['Devanagari', 'क'], ['emoji', '\u{1F600}']] as const) {
    it(`20 rows of 2,000 ${name} characters, every one escaped: 200, each stored cut to 400`, async () => {
      const body = asciiJson({ session_id: SESSION, rows: rows(char.repeat(2000)) });
      expect(Buffer.byteLength(body)).toBeGreaterThan(64 * 1024);
      const answer = await request(await realApp()).post(PATH).set(BEARER).set('Content-Type', 'application/json').send(body);
      expect(answer.status).toBe(200);
      expect(answer.body).toEqual({ ok: true, inserted: 20 });
      expect(stored).toHaveLength(20);
      expect(stored.every((row) => [...String(row.text)].length === 400)).toBe(true);
    });
  }

  it('the same post raw (UTF-8, not escaped) is 200 too', async () => {
    const answer = await request(await realApp()).post(PATH).set(BEARER).send({ session_id: SESSION, rows: rows('\u{1F600}'.repeat(2000)) });
    expect(answer.status).toBe(200);
  });

  it('a body past the limit is still refused by the parser (413), having stored nothing', async () => {
    const body = JSON.stringify({ session_id: SESSION, rows: rows('w'.repeat(2000)), pad: ' '.repeat(600 * 1024) });
    const answer = await request(await realApp()).post(PATH).set(BEARER).set('Content-Type', 'application/json').send(body);
    expect(answer.status).toBe(413);
    expect(stored).toEqual([]);
  });
});

describe('lone surrogates in text are made well-formed before the insert', { timeout: 120_000 }, () => {
  it('the helper: lone high, lone low and reversed pairs become U+FFFD; real pairs are kept', () => {
    expect(r1IntegrityStoredText('a\uD800b')).toBe('a�b');
    expect(r1IntegrityStoredText('a\uDC00b')).toBe('a�b');
    expect(r1IntegrityStoredText('\uDE00\uD83D')).toBe('��');
    expect(r1IntegrityStoredText('x\uD800')).toBe('x�');
    expect(r1IntegrityStoredText('\u{1F600}ok')).toBe('\u{1F600}ok');
    expect(r1IntegrityStoredText('plain')).toBe('plain');
  });

  it('a line of 401 lone surrogates is stored as 400 U+FFFD (still cut by code point)', () => {
    expect(r1IntegrityStoredText('\uD800'.repeat(401))).toBe('�'.repeat(400));
  });

  it('through the mount: JSON "\\ud800" in text is stored as U+FFFD and answered 200', async () => {
    const body = `{"session_id":"${SESSION}","rows":[{"speaker":"bot","kind":"face_first","source":"fixed","episode_id":"e1","transcript_turn_index":7,"text":"I can\\ud800t see you"}]}`;
    const answer = await request(await realApp()).post(PATH).set(BEARER).set('Content-Type', 'application/json').send(body);
    expect(answer.status).toBe(200);
    expect(stored.map((row) => row.text)).toEqual(['I can�t see you']);
    expect(encodeURIComponent(String(stored[0]!.text))).toBeTypeOf('string'); // throws on a lone surrogate
  });
});
