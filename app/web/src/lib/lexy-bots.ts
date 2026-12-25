/**
 * Structured Lexy bots in the browser: the types, every API call of the builder, and its cache keys
 * (design v3, sections 2.3, 3.2, 3.3, 6.2, 6.3, 7).
 *
 * ONE MODULE FOR EVERY CALL. The builder API (`/api/r1-bots`, slice S4) is built beside this page from
 * the same design, so each request and answer shape is written down here once, typed, and every answer
 * passes through a small reader (`readBot`, `readList`, ...) that accepts the design's shape. A
 * difference from the real API is one edit, in this file.
 *
 * Wording from the API: a refusal's code is turned into a sentence here (`lexyBotErrorCopy`); a
 * reason or a message the API wrote as a sentence is shown as it comes.
 *
 * The whole builder is hidden unless GET /api/me says `lexy_bots: true` (`lexyBotsEnabledFor`).
 */
import type { QueryKey } from '@tanstack/react-query';
import { apiClient, ApiError, AUTH_UNAUTHORIZED_EVENT } from './api-client';
import { plainErrorText } from './api-error-copy';
import type { MeResponse } from '../types';
import type { QueryPrefix } from './query/keys';
import { supabase } from './supabase';

// ---------------------------------------------------------------------------------------------
// The flag
// ---------------------------------------------------------------------------------------------

/**
 * True only when GET /api/me says `lexy_bots: true` (the API sends it while the builder switch is on, to
 * an interviewer or an admin). A shared viewer never gets it. Without it, the Agents page and Ashby Live
 * Jobs look and behave exactly as before, and `/roles/lexy` is any unknown path.
 */
export function lexyBotsEnabledFor(me: MeResponse | null | undefined): boolean {
  if (!me || me.lexy_bots !== true) return false;
  if (me.principal === 'shared_viewer') return false;
  return me.role === 'admin' || me.role === 'interviewer';
}

// ---------------------------------------------------------------------------------------------
// Script and scorecard (design 2.3; the API's `lib/r1/structured/script.ts` and `scorecard.ts`)
// ---------------------------------------------------------------------------------------------

export type TopicKind = 'competency' | 'criteria' | 'open_ended';
export type TopicDepth = 'minimal' | 'probing' | 'deep_dive';
export type ScriptBlock = 'intro' | 'qualify' | 'core' | 'wrapup';

export interface TopicLevels {
  strong_no: string;
  no: string;
  mixed: string;
  yes: string;
  strong_yes: string;
  from_sha: string;
}

export interface TopicQuestion {
  mode: 'typed' | 'generated';
  text: string;
  from_sha: string | null;
}

export interface LexyTopic {
  id: string;
  kind: TopicKind;
  title: string;
  requirements: string;
  pass_rule: string;
  question: TopicQuestion;
  personalise: boolean;
  depth: TopicDepth;
  levels: TopicLevels | null;
}

export interface LexySection {
  id: string;
  title: string;
  goal: string;
  topics: LexyTopic[];
}

export interface LexyScript {
  schema: 1;
  intro: { intro_text: string; small_talk: boolean; topics: LexyTopic[] };
  qualifications: { topics: LexyTopic[] };
  core: { sections: LexySection[] };
  wrapup: { topics: LexyTopic[]; answer_candidate_questions: boolean; closing_note: string };
}

export type CriteriaEffect = 'reject' | 'at_most_borderline' | 'no_effect';

export interface ScorecardItem {
  topic_id: string;
  rated: boolean;
  weight_bps: number;
}

export interface ScorecardCriteria {
  topic_id: string;
  when_not_met: CriteriaEffect;
  rated: boolean;
}

export interface LexyScorecard {
  schema: 1;
  weights_mode: 'equal' | 'custom';
  items: ScorecardItem[];
  criteria: ScorecardCriteria[];
  select_min: number;
  borderline_min: number;
  select_needs_coverage_pct: number;
  strong_no_caps_at_borderline: boolean;
}

/** The settings tab (the bot's own columns). `name` is internal; the rest is what Lexy may say. */
export interface LexyBotSettings {
  name: string;
  role_name: string;
  /** Retired: always sent as `LEXY_RETIRED_MAX_MINUTES` (30). Not a limit; never shown. */
  max_minutes: number;
  job_description: string;
  candidate_facts: string;
}

/**
 * `max_minutes` is retired in place: a bot has no maximum length (owner, 2026-12-25). The page always
 * sends this value, which both the API before and after that change accept, and shows none.
 */
export const LEXY_RETIRED_MAX_MINUTES = 30;
/** Release 1 bounds (owner decisions-3 A1). */
export const MAX_TOPICS = 30;
export const MAX_SECTIONS = 8;
export const MAX_TOPICS_PER_SECTION = 8;
export const MAX_WARM_UPS = 3;
export const MAX_CHECKS = 5;
export const MAX_CLOSING_TOPICS = 3;
/** Field limits of the script and the bot (design 2.2, 2.3). */
export const LIMITS = {
  name: 80,
  role_name: 120,
  job_description: 6000,
  candidate_facts: 2000,
  intro_text: 600,
  intro_text_min: 20,
  title: 80,
  section_goal: 600,
  requirements: 1500,
  pass_rule: 300,
  question: 400,
  closing_note: 400,
} as const;

