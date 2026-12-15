/**
 * Ask Hiku change log (R71): what one row says about a change, built by the server from the card the user
 * confirmed (the STORED preview) and the stored args, or from a saved draft's args. Never model text: every
 * value here is a field the tool's own preview or schema produced.
 *
 * A tool may carry its own `change_log` object in its preview (the Ashby write tools do); otherwise the
 * describer for its name below is used; an unknown tool still gets a row (action and account) with no target.
 */

import type { HikuChangeFacts } from './change-log.js';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);

/** The value of the first card fact whose label matches. */
function fact(preview: Rec, label: RegExp): string | null {
  const facts = Array.isArray(preview.facts) ? (preview.facts as unknown[]) : [];
  for (const f of facts) {
    const r = rec(f);
    if (typeof r.label === 'string' && label.test(r.label)) return str(r.value);
  }
  return null;
}

const jobName = (p: Rec): string | null => str(p.job_title) ?? fact(p, /ashby job|^job/i);
const agentName = (p: Rec): string | null => fact(p, /agent/i);

const DESCRIBERS: Readonly<Record<string, (args: Rec, preview: Rec) => HikuChangeFacts>> = Object.freeze({
  'ashby.create_mapping': (a, p) => ({
    targetKind: 'job', targetId: str(a.external_job_id), targetName: jobName(p), ashbyJobId: str(a.external_job_id),
    before: 'Not mapped', after: `Mapped to ${agentName(p) ?? 'the agent'}, paused`,
  }),
  'ashby.enable_mapping': (a, p) => ({
    targetKind: 'mapping', targetId: str(a.mapping_id), targetName: jobName(p), ashbyJobId: str(p.external_job_id),
    before: fact(p, /status now/i) ?? 'Paused', after: 'Live',
  }),
  'ashby.pause_mapping': (a, p) => ({
    targetKind: 'mapping', targetId: str(a.mapping_id), targetName: jobName(p), ashbyJobId: str(p.external_job_id),
    before: fact(p, /status now/i) ?? 'Live', after: 'Paused', detail: str(a.reason),
  }),
  'ashby.map_ai_interview': (a, p) => ({
    targetKind: 'job', targetId: str(a.external_job_id), targetName: jobName(p), ashbyJobId: str(a.external_job_id),
    before: 'No Lexy', after: 'Lexy live',
  }),
  'dialler.pause_all': (a) => ({ targetKind: 'calling', targetName: 'All of Christy\'s calling', before: 'Calling', after: `Halted (${str(a.reason) ?? 'operator_pause'})` }),
  'dialler.resume': (a) => ({ targetKind: 'calling', targetName: 'All of Christy\'s calling', before: `Halted (${str(a.halt_reason) ?? 'operator_pause'})`, after: 'Calling' }),
});

/** A confirmed live action, from its stored args and the card it showed. */
export function describeLiveChange(tool: string, args: unknown, preview: unknown): HikuChangeFacts {
  const p = rec(preview);
  const own = rec(p.change_log);
  if (Object.keys(own).length > 0) {
    return {
      targetKind: (str(own.target_kind) as HikuChangeFacts['targetKind']) ?? null,
      targetId: str(own.target_id), targetName: str(own.target_name), candidateId: str(own.candidate_id),
      ashbyCandidateId: str(own.ashby_candidate_id), ashbyApplicationId: str(own.ashby_application_id), ashbyJobId: str(own.ashby_job_id),
      before: str(own.before), after: str(own.after), detail: str(own.detail),
    };
  }
  const describe = DESCRIBERS[tool];
  try {
    return describe ? describe(rec(args), p) : {};
  } catch {
    return {};
  }
}

/** Draft tools and what a saved one changes (agent created / changed / copied, scorecard set, metric created). */
const DRAFT_TARGETS: Readonly<Record<string, { kind: HikuChangeFacts['targetKind']; after: string }>> = Object.freeze({
  'agents.create_draft': { kind: 'agent', after: 'Created (draft)' },
  'agents.update': { kind: 'agent', after: 'Changed' },
  'agents.duplicate': { kind: 'agent', after: 'Copied' },
  'scorecard.set': { kind: 'scorecard', after: 'Scorecard set' },
  'scorebar.create_metric': { kind: 'metric', after: 'Metric created' },
});

/** A saved draft, from its validated args and the route's answer (ids only; never free text). */
export function describeDraftChange(tool: string, args: unknown, raw: unknown): HikuChangeFacts {
  const a = rec(args);
  const r = rec(raw);
  const known = DRAFT_TARGETS[tool];
  const id = str(r.id) ?? str(rec(r.role).id) ?? str(a.role_id) ?? str(a.source_role_id);
  return {
    targetKind: known?.kind ?? null,
    targetId: id,
    targetName: str(a.title) ?? str(r.title) ?? str(rec(r.role).title) ?? str(a.name),
    after: known?.after ?? 'Saved',
  };
}
