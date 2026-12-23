/**
 * Ask Hiku, slice S7: the report and digest routes under /api/hiku (design 6.2 and 7).
 *
 * Mounted by createApp next to the other Hiku routers ONLY when the Hiku runtime exists, behind the
 * same visibility gate (interviewer or admin, in the pilot list, never a shared viewer; anyone else
 * gets the same 404 as a missing path), with their own rate buckets in app.ts.
 *
 *   GET  /reports/:id                          a stored report and its card (owner, or full access)
 *   GET  /reports/:id/export?format=csv|print  the CSV download or the print view's plain data, from the
 *                                              STORED row only; one `export_completed` audit row
 *   POST /conversations/:id/digest             today's digest for my chat (the web calls it on open)
 *   PUT  /conversations/:id/digest-opt-in      { opt_in: boolean } for my chat
 *
 * The report routes answer 404 while HIKU_REPORTS_ENABLED is off, the digest routes while
 * HIKU_DIGEST_ENABLED is off. Another user's report (unless the caller has full access, lib/rbac.ts), a malformed id
 * and a report that does not exist answer the same 404. Nothing here is model text (R33): the card,
 * the CSV and the print view are built from the stored numbers with fixed labels; the print view is
 * data for the web to lay out, never HTML built on the server.
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { extractBearerToken } from '../lib/auth.js';
import { getCorrelationId } from '../lib/correlation.js';
import { createLogger } from '../lib/logger.js';
import { hasFullAccess } from '../lib/rbac.js';
import type { HikuRuntimeHandle } from '../lib/hiku/runtime.js';
import { reportTitle } from '../lib/hiku/report-messages.js';
import { buildReportCard, buildReportCsv, buildReportPrint, reportCsvFilename, type HikuStoredReport } from '../lib/hiku/reports.js';

const log = createLogger('hiku');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const optInSchema = z.object({ opt_in: z.boolean() }).strict();

function notFound(res: Response): void {
  res.status(404).json({ error: { code: 'not_found' } });
}

function fail(res: Response, status: number, code: string): void {
  res.status(status).json({ error: { code } });
}

function serverError(res: Response): void {
  if (!res.headersSent) fail(res, 500, 'hiku_error');
}

/** A report as the web shows it: ids, kind, window, time and the card built from the stored row. */
export function reportView(report: HikuStoredReport): Record<string, unknown> {
  return {
    id: report.id,
    kind: report.kind,
    title: reportTitle(report.kind, report.data.range.from, report.data.range.to),
    from: report.data.range.from,
    to: report.data.range.to,
    generated_at: report.generatedAt,
    card: buildReportCard(report),
  };
}

export function createHikuReportsRouter(rt: HikuRuntimeHandle): Router {
  const router = Router();

  // The same visibility gate as routes/hiku.ts: nothing below reads anything for anyone else.
  router.use((req, res, next) => {
    if (!rt.config.enabled || !rt.visibleFor(req.authUser)) {
      notFound(res);
      return;
    }
    next();
  });

  /** The report named by `:id` when the caller owns it or has full access; else a 404 has been sent. */
  async function readableReport(req: Request, res: Response): Promise<HikuStoredReport | null> {
    if (!rt.config.capabilities.reports) {
      notFound(res);
      return null;
    }
    const id = String(req.params.id ?? '');
    if (id.length !== 36 || !UUID_RE.test(id)) {
      notFound(res);
      return null;
    }
    const report = await rt.reports.getReport(id.toLowerCase());
    const user = req.authUser!;
    if (!report || (report.ownerId !== user.id && !hasFullAccess(user.appRole))) {
      notFound(res);
      return null;
    }
    return report;
  }

  router.get('/reports/:id', async (req, res) => {
    try {
      const report = await readableReport(req, res);
      if (!report) return;
      res.setHeader('Cache-Control', 'no-store');
      res.json({ report: reportView(report) });
    } catch {
      serverError(res);
    }
  });

  router.get('/reports/:id/export', async (req, res) => {
    try {
      // The switch first (review S5): with reports off the path does not exist, whatever is asked.
      if (!rt.config.capabilities.reports) return notFound(res);
      const format = req.query.format;
      if (format !== 'csv' && format !== 'print') return fail(res, 400, 'invalid_request');
      const report = await readableReport(req, res);
      if (!report) return;
      res.setHeader('Cache-Control', 'no-store');
      if (format === 'csv') {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${reportCsvFilename(report.id)}"`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.status(200).send(buildReportCsv(report));
      } else {
        res.json({ print: buildReportPrint(report) });
      }
      // Best effort, after the answer, as routes/export.ts writes its own `export_completed` row.
      try {
        await rt.reports.recordExport({ actorId: req.authUser!.id, reportId: report.id, format, kind: report.kind, correlationId: getCorrelationId() });
      } catch {
        log.warn('unknown_event', { error_category: 'hiku_report_export_audit_failed' });
      }
    } catch {
      serverError(res);
    }
  });

  /** The chat named by `:id` when the signed-in user owns it; else a 404 has been sent. */
  async function ownChat(req: Request, res: Response): Promise<{ id: string } | null> {
    if (!rt.config.digestEnabled) {
      notFound(res);
      return null;
    }
    const id = String(req.params.id ?? '');
    if (id.length !== 36 || !UUID_RE.test(id)) {
      notFound(res);
      return null;
    }
    const c = await rt.chats.getConversation(id);
    // A deleted (hidden) chat is not found.
    if (!c || c.ownerId !== req.authUser?.id || c.status !== 'active') {
      notFound(res);
      return null;
    }
    return { id: c.id };
  }

  router.post('/conversations/:id/digest', async (req, res) => {
    try {
      const c = await ownChat(req, res);
      if (!c) return;
      const user = req.authUser!;
      const outcome = await rt.prepareDigest({
        conversationId: c.id,
        userId: user.id,
        session: { token: extractBearerToken(req.headers.authorization) ?? '', userId: user.id, clientIp: req.ip ?? null },
      });
      res.json(outcome.posted ? { posted: true, message: { seq: outcome.seq } } : { posted: false, reason: outcome.reason });
    } catch {
      serverError(res);
    }
  });

  router.put('/conversations/:id/digest-opt-in', async (req, res) => {
    try {
      const parsed = optInSchema.safeParse(req.body ?? {});
      if (!parsed.success) return fail(res, 400, 'invalid_request');
      const c = await ownChat(req, res);
      if (!c) return;
      const updated = await rt.reports.setDigestOptIn({ conversationId: c.id, ownerId: req.authUser!.id, optIn: parsed.data.opt_in });
      if (!updated) return notFound(res);
      res.json({ conversation_id: c.id, digest_opt_in: parsed.data.opt_in });
    } catch {
      serverError(res);
    }
  });

  return router;
}
