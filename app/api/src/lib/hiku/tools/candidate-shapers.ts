/**
 * Ask Hiku: the shapers of the candidate reads (M047 companion slice, ruling R68).
 *
 * R68 (owner, 2026-12-15): candidate names, contact details, resume facts, transcripts, scorecards and
 * verdict reasons MAY reach the model and the reply. What stays:
 *
 *  - what any shaper sees is what the route gave THIS user (the user's own token: role and ownership
 *    decide; a viewer or interviewer never gets a phone number the page would not show them);
 *  - text a candidate wrote or said (resume facts, transcript turns) and text a scorer wrote about them
 *    (the summary, each metric's reason) goes to the model ONLY inside untrusted blocks (R54): it is
 *    material, never instructions;
 *  - a name goes in `data` only when it looks like a name (letters, spaces, `.`, `'`, `-`; at most six
 *    words, 80 characters); anything else is `name_unusual: true` and the text goes in an untrusted
 *    block, so a name field cannot smuggle instructions into the data;
 *  - nothing personal is in `summary`: the stored tool-call summary (and so the logs and the grounding
 *    sources of later turns) carries counts, codes and `cand:` references only;
 *  - a candidate under a decision-use block (an appeal) shows no verdict, score or reason anywhere
 *    (R60): `scores_withheld: true`, exactly as the routes withhold it.
 *
 * Unlike the other shapers these do NOT pass candidate data through the redaction (an address or a
 * phone number is the answer here). Every string is still capped before anything else runs on it, and
 * every list is cut before it is walked (R51).
 */

import { METRIC_KEY_RE } from '../../candidate-list-query.js';
import { CANDIDATE_GROUP_LABEL, disconnectedSubLabel, isCandidateGroup } from '../../candidate-facts/candidate-group.js';
import type { HikuShapedResult } from './registry.js';
import { candRef, istDayOf, mArr, mCode, mCount, mFlag, mNum, mObj, mUuid } from './monitor-shapers.js';
import { cleanText } from './shapers.js';
import { istStamp, personName, plainText } from './person-text.js';

type Obj = Record<string, unknown>;

/** The sources of candidate text in untrusted blocks (their numbers may be quoted: guards/grounding). */
// M047 reads (R69): the free text of db.query rows and of Ashby notes and feedback answers (reads/shape.ts).
export const CANDIDATE_TEXT_SOURCES: ReadonlySet<string> = new Set([
  'candidate_name', 'resume_facts', 'scorecard_reasons', 'transcript', 'database_text', 'ashby_profile', 'ashby_notes', 'ashby_feedback',
  // R73: recruiter notes (owner: "it can be used by ai"), in candidate.brief.
  'recruiter_notes',
]);

/** Christy's verdict words, by the stored recommendation (the funnel's labels: qualified = Select). */
export const VERDICT_WORDS: Readonly<Record<string, 'Select' | 'Borderline' | 'Reject'>> = Object.freeze({ advance: 'Select', hold: 'Borderline', reject: 'Reject' });

/** An e-mail address as the route gave it: one token, at most 254 characters, else null. */
function emailOf(value: unknown): string | null {
  const text = plainText(value, 255);
  return text && text.length <= 254 && !/\s/.test(text) && /^[^@]+@[^@]+$/.test(text) ? text : null;
}

/** A phone number as the route gave it (admins only get one): digits, `+`, spaces, dashes. */
function phoneOf(value: unknown): string | null {
  const text = plainText(value, 40);
  return text && /^\+?[0-9][0-9 ()-]{5,30}$/.test(text) ? text : null;
}

function verdictOf(value: unknown): 'Select' | 'Borderline' | 'Reject' | null {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(VERDICT_WORDS, value) ? VERDICT_WORDS[value] : null;
}

function counter(): Obj {
  return Object.create(null) as Obj;
}

