/**
 * Structured Lexy bots: the default of the dashboard send's "Interview" select (design v3,
 * sections 3.2 and 3.6; m10).
 *
 * WHO. The people who may send the candidate an R1 round (`candidateAccess` in `routes/r1.ts`):
 * admin and viewer any candidate, an interviewer a candidate they own or one nobody owns yet (the
 * send would claim it; this read claims nothing); 404 for a candidate that does not exist, 403 for
 * one owned by someone else. The logic is copied, not imported, because `routes/r1.ts` is another slice's hot file;
 * `lib/r1/recording/access.ts` does the same for the same reason.
 *
 * WHAT. The bot attached to the job of the candidate's newest Ashby application whose job has a live
 * attachment, when that bot is live; otherwise null and the mock call. It reads nothing else of the
 * candidate (no name, no resume, no contact detail) and writes nothing.
 */
import { StructuredStoreError, type StructuredDb } from './store.js';

export type SuggestReason =
  | 'job_bot'
  | 'no_ashby_job'
  | 'job_has_no_bot'
  | 'bot_not_live'
  | 'structured_off';

export interface SuggestAnswer {
  bot: { id: string; name: string; version: number | null } | null;
  reason: SuggestReason;
}

export type CandidateReadAccess = 'allowed' | 'denied' | 'not_found';

/**
 * Who may ask for the send suggestion: the rule of the send itself (`candidateAccess(write=true)` of
 * `routes/r1.ts`), read only. Admin and viewer any candidate; an interviewer a candidate they own, or
 * one nobody owns yet (the send would claim it; this read claims nothing); a candidate owned by
 * someone else is refused.
 */
export async function candidateReadAccess(
  db: StructuredDb,
  actor: { id: string; appRole: 'admin' | 'interviewer' | 'viewer' },
  candidateId: string,
): Promise<CandidateReadAccess> {
  const { data, error } = await db.from('candidates').select('id,owner_id').eq('id', candidateId).maybeSingle();
  if (error) throw new StructuredStoreError('candidate_read_failed');
  if (!data) return 'not_found';
  if (actor.appRole === 'admin' || actor.appRole === 'viewer') return 'allowed';
  const owner = (data as { owner_id?: unknown }).owner_id;
  return owner === actor.id || owner === null || owner === undefined ? 'allowed' : 'denied';
}

/** The suggested bot for a candidate the caller may read (the route checks access first). */
export async function suggestBot(db: StructuredDb, candidateId: string): Promise<SuggestAnswer> {
  const { data: links, error: linkError } = await db
    .from('ashby_application_links')
    .select('external_job_id,created_at')
    .eq('provider', 'ashby')
    .eq('candidate_id', candidateId)
    .not('external_job_id', 'is', null)
    .order('created_at', { ascending: false })
    .limit(50);
  if (linkError) throw new StructuredStoreError('links_read_failed');
  const jobIds: string[] = [];
  for (const link of (Array.isArray(links) ? links : []) as Array<{ external_job_id?: unknown }>) {
    if (typeof link.external_job_id === 'string' && !jobIds.includes(link.external_job_id)) jobIds.push(link.external_job_id);
  }
  if (jobIds.length === 0) return { bot: null, reason: 'no_ashby_job' };

  const { data: attachments, error: attachError } = await db
    .from('r1_bot_job_attachments')
    .select('external_job_id,bot_id')
    .eq('provider', 'ashby')
    .is('detached_at', null)
    .in('external_job_id', jobIds);
  if (attachError) throw new StructuredStoreError('attachments_read_failed');
  const byJob = new Map<string, string>();
  for (const row of (Array.isArray(attachments) ? attachments : []) as Array<{ external_job_id?: unknown; bot_id?: unknown }>) {
    if (typeof row.external_job_id === 'string' && typeof row.bot_id === 'string') byJob.set(row.external_job_id, row.bot_id);
  }
  // The newest application whose job has a bot decides.
  const botId = jobIds.map((job) => byJob.get(job)).find((id): id is string => typeof id === 'string');
  if (!botId) return { bot: null, reason: 'job_has_no_bot' };

  const { data: bot, error: botError } = await db
    .from('r1_bots')
    .select('id,name,status,latest_version_id')
    .eq('id', botId)
    .maybeSingle();
  if (botError) throw new StructuredStoreError('bot_read_failed');
  const row = bot as { id?: unknown; name?: unknown; status?: unknown; latest_version_id?: unknown } | null;
  if (!row || row.status !== 'live' || typeof row.id !== 'string' || typeof row.name !== 'string') {
    return { bot: null, reason: 'bot_not_live' };
  }
  let version: number | null = null;
  if (typeof row.latest_version_id === 'string') {
    const { data: latest, error: versionError } = await db
      .from('r1_bot_versions')
      .select('version')
      .eq('id', row.latest_version_id)
      .maybeSingle();
    if (versionError) throw new StructuredStoreError('version_read_failed');
    const number = (latest as { version?: unknown } | null)?.version;
    version = typeof number === 'number' ? number : null;
  }
  return { bot: { id: row.id, name: row.name, version }, reason: 'job_bot' };
}
