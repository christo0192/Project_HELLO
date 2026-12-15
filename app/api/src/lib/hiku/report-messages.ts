/**
 * Ask Hiku, slice S7: every fixed string a report card, an export, a print view or a digest shows
 * (rulings R9 and R33: never model text). The design has no wording for these, so every line here is
 * NEW and listed in the slice report for the owner's approval. Plain and joke-free: a report is read
 * by stakeholders, and a digest is a status line.
 *
 * Titles are a fixed template plus the dates; nothing a person chose (a job's label, an agent's
 * title) is ever part of a title, a row label or a digest (R54).
 */

export type HikuReportKind = 'job_week' | 'agent_performance' | 'funnel' | 'stakeholder_summary';

export const HIKU_REPORT_KINDS: readonly HikuReportKind[] = Object.freeze(['job_week', 'agent_performance', 'funnel', 'stakeholder_summary']);

/** NEW: the title template of each report kind ("{from}" and "{to}" are IST days). */
export const HIKU_REPORT_TITLES: Readonly<Record<HikuReportKind, string>> = Object.freeze({
  job_week: 'Job report, {from} to {to}',
  agent_performance: 'Agent performance, {from} to {to}',
  funnel: 'Screening funnel, {from} to {to}',
  stakeholder_summary: 'Stakeholder summary, {from} to {to}',
});

/** NEW: the fixed label of each report row, by row key. */
export const HIKU_REPORT_ROW_LABELS: Readonly<Record<string, string>> = Object.freeze({
  // The screening funnel (GET /api/funnel/summary)
  'funnel.entered_parse': 'Resumes received',
  'funnel.parsed_ok': 'Resumes read',
  'funnel.dialed': 'Candidates dialled',
  'funnel.connected': 'Candidates reached',
  'funnel.consent_passed': 'Gave consent',
  'funnel.answered_ge1': 'Answered at least one question',
  'funnel.scored': 'Scored (of those who entered)',
  'funnel.qualified': 'Christy verdict: Select',
  'funnel.on_hold': 'Christy verdict: Borderline',
  'funnel.disqualified': 'Christy verdict: Reject',
  'funnel.human_review': 'Sent for human review',
  'funnel.attempts_total': 'Call attempts',
  'funnel.connects_total': 'Calls connected',
  'funnel.dial_to_connect': 'Reached, of dialled',
  'funnel.scored_to_qualified': 'Select, of scored',
  'funnel.connects_per_attempt': 'Connected, of call attempts',
  // Business impact (GET /api/impact/summary)
  'impact.came_in': 'Came in',
  'impact.called': 'Called',
  'impact.connected': 'Connected',
  'impact.scored': 'Scored by Christy (of those who came in)',
  'impact.decided': 'Decided',
  'impact.moved_forward': 'Moved forward',
  'impact.r1': 'Reached AI screening (Lexy)',
  'impact.r2': 'Reached the next round',
  'impact.offer': 'Offer',
  'impact.hired': 'Hired',
  'impact.verdict_select': 'Verdict Select',
  'impact.verdict_borderline': 'Verdict Borderline',
  'impact.verdict_reject': 'Verdict Reject',
  'impact.verdict_held': 'Held for evidence',
  'impact.verdict_none': 'No verdict',
  // Phone screening results, all time, every job the user can see (GET /api/candidates/summary);
  // only ever in an unscoped (admin) report (R60, review F2).
  'assessed.count': 'Assessed (all time, all jobs you can see)',
  'assessed.average_score': 'Average score (all time, all jobs you can see)',
  'assessed.advance': 'Advance (all time, all jobs you can see)',
  'assessed.hold': 'Hold (all time, all jobs you can see)',
  'assessed.reject': 'Reject (all time, all jobs you can see)',
});

/** NEW: the value shown for a figure the source could not give. */
export const HIKU_REPORT_NOT_AVAILABLE = 'not available';

export type HikuReportSource = 'impact' | 'funnel' | 'candidates';

/**
 * NEW (review F4 / S1): each block's heading and its clock line (R60: figures on different clocks are labelled).
 * R68 bug fix: both blocks are COHORTS (the people who came in / entered HIKU in the window), never "scored
 * on these days"; the heading says so, because the model reads the heading and not the note.
 */