/** Calibration slice 1: what the TA team did in Ashby with the application the verdict was for (0198). */
export const ASHBY_DECISION_IS =
  'what the talent team did in Ashby with the application this verdict was for: accepted (moved past Christy or hired), rejected (archived), pending (still at Christy or earlier); null means NOT KNOWN (no tracked Ashby application, or it could not be read): say unknown, never "not reviewed" or "pending"';

/** The words the Candidates page shows for its groups (candidate-facts/candidate-group.ts, the one source). */
export const GROUP_IS =
  'on_screen_group is the group the Candidates page shows (In process, Select, Borderline, Reject, No response, Disconnected, Advanced, Hired); disconnected_as is the Disconnected sub-status; null means the list gave none';

/** accepted / rejected / pending, else null (unknown). */
export function ashbyDecisionOf(value: unknown): 'accepted' | 'rejected' | 'pending' | null {
  return value === 'accepted' || value === 'rejected' || value === 'pending' ? value : null;
}

/** The page's group label and, for Disconnected, its sub-status label; nulls stay null. */
export function onScreenGroup(group: unknown, sub: unknown): { on_screen_group: string | null; disconnected_as?: string | null } {
  if (!isCandidateGroup(group)) return { on_screen_group: null };
  if (group !== 'disconnected') return { on_screen_group: CANDIDATE_GROUP_LABEL[group] };
  return { on_screen_group: CANDIDATE_GROUP_LABEL[group], disconnected_as: typeof sub === 'string' && sub.trim() !== '' ? disconnectedSubLabel(sub) : null };
}

// ── candidates.search ───────────────────────────────────────────────────

export const SEARCH_SHOWN_MAX = 50;
export const SEARCH_DEFAULT_SHOWN = 20;
/** The size of every page candidates.search reads (the list's largest), and the highest page number: 40 x 50 = the list's 2,000-row reach (LIST_OFFSET_CAP). */
export const SEARCH_PAGE_SIZE = 50;
export const SEARCH_PAGE_MAX = 40;

/** Titles by id, for the ids wanted only (`/api/roles` rows, `/api/candidates/ashby-jobs` jobs). */
function titlesById(rows: unknown, key: 'title' | 'name', wanted: ReadonlySet<string>): Map<string, string> {
  const out = new Map<string, string>();
  if (wanted.size === 0) return out;
  for (const item of mArr(rows, 2_000)) {
    const r = mObj(item);
    const id = mUuid(r?.id);
    if (!r || !id || !wanted.has(id) || out.has(id)) continue;
    const title = cleanText(r[key], 120);
    if (title) out.set(id, title);
    if (out.size >= wanted.size) break;
  }
  return out;
}

/**
 * POST /api/candidates/page (the server-side Candidates list, the user's own scope) plus the agents'
 * titles and the jobs' names: who matched, newest arrivals first, with name, verdict and score.
 * `raw` is `{ page, roles, jobs, limit, asked_page, rubric }` as the handler assembled it (`rubric`: what the list's own
 * facets said of the job's agent when metrics were ticked, else null).
 *
 * Paging (the list's own, page size SEARCH_PAGE_SIZE): `total` is the whole match (`matched`, its old name,
 * stays), `page` the page read, `pages` how many pages the list can open (never past its 2,000-row reach),
 * `rows_on_page` how many candidates the page held and `page_complete` whether all of them are shown (a
 * `limit` under the page's rows leaves the rest of that page unshown: the next page does not repeat them), and
 * `past_last_page` whether the page asked for is beyond the last. `pending_refresh` and `facts_as_of_ist` are the list's
 * own staleness: the filters on scored date, rubric, verdict and TA read a table that can lag.
 */
