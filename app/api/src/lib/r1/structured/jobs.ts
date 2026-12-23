/**
 * Structured Lexy bots: the Jobs tab (design v3, sections 1.1 step 8, 2.6, 5.9 row 8, 8.1).
 *
 * A bot is attached to an Ashby job (`r1_bot_job_attachments`, keyed on the Ashby job id) only
 * through `r1_bot_attach_job`, and detached only through `r1_bot_detach_job`; this module calls
 * them and shapes their answers. Before an attach the API checks what the database cannot:
 *   - the interviews switch (`R1_STRUCTURED_INTERVIEWS`, section 8.1): off refuses `structured_off`;
 *   - the public slot rule (5.9 row 8): while public booking is on, a bot is attachable only when
 *     its published length is at most the public slot (`bot_longer_than_public_slot`).
 * A detach is always allowed (it is the safe direction) and names the expected bot, so a dialog
 * opened for one bot never detaches another (`bot_mismatch`).
 */
import { getR1MeetPublicConfig } from '../meet/config.js';
import { StructuredStoreError, type StructuredDb } from './store.js';

export type MappingKind = 'screening' | 'r1_interview';
export type MappingStatus = 'enabled' | 'paused' | 'drift';

export interface JobMapping {
  kind: MappingKind;
  status: MappingStatus;
  label: string | null;
}

/**
 * One job attached to a bot with its live mapping's kind and status; both null when the job has no
 * live mapping ("No live mapping").
 */
export interface BotJob {
  external_job_id: string;
  job_label: string;
  mapping_kind: MappingKind | null;
  mapping_status: MappingStatus | null;
  attached_at: string;
}

/** A job the Attach dialog may pick (a live mapping of either kind) and the bot it runs now, or null (the mock call). */
export interface JobOption {
  external_job_id: string;
  job_label: string;
  mapping_kind: MappingKind;
  mapping_status: MappingStatus;
  bot: { id: string; name: string | null } | null;
}

/** The public booking slot while public booking is on, else null (the rule does not apply). */
export function publicSlotMinutes(): number | null {
  const config = getR1MeetPublicConfig();
  return config.status === 'on' ? config.slot.slotMinutes : null;
}

/** 5.9 row 8: true when a bot of `maxMinutes` would not fit the public slot. */
export function longerThanPublicSlot(maxMinutes: number, slotMinutes: number | null): boolean {
  return slotMinutes !== null && maxMinutes > slotMinutes;
}

function mappingOf(row: Record<string, unknown> | undefined): JobMapping | null {
  if (!row) return null;
  const kind = row.mapping_kind === 'r1_interview' ? 'r1_interview' : 'screening';
  const status = row.status === 'enabled' || row.status === 'paused' || row.status === 'drift' ? row.status : 'paused';
  return { kind, status, label: typeof row.label === 'string' ? row.label : null };
}

/** Live (not archived) mappings of these Ashby jobs, keyed by job id. */
async function liveMappings(db: StructuredDb, jobIds: string[]): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  const unique = [...new Set(jobIds)];
  for (let start = 0; start < unique.length; start += 100) {
    const { data, error } = await db
      .from('ashby_job_mappings')
      .select('external_job_id,mapping_kind,status,label')
      .eq('provider', 'ashby')
      .is('archived_at', null)
      .in('external_job_id', unique.slice(start, start + 100));
    if (error) throw new StructuredStoreError('mappings_read_failed');
    for (const row of (Array.isArray(data) ? data : []) as Array<Record<string, unknown>>) {
      if (typeof row.external_job_id === 'string') out.set(row.external_job_id, row);
    }
  }
  return out;
}

