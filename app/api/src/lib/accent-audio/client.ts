/**
 * lib/accent-audio/client.ts — the HTTP client of the accent scorer service (M060, the fixed contract).
 *
 * REQUEST. `POST <origin>/v1/score`, `Authorization: Bearer <token>`, body `{"key": <opaque>, "urls": [...]}` for
 * ONE candidate (1 to 6 signed recording links, oldest call first). The key is the recordings key (a hash of the
 * attempt ids), never a candidate id. Redirects are refused.
 *
 * RESPONSE. `200 application/x-ndjson`: `{"type":"hb"}` lines at least every 10 s from the moment the job is
 * accepted (also while the model loads), then exactly one `{"type":"result", key, model_version, status, score,
 * speech_seconds, calls, code}` line. Other line types are ignored. `429` (one job at a time) is `busy`, not a
 * failure; `401`, `400`, any other status, a transport error, a timeout or a malformed answer is a failure. Every
 * failure says whether the scorer had already answered 200 (`accepted`): the runtime stores a failure only then.
 *
 * LIMITS. Time to the first line (connect, a cold start of the machine and the model load): 90 s. After that, no
 * line for 35 s is a dead stream. Whole request: 270 s. Lines over 64 KiB (UTF-8 bytes) are refused. An AbortSignal (the
 * runtime's stop) ends the request at once.
 *
 * STRICT RESULT. type `result`; key equal to ours; model_version equal to ours; status in the four; score a finite
 * number for `ok` and null otherwise; speech_seconds null or a finite number in 0..100000; calls null or an integer
 * in 0..6; code null or one of the fixed codes. Anything else is `bad_response`.
 *
 * NEVER LOGGED. This module logs nothing; it returns fixed codes. The URL, the token, the links and the key never
 * leave it except in the request itself.
 */
import { ACCENT_MODEL_VERSION, type AccentStatus } from './reader.js';

export const SCORER_CODES = [
  'download_failed', 'not_allowed_url', 'too_large', 'too_long', 'decode_failed', 'mono_or_empty', 'timeout', 'internal',
] as const;
export type ScorerCode = (typeof SCORER_CODES)[number];

const STATUSES: readonly AccentStatus[] = ['ok', 'too_short', 'unusable', 'failed'];

export const SCORER_FIRST_LINE_MS = 90_000;
export const SCORER_SILENCE_MS = 35_000;
export const SCORER_WALL_MS = 270_000;
export const SCORER_MAX_LINE_BYTES = 64 * 1024;
export const SCORER_MAX_URLS = 6;

export interface ScorerResult {
  status: AccentStatus;
  score: number | null;
  speechSeconds: number | null;
  calls: number | null;
  code: ScorerCode | null;
}

export type ScorerFailure =
  | 'unauthorized'
  | 'bad_request'
  | 'http_error'
  | 'connection'
  | 'first_line_timeout'
  | 'silence'
  | 'wall_timeout'
  | 'bad_response'
  | 'no_result'
  | 'aborted';

export type ScoreOutcome =
  | { kind: 'result'; result: ScorerResult }
  | { kind: 'busy' }
  /** `accepted`: the scorer had answered 200 (it took the job) before the failure. */
  | { kind: 'failure'; failure: ScorerFailure; accepted: boolean };

export interface AccentScorerClientOptions {
  /** The scorer's plain origin (config.ts validated it). */
  url: string;
  token: string;
  firstLineMs?: number;
  silenceMs?: number;
  wallMs?: number;
  modelVersion?: string;
  fetchImpl?: typeof fetch;
}

