/**
 * Structured Lexy bots: the Changes tab (design v3, section 1.1 step 9).
 *
 * Versions: number, who, when and a short summary of what changed against the version before it
 * (pure, from the stored script, scorecard and spoken settings; no model). Events: the bot's status
 * and job events from `audit_events` (target `r1_bot`, this bot's id), written by the database
 * functions (publish, status, archive, attach, detach) and by the API (create, duplicate, discard,
 * copy into draft). Only codes, counts, versions, job ids and the job's own label leave; no free text
 * is copied from an audit row, and the event's sentence names the job by its label, never its Ashby id.
 *
 * The audit read is bounded below by the bot's creation time, so it never scans the whole table.
 * An index on audit_events (target_type, target_id, created_at) would serve it fully (a later night
 * migration).
 */
import { StructuredStoreError, listVersions, type StructuredDb, type VersionRow } from './store.js';

export const HISTORY_VERSION_LIMIT = 50;
export const HISTORY_EVENT_LIMIT = 200;

export interface VersionChanges {
  /** True for the first version (nothing to compare with). */
  first: boolean;
  /** False when the version before it is outside the window read: the counts below are then 0. */
  compared: boolean;
  topics_added: number;
  topics_removed: number;
  topics_changed: number;
  sections_added: number;
  sections_removed: number;
  scorecard_changed: boolean;
  /** Spoken settings that changed: role_name, job_description, candidate_facts (never the retired max_minutes). */
  settings_changed: string[];
  /** Introduction text, small talk, closing note or "answer the candidate's questions". */
  intro_or_closing_changed: boolean;
}

export interface HistoryVersion {
  id: string;
  version: number;
  created_at: string;
  created_by: string | null;
  content_sha: string;
  scorecard_sha: string;
  changes: VersionChanges;
  /** The changes in one plain sentence. */
  summary: string;
  /** The version's content, for "Copy into draft" (the script, scorecard and spoken settings). */
  script: unknown;
  scorecard: unknown;
  spoken: unknown;
}

export type HistoryEventKind =
  | 'create' | 'duplicate' | 'discard' | 'copy_version' | 'publish' | 'status' | 'archive' | 'attach' | 'detach';

export interface HistoryEvent {
  at: string;
  /** The event in one plain sentence (a job is named by its label, never by its Ashby id). */
  text: string;
  /** The label of the event's job as attached (empty when the job had none), or null for a bot event. */
  job_label: string | null;
  actor_id: string | null;
  event: HistoryEventKind;
  version: number | null;
  status: string | null;
  external_job_id: string | null;
  tied: number | null;
  kept: number | null;
  untied: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function topicsOf(script: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!isRecord(script)) return out;
  const add = (topics: unknown) => {
    if (!Array.isArray(topics)) return;
    for (const topic of topics) {
      if (isRecord(topic) && typeof topic.id === 'string') out.set(topic.id, JSON.stringify(topic));
    }
  };
  if (isRecord(script.intro)) add(script.intro.topics);
  if (isRecord(script.qualifications)) add(script.qualifications.topics);
  if (isRecord(script.core) && Array.isArray(script.core.sections)) {
    for (const section of script.core.sections) if (isRecord(section)) add(section.topics);
  }
  if (isRecord(script.wrapup)) add(script.wrapup.topics);
  return out;
}

function sectionsOf(script: unknown): Set<string> {
  const out = new Set<string>();
  if (isRecord(script) && isRecord(script.core) && Array.isArray(script.core.sections)) {
    for (const section of script.core.sections) if (isRecord(section) && typeof section.id === 'string') out.add(section.id);
  }
  return out;
}

function frame(script: unknown): string {
  if (!isRecord(script)) return '';
  const intro = isRecord(script.intro) ? { t: script.intro.intro_text, s: script.intro.small_talk } : null;
  const wrap = isRecord(script.wrapup) ? { n: script.wrapup.closing_note, a: script.wrapup.answer_candidate_questions } : null;
  return JSON.stringify({ intro, wrap });
}

// `max_minutes` is retired (always 30 from now on): a version that only moved it to 30 lists no change.
const SPOKEN_KEYS = ['role_name', 'job_description', 'candidate_facts'] as const;

