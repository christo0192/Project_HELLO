/**
 * Structured Lexy bots: the Jobs tab (design v3, sections 1.1 step 8, 2.6, 5.9 row 8, 8.1).
 *
 * A bot is attached to an Ashby job (`r1_bot_job_attachments`, keyed on the Ashby job id) only
 * through `r1_bot_attach_job`, and detached only through `r1_bot_detach_job`; this module calls
 * them and shapes their answers. Before an attach the API checks what the database cannot:
 *   - the interviews switch (`R1_STRUCTURED_INTERVIEWS`, section 8.1): off refuses `structured_off`;
 *   - the public slot rule (no time pressure, rulings R2.3): while public booking is on, a bot whose
 *     published estimate is longer than the public slot is STILL attached; the answer carries the
 *     warning `public_slot_too_short` with `{estimate_minutes, slot_minutes}`.
 * After a successful attach the answer also says how many booked Meet interviews of the job already
 * have their Recall bot (`booked_before_attach`, rulings R2.5): those keep the 45-minute call timer.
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

/**
 * Rulings R2.3: true when a bot whose estimate is `estimateMinutes` (whole minutes, rounded up) is
 * longer than the public slot. A warning only, never a refusal.
 */
export function longerThanPublicSlot(estimateMinutes: number, slotMinutes: number | null): boolean {
  return slotMinutes !== null && estimateMinutes > slotMinutes;
}

/** Booking statuses whose Recall bot already exists and has not finished its call (bookings-read.ts). */
const BOOKING_STATUSES_WITH_BOT = ['bot_scheduled', 'bot_joining', 'human_present', 'in_call'] as const;
/** At most this many tied rounds are looked at; the count is then a lower bound (never a guess upward). */
export const BOOKED_BEFORE_ATTACH_MAX_ROUNDS = 1000;

/**
 * Rulings R2.5: the booked Meet interviews of `externalJobId` that run on `botId` through the job and
 * whose Recall bot was already created (a live booking with a bot, slot not over). Their Recall bot keeps
 * the 45-minute call timer it was created with: no path here updates or re-creates a scheduled bot.
 * Reads (each bounded): the bot's unstarted, unpinned Meet rounds tied by a job (at most 1000), their
 * live bookings with a bot (ids in pages of 100), and those bookings' Ashby application links (the job a
 * round belongs to, as `r1_structured_round_job` reads it). Null when a read fails: the attach itself is
 * done by then, so the count is reported unknown rather than failing the answer.
 *
 * KNOWN OVER-COUNT (review of PR #701, minor 4). On a REPLACE (`replaced_bot_id` set), the bookings of
 * the job's rounds (re-tied from the replaced structured bot, or untied until now) are counted too,
 * although a Recall bot created while that bot was attached (and this API was live) already carries the
 * 90-minute timer. They cannot be told apart cheaply: after `r1_bot_attach_job` a re-tied round looks
 * like a newly tied one,
 * and no column records when a booking's Recall bot was created (or under which API), so excluding them
 * could also hide bots made with 45 minutes before this API was deployed. The same holds for a round a
 * detach-with-keep left on this bot earlier. So on a replace the count may name interviews that in fact
 * have the longer timer.
 */
export async function bookedBeforeAttach(
  db: StructuredDb,
  input: { botId: string; externalJobId: string; nowIso: string },
): Promise<number | null> {
  try {
    const { data: roundRows, error: roundError } = await db
      .from('interview_rounds')
      .select('id')
      .eq('r1_bot_id', input.botId)
      .eq('r1_bot_tie_source', 'job')
      .is('r1_bot_resolved_at', null)
      .eq('channel', 'meet')
      .eq('starts_used', 0)
      .in('status', ['invited', 'in_progress'])
      .gt('expires_at', input.nowIso)
      .limit(BOOKED_BEFORE_ATTACH_MAX_ROUNDS);
    if (roundError) return null;
    const roundIds = ((Array.isArray(roundRows) ? roundRows : []) as Array<{ id?: unknown }>)
      .map((row) => row.id)
      .filter((id): id is string => typeof id === 'string');
    const bookings: Array<{ id: string; application: string }> = [];
    for (let start = 0; start < roundIds.length; start += 100) {
      const { data, error } = await db
        .from('r1_meet_bookings')
        .select('id,ashby_application_id')
        .in('round_id', roundIds.slice(start, start + 100))
        .in('status', BOOKING_STATUSES_WITH_BOT)
        .not('recall_bot_id', 'is', null)
        .gt('end_at', input.nowIso);
      if (error) return null;
      for (const row of (Array.isArray(data) ? data : []) as Array<{ id?: unknown; ashby_application_id?: unknown }>) {
        if (typeof row.id === 'string' && typeof row.ashby_application_id === 'string') {
          bookings.push({ id: row.id, application: row.ashby_application_id });
        }
      }
    }
    const applications = [...new Set(bookings.map((booking) => booking.application))];
    const jobOf = new Map<string, string>();
    for (let start = 0; start < applications.length; start += 100) {
      const { data, error } = await db
        .from('ashby_application_links')
        .select('external_application_id,external_job_id')
        .eq('provider', 'ashby')
        .in('external_application_id', applications.slice(start, start + 100));
      if (error) return null;
      for (const row of (Array.isArray(data) ? data : []) as Array<{ external_application_id?: unknown; external_job_id?: unknown }>) {
        if (typeof row.external_application_id === 'string' && typeof row.external_job_id === 'string') {
          jobOf.set(row.external_application_id, row.external_job_id);
        }
      }
    }
    return new Set(bookings.filter((booking) => jobOf.get(booking.application) === input.externalJobId).map((booking) => booking.id)).size;
  } catch {
    return null;
  }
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
