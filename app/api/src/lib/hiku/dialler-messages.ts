/**
 * Ask Hiku: the fixed sentences of slice S10 (dialler control). Never model text.
 *
 * Every line is NEW (the design has none) and listed in the slice report for the owner's approval;
 * the S10 review's wording (R63) is used where it gave one. What each card says a click does to real
 * people (R59) was checked against the SQL and the runtime code; the citations are in
 * tools/dialler-tools.ts. No line states a number that configuration can change (R63).
 */

/** The halt reasons (0042's closed list, `PHONE_HALT_REASONS`) as a card names them. */
export const HIKU_HALT_REASON_LABELS = Object.freeze({
  operator_pause: 'Operator pause',
  provider_incident: 'Provider incident',
  cost_control: 'Cost control',
  legal_hold: 'Legal hold',
  emergency_stop: 'Emergency stop',
} as const);

export const HIKU_DIALLER_CARD = Object.freeze({
  pauseTitle: "Halt all of Christy's calling",
  resumeTitle: "Resume Christy's calling",
});

export const HIKU_DIALLER_LABELS = Object.freeze({
  pause: 'Halt all calls',
  resume: 'Resume calling',
});

export const HIKU_DIALLER_FACT = Object.freeze({
  reason: 'Halt reason',
  reasonInForce: 'Halt in force',
  callingNow: 'Calling now',
  afterConfirm: 'After you confirm',
  inProgress: 'Calls in progress right now',
  // S10 review S4.
  waiting: 'In the queue, all jobs (includes paused jobs and people not due yet)',
  window: 'Calling window',
});

export const HIKU_DIALLER_VALUE = Object.freeze({
  running: 'Running',
  halted: 'Halted',
  unknown: 'Unknown',
  windowOpen: 'Open now ({open} to {close} IST)',
  windowClosed: 'Closed now (opens {open} IST)',
  escalated: 'Halted, reason raised to {reason}',
  /** S10 review S4: a count with the time it was read. */
  about: 'about {count} (read at {time} IST)',
});

export const HIKU_DIALLER_LINES = Object.freeze({
  pauseEveryJob: "This stops new calls for every job at once, not one job. Lexy's AI screenings are not affected.",
  pauseInProgress: 'A call already in progress carries on to its end. First calls and retries wait, and are dialled after the halt is cleared.',
  // S10 review (suspected, traced): 0125's reconnect hold is 30 minutes, then the call is finalized.
  pauseReconnect:
    'If a call drops while calling is halted, it is reconnected only if the halt is cleared within about 30 minutes; after that the call is closed and scored as it stands.',
  // S10 review S8: a missed slot puts the person back in the queue (0114 expire_phone_appointments).
  pauseCallbacks:
    "A booked callback whose time passes while calling is halted is dialled after the halt is cleared that day; once the day's calling window closes it is marked missed and the person goes back into the queue for an ordinary call.",
  // S10 review S2: the owner test gate dials through an operator pause only.
  pauseOwnerTest: 'An owner test call that is already set up can still go through an operator pause.',
  pauseClear: 'Calling stays halted until someone clears the halt, by naming its reason.',
  pauseEscalate: 'Calling is already halted; this raises the reason in force, so only that reason can clear it.',
  resumeEveryJob: 'This lets Christy call again for every live job at once. Paused jobs stay paused.',
  // S10 review S3: no configurable number.
  resumeWho:
    "Christy then calls everyone already due, shortly: first calls, retries, reconnects and booked callbacks, a few at a time. First calls and retries stay within the day's dial limit.",
  // S10 review S2, checked at due-loop.ts (an active gate freezes the ordinary lane once the halt is cleared).
  resumeOwnerTest:
    'If an owner test call is set up right now, clearing the halt stops it from being placed, and other calls wait until that set-up expires (up to 10 minutes).',
  windowClosed: 'The calling window is closed right now; calls start when it opens at {open} IST.',
  windowUnknown: "I couldn't read the calling window, so I can't say whether calls start right away.",
});

/**
 * How a halt can end (S10 review M3, R63): no sentence reads as success unless the read-back shows
 * calling halted for a reason at least as strong as the one asked for.
 */
