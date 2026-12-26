/**
 * whatsapp/source-read.ts: one link or one uploaded file ("Sources" in Bot knowledge) read into its text.
 *
 * A link goes through the same guarded fetch as a résumé download (ashby/resume-fetch.ts): https only, public
 * addresses only, pinned, every redirect checked again, a size and a time limit. Only the link's own site is
 * allowed; no sign-in, no cookies, no script, and no link on the page is followed.
 *
 * Web page: only its text is kept, taken in the parser child, so it is not virus-scanned (S12).
 * PDF and Word: upload guard, then the virus scanner, then the parser child. The scan starts only while no other
 * scan runs, so a source never stands in front of a waiting résumé; a résumé that comes while a source is scanned
 * waits for that one scan (S38).
 *
 * Nothing is stored and nothing is logged here. The answer carries a reason code, never the address or a text.
 */
import { createHash } from 'node:crypto';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { fetchEphemeralResume, type FetchReason, type ResumeTransport } from '../ashby/resume-fetch.js';
import { createPinnedHttpsTransport, type HttpsRequestFn } from '../ashby/resume-transport.js';
import { checkFetchUrl } from '../ashby/ssrf.js';
import { ClamAvScanner, ClamScanGate, resolveScanner, sharedClamScanGate, type Scanner } from '../../lib/malware-scanner.js';
import { parseResume, ParserAssetMissingError, ParserTimeoutError } from '../../lib/resume-parser.js';
import { guardUpload, UploadGuardError } from '../../lib/upload-guard.js';

export const SOURCE_PAGE_MAX_BYTES = 5 * 1024 * 1024;
export const SOURCE_FILE_MAX_BYTES = 10 * 1024 * 1024;
/** For one try, a slow site included. */
export const SOURCE_FETCH_TIMEOUT_MS = 60_000;
/** A name that did not resolve, a broken connection, a 5xx or a time-out is tried once more after this. */
const RETRY_AFTER_MS = 3_000;
const CONNECT_TIMEOUT_MS = 10_000;
/** Under this a page is drawn by script, or a PDF holds only pictures. */
export const SOURCE_MIN_TEXT_CHARS = 200;
const FILE_MIN_TEXT_CHARS = 20;
/** 60 sections of 1,200 characters, twice: what is over the limit is cut later, by section. */
const MAX_TEXT_CHARS = 150_000;
const MAX_OUTPUT_BYTES = 2_000_000;
/** How long a file waits for a running scan before the read answers `scan_busy` (it can be tried again). */
export const SOURCE_SCAN_WAIT_MS = 120_000;
const SCAN_POLL_MS = 2_000;

export type SourceKind = 'html' | 'pdf' | 'word';

export type SourceReadCode =
  // The address
  | 'refused_address' | 'no_such_site' | 'other_site' | 'login_needed' | 'site_refused' | 'not_found' | 'site_error' | 'too_slow'
  // The document
  | 'too_big' | 'wrong_type' | 'password_protected' | 'unreadable' | 'no_text' | 'no_text_pdf'
  // The virus check
  | 'infected' | 'scan_unavailable' | 'scan_busy';

export interface SourceReadOk {
  ok: true;
  kind: SourceKind;
  /** The reader's lines (lib/source-extract.mjs), for `buildSourceText`. */
  extracted: string;
  /** The text was longer than the reader keeps: pass to `buildSourceText` as `truncated`. */
  truncated: boolean;
  bytes: number;
  sha256: string;
}
export interface SourceReadFailed {
  ok: false;
  code: SourceReadCode;
  /** Only with `other_site`: the site the address leads to, for the words shown to admins. */
  host?: string;
}
export type SourceReadResult = SourceReadOk | SourceReadFailed;

