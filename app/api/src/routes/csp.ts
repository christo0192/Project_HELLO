/**
 * CSP violation report endpoint.
 *
 * SEC-07: Bounded at 64 KiB. Validates legacy (csp-report) and
 * Reporting API (reports[]) shapes with meaningful field requirements.
 * Oversized → 413 under stable error contract.
 * Malformed JSON → 400 under stable error contract.
 * Structured JSON log event, URL origins only, no raw bodies.
 *
 * This is an unauthenticated endpoint by design (browser CSP reports
 * cannot carry auth headers). It is bounded and safe by construction:
 *  - reports have an allowance of their own per address, so they never use up the requests of the
 *    people behind the same address. Over it: 204, and the report is counted but not read. Reports
 *    come through the website, so the address is usually the website's and many visitors share it;
 *  - at most MAX_ENTRIES of one request are read, and at most MAX_LINES lines a minute are written.
 *    The same finding is one line a minute; the next minute's first report says how many were left out;
 *  - the log gets origins and fixed words: a directive that is not in DIRECTIVES is written as "other".
 */

import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { createLogger } from '../lib/logger.js';
import { consumeToken, getClientIp, type RateLimitConfig } from '../lib/rate-limit.js';

const cspLogger = createLogger('csp');

const WINDOW_MS = 60_000;
const MAX_LINES = 30;
const MAX_ENTRIES = 20;
const REPORTS_PER_ADDRESS: RateLimitConfig = { limit: 120, windowSec: 60, maxKeys: 100_000 };

/** Exactly the report address: anything else under it stays with the visitors' limit. */
export function isCspReport(req: Request): boolean {
  return req.method === 'POST' && /^\/api\/csp-report\/?$/i.test(req.path);
}

// ── Payload shape validators (require enough fields for real violations) ─

/** Legacy CSP report: { 'csp-report': { ... } } — must have at least
 *  document-uri AND either violated-directive or blocked-uri. */
const legacyReportSchema = z.object({
  'csp-report': z.object({
    'document-uri': z.string().min(1),
    'referrer': z.string().optional(),
    'violated-directive': z.string().optional(),
    'effective-directive': z.string().optional(),
    'original-policy': z.string().optional(),
    'blocked-uri': z.string().optional(),
    'line-number': z.number().optional(),
    'column-number': z.number().optional(),
    'source-file': z.string().optional(),
    'status-code': z.number().optional(),
    'script-sample': z.string().optional(),
  }).passthrough().refine(
    (r) => (r['violated-directive'] || r['blocked-uri']),
    { message: 'legacy report must include at least violated-directive or blocked-uri' },
  ),
});

/** Reporting API: [{ type: 'csp-violation', body: { ... } }] */
const reportingApiEntrySchema = z.object({
  type: z.literal('csp-violation'),
  body: z.object({
    documentURL: z.string().min(1),
    referrer: z.string().optional(),
    violatedDirective: z.string().optional(),
    effectiveDirective: z.string().optional(),
    originalPolicy: z.string().optional(),
    blockedURL: z.string().optional(),
    lineNumber: z.number().optional(),
    columnNumber: z.number().optional(),
    sourceFile: z.string().optional(),
    statusCode: z.number().optional(),
    sample: z.string().optional(),
  }).passthrough().refine(
    (b) => (b.violatedDirective || b.blockedURL),
    { message: 'Reporting API entry must include at least violatedDirective or blockedURL' },
  ),
});

// ── Structured log helper ────────────────────────────────────────────

/** Strip control characters (0x00–0x1F, 0x7F) from a string.
 *  Any text after the first control character is also stripped
 *  to prevent log injection across control boundaries. */
function stripControlChars(s: string): string {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return s.slice(0, i);
  }
  return s;
}

/** Extract origin from a URL string.  Returns "unknown" if
 *  unparseable, contains credentials, or otherwise unsafe. */
function urlOrigin(raw: string): string {
  try {
    const cleaned = raw.split('?')[0].split('#')[0];
    const u = new URL(cleaned);
    // Reject embedded credentials — never log them.
    if (u.username || u.password) return 'unknown';
    return stripControlChars(u.origin);
  } catch {
    return 'unknown';
  }
}

/** The directives of CSP level 3. */
const DIRECTIVES = new Set([
  'child-src', 'connect-src', 'default-src', 'font-src', 'frame-src', 'img-src', 'manifest-src', 'media-src', 'object-src',
  'script-src', 'script-src-elem', 'script-src-attr', 'style-src', 'style-src-elem', 'style-src-attr', 'webrtc', 'worker-src',
  'base-uri', 'sandbox', 'form-action', 'frame-ancestors', 'report-uri', 'report-to',
]);

