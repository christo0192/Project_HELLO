/**
 * Ask Hiku: the fixed sentences of slice S10 (dialler control). Never model text.
 *
 * Every line is NEW (the design has none) and listed in the slice report for the owner's approval.
 * What each card says a click does to real people (R59) was checked against the SQL and the runtime
 * code; the citations are in tools/dialler-tools.ts.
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
  waiting: 'People waiting for a call (all jobs)',
  window: 'Calling window',
});

export const HIKU_DIALLER_VALUE = Object.freeze({
  running: 'Running',
  halted: 'Halted',
  unknown: 'Unknown',
  windowOpen: 'Open now ({open} to {close} IST)',
  windowClosed: 'Closed now (opens {open} IST)',
  escalated: 'Halted, reason raised to {reason}',
});

export const HIKU_DIALLER_LINES = Object.freeze({
  pauseEveryJob: "This stops new calls for every job at once, not one job. Lexy's AI interviews are not affected.",
  pauseInProgress:
    'A call already in progress carries on to its end. First calls, retries, reconnects and booked callbacks wait, and are dialled once the halt is cleared.',
  pauseCallbacks:
    'A booked callback whose time passes while calling is halted is still dialled after the halt is cleared that day; if 21:00 IST passes first, it is marked missed.',
  pauseClear: 'Only an admin can clear the halt, by naming its reason.',
  pauseEscalate: 'Calling is already halted; this raises the reason in force, so only that reason can clear it.',
  resumeEveryJob: 'This lets Christy call again for every live job at once. Paused jobs stay paused.',
  resumeWho:
    "Christy starts at once with everyone already due: first calls, retries, reconnects and booked callbacks, at most 10 calls at a time, a new batch about every 15 seconds, within the day's dial limit.",
  windowClosed: 'The calling window is closed right now; calls start when it opens at {open} IST.',
  windowUnknown: "I couldn't read the calling window, so I can't say whether calls start right away.",
});

/** The dialler tools' read-back mismatch sentence (verify.ts `mismatchTemplate`). */
export const HIKU_DIALLER_MISMATCH =
  "It went through, but reading it back shows {field} isn't what I expected. Nothing else was changed. Check it on the Phone page before asking me again.";

/** Refusals before a card (posted as a notice; the model gets the code). */
export const HIKU_DIALLER_TEXT = Object.freeze({
  phoneOff: "Christy's phone screening is switched off on this server, so there is no calling to halt or resume.",
  alreadyHalted: 'Calling is already halted.',
  notHalted: 'Calling is not halted.',
  stateUnavailable: "I couldn't read whether calling is halted, so I didn't make a card. Try again in a minute.",
  safetyHalt:
    'Calling was halted for {reason}. A halt like that is cleared only by a person on the Phone page, after checking why it was raised.',
  reasonMismatch: "That isn't the reason calling was halted for, so I didn't make a card.",
  checkUnavailable: "I couldn't check what calling is doing right now, so I didn't make a card. Try again in a minute.",
});
