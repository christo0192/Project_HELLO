/**
 * Phase 9 L3 — notification intents (recruiter status query only).
 *
 * Invariant 5:
 * - The service helper (lib/notification-intent.ts) inserts pending intents
 *   idempotently (unique key) and never sends.
 * - This recruiter query returns bounded intents of any candidate, to admins
 *   and interviewers alike (M056; an interviewer only their own candidates'
 *   before). No contact endpoint, no token material, no idempotency keys.
 * - Candidate-facing delivery is rejected unless channel/template approval
 *   AND consent are explicit — with no approved provider/template it stays
 *   disabled (lib-level gate; no candidate endpoint exists here).
 */

import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireInterviewer } from '../lib/rbac.js';
import { serverCandidateListOn } from './candidate-list.js';
import type {
  NotificationIntentListResponse,
  NotificationIntentResponse,
} from '../schemas/notifications.js';

export const notificationsRouter = Router();

/** The list is the newest this many intents. */
const INTENT_LIMIT = 100;

const INTENT_COLUMNS = 'id, kind, candidate_id, consent_verified, created_at';

interface IntentRow {
  id: string;
  kind: NotificationIntentResponse['kind'];
  candidate_id: string | null;
  consent_verified: boolean | null;
  created_at: string;
  /** Server mode only: the embedded candidate (its name). */
  candidates?: { name?: unknown } | Array<{ name?: unknown }> | null;
}

/**
 * GET /api/notifications
 * Recruiter status query, the latest 100 intents of any candidate. Internal
 * identifiers (idempotency_key) and contact material are never exposed.
 */
notificationsRouter.get('/', requireInterviewer, async (_req, res, next) => {
  try {
    const server = serverCandidateListOn();
    // Server mode (M045 S10) adds the candidate's name: the Dashboard's work queue no longer loads the whole
    // list there, and whoever reads this sees every candidate's name on the list.
    const { data: rows, error } = await supabase
      .from('notification_intents')
      .select(server ? `${INTENT_COLUMNS}, candidates(name)` : INTENT_COLUMNS)
      .order('created_at', { ascending: false })
      .order('id', { ascending: true })
      .limit(INTENT_LIMIT);
    if (error) return next(new Error('failed to list notification intents'));
    const data = (rows ?? []) as unknown as IntentRow[];

    const nameOf = (i: IntentRow): string | null => {
      const embedded = Array.isArray(i.candidates) ? i.candidates[0] : i.candidates;
      return embedded && typeof embedded.name === 'string' ? embedded.name : null;
    };
    const intents: NotificationIntentResponse[] = data.map((i) => ({
      id: i.id,
      kind: i.kind,
      candidate_id: i.candidate_id,
      consent_verified: i.consent_verified === true,
      created_at: i.created_at,
      // M045 S10, server mode only: the legacy answer is unchanged (no such field).
      ...(server ? { candidate_name: i.candidate_id ? nameOf(i) : null } : {}),
    }));
    const body: NotificationIntentListResponse = { intents };
    res.json(body);
  } catch (error) {
    next(error);
  }
});
