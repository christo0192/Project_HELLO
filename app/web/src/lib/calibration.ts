/**
 * lib/calibration.ts — the Calibration page's data (API 0206): our bot's verdict next to the TA's
 * decision per candidate, with the TA's reasons (archive reason, stage reached, feedback cards, notes).
 *
 * Reads, each through `apiClient` (the signed-in bearer):
 *   GET /api/calibration/rows                   a page of the list (no TA free text)
 *   GET /api/calibration/facets                 counts by agreement x bot x TA (the strip)
 *   GET /api/calibration/applications/:linkId   one application (AUDITED: read once per open)
 *   GET /api/candidates/:id/ta-feedback         the candidate page's section (AUDITED)
 *
 * All of it exists only when GET /api/me says `calibration: true` (the API sends it while
 * CALIBRATION_PAGE=on, to a staff interviewer or admin). The candidate page's section is for both roles
 * ({@link calibrationEnabledFor}); the page itself is for admins only ({@link calibrationPageFor}, owner
 * 2026-12-22).
 *
 * TA text (answers, notes) is staff free text about a candidate: rendered as React text nodes only,
 * never as HTML or markdown, never logged.
 */
import { apiClient } from './api-client';
import { RECOMMENDATION_LABELS } from './recommendation-labels';
import { hasFullAccess } from './roles';
import type { MeResponse } from '../types';

/** The page's heading, here so the panel an interviewer gets says the same without loading the page. */
export const CALIBRATION_TITLE = 'Calibration';
export const CALIBRATION_DESCRIPTION = 'Our bot’s verdict next to the TA’s decision, with the TA’s reasons from Ashby.';

export const AGREEMENTS = ['disagree', 'agree', 'borderline', 'withdrawn', 'pending'] as const;
export type Agreement = (typeof AGREEMENTS)[number];
export type BotVerdict = 'advance' | 'hold' | 'reject';
export type TaDecision = 'accepted' | 'rejected' | 'pending';
export const BOT_VERDICTS: readonly BotVerdict[] = ['advance', 'hold', 'reject'];
export const TA_DECISIONS: readonly TaDecision[] = ['accepted', 'rejected', 'pending'];

/** Words for the agreement, always shown with its colour (never colour alone). */
export const AGREEMENT_LABELS: Readonly<Record<Agreement, string>> = {
  agree: 'Agree',
  disagree: 'Disagree',
  borderline: 'Borderline',
  withdrawn: 'Withdrawn',
  pending: 'TA pending',
};

export const TA_LABELS: Readonly<Record<TaDecision, string>> = {
  accepted: 'TA accepted',
  rejected: 'TA rejected',
  pending: 'TA pending',
};

export function botLabel(bot: BotVerdict): string {
  return RECOMMENDATION_LABELS[bot];
}

/** The candidate page's TA feedback section: only when /api/me says so, for staff interviewers and admins. */
export function calibrationEnabledFor(me: MeResponse | null | undefined): boolean {
  if (!me || me.calibration !== true) return false;
  if (me.principal === 'shared_viewer') return false;
  return hasFullAccess(me.role);
}

/** The Calibration page and its nav item: where the section is on, for admins only. */
export function calibrationPageFor(me: MeResponse | null | undefined): boolean {
  return calibrationEnabledFor(me) && me?.role === 'admin';
}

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
  bot: BotVerdict;
  ta: TaDecision;
  agreement: Agreement;
  archive_reason_type: 'rejected_by_org' | 'rejected_by_candidate' | 'other' | null;
  archive_reason_text: string | null;
  ashby_status: 'Active' | 'Hired' | 'Archived' | 'Lead' | null;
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
  title: string | null;
  type: string | null;
  label?: string;
  labels?: string[];
  score?: number;
  text?: string;
  bool?: boolean;
  number?: number;
  truncated?: true;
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

export interface CalibrationDetail {
  candidate_id: string;
  link_id: string;
  candidate_name: string | null;
  job_mapping_id: string | null;
  job_name: string | null;
  bot: BotVerdict;
  ta: TaDecision;
  agreement: Agreement;
  archive_reason_type: CalibrationRow['archive_reason_type'];
  archive_reason_text: string | null;
  ashby_status: CalibrationRow['ashby_status'];
  archived_at: string | null;
  stage_reached: CalibrationStage | null;
  furthest_milestone: string | null;
  read: CalibrationReadState;
  stages: Array<{ title: string | null; milestone: string | null; entered_at: string | null; left_at: string | null }>;
  cards: CalibrationCard[];
  bot_cards: Array<{ kind: 'bot_christy' | 'bot_r1'; submitted_at: string | null }>;
  notes: CalibrationNote[];
}

export interface CalibrationRowsPage {
  total: number;
  page: number;
  page_size: number;
  rows: CalibrationRow[];
}

