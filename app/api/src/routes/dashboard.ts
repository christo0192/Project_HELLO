/**
 * routes/dashboard.ts — GET /api/dashboard/summary (M045 S10, design 3f): the Dashboard's numbers in
 * one answer, from the Candidates list read model, so the Dashboard stops loading every candidate
 * (`GET /api/candidates`) and every assessment again (`GET /api/candidates/summary`).
 *
 * Answers: `total`, `arriving` (shells still being read), `status` (count per display status key, the
 * pipeline bar and the stage figures), `recommendation_distribution`, `assessed_count` and
 * `average_score` (the candidates without a decision block, rounded to one decimal: exactly what
 * `/api/candidates/summary` answers), `recent` (the five newest list rows, the "Recent candidates"
 * panel), `facts_as_of` and `pending_refresh`.
 *
 * 404 unless CANDIDATE_LIST_MODE=server. Viewer and above, scoped like the list (an interviewer's own
 * candidates only, in SQL; the phone number admin-only and the phone reason staff-only in the recent
 * rows). Not on the shared viewer's allow-list. No audit row (the two reads it replaces have none).
 * The old `/api/candidates/summary` stays for webs that predate this.
 */
import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireRole } from '../lib/rbac.js';
import { createCandidateListReader } from '../lib/candidate-list-read.js';
import { principalOf, requireServerCandidateList } from './candidate-list.js';

export const dashboardRouter = Router();

dashboardRouter.get('/summary', requireServerCandidateList, requireRole('viewer'), async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const answer = await createCandidateListReader({ client: supabase }).dashboard(principalOf(req));
    if (!answer) return res.status(503).json({ error: 'service_unavailable' });
    res.json(answer);
  } catch (e) {
    next(e);
  }
});
