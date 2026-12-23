/**
 * Ask Hiku (M047): every sentence the chat page itself writes. Model prose never comes from here (it is
 * the `body` of a Hiku message, rendered by `HikuText`), and card facts come from the server (R33).
 *
 * Wording is the design's exact text where the design or the owner's approved pictures (F1-F3) have it
 * (ruling R9). Lines marked NEW had no design text: plain, short, no jokes, listed in the slice report
 * for the owner's approval.
 */
import type { HikuRefusalCode } from './types';

export const HIKU_COPY = Object.freeze({
  // Nav and page (design 8.1, F1)
  navLabel: 'Ask Hiku',
  // The companion's home (owner ruling R68, R70).
  homeHeading: 'What do you need?',
  homeIntro: 'Ask about candidates, agents and calls, or have Hiku set up an agent for you.',
  // Composer (F1, F2, design 8.2)
  homePlaceholder: 'Ask about candidates, agents or calls…',
  replyPlaceholder: 'Reply to Hiku...',
  footer: 'Hiku drafts freely. Anything that goes live waits for your confirmation.',
  attachJd: '+ Attach a JD',
  /** Pasted pictures (M047): the composer's picture button and its group. */
  addPicture: '+ Add a picture',
  chipChristy: 'Christy · TA screening',
  chipLexy: 'Lexy · AI screening',
  // design 8.3
  pendingCardNote: 'Sending a message puts this card aside',
  // Chat list (F1)
  newChat: '+ New chat',
  searchChats: 'Search chats',
  groupToday: 'Today',
  groupWeek: 'This week',
  groupEarlier: 'Earlier',
  // Progress panel and action log (F2, F3, design 8.2)
  progressHeading: 'Setup progress',
  progressIntro: 'You can jump to any step by asking.',
  actionLogHeading: 'What Hiku has done',
  actionLogFooter: 'Every action is recorded under your name.',
  openInAgents: 'Open in Agents',
  // Status line (design 8.3, R19)
  thinking: 'Thinking…',
  // Confirmation card (design 4, F3)
  notYet: 'Not yet',
  needsConfirmation: 'Needs your confirmation',
  // Test-call result card (F3)
  readTranscript: 'Read the transcript',
  callMeAgain: 'Call me again',
  // Agent draft card (F2)
  changeOpener: 'Change the opener',
  // Report card (design 6.2)
  downloadCsv: 'Download CSV',
  print: 'Print',
  // design 3.3, 3.6, 3.9, 8.3 (with ruling R15's "or is no longer valid")
  loginExpired:
    "Hiku can't think right now: the Claude sign-in on the server has expired or is no longer valid. An admin needs to renew it. Nothing was changed.",
  modelUnavailable:
    "The Claude account Hiku uses can't run Opus 5.5 right now, so I've stopped rather than answer with a different model. Nothing was changed.",
  usageLimit: 'The Claude subscription Hiku uses has hit its usage limit. Try again later; the Agents and Live Jobs pages still work.',
  userDailyLimit: "You've used today's Hiku allowance. It resets at midnight IST. Everything else in HIKU still works.",
  globalDailyLimit: 'Hiku is at its daily limit for everyone today.',
  switchedOff: 'Hiku is switched off right now.',
  wentWrong: 'Something went wrong on my side. Nothing was changed.',
  slowDown: 'HIKU is asking me to slow down. Give it a minute and ask again; the other pages still work.',
  // Engine's busy answers (messages.ts on the API side; the API builder's wording, owner approval pending there)
  busyConversation: "I'm still working on your last message in this chat. Give me a moment.",
  busyUser: "I'm already working on another chat for you. Try again when that one finishes.",
  queueFull: 'Hiku is busy with other people right now. Try again in a minute.',

  // ── NEW (no design text; owner approval pending) ──
  /** NEW: accessible name of the message box. */
  composerLabel: 'Message to Hiku',
  /** NEW: send button name (the button is an arrow icon). */
  send: 'Send',
  /** NEW: stop button while a reply is running. */
  stop: 'Stop',
  /** NEW: a message the server did not take. */
  notSent: 'Not sent.',
  /** NEW: retry for a message that was not sent / a failed reply. */
  retry: 'Try again',
  /** NEW: the poll lost touch three times in a row. */
  lostTouch: 'Lost touch with Hiku. The reply may still be on its way.',
  /** NEW: mobile buttons that open the chat list and the progress panel as slide-overs. */
  chatsButton: 'Chats',
  /** NEW: empty chat list. */
  noChats: 'No chats yet.',
  /** NEW: search that matches nothing. */
  noChatsMatch: 'No chat matches that.',
  /** NEW: a chat that could not be read. */
  chatReadFailed: 'This chat could not be loaded.',
  /** NEW: card state lines (fixed per state, never model text). */
  cardConfirmed: 'Confirmed. Hiku is doing it now.',
  cardExecuted: 'Done.',
  cardDeclined: 'Not done. You chose Not yet.',
  cardDeclinedByMessage: 'Put aside when you sent a new message. Nothing was done.',
  cardExpired: 'This card expired. Nothing was done.',
  cardSuperseded: 'Something changed since this card was made, so nothing was done. Hiku will show a fresh card.',
  cardFailed: "It did not go through. The list under 'What Hiku has done' shows what happened.",
  /** NEW: a confirm or decline that got no answer; one read of the chat follows. */
  cardUnreachable: "I couldn't reach the server, so I don't know if that went through. Checking…",
  /** NEW: a confirm or decline that failed for another reason (pressing again is safe: single use). */
  cardRequestFailed: 'That did not go through. Try again.',
  /** NEW: a confirmed action whose outcome nobody can tell yet, when the server sent no sentence. */
  cardUnknown: "Hiku couldn't confirm whether this went through yet.",
  /** NEW: 500 hiku_error on a decline (nothing was done). */
  cardHikuError: "Something failed on Hiku's side, so nothing was done. Try again.",
  /** NEW: 500 hiku_error on a confirm: it may have run, so the page does not say it did not. */
  cardHikuErrorConfirm: "Something failed on Hiku's side. Check whether it went through before trying again.",
  /** NEW: the link on an "unresolved" notice to the card it is about. */
  goToCard: 'Show the card',
  /** NEW: a card whose preview has nothing to show. */
  cardNoDetails: 'Check the details in the progress panel',
  /** NEW: the CSV download failed. */
  downloadFailed: 'The download did not start. Try again.',
  /** NEW: the report card's button that opens the print view. */
  printView: 'Print view',
  /** NEW: the report table's column headers (the CSV's `figure` and `value` columns). */
  reportFigure: 'Figure',
  reportValue: 'Value',
  /** NEW: 404 on the CSV or the print view (reports switched off, or the report is not yours). */
  reportUnavailable: 'This report is not available to you right now.',
  /** NEW: the print view could not be read for another reason. */
  reportLoadFailed: 'The report could not be loaded. Try again.',
  /** NEW: the print view's way back (hidden in the printout). */
  backToAskHiku: 'Back to Ask Hiku',
  /** NEW: the per-chat digest switch in the chat's menu. */
  morningDigest: 'Morning digest',
  /** NEW: said in a status region when the digest switch is saved. */
  digestOn: 'Morning digest on.',
  digestOff: 'Morning digest off.',
  /** NEW: the print view's heading and line before the report has loaded (or when it cannot). */
  reportHeading: 'Report',
  reportLoading: 'Loading the report…',
  /** NEW: the digest switch could not be saved. */
  digestSaveFailed: 'The morning digest setting was not saved. Try again.',
  /** NEW: the heading over the rest of a stop card (its first line and buttons come first). */
  whatThisDoes: 'What this does',
  /** NEW: a go-live card the server found already done (nothing ran); the server's sentence follows. */
  alreadyDone: 'Already done.',
  /** NEW: making a new chat failed. */
  createFailed: 'The chat could not be created. Try again.',
  /** NEW: 400 invalid_request on a message or a new chat. */
  invalidRequest: "That text has characters I can't send. Remove them and try again.",
  /** NEW: the chat's menu, and the delete action with its confirm step. */
  moreActions: 'More actions',
  /** NEW: the small menu button on each chat in the list (its label reads "Actions for <chat name>"). */
  rowActions: 'Actions',
  cancel: 'Cancel',
  deleteChat: 'Delete chat',
  deleteTitle: 'Delete this chat?',
  deleteBody: "It leaves your chat list and cannot be opened again. Nothing Hiku set up is changed. Your messages and Hiku's replies are kept for the audit record.",
  deleteFailed: 'The chat was not deleted. Try again.',
  /** NEW: said in a status region after a delete or a rename. */
  chatDeleted: 'Chat deleted.',
  chatRenamed: 'Chat renamed.',
  /** NEW: renaming a chat. */
  renameChat: 'Rename chat',
  renameTitle: 'Rename this chat',
  renameLabel: 'Chat name',
  renameHint: 'Up to 80 characters.',
  renameSave: 'Save',
  renameEmpty: 'Type a name for the chat.',
  renameTooLong: 'Use 80 characters or fewer.',
  renameFailed: 'The chat was not renamed. Try again.',
  /** NEW: a chat address that is not (or no longer) one of yours, e.g. after it was deleted. */
  chatGoneTitle: 'This chat is not available',
  chatGoneBody: 'It may have been deleted. Start a new chat to carry on.',
  startNewChat: 'Start a new chat',
  /** NEW: a card the chat no longer names as pending (its outcome is in the messages after it). */
  cardClosed: 'No longer waiting for your answer.',
  /** NEW: a card kind this page cannot draw yet (shown instead of failing). */
  unknownCard: 'Hiku showed something this page cannot display yet.',
  /** NEW: countdown on a pending card. */
  expiresIn: (mmss: string) => `Expires in ${mmss}`,
  /** NEW: "3 more: notice period, location, expected salary" (F2 shows the shape). */
  moreQuestions: (count: number, topics: string[]) =>
    topics.length ? `${count} more: ${topics.join(', ')}` : `${count} more`,
  /** F2: "Review all 7 questions". */
  reviewAll: (count: number) => `Review all ${count} questions`,
  /** NEW: a candidate chip whose name has not loaded (or cannot be read). */
  candidateChip: 'Candidate',
  /** NEW: the limit notice's reset time. */
  resetsAt: (time: string) => `Resets at ${time} IST.`,

  // ── The working row (M047 "alive", ruling R70; NEW, owner approval pending) ──
  /** NEW: said once to a screen reader while a reply is on its way (the moving words are hidden from it). */
  working: 'Hiku is working',
  /** NEW: plain words when it matters (a halt, pause, go-live or resume, and after an error). */
  workingPlain: 'Working on it',
  /** NEW: plain words after Confirm or Not yet on a card. */
  workingConfirm: 'Checking that it went through',
  /** NEW: a Stop the server did not take (not a 409: the turn runs on; Stop can be pressed again). */
  stopFailed: 'The stop did not go through. Try again.',
  /** NEW: after Stop, until the turn ends. */
  workingStopping: 'Stopping…',
  /** NEW: a wait longer than about 12 seconds. */
  workingStill: (seconds: number) => `Still on it · ${seconds} s`,
  /** NEW: a wait longer than about 30 seconds (with Stop, when there is a turn to stop). */
  workingSlow: (seconds: number, canStop: boolean) =>
    canStop ? `Taking longer than usual · ${seconds} s. Stop is below if you need it.` : `Taking longer than usual · ${seconds} s.`,
  /** NEW: what a screen reader hears once a wait passes about 30 seconds. */
  workingSlowSpoken: (canStop: boolean) =>
    canStop ? 'Hiku is still working. Taking longer than usual. Stop is below if you need it.' : 'Hiku is still working. Taking longer than usual.',
  /** NEW (R70): the home view's character is a button with small surprises. */
  characterButton: 'Say hi to Hiku',
  /** NEW: the chat's scrolling area, a keyboard stop of its own (so a long chat can be scrolled). */
  messagesRegion: 'Messages',
  /** NEW: the heading while a new chat is being made (the server's title replaces it). */
  newChatTitle: 'New chat',
});

