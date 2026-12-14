/**
 * routes/hiku-attachments.ts — Ask Hiku's JD upload (M047 S6, design 3.7). Mounted by createApp under
 * /api/hiku ONLY when the Hiku runtime exists, next to routes/hiku.ts, with the same visibility gate
 * (interviewer or admin, in HIKU_PILOT_USER_IDS, never a shared viewer; anyone else the 404 of a
 * missing path). A viewer's POST never reaches it (the global read-only guard answers first). Its
 * per-user bucket (`hiku-upload:`, 5 per hour) is in app.ts with the other Hiku limiters.
 *
 *   POST /conversations/:id/attachments   multipart, one field `file`
 *     201 { attachment: { id, filename, chars, truncated } }
 *
 * Order: the chat must be the caller's (else 404) and active (409 conversation_archived); at most 3
 * attachments per chat (409 attachment_limit) — checked BEFORE the body is read, under a per-chat lock
 * on this machine; then the body (multer, memory storage, 10 MiB, exactly one file and no other
 * field); then lib/hiku/attachments.ts (guard, scanner, parser child, 100,000 characters). A file that
 * does not scan clean is refused with the scanner's stable status as `reason`; nothing is stored.
 * On success one row in hiku_attachments and one notice in the chat naming the attachment id, which
 * is how the model finds it (`attachments.get_text`, `agents.create_draft` jd_attachment_id). The text
 * itself is never put in the notice.
 */

import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { fillTemplate } from '../lib/hiku/messages.js';
import { HIKU_UPLOAD_MAX_BYTES, processJdUpload } from '../lib/hiku/attachments.js';
import type { HikuRuntimeHandle } from '../lib/hiku/runtime.js';
import { HIKU_UPLOAD_NOTICE, HIKU_UPLOAD_NOTICE_CUT, HIKU_UPLOAD_NOTICE_JD_ONLY, HIKU_UPLOAD_TEXT } from '../lib/hiku/setup-messages.js';

/** The file type a notice names (R54: never the file's name). */
function kindOf(mime: string): string {
  if (mime === 'application/pdf') return 'PDF';
  if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'Word';
  return 'text';
}
import { HIKU_ATTACHMENTS_PER_CONVERSATION } from '../lib/hiku/setup-store.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: HIKU_UPLOAD_MAX_BYTES, files: 1, fields: 0, parts: 1 },
});

function notFound(res: Response): void {
  res.status(404).json({ error: { code: 'not_found' } });
}

function fail(res: Response, status: number, code: string, message?: string, reason?: string): void {
  res.status(status).json({ error: { code, ...(reason ? { reason } : {}), ...(message ? { message } : {}) } });
}

/** Run multer on a request whose checks have passed; resolves with the multer error, if any. */
function readBody(req: Request, res: Response): Promise<unknown> {
  return new Promise((resolve) => {
    upload.single('file')(req, res, (err?: unknown) => resolve(err ?? null));
  });
}

export function createHikuAttachmentsRouter(rt: HikuRuntimeHandle): Router {
  const router = Router();
  /**
   * One upload per chat at a time on THIS machine, so the 3-per-chat count cannot be raced here.
   * Across machines it can (S-5, the SQL-side fix is scheduled): with N machines taking uploads for the
   * same chat at the same moment, the worst case is 2 + N attachments in that chat.
   */
  const locks = new Map<string, Promise<void>>();

  router.use((req, res, next) => {
    if (!rt.config.enabled || !rt.visibleFor(req.authUser)) {
      notFound(res);
      return;
    }
    next();
  });

  router.post('/conversations/:id/attachments', async (req, res) => {
    const id = String(req.params.id ?? '');
    if (!UUID_RE.test(id)) return notFound(res);
    const previous = locks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => { release = r; });
    const chained = previous.then(() => mine);
    locks.set(id, chained);
    try {
      await previous;
      const c = await rt.chats.getConversation(id);
      if (!c || c.ownerId !== req.authUser?.id) return notFound(res);
      if (c.status !== 'active') return fail(res, 409, 'conversation_archived', HIKU_UPLOAD_TEXT.archived);
      if ((await rt.setup.countAttachments(c.id)) >= HIKU_ATTACHMENTS_PER_CONVERSATION) {
        return fail(res, 409, 'attachment_limit', HIKU_UPLOAD_TEXT.tooMany);
      }

      const bodyError = await readBody(req, res);
      if (bodyError) {
        const code = (bodyError as { code?: unknown }).code;
        if (code === 'LIMIT_FILE_SIZE') return fail(res, 413, 'file_too_large', HIKU_UPLOAD_TEXT.tooLarge);
        return fail(res, 400, 'invalid_request', HIKU_UPLOAD_TEXT.unsupported);
      }
      const file = req.file;
      if (!file || file.fieldname !== 'file' || Object.keys(req.body ?? {}).length > 0) {
        return fail(res, 400, 'invalid_request', HIKU_UPLOAD_TEXT.unsupported);
      }

      const result = await processJdUpload({ buffer: file.buffer, mimetype: file.mimetype, originalname: file.originalname }, rt.uploads);
      if (!result.ok) return fail(res, result.status, result.code, result.message, result.reason);

      const stored = await rt.setup.insertAttachment({
        conversationId: c.id,
        ownerId: c.ownerId,
        filename: result.filename,
        mime: result.mime,
        bytes: result.bytes,
        sha256: result.sha256,
        textChars: result.textChars,
        text: result.text,
      });
      const truncated = result.textChars > result.text.length;
      try {
        // R54: the text (what the model reads) has the type, count and id only; the page shows the
        // file's name from the card, which the renderer never sends to the model.
        const body = fillTemplate(HIKU_UPLOAD_NOTICE, { kind: kindOf(result.mime), chars: String(result.text.length), id: stored.id })
          + (truncated ? HIKU_UPLOAD_NOTICE_CUT : '') + HIKU_UPLOAD_NOTICE_JD_ONLY;
        const card = { type: 'attachment', attachment_id: stored.id, filename: result.filename, chars: result.text.length, truncated };
        const { seq } = await rt.store.appendMessage({ conversationId: c.id, author: 'system', kind: 'notice', body, card, turnId: null });
        rt.events.emit(c.id, { type: 'message', seq });
      } catch {
        // The attachment is stored; the notice is a convenience (its id is also in this answer).
      }
      res.status(201).json({ attachment: { id: stored.id, filename: result.filename, chars: result.text.length, truncated } });
    } catch {
      if (!res.headersSent) fail(res, 500, 'hiku_error');
    } finally {
      release();
      if (locks.get(id) === chained) locks.delete(id);
    }
  });

  return router;
}
