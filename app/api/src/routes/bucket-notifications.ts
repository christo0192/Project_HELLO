/**
 * Candidate buckets: the bell (0225).
 *
 *   GET  /api/bucket-notifications        [S] unread count and up to 30 items
 *   POST /api/bucket-notifications/seen   [S] mark one bucket / one candidate's chat / everything seen
 *
 * [S] = also open to a shared viewer. The database reads the notifications for the login's confirmed email
 * and hides, at read time, those of a bucket the login can no longer open. No comment text is ever in one.
 */
import { Router, type Request, type Response } from 'express';
import { actingUser, callDb, invalidRequest, noStore, refused } from '../lib/buckets.js';
import { requireViewer } from '../lib/rbac.js';
import { bucketNotificationsSeenBody } from '../schemas/buckets.js';

export const bucketNotificationsRouter = Router();

bucketNotificationsRouter.use(noStore);
bucketNotificationsRouter.use(requireViewer);

bucketNotificationsRouter.get('/', async (req: Request, res: Response) => {
  const answer = await callDb(res, 'candidate_bucket_notifications', { p_user: actingUser(req) });
  if (!answer || refused(res, answer)) return;
  res.status(200).json({ unread: answer.unread, items: answer.items });
});

bucketNotificationsRouter.post('/seen', async (req: Request, res: Response) => {
  const body = bucketNotificationsSeenBody.safeParse(req.body);
  if (!body.success) return invalidRequest(res);
  const data = body.data;
  const answer = await callDb(res, 'candidate_bucket_notifications_seen', {
    p_user: actingUser(req),
    p_bucket: 'all' in data ? null : data.bucket_id,
    p_candidate: 'all' in data ? null : (data.candidate_id ?? null),
    p_all: 'all' in data,
  });
  if (!answer || refused(res, answer)) return;
  res.status(200).json({ unread: answer.unread });
});
