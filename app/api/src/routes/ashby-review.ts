/**
 * routes/ashby-review.ts — purpose-built read APIs behind the candidate-scoped
 * Ashby review experience (`/ashby/review/:applicationLinkId`).
 *
 * Mounted AFTER the global recruiter-auth + viewer-read-only middleware, so an
 * unauthenticated caller is already rejected with the middleware 401 contract.
 *
 * Design rules (deliberate, security-relevant):
 *   - The opaque `applicationLinkId` is resolved to a candidate/session
 *     SERVER-SIDE. The client never names the candidate id, and no candidate id
 *     or PII rides in the URL.
 *   - The link grants NO new privilege. The exact scope and role rules used by
 *     /api/candidates are re-applied here (every staff role: every candidate); a
 *     candidate outside the caller's scope is treated exactly like an unknown
 *     link.
 *   - Malformed ids, unknown links, links with no resolved candidate, and
 *     out-of-scope links ALL return the identical 404 body, so the surface cannot be
 *     used to enumerate which application links exist.
 *   - Read-only: no route here mutates anything, mints a token, or contacts
 *     Ashby. Nothing is logged or audited from these reads, so no opaque link
 *     id or candidate identifier reaches a log or audit row.
 */

import { Router, type Request } from 'express';
import { supabase } from '../lib/supabase.js';
import { mustRead } from '../lib/db-checked.js';
import { ownerFilterOf, requireRole } from '../lib/rbac.js';
import { readAllPages, type PageResult } from '../lib/id-batches.js';
import { redactCandidatePhone } from '../lib/candidate-phone.js';
import { loadCandidatePhoneProgress, phoneProgressFields } from '../lib/candidate-phone-progress.js';
import { uuidSchema } from '../schemas/common.js';
import { NOTE_READ_MAX_PAGES } from '../schemas/notes.js';
import {
  createCandidateWorkflowStore,
  type CandidateAshbyWorkflowStore,
} from '../integrations/ashby/candidate-workflow.js';
import { respondCandidateWorkflow } from './ashby-candidate-workflow.js';
import { loadCandidateIntakeType } from './candidates.js';

export const ashbyReviewRouter = Router();

/** The single indistinguishable failure body for every unresolvable link. */
const NOT_FOUND = { error: 'application_link_not_found' } as const;

/**
 * Resolve `:applicationLinkId` to the linked candidate id, re-applying the
 * caller's role/ownership scope.
 *
 * Returns `null` for EVERY *authorization* failure mode (malformed, unknown,
 * unlinked, unowned) so callers cannot tell them apart, and `'error'` for a
 * *lookup* failure (connection blip, PostgREST error). The two are distinct on
 * purpose: a database outage must surface as a retryable sanitized 500, not as
 * a permanent "this link was removed or you don't have access". A 500 leaks
 * nothing about existence — it is returned identically for a well-formed link
 * that exists, one that does not, and one owned by someone else.
 */
type ResolvedCandidate = string | null | 'error';

async function resolveScopedCandidateId(req: Request): Promise<ResolvedCandidate> {
  const parsed = uuidSchema.safeParse(req.params.applicationLinkId);
  if (!parsed.success) return null;

  const { data: link, error: linkError } = await supabase
    .from('ashby_application_links')
    .select('candidate_id')
    .eq('provider', 'ashby')
    .eq('id', parsed.data)
    .maybeSingle();
  if (linkError) return 'error';
  const candidateId = (link as { candidate_id: string | null } | null)?.candidate_id ?? null;
  if (!candidateId) return null;

  // Re-apply the candidates-route scope.
  let q = supabase.from('candidates').select('id').eq('id', candidateId);
  const ownerId = ownerFilterOf(req.authUser);
  if (ownerId !== null) q = q.eq('owner_id', ownerId);
  const { data: candidate, error: candidateError } = await q.maybeSingle();
  if (candidateError) return 'error';
  return (candidate as { id: string } | null)?.id ?? null;
}

/**
 * GET /api/integrations/ashby/review/:applicationLinkId
 *
 * The linked candidate's existing Overview + Review payload — the same
 * `{ candidate, sessions, assessments }` envelope as GET /api/candidates/:id,
 * resolved from the opaque application link instead of a candidate id.
 */
