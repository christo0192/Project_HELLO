/**
 * routes/hiku-pictures.ts — Ask Hiku's pasted pictures (M047). Mounted by createApp under /api/hiku ONLY when the
 * Hiku runtime exists, next to routes/hiku-attachments.ts, with the same visibility gate (interviewer or admin, in
 * HIKU_PILOT_USER_IDS, never a shared viewer; anyone else the 404 of a missing path). A viewer's POST never reaches
 * it (the global read-only guard answers first). Its per-user buckets are in app.ts with the other Hiku limiters.
 *
 *   POST /conversations/:id/pictures              multipart, one field `file`
 *     201 { picture: { id, mime, width, height, bytes } }
 *   GET  /conversations/:id/pictures/:pictureId   the picture's bytes, for the chat's owner only
 *   DELETE /conversations/:id/pictures/:pictureId the owner takes back a picture no message carries (204)
 *
 * Everything answers 404 "not available" while HIKU_PICTURES_ENABLED is off (the page then offers no pictures).
 *
 * Upload order: the chat must be the caller's (else 404) and active (409 conversation_archived); pictures nobody sent
 * for an hour are dropped first, then at most 8 may wait for their message (409 picture_limit), checked BEFORE the body is read; then the body (multer, memory
 * storage, 5 MiB, exactly one file and no other field); then lib/hiku/pictures.ts (real type from the bytes, pixel
 * size, the malware scanner). Nothing that does not scan clean is stored. The picture waits unclaimed until a
 * message names it (routes/hiku.ts).
 *
 * Reading: only the signed-in user who owns the chat, and only while it is active (an archived chat is hidden, so
 * its pictures are too). Another user's picture, another chat's picture, a malformed id and a missing one answer the
 * same 404. The answer is the stored bytes with the stored (validated) type, `nosniff`, a sandboxing CSP and
 * `private, no-store`, `Cross-Origin-Resource-Policy: same-origin`: no public, shared or guessable address exists, and the
 * page fetches it with its own sign-in. A picture removed by a candidate erasure reads as a missing one.
 */

import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { HIKU_PICTURE_MAX_BYTES, HIKU_PICTURES_PENDING_PER_CONVERSATION, processPictureUpload } from '../lib/hiku/pictures.js';
import { HIKU_PICTURE_TEXT } from '../lib/hiku/picture-messages.js';
import type { HikuRuntimeHandle } from '../lib/hiku/runtime.js';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('hiku-pictures');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: HIKU_PICTURE_MAX_BYTES, files: 1, fields: 0, parts: 1 },
});

function notFound(res: Response): void {
  res.status(404).json({ error: { code: 'not_found' } });
}

function fail(res: Response, status: number, code: string, message?: string, reason?: string): void {
  res.status(status).json({ error: { code, ...(reason ? { reason } : {}), ...(message ? { message } : {}) } });
}

function readBody(req: Request, res: Response): Promise<unknown> {
  return new Promise((resolve) => {
    upload.single('file')(req, res, (err?: unknown) => resolve(err ?? null));
  });
}

