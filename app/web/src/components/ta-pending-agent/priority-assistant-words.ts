/**
 * The Priority assistant's words and timings (M059), apart from the component so the page and the tests share them.
 */
import type { TaPendingAccentMode, TaPendingAgentRun, TaPendingBand, TaPendingRunStatus } from '../../lib/ta-pending-agent-types';

export const POLL_MS = 2_000;
export const REQUEST_MIN = 3;
export const REQUEST_MAX = 1000;
/** The counter shows from here. */
export const COUNTER_FROM = 900;
export const KEEP_EXCHANGES = 5;

export const ASSISTANT_INTRO =
  'I sort your TA-pending candidates into High, Medium and Low for what you ask, and save them as three buckets on your account. I read the call transcript first and may disagree with the AI recommendation. You can also name a job or dates.';

export const ASSISTANT_EXAMPLES: readonly string[] = [
  'Sales Program Advisor US, added this week: real B2C sales first',
  'Handled the price objection well',
  'Who asked good questions about the role',
];

/** Offered only when the server listens to the call for accent (`accent: 'audio'`): it contains the word "accent". */
export const ASSISTANT_ACCENT_EXAMPLE = 'Clear, neutral accent first (listens to the call)';

/** The examples for the server's accent mode: the accent one only when it will be heard. */
export function assistantExamples(accent: TaPendingAccentMode | null | undefined): readonly string[] {
  return accent === 'audio' ? [...ASSISTANT_EXAMPLES, ASSISTANT_ACCENT_EXAMPLE] : ASSISTANT_EXAMPLES;
}

export const ACTIVE: ReadonlySet<TaPendingRunStatus> = new Set(['reading', 'sorting', 'saving']);
export const BANDS: readonly TaPendingBand[] = ['high', 'medium', 'low'];
export const BAND_WORDS: Readonly<Record<TaPendingBand, string>> = { high: 'High', medium: 'Medium', low: 'Low' };

const RUN_ERROR_WORDS: Readonly<Record<string, string>> = {
  interrupted: 'Stopped before finishing. Nothing was saved. Please ask again.',
  // The run is no longer on the server (kept 30 minutes, or the server restarted): it may have finished and saved.
  gone: 'This sort is no longer shown here. If it had finished, its buckets are saved: check your buckets. Otherwise please ask again.',
  model_unavailable: 'The assistant could not reach its model just now. Nothing was saved. Try again in a few minutes.',
  bucket_limit: 'You have reached the bucket limit. Archive a bucket, then ask again.',
  deadline: 'This took longer than 8 minutes, so it stopped. Nothing was saved. Try a narrower request.',
  internal: 'Something went wrong on our side. Nothing was saved. Please ask again.',
};

const START_ERROR_WORDS: Readonly<Record<string, string>> = {
  nothing_pending: 'No candidates are waiting for a TA decision right now.',
  busy: 'Two sorts are already running. Try again in a minute.',
  service_unavailable: 'The assistant is not available just now. Try again in a few minutes.',
  invalid_request: 'Write a request of 3 to 1,000 characters.',
};

export function runErrorWords(code: unknown): string {
  return typeof code === 'string' && Object.hasOwn(RUN_ERROR_WORDS, code) ? RUN_ERROR_WORDS[code] : RUN_ERROR_WORDS.internal;
}

export function startErrorWords(error: unknown): string {
  const { status, code, message } = (error ?? {}) as { status?: unknown; code?: unknown; message?: unknown };
  if (status === 0) return 'Could not reach HIKU. Check your connection and try again.';
  if (status === 429) return 'Too many requests. Wait a moment and try again.';
  for (const key of [code, message]) {
    if (typeof key === 'string' && Object.hasOwn(START_ERROR_WORDS, key)) return START_ERROR_WORDS[key];
  }
  return 'The request was not sent. Try again.';
}

/** "Looked at: TA pending · Job: Sales Program Advisor US", or null before the request is understood. */
export function filtersLine(run: TaPendingAgentRun | null): string | null {
  const filters = run?.filters_applied;
  if (!Array.isArray(filters)) return null;
  const named = filters.filter((f) => f && typeof f.label === 'string' && typeof f.value === 'string');
  if (named.length === 0) return 'Looked at: all TA pending';
  return `Looked at: ${['TA pending', ...named.map((f) => `${f.label}: ${f.value}`)].join(' \u00b7 ')}`;
}

export function progressWords(run: TaPendingAgentRun | null): string {
  if (!run) return 'Starting';
  if (run.status === 'saving') return 'Saving the three buckets';
  const verb = run.status === 'sorting' ? 'Sorting' : 'Reading';
  return run.total > 0 ? `${verb} ${Math.min(run.done, run.total)} of ${run.total} candidates` : `${verb} the request`;
}