export interface SourceReadDeps {
  resolve?: (host: string) => Promise<string[]>;
  transport?: ResumeTransport;
  scanner?: Scanner;
  /** Take the one scan place, or null while a scan runs. The scanner must not wait for the same place itself. */
  tryAcquireScan?: () => (() => void) | null;
  parse?: (buffer: Buffer, type: string) => Promise<{ text: string; truncated: boolean }>;
  sleep?: (ms: number) => Promise<void>;
  scanWaitMs?: number;
}

const TYPE: Readonly<Record<SourceKind, string>> = Object.freeze({
  html: 'application/x-source-html',
  word: 'application/x-source-word',
  pdf: 'application/x-source-pdf',
});
const PDF_MIME = 'application/pdf';
const WORD_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const fail = (code: SourceReadCode, host?: string): SourceReadFailed => (host === undefined ? { ok: false, code } : { ok: false, code, host });

// ---------------------------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------------------------

/**
 * A typed or pasted address as it is stored and fetched: https added when no scheme was typed, the part after
 * `#` removed. Refused before any network: http, an IP address, a user name, another port, a name without a dot.
 */
export function normaliseSourceUrl(raw: string): { ok: true; url: string; host: string } | { ok: false; code: 'refused_address' } {
  const typed = typeof raw === 'string' ? raw.trim() : '';
  if (typed === '' || typed.length > 2_000 || /\s/.test(typed)) return { ok: false, code: 'refused_address' };
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(typed) && !/^[a-z0-9.-]+:\d/i.test(typed) ? typed : `https://${typed}`);
  } catch {
    return { ok: false, code: 'refused_address' };
  }
  url.hash = '';
  const check = checkFetchUrl(url.toString(), { allowlistEnabled: true, allowedHosts: [url.hostname] });
  if (!check.ok || !check.host.includes('.') || check.host.endsWith('.')) return { ok: false, code: 'refused_address' };
  return { ok: true, url: url.toString(), host: check.host };
}

/** The link's own host and its `www` twin. */
export function sourceHosts(host: string): string[] {
  return [host, host.startsWith('www.') ? host.slice(4) : `www.${host}`];
}

const SIGN_IN = /(?:^|[./_-])(?:accounts|login|log-in|signin|sign-in|sso|auth|oauth2?|authwall|checkpoint)(?:$|[./_?-])/i;

/** Some sites refuse a request that names no client at all. This one names no company and no person. */
const requestWithClient: HttpsRequestFn = (options, callback) => https.request(
  { ...options, headers: { ...options.headers, 'user-agent': 'Mozilla/5.0 (compatible; SourceReader/1.0)', accept: 'text/html,application/pdf;q=0.9,*/*;q=0.5' } },
  callback,
);

const resolveHost = async (host: string): Promise<string[]> => (await lookup(host, { all: true })).map((a) => a.address);

function fetchCode(reason: FetchReason, status: number): SourceReadCode {
  switch (reason) {
    case 'timeout': return 'too_slow';
    case 'too_large': return 'too_big';
    case 'http_error':
      if (status === 401 || status === 407) return 'login_needed';
      // The page exists but is not given to a program (999 is LinkedIn's own number for that).
      if (status === 403 || status === 999) return 'site_refused';
      return status === 404 || status === 410 ? 'not_found' : 'site_error';
    case 'unresolvable_host': return 'no_such_site';
    case 'redirect_budget_exceeded': case 'missing_location': case 'relative_redirect_unresolvable':
    case 'empty_body': case 'transport_error': return 'site_error';
    default: return 'refused_address';
  }
}

/** One public https page, PDF or Word file, by its address (already through `normaliseSourceUrl`, or not). */
export async function readSourceLink(address: string, deps: SourceReadDeps = {}): Promise<SourceReadResult> {
  const first = await readOnce(address, deps);
  if (first.ok || !PASSING.has(first.code)) return first;
  await (deps.sleep ?? wait)(RETRY_AFTER_MS);
  return readOnce(address, deps);
}

