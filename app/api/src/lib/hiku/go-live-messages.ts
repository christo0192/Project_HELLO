/**
 * Ask Hiku: the fixed sentences of slice S8 (the Ashby Live Jobs go-live tools). Never model text.
 *
 * Kept apart from messages.ts so the engine's message file is unchanged by this slice. Every line
 * here is NEW (the design has no text for it): plain, short and joke-free (design 5.1 makes anything
 * about a live agent a no-joke zone). Each is listed in the slice report for the owner's approval.
 * Placeholders (`{open}`, `{field}`) are filled by `fillTemplate` with server-read values only.
 */

/** The cards' fixed titles (the card body is built from these, server-read facts and fixed lines, R33). */
export const HIKU_GO_LIVE_CARD = Object.freeze({
  createTitle: 'Map an agent to an Ashby job',
  enableTitle: 'Go live on an Ashby job',
  pauseTitle: 'Pause calls for an Ashby job',
  lexyTitle: 'Put Lexy on an Ashby job',
});

/** The live tools' fixed action labels (the card's primary button; never a function of args, F6). */
export const HIKU_GO_LIVE_LABELS = Object.freeze({
  create: 'Map it, paused',
  enable: 'Go live',
  pause: 'Pause calls',
  lexy: 'Put Lexy on',
});

/** The fixed labels of a card's facts (label: server-read value). */
export const HIKU_GO_LIVE_FACT = Object.freeze({
  agent: 'Agent',
  botType: 'Bot type',
  agentOwner: 'Agent owner',
  questions: 'Questions',
  scorecard: 'Scorecard',
  job: 'Ashby job',
  jobId: 'Ashby job id',
  jobStatus: 'Job status in Ashby',
  stage: 'Stage that starts a call',
  stageInPlan: 'That stage is in the job plan',
  christyInPlan: 'Hello Christy stage in the job plan',
  mappingNow: 'Status now',
  mappingAfter: 'After you confirm',
  kind: 'Screening',
  halt: "Christy's calling halt",
  window: 'Calling window',
  reason: 'Reason',
});

/** The values a card shows for fixed states (never model text). */
export const HIKU_GO_LIVE_VALUE = Object.freeze({
  you: 'You',
  otherStaff: 'Another staff member',
  unknown: 'Unknown',
  notSet: 'Not set',
  set: 'Set',
  yes: 'Yes',
  no: 'No',
  on: 'On',
  off: 'Off',
  none: 'Not mapped yet',
  paused: 'Paused',
  live: 'Live',
  drift: 'Drifted from Ashby',
  pausedAfter: 'Mapped, paused (nothing starts)',
  liveAfter: 'Live',
  liveAtOnce: 'Live at once',
  christy: "Christy's phone screening",
  lexy: "Lexy's AI interview",
  christyStage: 'Hello Christy',
  jobUnlisted: 'Not in the Ashby job list',
  mappingStage: 'The stage set on this mapping',
  windowOpen: 'Open now ({open} to {close} IST)',
  windowClosed: 'Closed now (opens {open} IST)',
  botCold: 'Cold call',
  botWarm: 'Warm follow-up',
  botReactivation: 'Reactivation',
});

/** The cards' fixed lines. */
export const HIKU_GO_LIVE_LINES = Object.freeze({
  createPaused: 'Nothing starts yet: the job is mapped paused. Going live is a separate step with its own card.',
  createStageMissing: "That job's Ashby plan has no Hello Christy stage yet. Add it in Ashby before going live.",
  // R59 / S8 review M1: a resume re-opens every held engagement of the job (0152 set_ashby_mapping_status
  // changes the mapping row only; 0130 admission gates on the status; 0186 makes held rows dialable again).
  enableWho:
    'Christy calls candidates who reach that stage from now on. If this job was live before, Christy also resumes everyone she had already started on: first calls still waiting, retries, and booked callbacks. Others already waiting in the stage are only called if you import them on Live Jobs.',
  // S8 review S5: /api/phone/health reads the switch of the server that answered (process-local).
  phoneOff: "This server reads Christy's phone screening as switched off, so calls may not start.",
  halted: "Christy's calling is halted right now, so no calls start until the halt is cleared.",
  phoneUnknown: "I couldn't read Christy's calling state, so I can't say whether calls start right away.",
  windowClosed: 'The calling window is closed right now; calls start when it opens at {open} IST.',
  // R59: on a resumed job the held people are dialled at once, so this never says calls wait for a new arrival.
  windowOpen: 'The calling window is open, so calls can start as soon as you confirm.',
  // R59 / S8 review M1(c): a pause holds, it does not cancel.
  pauseChristy:
    'Christy stops starting new calls for this job. A call already in progress carries on. Retries and booked callbacks are held, not cancelled: a callback whose time passes while paused is missed, and all of them are dialled when the job goes live again.',
  pauseLexy: "Candidates of this job can no longer book Lexy's AI interview. The job stays mapped; going live again needs a new card.",
  lexyLive:
    "Live as soon as you confirm: candidates of this job can book Lexy's AI interview from the booking page. Lexy calls nobody.",
});

