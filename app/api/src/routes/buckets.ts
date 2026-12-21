/**
 * Candidate buckets (0225): a person's own sets of candidates, shared with company colleagues by email,
 * with a Yes / No / Maybe and comment chat per candidate.
 *
 *   GET    /api/buckets                                          [S] mine and shared with me
 *   POST   /api/buckets                                          create (optionally with candidates), or (0228) one
 *                                                                 that fills itself from the page's filters (`rule_params`)
 *   GET    /api/buckets/for-candidate/:candidateId               staff: my buckets and those that hold the candidate
 *   GET    /api/buckets/:id                                      [S] the bucket, its rows, the shares (owner)
 *   PATCH  /api/buckets/:id                                      owner: rename, recolour
 *   DELETE /api/buckets/:id                                      owner: archive
 *   POST   /api/buckets/:id/members                              owner: add / remove candidates
 *   POST   /api/buckets/:id/move                                 owner of both: move candidates, all or nothing
 *   POST   /api/buckets/:id/shares                               owner: share with a colleague by email
 *   DELETE /api/buckets/:id/shares/:shareId                      owner: stop sharing with a person
 *   GET    /api/buckets/:id/candidates/:candidateId/messages     [S] the chat
 *   POST   /api/buckets/:id/candidates/:candidateId/messages     [S] post a mark and / or comment
 *
 * [S] = also open to a shared viewer (lib/shared-viewer-routes.ts). The database decides access from the
 * login's CONFIRMED email on every request: a person without access gets the same 404 `not_found` as for a
 * bucket that does not exist. Nothing here reads or writes a table: every change is one database function
 * that also writes its own audit row (ids and counts only), so there is no recordAudit call, and no name,
 * email, comment or candidate name is ever logged.
 *
 * Buckets that fill themselves (0228): GET / answers `auto: true` when the database has them (the web shows the
 * feature only then); GET /:id answers an automatic bucket's `total`, `total_capped`, `paused`, `stale`,
 * `facts_as_of` and, to the owner only, `rule_params`; an automatic bucket takes no hand edits (422 `auto_bucket`)
 * and no post for someone who no longer matches it (409 `not_matching`).
 */
import { Router, type Request, type Response } from 'express';
import {
  actingUser, callDb, invalidRequest, isStaffReader, noStore, refuseShared, refused, scopeOwner,
} from '../lib/buckets.js';
import { parseBucketRuleParams } from '../lib/bucket-rule.js';
import { requireViewer } from '../lib/rbac.js';
import {
  bucketCandidateParams, bucketIdParams, bucketMembersBody, bucketMessageBody, bucketMoveBody,
  bucketShareBody, bucketShareParams, bucketThreadParams, createBucketBody, updateBucketBody,
} from '../schemas/buckets.js';

export const bucketsRouter = Router();

bucketsRouter.use(noStore);
bucketsRouter.use(requireViewer);
// A HEAD must never open a bucket (opening marks a share seen).
bucketsRouter.use((req, res, next) => {
  if (req.method === 'HEAD') {
    res.status(405).set('Allow', 'GET').end();
    return;
  }
  next();
});