/** Faults that are often gone a moment later. */
const PASSING: ReadonlySet<SourceReadCode> = new Set<SourceReadCode>(['no_such_site', 'site_error', 'too_slow']);
const wait = (ms: number): Promise<void> => new Promise((done) => { setTimeout(done, ms); });

async function readOnce(address: string, deps: SourceReadDeps): Promise<SourceReadResult> {
  const link = normaliseSourceUrl(address);
  if (!link.ok) return fail(link.code);
  const hosts = sourceHosts(link.host);
  const inner = deps.transport ?? createPinnedHttpsTransport({ request: requestWithClient, connectTimeoutMs: CONNECT_TIMEOUT_MS });

  // The fetch answers with a reason only; the status and the last redirect are seen here, on the way through.
  let status = 0;
  let next = '';
  let lookupFailed = false;
  const resolve = async (host: string): Promise<string[]> => {
    try {
      return await (deps.resolve ?? resolveHost)(host);
    } catch (err) {
      // "No such name" is a wrong address (or this server is offline); anything else is a lookup that failed.
      lookupFailed = (err as { code?: unknown } | null)?.code !== 'ENOTFOUND';
      throw err;
    }
  };
  const transport: ResumeTransport = async (req) => {
    const r = await inner(req);
    status = r.kind === 'timeout' ? 0 : r.status;
    if (r.kind === 'redirect' && r.location !== null) {
      try { next = new URL(r.location, req.url).toString(); } catch { next = ''; }
    }
    return r;
  };
  const got = await fetchEphemeralResume(
    link.url,
    { allowlistEnabled: true, allowedHosts: hosts },
    { resolve, transport },
    { maxBytes: SOURCE_FILE_MAX_BYTES, timeoutMs: SOURCE_FETCH_TIMEOUT_MS, maxRedirects: 3 },
  );
  if (!got.ok) {
    const to = next === '' ? null : new URL(next);
    if (to !== null && got.hops > 0 && SIGN_IN.test(`${to.hostname}${to.pathname}`)) return fail('login_needed');
    if (got.reason === 'host_not_allowlisted' && to !== null) return fail('other_site', to.hostname.toLowerCase().slice(0, 253));
    return fail(lookupFailed ? 'site_error' : fetchCode(got.reason, status));
  }
  const kind = kindOf(got.contentType, got.bytes);
  if (kind === null) return fail('wrong_type');
  if (kind !== 'html') return readFile(got.bytes, kind, deps);
  if (got.bytes.length > SOURCE_PAGE_MAX_BYTES) return fail('too_big');
  const read = await readHtml(got.bytes, got.contentType, deps, SOURCE_MIN_TEXT_CHARS);
  // A redirect inside the site to its sign-in page, or a password box and almost no text.
  if (next !== '' && SIGN_IN.test(new URL(next).pathname) && !SIGN_IN.test(new URL(link.url).pathname)) return fail('login_needed');
  if (!read.ok && read.code === 'no_text' && PASSWORD_BOX.test(got.bytes.toString('latin1'))) return fail('login_needed');
  return read;
}

