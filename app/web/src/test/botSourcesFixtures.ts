/**
 * Sources (M067) test data: invented pages, sections and sources in the API's shapes. The counts of a
 * version always come from its sections, as the database works them out. Used by the component tests and by
 * the mocked browser tests.
 */
import type {
  Source,
  SourceCounts,
  SourceDetail,
  SourceEvent,
  SourceList,
  SourceRead,
  SourceRow,
  SourceSection,
  SourceSwitches,
  SourceVersion,
  SourceVersionFull,
} from '../lib/bot-sources-types';

export const SOURCE_READ_AT = '2026-09-14T06:00:00.000Z';
export const IDLE: SourceRead = { state: 'idle', code: null, host: null, attempt: 1, queued_at: null, started_at: null };

let n = 0;
export function sourceId(no?: number): string {
  n += 1;
  return `00000000-0000-4000-8000-${String(no ?? 5000 + n).padStart(12, '0')}`;
}

export function makeSection(over: Partial<SourceSection> = {}): SourceSection {
  return {
    id: sourceId(),
    position: 1,
    title: 'Health insurance',
    body: 'Every employee gets health insurance from the first day.',
    held: [],
    use: true,
    locked: false,
    lock_reason: null,
    judged: [],
    hidden: false,
    mark: 'same',
    ...over,
  };
}

const length = (text: string | null) => Array.from(text ?? '').length;

export function countsOf(sections: readonly SourceSection[]): SourceCounts {
  const on = sections.filter((s) => s.use);
  return {
    sections: sections.length,
    on: on.length,
    locked: sections.filter((s) => s.lock_reason !== null).length,
    held_lines: sections.reduce((sum, s) => sum + s.held.length, 0),
    new: sections.filter((s) => s.mark === 'new').length,
    changed: sections.filter((s) => s.mark === 'changed').length,
    chars: on.reduce((sum, s) => sum + length(s.title) + length(s.body), 0),
  };
}

export function makeVersion(sections: SourceSection[], over: Partial<SourceVersionFull> = {}): SourceVersionFull {
  const placed = sections.map((s, i) => ({ ...s, position: i + 1 }));
  return {
    version_id: sourceId(),
    read_at: SOURCE_READ_AT,
    live_at: null,
    live_by_name: null,
    cut: false,
    counts: countsOf(placed),
    same_text_as_live: false,
    sections: placed,
    ...over,
  };
}

export function makeLive(sections: SourceSection[], over: Partial<SourceVersionFull> = {}): SourceVersionFull {
  return makeVersion(sections, { live_at: '2026-09-15T06:00:00.000Z', live_by_name: 'Sample Admin', ...over });
}

export function makeSource(over: Partial<Source> = {}): Source {
  return {
    id: sourceId(),
    kind: 'link',
    label: 'About us page',
    url: 'https://www.example.com/about',
    file_label: null,
    bot: 'both',
    all_jobs: true,
    job_mapping_id: null,
    job_title: null,
    job_removed: false,
    status: over.waiting ? (over.live && !over.waiting.same_text_as_live ? 'page_changed' : over.live ? 'live' : 'needs_review') : over.live ? 'live' : 'waiting',
    in_use: false,
    version: 1,
    read: IDLE,
    last_read_at: SOURCE_READ_AT,
    check_failed_since: null,
    check_failed_code: null,
    check_failed_host: null,
    archived_at: null,
    created_at: '2026-09-14T05:55:00.000Z',
    created_by_name: 'Sample Admin',
    updated_at: SOURCE_READ_AT,
    updated_by_name: 'Sample Admin',
    live: null,
    waiting: null,
    ...over,
  };
}

function withoutSections(version: SourceVersionFull | null): SourceVersion | null {
  if (!version) return null;
  const { sections: _sections, ...rest } = version;
  return rest;
}

/** The same source as the list and every write answer it: without its sections. */
export function rowOf(source: Source): SourceRow {
  return { ...source, live: withoutSections(source.live), waiting: withoutSections(source.waiting) };
}

export function makeSwitches(over: Partial<SourceSwitches> = {}): SourceSwitches {
  const enabled = over.enabled ?? true;
  const knowledge = over.knowledge_enabled ?? true;
  return { enabled, version: 4, updated_at: SOURCE_READ_AT, updated_by_name: 'Sample Admin', knowledge_enabled: knowledge, in_use: enabled && knowledge, ...over };
}

export function makeList(sources: readonly Source[], over: Partial<SourceList> = {}): SourceList {
  return {
    switches: makeSwitches(),
    sources: sources.map(rowOf),
    open: sources.filter((s) => s.status !== 'archived').length,
    archived: sources.filter((s) => s.status === 'archived').length,
    pools: [],
    limits: {
      max_open: 30,
      max_sections: 60,
      max_live_chars: 24_000,
      label_max: 120,
      url_max: 2_000,
      file_max_bytes: 10 * 1024 * 1024,
      page_max_bytes: 5 * 1024 * 1024,
      reads_per_hour: 10,
    },
    ...over,
  };
}

export function makeEvent(over: Partial<SourceEvent> = {}): SourceEvent {
  return { at: SOURCE_READ_AT, action: 'add', by_name: 'Sample Admin', code: null, sections_on: null, chars: null, ...over };
}

export function makeDetail(source: Source, over: Partial<SourceDetail> = {}): SourceDetail {
  return { switches: makeSwitches(), source, events: [makeEvent()], ...over };
}
