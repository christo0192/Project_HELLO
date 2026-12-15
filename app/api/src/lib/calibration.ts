/**
 * The Calibration page's data (0206): our bot's verdict next to the TA's decision per candidate, with
 * the TA's reasons (archive reason, stage reached, feedback cards, notes). Owner request 2026-12-15:
 * "if the bot says select and the ta says reject we are gonna use the feedback on why".
 *
 * SWITCHES, read per request (a flip needs no restart):
 *   CALIBRATION_PAGE      `on` shows the page and answers its routes; anything else (default) and every
 *                         route answers 404 `calibration_disabled`.
 *   The SOURCE (CHALLENGE M10): the page reads the Candidates list facts (0188) and their TA decision
 *   (0198). It answers only while CANDIDATE_LIST_MODE is `shadow` or `server` (the refresher keeps the
 *   facts fresh), CANDIDATE_TA_DECISION is on, and no row in scope with a recommendation is of another
 *   facts version than this API writes; otherwise 503 `calibration_source_unavailable`, never an
 *   outdated table.
 *
 * Every answer is shaped field by field here (closed enums, bounded strings), so nothing the SQL did not
 * mean to send can reach the page. TA text is staff-written free text about a candidate: staff only,
 * never logged, rendered by the web as plain text.
 */
import { factsVersion, parseCandidateListMode } from './candidate-facts/config.js';
import { isTaDecisionEnabled } from './candidate-ta-decision.js';

export const CALIBRATION_AGREEMENTS = ['agree', 'disagree', 'borderline', 'withdrawn', 'pending'] as const;
export type CalibrationAgreement = (typeof CALIBRATION_AGREEMENTS)[number];
export const CALIBRATION_BOT = ['advance', 'hold', 'reject'] as const;
export type CalibrationBot = (typeof CALIBRATION_BOT)[number];
export const CALIBRATION_TA = ['accepted', 'rejected', 'pending'] as const;
export type CalibrationTa = (typeof CALIBRATION_TA)[number];
export const CALIBRATION_MAX_PAGE_SIZE = 100;
export const CALIBRATION_DEFAULT_PAGE_SIZE = 50;

const ARCHIVE_TYPES = ['rejected_by_org', 'rejected_by_candidate', 'other'] as const;
const ASHBY_STATUSES = ['Active', 'Hired', 'Archived', 'Lead'] as const;
const MILESTONES = ['christy', 'r1', 'r2', 'r3', 'r4', 'r5', 'reference', 'offer', 'hired', 'archived', 'other'] as const;
const CODE_RE = /^[a-z0-9_.:-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** CALIBRATION_PAGE: `on` (trimmed, any case) shows the page; anything else hides it. */
export function calibrationPageEnabled(raw: unknown = process.env.CALIBRATION_PAGE): boolean {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'on';
}

/** Whether the list facts can answer (mode and TA switch), and the facts version the rows must carry. */
export function calibrationSource(): { ok: boolean; factsVersion: number } {
  const mode = parseCandidateListMode(process.env.CANDIDATE_LIST_MODE);
  return { ok: (mode === 'shadow' || mode === 'server') && isTaDecisionEnabled(), factsVersion: factsVersion() };
}

// ── Shapes ──────────────────────────────────────────────────────────────────

export interface CalibrationStage {
  title: string | null;
  milestone: string | null;
  entered_at: string | null;
}

export interface CalibrationReadState {
  last_read_at: string | null;
  feedback_complete: boolean;
  notes_complete: boolean;
  error_code: string | null;
}

export interface CalibrationRow {
  candidate_id: string;
  link_id: string;
  candidate_name: string | null;
  job_mapping_id: string | null;
  job_name: string | null;
  bot: CalibrationBot;
  ta: CalibrationTa;
  agreement: CalibrationAgreement;
  archive_reason_type: (typeof ARCHIVE_TYPES)[number] | null;
  archive_reason_text: string | null;
  ashby_status: (typeof ASHBY_STATUSES)[number] | null;
  archived_at: string | null;
  stage_reached: CalibrationStage | null;
  furthest_milestone: string | null;
  ta_cards: number;
  newest_card: { overall_label: string | null; submitted_at: string | null; stage_title: string | null } | null;
  ta_notes: number;
  last_ta_activity: string | null;
  read: CalibrationReadState;
}

export interface CalibrationAnswer {
  label?: string;
  labels?: string[];
  score?: number;
  text?: string;
  bool?: boolean;
  number?: number;
  truncated?: true;
  title: string | null;
  type: string | null;
}

export interface CalibrationCard {
  form_title: string | null;
  author_name: string | null;
  submitted_at: string | null;
  overall_label: string | null;
  stage_title: string | null;
  answers: CalibrationAnswer[];
  truncated: boolean;
}

export interface CalibrationNote {
  noted_at: string | null;
  author_kind: 'ta' | 'system';
  author_name: string | null;
  is_private: boolean;
  text: string | null;
  truncated: boolean;
}

export interface CalibrationDetail extends Omit<CalibrationRow, 'ta_cards' | 'newest_card' | 'ta_notes' | 'last_ta_activity'> {
  stages: Array<{ title: string | null; milestone: string | null; entered_at: string | null; left_at: string | null }>;
  cards: CalibrationCard[];
  bot_cards: Array<{ kind: 'bot_christy' | 'bot_r1'; submitted_at: string | null }>;
  notes: CalibrationNote[];
}

export interface CalibrationFacets {
  total: number;
  by: Array<{ agreement: CalibrationAgreement; bot: CalibrationBot; ta: CalibrationTa; count: number }>;
}

function asRecord(raw: unknown): Record<string, unknown> | null {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

function oneOf<T extends string>(raw: unknown, allowed: readonly T[]): T | null {
  return typeof raw === 'string' && (allowed as readonly string[]).includes(raw) ? (raw as T) : null;
}

function str(raw: unknown, max: number): string | null {
  return typeof raw === 'string' && raw.length > 0 ? raw.slice(0, max) : null;
}

function iso(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 64) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function uuid(raw: unknown): string | null {
  return typeof raw === 'string' && UUID_RE.test(raw) ? raw.toLowerCase() : null;
}

function nonNegative(raw: unknown): number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : 0;
}

function stage(raw: unknown): CalibrationStage | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  return { title: str(rec.title, 200), milestone: oneOf(rec.milestone, MILESTONES), entered_at: iso(rec.entered_at) };
}