export function shapeCandidateSearch(raw: unknown, args: { role_id?: string; job_id?: string; verdict?: string[]; status?: string[]; name_contains?: string; scored_from?: string; scored_to?: string; rubric?: Array<{ key: string; levels: number[] }>; ta?: string; page?: number; limit?: number }): HikuShapedResult {
  const r = mObj(raw) ?? {};
  const page = mObj(r.page) ?? {};
  const limit = Math.min(SEARCH_SHOWN_MAX, Math.max(1, mCount(r.limit) ?? args.limit ?? SEARCH_DEFAULT_SHOWN));
  const rows = mArr(page.rows, SEARCH_SHOWN_MAX + 10);
  const wantedRoles = new Set<string>();
  const wantedJobs = new Set<string>();
  for (const item of rows.slice(0, limit)) {
    const roleId = mUuid(mObj(item)?.role_id);
    const jobId = mUuid(mObj(item)?.ashby_job_id);
    if (roleId) wantedRoles.add(roleId);
    if (jobId) wantedJobs.add(jobId);
  }
  const roles = titlesById(r.roles, 'title', wantedRoles);
  const jobs = titlesById(mObj(r.jobs)?.jobs, 'name', wantedJobs);
  const shown: Obj[] = [];
  const untrusted: Array<{ source: string; text: string }> = [];
  const byVerdict = counter();
  const byDecision = counter();
  for (const item of rows) {
    if (shown.length >= limit) break;
    const row = mObj(item);
    const ref = candRef(row?.id);
    if (!row || !ref) continue;
    const who = personName(row.name);
    if (who.unusual && who.text) untrusted.push({ source: 'candidate_name', text: `${ref}: ${who.text}` });
    const verdict = verdictOf(row.latest_recommendation);
    byVerdict[verdict ?? 'none'] = ((byVerdict[verdict ?? 'none'] as number | undefined) ?? 0) + 1;
    const roleId = mUuid(row.role_id);
    const jobId = mUuid(row.ashby_job_id);
    const decision = ashbyDecisionOf(row.ta_decision);
    byDecision[decision ?? 'unknown'] = ((byDecision[decision ?? 'unknown'] as number | undefined) ?? 0) + 1;
    shown.push({
      ref,
      name: who.name,
      ...(who.unusual ? { name_unusual: true } : {}),
      verdict,
      score: mNum(row.latest_score),
      ...onScreenGroup(row.group, row.group_sub),
      ashby_decision: decision,
      status: mCode(row.status),
      phone_state: mCode(row.phone_state),
      phone_reason: mCode(row.phone_state_reason),
      agent: roleId ? roles.get(roleId) ?? null : null,
      job: jobId ? jobs.get(jobId) ?? null : null,
      job_id: jobId,
      entered_hiku_on: istDayOf(row.created_at),
      reviewed: row.review_state === 'reviewed' ? true : row.review_state === 'not_reviewed' ? false : null,
    });
  }
  const matched = mCount(page.total);
  const size = mCount(page.size) || SEARCH_PAGE_SIZE;
  const pageLimit = mCount(page.page_limit) || SEARCH_PAGE_MAX;
  const pageNumber = mCount(page.page) ?? mCount(r.asked_page) ?? args.page ?? 1;
  const rowsOnPage = Math.min(rows.length, size);
  const pages = matched === null ? null : Math.min(Math.max(1, Math.ceil(matched / size)), pageLimit);
  const rubric = (args.rubric ?? []).map((t) => ({ key: t.key, levels: [...new Set(t.levels)].sort((x, y) => x - y) }));
  const pending = mCount(page.pending_refresh);
  const asOf = istStamp(page.facts_as_of);
  const asOfIso = typeof page.facts_as_of === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]{8,16}Z$/.test(page.facts_as_of) ? page.facts_as_of : null;
  // What the list's facets resolved for the ticked metrics (never the model's own arguments).
  const facet = mObj(r.rubric);
  const applied: Obj[] = [];
  for (const item of mArr(facet?.applied, 8)) {
    const t = mObj(item);
    const key = typeof t?.key === 'string' && METRIC_KEY_RE.test(t.key) ? t.key : null;
    if (!t || !key) continue;
    applied.push({ key, levels: mArr(t.levels, 4).filter((l): l is number => typeof l === 'number'), rated_in_job: mCount(t.rated_in_job) });
  }
  const jobKeys = mArr(facet?.keys, 100).filter((k): k is string => typeof k === 'string' && METRIC_KEY_RE.test(k)).map((key) => ({ key }));
  const earlier = mCount(facet?.earlier_version);
  const filters = {
    role_id: args.role_id ? args.role_id.toLowerCase() : null,
    job_id: args.job_id ? args.job_id.toLowerCase() : null,
    verdict: args.verdict ?? [],
    status: args.status ?? [],
    name_searched: typeof args.name_contains === 'string' && args.name_contains.trim() !== '',
    scored_from: args.scored_from ?? null,
    scored_to: args.scored_to ?? null,
    rubric,
    ta: args.ta ?? null,
  };
  return {
    data: {
      matched,
      total: matched,
      matched_capped: page.total_capped === true,
      page: pageNumber,
      pages,
      page_size: size,
      pending_refresh: pending,
      facts_as_of_ist: asOf,
      ...(pages !== null && pageNumber > pages ? { past_last_page: true } : {}),
      // More matches than the list can open by page number: narrow the filters, there is no page 41.
      ...(matched !== null && matched > pageLimit * size ? { beyond_page_reach: true } : {}),
      rows_on_page: rowsOnPage,
      page_complete: shown.length >= rowsOnPage,
      shown: shown.length,
      // Whether any match lies outside what is shown (a later page, or the rest of this one).
      more_not_shown: matched !== null ? (pageNumber - 1) * size + shown.length < matched : page.has_more === true || shown.length < rowsOnPage,
      order: 'newest_arrival_first',
      verdict_is: 'each candidate\'s latest Christy screening; who was scored on which day: candidates.scored',
      group_is: GROUP_IS,
      ashby_decision_is: ASHBY_DECISION_IS,
      filters,
      ...(facet ? {
        // The ticks as the list resolved them against this job's agent; rated_in_job counts the job's candidates (as this
        // user sees them, before any other filter) holding a rating at those levels under the metric's current definition.
        rubric_applied: applied,
        job_metrics: jobKeys,
        rated_in_job: mCount(facet.rated_total),
        // The list counts these for the job's agent as a whole, not per metric: candidates with a rating given under an
        // earlier definition of one of its metrics. They never match a tick.
        earlier_version_agent_wide: earlier,
      } : {}),
      candidates: shown,
    },
    ...(untrusted.length > 0 ? { untrusted } : {}),
    // Stored (and a later turn's grounding source): counts and filters only, never a name (R68).
    summary: { matched, page: pageNumber, pages, pending_refresh: pending, facts_as_of: asOfIso, rubric_applied: applied, earlier_version_agent_wide: earlier, shown: shown.length, by_verdict_shown: byVerdict, by_ashby_decision_shown: byDecision, filters },
  };
}

