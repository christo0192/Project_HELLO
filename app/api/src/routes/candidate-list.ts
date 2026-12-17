/**
 * routes/candidate-list.ts — the server-side Candidates list (M045 S10, design 3c and 3m), mounted
 * on the candidates router BEFORE `GET /:id` (routes/candidates.ts calls
 * `registerCandidateListRoutes`), so `/page` is never read as a candidate id.
 *
 *   GET|POST /api/candidates/page         one page of list rows, the total, pending_refresh
 *   GET|POST /api/candidates/facets       every count the page shows
 *   GET|POST /api/candidates/review-next  "Next not reviewed" over the list's keys (+ current)
 *   POST     /api/candidates/pick         the booking panel's type-ahead (q, limit); its GET says to POST
 *
 * SEARCH TEXT GOES IN NO URL (lib/r1/queue.ts: a name in a URL is kept by a browser and by anything
 * that logs requests). A request with `q` is a POST with the list's keys in a JSON body; a GET that
 * carries `q` is a 400 that says so. The POSTs are reads like the R1 queue's search POST: no audit row,
 * nothing changes, a viewer may call them (lib/rbac.ts VIEWER_READ_POSTS), the same rate bucket.
 *
 * A KEY THE SERVER DOES NOT UNDERSTAND (a filter added to the page before the server knows it) is
 * answered 422 `{ error: 'unsupported_filter', keys }` on page, facets and review-next, never ignored:
 * the web then uses the legacy list for that query. The rubric filter (`rubric`, 0194) is understood:
 * its ticks filter the rows, the totals and the walk, and /facets answers the Rubric group.
 *
 * SWITCH AND READINESS. All of them answer 404 `{ error: 'not_found' }` unless CANDIDATE_LIST_MODE=server
 * (read on every request) AND the read model is ready (lib/candidate-list-read.ts candidateListReady,
 * cached a minute): until then they behave as if they were not mounted. A 0191 function that is
 * missing is a 404 too. The legacy `GET /api/candidates` and `/summary` are untouched in every mode.
 *
 * ACCESS, as the legacy list: viewer and above (the pick: admin only, the floor of the booking panel it
 * feeds, PhoneCalendarPage); an interviewer reads only their own candidates, in SQL; a viewer never
 * gets a phone number or the phone reason, and an interviewer never a phone number; phone-digit search
 * only for admins. The shared view-only viewer cannot reach any of these: lib/shared-viewer-routes.ts
 * allows it only `GET /api/candidates/:id` with a UUID, which none of these is.
 *
 * Bad input is a 400, never a 503: a value the database refuses (22023) included. None of them writes
 * an audit row: the legacy list does not either. Never cached (personal data).
 */
