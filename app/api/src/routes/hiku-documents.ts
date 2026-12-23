/**
 * routes/hiku-documents.ts — Ask Hiku's documents: the one route that hands a page to the chat's owner (migration 0242).
 * Mounted by createApp under /api/hiku ONLY when the Hiku runtime exists, next to the other Hiku routers, behind the
 * same visibility gate (interviewer or admin, in the pilot list, never a shared viewer; anyone else gets the same 404
 * as a missing path), with its own rate bucket in app.ts.
 *
 *   GET /documents/:id            the newest version of a document made in one of MY chats
 *   GET /documents/:id?version=N  one version of it (the card in the chat names its own version)
 *     200 { document: { id, version, latest_version, title, summary, page, width_px, height_px, created_at, html } }
 *
 * `html` is the page the SERVER assembled (lib/hiku/documents/assemble.ts: its own head with a Content-Security-Policy
 * first, then Hiku's CSS and markup), as a string inside JSON. It is never served as a page: not as text/html, not at a
 * URL a person could be tricked into opening on this app's origin. The web app draws it only inside an iframe whose
 * sandbox never has allow-scripts, and offers it as a file to download.
 *
 * Owner only, no admin exception: another person's document, a document of a chat that is no longer active (archived
 * chats leave the person's list: their documents answer "not found" too), a malformed id, a version that does not
 * exist and a document that does not exist all answer the same 404. While HIKU_DOCUMENTS_ENABLED is off the path does
 * not exist.
 */

import { Router, type Request, type Response } from 'express';
import { assembleDocument, pageBox } from '../lib/hiku/documents/assemble.js';
import type { HikuRuntimeHandle } from '../lib/hiku/runtime.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function notFound(res: Response): void {
  res.status(404).json({ error: { code: 'not_found' } });
}

function fail(res: Response, status: number, code: string): void {
  res.status(status).json({ error: { code } });
}

export function createHikuDocumentsRouter(rt: HikuRuntimeHandle): Router {
  const router = Router();

  // The visibility gate only (as the other Hiku routers): a router.use that answered 404 for the documents switch would answer
  // it for EVERY /api/hiku path, because this router is mounted on the whole prefix. The switch is checked in the handler.
  router.use((req, res, next) => {
    if (!rt.config.enabled || !rt.visibleFor(req.authUser)) {
      notFound(res);
      return;
    }
    next();
  });

  router.get('/documents/:id', async (req: Request, res: Response) => {
    try {
      if (!rt.config.capabilities.documents) return notFound(res);
      const id = String(req.params.id ?? '');
      if (id.length !== 36 || !UUID_RE.test(id)) return notFound(res);
      let version: number | null = null;
      if (req.query.version !== undefined) {
        const raw = String(req.query.version);
        if (!/^[0-9]{1,4}$/.test(raw) || Number(raw) < 1) return fail(res, 400, 'invalid_request');
        version = Number(raw);
      }
      const key = id.toLowerCase();
      const latest = await rt.documents.latest(key);
      const row = !latest || version === null || latest.version === version ? latest : await rt.documents.get(key, version);
      const user = req.authUser;
      if (!latest || !row || !user || row.ownerId !== user.id) return notFound(res);
      const chat = await rt.chats.getConversation(row.conversationId);
      if (!chat || chat.ownerId !== user.id || chat.status !== 'active') return notFound(res);
      const box = pageBox(row);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.json({
        document: {
          id: row.documentId,
          version: row.version,
          latest_version: latest.version,
          title: row.title,
          summary: row.summary,
          page: row.page,
          width_px: box.widthPx,
          height_px: box.heightPx,
          created_at: row.createdAt,
          html: assembleDocument(row),
        },
      });
    } catch {
      if (!res.headersSent) fail(res, 500, 'hiku_error');
    }
  });

  return router;
}