/**
 * NEW (R70): the playful words while Hiku thinks. Dry, about the process, the tools and Hiku itself; never
 * about a candidate, a person or the user, and never a claim that some piece of work is being done (no
 * "Calling…", "Reading…", "Checking…"): the real step, when the server names one, is shown instead.
 * Never used after Confirm, for a halt, pause, go-live or resume, or after an error (lib/hiku/working.ts).
 */
export const HIKU_WORKING_WORDS: readonly string[] = Object.freeze([
  'Mulling it over',
  'Thinking in straight lines',
  'Untangling the question',
  'Sharpening a pencil',
  'Overthinking, efficiently',
  'Choosing words carefully',
  'Arguing with myself',
  'Winning the argument',
  'Rewording the obvious',
  'Putting the kettle on',
  'Finding the thread',
  'Counting to ten, slowly',
  'Pretending this is effortless',
  'Assembling a thought',
  'Clearing my throat',
  'Ignoring a tempting tangent',
  'Straightening my tie',
  'Consulting my inner spreadsheet',
  'Polishing a sentence',
  'Removing the waffle',
  'Being thorough, sorry',
  'Thinking before talking, for once',
  'Warming up the neurons',
  'Humming quietly',
  'Weighing it up',
  'Squinting thoughtfully',
  'Tidying my thoughts',
  'Resisting a pun',
  'Making it make sense',
  'Doodling in the margins',
  'Cracking my knuckles',
  'Rehearsing the answer',
  'Trimming the long version',
  'Brewing an idea',
  'Herding my thoughts',
  'Almost having an opinion',
  'Stroking an imaginary beard',
  'Filling in a form about forms',
  'Promising myself a short answer',
  'Blinking meaningfully',
]);

