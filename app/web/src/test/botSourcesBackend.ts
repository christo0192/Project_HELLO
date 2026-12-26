/**
 * Sources (M067): a small stand-in for the API, for tests only. It keeps invented sources in memory and
 * answers as the routes do: the version and the waiting version id are compared, one source at a time. The
 * component tests call it directly; the browser tests put it behind the mocked routes.
 */
import type { Source, SourceBot, SourceDetail, SourceEvent, SourceList, SourceSection, SourceSwitches } from '../lib/bot-sources-types';
import { IDLE, countsOf, makeEvent, makeList, makeSource, makeSwitches, makeVersion, rowOf, sourceId } from './botSourcesFixtures';

export interface Answer {
  status: number;
  body: Record<string, unknown>;
}
const no = (status: number, error: string, extra: Record<string, unknown> = {}): Answer => ({ status, body: { error, ...extra } });

export class SourcesBackend {
  sources: Source[];
  switches: SourceSwitches;
  events: Record<string, SourceEvent[]> = {};
  maxLiveChars = 24_000;
  now = '2026-09-16T06:30:00.000Z';

  constructor(sources: Source[] = [], switches: Partial<SourceSwitches> = {}) {
    this.sources = sources;
    this.switches = makeSwitches(switches);
    this.sources.forEach((s) => this.settle(s));
  }

  find(id: string): Source | undefined {
    return this.sources.find((s) => s.id === id);
  }

  private settle(s: Source): void {
    if (s.waiting) s.waiting = { ...s.waiting, counts: countsOf(s.waiting.sections) };
    if (s.live) s.live = { ...s.live, counts: countsOf(s.live.sections) };
    const busy = s.read.state === 'waiting' || s.read.state === 'reading';
    if (s.archived_at) s.status = 'archived';
    else if (s.live) s.status = s.waiting && !s.waiting.same_text_as_live ? 'page_changed' : 'live';
    else if (s.waiting) s.status = 'needs_review';
    else s.status = busy ? (s.read.state as 'waiting' | 'reading') : s.read.state === 'failed' ? 'failed' : 'waiting';
    s.in_use = this.switches.in_use && s.live !== null && !s.job_removed && !s.archived_at;
  }

  private changed(s: Source, action: string, extra: Partial<SourceEvent> = {}): Answer {
    s.version += 1;
    s.updated_at = this.now;
    this.settle(s);
    this.events[s.id] = [makeEvent({ at: this.now, action, ...extra }), ...(this.events[s.id] ?? [makeEvent()])].slice(0, 10);
    return { status: 200, body: { source: structuredClone(rowOf(s)) } };
  }

  private guard(id: string, expected: unknown, waitingId?: unknown): Answer | Source {
    const s = this.find(id);
    if (!s) return no(404, 'not_found', { what: 'source' });
    if (waitingId !== undefined && s.waiting?.version_id !== waitingId) {
      return s.live?.version_id === waitingId ? no(409, 'already_live') : no(409, 'waiting_changed', { waiting_version_id: s.waiting?.version_id ?? null });
    }
    if (expected !== s.version) return no(409, 'version_conflict', { version: s.version });
    return s;
  }

  private poolChars(bot: 'christy' | 'lexy', job: string | null, except: string | null): number {
    return this.sources
      .filter((s) => s.live && !s.archived_at && s.id !== except && (s.bot === bot || s.bot === 'both') && (s.all_jobs || s.job_mapping_id === job))
      .reduce((sum, s) => sum + (s.live?.counts.chars ?? 0), 0);
  }

  list(archived: boolean): SourceList {
    const jobs = new Set<string | null>([null, ...this.sources.filter((s) => !s.archived_at && !s.all_jobs && !s.job_removed).map((s) => s.job_mapping_id)]);
    const pools = (['christy', 'lexy'] as const).flatMap((bot) => [...jobs].map((job) => ({ bot, job_mapping_id: job, chars: this.poolChars(bot, job, null) }))).filter((p) => p.chars > 0);
    const all = makeList(this.sources, { switches: this.switches, pools });
    return structuredClone({ ...all, sources: archived ? all.sources : all.sources.filter((s) => s.status !== 'archived'), limits: { ...all.limits, max_live_chars: this.maxLiveChars } });
  }

  get(id: string): Answer {
    const s = this.find(id);
    if (!s) return no(404, 'not_found', { what: 'source' });
    const detail: SourceDetail = { switches: this.switches, source: s, events: this.events[id] ?? [makeEvent()] };
    return { status: 200, body: structuredClone(detail) as unknown as Record<string, unknown> };
  }

  add(over: { url?: string; file?: string; label?: string; bot: SourceBot; job_mapping_id: string | null; job_title?: string | null }): Answer {
    const twin = over.url ? this.sources.find((s) => !s.archived_at && s.url === over.url && s.bot === over.bot && s.job_mapping_id === over.job_mapping_id) : undefined;
    if (twin) return no(409, 'duplicate', { id: twin.id });
    const s = makeSource({
      label: over.label ?? over.file ?? (over.url ? new URL(over.url).hostname : 'Source'),
      kind: over.url ? 'link' : /\.docx$/i.test(over.file ?? '') ? 'word' : /\.html?$/i.test(over.file ?? '') ? 'html' : 'pdf',
      url: over.url ?? null,
      file_label: over.file ?? null,
      bot: over.bot,
      all_jobs: over.job_mapping_id === null,
      job_mapping_id: over.job_mapping_id,
      job_title: over.job_title ?? null,
      last_read_at: null,
      created_at: this.now,
      read: { ...IDLE, state: 'waiting', queued_at: this.now },
    });
    this.settle(s);
    this.sources.unshift(s);
    return { status: 202, body: { source: structuredClone(rowOf(s)) } };
  }

