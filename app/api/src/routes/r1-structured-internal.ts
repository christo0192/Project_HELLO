/**
 * Structured Lexy bots: the worker's internal route at /api/internal/r1/structured (design v3,
 * sections 2.6, 3.2, 3.3; m22, M15).
 *
 *   POST /ledger   {room, seq, final, ledger}   worker bearer (WORKER_CONTEXT_SECRET, `workerAuth`)
 *
 * Answers: 201 stored; 200 `ignored` (a sequence number not newer than the stored one); 409
 * `r1_session` (the room is not an R1 browser session, its round is not pinned to the ledger's
 * version, or the session ended more than 10 minutes ago); 400 (`invalid_r1_room`,
 * `invalid_ledger`, `ledger_too_large`); 503 when the write could not be confirmed.
 *
 * Mounted before recruiter sign-in with a 64 kB JSON parser, like the other R1 worker routes. Never
 * gated on a switch: a pinned round runs on its bot whatever the switches say, and its ledger must
 * land. The ledger carries topic ids, counts and statuses only (`LedgerV1`), never transcript text;
 * nothing of it is logged.
 */
import { Router, type Request, type Response } from 'express';
import { supabase } from '../lib/supabase.js';
import { createLogger } from '../lib/logger.js';
import { StructuredStoreError, type StructuredDb } from '../lib/r1/structured/store.js';
import { findLedgerSession, recordLedger } from '../lib/r1/structured/ledger-store.js';
import { LEDGER_MAX_BYTES, LedgerV1, ledgerPostSchema } from '../schemas/r1-bots.js';
import { workerAuth } from './r1.js';

const logger = createLogger('r1-structured-internal');

export interface R1StructuredInternalDeps {
  db?: StructuredDb;
}

export function createR1StructuredInternalRouter(deps: R1StructuredInternalDeps = {}): Router {
  const db: StructuredDb = deps.db ?? (supabase as unknown as StructuredDb);
  const router = Router();

  router.post('/ledger', workerAuth, async (req: Request, res: Response) => {
    try {
      const body = ledgerPostSchema.safeParse(req.body ?? {});
      if (!body.success) {
        const roomBad = body.error.issues.some((issue) => issue.path[0] === 'room');
        return res.status(400).json({ error: roomBad ? 'invalid_r1_room' : 'invalid_ledger' });
      }
      if (Buffer.byteLength(JSON.stringify(body.data.ledger ?? null), 'utf8') > LEDGER_MAX_BYTES) {
        return res.status(400).json({ error: 'ledger_too_large' });
      }
      const ledger = LedgerV1.safeParse(body.data.ledger);
      if (!ledger.success) return res.status(400).json({ error: 'invalid_ledger' });

      const session = await findLedgerSession(db, body.data.room);
      if (!session) return res.status(409).json({ error: 'r1_session' });
      const answer = await recordLedger(db, {
        sessionId: session.id, seq: body.data.seq, final: body.data.final, ledger: ledger.data,
      });
      switch (answer) {
        case 'stored': return res.status(201).json({ ok: true });
        case 'ignored': return res.status(200).json({ ok: true, ignored: true });
        case 'session_mismatch': return res.status(409).json({ error: 'r1_session' });
        case 'invalid': return res.status(400).json({ error: 'invalid_ledger' });
        default: return res.status(503).json({ error: 'service_unavailable' });
      }
    } catch (error) {
      logger.error('db_error', {
        error_category: 'r1_structured_ledger',
        error_type: error instanceof StructuredStoreError ? error.code : 'unexpected',
      });
      return res.status(503).json({ error: 'service_unavailable' });
    }
  });

  return router;
}

export const r1StructuredInternalRouter = createR1StructuredInternalRouter();
