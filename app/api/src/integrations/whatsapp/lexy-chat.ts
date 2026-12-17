/**
 * Lexy's conversational WhatsApp replies (M052 design 4.2 to 4.8). Interface first; body follows.
 */
import type { DeepseekRunner } from '../../lib/deepseek.js';

export type LexyInviteStatus = 'not_booked' | 'booked' | 'interviewed';

/** Closed list, the same codes as `whatsapp_open_questions.topic`. */
export const LEXY_TOPICS = Object.freeze([
  'salary',
  'location',
  'work_hours',
  'job_details',
  'company',
  'interview',
  'booking',
  'process',
  'other',
] as const);
export type LexyTopic = (typeof LEXY_TOPICS)[number];

export interface LexyApprovedAnswer {
  question: string;
  answer: string;
}

export interface LexyChatMessage {
  from: 'lexy' | 'candidate';
  text: string;
}

export interface LexyChatInput {
  /** Invite snapshot title, and roles.jd when the mapping has a role (else ''). */
  job: { title: string; description: string };
  inviteStatus: LexyInviteStatus;
  /** Active approved answers for this bot and job plus the all-jobs ones, newest first. */
  approvedAnswers: readonly LexyApprovedAnswer[];
  /** The thread, oldest first. The last message must be the candidate's. */
  chat: readonly LexyChatMessage[];
}

export type LexyChatResult =
  /** Send `text` (checked). */
  | { kind: 'reply'; text: string }
  /** Send `text` when not null (checked), then the code-written link message (`lexy_link`). */
  | { kind: 'send_link'; text: string | null }
  /**
   * Send REPLY_NO_DETAIL (`lexy_no_detail`) and record an open question with `topic`. `code` is set
   * when the reply filter refused the model's words (`filter_*`).
   */
  | { kind: 'unknown'; topic: LexyTopic; code?: string }
  /** Send the confirmation buttons (`lexy_confirm_no` / `lexy_confirm_stop`); only a tap acts (W9, F2). */
  | { kind: 'confirm'; action: 'no' | 'stop' }
  /** Any failure, code `^[a-z0-9_]{1,48}$`. Send LEXY_REPLY_FALLBACK (`lexy_fallback`). */
  | { kind: 'fallback'; code: string };

export interface LexyChatDeps {
  runner?: Pick<DeepseekRunner, 'runDeepseek'>;
  model?: string;
  timeoutMs?: number;
}

/** Ask the model for Lexy's next message. Never throws, never writes, never changes state. */
export async function proposeLexyReply(_input: LexyChatInput, _deps: LexyChatDeps = {}): Promise<LexyChatResult> {
  return { kind: 'fallback', code: 'not_built' };
}