  readAgain(id: string): Answer {
    const s = this.find(id);
    if (!s) return no(404, 'not_found', { what: 'source' });
    if (s.read.state === 'waiting' || s.read.state === 'reading') return no(409, 'busy');
    if (s.archived_at) return no(409, 'invalid_state', { reason: 'archived' });
    s.read = { ...IDLE, state: 'reading', attempt: s.read.attempt + 1, queued_at: this.now, started_at: this.now };
    this.settle(s);
    return { status: 202, body: { source: structuredClone(rowOf(s)) } };
  }

  /** What the server does by itself when a reading ends: a new waiting text, a fault, or nothing new. */
  finish(id: string, result: { sections: SourceSection[] } | { code: string; host?: string } | 'same'): void {
    const s = this.find(id) as Source;
    if (result === 'same') s.read = IDLE;
    else if ('code' in result) s.read = { ...IDLE, state: 'failed', code: result.code, host: result.host ?? null };
    else {
      s.waiting = makeVersion(result.sections, { read_at: this.now });
      s.read = IDLE;
      s.version += 1;
    }
    s.last_read_at = this.now;
    this.settle(s);
  }

  section(id: string, sectionId: string, body: { use: boolean; waiting_version_id: string; expected_version: number }): Answer {
    const s = this.guard(id, body.expected_version, body.waiting_version_id);
    if ('body' in s) return s;
    const source = s;
    const section = source.waiting?.sections.find((x) => x.id === sectionId);
    if (!section) return no(404, 'not_found', { what: 'section' });
    if (section.locked && body.use) return no(409, 'locked', { lock_reason: section.lock_reason });
    section.use = body.use;
    return this.changed(source, 'section');
  }

  live(id: string, body: { waiting_version_id: string; expected_version: number }): Answer {
    const s = this.guard(id, body.expected_version, body.waiting_version_id);
    if ('body' in s) return s;
    if (s.job_removed) return no(409, 'job_removed');
    const counts = countsOf(s.waiting?.sections ?? []);
    if (counts.on === 0) return no(409, 'nothing_on');
    const bot = s.bot === 'lexy' ? 'lexy' : 'christy';
    const chars = this.poolChars(bot, s.job_mapping_id, id) + counts.chars;
    if (chars > this.maxLiveChars) {
      return no(409, 'over_limit', { reason: 'live_chars', bot, job_mapping_id: s.job_mapping_id, job_title: s.job_title, chars, this_source_chars: counts.chars, max_chars: this.maxLiveChars });
    }
    s.live = { ...(s.waiting as NonNullable<Source['waiting']>), live_at: this.now, live_by_name: 'Sample Admin' };
    s.waiting = null;
    return this.changed(s, 'make_live', { sections_on: counts.on, chars: counts.chars });
  }

  edit(id: string, expected: number): Answer {
    const s = this.guard(id, expected);
    if ('body' in s) return s;
    if (!s.live) return no(409, 'invalid_state', { reason: 'not_live' });
    s.waiting = makeVersion(s.live.sections.map((x) => ({ ...x, id: sourceId() })), { read_at: s.live.read_at, same_text_as_live: true });
    return this.changed(s, 'edit_live');
  }

  dismiss(id: string, body: { waiting_version_id: string; expected_version: number }): Answer {
    const s = this.guard(id, body.expected_version, body.waiting_version_id);
    if ('body' in s) return s;
    s.waiting = null;
    return this.changed(s, 'keep_old');
  }

  job(id: string, body: { job_mapping_id: string; expected_version: number }, title: string | null = null): Answer {
    const s = this.guard(id, body.expected_version);
    if ('body' in s) return s;
    if (s.live && !s.job_removed) return no(409, 'invalid_state', { reason: 'live' });
    if (s.live && !s.waiting) s.waiting = { ...s.live, live_at: null, live_by_name: null };
    s.live = null;
    Object.assign(s, { all_jobs: false, job_mapping_id: body.job_mapping_id, job_title: title, job_removed: false });
    return this.changed(s, 'job_set');
  }

  archive(id: string, expected: number): Answer {
    const s = this.guard(id, expected);
    if ('body' in s) return s;
    if (s.live && !s.waiting) s.waiting = { ...s.live, live_at: null, live_by_name: null };
    s.live = null;
    s.archived_at = this.now;
    s.read = IDLE;
    return this.changed(s, 'archive');
  }

  restore(id: string, expected: number): Answer {
    const s = this.guard(id, expected);
    if ('body' in s) return s;
    s.archived_at = null;
    return this.changed(s, 'restore');
  }

  remove(id: string, expected: number): Answer {
    const s = this.guard(id, expected);
    if ('body' in s) return s;
    if (!s.archived_at) return no(409, 'invalid_state', { reason: 'not_archived' });
    this.sources = this.sources.filter((x) => x.id !== id);
    return { status: 200, body: { id } };
  }

  setSwitch(body: { enabled: boolean; expected_version: number }): Answer {
    if (body.expected_version !== this.switches.version) return no(409, 'version_conflict', { version: this.switches.version });
    this.switches = { ...this.switches, enabled: body.enabled, version: this.switches.version + 1, in_use: body.enabled && this.switches.knowledge_enabled };
    this.sources.forEach((s) => this.settle(s));
    return { status: 200, body: { switches: structuredClone(this.switches) } };
  }
}