/** `{path, code}` from the draft and publish rules (design 2.3.2), e.g. `script.core.sections[0].title`. */
export interface LexyIssue {
  path: string;
  code: string;
  /** `public_slot_too_short`: the estimate and the public booking slot, in minutes, when the API sends them. */
  estimate_minutes?: number;
  slot_minutes?: number;
}

export interface LexyIssues {
  errors: LexyIssue[];
  warnings: LexyIssue[];
}

// ---------------------------------------------------------------------------------------------
// Bots (design 3.2)
// ---------------------------------------------------------------------------------------------

export type LexyBotStatus = 'draft' | 'live' | 'archived';

export interface LexyVersionSummary {
  id: string | null;
  version: number;
  published_at: string | null;
}

/** One row of GET /api/r1-bots. */
export interface LexyBotSummary {
  id: string;
  name: string;
  status: LexyBotStatus;
  owner_id: string | null;
  max_minutes: number;
  estimate_seconds: number | null;
  jobs_count: number;
  updated_at: string | null;
  latest_version: LexyVersionSummary | null;
  /** The draft differs from the latest version (a live bot with changes candidates do not get yet). */
  has_unpublished_changes: boolean;
  /** The API's answer to "may this person change it", when it sends one; null otherwise. */
  can_edit: boolean | null;
}

/** GET /api/r1-bots/:id: the bot with its draft. */
export interface LexyBot extends LexyBotSummary {
  settings: LexyBotSettings;
  script: LexyScript;
  scorecard: LexyScorecard;
  revision: number;
  valid: boolean;
  issues: LexyIssues;
  /** GET /api/r1-bots answers it at the list level; carried here so the editor can say so. */
  small_talk_on: boolean | null;
}

export interface LexyBotList {
  bots: LexyBotSummary[];
  roleplay: { name: string; built_in: true };
  /**
   * False while small talk is switched off for every Lexy interview (design 1.1, m9). The API cannot read
   * the voice app's setting and sends null: unknown, and then no note is shown.
   */
  small_talk_on: boolean | null;
}

/** PUT /api/r1-bots/:id/draft. */
export interface DraftSaveBody {
  revision: number;
  script: LexyScript;
  scorecard: LexyScorecard;
  settings: LexyBotSettings;
}

export interface DraftSaveAnswer {
  revision: number;
  valid: boolean;
  errors: LexyIssue[];
  warnings: LexyIssue[];
  estimate_seconds: number | null;
  /** The scorecard as the API keeps it in step with the script (adopted when nothing newer was typed). */
  scorecard: LexyScorecard | null;
}

export interface PublishAnswer {
  version: number | null;
  status: LexyBotStatus | null;
  /** False when the draft equals the latest version: no new version was made. Null when not said. */
  created: boolean | null;
}

/** One job of GET /api/r1-bots/:id/jobs. */
export interface LexyBotJob {
  external_job_id: string;
  job_label: string | null;
  /** Which list of Ashby Live Jobs the job's live mapping is in. */
  mapping_kind: 'screening' | 'r1_interview' | null;
  /** `enabled` is Live, `paused` Paused, null when the job has no live mapping. */
  mapping_status: 'enabled' | 'paused' | 'drift' | null;
  attached_at: string | null;
}

/** One job of GET /api/r1-bots/job-options: a job with a live mapping and its current interview. */
export interface LexyJobOption {
  external_job_id: string;
  job_label: string | null;
  mapping_kind: 'screening' | 'r1_interview' | null;
  mapping_status: 'enabled' | 'paused' | 'drift' | null;
  /** The bot attached now; null means the mock call role-play. */
  bot: { id: string; name: string } | null;
}

export interface LexyVersion {
  id: string | null;
  version: number;
  created_at: string | null;
  created_by: string | null;
  summary: string | null;
  /** Present when the API sends the version's content: "Copy into draft" needs it. */
  script: LexyScript | null;
  scorecard: LexyScorecard | null;
  spoken: Partial<Omit<LexyBotSettings, 'name'>> | null;
}

export interface LexyHistoryEvent {
  at: string | null;
  actor: string | null;
  /** A sentence the API wrote, shown as it comes. */
  text: string;
}

export interface LexyHistory {
  versions: LexyVersion[];
  events: LexyHistoryEvent[];
}

export type LexyVerdict = 'advance' | 'hold' | 'reject';

export interface CalibrationRound {
  round_id: string;
  candidate_name: string | null;
  version: number | null;
  verdict: LexyVerdict | null;
  /** True for an interview cut short (no verdict). */
  cut_short: boolean;
  overall: number | null;
  ta_decision: 'accepted' | 'rejected' | 'pending' | null;
  agreement: 'agree' | 'disagree' | 'borderline' | 'withdrawn' | 'pending' | null;
  scored_at: string | null;
}

export interface CalibrationList {
  rounds: CalibrationRound[];
  /** False when the TA's decision is not available (the column is hidden). */
  ta_decision_available: boolean;
}

export interface VerdictCounts {
  advance: number;
  hold: number;
  reject: number;
  /** Cut short or not scored: no verdict. */
  no_verdict: number;
}

export type CalibrationAgreement = 'agree' | 'disagree' | 'borderline' | 'withdrawn' | 'pending';
export const CALIBRATION_AGREEMENTS: readonly CalibrationAgreement[] = ['agree', 'disagree', 'borderline', 'withdrawn', 'pending'];
export type AgreementCounts = Record<CalibrationAgreement, number>;