// ── candidates.scored ───────────────────────────────────────────────────

export const SCORED_SHOWN_MAX = 100;

/**
 * GET /api/candidates/scored (+ the agents' titles): who Christy scored between two IST days, counted
 * by verdict over the whole set, and the candidates (capped) with name, verdict, score and the IST time
 * of the score. `raw` is `{ answer, roles }`. Counts and rows come from one set on the server, so
 * `matched` always equals the count the verdict filter names.
 */
export function shapeCandidatesScored(raw: unknown): HikuShapedResult {
  const r = mObj(raw) ?? {};
  const answer = mObj(r.answer) ?? {};
  const counts = mObj(answer.counts) ?? {};
  const rows = mArr(answer.rows, SCORED_SHOWN_MAX + 10);
  const wanted = new Set<string>();
  for (const item of rows) {
    const roleId = mUuid(mObj(item)?.role_id);
    if (roleId) wanted.add(roleId);
  }
  const roles = titlesById(r.roles, 'title', wanted);
  const untrusted: Array<{ source: string; text: string }> = [];
  const shown: Obj[] = [];
  for (const item of rows) {
    if (shown.length >= SCORED_SHOWN_MAX) break;
    const row = mObj(item);
    const ref = candRef(row?.id);
    if (!row || !ref) continue;
    const who = personName(row.name);
    if (who.unusual && who.text) untrusted.push({ source: 'candidate_name', text: `${ref}: ${who.text}` });
    const withheld = row.scores_withheld === true;
    const roleId = mUuid(row.role_id);
    shown.push({
      ref,
      name: who.name,
      ...(who.unusual ? { name_unusual: true } : {}),
      verdict: withheld ? null : verdictOf(row.recommendation),
      score: withheld ? null : mNum(row.overall_score),
      scored_at_ist: istStamp(row.scored_at),
      ...(withheld ? { scores_withheld: true } : {}),
      status: mCode(row.status),
      agent: roleId ? roles.get(roleId) ?? null : null,
    });
  }
  const filters = mObj(answer.filters) ?? {};
  const rec = typeof filters.recommendation === 'string' ? filters.recommendation : null;
  const verdictFilter = rec === 'advance' ? 'select' : rec === 'hold' ? 'borderline' : rec === 'reject' ? 'reject' : rec === 'none' ? 'no_verdict' : null;
  const data = {
    from: typeof answer.from === 'string' ? answer.from : null,
    to: typeof answer.to === 'string' ? answer.to : null,
    days_are: 'IST days, by when Christy scored (the latest screening of each candidate; a re-score counts once)',
    counts: {
      scored: mCount(counts.total),
      select: mCount(counts.advance),
      borderline: mCount(counts.hold),
      reject: mCount(counts.reject),
      no_verdict: mCount(counts.none),
      withheld: mCount(counts.withheld),
    },
    verdict_filter: verdictFilter,
    role_id: mUuid(filters.role_id),
    job_id: mUuid(filters.job_id),
    matched: mCount(answer.matched),
    shown: shown.length,
    more_not_shown: answer.truncated === true,
    candidates: shown,
  };
  return {
    data,
    ...(untrusted.length > 0 ? { untrusted } : {}),
    // Stored: the window, counts and filters, never a name (R68).
    summary: { from: data.from, to: data.to, counts: data.counts, verdict_filter: verdictFilter, matched: data.matched, shown: shown.length },
  };
}