/**
 * The JD upload's refusals: copied EXACTLY from the server (app/api/src/lib/hiku/setup-messages.ts
 * `HIKU_UPLOAD_TEXT`), so a refusal before any request and the server's own read the same.
 */
export const HIKU_UPLOAD_TEXT = Object.freeze({
  // server: HIKU_UPLOAD_TEXT.unsupported
  unsupported: 'I can read PDF, Word (.docx) or plain text files up to 10 MB.',
  // server: HIKU_UPLOAD_TEXT.tooLarge
  tooLarge: 'That file is over 10 MB. I can read PDF, Word (.docx) or plain text files up to 10 MB.',
  // server: HIKU_UPLOAD_TEXT.infected
  infected: "That file didn't pass the virus check, so I didn't keep it.",
  // server: HIKU_UPLOAD_TEXT.notScanned
  notScanned: "I couldn't check that file for viruses right now, so I didn't keep it. Try again in a few minutes.",
  // server: HIKU_UPLOAD_TEXT.unreadable
  unreadable: "I couldn't read any text in that file, so I didn't keep it.",
  // server: HIKU_UPLOAD_TEXT.tooMany
  tooMany: 'This chat already has 3 files. Start a new chat for another job description.',
  /** NEW: 429 from the upload or the general bucket (they cannot be told apart). */
  tooManyRequests: 'Too many requests just now. Try again in a bit.',
  /** design 8.3 wording: 404 on an upload (Hiku off for this person, or the chat is gone). */
  unavailable: 'Hiku is switched off right now.',
  /** NEW: the status region after a 201. */
  uploaded: (name: string) => `Uploaded ${name}.`,
  /** NEW: any other failure (not found, server error, no answer). */
  failed: 'The file was not uploaded. Try again.',
  /** NEW: the attach button while a reply is running. */
  waitForReply: "Wait for Hiku's reply before adding a file.",
  /** NEW: the attach button on the home view (there is no chat to add it to yet). */
  startFirst: 'Send your first message, then attach the job description.',
  /** NEW: the busy line while a file uploads. */
  uploading: (name: string) => `Uploading ${name}…`,
  /** NEW: the attachment notice's size line. */
  chars: (n: number) => `${n.toLocaleString('en-US')} characters`,
  /** NEW (coordinator's wording): when the server cut the text. */
  truncated: 'first 100,000 characters kept',
  /** NEW: stop an upload. */
  cancel: 'Cancel upload',
});