export interface CalibrationChange {
  round_id: string;
  candidate_name: string | null;
  ta_decision: 'accepted' | 'rejected' | 'pending' | null;
  before: LexyVerdict | null;
  after: LexyVerdict | null;
  overall_before: number | null;
  overall_after: number | null;
  agreement_before: CalibrationAgreement | null;
  agreement_after: CalibrationAgreement | null;
  /** The draft scorecard's reasons for `after`, as the API wrote them. */
  reasons: string[];
}

export interface CalibrationPreview {
  before: VerdictCounts;
  after: VerdictCounts;
  /** How the results agree with the TA's decisions, now and with the draft; null when the TA decision is not available. */
  agreement_before: AgreementCounts | null;
  agreement_after: AgreementCounts | null;
  changed: CalibrationChange[];
}

// ---------------------------------------------------------------------------------------------
// Readers: the one place an answer's shape is checked
// ---------------------------------------------------------------------------------------------

type Raw = Record<string, unknown>;

function obj(value: unknown): Raw {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : {};
}
function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}
function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function status(value: unknown): LexyBotStatus {
  return value === 'live' || value === 'archived' ? value : 'draft';
}

function readIssues(value: unknown): LexyIssue[] {
  return arr(value)
    .map((entry): LexyIssue => {
      const raw = obj(entry);
      const estimate = num(raw.estimate_minutes);
      const slot = num(raw.slot_minutes);
      return {
        path: str(raw.path) ?? '',
        code: str(raw.code) ?? '',
        ...(estimate !== null && slot !== null ? { estimate_minutes: estimate, slot_minutes: slot } : {}),
      };
    })
    .filter((issue) => issue.code !== '');
}

function readVersionSummary(value: unknown): LexyVersionSummary | null {
  const raw = obj(value);
  const version = num(raw.version);
  if (version === null) return null;
  return { id: str(raw.id), version, published_at: str(raw.published_at) ?? str(raw.created_at) };
}

function readSummary(value: unknown): LexyBotSummary {
  const raw = obj(value);
  return {
    id: str(raw.id) ?? '',
    name: str(raw.name) ?? '',
    status: status(raw.status),
    owner_id: str(raw.owner_id),
    max_minutes: num(raw.max_minutes) ?? num(obj(raw.settings).max_minutes) ?? LEXY_RETIRED_MAX_MINUTES,
    estimate_seconds: num(raw.estimate_seconds) ?? num(raw.estimate) ?? num(obj(raw.estimate).total_seconds),
    jobs_count: num(raw.jobs_count) ?? num(raw.used_on_jobs) ?? 0,
    updated_at: str(raw.updated_at),
    latest_version: readVersionSummary(raw.latest_version),
    has_unpublished_changes: raw.has_unpublished_changes === true || raw.has_draft_changes === true,
    can_edit: typeof raw.can_edit === 'boolean' ? raw.can_edit : null,
  };
}

/** GET /api/r1-bots/:id (and the 201 of create and duplicate). The draft may be nested or flat. */
export function readBot(value: unknown): LexyBot {
  const raw = obj(value);
  const draft = obj(raw.draft);
  const settingsRaw = { ...obj(raw), ...obj(raw.settings), ...obj(draft.settings) };
  const summary = readSummary(raw);
  const issuesRaw = obj(raw.issues);
  return {
    ...summary,
    settings: {
      name: str(settingsRaw.name) ?? summary.name,
      role_name: str(settingsRaw.role_name) ?? '',
      max_minutes: num(settingsRaw.max_minutes) ?? summary.max_minutes,
      job_description: str(settingsRaw.job_description) ?? '',
      candidate_facts: str(settingsRaw.candidate_facts) ?? '',
    },
    script: (draft.script ?? raw.draft_script ?? raw.script) as LexyScript,
    scorecard: (draft.scorecard ?? raw.draft_scorecard ?? raw.scorecard) as LexyScorecard,
    revision: num(raw.revision) ?? num(draft.revision) ?? num(raw.draft_revision) ?? 1,
    valid: raw.valid === true || raw.draft_valid === true,
    issues: { errors: readIssues(issuesRaw.errors), warnings: readIssues(issuesRaw.warnings) },
    small_talk_on: typeof raw.small_talk_on === 'boolean' ? raw.small_talk_on : null,
  };
}

function readList(value: unknown): LexyBotList {
  const raw = obj(value);
  const roleplay = obj(raw.roleplay);
  return {
    bots: arr(raw.bots).map(readSummary).filter((bot) => bot.id !== ''),
    roleplay: { name: str(roleplay.name) ?? 'Mock call role-play', built_in: true },
    small_talk_on: typeof raw.small_talk_on === 'boolean' ? raw.small_talk_on : null,
  };
}

function readJobKind(value: unknown): LexyBotJob['mapping_kind'] {
  return value === 'screening' || value === 'r1_interview' ? value : null;
}
function readJobStatus(value: unknown): LexyBotJob['mapping_status'] {
  if (value === 'live') return 'enabled';
  return value === 'enabled' || value === 'paused' || value === 'drift' ? value : null;
}