export interface CalibrationFacets {
  total: number;
  by: Array<{ agreement: Agreement; bot: BotVerdict; ta: TaDecision; count: number }>;
}

export interface CalibrationFilters {
  job: string | null;
  agreement: Agreement | null;
  bot: BotVerdict[];
  ta: TaDecision[];
  page: number;
}

export const CALIBRATION_PAGE_SIZE = 50;

/** The list query string, in a fixed order (the address and the request agree). */
export function calibrationRowsPath(f: CalibrationFilters): string {
  const q = new URLSearchParams();
  if (f.job) q.set('job', f.job);
  if (f.agreement) q.set('agreement', f.agreement);
  if (f.bot.length > 0) q.set('bot', f.bot.join(','));
  if (f.ta.length > 0) q.set('ta', f.ta.join(','));
  if (f.page > 1) q.set('page', String(f.page));
  q.set('page_size', String(CALIBRATION_PAGE_SIZE));
  return `/api/calibration/rows?${q.toString()}`;
}

/** The filters from the page's address; anything unknown is left out (never sent). */
export function filtersFromParams(params: URLSearchParams): CalibrationFilters {
  const job = params.get('job');
  const agreement = params.get('agreement');
  const list = <T extends string>(raw: string | null, allowed: readonly T[]): T[] => {
    const parts = (raw ?? '').split(',').filter((p): p is T => (allowed as readonly string[]).includes(p));
    return [...new Set(parts)];
  };
  const page = Number(params.get('page'));
  return {
    job: job && /^[0-9a-f-]{36}$/i.test(job) ? job : null,
    agreement: (AGREEMENTS as readonly string[]).includes(agreement ?? '') ? (agreement as Agreement) : null,
    bot: list(params.get('bot'), BOT_VERDICTS),
    ta: list(params.get('ta'), TA_DECISIONS),
    page: Number.isInteger(page) && page > 1 && page <= 10_000 ? page : 1,
  };
}

export async function fetchCalibrationRows(f: CalibrationFilters, signal?: AbortSignal): Promise<CalibrationRowsPage> {
  const body = await apiClient.request<CalibrationRowsPage & { ok: true }>(calibrationRowsPath(f), { signal });
  return { total: body.total, page: body.page, page_size: body.page_size, rows: Array.isArray(body.rows) ? body.rows : [] };
}

export async function fetchCalibrationFacets(job: string | null, signal?: AbortSignal): Promise<CalibrationFacets> {
  const path = job ? `/api/calibration/facets?${new URLSearchParams({ job }).toString()}` : '/api/calibration/facets';
  const body = await apiClient.request<CalibrationFacets & { ok: true }>(path, { signal });
  return { total: body.total, by: Array.isArray(body.by) ? body.by : [] };
}

export async function fetchCalibrationApplication(linkId: string, signal?: AbortSignal): Promise<CalibrationDetail> {
  const body = await apiClient.request<{ ok: true; application: CalibrationDetail }>(
    `/api/calibration/applications/${encodeURIComponent(linkId)}`, { signal });
  return body.application;
}

export async function fetchCandidateTaFeedback(candidateId: string, signal?: AbortSignal): Promise<CalibrationDetail[]> {
  const body = await apiClient.request<{ ok: true; items: CalibrationDetail[] }>(
    `/api/candidates/${encodeURIComponent(candidateId)}/ta-feedback`, { signal });
  return Array.isArray(body.items) ? body.items : [];
}

/** The job picker: the same mapped Ashby jobs the Candidates page filters by (an unaudited read). */
export async function fetchCalibrationJobs(signal?: AbortSignal): Promise<Array<{ id: string; name: string | null }>> {
  const body = await apiClient.request<{ jobs?: Array<{ id: string; name: string | null }> }>('/api/candidates/ashby-jobs', { signal });
  return Array.isArray(body.jobs) ? body.jobs.map((j) => ({ id: j.id, name: j.name })) : [];
}

/** The strip's counts by agreement. */
export function agreementCounts(f: CalibrationFacets): Record<Agreement, number> {
  const out: Record<Agreement, number> = { agree: 0, disagree: 0, borderline: 0, withdrawn: 0, pending: 0 };
  for (const b of f.by) out[b.agreement] += b.count;
  return out;
}

/** Words for how the worker last read the application: "not readable" is never shown as "none". */
export function readNote(read: CalibrationReadState): string | null {
  if (read.error_code === 'missing_endpoint_permission') return 'Ashby did not let HIKU read this application’s feedback or notes.';
  if (read.error_code && read.error_code !== 'not_covered') return 'The last read from Ashby did not complete; what is shown may be older.';
  if (read.last_read_at === null) return 'Not read from Ashby yet.';
  if (!read.feedback_complete || !read.notes_complete) return 'Part of the last read from Ashby did not complete; what is shown may be older.';
  return null;
}