/** The directive's name (older browsers send its sources too), or "other". */
function directiveName(raw: string | undefined): string {
  if (!raw) return '';
  const name = stripControlChars(raw).split(' ', 1)[0].toLowerCase();
  return DIRECTIVES.has(name) ? name : 'other';
}

/** What browsers send in place of an address, or as the scheme of one that has no host. */
const BLOCKED_KINDS = new Set(['inline', 'eval', 'wasm-eval', 'data', 'blob', 'filesystem', 'mediastream', 'about']);

/** What was stopped: the kind (a fixed word) and, for a web or websocket address, its origin. */
function blockedFields(raw: string | undefined): { blocked_origin: string; error_type?: string } {
  if (!raw) return { blocked_origin: '' };
  const kind = raw.split(':', 1)[0].toLowerCase();
  if (BLOCKED_KINDS.has(kind)) return { blocked_origin: '', error_type: `blocked_${kind}` };
  const isSocket = kind === 'wss' || kind === 'ws';
  // The log keeps web origins only, so a socket is written as the web origin of its host.
  const blocked_origin = urlOrigin(isSocket ? raw.replace(/^ws/i, 'http') : raw);
  return isSocket ? { blocked_origin, error_type: 'blocked_websocket' } : { blocked_origin };
}

type ViolationFields = {
  shape: string; document_origin: string; violated_directive: string; effective_directive: string;
  blocked_origin: string; error_type?: string;
};

/** The minute's log: each finding once, MAX_LINES at most, and a count of the rest. */
function createViolationLog() {
  let startedAt = -Infinity;
  let left = 0;
  const written = new Set<string>();
  const roll = () => {
    const now = Date.now();
    if (now - startedAt < WINDOW_MS) return;
    if (left > 0) cspLogger.warn('unknown_event', { error_category: 'csp_reports_not_logged', error_type: `count_${left}` });
    startedAt = now;
    left = 0;
    written.clear();
  };
  return {
    violation(fields: ViolationFields) {
      roll();
      const finding = JSON.stringify(fields);
      if (written.has(finding) || written.size >= MAX_LINES) { left += 1; return; }
      written.add(finding);
      cspLogger.warn('csp_violation', fields);
    },
    unread(count: number) {
      roll();
      left += count;
    },
  };
}

// ── Route ─────────────────────────────────────────────────────────────

/** `limit` runs instead of the visitors' request limit for a report, and before its body is read. */
export function createCspReports(): { limit: RequestHandler; router: Router } {
  const log = createViolationLog();
  const router = Router();
  router.post('/', (req: Request, res: Response) => receiveReport(log, req, res));
  return {
    router,
    limit(req, res, next) {
      if (consumeToken(`csp-report:${getClientIp(req)}`, REPORTS_PER_ADDRESS).allowed) return next();
      log.unread(1);
      res.status(204).end();
    },
  };
}

function receiveReport(log: ReturnType<typeof createViolationLog>, req: Request, res: Response): void {
  // Always return 204 — browsers do not retry on failure, and the
  // response must not leak any information about server state.
  res.status(204).end();

  try {
    const body = req.body;

    if (!body || typeof body !== 'object') return;

    // Try legacy format first
    const legacy = legacyReportSchema.safeParse(body);
    if (legacy.success) {
      const r = legacy.data['csp-report'];
      log.violation({
        shape: 'legacy',
        document_origin: urlOrigin(r['document-uri']),
        violated_directive: directiveName(r['violated-directive']),
        effective_directive: directiveName(r['effective-directive']),
        ...blockedFields(r['blocked-uri']),
      });
      return;
    }

    // Try Reporting API format
    if (Array.isArray(body)) {
      for (const raw of body.slice(0, MAX_ENTRIES)) {
        const entry = reportingApiEntrySchema.safeParse(raw);
        if (!entry.success) continue;
        const b = entry.data.body;
        log.violation({
          shape: 'reporting-api',
          document_origin: urlOrigin(b.documentURL),
          violated_directive: directiveName(b.violatedDirective),
          effective_directive: directiveName(b.effectiveDirective),
          ...blockedFields(b.blockedURL),
        });
      }
      if (body.length > MAX_ENTRIES) log.unread(body.length - MAX_ENTRIES);
    }
  } catch {
    // Never crash
  }
}