/**
 * Pasted pictures (M047). The refusals are copied EXACTLY from the server (app/api/src/lib/hiku/picture-messages.ts
 * `HIKU_PICTURE_TEXT`), so a refusal before any request and the server's own read the same.
 */
export const HIKU_PICTURE_TEXT = Object.freeze({
  // server: unsupported
  unsupported: 'I can look at PNG, JPEG or WebP pictures.',
  // server: tooLarge
  tooLarge: 'That picture is over 3.5 MB, even after shrinking it. Try a smaller screenshot.',
  // server: infected
  infected: "That picture didn't pass the virus check, so I didn't keep it.",
  // server: notScanned
  notScanned: "I couldn't check that picture for viruses right now, so I didn't keep it. Try again in a few minutes.",
  // server: tooMany
  tooMany: 'You can send up to 4 pictures with one message.',
  // server: tooManyWaiting
  tooManyWaiting: 'There are already several pictures waiting in this chat. Send your message first.',
  // server: tooMuch
  tooMuch: 'Those pictures are too big together. Send fewer or smaller ones.',
  // server: notFound
  notFound: 'One of those pictures is no longer here. Add it again.',
  // server: archived
  archived: 'This chat is archived. Start a new chat to add a picture.',
  // server: unavailable
  unavailable: 'Pictures are not available right now.',
  /** NEW: a message's picture was removed (a candidate erasure) or cannot be read. */
  gone: 'This picture is no longer available.',
  /** NEW: the browser could not read the file as a picture. */
  unreadable: "I couldn't read that picture. Try another one.",
  /** NEW: 429 on an upload or a read. */
  tooManyRequests: 'Too many requests just now. Try again in a bit.',
  /** NEW: any other failure of an upload. */
  failed: 'The picture was not added. Try again.',
  /** NEW: the busy line while pictures are made ready. */
  preparing: 'Getting your picture ready…',
  /** NEW: status after a picture is ready. */
  added: (n: number, total: number) => `Picture ${n} of ${total} added.`,
  /** NEW: status after one is removed. */
  removed: 'Picture removed.',
  /** NEW: accessible names. */
  thumbnailName: (n: number, total: number) => `Picture ${n} of ${total}`,
  removeName: (n: number, total: number) => `Remove picture ${n} of ${total}`,
  openName: (n: number, total: number) => `Open picture ${n} of ${total}`,
  groupName: 'Pictures to send',
  sentGroupName: 'Pictures in this message',
  /** NEW: the first message of a new chat is pictures only: its bubble while the chat is made. */
  startingLabel: (n: number) => (n === 1 ? '1 picture' : `${n} pictures`),
  /** NEW: while a message's picture loads, and when it cannot. */
  loading: 'Loading picture…',
  notLoaded: 'This picture is no longer available.',
  /** NEW: the larger view. */
  viewTitle: (n: number, total: number) => `Picture ${n} of ${total}`,
  /** NEW: the picture button's description. */
  attachHint: 'PNG, JPEG or WebP, up to 4 per message. You can also paste or drop them.',
  /** NEW: the drop target's caption. */
  dropHere: 'Drop pictures here',
});