/** What changed from `before` to `after` (pure). `before` null means the first version. */
export function versionChanges(before: Pick<VersionRow, 'script' | 'scorecard' | 'spoken'> | null, after: Pick<VersionRow, 'script' | 'scorecard' | 'spoken'>): VersionChanges {
  if (!before) {
    return {
      first: true, compared: false, topics_added: topicsOf(after.script).size, topics_removed: 0, topics_changed: 0,
      sections_added: sectionsOf(after.script).size, sections_removed: 0, scorecard_changed: false,
      settings_changed: [], intro_or_closing_changed: false,
    };
  }
  const oldTopics = topicsOf(before.script);
  const newTopics = topicsOf(after.script);
  let added = 0;
  let changed = 0;
  for (const [id, text] of newTopics) {
    const old = oldTopics.get(id);
    if (old === undefined) added += 1;
    else if (old !== text) changed += 1;
  }
  let removed = 0;
  for (const id of oldTopics.keys()) if (!newTopics.has(id)) removed += 1;
  const oldSections = sectionsOf(before.script);
  const newSections = sectionsOf(after.script);
  const oldSpoken = isRecord(before.spoken) ? before.spoken : {};
  const newSpoken = isRecord(after.spoken) ? after.spoken : {};
  return {
    first: false,
    compared: true,
    topics_added: added,
    topics_removed: removed,
    topics_changed: changed,
    sections_added: [...newSections].filter((id) => !oldSections.has(id)).length,
    sections_removed: [...oldSections].filter((id) => !newSections.has(id)).length,
    scorecard_changed: JSON.stringify(before.scorecard) !== JSON.stringify(after.scorecard),
    settings_changed: SPOKEN_KEYS.filter((key) => oldSpoken[key] !== newSpoken[key]),
    intro_or_closing_changed: frame(before.script) !== frame(after.script),
  };
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The changes of a version in one plain sentence (the Changes tab). */
export function changesSummary(changes: VersionChanges): string {
  if (changes.first) return 'First version.';
  if (!changes.compared) return 'Changes against the version before are not shown.';
  const parts: string[] = [];
  if (changes.topics_added) parts.push(`${count(changes.topics_added, 'topic', 'topics')} added`);
  if (changes.topics_removed) parts.push(`${count(changes.topics_removed, 'topic', 'topics')} removed`);
  if (changes.topics_changed) parts.push(`${count(changes.topics_changed, 'topic', 'topics')} changed`);
  if (changes.sections_added) parts.push(`${count(changes.sections_added, 'section', 'sections')} added`);
  if (changes.sections_removed) parts.push(`${count(changes.sections_removed, 'section', 'sections')} removed`);
  if (changes.intro_or_closing_changed) parts.push('introduction or closing changed');
  if (changes.scorecard_changed) parts.push('scorecard changed');
  const settingWords: Record<string, string> = {
    role_name: 'role name', job_description: 'job description', candidate_facts: 'facts',
  };
  if (changes.settings_changed.length) parts.push(`${changes.settings_changed.map((key) => settingWords[key] ?? key).join(', ')} changed`);
  if (parts.length === 0) return 'Published again with no changes.';
  const text = parts.join(', ');
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

/** An event in one plain sentence (the Changes tab). */
export function eventText(event: Omit<HistoryEvent, 'text'>): string {
  const label = event.job_label?.trim() ?? '';
  const job = label !== '' ? ` "${label}"` : '';
  switch (event.event) {
    case 'create': return 'Created.';
    case 'duplicate': return 'Created as a copy of another bot.';
    case 'discard': return event.version !== null ? `Changes discarded; back to version ${event.version}.` : 'Changes discarded.';
    case 'copy_version': return event.version !== null ? `Version ${event.version} copied into the draft.` : 'A version copied into the draft.';
    case 'publish': return event.version !== null
      ? `Published version ${event.version}${event.status === 'live' ? '; live' : ''}.`
      : 'Published.';
    case 'status': return 'Taken offline.';
    case 'archive': return 'Archived.';
    case 'attach': return `Added to ${job ? `the job${job}` : 'a job'}${event.tied ? `; ${count(event.tied, 'booked interview', 'booked interviews')} moved to this bot` : ''}.`;
    case 'detach': return `Removed from ${job ? `the job${job}` : 'a job'}${event.untied ? `; ${count(event.untied, 'booked interview gets', 'booked interviews get')} the mock call` : ''}.`;
    default: return 'Changed.';
  }
}

/** The bot's versions, newest first, each with its changes against the one before. */
export async function readHistoryVersions(db: StructuredDb, botId: string): Promise<HistoryVersion[]> {
  // One more than shown, so the oldest shown version still has its predecessor to compare with.
  const rows = await listVersions(db, botId, HISTORY_VERSION_LIMIT + 1);
  const byNumber = new Map(rows.map((row) => [row.version, row]));
  return rows.slice(0, HISTORY_VERSION_LIMIT).map((row) => {
    const previous = row.version > 1 ? byNumber.get(row.version - 1) ?? null : null;
    // A predecessor outside the window is unknown: say "first" only for version 1.
    const changes = row.version === 1 || previous
      ? versionChanges(previous, row)
      : { ...versionChanges(row, row), first: false, compared: false };
    return {
      id: row.id,
      version: row.version,
      created_at: row.created_at,
      created_by: row.created_by,
      content_sha: row.content_sha,
      scorecard_sha: row.scorecard_sha,
      changes,
      summary: changesSummary(changes),
      script: row.script,
      scorecard: row.scorecard,
      spoken: row.spoken,
    };
  });
}

const EVENTS = new Set<HistoryEventKind>(['create', 'duplicate', 'discard', 'copy_version', 'publish', 'status', 'archive', 'attach', 'detach']);

function shapeEvent(row: Record<string, unknown>, labels: ReadonlyMap<string, string>): HistoryEvent | null {
  const metadata = isRecord(row.metadata) ? row.metadata : {};
  const event = metadata.event;
  if (typeof event !== 'string' || !EVENTS.has(event as HistoryEventKind)) return null;
  if (typeof row.created_at !== 'string') return null;
  const int = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) ? value : null);
  const status = typeof metadata.status === 'string' ? metadata.status : typeof metadata.to === 'string' ? metadata.to : null;
  const job = typeof metadata.external_job_id === 'string' ? metadata.external_job_id.slice(0, 256) : null;
  const shaped = {
    at: row.created_at,
    actor_id: typeof row.actor_id === 'string' ? row.actor_id : null,
    event: event as HistoryEventKind,
    version: int(metadata.version),
    status: status !== null && /^[a-z_]{1,32}$/.test(status) ? status : null,
    external_job_id: job,
    tied: int(metadata.tied),
    kept: int(metadata.kept),
    untied: int(metadata.untied),
    job_label: job !== null ? labels.get(job) ?? '' : null,
  };
  return { ...shaped, text: eventText(shaped) };
}