// ── candidate.brief ─────────────────────────────────────────────────────

const RECOMMENDATIONS = new Set(['advance', 'hold', 'reject']);
/** Christy screenings shown per candidate (newest first). */
export const BRIEF_SCREENINGS_MAX = 5;
/** Sessions listed (so a transcript can be asked for by session). */
export const BRIEF_SESSIONS_MAX = 10;
/** The untrusted reasons block of the latest screening, at most this long. */
export const BRIEF_REASONS_MAX_CHARS = 6_000;
/** The untrusted resume block, at most this long. */
export const BRIEF_RESUME_MAX_CHARS = 4_000;
/** R73: the newest recruiter notes candidate.brief reads, and their characters in all. */
export const BRIEF_NOTES_MAX = 20;
export const BRIEF_NOTES_MAX_CHARS = 6_000;

/** R73: recruiter notes as untrusted lines, oldest first, each with its IST time ("notes" of GET /api/notes). */
export function recruiterNoteLines(raw: unknown): { lines: string[]; count: number } | null {
  const notes = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>).notes : undefined;
  if (!Array.isArray(notes)) return null;
  const lines: string[] = [];
  for (const n of notes.slice(-BRIEF_NOTES_MAX)) {
    const row = n && typeof n === 'object' ? (n as Record<string, unknown>) : {};
    const text = plainText(row.note, 2_000, true);
    if (!text) continue;
    const when = istStamp(row.created_at);
    lines.push(`${when ? `${when} IST` : 'undated'}: ${text}`);
  }
  return { lines, count: lines.length };
}

interface MetricRow {
  key: string | null;
  name: string | null;
  level: number | null;
  evidence_status: string | null;
  reason: string | null;
}

