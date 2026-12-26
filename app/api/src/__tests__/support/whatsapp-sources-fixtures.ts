/** Invented sources for the tests of M067, in the shape of the database contract (0259). */
export const SRC = '0f000000-0000-4000-8000-000000000501';
export const SECTION = '0f000000-0000-4000-8000-000000000601';
export const WAITING = '0f000000-0000-4000-8000-000000000701';
export const LIVE = '0f000000-0000-4000-8000-000000000702';
export const JOB = '0f000000-0000-4000-8000-000000000201';
export const T = '2026-12-26T10:00:00.000Z';

export const switchesJson = { enabled: false, version: 1, updated_at: T, updated_by_name: null, knowledge_enabled: true, in_use: false };
export const sectionJson = (over: Record<string, unknown> = {}) => ({
  id: SECTION, position: 1, title: 'Benefits', body: 'Health cover for parents.', held: [], use: true, locked: false, lock_reason: null, judged: [], hidden: false, mark: 'new', ...over,
});
export const versionJson = (over: Record<string, unknown> = {}) => ({
  version_id: WAITING, read_at: T, live_at: null, live_by_name: null, cut: false,
  counts: { sections: 1, on: 1, locked: 0, held_lines: 0, new: 1, changed: 0, chars: 33 }, same_text_as_live: false, ...over,
});
export const sourceJson = (over: Record<string, unknown> = {}) => ({
  id: SRC, kind: 'link', label: 'About us', url: 'https://about.example/', file_label: null, bot: 'both', all_jobs: true, job_mapping_id: null,
  job_title: null, job_removed: false, status: 'needs_review', in_use: false, version: 3,
  read: { state: 'idle', code: null, host: null, attempt: 1, queued_at: T, started_at: T },
  last_read_at: T, check_failed_since: null, check_failed_code: null, check_failed_host: null, live: null, waiting: versionJson(), archived_at: null, created_at: T, created_by_name: 'Asha',
  updated_at: T, updated_by_name: 'Asha', ...over,
});

/** One good answer of the database per function. */
export const sourceSqlAnswers: Record<string, Record<string, unknown>> = {
  whatsapp_source_list: {
    status: 'ok', switches: switchesJson, sources: [sourceJson()], open: 1, archived: 0, pools: [{ bot: 'christy', job_mapping_id: null, chars: 33 }],
    limits: { max_open: 30, max_sections: 60, max_live_chars: 24_000 },
  },
  whatsapp_source_get: {
    status: 'ok', switches: switchesJson, source: sourceJson({ waiting: { ...versionJson(), sections: [sectionJson()] } }),
    events: [{ at: T, action: 'add', by_name: 'Asha', code: null, sections_on: null, chars: null }],
  },
  whatsapp_source_overview: { status: 'ok', switches: switchesJson, waiting: 3, needs_review: 1, page_changed: 1, cannot_check: 1 },
  whatsapp_source_add: { status: 'ok', attempt: 1, source: sourceJson({ status: 'waiting', waiting: null }) },
  whatsapp_source_read_again: { status: 'ok', attempt: 2, source: sourceJson() },
  ...Object.fromEntries(['section_use', 'make_live', 'edit_live', 'keep_old', 'set_job', 'archive', 'restore']
    .map((f) => [`whatsapp_source_${f}`, { status: 'ok', source: sourceJson({ version: 4 }) }])),
  whatsapp_source_delete: { status: 'ok', id: SRC },
  whatsapp_source_settings_write: { status: 'ok', switches: { ...switchesJson, enabled: true, in_use: true, version: 2 } },
  whatsapp_source_read_start: { status: 'ok', id: SRC, kind: 'link', url: 'https://about.example/', all_jobs: true, attempt: 1 },
  whatsapp_source_read_done: { status: 'ok', outcome: 'new' },
  whatsapp_source_judged: { status: 'ok', sections: [{ known: false, judged: null }] },
  whatsapp_source_read_failed: { status: 'ok' },
  whatsapp_source_check_claim: { status: 'ok', items: [{ id: SRC, kind: 'link', url: 'https://about.example/', all_jobs: true, attempt: 2 }] },
};