/**
 * The bot's status and job events, newest first. `since` is the bot's own creation time: nothing of
 * this bot is older, and it bounds the scan.
 */
export async function readHistoryEvents(db: StructuredDb, botId: string, since: string): Promise<HistoryEvent[]> {
  const { data, error } = await db
    .from('audit_events')
    .select('actor_id,metadata,created_at')
    .eq('target_type', 'r1_bot')
    .eq('target_id', botId)
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(HISTORY_EVENT_LIMIT);
  if (error) throw new StructuredStoreError('events_read_failed');
  // The labels of this bot's jobs as they were attached (detached rows are history too).
  const { data: attachments, error: attachError } = await db
    .from('r1_bot_job_attachments')
    .select('external_job_id,job_label,attached_at')
    .eq('bot_id', botId)
    .order('attached_at', { ascending: true })
    .limit(1000);
  if (attachError) throw new StructuredStoreError('attachments_read_failed');
  const labels = new Map<string, string>();
  for (const row of (Array.isArray(attachments) ? attachments : []) as Array<{ external_job_id?: unknown; job_label?: unknown }>) {
    if (typeof row.external_job_id === 'string') labels.set(row.external_job_id, typeof row.job_label === 'string' ? row.job_label : '');
  }
  return ((Array.isArray(data) ? data : []) as Array<Record<string, unknown>>)
    .map((row) => shapeEvent(row, labels))
    .filter((event): event is HistoryEvent => event !== null);
}