ashbyReviewRouter.get('/:applicationLinkId', requireRole('viewer'), async (req, res, next) => {
  try {
    const candidateId = await resolveScopedCandidateId(req);
    if (candidateId === 'error') return next(new Error('failed to resolve review link'));
    if (!candidateId) return res.status(404).json(NOT_FOUND);

    const { data: candidate, error } = await supabase
      .from('candidates')
      .select('*')
      .eq('id', candidateId)
      .single();
    // Existence + ownership were already established above, so anything other
    // than PostgREST's "no rows" (PGRST116 — the row vanished between the two
    // reads) is a lookup failure and must not masquerade as "no access".
    if (error && (error as { code?: string }).code !== 'PGRST116') {
      return next(new Error('failed to load review candidate'));
    }
    if (!candidate) return res.status(404).json(NOT_FOUND);

    // Neither may fail quietly: the page would say "no calls yet" or "no scorecard".
    const sessions = await mustRead('review_sessions_read_failed', supabase
      .from('call_sessions')
      .select('*')
      .eq('candidate_id', candidateId)
      .order('started_at', { ascending: false }));

    const assessments = await mustRead('review_assessments_read_failed', supabase
      .from('assessments')
      .select('*')
      .eq('candidate_id', candidateId)
      .order('created_at', { ascending: false }));

    // The same four phone-progress fields as GET /api/candidates/:id, from the
    // same helper, for the candidate this link already resolved to (so the
    // scoped page says "Abandoned: no answer" where the main pages do, not a
    // stale "Queued"). It never rejects and degrades to unknown.
    //
    // The intake type (M017) comes from the detail's helper too, narrowed to
    // the link this page is addressed by, so the header and the workflow card
    // describe the same application. It never rejects and degrades to null.
    const linkId = uuidSchema.parse(req.params.applicationLinkId);
    const [phoneProgress, intakeType] = await Promise.all([
      loadCandidatePhoneProgress([candidateId]),
      loadCandidateIntakeType(candidateId, (candidate as { resume_id?: unknown }).resume_id, linkId),
    ]);

    // Same envelope as GET /api/candidates/:id, so the SAME redaction. This is
    // a separate code path reading the same `select('*')`: redacting one route
    // and not the other would leave the number readable through the Ashby
    // review pane by every viewer.
    res.json({
      candidate: {
        ...redactCandidatePhone(candidate as Record<string, unknown>, req.authUser?.appRole),
        ...phoneProgressFields(phoneProgress, candidateId, req.authUser?.appRole),
        intake_type: intakeType,
      },
      sessions: sessions ?? [],
      assessments: assessments ?? [],
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/integrations/ashby/review/:applicationLinkId/notes
 *
 * Read-only append-only recruiter notes for the linked candidate. The scoped
 * experience never writes a note — adding one stays on the normal candidate
 * page, which is unchanged. As GET /api/notes: every note, oldest first, read
 * to the end, because a note with no round is read nowhere else.
 */
ashbyReviewRouter.get('/:applicationLinkId/notes', requireRole('viewer'), async (req, res, next) => {
  try {
    const candidateId = await resolveScopedCandidateId(req);
    if (candidateId === 'error') return next(new Error('failed to resolve review link'));
    if (!candidateId) return res.status(404).json(NOT_FOUND);

    const read = await readAllPages(
      (from, to) =>
        supabase
          .from('recruiter_notes')
          .select('id, candidate_id, author_id, note, created_at')
          .eq('candidate_id', candidateId)
          .order('created_at', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to) as unknown as PageResult,
      NOTE_READ_MAX_PAGES,
    );
    if (!read.ok) return next(new Error('failed to list notes'));

    res.json({ notes: read.rows });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/integrations/ashby/review/:applicationLinkId/workflow
 *
 * The SAME read-only workflow projection the normal CandidateDetail Overview
 * card renders, resolved through the SAME link scope as the rest of this
 * router — no new access, no new navigation, no extra field. The scoped shell
 * calls this instead of the candidate-addressed route purely because it never
 * learns a candidate id.
 *
 * It reports the workflow of the link it was ADDRESSED with, not the linked
 * candidate's most recent one. A candidate may hold several Ashby
 * applications; reporting the newest here would silently describe a different
 * application than the page around it, and the card may not show job ids, so
 * the mismatch would be invisible.
 *
 * Access is unchanged: the link is resolved to a candidate server-side and
 * that candidate is checked under the same role and scope rules
 * as every other route in this file. The link itself grants nothing.
 *
 * Consistent with the card everywhere: a linked candidate with no Ashby
 * workflow answers 200 `{ workflow: null }` and the card renders nothing.
 */
export interface AshbyScopedWorkflowDeps {
  /** Injected projection store (tests). Production builds it from the service client. */
  store?: CandidateAshbyWorkflowStore;
}

/**
 * Built as a factory — like its candidate-addressed sibling — so the test seam
 * is a constructor argument rather than an exported mutable module global that
 * any importer could permanently swap under production traffic.
 */
export function createAshbyScopedWorkflowRoute(deps: AshbyScopedWorkflowDeps = {}): Router {
  const router = Router();
  let cached: CandidateAshbyWorkflowStore | undefined = deps.store;
  const store = (): CandidateAshbyWorkflowStore => {
    if (!cached) cached = createCandidateWorkflowStore(supabase as never);
    return cached;
  };

  router.get('/:applicationLinkId/workflow', requireRole('viewer'), async (req, res, next) => {
    try {
      // Authorization first, always: the link is only usable as an address
      // once its candidate has passed the ownership check.
      const candidateId = await resolveScopedCandidateId(req);
      if (candidateId === 'error') return next(new Error('failed to resolve review link'));
      if (!candidateId) return res.status(404).json(NOT_FOUND);

      // Safe by construction: resolveScopedCandidateId returns null for any id
      // that does not parse, so reaching here means the parse succeeded.
      const linkId = uuidSchema.parse(req.params.applicationLinkId);
      await respondCandidateWorkflow(() => store().getForApplicationLink(linkId), res, next);
    } catch (error) {
      next(error);
    }
  });

  return router;
}

ashbyReviewRouter.use(createAshbyScopedWorkflowRoute());