/** Only an input has this type. Every part is bounded: the page can be 5 MB (S31). */
const PASSWORD_BOX = /\btype\s{0,5}=\s{0,5}["']?password/i;

/** By the site's own type; by the first bytes when it names none or only "a file". */
function kindOf(contentType: string | null, bytes: Buffer): SourceKind | null {
  const type = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  if (type === 'text/html' || type === 'application/xhtml+xml') return 'html';
  if (type === PDF_MIME) return 'pdf';
  if (type === WORD_MIME) return 'word';
  if (type !== '' && type !== 'application/octet-stream' && type !== 'binary/octet-stream') return null;
  const start = bytes.subarray(0, 1024).toString('latin1');
  if (start.startsWith('%PDF')) return 'pdf';
  if (start.startsWith('PK\u0003\u0004')) return 'word';
  return /^[\s\u00ef\u00bb\u00bf]*<(?:!doctype html|html)\b/i.test(start) ? 'html' : null;
}

// ---------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------

export interface SourceUpload { buffer: Buffer; originalname: string }

/** The kind an uploaded file is by its name; null for anything the page does not offer (also an old .doc). */
export function sourceFileKind(name: string): SourceKind | null {
  const ext = /\.([a-z0-9]+)\s*$/i.exec(String(name ?? ''))?.[1]?.toLowerCase();
  return ext === 'pdf' ? 'pdf' : ext === 'docx' ? 'word' : ext === 'html' || ext === 'htm' ? 'html' : null;
}

/**
 * The name shown for a file, in any script (a Hindi name stays Hindi). The upload library hands a UTF-8 name
 * over as Latin-1; that is put right first. No path, no control or direction characters, at most 120 characters.
 */
export function sourceFileLabel(name: string): string {
  let n = String(name ?? '');
  if (/[\u0080-\u00ff]/.test(n) && !/[^\u0000-\u00ff]/.test(n)) {
    const utf8 = Buffer.from(n, 'latin1').toString('utf8');
    if (!utf8.includes('\ufffd')) n = utf8;
  }
  n = n.normalize('NFC').replace(/^.*[\\/]/s, '').replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Co}<>|"]/gu, (c) => (c === '\u200c' || c === '\u200d' ? c : ' ')).replace(/\s+/g, ' ').trim();
  n = Array.from(n).slice(0, 120).join('').trim();
  return /[\p{L}\p{N}]/u.test(n) ? n : 'File';
}

/** One uploaded PDF, Word (.docx) or HTML file. */
export async function readSourceFile(file: SourceUpload, deps: SourceReadDeps = {}): Promise<SourceReadResult> {
  const kind = sourceFileKind(file.originalname);
  if (kind === null) return fail('wrong_type');
  if (!Buffer.isBuffer(file.buffer) || file.buffer.length === 0) return fail('unreadable');
  if (file.buffer.length > SOURCE_FILE_MAX_BYTES) return fail('too_big');
  return kind === 'html' ? readHtml(file.buffer, null, deps, FILE_MIN_TEXT_CHARS) : readFile(file.buffer, kind, deps);
}

async function readFile(buffer: Buffer, kind: 'pdf' | 'word', deps: SourceReadDeps): Promise<SourceReadResult> {
  try {
    // The guard gets a plain name of its own: the staff's file name is only a label.
    guardUpload(buffer, kind === 'pdf' ? PDF_MIME : WORD_MIME, kind === 'pdf' ? 'source.pdf' : 'source.docx', { maxCompressedBytes: SOURCE_FILE_MAX_BYTES });
  } catch (err) {
    const code = err instanceof UploadGuardError ? err.code : '';
    if (code === 'EXCEEDS_QUOTA') return fail('too_big');
    if (code === 'ENCRYPTED_PDF' || code === 'ENCRYPTED_ZIP_ENTRY' || code === 'STRONG_ENCRYPTED_ZIP') return fail('password_protected');
    // Word saves a file with a password in the old container format; so is an old .doc under a new name.
    if (code === 'INVALID_PDF_HEADER' || code === 'INVALID_DOCX_HEADER' || code === 'POLYGLOT_DETECTED') return fail('wrong_type');
    return fail('unreadable');
  }
  const bad = await scan(buffer, deps);
  if (bad !== null) return fail(bad);
  const read = await parse(buffer, kind, deps, FILE_MIN_TEXT_CHARS);
  if (read.ok || kind !== 'pdf') return read;
  // The guard looks at the first 8 KB for a password; most PDFs name it at the end.
  if (read.code === 'unreadable' && buffer.includes('/Encrypt')) return fail('password_protected');
  return read.code === 'no_text' ? fail('no_text_pdf') : read;
}