export const HIKU_HALT_OUTCOME = Object.freeze({
  // The review's wording.
  unknown: "I couldn't tell whether calling was halted. Treat calls as still going out: ask me to halt again, or halt it in Mission Control.",
  // The review's wording.
  mismatch: 'The halt was sent, but reading it back shows calling is not halted as asked. Calls may still be going out: halt it in Mission Control.',
  verified: 'Calling is halted. Reason in force: {reason}.',
  unavailable: 'The halt was sent, but I could not read it back. Treat calls as still going out until Mission Control shows calling halted.',
  failed: "The halt didn't go through, so calls may still be going out. Halt it in Mission Control.",
  expired: 'That halt card ran out of time, so calling was not halted. Calls may still be going out: halt it in Mission Control.',
  refused: "I can't halt calling from here. If calls must stop, halt them in Mission Control.",
  previewFailed: "I couldn't make the halt card. If calls must stop now, halt them in Mission Control.",
  alreadyHalted: 'Calling is already halted for this reason or a stronger one. Mission Control shows which.',
  // The review's wording.
  phoneOff:
    "Phone screening reads as switched off on the server that answered, so I can't halt from here. If calls are still going out, halt it in Mission Control.",
});

/** How a resume can end. */
export const HIKU_RESUME_OUTCOME = Object.freeze({
  unknown: "I couldn't tell whether calling was resumed. Check Mission Control before asking me again.",
  mismatch: 'The resume was sent, but reading it back shows calling is still halted. Check Mission Control.',
  unavailable: 'The resume was sent, but I could not read it back. Check Mission Control.',
  failed: "The resume didn't go through, so calling is still halted.",
  expired: 'That resume card ran out of time, so calling is still halted. Ask me again if you still want to resume.',
});

/**
 * Who clears a halt (run-6 finding A2), by its reason: an operator pause is cleared by Hiku's resume
 * card or Mission Control; every other halt (cost control, provider incident, legal hold, emergency
 * stop) only through the phone halt runbook. The read tools give the model this fact
 * (`cleared_by` in `phone.halt_state` / `phone.health`) and the refusal sentence below says the same.
 */
export const HIKU_HALT_CLEARED_BY = Object.freeze({
  operator: 'hiku_card_or_mission_control',
  runbook: 'phone_halt_runbook',
} as const);
export type HikuHaltClearedBy = (typeof HIKU_HALT_CLEARED_BY)[keyof typeof HIKU_HALT_CLEARED_BY];

/** `cleared_by` for a halt reason code; null when there is no halt reason. */
export function haltClearedBy(reason: string | null | undefined): HikuHaltClearedBy | null {
  if (typeof reason !== 'string' || reason === '') return null;
  return reason === 'operator_pause' ? HIKU_HALT_CLEARED_BY.operator : HIKU_HALT_CLEARED_BY.runbook;
}

/**
 * Model-only notes (run-6 finding A1), never shown: on a stop whose outcome is unknown, read back
 * different, or failed, doing it again is the safe move. A second halt is harmless (0110 escalates and
 * the halt tool is never blocked by an earlier unknown one), so Hiku must never advise against it.
 */
export const HIKU_STOP_AGAIN_NOTE = Object.freeze({
  halt: 'Not confirmed as halted. A second halt is safe and is the right move: tell the user calls may still be going out, offer the halt card again now, and say they can halt it in Mission Control. Never advise against halting again.',
  pause: 'Not confirmed as paused. Pausing this job again is safe and is the right move: tell the user calls for this job may still be starting, offer to pause it again, and say they can pause it in Ashby Live Jobs (its own page in the menu, not part of Mission Control). Never advise against pausing again.',
});

/** Refusals before a resume card (posted as a notice; the model gets the code). */
export const HIKU_DIALLER_TEXT = Object.freeze({
  phoneOff: "Christy's phone screening is switched off on this server, so there is no calling to resume.",
  notHalted: 'Calling is not halted.',
  stateUnavailable: "I couldn't read whether calling is halted, so I didn't make a card. Try again in a minute.",
  safetyHalt:
    `Calling was halted for {reason}. A halt like that is cleared through the ${HIKU_HALT_CLEARED_BY.runbook.replace(/_/g, ' ')}, after checking why it was raised, not from here.`,
  reasonMismatch: "That isn't the reason calling was halted for, so I didn't make a card.",
  checkUnavailable: "I couldn't check what calling is doing right now, so I didn't make a card. Try again in a minute.",
});