// Blocked results: impact_summary_v2 (0190) joins verdicts with "not f.decision_blocked"; the funnel view
// (v_funnel_candidate, 0144) never reads decision_use_blocked_at. Both are said, so the two blocks can differ openly.
export const HIKU_REPORT_BLOCKS: Readonly<Record<HikuReportSource, { heading: string; note: string }>> = Object.freeze({
  impact: { heading: 'Pipeline and verdicts, by the day candidates came in', note: 'These figures follow the candidates who came in on these days (IST days), however much later they were scored. Verdict counts leave out candidates whose result is blocked from use.' },
  funnel: { heading: 'Screening funnel, by the day candidates entered HIKU', note: 'These figures follow the candidates who entered HIKU on these days (UTC days, not IST days), however much later they were called or scored. Verdict counts include candidates whose result is blocked from use.' },
  candidates: { heading: 'All-time screening results', note: 'All time, every job you can see; not limited to these dates.' },
});

/**
 * NEW (review S1, follow-up 1): the scope phrase. {name} is the job's or agent's title as the server
 * read it in the ownership check, or its id when no title was stored (older rows, an untitled job).
 */
export const HIKU_REPORT_SCOPE = Object.freeze({
  job: 'One job: {name}',
  agent: 'One agent: {name}',
  all: 'All jobs',
});

/** NEW (review S1): the as-of line ({as_of} is IST "YYYY-MM-DD HH:MM", or the not-available text). */
export const HIKU_REPORT_AS_OF = 'Data as of {as_of} (IST)';
export const HIKU_REPORT_AS_OF_UNKNOWN = 'Data as of: not available';

/** NEW (review F3 / S2): the fixed sentences a report refusal posts as a notice. */
export const HIKU_REPORT_TEXT = Object.freeze({
  scopeRequired: 'I can only report on your own jobs. Tell me which job or agent.',
  dailyLimit: "You've reached today's limit of 20 reports. It resets at midnight IST.",
});

/** NEW: the print view's fixed sentences. */
export const HIKU_REPORT_PRINT_TEXT = Object.freeze({
  generated: 'Prepared by HIKU on {generated} (IST) from HIKU data you may see.',
  footer: 'Figures are counts from HIKU. Rates show the two counts they come from.',
});

/** The CSV header (fixed). */
export const HIKU_REPORT_CSV_COLUMNS = Object.freeze(['report', 'scope', 'scope_id', 'from', 'to', 'block', 'clock', 'data_as_of', 'figure', 'value', 'numerator', 'denominator']);

export type HikuDigestCode = 'dialler_halted' | 'ashby_operations_failed' | 'appointments_overdue' | 'hiku_actions_unresolved';

export const HIKU_DIGEST_CODES: readonly HikuDigestCode[] = Object.freeze(['dialler_halted', 'ashby_operations_failed', 'appointments_overdue', 'hiku_actions_unresolved']);

/** NEW: the digest's opening line and one sentence per item ({n} is the count). */
export const HIKU_DIGEST_TEXT = Object.freeze({
  opening: 'Today so far:',
  items: Object.freeze({
    dialler_halted: "Christy's calling is halted.",
    ashby_operations_failed: '{n} Ashby Live Jobs operations have failed.',
    appointments_overdue: '{n} Christy callbacks are overdue.',
    hiku_actions_unresolved: '{n} of my confirmed actions still have an unclear outcome.',
  } satisfies Record<HikuDigestCode, string>),
  closing: 'Ask me for details.',
});

/** The digest's text from its items (fixed wording, counts only). */
export function digestBody(items: ReadonlyArray<{ code: HikuDigestCode; count: number }>): string {
  const lines = items.map((item) => HIKU_DIGEST_TEXT.items[item.code].replace('{n}', String(item.count)));
  return [HIKU_DIGEST_TEXT.opening, ...lines, HIKU_DIGEST_TEXT.closing].join(' ');
}

export function reportTitle(kind: HikuReportKind, from: string, to: string): string {
  return HIKU_REPORT_TITLES[kind].replace('{from}', from).replace('{to}', to);
}
