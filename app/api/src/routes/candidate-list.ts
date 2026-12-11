/**
 * routes/candidate-list.ts — the server-side Candidates list (M045 S10, design 3c and 3m), mounted
 * on the candidates router BEFORE `GET /:id` (routes/candidates.ts calls
 * `registerCandidateListRoutes`), so `/page` is never read as a candidate id.
 *
 *   GET /api/candidates/page         one page of list rows, the total, pending_refresh
 *   GET /api/candidates/facets       every count the page shows
 *   GET /api/candidates/review-next  "Next not reviewed" over the list's query (&current=<id>)
 *   GET /api/candidates/pick         the booking panel's type-ahead (q, limit)
 *
 * SWITCH. All four answer 404 `{ error: 'not_found' }` unless CANDIDATE_LIST_MODE=server (S9's switch,
 * read on every request): in `legacy` and `shadow` they behave as if they were not mounted, and the
 * legacy `GET /api/candidates` and `/summary` are untouched in every mode.
 *
 * ACCESS, as the legacy list: viewer and above (the pick: interviewer and above, the floor of the
 * booking it feeds; the panel opens for admins only); an interviewer reads only their own candidates,
 * in SQL; a viewer never gets a phone number or the phone reason, and an interviewer never a phone
 * number; phone-digit search only for admins. The shared view-only viewer cannot reach any of these:
 * lib/shared-viewer-routes.ts allows it only `/api/candidates/:id` with a UUID, which `page`, `facets`,
 * `review-next` and `pick` are not, so the gate answers 403 before any route runs.
 *
 * None of them writes an audit row: the legacy list does not either (it is a list read; opening a
 * candidate is what is recorded). Never cached (personal data). Server-Timing comes from the global
 * middleware (S7).
 */
import type { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { supabase } from '../lib/supabase.js';
import { requireRole } from '../lib/rbac.js';
import { validateQuery } from '../lib/validation.js';
import { loadCandidateFactsConfig } from '../lib/candidate-facts/config.js';
import { createCandidateListReader } from '../lib/candidate-list-read.js';
import {
  candidateListQuerySchema,
  normalizeCandidateQuery,
  parseCandidateListQuery,
  PICK_DEFAULT_LIMIT,
  PICK_MAX_LIMIT,
  PICK_MIN_CHARS,
  reviewIdOf,
  type CandidateListPrincipal,
  type CandidateListQueryRaw,
} from '../lib/candidate-list-query.js';

const ID = z.string().max(64).refine((v) => reviewIdOf(v) !== null, 'must be a valid UUID');

export const candidateListPageQuerySchema = candidateListQuerySchema
  .extend({ after: ID.optional(), before: ID.optional() })
  .refine((q) => !(q.after && q.before), { message: 'after and before cannot both be given', path: ['before'] });

export const candidateReviewNextQuerySchema = candidateListQuerySchema.extend({ current: ID });

export const candidatePickQuerySchema = z
  .object({
    q: z.string().max(1000).refine(
      (v) => Array.from(normalizeCandidateQuery(v)).length >= PICK_MIN_CHARS,
      `must hold at least ${PICK_MIN_CHARS} characters`,
    ),
    limit: z.string().max(4).regex(/^[1-9]\d{0,2}$/).refine((v) => Number(v) <= PICK_MAX_LIMIT, `at most ${PICK_MAX_LIMIT}`).optional(),
  })
  .strict();

/** True when the server-side list is on (CANDIDATE_LIST_MODE=server), read at the moment of the call. */
export function serverCandidateListOn(): boolean {
  return loadCandidateFactsConfig().mode === 'server';
}

/** 404 unless the switch is `server`: the routes are as good as unmounted otherwise. */
export function requireServerCandidateList(_req: Request, res: Response, next: NextFunction): void {
  if (!serverCandidateListOn()) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  next();
}

export function principalOf(req: Request): CandidateListPrincipal {
  const user = req.authUser!;
  return { id: user.id, appRole: user.appRole };
}

const reader = () => createCandidateListReader({ client: supabase });

const unavailable = (res: Response) => res.status(503).json({ error: 'service_unavailable' });

export function registerCandidateListRoutes(router: Router): void {
  router.get('/page', requireServerCandidateList, requireRole('viewer'), validateQuery(candidateListPageQuerySchema),
    async (req, res, next) => {
      try {
        res.setHeader('Cache-Control', 'no-store');
        const query = req.query as unknown as CandidateListQueryRaw & { after?: string; before?: string };
        const parsed = parseCandidateListQuery(query);
        if (!parsed.ok) return res.status(400).json({ error: 'invalid_query' });
        const answer = await reader().page(principalOf(req), parsed.filters, parsed.view, {
          after: reviewIdOf(query.after),
          before: reviewIdOf(query.before),
        });
        if (!answer) return unavailable(res);
        res.json(answer);
      } catch (e) {
        next(e);
      }
    });

  router.get('/facets', requireServerCandidateList, requireRole('viewer'), validateQuery(candidateListQuerySchema),
    async (req, res, next) => {
      try {
        res.setHeader('Cache-Control', 'no-store');
        const parsed = parseCandidateListQuery(req.query as unknown as CandidateListQueryRaw);
        if (!parsed.ok) return res.status(400).json({ error: 'invalid_query' });
        const answer = await reader().facets(principalOf(req), parsed.filters, parsed.view);
        if (!answer) return unavailable(res);
        res.json(answer);
      } catch (e) {
        next(e);
      }
    });

  router.get('/review-next', requireServerCandidateList, requireRole('viewer'), validateQuery(candidateReviewNextQuerySchema),
    async (req, res, next) => {
      try {
        res.setHeader('Cache-Control', 'no-store');
        const query = req.query as unknown as CandidateListQueryRaw & { current: string };
        const parsed = parseCandidateListQuery(query);
        const current = reviewIdOf(query.current);
        if (!parsed.ok || !current) return res.status(400).json({ error: 'invalid_query' });
        const answer = await reader().reviewNext(principalOf(req), parsed.filters, parsed.view, current);
        if (!answer) return unavailable(res);
        res.json(answer);
      } catch (e) {
        next(e);
      }
    });

  router.get('/pick', requireServerCandidateList, requireRole('interviewer'), validateQuery(candidatePickQuerySchema),
    async (req, res, next) => {
      try {
        res.setHeader('Cache-Control', 'no-store');
        const query = req.query as { q: string; limit?: string };
        const limit = query.limit ? Number(query.limit) : PICK_DEFAULT_LIMIT;
        const answer = await reader().pick(principalOf(req), normalizeCandidateQuery(query.q), limit);
        if (!answer) return unavailable(res);
        res.json(answer);
      } catch (e) {
        next(e);
      }
    });
}