/** The refusals before a card (posted as a notice; the model gets the code). */
export const HIKU_GO_LIVE_TEXT = Object.freeze({
  agentNotFound: "I can't find that agent, so I didn't make a card.",
  r1Agent: "That agent runs Lexy's AI interview, so Christy can't call for it. Lexy goes on a job with its own card.",
  jobNotFound: "I can't find that job in Ashby's job list, so I didn't make a card. Confidential jobs aren't listed.",
  jobNotOpen: "That job isn't open in Ashby, so Lexy can't go on it.",
  jobAlreadyMapped: 'That Ashby job is already mapped. Check it on Live Jobs.',
  mappingNotFound: "I can't find that mapping on Live Jobs (it may have been deleted), so I didn't make a card.",
  notChristyMapping:
    "That mapping is Lexy's AI interview, which is live as soon as it's mapped. Going live here is only for Christy's phone screening.",
  alreadyLive: 'That job is already live.',
  alreadyPaused: 'That job is already paused.',
  mappingDrift: "That mapping has drifted from its Ashby job, so it can't go live. Check it on Live Jobs.",
  mappingIncomplete: "That mapping has no Christy stage set, so it can't go live. Check it on Live Jobs.",
  noQuestions: "That agent has no questions yet, so it can't go live.",
  noScorecard: "That agent has no scorecard yet, so it can't go live.",
  ashbyNotOk: "Ashby Live Jobs isn't healthy right now, so I won't put a job live. Check Live Jobs, then ask me again.",
  stageMissing:
    "That job's Ashby plan has no Hello Christy stage, so Christy would never start a call. Add the stage in Ashby first.",
  checkUnavailable: "I couldn't check everything a go-live needs (a read didn't answer), so I didn't make a card. Try again in a minute.",
  // S8 review S8: the mapping list route answers the 50 most recently changed mappings only.
  mappingBeyondListPause: "I can only see the 50 most recently changed mappings, and that one isn't among them. Pause it on Live Jobs.",
  mappingBeyondList: "I can only see the 50 most recently changed mappings, and that one isn't among them. Open it on Live Jobs.",
  // S8 review S11: the backlog count walks Ashby and writes a snapshot row.
  backlogLimited: 'I count the people waiting at most once per reply and once per job every 10 minutes. Live Jobs shows the latest count.',
  // R2 / design 2.4: what an interviewer is told is left (mapping routes are admin-only).
  adminStep: 'Mapping the Ashby job and going live are admin steps: an admin does them on Live Jobs, or asks me.',
});

/** S8 review S3: context after a verified go-live (the resume applied; calls may still not start). */
export const HIKU_GO_LIVE_CONTEXT = Object.freeze({
  phoneOff: "It's live, but this server reads Christy's phone screening as switched off, so calls may not start.",
  halted: "It's live. Calling is halted right now, so no calls start until the halt is cleared.",
  ashbyNotOk: "It's live, but Ashby Live Jobs isn't healthy right now: check Live Jobs.",
});

/**
 * The go-live tools' mismatch sentence (verify.ts `mismatchTemplate`): the design's default says
 * "Open it in Agents … or tell me to try again", which is wrong for a live action. `{field}` is a fixed
 * phrase from tool code.
 */
export const HIKU_GO_LIVE_MISMATCH =
  "It went through, but reading it back shows {field} isn't what I expected. Nothing else was changed. Check it on Live Jobs before asking me again.";

/** The closed list of pause reasons (`ashby.pause_mapping`): the card shows the label, never model text. */
export const HIKU_PAUSE_REASONS = Object.freeze({
  job_on_hold: 'The job is on hold',
  hiring_paused: 'Hiring is paused',
  agent_needs_changes: 'The agent needs changes',
  too_many_calls: 'Too many calls',
  testing: 'Testing',
  other: 'Other',
} as const);
export type HikuPauseReason = keyof typeof HIKU_PAUSE_REASONS;

/** What the pause route stores as the mapping's reason: a fixed prefix and the closed-list label. */
export function pauseReasonForRoute(reason: HikuPauseReason): string {
  return `Paused from Ask Hiku: ${HIKU_PAUSE_REASONS[reason]}`;
}