export interface AccentScorer {
  score(key: string, urls: readonly string[], signal?: AbortSignal): Promise<ScoreOutcome>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
/** The UTF-8 size of a line: the limit counts bytes, not characters. */
const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8');

/** The result line, checked strictly against the contract; null when anything is off. */
export function parseResultLine(value: unknown, key: string, modelVersion: string): ScorerResult | null {
  if (!isRecord(value) || value.type !== 'result') return null;
  if (value.key !== key || value.model_version !== modelVersion) return null;
  const status = STATUSES.find((s) => s === value.status);
  if (!status) return null;
  let score: number | null = null;
  if (status === 'ok') {
    if (!finite(value.score) || Math.abs(value.score) >= 1000) return null;
    score = value.score;
  } else if (value.score !== null && value.score !== undefined) {
    return null;
  }
  let speechSeconds: number | null = null;
  if (value.speech_seconds !== null && value.speech_seconds !== undefined) {
    if (!finite(value.speech_seconds) || value.speech_seconds < 0 || value.speech_seconds > 100_000) return null;
    speechSeconds = value.speech_seconds;
  }
  let calls: number | null = null;
  if (value.calls !== null && value.calls !== undefined) {
    if (!Number.isInteger(value.calls) || (value.calls as number) < 0 || (value.calls as number) > SCORER_MAX_URLS) return null;
    calls = value.calls as number;
  }
  let code: ScorerCode | null = null;
  if (value.code !== null && value.code !== undefined) {
    const c = SCORER_CODES.find((x) => x === value.code);
    if (!c) return null;
    code = c;
  }
  return { status, score, speechSeconds, calls, code };
}

export class AccentScorerClient implements AccentScorer {
  private readonly url: string;
  private readonly token: string;
  private readonly firstLineMs: number;
  private readonly silenceMs: number;
  private readonly wallMs: number;
  private readonly modelVersion: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AccentScorerClientOptions) {
    const url = new URL(options.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('accent_scorer_url_invalid');
    if (typeof options.token !== 'string' || options.token.length < 32) throw new Error('accent_scorer_token_invalid');
    this.url = url.origin;
    this.token = options.token;
    this.firstLineMs = options.firstLineMs ?? SCORER_FIRST_LINE_MS;
    this.silenceMs = options.silenceMs ?? SCORER_SILENCE_MS;
    this.wallMs = options.wallMs ?? SCORER_WALL_MS;
    this.modelVersion = options.modelVersion ?? ACCENT_MODEL_VERSION;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async score(key: string, urls: readonly string[], signal?: AbortSignal): Promise<ScoreOutcome> {
    let accepted = false;
    const failure = (f: ScorerFailure): ScoreOutcome => ({ kind: 'failure', failure: f, accepted });
    if (signal?.aborted) return failure('aborted');
    if (typeof key !== 'string' || key === '' || urls.length < 1 || urls.length > SCORER_MAX_URLS) return failure('bad_request');

    const controller = new AbortController();
    let why: 'wall' | 'first_line' | 'silence' | 'aborted' | null = null;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    const stop = (reason: NonNullable<typeof why>) => {
      why ??= reason;
      controller.abort();
      void reader?.cancel().catch(() => undefined);
    };
    const wall = setTimeout(() => stop('wall'), this.wallMs);
    let idle = setTimeout(() => stop('first_line'), this.firstLineMs);
    const onAbort = () => stop('aborted');
    signal?.addEventListener('abort', onAbort, { once: true });
    const transport = (): ScoreOutcome => (why === 'aborted' || signal?.aborted ? failure('aborted')
      : why === 'wall' ? failure('wall_timeout')
        : why === 'first_line' ? failure('first_line_timeout')
          : why === 'silence' ? failure('silence')
            : failure('connection'));
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(`${this.url}/v1/score`, {
          method: 'POST',
          headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json', accept: 'application/x-ndjson' },
          body: JSON.stringify({ key, urls: [...urls] }),
          signal: controller.signal,
          redirect: 'error',
        });
      } catch {
        return transport();
      }
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        if (why) return transport();
        if (response.status === 429) return { kind: 'busy' };
        if (response.status === 401) return failure('unauthorized');
        if (response.status === 400) return failure('bad_request');
        return failure('http_error');
      }
      accepted = true;
      if (!response.body) return failure('bad_response');
      reader = response.body.getReader();
      if (why) return transport();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch {
          return transport();
        }
        if (why) return transport();
        if (chunk.done) {
          buffer += decoder.decode();
          // A last line without its newline still counts.
          if (buffer.trim() !== '') {
            const last = this.line(buffer, key);
            if (last) return last.kind === 'failure' ? failure(last.failure) : last;
          }
          return failure('no_result');
        }
        buffer += decoder.decode(chunk.value, { stream: true });
        for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
          const text = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (text.trim() === '') continue;
          // Any line (a heartbeat included) proves the stream alive: the silence limit starts again.
          clearTimeout(idle);
          idle = setTimeout(() => stop('silence'), this.silenceMs);
          const out = this.line(text, key);
          if (out) {
            await reader.cancel().catch(() => undefined);
            return out.kind === 'failure' ? failure(out.failure) : out;
          }
        }
        if (byteLength(buffer) > SCORER_MAX_LINE_BYTES) {
          await reader.cancel().catch(() => undefined);
          return failure('bad_response');
        }
      }
    } finally {
      clearTimeout(wall);
      clearTimeout(idle);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** One NDJSON line: null for a heartbeat or another type, the outcome for a result (or a malformed line). */
  private line(text: string, key: string): ScoreOutcome | null {
    if (byteLength(text) > SCORER_MAX_LINE_BYTES) return { kind: 'failure', failure: 'bad_response', accepted: true };
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return { kind: 'failure', failure: 'bad_response', accepted: true };
    }
    if (!isRecord(value) || typeof value.type !== 'string') return { kind: 'failure', failure: 'bad_response', accepted: true };
    if (value.type !== 'result') return null;
    const result = parseResultLine(value, key, this.modelVersion);
    return result ? { kind: 'result', result } : { kind: 'failure', failure: 'bad_response', accepted: true };
  }
}