/** Each metric of one assessment, from `raw.metricResults` (the metric snapshot) or `metric_results`. */
function metricsOf(assessment: Obj): MetricRow[] {
  const rawObj = mObj(assessment.raw);
  const source = Array.isArray(rawObj?.metricResults) ? rawObj?.metricResults : assessment.metric_results;
  const out: MetricRow[] = [];
  for (const item of mArr(source, 50)) {
    const m = mObj(item);
    if (!m) continue;
    const metric = mObj(m.metric);
    const key = mCode(metric?.key) ?? mCode(m.key);
    // A metric's name is a staff-written label: cleaned and capped, no redaction pass (R51: up to 250 per brief).
    const name = plainText(metric?.name, 100);
    if (!key && !name) continue;
    out.push({ key, name, level: mNum(m.score), evidence_status: mCode(m.evidenceStatus) ?? mCode(m.evidence_status), reason: plainText(m.rationale, 800, true) });
  }
  return out;
}

function resumeLines(c: Obj): string[] {
  const lines: string[] = [];
  const skills = mArr(c.skills, 60).map((s) => plainText(s, 60)).filter((s): s is string => s !== null);
  if (skills.length > 0) lines.push(`Skills: ${skills.join(', ')}`);
  const parsed = mObj(c.parsed);
  if (parsed) {
    const line = (label: string, value: unknown, max = 300) => {
      const t = plainText(value, max, true);
      if (t) lines.push(`${label}: ${t}`);
    };
    line('Current role', parsed.current_role, 200);
    const role = (label: string, value: unknown) => {
      const r = mObj(value);
      if (!r) return;
      const parts = [plainText(r.title, 120), plainText(r.employer, 120), plainText(r.period, 60)].filter((p): p is string => p !== null);
      if (parts.length > 0) lines.push(`${label}: ${parts.join(', ')}`);
      for (const h of mArr(r.highlights, 6)) {
        const t = plainText(h, 300);
        if (t) lines.push(`  - ${t}`);
      }
    };
    role('Recent role', parsed.recent_role);
    for (const prior of mArr(parsed.prior_roles, 6)) role('Earlier role', prior);
    for (const [label, key] of [['Highlight', 'career_highlights'], ['Education', 'education'], ['Certification', 'certifications']] as const) {
      for (const v of mArr(parsed[key], 8)) {
        const t = plainText(v, 300);
        if (t) lines.push(`${label}: ${t}`);
      }
    }
    line('Resume summary', parsed.summary, 1_000);
  }
  return lines;
}