/** Null when clean. */
async function scan(buffer: Buffer, deps: SourceReadDeps): Promise<SourceReadCode | null> {
  const tryAcquire = deps.tryAcquireScan ?? (() => sharedClamScanGate.tryAcquire());
  const sleep = deps.sleep ?? wait;
  let release = tryAcquire();
  for (let waited = 0; release === null && waited < (deps.scanWaitMs ?? SOURCE_SCAN_WAIT_MS); waited += SCAN_POLL_MS) {
    await sleep(SCAN_POLL_MS);
    release = tryAcquire();
  }
  if (release === null) return 'scan_busy';
  try {
    const result = await (deps.scanner ?? sourceScanner()).scan(buffer);
    if (result.safe && result.status === 'clean') return null;
    return result.status === 'infected' ? 'infected' : result.status === 'scanner_busy' ? 'scan_busy' : 'scan_unavailable';
  } catch {
    return 'scan_unavailable';
  } finally {
    release();
  }
}

/** The résumé scanner. The shared scan place is held by `scan` above, so it is given a free one of its own. */
function sourceScanner(): Scanner {
  const scanner = resolveScanner();
  return scanner instanceof ClamAvScanner ? new ClamAvScanner(undefined, undefined, undefined, new ClamScanGate(0)) : scanner;
}

// ---------------------------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------------------------

/** The page as UTF-8, by its byte-order mark, its header or its own <meta>; null when it is not text. */
function decodeHtml(bytes: Buffer, contentType: string | null): string | null {
  const named = /charset\s*=\s*["']?([\w.:-]{2,40})/i;
  const bom = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : undefined;
  const label = bom ?? named.exec(contentType ?? '')?.[1] ?? named.exec(bytes.subarray(0, 2048).toString('latin1'))?.[1] ?? 'utf-8';
  const decode = (as: string, fatal: boolean): string | null => {
    try { return new TextDecoder(as, { fatal }).decode(bytes); } catch { return null; }
  };
  const text = decode(label, true) ?? decode('utf-8', true) ?? decode('windows-1252', false);
  return text === null || text.includes('\u0000') ? null : text;
}

async function readHtml(bytes: Buffer, contentType: string | null, deps: SourceReadDeps, min: number): Promise<SourceReadResult> {
  const text = decodeHtml(bytes, contentType);
  if (text === null) return fail('wrong_type');
  return parse(bytes, 'html', deps, min, Buffer.from(text, 'utf-8'));
}

const parseInChild = async (buffer: Buffer, type: string): Promise<{ text: string; truncated: boolean }> => {
  const r = await parseResume(buffer, type, { maxTextLength: MAX_TEXT_CHARS, maxOutputBytes: MAX_OUTPUT_BYTES });
  return { text: r.text, truncated: r.truncated };
};

async function parse(original: Buffer, kind: SourceKind, deps: SourceReadDeps, min: number, readAs: Buffer = original): Promise<SourceReadResult> {
  let read: { text: string; truncated: boolean };
  try {
    read = await (deps.parse ?? parseInChild)(readAs, TYPE[kind]);
  } catch (err) {
    // A missing asset is our fault, not the document's: it must be seen, not told to staff as a bad file.
    if (err instanceof ParserAssetMissingError) throw err;
    return fail(err instanceof ParserTimeoutError ? 'too_slow' : 'unreadable');
  }
  // A cut can end inside a line or on half a character: the last line goes.
  const text = (read.truncated ? read.text.slice(0, read.text.lastIndexOf('\n')) : read.text).replace(/\p{Cs}/gu, '');
  const letters = text.split('\n').reduce((n, l) => n + (l.startsWith('P\t') ? 0 : l.length - l.indexOf('\t') - 1), 0);
  if (letters < min) return fail('no_text');
  return {
    ok: true, kind, extracted: text, truncated: read.truncated, bytes: original.length,
    sha256: createHash('sha256').update(original).digest('hex'),
  };
}