function readJob(value: unknown): LexyBotJob {
  const raw = obj(value);
  return {
    external_job_id: str(raw.external_job_id) ?? '',
    job_label: str(raw.job_label) || str(raw.label) || str(raw.title),
    mapping_kind: readJobKind(raw.mapping_kind ?? raw.kind),
    mapping_status: readJobStatus(raw.mapping_status ?? raw.status),
    attached_at: str(raw.attached_at),
  };
}

function readJobOption(value: unknown): LexyJobOption {
  const raw = obj(value);
  const bot = obj(raw.bot);
  return {
    external_job_id: str(raw.external_job_id) ?? '',
    job_label: str(raw.job_label) || str(raw.label) || str(raw.title),
    mapping_kind: readJobKind(raw.mapping_kind ?? raw.kind),
    mapping_status: readJobStatus(raw.mapping_status ?? raw.status),
    bot: str(bot.id) ? { id: str(bot.id) as string, name: str(bot.name) ?? '' } : null,
  };
}

function readHistory(value: unknown): LexyHistory {
  const raw = obj(value);
  return {
    versions: arr(raw.versions).map((entry) => {
      const v = obj(entry);
      return {
        id: str(v.id),
        version: num(v.version) ?? 0,
        created_at: str(v.created_at),
        // `created_by` is a user id: only a display name is ever shown.
        created_by: str(v.created_by_name),
        summary: str(v.summary),
        script: (v.script ?? null) as LexyScript | null,
        scorecard: (v.scorecard ?? null) as LexyScorecard | null,
        spoken: (v.spoken ?? null) as LexyVersion['spoken'],
      };
    }),
    events: arr(raw.events)
      .map((entry) => {
        const e = obj(entry);
        return { at: str(e.at) ?? str(e.created_at), actor: str(e.actor_name), text: str(e.text) ?? str(e.summary) ?? '' };
      })
      .filter((event) => event.text !== ''),
  };
}

function readVerdict(value: unknown): LexyVerdict | null {
  return value === 'advance' || value === 'hold' || value === 'reject' ? value : null;
}

function readAgreement(value: unknown): CalibrationAgreement | null {
  return typeof value === 'string' && (CALIBRATION_AGREEMENTS as readonly string[]).includes(value) ? (value as CalibrationAgreement) : null;
}

function readAgreementCounts(value: unknown): AgreementCounts | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = obj(value);
  return { agree: num(raw.agree) ?? 0, disagree: num(raw.disagree) ?? 0, borderline: num(raw.borderline) ?? 0, withdrawn: num(raw.withdrawn) ?? 0, pending: num(raw.pending) ?? 0 };
}

function readCounts(value: unknown): VerdictCounts {
  const raw = obj(value);
  return { advance: num(raw.advance) ?? 0, hold: num(raw.hold) ?? 0, reject: num(raw.reject) ?? 0, no_verdict: num(raw.no_verdict) ?? 0 };
}

// ---------------------------------------------------------------------------------------------
// The calls
// ---------------------------------------------------------------------------------------------

const BASE = '/api/r1-bots';
const json = (body: unknown): RequestInit => ({ body: JSON.stringify(body) });

/** GET /api/r1-bots[?archived=1] -> `{bots, roleplay:{name, built_in:true}, small_talk_on}`. */
export async function listLexyBots(archived: boolean, signal?: AbortSignal): Promise<LexyBotList> {
  return readList(await apiClient.request<unknown>(`${BASE}${archived ? '?archived=1' : ''}`, { signal }));
}

/** POST /api/r1-bots `{name, bot_type:'structured'}` -> 201 Bot. */
export async function createLexyBot(name: string): Promise<LexyBot> {
  return readBot(await apiClient.request<unknown>(BASE, { method: 'POST', ...json({ name, bot_type: 'structured' }) }));
}

/** GET /api/r1-bots/:id -> Bot with its draft, revision, issues, estimate and latest version. */
export async function getLexyBot(id: string, signal?: AbortSignal): Promise<LexyBot> {
  return readBot(await apiClient.request<unknown>(`${BASE}/${encodeURIComponent(id)}`, { signal }));
}

/** PUT /api/r1-bots/:id/draft `{revision, script, scorecard, settings}` -> `{revision, valid, errors, warnings, estimate_seconds}`; 409 `revision_conflict`. */
export async function saveLexyDraft(id: string, body: DraftSaveBody): Promise<DraftSaveAnswer> {
  const raw = obj(await apiClient.request<unknown>(`${BASE}/${encodeURIComponent(id)}/draft`, { method: 'PUT', ...json(body) }));
  return {
    revision: num(raw.revision) ?? body.revision + 1,
    valid: raw.valid === true,
    errors: readIssues(raw.errors),
    warnings: readIssues(raw.warnings),
    estimate_seconds: num(raw.estimate_seconds),
    scorecard: raw.scorecard && typeof raw.scorecard === 'object' ? (raw.scorecard as LexyScorecard) : null,
  };
}

/** A refusal that carried the publish rules' list (409 `draft_invalid` with `errors` and `warnings`). */
export class LexyRefusal extends ApiError {
  issues: LexyIssues;
  constructor(message: string, statusCode: number, code: string | null, issues: LexyIssues) {
    super(message, statusCode, code);
    this.issues = issues;
  }
}

