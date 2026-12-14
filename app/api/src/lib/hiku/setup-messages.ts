/**
 * Ask Hiku: the fixed sentences of slice S6 (setup tools, JD upload, progress). Never model text.
 *
 * Kept apart from messages.ts so the engine's message file is unchanged by this slice. Every line
 * here is NEW (the design has no text for it) unless marked; plain, short and joke-free (the
 * no-joke zones of design 5.1 cover errors, refusals and anything about a live agent). Each is
 * listed in the slice report for the owner's approval.
 */

export const HIKU_SETUP_TEXT = Object.freeze({
  // NEW (coordinator's wording, S6 brief): agents.update / scorecard.set on an agent with an enabled
  // Ashby mapping. Live edits are a later slice behind HIKU_LIVE_EDITS_ENABLED.
  liveAgent:
    "That agent is live, so changing it needs a confirmation step I don't have switched on yet. You can edit it on the Agents page.",
  // NEW: the live check could not be made (the mappings read failed), so nothing changed.
  liveCheckUnavailable: "I couldn't check whether that agent is live, so I didn't change it. Try again in a minute.",
  // NEW (coordinator's wording, R50): a question-list change on an agent whose candidates already have
  // their own question sets (the route would delete them).
  hasCandidateQuestions:
    "That agent already has candidates with their own questions, so I can't change its question list here. You can change it on the Agents page.",
  // NEW (coordinator's wording, R53): a draft write whose outcome is unclear (timeout, 5xx, ...).
  unknownSaved: "I couldn't tell whether that was saved. Check the Agents page before asking me again.",
  // NEW (coordinator's wording, R52): a create or duplicate whose read-back differs. {field} is a fixed
  // field phrase from tool code.
  draftMismatch: "The draft was saved, but {field} doesn't match what I sent. Open it on the Agents page, or tell me what to change.",
  // NEW (coordinator's wording, S-4): the agent went live between the check and the write.
  wentLive: 'Heads up: that agent went live while I was saving, so this change is already in use.',
  // NEW: that check could not be read, so nothing changed (fail closed).
  candidateQuestionsUnchecked: "I couldn't check whether that agent's candidates have their own questions, so I didn't change it. Try again in a minute.",
});

/** The upload route's refusals (design 3.7). Each is a person-read `message` next to a stable code. */
export const HIKU_UPLOAD_TEXT = Object.freeze({
  // NEW
  unsupported: 'I can read PDF, Word (.docx) or plain text files up to 10 MB.',
  // NEW
  tooLarge: 'That file is over 10 MB. I can read PDF, Word (.docx) or plain text files up to 10 MB.',
  // NEW: the scanner found something.
  infected: "That file didn't pass the virus check, so I didn't keep it.",
  // NEW: the scanner could not look (busy, timed out, signatures stale, no scanner).
  notScanned: "I couldn't check that file for viruses right now, so I didn't keep it. Try again in a few minutes.",
  // NEW
  unreadable: "I couldn't read any text in that file, so I didn't keep it.",
  // NEW: the per-conversation cap (3).
  tooMany: 'This chat already has 3 files. Start a new chat for another job description.',
  // NEW
  archived: 'This chat is archived. Start a new chat to upload a file.',
});

/**
 * The notice posted in the chat after a JD upload (NEW). R54: its text, which the model reads, holds
 * only the file type, the kept character count and the attachment id, never the file's name (a person
 * chooses it); the page shows the name from the notice's card (`card.filename`). `{kind}` is
 * "PDF", "Word" or "text".
 */
export const HIKU_UPLOAD_NOTICE = 'Job description uploaded: {kind} file, {chars} characters (attachment {id}).';
/** Appended to the notice when the text was cut at 100,000 characters (NEW). */
export const HIKU_UPLOAD_NOTICE_CUT = ' Only the first 100,000 characters were kept.';
/** Appended to every upload notice (NEW, coordinator's wording, R55). */
export const HIKU_UPLOAD_NOTICE_JD_ONLY = " Upload job descriptions only: don't add candidate files here.";

/** Progress details and the conversation sub-line (NEW; counts and states only). */
export const HIKU_PROGRESS_TEXT = Object.freeze({
  noJd: 'Saved without a job description',
  defaultScorecard: 'Default scorecard',
  agentMissing: 'Agent not found',
});

export function questionsSaved(n: number): string {
  return `${n} saved`;
}

export function metricCount(n: number): string {
  return n === 1 ? '1 metric' : `${n} metrics`;
}

/** "Agent saved · 7 questions · scorecard set" (NEW). */
export function agentStatusLine(input: { questions: number; scorecardSet: boolean }): string {
  const q = input.questions === 1 ? '1 question' : `${input.questions} questions`;
  return `Agent saved · ${q} · ${input.scorecardSet ? 'scorecard set' : 'default scorecard'}`;
}
