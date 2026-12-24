/**
 * M060: the accent scorer's HTTP client (client.ts) against a local fake NDJSON server: heartbeats then the result,
 * the silence and first-line limits, busy (429), 401, a malformed line, a wrong model version or key, an abort, the
 * line limit in UTF-8 bytes, long garbage streams, whether each failure came after the 200 (`accepted`), and what the
 * request carries (bearer, body, no redirect followed).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { AccentScorerClient, parseResultLine } from '../client.js';
import { ACCENT_MODEL_VERSION } from '../reader.js';

const TOKEN = 't'.repeat(40);
const KEY = 'a'.repeat(64);
const URLS = ['https://storage.example.test/storage/v1/object/sign/recordings_v2/phone-x-egress.mp3?token=1'];

type Script = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;
let script: Script = (_req, res) => res.end();
const seen: Array<{ headers: http.IncomingHttpHeaders; body: string; url: string | undefined }> = [];
let server: http.Server;
let origin = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ headers: req.headers, body, url: req.url });
      script(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const result = (extra: Record<string, unknown> = {}) => JSON.stringify({
  type: 'result', key: KEY, model_version: ACCENT_MODEL_VERSION, status: 'ok', score: 0.512, speech_seconds: 142.5, calls: 2, code: null, ...extra,
});
const ndjson = (res: http.ServerResponse) => res.writeHead(200, { 'content-type': 'application/x-ndjson' });
const client = (extra: Partial<ConstructorParameters<typeof AccentScorerClient>[0]> = {}) =>
  new AccentScorerClient({ url: origin, token: TOKEN, firstLineMs: 1_000, silenceMs: 300, wallMs: 3_000, ...extra });

describe('the request', () => {
  it('POSTs /v1/score with the bearer token and {key, urls}', async () => {
    seen.length = 0;
    script = (_req, res) => { ndjson(res); res.end(`${result()}\n`); };
    const out = await client().score(KEY, URLS);
    expect(out).toEqual({ kind: 'result', result: { status: 'ok', score: 0.512, speechSeconds: 142.5, calls: 2, code: null } });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe('/v1/score');
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]!.headers.accept).toBe('application/x-ndjson');
    expect(JSON.parse(seen[0]!.body)).toEqual({ key: KEY, urls: URLS });
  });

  it('does not follow a redirect', async () => {
    script = (_req, res) => { res.writeHead(302, { location: 'http://elsewhere.example.test/' }); res.end(); };
    expect(await client().score(KEY, URLS)).toEqual({ kind: 'failure', failure: 'connection', accepted: false });
  });

  it('refuses no URL or more than six without calling', async () => {
    seen.length = 0;
    expect(await client().score(KEY, [])).toEqual({ kind: 'failure', failure: 'bad_request', accepted: false });
    expect(await client().score(KEY, Array(7).fill(URLS[0]))).toEqual({ kind: 'failure', failure: 'bad_request', accepted: false });
    expect(seen).toHaveLength(0);
  });

  it('refuses a bad URL or a short token at construction', () => {
    expect(() => new AccentScorerClient({ url: 'ftp://h', token: TOKEN })).toThrow('accent_scorer_url_invalid');
    expect(() => new AccentScorerClient({ url: origin, token: 'short' })).toThrow('accent_scorer_token_invalid');
  });
});

describe('the stream', () => {
  it('heartbeats, then the result (heartbeats keep a slow job alive past the silence limit)', async () => {
    script = (_req, res) => {
      ndjson(res);
      let n = 0;
      const t = setInterval(() => {
        n += 1;
        if (n <= 4) res.write('{"type":"hb"}\n');
        else { clearInterval(t); res.end(`${result({ status: 'too_short', score: null, speech_seconds: 12, calls: 1 })}\n`); }
      }, 150);
    };
    expect(await client().score(KEY, URLS)).toEqual({
      kind: 'result', result: { status: 'too_short', score: null, speechSeconds: 12, calls: 1, code: null },
    });
  });

  it('a result split across chunks, other line types ignored', async () => {
    script = (_req, res) => {
      ndjson(res);
      const line = result({ status: 'failed', score: null, code: 'download_failed' });
      res.write('{"type":"hb"}\n{"type":"progress","x":1}\n');
      res.write(line.slice(0, 20));
      setTimeout(() => res.end(`${line.slice(20)}\n`), 50);
    };
    expect(await client().score(KEY, URLS)).toEqual({
      kind: 'result', result: { status: 'failed', score: null, speechSeconds: 142.5, calls: 2, code: 'download_failed' },
    });
  });

  it('silence after the first line: a dead stream', async () => {
    script = (_req, res) => { ndjson(res); res.write('{"type":"hb"}\n'); };
    const t0 = Date.now();
    expect(await client().score(KEY, URLS)).toEqual({ kind: 'failure', failure: 'silence', accepted: true });
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it('no first line within the first-line limit', async () => {
    script = (_req, res) => { ndjson(res); };
    expect(await client({ firstLineMs: 400, silenceMs: 5_000 }).score(KEY, URLS)).toMatchObject({ kind: 'failure', failure: 'first_line_timeout' });
  });

  it('no response at all within the first-line limit', async () => {
    script = () => undefined;
    expect(await client({ firstLineMs: 400 }).score(KEY, URLS)).toEqual({ kind: 'failure', failure: 'first_line_timeout', accepted: false });
  });

  it('the wall limit ends a stream that keeps beating', async () => {
    script = (_req, res) => {
      ndjson(res);
      const t = setInterval(() => res.write('{"type":"hb"}\n'), 50);
      res.on('close', () => clearInterval(t));
    };
    expect(await client({ wallMs: 600 }).score(KEY, URLS)).toEqual({ kind: 'failure', failure: 'wall_timeout', accepted: true });
  });

  it('a stream that ends without a result', async () => {
    script = (_req, res) => { ndjson(res); res.end('{"type":"hb"}\n'); };
    expect(await client().score(KEY, URLS)).toEqual({ kind: 'failure', failure: 'no_result', accepted: true });
  });

  it('the line limit counts UTF-8 bytes: a heartbeat under 64 Ki characters but over 64 KiB is refused', async () => {
    const pad = '\u00e9'.repeat(40_000); // 40,000 characters, 80,000 bytes
    script = (_req, res) => { ndjson(res); res.write(`{"type":"hb","pad":"${pad}"}\n`); res.end(`${result()}\n`); };
    expect(await client().score(KEY, URLS)).toEqual({ kind: 'failure', failure: 'bad_response', accepted: true });
    // The same characters in ASCII (40,000 bytes) pass as a heartbeat.
    script = (_req, res) => { ndjson(res); res.write(`{"type":"hb","pad":"${'e'.repeat(40_000)}"}\n`); res.end(`${result()}\n`); };
    expect((await client().score(KEY, URLS)).kind).toBe('result');
  });

  it('a long stream of garbage with no newline is cut at 64 KiB, long before the wall limit', async () => {
    script = (_req, res) => {
      ndjson(res);
      const t = setInterval(() => res.write('z'.repeat(8_192)), 5);
      res.on('close', () => clearInterval(t));
    };
    const t0 = Date.now();
    expect(await client({ wallMs: 10_000 }).score(KEY, URLS)).toEqual({ kind: 'failure', failure: 'bad_response', accepted: true });
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it('a long stream of garbage lines: refused at the first one', async () => {
    script = (_req, res) => {
      ndjson(res);
      const t = setInterval(() => res.write('<html>garbage</html>\n'), 5);
      res.on('close', () => clearInterval(t));
    };
    expect(await client({ wallMs: 10_000 }).score(KEY, URLS)).toEqual({ kind: 'failure', failure: 'bad_response', accepted: true });
  });

  it('a malformed line, a wrong model version, a wrong key: bad_response', async () => {
    for (const line of ['not json', result({ model_version: 'xlsr16-s2-p5-v2' }), result({ key: 'b'.repeat(64) }),
      result({ status: 'great' }), result({ score: null }), result({ status: 'too_short', score: 0.5 }),
      result({ code: 'free text from the service' }), result({ calls: 9 }), result({ speech_seconds: -1 }), '[1,2]']) {
      script = (_req, res) => { ndjson(res); res.end(`${line}\n`); };
      expect(await client().score(KEY, URLS), line).toEqual({ kind: 'failure', failure: 'bad_response', accepted: true });
    }
  });
});

describe('statuses', () => {
  it.each([
    [429, { kind: 'busy' }],
    [401, { kind: 'failure', failure: 'unauthorized', accepted: false }],
    [400, { kind: 'failure', failure: 'bad_request', accepted: false }],
    [500, { kind: 'failure', failure: 'http_error', accepted: false }],
    [503, { kind: 'failure', failure: 'http_error', accepted: false }],
  ])('%s is %j', async (status, expected) => {
    script = (_req, res) => { res.writeHead(status, { 'retry-after': '30' }); res.end('{"code":"busy"}'); };
    expect(await client().score(KEY, URLS)).toEqual(expected);
  });

  it('a refused connection', async () => {
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    expect(await new AccentScorerClient({ url: `http://127.0.0.1:${port}`, token: TOKEN }).score(KEY, URLS))
      .toEqual({ kind: 'failure', failure: 'connection', accepted: false });
  });
});

describe('abort', () => {
  it('an abort mid-stream ends the request at once', async () => {
    script = (_req, res) => {
      ndjson(res);
      const t = setInterval(() => res.write('{"type":"hb"}\n'), 50);
      res.on('close', () => clearInterval(t));
    };
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const t0 = Date.now();
    expect(await client({ wallMs: 10_000 }).score(KEY, URLS, ac.signal)).toEqual({ kind: 'failure', failure: 'aborted', accepted: true });
    expect(Date.now() - t0).toBeLessThan(1_500);
  });

  it('an abort before the call sends nothing', async () => {
    seen.length = 0;
    const ac = new AbortController();
    ac.abort();
    expect(await client().score(KEY, URLS, ac.signal)).toEqual({ kind: 'failure', failure: 'aborted', accepted: false });
    expect(seen).toHaveLength(0);
  });
});

describe('parseResultLine', () => {
  it('accepts every status with its shape, and a known code with ok (a cap applied)', () => {
    const base = { type: 'result', key: KEY, model_version: ACCENT_MODEL_VERSION };
    expect(parseResultLine({ ...base, status: 'ok', score: -0.2, speech_seconds: null, calls: null, code: 'too_long' }, KEY, ACCENT_MODEL_VERSION))
      .toEqual({ status: 'ok', score: -0.2, speechSeconds: null, calls: null, code: 'too_long' });
    expect(parseResultLine({ ...base, status: 'unusable', score: null, code: 'mono_or_empty' }, KEY, ACCENT_MODEL_VERSION))
      .toEqual({ status: 'unusable', score: null, speechSeconds: null, calls: null, code: 'mono_or_empty' });
    expect(parseResultLine({ ...base, status: 'ok', score: Number.NaN }, KEY, ACCENT_MODEL_VERSION)).toBeNull();
    expect(parseResultLine({ ...base, status: 'ok', score: 1e6 }, KEY, ACCENT_MODEL_VERSION)).toBeNull();
  });
});