/**
 * The publish call keeps the refusal's body, which `apiClient.request` drops: the same bearer token,
 * base address and 401 event as `lib/api-client.ts`.
 */
async function requestKeepingBody(path: string, init: RequestInit): Promise<unknown> {
  let token: string | null = null;
  try {
    token = (await supabase.auth.getSession())?.data?.session?.access_token ?? null;
  } catch {
    token = null;
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch(`${apiClient.BASE_URL}${path}`, { ...init, headers });
  } catch {
    throw new ApiError(`Could not reach the server. Is the API running on ${apiClient.BASE_URL}?`, 0);
  }
  if (res.status === 401 && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(AUTH_UNAUTHORIZED_EVENT));
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    const raw = obj(body);
    const nested = obj(raw.error);
    const code = typeof raw.error === 'string' && /^\S+$/.test(raw.error) ? raw.error : str(nested.type);
    const message = typeof raw.error === 'string'
      ? raw.error
      : str(nested.message) ?? (typeof raw.message === 'string' ? raw.message : `${res.status} ${res.statusText}`);
    throw new LexyRefusal(message, res.status, code, { errors: readIssues(raw.errors), warnings: readIssues(raw.warnings) });
  }
  return body;
}

/** The issues a refused publish carried, or null. */
export function issuesFromError(error: unknown): LexyIssues | null {
  return error instanceof LexyRefusal && (error.issues.errors.length > 0 || error.issues.warnings.length > 0) ? error.issues : null;
}

/** POST /api/r1-bots/:id/publish `{revision, go_live}` -> `{version, status}`; 409 `draft_invalid` with `errors`, `structured_off`. */
export async function publishLexyBot(id: string, revision: number, goLive: boolean): Promise<PublishAnswer> {
  const raw = obj(await requestKeepingBody(`${BASE}/${encodeURIComponent(id)}/publish`, { method: 'POST', body: JSON.stringify({ revision, go_live: goLive }) }));
  return {
    version: num(raw.version),
    status: raw.status === undefined ? null : status(raw.status),
    created: typeof raw.created === 'boolean' ? raw.created : null,
  };
}

/** POST /api/r1-bots/:id/discard `{revision}`: the draft goes back to the latest version. */
export async function discardLexyDraft(id: string, revision: number): Promise<void> {
  await apiClient.request<unknown>(`${BASE}/${encodeURIComponent(id)}/discard`, { method: 'POST', ...json({ revision }) });
}

/** POST /api/r1-bots/:id/status `{status:'draft'}` (take offline); 409 `attached_to_jobs`. */
export async function takeLexyBotOffline(id: string): Promise<void> {
  await apiClient.request<unknown>(`${BASE}/${encodeURIComponent(id)}/status`, { method: 'POST', ...json({ status: 'draft' }) });
}

/** POST /api/r1-bots/:id/archive; 409 `attached_to_jobs`. */
export async function archiveLexyBot(id: string): Promise<void> {
  await apiClient.request<unknown>(`${BASE}/${encodeURIComponent(id)}/archive`, { method: 'POST', ...json({}) });
}

/** POST /api/r1-bots/:id/duplicate `{}` -> 201 Bot (the API names it "Copy of X"). */
export async function duplicateLexyBot(id: string): Promise<LexyBot> {
  return readBot(await apiClient.request<unknown>(`${BASE}/${encodeURIComponent(id)}/duplicate`, { method: 'POST', ...json({}) }));
}

/** The text a generator needs: the TA's text itself, never a revision (m5). */
export interface GenerateQuestionBody {
  topic: LexyTopic;
  section_goal: string;
  role_name: string;
  job_description: string;
}

/** POST /api/r1-bots/:id/generate/question -> `{text, from_sha}`; 502 `generation_failed`; 429. */
export async function generateLexyQuestion(id: string, body: GenerateQuestionBody): Promise<{ text: string; from_sha: string }> {
  const raw = obj(await apiClient.request<unknown>(`${BASE}/${encodeURIComponent(id)}/generate/question`, { method: 'POST', ...json(body) }));
  const text = str(raw.text);
  const fromSha = str(raw.from_sha);
  if (text === null || fromSha === null) throw new ApiError('generation_failed', 502, 'generation_failed');
  return { text, from_sha: fromSha };
}

/** POST /api/r1-bots/:id/generate/levels `{topic, section_goal}` -> `{levels}`; 502; 429. */
export async function generateLexyLevels(id: string, body: { topic: LexyTopic; section_goal: string }): Promise<TopicLevels> {
  const raw = obj(await apiClient.request<unknown>(`${BASE}/${encodeURIComponent(id)}/generate/levels`, { method: 'POST', ...json(body) }));
  const levels = obj(raw.levels);
  const keys = ['strong_no', 'no', 'mixed', 'yes', 'strong_yes', 'from_sha'] as const;
  if (keys.some((key) => typeof levels[key] !== 'string')) throw new ApiError('generation_failed', 502, 'generation_failed');
  return levels as unknown as TopicLevels;
}

/** GET /api/r1-bots/:id/jobs -> `{jobs:[{external_job_id, job_label, mapping_kind, mapping_status, attached_at}]}`. */
export async function listLexyBotJobs(id: string, signal?: AbortSignal): Promise<LexyBotJob[]> {
  const raw = obj(await apiClient.request<unknown>(`${BASE}/${encodeURIComponent(id)}/jobs`, { signal }));
  return arr(raw.jobs).map(readJob).filter((job) => job.external_job_id !== '');
}

