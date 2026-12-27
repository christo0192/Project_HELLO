/**
 * whatsapp/source-store.ts: the database calls of "Sources" in Bot knowledge (M067, migration 0259). Every call
 * is one service-role RPC and every decision is in SQL. What comes back is parsed strictly: an `ok` answer that
 * is not in the shape of the contract becomes `{ status: 'bad_answer' }`, and keys nobody asked for are dropped,
 * so nothing unexpected reaches a screen.
 *
 * A failed call answers `{ status: 'db_error' }` (the error text is never passed on: it could hold an address or
 * a text), or `{ status: 'not_deployed' }` while the migration is not there. Never throws, never logs.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { Source, SourceBot, SourceEvent, SourceKind, SourcePool, SourceRow, SourceSwitches } from '../../routes/whatsapp-sources-types.js';
import { isMissingFunction } from './store.js';

/** Any answer that is not `ok`: the status of the contract and its extra fields, unparsed. */
export interface SourceRefusal { ok: false; status: string; [extra: string]: unknown }
export type SourceAnswer<T> = ({ ok: true } & T) | SourceRefusal;

/** The version the screen shows, and who presses. */
export interface SourcePress { expectedVersion: number; actorId: string; now: string }

export interface SourceAdd {
  kind: SourceKind;
  label: string;
  url: string | null;
  fileLabel: string | null;
  bot: SourceBot;
  /** Null = all jobs. */
  jobMappingId: string | null;
}

/** One section as `whatsapp_source_read_done` takes it. */
export interface SourceReadSection {
  title: string;
  body: string | null;
  held: Array<{ text: string; reason: string }>;
  hidden: boolean;
  lock_reason: string | null;
  /** The judge's codes (source-judge.ts), added by the queue. Missing or null: not judged. */
  judged?: string[] | null;
}

export interface SourceList {
  switches: SourceSwitches; sources: SourceRow[]; open: number; archived: number; pools: SourcePool[];
  limits: { max_open: number; max_sections: number; max_live_chars: number };
}
export interface SourceCountsAnswer { switches: SourceSwitches; waiting: number; needs_review: number; page_changed: number; cannot_check: number }

/** What the reading queue may use: calls that no person makes. */
export interface SourceReadStore {
  /** For each section: is this very text in a stored version (`known`), and what the judge said of it there. */
  judged(id: string, sections: ReadonlyArray<{ title: string; body: string | null }>): Promise<SourceAnswer<{ sections: Array<{ known: boolean; judged: string[] | null }> }>>;
  readStart(id: string, attempt: number, now: string): Promise<SourceAnswer<{ kind: SourceKind; url: string | null; all_jobs: boolean }>>;
  readDone(r: { id: string; attempt: number; kind: SourceKind; fileLabel: string | null; sections: SourceReadSection[]; cut: boolean; now: string }): Promise<SourceAnswer<{ outcome: string }>>;
  readFailed(id: string, attempt: number, code: string, host: string | null, now: string): Promise<SourceAnswer<object>>;
}

/** A link the daily check has claimed. Its reading counts as started: no `readStart`. */
export interface SourceCheckItem { id: string; attempt: number; url: string | null; all_jobs: boolean }

/** The staff calls. The router lets admins only through, so the role sent is always `admin`; SQL checks it again. */
export interface SourceStore extends SourceReadStore {
  list(includeArchived: boolean, now: string): Promise<SourceAnswer<SourceList>>;
  get(id: string, now: string): Promise<SourceAnswer<{ switches: SourceSwitches; source: Source; events: SourceEvent[] }>>;
  overview(now: string): Promise<SourceAnswer<SourceCountsAnswer>>;
  add(a: SourceAdd, actorId: string, now: string): Promise<SourceAnswer<{ source: SourceRow; attempt: number }>>;
  readAgain(id: string, actorId: string, now: string): Promise<SourceAnswer<{ source: SourceRow; attempt: number }>>;
  sectionUse(id: string, sectionId: string, use: boolean, waitingVersionId: string, p: SourcePress): Promise<SourceAnswer<{ source: SourceRow }>>;
  makeLive(id: string, waitingVersionId: string, p: SourcePress): Promise<SourceAnswer<{ source: SourceRow }>>;
  editLive(id: string, p: SourcePress): Promise<SourceAnswer<{ source: SourceRow }>>;
  keepOld(id: string, waitingVersionId: string, p: SourcePress): Promise<SourceAnswer<{ source: SourceRow }>>;
  setJob(id: string, jobMappingId: string, p: SourcePress): Promise<SourceAnswer<{ source: SourceRow }>>;
  archive(id: string, p: SourcePress): Promise<SourceAnswer<{ source: SourceRow }>>;
  restore(id: string, p: SourcePress): Promise<SourceAnswer<{ source: SourceRow }>>;
  remove(id: string, p: SourcePress): Promise<SourceAnswer<{ id: string }>>;
  settingsWrite(enabled: boolean, p: SourcePress): Promise<SourceAnswer<{ switches: SourceSwitches }>>;
  /** The daily check (source-watch.ts), no person: the next links that are due, now this server's. Empty outside the hours or switched off. */
  checkClaim(limit: number, now: string): Promise<SourceAnswer<{ items: SourceCheckItem[] }>>;
}