const pick = (answer: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(keys.map((k) => [k, answer[k]]));

bucketsRouter.get('/', async (req: Request, res: Response) => {
  const answer = await callDb(res, 'candidate_bucket_list', { p_user: actingUser(req) });
  if (!answer || refused(res, answer)) return;
  res.status(200).json(pick(answer, ['buckets', 'auto']));
});

bucketsRouter.post('/', async (req: Request, res: Response) => {
  if (refuseShared(req, res)) return;
  const body = createBucketBody.safeParse(req.body);
  if (!body.success) return invalidRequest(res);
  // A bucket that fills itself: the rule and its rebuilt address (never the text as sent). The two arguments are
  // sent only then, so a picked bucket is made the same way on every database.
  let ruleArgs: Record<string, unknown> = {};
  if (body.data.rule_params !== undefined) {
    const rule = parseBucketRuleParams(body.data.rule_params);
    if (!rule.ok) {
      res.status(rule.status).json(rule.body);
      return;
    }
    ruleArgs = { p_rule: rule.rule, p_rule_params: rule.params };
  }
  const answer = await callDb(res, 'candidate_bucket_create', {
    p_user: actingUser(req),
    p_name: body.data.name,
    p_colour: body.data.colour ?? null,
    p_ids: body.data.candidate_ids ?? [],
    p_scope_owner: scopeOwner(req),
    ...ruleArgs,
  });
  if (!answer || refused(res, answer)) return;
  res.status(201).json(pick(answer, ['bucket', 'added', 'skipped']));
});

// Registered before `/:id`: `for-candidate` is no UUID, and the shared-viewer list does not carry it.
bucketsRouter.get('/for-candidate/:candidateId', async (req: Request, res: Response) => {
  if (refuseShared(req, res)) return;
  const params = bucketCandidateParams.safeParse(req.params);
  if (!params.success) return invalidRequest(res);
  const answer = await callDb(res, 'candidate_bucket_for_candidate', {
    p_user: actingUser(req),
    p_candidate: params.data.candidateId,
    p_scope_owner: scopeOwner(req),
  });
  if (!answer || refused(res, answer)) return;
  res.status(200).json(pick(answer, ['mine', 'visible']));
});

bucketsRouter.get('/:id', async (req: Request, res: Response) => {
  const params = bucketIdParams.safeParse(req.params);
  if (!params.success) return invalidRequest(res);
  const answer = await callDb(res, 'candidate_bucket_open', {
    p_user: actingUser(req),
    p_bucket: params.data.id,
    p_staff: isStaffReader(req),
    p_scope_owner: scopeOwner(req),
  });
  if (!answer || refused(res, answer)) return;
  res.status(200).json(pick(answer, ['bucket', 'rows', 'shares', 'total', 'total_capped', 'paused', 'stale', 'facts_as_of', 'rule_params']));
});

bucketsRouter.patch('/:id', async (req: Request, res: Response) => {
  if (refuseShared(req, res)) return;
  const params = bucketIdParams.safeParse(req.params);
  const body = updateBucketBody.safeParse(req.body);
  if (!params.success || !body.success) return invalidRequest(res);
  const answer = await callDb(res, 'candidate_bucket_update', {
    p_user: actingUser(req),
    p_bucket: params.data.id,
    p_name: body.data.name ?? null,
    p_colour: body.data.colour ?? null,
  });
  if (!answer || refused(res, answer)) return;
  res.status(200).json(pick(answer, ['bucket']));
});

bucketsRouter.delete('/:id', async (req: Request, res: Response) => {
  if (refuseShared(req, res)) return;
  const params = bucketIdParams.safeParse(req.params);
  if (!params.success) return invalidRequest(res);
  const answer = await callDb(res, 'candidate_bucket_archive', { p_user: actingUser(req), p_bucket: params.data.id });
  if (!answer || refused(res, answer)) return;
  res.status(200).json({ ok: true });
});

bucketsRouter.post('/:id/members', async (req: Request, res: Response) => {
  if (refuseShared(req, res)) return;
  const params = bucketIdParams.safeParse(req.params);
  const body = bucketMembersBody.safeParse(req.body);
  if (!params.success || !body.success) return invalidRequest(res);
  const answer = await callDb(res, 'candidate_bucket_edit_members', {
    p_user: actingUser(req),
    p_bucket: params.data.id,
    p_add: body.data.add ?? [],
    p_remove: body.data.remove ?? [],
    p_scope_owner: scopeOwner(req),
  });
  if (!answer || refused(res, answer)) return;
  res.status(200).json(pick(answer, ['added', 'removed', 'skipped', 'size']));
});

bucketsRouter.post('/:id/move', async (req: Request, res: Response) => {
  if (refuseShared(req, res)) return;
  const params = bucketIdParams.safeParse(req.params);
  const body = bucketMoveBody.safeParse(req.body);
  if (!params.success || !body.success) return invalidRequest(res);
  const answer = await callDb(res, 'candidate_bucket_move', {
    p_user: actingUser(req),
    p_from: params.data.id,
    p_to: body.data.to,
    p_ids: body.data.candidate_ids,
    p_scope_owner: scopeOwner(req),
  });
  if (!answer || refused(res, answer)) return;
  res.status(200).json(pick(answer, ['moved', 'skipped', 'size_from', 'size_to']));
});

bucketsRouter.post('/:id/shares', async (req: Request, res: Response) => {
  if (refuseShared(req, res)) return;
  const params = bucketIdParams.safeParse(req.params);
  const body = bucketShareBody.safeParse(req.body);
  if (!params.success || !body.success) return invalidRequest(res);
  const answer = await callDb(res, 'candidate_bucket_share', {
    p_user: actingUser(req),
    p_bucket: params.data.id,
    p_email: body.data.email,
  });
  if (!answer || refused(res, answer)) return;
  res.status(201).json(pick(answer, ['share']));
});

bucketsRouter.delete('/:id/shares/:shareId', async (req: Request, res: Response) => {
  if (refuseShared(req, res)) return;
  const params = bucketShareParams.safeParse(req.params);
  if (!params.success) return invalidRequest(res);
  const answer = await callDb(res, 'candidate_bucket_unshare', {
    p_user: actingUser(req),
    p_bucket: params.data.id,
    p_share: params.data.shareId,
  });
  if (!answer || refused(res, answer)) return;
  res.status(200).json({ ok: true });
});

bucketsRouter.get('/:id/candidates/:candidateId/messages', async (req: Request, res: Response) => {
  const params = bucketThreadParams.safeParse(req.params);
  if (!params.success) return invalidRequest(res);
  const answer = await callDb(res, 'candidate_bucket_thread', {
    p_user: actingUser(req),
    p_bucket: params.data.id,
    p_candidate: params.data.candidateId,
  });
  if (!answer || refused(res, answer)) return;
  res.status(200).json(pick(answer, ['messages', 'can_post', 'matches']));
});

// The author's name and email come from the Google login inside the database function: the body has no field for them.
bucketsRouter.post('/:id/candidates/:candidateId/messages', async (req: Request, res: Response) => {
  const params = bucketThreadParams.safeParse(req.params);
  const body = bucketMessageBody.safeParse(req.body);
  if (!params.success || !body.success) return invalidRequest(res);
  const answer = await callDb(res, 'candidate_bucket_post', {
    p_user: actingUser(req),
    p_bucket: params.data.id,
    p_candidate: params.data.candidateId,
    p_mark: body.data.mark ?? null,
    p_body: body.data.body ?? null,
  });
  if (!answer || refused(res, answer)) return;
  res.status(201).json(pick(answer, ['message']));
});
