/**
 * The TA-pending priority assistant (M059): the API's shapes, exactly as `/api/ta-pending-agent` answers.
 * The request, the title, the names and the reasons are text from the model or the user: shown as plain
 * text nodes, never as HTML.
 */

export type TaPendingBand = 'high' | 'medium' | 'low';
export type TaPendingRunStatus = 'reading' | 'sorting' | 'saving' | 'done' | 'failed';
export type TaPendingRunError = 'interrupted' | 'model_unavailable' | 'bucket_limit' | 'deadline' | 'internal';

/**
 * How the server handles a request about accent / MTI (TA_PENDING_AGENT_ACCENT_LENS): `audio` listens to the call
 * recording (stored results of a voice model), `transcript` reads it from the transcript, `off` does not judge it.
 */
export type TaPendingAccentMode = 'audio' | 'transcript' | 'off';

/** `GET /api/ta-pending-agent` (200). A 404 means the switch is off; a 403 a person without a staff role. */
export interface TaPendingAgentStatus {
  enabled: boolean;
  pending: number;
  running_run_id: string | null;
  accent: TaPendingAccentMode;
}

/** `POST /api/ta-pending-agent/runs` (202). */
export interface TaPendingAgentRunCreated {
  run_id: string;
}

export interface TaPendingAgentBucket {
  band: TaPendingBand;
  /** Null when the band has nobody (no bucket was made). */
  bucket_id: string | null;
  name: string;
  count: number;
}

export interface TaPendingAgentRow {
  candidate_id: string;
  name: string;
  band: TaPendingBand;
  /** At most 200 characters, plain text. */
  reason: string;
  ai_recommendation: 'select' | 'borderline' | 'reject' | null;
  overrode_ai: boolean;
}

export interface TaPendingAgentResult {
  buckets: TaPendingAgentBucket[];
  /** `no_accent_result`: an accent-only request in audio mode left these out (no listening result yet). */
  left_out: { no_transcript: number; model_failed: number; over_cap: number; no_accent_result?: number };
  overrode_ai: number;
  rows: TaPendingAgentRow[];
  /** Set when nothing was bucketed (for example a request that is not about sorting): said instead of the bands. */
  note: string | null;
}

/** One Candidates filter the assistant read from the request, in plain words ("Job", "Sales Program Advisor US"). */
export interface TaPendingAgentFilter {
  label: string;
  value: string;
}

/** `GET /api/ta-pending-agent/runs/:id` (200, only for the person who started it). */
export interface TaPendingAgentRun {
  run_id: string;
  status: TaPendingRunStatus;
  request: string;
  title: string | null;
  accent_lens: boolean;
  accent_note: string | null;
  /**
   * The Candidates filters taken from the request (TA pending is always applied and never listed). Present from
   * the moment the request is understood; an empty array means all TA-pending candidates.
   */
  filters_applied?: TaPendingAgentFilter[];
  total: number;
  done: number;
  result: TaPendingAgentResult | null;
  /** Only when `status` is `failed`. */
  error?: TaPendingRunError;
}