/** A warning the attach answer carried: attaching never fails on length, it only says so. */
export interface LexyAttachWarning {
  code: string;
  /** `public_slot_too_short`: the bot's estimate and the public booking slot, in minutes, when sent. */
  estimate_minutes: number | null;
  slot_minutes: number | null;
  /** `booked_before_attach`: how many booked interviews keep the 45-minute Google Meet call limit. */
  count: number | null;
}

export interface LexyAttachAnswer {
  tied: number;
  unchanged: boolean;
  warnings: LexyAttachWarning[];
}

/** The attach answer's warnings, from `warnings` (codes or objects) and the top-level numbers. */
function readAttachWarnings(raw: Raw): LexyAttachWarning[] {
  const out: LexyAttachWarning[] = [];
  for (const entry of arr(raw.warnings ?? (raw.warning === undefined ? [] : [raw.warning]))) {
    const w = typeof entry === 'string' ? { code: entry } : obj(entry);
    const code = str(w.code);
    if (!code) continue;
    out.push({
      code,
      estimate_minutes: num(w.estimate_minutes) ?? num(raw.estimate_minutes),
      slot_minutes: num(w.slot_minutes) ?? num(raw.slot_minutes),
      count: num(w.count) ?? num(w.booked_before_attach) ?? (code === 'booked_before_attach' ? num(raw.booked_before_attach) : null),
    });
  }
  const booked = num(raw.booked_before_attach);
  if (booked !== null && booked > 0 && !out.some((w) => w.code === 'booked_before_attach')) {
    out.push({ code: 'booked_before_attach', estimate_minutes: null, slot_minutes: null, count: booked });
  }
  return out;
}

/** The one sentence for an estimate over the 60-minute safety stop (the list row has a short form). */
export const SAFETY_STOP_SENTENCE =
  'The estimated length is over 60 minutes. Lexy closes the interview at 60 minutes, and topics she did not reach are not rated.';

/** The public booking slot warning, with both numbers when the API sent them. */
export function publicSlotSentence(estimateMinutes: number | null, slotMinutes: number | null): string {
  return estimateMinutes !== null && slotMinutes !== null
    ? `The estimated length is longer than the public booking slot: about ${estimateMinutes} minutes, and the slot is ${slotMinutes} minutes. A long interview can run into the next slot.`
    : 'The estimated length is longer than the public booking slot. A long interview can run into the next slot.';
}

/** Interviews booked before the attach keep the 45-minute Meet call limit (said only when it can matter). */
const BOOKED_BEFORE_LIMIT_SECONDS = 30 * 60;

/**
 * One plain line per attach warning; a code this page does not know is left out. The "booked before"
 * line is said only when the bot's estimated length is over 30 minutes (`estimateSeconds`, or the
 * estimate the answer itself carries): a shorter interview never meets the 45-minute Meet call limit.
 */
export function attachWarningLines(warnings: readonly LexyAttachWarning[], estimateSeconds: number | null = null): string[] {
  const long = (estimateSeconds !== null && estimateSeconds > BOOKED_BEFORE_LIMIT_SECONDS)
    || warnings.some((w) => w.code === 'estimate_over_safety_stop' || (w.estimate_minutes !== null && w.estimate_minutes * 60 > BOOKED_BEFORE_LIMIT_SECONDS));
  const lines: string[] = [];
  for (const w of warnings) {
    if (w.code === 'public_slot_too_short') {
      lines.push(publicSlotSentence(w.estimate_minutes, w.slot_minutes));
    } else if (w.code === 'estimate_over_safety_stop') {
      lines.push(SAFETY_STOP_SENTENCE);
    } else if (w.code === 'booked_before_attach' && long && w.count !== null && w.count > 0) {
      lines.push(w.count === 1
        ? '1 interview already booked for this job keeps the 45-minute Meet call limit. A longer interview would be cut off there.'
        : `${w.count} interviews already booked for this job keep the 45-minute Meet call limit. A longer interview would be cut off there.`);
    }
  }
  return lines;
}

/**
 * POST /api/r1-bots/:id/jobs `{external_job_id, replace?}` -> 201 `{tied, unchanged:false, replaced_bot_id, warnings?,
 * booked_before_attach?}` or 200 `{tied:0, unchanged:true}`; 409 `job_has_bot`, `no_live_mapping`, `bot_not_live`,
 * `bot_archived`, `structured_off` (and, from the API before length stopped blocking, `bot_longer_than_public_slot`).
 */
export async function attachLexyBotJob(id: string, externalJobId: string, replace: boolean): Promise<LexyAttachAnswer> {
  const raw = obj(await apiClient.request<unknown>(`${BASE}/${encodeURIComponent(id)}/jobs`, {
    method: 'POST',
    ...json(replace ? { external_job_id: externalJobId, replace: true } : { external_job_id: externalJobId }),
  }));
  return { tied: num(raw.tied) ?? 0, unchanged: raw.unchanged === true, warnings: readAttachWarnings(raw) };
}