function readState(raw: unknown): CalibrationReadState {
  const rec = asRecord(raw) ?? {};
  return {
    last_read_at: iso(rec.last_read_at),
    feedback_complete: rec.feedback_complete === true,
    notes_complete: rec.notes_complete === true,
    error_code: typeof rec.error_code === 'string' && CODE_RE.test(rec.error_code) ? rec.error_code : null,
  };
}

/** The common head of a list row and a detail, or null when its keys are not what 0206 sends. */
function head(rec: Record<string, unknown>) {
  const candidateId = uuid(rec.candidate_id);
  const linkId = uuid(rec.link_id);
  const bot = oneOf(rec.bot, CALIBRATION_BOT);
  const ta = oneOf(rec.ta, CALIBRATION_TA);
  const agreement = oneOf(rec.agreement, CALIBRATION_AGREEMENTS);
  if (!candidateId || !linkId || !bot || !ta || !agreement) return null;
  const reached = asRecord(rec.stage_reached);
  return {
    candidate_id: candidateId,
    link_id: linkId,
    candidate_name: str(rec.candidate_name, 200),
    job_mapping_id: uuid(rec.job_mapping_id),
    job_name: str(rec.job_name, 200),
    bot,
    ta,
    agreement,
    archive_reason_type: oneOf(rec.archive_reason_type, ARCHIVE_TYPES),
    archive_reason_text: str(rec.archive_reason_text, 200),
    ashby_status: oneOf(rec.ashby_status, ASHBY_STATUSES),
    archived_at: iso(rec.archived_at),
    stage_reached: stage(reached?.stage),
    furthest_milestone: oneOf(reached?.furthest_milestone, MILESTONES),
    read: readState(rec.read),
  };
}

export function shapeCalibrationRow(raw: unknown): CalibrationRow | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const h = head(rec);
  if (!h) return null;
  const card = asRecord(rec.newest_card);
  return {
    ...h,
    ta_cards: nonNegative(rec.ta_cards),
    newest_card: card
      ? { overall_label: str(card.overall_label, 120), submitted_at: iso(card.submitted_at), stage_title: str(card.stage_title, 200) }
      : null,
    ta_notes: nonNegative(rec.ta_notes),
    last_ta_activity: iso(rec.last_ta_activity),
  };
}

function shapeAnswer(raw: unknown): CalibrationAnswer | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const out: CalibrationAnswer = { title: str(rec.title, 200), type: str(rec.type, 64) };
  const label = str(rec.label, 120);
  if (label !== null) out.label = label;
  if (Array.isArray(rec.labels)) {
    const labels = rec.labels.map((l) => str(l, 120)).filter((l): l is string => l !== null).slice(0, 20);
    if (labels.length > 0) out.labels = labels;
  }
  if (typeof rec.score === 'number' && Number.isFinite(rec.score)) out.score = rec.score;
  const text = str(rec.text, 8_000);
  if (text !== null) out.text = text;
  if (typeof rec.bool === 'boolean') out.bool = rec.bool;
  if (typeof rec.number === 'number' && Number.isFinite(rec.number)) out.number = rec.number;
  if (rec.truncated === true) out.truncated = true;
  return out;
}

function list<T>(raw: unknown, shape: (v: unknown) => T | null, max: number): T[] {
  return (Array.isArray(raw) ? raw : []).map(shape).filter((v): v is T => v !== null).slice(0, max);
}