/** The body of a message that holds pictures and no words (server: picture-messages.ts `HIKU_PICTURES_ONLY_BODY`). */
export const HIKU_PICTURES_ONLY_BODY = '(Pictures only, no text.)';

/** The report's "not available" value (report-messages.ts `HIKU_REPORT_NOT_AVAILABLE`): shown muted. */
export const HIKU_REPORT_NOT_AVAILABLE = 'not available';

/**
 * The digest's wording, copied EXACTLY from the server (report-messages.ts `HIKU_DIGEST_TEXT`): the card
 * draws one line per item only when the message body holds exactly these sentences, else the body as given.
 */
export const HIKU_DIGEST_TEXT = Object.freeze({
  opening: 'Today so far:',
  items: Object.freeze({
    dialler_halted: "Christy's calling is halted.",
    ashby_operations_failed: '{n} Ashby Live Jobs operations have failed.',
    appointments_overdue: '{n} Christy callbacks are overdue.',
    hiku_actions_unresolved: '{n} of my confirmed actions still have an unclear outcome.',
  }),
  closing: 'Ask me for details.',
});

/**
 * The server's sentence for an `already_done` confirm (go-live-messages.ts `HIKU_GO_LIVE_TEXT.alreadyLive` /
 * `alreadyPaused`), by the answer's `code`. The confirm answer carries the code but no sentence (the
 * server posts the sentence as the turn's closing notice), so the card shows the copy.
 */
export const HIKU_ALREADY_DONE_TEXT: Readonly<Record<string, string>> = Object.freeze({
  already_live: 'That job is already live.',
  already_paused: 'That job is already paused.',
});