/** GET /api/r1-bots/jobs/:externalJobId/booked -> `{booked}`: interviews booked and not started. */
export interface JobBookedCounts {
  /** Booked, not started, for this job. */
  booked: number;
  /** Of those, tied to the bot through the job: what "keep or give the mock call" decides. */
  job_tied: number;
  /** Of those, sent with the bot one by one: they keep it whatever is chosen. */
  send_tied: number;
}

/** GET /api/r1-bots/jobs/:externalJobId/booked -> `{booked, job_tied, send_tied}`. */
export async function countLexyJobBooked(externalJobId: string, signal?: AbortSignal): Promise<JobBookedCounts> {
  const raw = obj(await apiClient.request<unknown>(`${BASE}/jobs/${encodeURIComponent(externalJobId)}/booked`, { signal }));
  const booked = num(raw.booked) ?? 0;
  return { booked, job_tied: num(raw.job_tied) ?? booked, send_tied: num(raw.send_tied) ?? 0 };
}

/** The Remove choice's counts in words: what the choice changes, and what it never touches. */
export function bookedWords(counts: JobBookedCounts | null, failed: boolean): string {
  if (failed) return 'The number of booked interviews could not be read.';
  if (counts === null) return 'Counting booked interviews…';
  const tied = counts.job_tied === 0
    ? 'No interview for this job is booked and waiting to start on this bot.'
    : `${counts.job_tied} ${counts.job_tied === 1 ? 'interview for this job is' : 'interviews for this job are'} booked on this bot and not started yet. This choice decides what they get.`;
  const sent = counts.send_tied > 0
    ? ` ${counts.send_tied} more ${counts.send_tied === 1 ? 'was' : 'were'} sent with this bot directly and ${counts.send_tied === 1 ? 'keeps' : 'keep'} it either way.`
    : '';
  return tied + sent;
}

/** DELETE /api/r1-bots/:id/jobs/:externalJobId?keep_booked=1|0 -> `{kept, untied}`. */
export async function detachLexyBotJob(id: string, externalJobId: string, keepBooked: boolean): Promise<{ kept: number; untied: number }> {
  const raw = obj(await apiClient.request<unknown>(
    `${BASE}/${encodeURIComponent(id)}/jobs/${encodeURIComponent(externalJobId)}?keep_booked=${keepBooked ? 1 : 0}`,
    { method: 'DELETE' },
  ));
  return { kept: num(raw.kept) ?? 0, untied: num(raw.untied) ?? 0 };
}

/** GET /api/r1-bots/job-options -> `{jobs:[{external_job_id, job_label, mapping_kind, mapping_status, bot:{id,name}|null}]}`. */
export async function listLexyJobOptions(signal?: AbortSignal): Promise<LexyJobOption[]> {
  const raw = obj(await apiClient.request<unknown>(`${BASE}/job-options`, { signal }));
  return arr(raw.jobs).map(readJobOption).filter((job) => job.external_job_id !== '');
}

/** GET /api/r1-bots/:id/history -> `{versions:[...], events:[...]}`. */
export async function getLexyBotHistory(id: string, signal?: AbortSignal): Promise<LexyHistory> {
  return readHistory(await apiClient.request<unknown>(`${BASE}/${encodeURIComponent(id)}/history`, { signal }));
}

/** GET /api/r1-bots/:id/calibration?limit=200 -> `{rounds:[...], ta_decision_available}`. */
export async function getLexyCalibration(id: string, signal?: AbortSignal): Promise<CalibrationList> {
  const raw = obj(await apiClient.request<unknown>(`${BASE}/${encodeURIComponent(id)}/calibration?limit=200`, { signal }));
  return {
    rounds: arr(raw.rounds ?? raw.rows).map((entry): CalibrationRound => {
      const r = obj(entry);
      const agreement = str(r.agreement);
      const ta = str(r.ta_decision);
      return {
        round_id: str(r.round_id) ?? '',
        candidate_name: str(r.candidate_name),
        version: num(r.version),
        verdict: r.outcome === 'not_scored' || r.outcome === 'cut_short' ? null : readVerdict(r.verdict),
        cut_short: r.outcome === 'cut_short' || r.cut_short === true || r.outcome === 'too_little_interview',
        overall: num(r.overall),
        ta_decision: ta === 'accepted' || ta === 'rejected' || ta === 'pending' ? (ta as CalibrationRound['ta_decision']) : null,
        agreement: agreement === 'agree' || agreement === 'disagree' || agreement === 'borderline' || agreement === 'withdrawn' || agreement === 'pending'
          ? (agreement as CalibrationRound['agreement'])
          : null,
        scored_at: str(r.scored_at),
      };
    }).filter((round) => round.round_id !== ''),
    ta_decision_available: raw.ta_decision_available === true || raw.ta_decisions === true,
  };
}