export function createHikuPicturesRouter(rt: HikuRuntimeHandle): Router {
  const router = Router();

  // Scoped to the picture paths ONLY: this router is mounted under /api/hiku ahead of the others, so a gate on every path
  // would answer 404 for the whole of Ask Hiku while the switch is off (the default). Any other path falls straight through.
  router.use('/conversations/:id/pictures', (req, res, next) => {
    // Off by default (HIKU_PICTURES_ENABLED): the same 404 a missing path gives.
    if (!rt.config.enabled || !rt.config.picturesEnabled || !rt.visibleFor(req.authUser)) {
      notFound(res);
      return;
    }
    next();
  });

  router.post('/conversations/:id/pictures', async (req, res) => {
    const id = String(req.params.id ?? '');
    if (!UUID_RE.test(id)) return notFound(res);
    try {
      const c = await rt.chats.getConversation(id);
      if (!c || c.ownerId !== req.authUser?.id) return notFound(res);
      if (c.status !== 'active') return fail(res, 409, 'conversation_archived', HIKU_PICTURE_TEXT.archived);
      // Pictures nobody sent for an hour go first, so unsent pictures cannot lock a chat for long.
      await rt.pictures.expireUnclaimed(c.id, c.ownerId).catch(() => 0);
      if ((await rt.pictures.countPending(c.id, c.ownerId)) >= HIKU_PICTURES_PENDING_PER_CONVERSATION) {
        return fail(res, 409, 'picture_limit', HIKU_PICTURE_TEXT.tooManyWaiting);
      }

      const bodyError = await readBody(req, res);
      if (bodyError) {
        const code = (bodyError as { code?: unknown }).code;
        if (code === 'LIMIT_FILE_SIZE') return fail(res, 413, 'picture_too_large', HIKU_PICTURE_TEXT.tooLarge);
        return fail(res, 400, 'invalid_request', HIKU_PICTURE_TEXT.unsupported);
      }
      const file = req.file;
      if (!file || file.fieldname !== 'file' || Object.keys(req.body ?? {}).length > 0) {
        return fail(res, 400, 'invalid_request', HIKU_PICTURE_TEXT.unsupported);
      }

      // The declared type and the file name are not passed on: the bytes alone say what this is.
      const result = await processPictureUpload(file.buffer, rt.uploads);
      if (!result.ok) {
        // What the scanner said goes to the log (a code, never a byte); the user is told "infected" or "could not be checked".
        if (result.logCode && result.logCode !== 'infected') logger.warn('unknown_event', { error_category: `hiku_picture_${result.logCode}` });
        return fail(res, result.status, result.code, result.message, result.reason);
      }

      let stored: { id: string };
      try {
        stored = await rt.pictures.insert({
          conversationId: c.id,
          ownerId: c.ownerId,
          mime: result.mime,
          bytes: result.bytes,
          width: result.width,
          height: result.height,
          sha256: result.sha256,
          data: file.buffer,
        });
      } catch {
        // The table is missing (the migration has not run yet) or the store is down: nothing was kept.
        return fail(res, 503, 'pictures_unavailable', HIKU_PICTURE_TEXT.unavailable);
      }
      res.status(201).json({ picture: { id: stored.id, mime: result.mime, width: result.width, height: result.height, bytes: result.bytes } });
    } catch {
      if (!res.headersSent) fail(res, 500, 'hiku_error');
    }
  });

  router.get('/conversations/:id/pictures/:pictureId', async (req, res) => {
    const id = String(req.params.id ?? '');
    const pictureId = String(req.params.pictureId ?? '');
    if (!UUID_RE.test(id) || !UUID_RE.test(pictureId)) return notFound(res);
    try {
      const c = await rt.chats.getConversation(id);
      // Hidden chat, hidden pictures: an archived chat reads as a missing one.
      if (!c || c.ownerId !== req.authUser?.id || c.status !== 'active') return notFound(res);
      const picture = await rt.pictures.read(pictureId, c.ownerId, c.id);
      if (!picture) return notFound(res);
      res.status(200);
      res.set({
        'Content-Type': picture.ref.mime,
        'Content-Length': String(picture.data.length),
        'Content-Disposition': 'inline; filename="picture"',
        'Cache-Control': 'private, no-store',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      });
      res.end(picture.data);
    } catch {
      if (!res.headersSent) fail(res, 500, 'hiku_error');
    }
  });

  router.delete('/conversations/:id/pictures/:pictureId', async (req, res) => {
    const id = String(req.params.id ?? '');
    const pictureId = String(req.params.pictureId ?? '');
    if (!UUID_RE.test(id) || !UUID_RE.test(pictureId)) return notFound(res);
    try {
      const c = await rt.chats.getConversation(id);
      if (!c || c.ownerId !== req.authUser?.id || c.status !== 'active') return notFound(res);
      // Only the owner's own picture of this chat that no message carries; anything else reads as a missing one.
      if (!(await rt.pictures.deleteUnclaimed(pictureId, c.ownerId, c.id))) return notFound(res);
      res.status(204).end();
    } catch {
      if (!res.headersSent) fail(res, 500, 'hiku_error');
    }
  });

  return router;
}