export function shapeCalibrationDetail(raw: unknown): CalibrationDetail | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const h = head(rec);
  if (!h) return null;
  return {
    ...h,
    stages: list(rec.stages, (s) => {
      const r = asRecord(s);
      return r ? { title: str(r.title, 200), milestone: oneOf(r.milestone, MILESTONES), entered_at: iso(r.entered_at), left_at: iso(r.left_at) } : null;
    }, 200),
    cards: list(rec.cards, (c) => {
      const r = asRecord(c);
      return r ? {
        form_title: str(r.form_title, 120),
        author_name: str(r.author_name, 120),
        submitted_at: iso(r.submitted_at),
        overall_label: str(r.overall_label, 120),
        stage_title: str(r.stage_title, 200),
        answers: list(r.answers, shapeAnswer, 200),
        truncated: r.truncated === true,
      } : null;
    }, 500),
    bot_cards: list(rec.bot_cards, (c) => {
      const r = asRecord(c);
      const kind = oneOf(r?.kind, ['bot_christy', 'bot_r1'] as const);
      return r && kind ? { kind, submitted_at: iso(r.submitted_at) } : null;
    }, 100),
    notes: list(rec.notes, (n) => {
      const r = asRecord(n);
      const kind = oneOf(r?.author_kind, ['ta', 'system'] as const);
      return r && kind ? {
        noted_at: iso(r.noted_at),
        author_kind: kind,
        author_name: str(r.author_name, 120),
        is_private: r.is_private === true,
        text: str(r.text, 20_000),
        truncated: r.truncated === true,
      } : null;
    }, 1_000),
  };
}

export function shapeCalibrationFacets(raw: unknown): CalibrationFacets {
  const rec = asRecord(raw) ?? {};
  return {
    total: nonNegative(rec.total),
    by: list(rec.by, (b) => {
      const r = asRecord(b);
      const agreement = oneOf(r?.agreement, CALIBRATION_AGREEMENTS);
      const bot = oneOf(r?.bot, CALIBRATION_BOT);
      const ta = oneOf(r?.ta, CALIBRATION_TA);
      return r && agreement && bot && ta ? { agreement, bot, ta, count: nonNegative(r.count) } : null;
    }, 100),
  };
}

// ── The store ───────────────────────────────────────────────────────────────

export interface CalibrationRowsInput {
  ownerId: string | null;
  factsVersion: number;
  jobMappingId: string | null;
  agreement: CalibrationAgreement | null;
  bot: CalibrationBot[];
  ta: CalibrationTa[];
  limit: number;
  offset: number;
}

/** What the 0206 functions answer; `staleRows` > 0 means the source is not ready (M10). */
export interface CalibrationStore {
  rows(input: CalibrationRowsInput): Promise<{ total: number; staleRows: number; rows: CalibrationRow[] }>;
  facets(input: { ownerId: string | null; factsVersion: number; jobMappingId: string | null }): Promise<CalibrationFacets & { staleRows: number }>;
  detail(input: { linkId: string; ownerId: string | null; factsVersion: number }): Promise<CalibrationDetail | null>;
  candidate(input: { candidateId: string; ownerId: string | null; factsVersion: number }): Promise<{ staleRows: number; items: CalibrationDetail[] }>;
}

export interface CalibrationRpcClient {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}

export function createSupabaseCalibrationStore(client: CalibrationRpcClient): CalibrationStore {
  async function call(fn: string, args: Record<string, unknown>): Promise<unknown> {
    const { data, error } = await client.rpc(fn, args);
    if (error) throw new Error('calibration_read_error');
    return data;
  }
  return {
    async rows(input) {
      const data = asRecord(await call('calibration_rows', {
        p_owner_id: input.ownerId,
        p_facts_version: input.factsVersion,
        p_job_mapping_id: input.jobMappingId,
        p_agreement: input.agreement,
        p_bot: input.bot,
        p_ta: input.ta,
        p_limit: input.limit,
        p_offset: input.offset,
      })) ?? {};
      return { total: nonNegative(data.total), staleRows: nonNegative(data.stale_rows), rows: list(data.rows, shapeCalibrationRow, CALIBRATION_MAX_PAGE_SIZE) };
    },
    async facets(input) {
      const data = asRecord(await call('calibration_facets', {
        p_owner_id: input.ownerId, p_facts_version: input.factsVersion, p_job_mapping_id: input.jobMappingId,
      })) ?? {};
      return { ...shapeCalibrationFacets(data), staleRows: nonNegative(data.stale_rows) };
    },
    async detail(input) {
      const data = await call('calibration_detail', {
        p_link_id: input.linkId, p_owner_id: input.ownerId, p_facts_version: input.factsVersion,
      });
      return data === null || data === undefined ? null : shapeCalibrationDetail(data);
    },
    async candidate(input) {
      const data = asRecord(await call('calibration_candidate', {
        p_candidate_id: input.candidateId, p_owner_id: input.ownerId, p_facts_version: input.factsVersion,
      })) ?? {};
      return { staleRows: nonNegative(data.stale_rows), items: list(data.items, shapeCalibrationDetail, 20) };
    },
  };
}