/** POST /api/r1-bots/:id/calibration/preview `{scorecard}` -> counts before and after, agreement, changed rows. */
export async function previewLexyCalibration(id: string, scorecard: LexyScorecard): Promise<CalibrationPreview> {
  const raw = obj(await apiClient.request<unknown>(`${BASE}/${encodeURIComponent(id)}/calibration/preview`, { method: 'POST', ...json({ scorecard }) }));
  return {
    before: readCounts(raw.before),
    after: readCounts(raw.after),
    agreement_before: readAgreementCounts(raw.agreement_before ?? obj(raw.agreement).before),
    agreement_after: readAgreementCounts(raw.agreement_after ?? obj(raw.agreement).after),
    changed: arr(raw.changed).map((entry): CalibrationChange => {
      const c = obj(entry);
      const ta = str(c.ta_decision);
      return {
        round_id: str(c.round_id) ?? '',
        candidate_name: str(c.candidate_name),
        ta_decision: ta === 'accepted' || ta === 'rejected' || ta === 'pending' ? (ta as CalibrationChange['ta_decision']) : null,
        before: readVerdict(c.before ?? c.from),
        after: readVerdict(c.after ?? c.to),
        overall_before: num(c.overall_before),
        overall_after: num(c.overall_after),
        agreement_before: readAgreement(c.agreement_before),
        agreement_after: readAgreement(c.agreement_after),
        reasons: arr(c.reasons).map((r) => str(obj(r).text) ?? str(r) ?? '').filter((t) => t !== ''),
      };
    }),
  };
}

// ---------------------------------------------------------------------------------------------
// Cache keys (lib/query conventions: every key starts with the person's prefix)
// ---------------------------------------------------------------------------------------------

/**
 * How long a bot's version history stays fresh in the cache: it changes only on publish, attach, detach
 * and status changes, and each of those marks it stale (so it is not read again on every open).
 */
export const LEXY_HISTORY_STALE_MS = 5 * 60_000;

export const lexyBotKeys = {
  all: (prefix: QueryPrefix): QueryKey => [...prefix, 'lexy-bots'],
  list: (prefix: QueryPrefix, archived: boolean): QueryKey => [...prefix, 'lexy-bots', 'list', archived ? 'archived' : 'current'],
  bot: (prefix: QueryPrefix, id: string): QueryKey => [...prefix, 'lexy-bots', 'bot', id],
  jobs: (prefix: QueryPrefix, id: string): QueryKey => [...prefix, 'lexy-bots', 'bot', id, 'jobs'],
  history: (prefix: QueryPrefix, id: string): QueryKey => [...prefix, 'lexy-bots', 'bot', id, 'history'],
  calibration: (prefix: QueryPrefix, id: string): QueryKey => [...prefix, 'lexy-bots', 'bot', id, 'calibration'],
  jobOptions: (prefix: QueryPrefix): QueryKey => [...prefix, 'lexy-bots', 'job-options'],
};

// ---------------------------------------------------------------------------------------------
// Error words
// ---------------------------------------------------------------------------------------------

const ERROR_COPY: Record<string, string> = {
  not_enabled: 'The interview bot builder is switched off.',
  not_found: 'This bot no longer exists. Go back to the list.',
  forbidden: 'You can read this bot, but only its owner or an admin can change it.',
  revision_conflict: 'This bot was changed somewhere else. Reload to see the latest version.',
  draft_invalid: 'Fix the problems listed at the top before publishing.',
  structured_off: 'Structured interviews are switched off right now, so a bot cannot go live or be attached to a job.',
  attached_to_jobs: 'Remove it from its jobs first.',
  archived: 'This bot is archived.',
  job_has_bot: 'This job already uses another interview bot.',
  no_live_mapping: 'This job has no live mapping in Ashby Live Jobs, so it cannot use an interview bot.',
  bot_not_live: 'Make the bot live before attaching it to a job.',
  bot_longer_than_public_slot: "This bot's estimated length is longer than the public booking slot, so the job was not added.",
  generation_failed: 'Hiku could not write this. Try again, or type it yourself.',
  name_taken: 'Another bot already has this name. Choose a different one.',
  bot_archived: 'This bot is archived, so it cannot be attached to a job.',
  not_attached: 'This job no longer uses this bot. Refresh the list.',
  bot_mismatch: 'This job now uses another bot. Refresh the list.',
  validation_error: 'Part of this change was not accepted. Reload the page and try again.',
  draft_invalid_shape: 'Part of this bot could not be read, so it was not saved. Reload the page and try again.',
  too_many_topics: 'A bot can have at most 30 topics. Delete one to save.',
  requirements_required: 'Say what you are looking for first: at least 10 characters.',
  nothing_to_write_from: 'There is nothing to write from yet. Name the topic or say what you are looking for first.',
  service_unavailable: 'The service is not available right now. Try again in a moment.',
  no_version: 'This bot has never been published, so there is no version to use.',
  access_denied: 'You do not have access to this. Ask an administrator if you need it.',
  duplicate_name: 'Another bot already has this name. Choose a different one.',
};

/** A failed call in words. A known code gets its sentence; anything else goes through `plainErrorText`. */
export function lexyBotErrorCopy(error: unknown, lead?: string): string {
  if (!(error instanceof ApiError)) return lead ?? 'Something went wrong. Try again.';
  const code = error.code ?? error.message;
  if (code && ERROR_COPY[code]) return ERROR_COPY[code];
  if (error.status === 429) return 'Too many requests in a short time. Wait a moment and try again.';
  const text = plainErrorText(error.message);
  return lead ? `${lead} ${text}` : text;
}

/** True for the 409 that means someone else saved this bot meanwhile. */
export function isRevisionConflict(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 && (error.code ?? error.message) === 'revision_conflict';
}

/** The refusal's code, or null. */
export function lexyErrorCode(error: unknown): string | null {
  return error instanceof ApiError ? (error.code ?? error.message ?? null) : null;
}