import type { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { supabase } from '../lib/supabase.js';
import { requireRole } from '../lib/rbac.js';
import { validateBody, validateQuery } from '../lib/validation.js';
import { loadCandidateFactsConfig } from '../lib/candidate-facts/config.js';
import { candidateListReady, createCandidateListReader, type ReadResult } from '../lib/candidate-list-read.js';
import {
  candidateListQuerySchema,
  candidateListSearch,
  normalizeCandidateQuery,
  parseCandidateListQuery,
  phoneSearchTooLong,
  pickQueryUsable,
  PICK_DEFAULT_LIMIT,
  PICK_MAX_LIMIT,
  RUBRIC_GROUP_VALUES,
  reviewIdOf,
  unsupportedListKeys,
  type CandidateListPrincipal,
  type CandidateListQueryRaw,
} from '../lib/candidate-list-query.js';

const ID = z.string().max(64).refine((v) => reviewIdOf(v) !== null, 'must be a valid UUID');

/** A GET carries no search text: its URL would. */
const NO_Q_IN_URL = {
  q: z.string().max(1000)
    .refine((v) => normalizeCandidateQuery(v) === '', 'search text goes in the JSON body of a POST to this path, never in the URL')
    .optional(),
};

const pageKeys = { after: ID.optional(), before: ID.optional() };
const notBoth = (q: { after?: string; before?: string }) => !(q.after && q.before);
const BOTH = { message: 'after and before cannot both be given', path: ['before'] };

export const candidateListPageQuerySchema = candidateListQuerySchema.extend({ ...pageKeys, ...NO_Q_IN_URL }).refine(notBoth, BOTH);
export const candidateListPageBodySchema = candidateListQuerySchema.extend(pageKeys).refine(notBoth, BOTH);
/** Facets only (0194): `rubric_group=0` skips the Rubric group's pass; `1` or absent computes it. */
const rubricGroupKey = { rubric_group: z.enum(RUBRIC_GROUP_VALUES).optional() };
export const candidateListFacetsQuerySchema = candidateListQuerySchema.extend({ ...rubricGroupKey, ...NO_Q_IN_URL });
export const candidateListFacetsBodySchema = candidateListQuerySchema.extend(rubricGroupKey);
export const candidateReviewNextQuerySchema = candidateListQuerySchema.extend({ current: ID, ...NO_Q_IN_URL });
export const candidateReviewNextBodySchema = candidateListQuerySchema.extend({ current: ID });

export const candidatePickBodySchema = z
  .object({
    q: z.string().max(1000)
      .refine((v) => !v.includes('\u0000'), 'must not hold a NUL character')
      .refine(pickQueryUsable, 'must hold at least 3 characters, and one word of at least 3'),
    limit: z.string().max(4).regex(/^[1-9]\d{0,2}$/).refine((v) => Number(v) <= PICK_MAX_LIMIT, `at most ${PICK_MAX_LIMIT}`).optional(),
  })
  .strict();
/** The pick always carries search text, so its GET only ever says to POST. */
export const candidatePickQuerySchema = z.object({ q: z.string().max(1000).optional(), limit: z.string().max(4).optional() })
  .refine(() => false, { message: 'the pick takes its search text in the JSON body of a POST to this path', path: ['q'] });

/** True when the server-side list is on (CANDIDATE_LIST_MODE=server), read at the moment of the call. */
export function serverCandidateListOn(): boolean {
  return loadCandidateFactsConfig().mode === 'server';
}

/** On AND ready (the readiness check, cached a minute per process). */
export async function serverCandidateListServing(): Promise<boolean> {
  return serverCandidateListOn() && candidateListReady(supabase);
}

const NOT_FOUND = { error: 'not_found' } as const;

/** 404 unless the switch is `server` and the read model is ready: the routes are as good as unmounted. */
export function requireServerCandidateList(_req: Request, res: Response, next: NextFunction): void {
  if (!serverCandidateListOn()) {
    res.status(404).json(NOT_FOUND);
    return;
  }
  serverCandidateListServing().then((serving) => {
    if (!serving) res.status(404).json(NOT_FOUND);
    else next();
  }, () => res.status(404).json(NOT_FOUND));
}

export function principalOf(req: Request): CandidateListPrincipal {
  const user = req.authUser!;
  return { id: user.id, appRole: user.appRole };
}

const reader = () => createCandidateListReader({ client: supabase });

const BAD_REQUEST = { error: { type: 'validation_error', message: 'Request validation failed' } } as const;

/** The answer of a read outcome: 404 when a function is missing, 400 when a value was refused, 503 else. */
export function answerRead<T>(res: Response, result: ReadResult<T>): void {
  switch (result.kind) {
    case 'ok':
      res.json(result.body);
      return;
    case 'missing':
      res.status(404).json(NOT_FOUND);
      return;
    case 'invalid':
      res.status(400).json({ error: { type: 'validation_error', message: 'A value is outside what the list takes' } });
      return;
    case 'unsupported':
      res.status(422).json({ error: 'unsupported_filter', keys: result.keys });
      return;
    default:
      res.status(503).json({ error: 'service_unavailable' });
  }
}

const NUMERIC_BODY_KEYS = ['page', 'size', 'limit', 'rubric_group'] as const;

/**
 * The list's keys from the query string or the JSON body: a body must be an object; a whole number for
 * page, size or limit is read as its digits (a JSON client sends numbers). Then every key the server does
 * not understand is answered 422, before any other check.
 */
function listInput(source: 'query' | 'body', routeKeys: readonly string[], refuseUnknown = true) {
  return (req: Request, res: Response, next: NextFunction): void => {
    let raw: unknown = source === 'query' ? req.query : req.body;
    if (source === 'body') {
      if (raw === undefined || raw === null) raw = {};
      if (typeof raw !== 'object' || Array.isArray(raw)) {
        res.status(400).json(BAD_REQUEST);
        return;
      }
      const copy: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
      for (const key of NUMERIC_BODY_KEYS) {
        const value = copy[key];
        if (typeof value === 'number' && Number.isSafeInteger(value)) copy[key] = String(value);
      }
      req.body = copy;
      raw = copy;
    }
    if (refuseUnknown) {
      const unknown = unsupportedListKeys(raw as Record<string, unknown>, routeKeys);
      if (unknown.length > 0) {
        res.status(422).json({ error: 'unsupported_filter', keys: unknown });
        return;
      }
    }
    next();
  };
}

/** A phone search longer than the database takes is a 400 before it is sent. */
function phoneTooLong(raw: CandidateListQueryRaw): boolean {
  return phoneSearchTooLong(candidateListSearch(normalizeCandidateQuery(raw.q)));
}

const BAD_PHONE = { error: { type: 'validation_error', message: 'A phone search holds at most 64 digits' } } as const;

type ListRaw = CandidateListQueryRaw & { after?: string; before?: string; current?: string; rubric_group?: '0' | '1' };

export function registerCandidateListRoutes(router: Router): void {
  const gate = [requireServerCandidateList, requireRole('viewer')];

  const page = async (req: Request, res: Response, next: NextFunction, raw: ListRaw) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const parsed = parseCandidateListQuery(raw);
      if (!parsed.ok) return void res.status(400).json(BAD_REQUEST);
      if (phoneTooLong(raw)) return void res.status(400).json(BAD_PHONE);
      answerRead(res, await reader().page(principalOf(req), parsed.filters, parsed.view, {
        after: reviewIdOf(raw.after),
        before: reviewIdOf(raw.before),
      }));
    } catch (e) {
      next(e);
    }
  };
  router.get('/page', ...gate, listInput('query', ['after', 'before']), validateQuery(candidateListPageQuerySchema),
    (req, res, next) => page(req, res, next, req.query as ListRaw));
  router.post('/page', ...gate, listInput('body', ['after', 'before']), validateBody(candidateListPageBodySchema),
    (req, res, next) => page(req, res, next, req.body as ListRaw));

  const facets = async (req: Request, res: Response, next: NextFunction, raw: ListRaw) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const parsed = parseCandidateListQuery(raw);
      if (!parsed.ok) return void res.status(400).json(BAD_REQUEST);
      if (phoneTooLong(raw)) return void res.status(400).json(BAD_PHONE);
      answerRead(res, await reader().facets(principalOf(req), parsed.filters, parsed.view, { rubricGroup: raw.rubric_group !== '0' }));
    } catch (e) {
      next(e);
    }
  };
  router.get('/facets', ...gate, listInput('query', ['rubric_group']), validateQuery(candidateListFacetsQuerySchema),
    (req, res, next) => facets(req, res, next, req.query as ListRaw));
  router.post('/facets', ...gate, listInput('body', ['rubric_group']), validateBody(candidateListFacetsBodySchema),
    (req, res, next) => facets(req, res, next, req.body as ListRaw));

  const reviewNext = async (req: Request, res: Response, next: NextFunction, raw: ListRaw) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const parsed = parseCandidateListQuery(raw);
      const current = reviewIdOf(raw.current);
      if (!parsed.ok || !current) return void res.status(400).json(BAD_REQUEST);
      if (phoneTooLong(raw)) return void res.status(400).json(BAD_PHONE);
      answerRead(res, await reader().reviewNext(principalOf(req), parsed.filters, parsed.view, current));
    } catch (e) {
      next(e);
    }
  };
  router.get('/review-next', ...gate, listInput('query', ['current']), validateQuery(candidateReviewNextQuerySchema),
    (req, res, next) => reviewNext(req, res, next, req.query as ListRaw));
  router.post('/review-next', ...gate, listInput('body', ['current']), validateBody(candidateReviewNextBodySchema),
    (req, res, next) => reviewNext(req, res, next, req.body as ListRaw));

  const pickGate = [requireServerCandidateList, requireRole('admin')];
  // The pick always carries search text: its GET only says to POST (the schema refuses every GET).
  router.get('/pick', ...pickGate, validateQuery(candidatePickQuerySchema), (_req, res) => {
    res.status(400).json(BAD_REQUEST);
  });
  router.post('/pick', ...pickGate, listInput('body', [], false), validateBody(candidatePickBodySchema), async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const body = req.body as { q: string; limit?: string };
      const limit = body.limit ? Number(body.limit) : PICK_DEFAULT_LIMIT;
      answerRead(res, await reader().pick(principalOf(req), normalizeCandidateQuery(body.q), limit));
    } catch (e) {
      next(e);
    }
  });
}