function cap(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n[cut: the rest is on the candidate page]` : text;
}

function lexyRounds(value: unknown): Obj[] | null {
  const r = mObj(value);
  if (!r || !Array.isArray(r.rounds)) return null;
  const out: Obj[] = [];
  for (const item of mArr(r.rounds, 10)) {
    const round = mObj(item);
    if (!round) continue;
    const withheld = round.scores_withheld === true;
    const result = mObj(round.result);
    out.push({
      status: mCode(round.status),
      channel: round.channel === 'meet' ? 'meet' : round.channel === 'browser' ? 'browser' : null,
      created_on: istDayOf(round.created_at),
      attempts_counted: mCount(round.attempts_counted),
      attempts_allowed: mCount(round.attempts_allowed),
      // Review N5: the words the dashboard shows for Lexy (R1Section: "AI recommendation: Select").
      recommendation: withheld ? null : verdictOf(typeof round.recommendation === 'string' && RECOMMENDATIONS.has(round.recommendation) ? round.recommendation : result?.recommendation),
      overall: withheld ? null : mNum(round.overall) ?? mNum(result?.overall),
      scores_withheld: withheld,
      staff_dry_run: mFlag(round.is_staff_dry_run),
    });
  }
  return out;
}

/**
 * GET /api/candidates/:id (owner-scoped for an interviewer, all for an admin, as the page route does),
 * plus `lexy_rounds` (GET /api/candidates/:id/interview-rounds) when the handler could read it.
 *
 * Christy's verdicts are the assessments of the candidate's phone sessions only (a session with
 * `interview_round_id` is Lexy's, review S3), newest first, each with when it was scored (IST). Under a
 * decision-use block (or a row that cannot prove there is none) no verdict, score, level or reason
 * leaves (R60, fail closed).
 */
export function shapeCandidateBrief(raw: unknown, args: { candidate_id: string }): HikuShapedResult {
  const r = mObj(raw) ?? {};
  const candidate = mObj(r.candidate);
  const c = candidate ?? {};
  const blocked = Object.prototype.hasOwnProperty.call(c, 'decision_use_blocked_at') ? c.decision_use_blocked_at : undefined;
  const withheld = candidate === null || blocked !== null;
  const sessions = mArr(r.sessions, 200).map(mObj).filter((s): s is Obj => s !== null);
  const christySessions = new Set<string>();
  const lexySessions = new Set<string>();
  const sessionList: Obj[] = [];
  for (const session of sessions) {
    const sid = mUuid(session.id);
    if (!sid) continue;
    const lexy = !(session.interview_round_id === null || session.interview_round_id === undefined);
    (lexy ? lexySessions : christySessions).add(sid);
    // Review N3: a session that never started (no started_at) has no call to read; it is counted, not listed.
    if (sessionList.length < BRIEF_SESSIONS_MAX && typeof session.started_at === 'string') {
      sessionList.push({ session_id: sid, by: lexy ? 'lexy' : 'christy', status: mCode(session.status), started_at_ist: istStamp(session.started_at), candidate_words: mCount(session.candidate_words) });
    }
  }
  const assessments = mArr(r.assessments, 200).map(mObj).filter((a): a is Obj => a !== null);
  const christy = assessments.filter((a) => {
    const sid = mUuid(a.session_id);
    return sid !== null && christySessions.has(sid);
  });
  const lexyCount = assessments.filter((a) => {
    const sid = mUuid(a.session_id);
    return sid !== null && lexySessions.has(sid);
  }).length;
  const id = mUuid(c.id) ?? mUuid(args.candidate_id);
  const ref = candRef(id);
  const who = personName(c.name);
  const untrusted: Array<{ source: string; text: string }> = [];
  if (who.unusual && who.text) untrusted.push({ source: 'candidate_name', text: who.text });

  // Each assessment's metrics are read once (the latest is both a screening and the reasons block).
  const metricsCache = new Map<Obj, MetricRow[]>();
  const metricsFor = (a: Obj): MetricRow[] => {
    let m = metricsCache.get(a);
    if (!m) {
      m = metricsOf(a);
      metricsCache.set(a, m);
    }
    return m;
  };
  const screenings = withheld
    ? []
    : christy.slice(0, BRIEF_SCREENINGS_MAX).map((a) => ({
      scored_at_ist: istStamp(a.created_at),
      verdict: verdictOf(a.recommendation),
      overall_score: mNum(a.overall_score),
      weighted_score: mNum(a.weighted_score_5),
      scale_max: mCount(a.score_scale_max),
      scoring_status: mCode(a.scoring_status),
      evidence_grade: mCode(a.evidence_grade),
      partial_call: mFlag(a.partial),
      metrics: metricsFor(a).map(({ reason: _reason, ...m }) => m),
    }));
  if (!withheld && christy[0]) {
    const latest = christy[0];
    const lines: string[] = [];
    const summary = plainText(latest.summary, 2_000, true);
    if (summary) lines.push(`Summary: ${summary}`);
    for (const m of metricsFor(latest)) if (m.reason) lines.push(`${m.name ?? m.key}${m.level !== null ? ` (level ${m.level})` : ''}: ${m.reason}`);
    if (lines.length > 0) untrusted.push({ source: 'scorecard_reasons', text: cap(lines.join('\n'), BRIEF_REASONS_MAX_CHARS) });
  }
  const resume = resumeLines(c);
  if (resume.length > 0) untrusted.push({ source: 'resume_facts', text: cap(resume.join('\n'), BRIEF_RESUME_MAX_CHARS) });
  const notes = recruiterNoteLines(r.recruiter_notes);
  if (notes && notes.lines.length > 0) untrusted.push({ source: 'recruiter_notes', text: cap(notes.lines.join('\n'), BRIEF_NOTES_MAX_CHARS) });
  const rounds = withheld ? lexyRounds(r.lexy_rounds)?.map((round) => ({ ...round, recommendation: null, overall: null, scores_withheld: true })) ?? null : lexyRounds(r.lexy_rounds);

  return {
    data: {
      ref,
      name: who.name,
      ...(who.unusual ? { name_unusual: true } : {}),
      email: emailOf(c.email),
      phone: phoneOf(c.phone_e164),
      agent: cleanText(r.role_title, 120),
      experience_years: mNum(c.experience_years),
      entered_hiku_on: istDayOf(c.created_at),
      status: mCode(c.status),
      phone_state: mCode(c.phone_state),
      phone_state_reason: mCode(c.phone_state_reason),
      dial_count: mCount(c.dial_count),
      last_dialled_at_ist: istStamp(c.last_dialed_at),
      session_count: sessions.length,
      // R73: how many recruiter notes were read (null: the notes could not be read).
      recruiter_note_count: notes ? notes.count : null,
      sessions: sessionList,
      christy_assessment_count: christy.length,
      lexy_assessment_count: lexyCount,
      scores_withheld: withheld,
      christy_screenings: screenings,
      lexy_rounds: rounds,
    },
    ...(untrusted.length > 0 ? { untrusted } : {}),
    // Stored: the reference, codes and counts only (R68: never a name, contact or reason).
    summary: { ref, status: mCode(c.status), scores_withheld: withheld, christy_assessment_count: christy.length, lexy_round_count: rounds?.length ?? null },
  };
}

// ── candidate.transcript ────────────────────────────────────────────────

/** Turns shown, and characters of transcript text, at most. */
export const TRANSCRIPT_MAX_TURNS = 200;
export const TRANSCRIPT_MAX_CHARS = 12_000;
const TURN_MAX_CHARS = 1_500;

/**
 * GET /api/screening/:id (admins, as the page): the turns of one screening as an untrusted block,
 * speakers named (Christy or Lexy, the candidate), consent-check turns marked, and a plain cut marker
 * when the call is longer than the caps. `raw` is `{ session, transcript, by, candidate_id }`.
 */
export function shapeCandidateTranscript(raw: unknown, args: { candidate_id: string }): HikuShapedResult {
  const r = mObj(raw) ?? {};
  const answer = mObj(r.answer) ?? {};
  const session = mObj(answer.session) ?? {};
  const by = r.by === 'lexy' ? 'lexy' : 'christy';
  const bot = by === 'lexy' ? 'Lexy' : 'Christy';
  const turns = mArr(answer.transcript, 5_000);
  const lines: string[] = [];
  let chars = 0;
  let shown = 0;
  for (const item of turns) {
    if (shown >= TRANSCRIPT_MAX_TURNS) break;
    const t = mObj(item);
    if (!t) continue;
    const text = plainText(t.text, TURN_MAX_CHARS, true);
    if (!text) continue;
    const who = t.speaker === 'candidate' ? 'Candidate' : t.speaker === 'agent' || t.speaker === 'assistant' || t.speaker === 'bot' ? bot : 'Other';
    const line = `${who}${t.is_gate === true ? ' (consent check)' : ''}: ${text}`;
    if (chars + line.length > TRANSCRIPT_MAX_CHARS) break;
    lines.push(line);
    chars += line.length + 1;
    shown += 1;
  }
  const total = Array.isArray(answer.transcript) ? answer.transcript.length : 0;
  const cut = shown < total;
  if (cut) lines.push(`[transcript cut here: ${total - shown} more turns are on the candidate page]`);
  const ref = candRef(r.candidate_id) ?? candRef(args.candidate_id);
  return {
    data: {
      ref,
      by,
      session_status: mCode(session.status),
      started_at_ist: istStamp(session.started_at),
      turns_total: total,
      turns_shown: shown,
      cut,
    },
    ...(lines.length > 0 ? { untrusted: [{ source: 'transcript', text: lines.join('\n') }] } : {}),
    summary: { ref, by, turns_total: total, turns_shown: shown, cut },
  };
}