/** The bot's live attachments with each job's live mapping, newest first. */
export async function readBotJobs(db: StructuredDb, botId: string): Promise<BotJob[]> {
  const { data, error } = await db
    .from('r1_bot_job_attachments')
    .select('external_job_id,job_label,attached_at')
    .eq('bot_id', botId)
    .is('detached_at', null)
    .order('attached_at', { ascending: false })
    .limit(500);
  if (error) throw new StructuredStoreError('attachments_read_failed');
  const rows = (Array.isArray(data) ? data : []) as Array<{ external_job_id: string; job_label: string | null; attached_at: string }>;
  const mappings = await liveMappings(db, rows.map((row) => row.external_job_id));
  return rows.map((row) => {
    const mapping = mappingOf(mappings.get(row.external_job_id));
    return {
      external_job_id: row.external_job_id,
      job_label: typeof row.job_label === 'string' ? row.job_label : '',
      mapping_kind: mapping?.kind ?? null,
      mapping_status: mapping?.status ?? null,
      attached_at: row.attached_at,
    };
  });
}

/** The label to store with a new attachment: the job's live mapping label, at most 120 characters. */
export async function jobLabel(db: StructuredDb, externalJobId: string): Promise<string> {
  const mapping = (await liveMappings(db, [externalJobId])).get(externalJobId);
  return typeof mapping?.label === 'string' ? mapping.label.slice(0, 120) : '';
}

/** Every live mapping (either kind) with the bot attached to its job, or the mock call. */
export async function readJobOptions(db: StructuredDb): Promise<JobOption[]> {
  const { data, error } = await db
    .from('ashby_job_mappings')
    .select('external_job_id,mapping_kind,status,label')
    .eq('provider', 'ashby')
    .is('archived_at', null)
    .order('created_at', { ascending: false })
    .limit(500);
  if (error) throw new StructuredStoreError('mappings_read_failed');
  const mappings = ((Array.isArray(data) ? data : []) as Array<Record<string, unknown>>)
    .filter((row) => typeof row.external_job_id === 'string');
  const jobIds = mappings.map((row) => row.external_job_id as string);
  const attached = new Map<string, string>();
  for (let start = 0; start < jobIds.length; start += 100) {
    const { data: rows, error: attachError } = await db
      .from('r1_bot_job_attachments')
      .select('external_job_id,bot_id')
      .eq('provider', 'ashby')
      .is('detached_at', null)
      .in('external_job_id', jobIds.slice(start, start + 100));
    if (attachError) throw new StructuredStoreError('attachments_read_failed');
    for (const row of (Array.isArray(rows) ? rows : []) as Array<{ external_job_id?: unknown; bot_id?: unknown }>) {
      if (typeof row.external_job_id === 'string' && typeof row.bot_id === 'string') attached.set(row.external_job_id, row.bot_id);
    }
  }
  const names = new Map<string, string>();
  const botIds = [...new Set(attached.values())];
  for (let start = 0; start < botIds.length; start += 100) {
    const { data: bots, error: botError } = await db.from('r1_bots').select('id,name').in('id', botIds.slice(start, start + 100));
    if (botError) throw new StructuredStoreError('bots_read_failed');
    for (const bot of (Array.isArray(bots) ? bots : []) as Array<{ id?: unknown; name?: unknown }>) {
      if (typeof bot.id === 'string' && typeof bot.name === 'string') names.set(bot.id, bot.name);
    }
  }
  return mappings.map((row) => {
    const mapping = mappingOf(row) as JobMapping;
    const jobId = row.external_job_id as string;
    const botId = attached.get(jobId);
    return {
      external_job_id: jobId,
      job_label: mapping.label ?? '',
      mapping_kind: mapping.kind,
      mapping_status: mapping.status,
      bot: botId ? { id: botId, name: names.get(botId) ?? null } : null,
    };
  });
}

export type AttachAnswer =
  | { kind: 'ok'; tied: number; attachment_id: string | null; replaced_bot_id: string | null }
  | { kind: 'unchanged'; attachment_id: string | null }
  | { kind: 'refused'; code: string; status: 404 | 409 | 400; extra?: Record<string, unknown> };