/** What a chat turn and Try it read (0259 section 5). They answer 0259's own shape, or only a `status` when unread. */
export interface SourceTurnStore {
  /** Christy's live sections, by thread. */
  forThread(threadId: string): Promise<Record<string, unknown>>;
  /** Lexy's live sections, by invite. */
  forInvite(inviteId: string): Promise<Record<string, unknown>>;
  /** Try it (S20, S25): live text, or with `drafts` the waiting version of a source instead, whatever the switches say. */
  tryPages(bot: 'christy' | 'lexy', jobMappingId: string | null, drafts: boolean): Promise<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------------------------

const text = z.string();
const maybe = z.string().nullable();
const count = z.number().int().min(0);
const KIND = z.enum(['link', 'pdf', 'word', 'html']);
const BOT = z.enum(['christy', 'lexy', 'both']);
const ONE_BOT = z.enum(['christy', 'lexy']);

const switches = z.object({
  enabled: z.boolean(), version: count, updated_at: maybe, updated_by_name: maybe, knowledge_enabled: z.boolean(), in_use: z.boolean(),
});
const version = z.object({
  version_id: text, read_at: text, live_at: maybe, live_by_name: maybe, cut: z.boolean(),
  counts: z.object({ sections: count, on: count, locked: count, held_lines: count, new: count, changed: count, chars: count }),
  same_text_as_live: z.boolean().default(false),
});
const section = z.object({
  id: text, position: count, title: text, body: maybe, held: z.array(z.object({ text, reason: text })),
  use: z.boolean(), locked: z.boolean(), lock_reason: maybe, judged: z.array(text).nullable(), hidden: z.boolean(), mark: z.enum(['same', 'new', 'changed']),
  // No usable text (only held lines were there): SQL refuses the switch as `locked`, so the screen must show it so.
}).transform((s) => ({ ...s, locked: s.locked || s.body === null }));
const versionFull = version.extend({ sections: z.array(section) });

const base = {
  id: text, kind: KIND, label: text, url: maybe, file_label: maybe, bot: BOT, all_jobs: z.boolean(),
  job_mapping_id: maybe, job_title: maybe, job_removed: z.boolean(),
  status: z.enum(['waiting', 'reading', 'failed', 'needs_review', 'live', 'page_changed', 'archived']),
  in_use: z.boolean(), version: count,
  read: z.object({
    state: z.enum(['idle', 'waiting', 'reading', 'failed']), code: maybe, host: maybe, attempt: count, queued_at: maybe, started_at: maybe,
  }),
  last_read_at: maybe, check_failed_since: maybe, check_failed_code: maybe, check_failed_host: maybe, archived_at: maybe, created_at: text, created_by_name: maybe,
  updated_at: text, updated_by_name: maybe,
};
const row = z.object({ ...base, live: version.nullable(), waiting: version.nullable() });
const full = z.object({ ...base, live: versionFull.nullable(), waiting: versionFull.nullable() });

const SHAPES = {
  list: z.object({
    switches, sources: z.array(row), open: count, archived: count,
    pools: z.array(z.object({ bot: ONE_BOT, job_mapping_id: maybe, chars: count })),
    limits: z.object({ max_open: count, max_sections: count, max_live_chars: count }),
  }),
  get: z.object({
    switches, source: full,
    events: z.array(z.object({ at: text, action: text, by_name: maybe, code: maybe, sections_on: count.nullable(), chars: count.nullable() })),
  }),
  overview: z.object({ switches, waiting: count, needs_review: count, page_changed: count, cannot_check: count }),
  started: z.object({ source: row, attempt: count }),
  source: z.object({ source: row }),
  switches: z.object({ switches }),
  id: z.object({ id: text }),
  readStart: z.object({ kind: KIND, url: maybe, all_jobs: z.boolean() }),
  readDone: z.object({ outcome: text }),
  judged: z.object({ sections: z.array(z.object({ known: z.boolean(), judged: z.array(text).nullable() })) }),
  checkClaim: z.object({ items: z.array(z.object({ id: text, attempt: count, url: maybe, all_jobs: z.boolean() })) }),
  nothing: z.object({}),
  // The sections themselves are re-checked one by one (source-pages.ts), so one bad row never costs the others.
  turn: z.object({ enabled: z.boolean(), pages: z.array(z.unknown()) }),
  try: z.object({ pages: z.array(z.unknown()) }),
};

const refusal = (status: string, extra: Record<string, unknown> = {}): SourceRefusal => ({ ...extra, status, ok: false });

export function createSupabaseSourceStore(client: SupabaseClient): SourceStore & SourceTurnStore {
  async function call<T extends object>(fn: string, args: Record<string, unknown>, shape: z.ZodType<T>): Promise<SourceAnswer<T>> {
    try {
      const { data, error } = await client.rpc(fn, args);
      if (error) return refusal(isMissingFunction(error) ? 'not_deployed' : 'db_error');
      if (data === null || typeof data !== 'object' || Array.isArray(data)) return refusal('bad_answer');
      const j = data as Record<string, unknown>;
      if (typeof j.status !== 'string') return refusal('bad_answer');
      if (j.status !== 'ok') return refusal(j.status, j);
      const parsed = shape.safeParse(j);
      return parsed.success ? { ...parsed.data, ok: true } : refusal('bad_answer');
    } catch {
      return refusal('db_error');
    }
  }
  const role = { p_actor_role: 'admin' } as const;
  /** A turn's read as the readers in knowledge.ts take it: `ok` with its fields, or only the code. */
  const turnRead = async <T extends object>(fn: string, args: Record<string, unknown>, shape: z.ZodType<T>): Promise<Record<string, unknown>> => {
    const a = await call(fn, args, shape);
    if (!a.ok) return { status: a.status };
    return { ...a, status: 'ok' };
  };
  const press = (p: SourcePress) => ({ p_expected_version: p.expectedVersion, p_actor: p.actorId, ...role, p_now: p.now });

  return {
    list: (includeArchived, now) => call('whatsapp_source_list', { p_include_archived: includeArchived, ...role, p_now: now }, SHAPES.list),
    get: (id, now) => call('whatsapp_source_get', { p_id: id, ...role, p_now: now }, SHAPES.get),
    overview: (now) => call('whatsapp_source_overview', { ...role, p_now: now }, SHAPES.overview),
    add: (a, actorId, now) => call('whatsapp_source_add', {
      p_kind: a.kind, p_label: a.label, p_url: a.url, p_file_label: a.fileLabel, p_bot: a.bot, p_job_mapping_id: a.jobMappingId,
      p_actor: actorId, ...role, p_now: now,
    }, SHAPES.started),
    readAgain: (id, actorId, now) => call('whatsapp_source_read_again', { p_id: id, p_actor: actorId, ...role, p_now: now }, SHAPES.started),
    sectionUse: (id, sectionId, use, waitingVersionId, p) => call('whatsapp_source_section_use', {
      p_id: id, p_section_id: sectionId, p_use: use, p_waiting_version_id: waitingVersionId, ...press(p),
    }, SHAPES.source),
    makeLive: (id, waitingVersionId, p) => call('whatsapp_source_make_live', { p_id: id, p_waiting_version_id: waitingVersionId, ...press(p) }, SHAPES.source),
    editLive: (id, p) => call('whatsapp_source_edit_live', { p_id: id, ...press(p) }, SHAPES.source),
    keepOld: (id, waitingVersionId, p) => call('whatsapp_source_keep_old', { p_id: id, p_waiting_version_id: waitingVersionId, ...press(p) }, SHAPES.source),
    setJob: (id, jobMappingId, p) => call('whatsapp_source_set_job', { p_id: id, p_job_mapping_id: jobMappingId, ...press(p) }, SHAPES.source),
    archive: (id, p) => call('whatsapp_source_archive', { p_id: id, ...press(p) }, SHAPES.source),
    restore: (id, p) => call('whatsapp_source_restore', { p_id: id, ...press(p) }, SHAPES.source),
    remove: (id, p) => call('whatsapp_source_delete', { p_id: id, ...press(p) }, SHAPES.id),
    settingsWrite: (enabled, p) => call('whatsapp_source_settings_write', { p_enabled: enabled, ...press(p) }, SHAPES.switches),
    readStart: (id, attempt, now) => call('whatsapp_source_read_start', { p_id: id, p_attempt: attempt, p_now: now }, SHAPES.readStart),
    judged: (id, sections) => call('whatsapp_source_judged', { p_id: id, p_sections: sections.map(({ title, body }) => ({ title, body })) }, SHAPES.judged),
    readDone: (r) => call('whatsapp_source_read_done', {
      p_id: r.id, p_attempt: r.attempt, p_kind: r.kind, p_file_label: r.fileLabel, p_sections: r.sections, p_cut: r.cut, p_now: r.now,
    }, SHAPES.readDone),
    readFailed: (id, attempt, code, host, now) => call('whatsapp_source_read_failed', {
      p_id: id, p_attempt: attempt, p_code: code, p_host: host, p_now: now,
    }, SHAPES.nothing),
    checkClaim: (limit, now) => call('whatsapp_source_check_claim', { p_now: now, p_limit: limit }, SHAPES.checkClaim),
    forThread: (threadId) => turnRead('whatsapp_source_for_thread', { p_thread_id: threadId }, SHAPES.turn),
    forInvite: (inviteId) => turnRead('whatsapp_source_for_invite', { p_invite_id: inviteId }, SHAPES.turn),
    tryPages: (bot, jobMappingId, drafts) => turnRead('whatsapp_source_try', {
      p_bot: bot, p_job_mapping_id: jobMappingId, p_use_drafts: drafts, ...role,
    }, SHAPES.try),
  };
}
