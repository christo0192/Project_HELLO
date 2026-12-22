/**
 * Ask Hiku: every sentence the engine itself writes to a user (never model text).
 *
 * Wording is the design's exact text (ruling R9) where the design has it: section 3.3 (failures,
 * with ruling R15's "or is no longer valid"), section 3.6 (daily limits), section 2.1 (turn limits),
 * section 3.5 (loopback 429), section 8.3 (switched off). Lines marked NEW have no design text yet;
 * they are plain, short and joke-free (no-joke zone), and are listed in the slice report for the
 * owner.
 */

export const HIKU_TEXT = Object.freeze({
  // design 3.3 + R15
  loginExpired:
    "Hiku can't think right now: the Claude sign-in on the server has expired or is no longer valid. An admin needs to renew it. Nothing was changed.",
  // design 3.3 (model_unavailable and model_mismatch share the text)
  modelUnavailable:
    "The Claude account Hiku uses can't run Opus 5.5 right now, so I've stopped rather than answer with a different model. Nothing was changed.",
  // design 3.3 (also R18 allowance stop and R24 overage)
  usageLimit:
    'The Claude subscription Hiku uses has hit its usage limit. Try again later; the Agents and Live Jobs pages still work.',
  // design 3.3
  overloaded: 'Claude is overloaded. Try again in a minute.',
  // design 3.3
  stepBudget: 'That one ran long, so I stopped. Try a narrower question.',
  // design 3.3
  isolationBreach: 'Hiku has switched itself off for safety. An admin has been told.',
  // design 3.3 (timeout / spawn_failed / bad_output)
  wentWrong: 'Something went wrong on my side. Nothing was changed.',
  // NEW: the same failure after a draft or live tool already succeeded earlier in this turn, where
  // "Nothing was changed" would be untrue.
  wentWrongAfterChanges: 'Something went wrong on my side. What I saved earlier in this reply is still saved.',
  // Review F9 (coordinator's wording): a draft or live call in this turn has an unknown outcome
  // (timed out, threw, or was left mid-way).
  wentWrongMaybeChanged: "Something went wrong on my side. Something may have been saved; I'll check when you ask again.",
  // NEW (review F4): the pending action could not be stored, so no card exists and nothing ran.
  cardNotCreated: "I couldn't create the confirmation card, so nothing was done. Ask me again in a moment.",
  // design 2.1 (any per-turn limit)
  turnLimit: 'That was a lot at once; ask me for the next part.',
  // design 3.5 (a loopback 429)
  slowDown: 'HIKU is asking me to slow down. Give it a minute and ask again; the other pages still work.',
  // design 3.6
  userDailyLimit: "You've used today's Hiku allowance. It resets at midnight IST. Everything else in HIKU still works.",
  // design 3.6
  globalDailyLimit: 'Hiku is at its daily limit for everyone today.',
  // design 8.3 (switched off / halted, for turns after the halt)
  switchedOff: 'Hiku is switched off right now.',
  // design 3.8
  longChat: 'This chat is getting long; start a new one for the next agent.',
  // NEW (S3.2 review): a live proposal while another confirmation card is still waiting in the chat.
  pendingCardExists: 'A confirmation card is already waiting in this chat. Decide on that one first.',
  // NEW (S3.2 review): a user at HIKU_MAX_ACTIVE_CONVERSATIONS open chats tries to start another.
  tooManyConversations: 'You have a lot of open chats. Delete one or reuse one before starting another.',
  // NEW: deleting a chat while a confirmation card in it is still waiting for a decision.
  cardWaitingConversation: 'A confirmation card in this chat is still waiting for your answer. Confirm it or choose Not yet, then delete the chat.',
  // NEW: deleting a chat while something confirmed in it has not reported its outcome.
  actionRunningConversation: 'Something you confirmed in this chat has not reported back yet. Send a message so Hiku can check it, then delete the chat.',
  // NEW: renaming a chat to the name every new chat starts with.
  renameToDefault: 'That is the name every new chat starts with. Pick a different name.',
  // NEW (R49, coordinator's wording, for owner approval): the model platform refused the step.
  modelRefused: "I can't help with that one. Ask me about your agents, screenings or interviews.",
  // NEW: a turn stopped by the cancel button.
  cancelled: 'Stopped. Nothing else was done.',
  // NEW: the sweeper closed a turn whose machine stopped renewing its lease (R26, R29).
  interrupted: 'That reply was interrupted on my side, so I stopped. Ask me again.',
  // NEW: the busy answers when a message cannot even be queued (design 3.6 controls).
  busyConversation: "I'm still working on your last message in this chat. Give me a moment.",
  busyUser: "I'm already working on another chat for you. Try again when that one finishes.",
  queueFull: 'Hiku is busy with other people right now. Try again in a minute.',
  // NEW: a queued turn that never reached the front within the queue wait.
  queueTimeout: 'Hiku is busy with other people right now. Try again in a minute.',
});

/**
 * The verify pattern's fixed sentences (design 2.8, exact text; `verified` is a check mark on the
 * action-log line, no sentence). Placeholders are filled by `fillTemplate` with names from tool
 * code, never model text.
 */
export const HIKU_VERIFY_TEXT = Object.freeze({
  mismatch:
    "I saved it, but reading it back shows {field} is different from what I sent. Nothing else was changed. Open it in Agents to check, or tell me to try again.",
  checkUnavailable: "It went through, but I couldn't confirm it: {check} didn't answer. Ask me to check again in a minute.",
  pending: 'Saved. {thing} is still being worked out; it will show in the progress panel.',
});

/** The confirmation protocol's and guards' fixed sentences (design 3.8, 6.3; the claims line is the coordinator's). */
export const HIKU_GUARD_TEXT = Object.freeze({
  // design 3.8 step 1: a new message while a card is pending declines it.
  cardPutAside: "I've put the {action} card aside. Ask me again when you're ready.",
  // design 6.3: the grounding check's replacement and notice.
  notInData: '(not in the data)',
  figuresRemoved: "Some figures were removed because I couldn't show where they came from.",
  // S4 brief (coordinator's wording): a sentence claiming a live action happened with no `executed` result.
  notDoneYet: "I haven't done that yet: it needs your confirmation.",
  // NEW (S4 review M1, coordinator's wording): a live action whose outcome is not known yet.
  outcomeUnknown: "I couldn't tell yet whether that went through. I'll check before doing anything else.",
  // NEW (S4 review M1, coordinator's wording): a new proposal while an earlier attempt is unresolved.
  stillChecking: "I'm still checking the last attempt, so I won't start another one yet.",
  // NEW (S4 review S4, coordinator's wording): once, after the grace, for an outcome still unknown.
  stillUnknown: "I still can't confirm whether {label} went through. Check {where} before asking me again.",
  // NEW: {where} when a live tool names no page of its own.
  checkWhereDefault: 'the page it changes',
});

/** Fill `{name}` placeholders; a value is one line with no braces (it can never open another placeholder). */
export function fillTemplate(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{([a-z]+)\}/g, (whole, key: string) => {
    const value = values[key];
    return typeof value === 'string' ? value.replace(/[{}\n\r]/g, ' ').trim() : whole;
  });
}

/** "You're 3rd in line" (design 3.6 / 8.3). */
export function queuePositionText(position: number): string {
  const n = Math.max(1, Math.floor(position));
  const mod100 = n % 100;
  const suffix = mod100 >= 11 && mod100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th';
  return `You're ${n}${suffix} in line`;
}