const ATTACH_REFUSALS: Record<string, 404 | 409 | 400> = {
  bot_not_found: 404,
  bot_archived: 409,
  bot_not_live: 409,
  no_live_mapping: 409,
  job_has_bot: 409,
  invalid_request: 400,
  actor_required: 400,
};

/** `r1_bot_attach_job`: ties the job's booked, unstarted rounds to the bot (source `job`). */
export async function attachJob(
  db: StructuredDb,
  input: { botId: string; externalJobId: string; label: string; replace: boolean; actor: string },
): Promise<AttachAnswer> {
  const { data, error } = await db.rpc('r1_bot_attach_job', {
    p_bot_id: input.botId,
    p_external_job_id: input.externalJobId,
    p_job_label: input.label,
    p_replace: input.replace,
    p_actor: input.actor,
  });
  if (error || !data || typeof data !== 'object') throw new StructuredStoreError('attach_failed');
  const answer = data as Record<string, unknown>;
  const status = typeof answer.status === 'string' ? answer.status : '';
  const id = (value: unknown) => (typeof value === 'string' ? value : null);
  if (status === 'ok') {
    return {
      kind: 'ok',
      tied: typeof answer.tied === 'number' ? answer.tied : 0,
      attachment_id: id(answer.attachment_id),
      replaced_bot_id: id(answer.replaced_bot_id),
    };
  }
  if (status === 'unchanged') return { kind: 'unchanged', attachment_id: id(answer.attachment_id) };
  const code = ATTACH_REFUSALS[status];
  if (code === undefined) throw new StructuredStoreError('attach_failed');
  return {
    kind: 'refused',
    code: status,
    status: code,
    ...(status === 'job_has_bot' ? { extra: { bot_id: id(answer.bot_id), bot_name: id(answer.bot_name) } } : {}),
  };
}

export type DetachAnswer =
  | { kind: 'ok'; kept: number; untied: number }
  | { kind: 'refused'; code: 'not_attached' | 'bot_mismatch' | 'invalid_request'; status: 404 | 409 | 400 };

/** `r1_bot_detach_job` with the expected bot: keep the booked interviews on it, or give them the mock call. */
export async function detachJob(
  db: StructuredDb,
  input: { botId: string; externalJobId: string; keepBooked: boolean; actor: string },
): Promise<DetachAnswer> {
  const { data, error } = await db.rpc('r1_bot_detach_job', {
    p_external_job_id: input.externalJobId,
    p_keep_booked: input.keepBooked,
    p_actor: input.actor,
    p_expected_bot_id: input.botId,
  });
  if (error || !data || typeof data !== 'object') throw new StructuredStoreError('detach_failed');
  const answer = data as Record<string, unknown>;
  const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  switch (answer.status) {
    case 'ok': return { kind: 'ok', kept: count(answer.kept), untied: count(answer.untied) };
    case 'not_attached': return { kind: 'refused', code: 'not_attached', status: 404 };
    case 'bot_mismatch': return { kind: 'refused', code: 'bot_mismatch', status: 409 };
    case 'invalid_request':
    case 'actor_required': return { kind: 'refused', code: 'invalid_request', status: 400 };
    default: throw new StructuredStoreError('detach_failed');
  }
}

/** `r1_bot_booked_count`: tied, unpinned, live rounds of a job (the Remove dialog). */
export async function bookedCount(db: StructuredDb, externalJobId: string): Promise<{ booked: number; job_tied: number; send_tied: number }> {
  const { data, error } = await db.rpc('r1_bot_booked_count', { p_external_job_id: externalJobId });
  if (error || !data || typeof data !== 'object') throw new StructuredStoreError('booked_count_failed');
  const answer = data as Record<string, unknown>;
  const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  return { booked: count(answer.booked), job_tied: count(answer.job_tied), send_tied: count(answer.send_tied) };
}
