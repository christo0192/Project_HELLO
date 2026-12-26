/**
 * COPY of app/api/src/routes/whatsapp-sources-types.ts (M067 "Sources"), kept word for word so the web and
 * the API agree on the JSON. When the API file changes, copy it again. Types only.
 */
export type SourceBot = 'christy' | 'lexy' | 'both';
export type SourceKind = 'link' | 'pdf' | 'word' | 'html';
export type SourceStatus =
  | 'waiting' | 'reading' | 'failed' | 'needs_review' | 'live' | 'page_changed' | 'archived';
export type SourceReadState = 'idle' | 'waiting' | 'reading' | 'failed';
export type SourceMark = 'same' | 'new' | 'changed';

export interface SourceSwitches {
  enabled: boolean;              // the Sources switch
  version: number;               // send as expected_version of PUT /switch
  updated_at: string | null;
  updated_by_name: string | null;
  knowledge_enabled: boolean;    // the Bot knowledge switch
  in_use: boolean;               // both on; false: a live source shows "Ready (sources are off)"
}
export interface SourceRead {
  state: SourceReadState;
  code: string | null;           // section 4; with state 'failed'
  host: string | null;           // only with code 'other_site'
  attempt: number;
  queued_at: string | null;
  started_at: string | null;
}
export interface SourceCounts {
  sections: number; on: number; locked: number; held_lines: number; new: number; changed: number;
  chars: number;                 // title + text of the sections that are on
                                 // `locked` counts the sections with a lock_reason
}
export interface SourceVersion {
  version_id: string;
  read_at: string;
  live_at: string | null;
  live_by_name: string | null;
  cut: boolean;                  // the page was longer than what is kept
  counts: SourceCounts;
  same_text_as_live: boolean;    // always false on `live`
}
export interface SourceHeld { text: string; reason: string }          // section 5
export interface SourceSection {
  id: string; position: number; title: string;
  body: string | null;           // all a bot can ever read
  held: SourceHeld[];            // "Held back": show, never as usable text
  use: boolean;                  // the switch
  locked: boolean;               // the switch cannot be on
  lock_reason: string | null;    // null with locked = only held lines were there
  judged: string[] | null;       // subjects the second check found: [] none, null not checked (or no usable text)
  hidden: boolean;               // "May be hidden on the page"
  mark: SourceMark;
}
export interface SourceVersionFull extends SourceVersion { sections: SourceSection[] }

interface SourceBase {
  id: string; kind: SourceKind; label: string; url: string | null; file_label: string | null;
  bot: SourceBot; all_jobs: boolean; job_mapping_id: string | null; job_title: string | null; job_removed: boolean;
  status: SourceStatus;
  in_use: boolean;               // a bot really reads it now
  version: number;               // send as expected_version
  read: SourceRead;
  last_read_at: string | null; archived_at: string | null;
  check_failed_since: string | null;     // the page could not be checked since then; the live text stays in use
  check_failed_code: string | null;      // why, at the last check: a code of section 5, like read.code
  check_failed_host: string | null;
  created_at: string; created_by_name: string | null; updated_at: string; updated_by_name: string | null;
}
export interface SourceRow extends SourceBase { live: SourceVersion | null; waiting: SourceVersion | null }
export interface Source extends SourceBase { live: SourceVersionFull | null; waiting: SourceVersionFull | null }

export interface SourcePool { bot: 'christy' | 'lexy'; job_mapping_id: string | null; chars: number }
export interface SourceLimits {
  max_open: number; max_sections: number; max_live_chars: number;
  label_max: number; url_max: number; file_max_bytes: number; page_max_bytes: number; reads_per_hour: number;
}
export interface SourceList {
  switches: SourceSwitches; sources: SourceRow[]; open: number; archived: number; pools: SourcePool[]; limits: SourceLimits;
}
export interface SourceEvent {
  at: string; action: string; by_name: string | null; code: string | null; sections_on: number | null; chars: number | null;
}
export interface SourceDetail { switches: SourceSwitches; source: Source; events: SourceEvent[] }   // last 10, newest first

/** `sources` in GET /api/bot-knowledge/overview. */
export interface SourcesSummary {
  armed: true;
  deployed: boolean;             // false: "Sources are not available yet"
  enabled: boolean; in_use: boolean;
  waiting: number | null;        // the badge: the three below. null = could not be counted now: no badge
  needs_review: number | null;
  page_changed: number | null;
  cannot_check: number | null;   // live links that could not be read for three days, not counted above
}

/** `lock_reason` and `reason` are codes; the web turns them into words. Never an address, a file name or a text. */
export interface SourceError {
  error:
    | 'invalid_request' | 'admin_only' | 'not_found' | 'version_conflict' | 'waiting_changed' | 'already_live' | 'invalid_state'
    | 'job_removed' | 'nothing_on' | 'locked' | 'duplicate' | 'busy' | 'queue_full' | 'over_limit' | 'too_big' | 'refused_address'
    | 'wrong_type' | 'empty_file' | 'not_armed' | 'not_deployed' | 'sources_unavailable';
  field?: string;
  what?: 'source' | 'section' | 'job';
  version?: number;
  waiting_version_id?: string | null;
  reason?: string;
  lock_reason?: string | null;
  id?: string;
  max_waiting?: number;
  max_open?: number;
  max_bytes?: number;
  bot?: 'christy' | 'lexy';
  job_mapping_id?: string | null;
  job_title?: string | null;
  chars?: number;
  this_source_chars?: number;
  max_chars?: number;
}