/**
 * The halt card's escalation line (dialler-messages.ts `HIKU_DIALLER_LINES.pauseEscalate`): when the server
 * puts it first, the line after it ("This stops new calls for every job at once…") is decisive too.
 */
export const HIKU_HALT_ESCALATE_LINE = 'Calling is already halted; this raises the reason in force, so only that reason can clear it.';

/** The server's progress line for a linked agent that no longer exists (setup-messages.ts HIKU_PROGRESS_TEXT.agentMissing). */
export const HIKU_AGENT_MISSING = 'Agent not found';

/**
 * Starter cards on the home view (owner ruling R68: the companion's four). Lexy's AI screening round stays
 * one tap away through the composer's chip. `hint` and `prefill` are NEW wording.
 */
export const HIKU_STARTERS = Object.freeze([
  {
    title: 'Who did Christy select today?',
    hint: "Today's TA screening verdicts, with names.",
    prefill: 'Who did Christy select today?',
    kind: null,
  },
  {
    title: 'Who should I call first?',
    hint: 'The strongest candidates waiting for you.',
    prefill: 'Who should I call first?',
    kind: null,
  },
  {
    title: 'Create a screening agent from a JD',
    hint: 'Christy calls, asks your questions and scores the answers.',
    prefill: 'Create a screening agent for ',
    kind: 'setup_christy' as const,
  },
  {
    title: 'How are my agents doing this week?',
    hint: 'Calls, connect rate and verdicts, with what changed.',
    prefill: 'How are my agents doing this week?',
    kind: null,
  },
] as ReadonlyArray<{ title: string; hint: string; prefill: string; kind: 'setup_christy' | 'setup_lexy' | null }>);

/** The design's sentence for a refused send, by the API's code. */
export function refusalText(code: HikuRefusalCode | string | null | undefined): string | null {
  switch (code) {
    case 'busy_conversation':
      return HIKU_COPY.busyConversation;
    case 'busy_user':
      return HIKU_COPY.busyUser;
    case 'queue_full':
      return HIKU_COPY.queueFull;
    case 'user_daily_limit':
      return HIKU_COPY.userDailyLimit;
    case 'global_daily_limit':
      return HIKU_COPY.globalDailyLimit;
    case 'usage_limit':
    case 'allowance_stop':
    case 'overage':
      return HIKU_COPY.usageLimit;
    case 'invalid_request':
      return HIKU_COPY.invalidRequest;
    case 'login_expired':
      return HIKU_COPY.loginExpired;
    case 'model_unavailable':
      return HIKU_COPY.modelUnavailable;
    case 'halted':
      return HIKU_COPY.switchedOff;
    default:
      return null;
  }
}

/** Refusals that stop every new message until something changes (the composer stays off for the visit). */
export const STICKY_REFUSALS: ReadonlySet<string> = new Set([
  'halted',
  'login_expired',
  'model_unavailable',
  'usage_limit',
  'allowance_stop',
  'overage',
  'user_daily_limit',
  'global_daily_limit',
]);

/**
 * Reply feedback: the thumbs under each Hiku reply (owner's item "4"). The disclosure is the one sentence that
 * says where a rating goes; it sits beside the buttons (and is read with them) and again at the note box.
 */
export const HIKU_FEEDBACK_TEXT = Object.freeze({
  groupLabel: 'Rate this reply',
  helpfulLabel: 'Mark this reply as helpful',
  notHelpfulLabel: 'Mark this reply as not helpful',
  helpfulTip: 'Helpful',
  notHelpfulTip: 'Not helpful',
  disclosure: 'Your rating, with this question and answer, is shared with HIKU admins to improve Hiku.',
  markedHelpful: 'Marked as helpful.',
  markedNotHelpful: 'Marked as not helpful.',
  cleared: 'Rating removed.',
  noteSaved: 'Note saved.',
  noteLabel: 'What was wrong?',
  noteHint: 'Optional. Up to 500 characters.',
  noteSave: 'Save',
  noteSkip: 'Skip',
  noteMax: 500,
  failed: 'Your rating was not saved. Try again.',
  noteFailed: 'Your note was not saved. Try again.',
});
