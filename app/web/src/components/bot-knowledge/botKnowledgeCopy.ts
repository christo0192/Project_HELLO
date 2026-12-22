/**
 * Bot knowledge (M057): every word the page shows, in one place. Plain words for recruiters: no codes,
 * no engineering terms. Components import from here so a wording change is one edit.
 */
import type {
  KnowledgeBlockReason,
  KnowledgeBot,
  KnowledgeHeading,
  KnowledgeRevision,
  KnowledgeTopic,
  KnowledgeTryRequest,
} from '../../lib/bot-knowledge-types';

export const HEADINGS: readonly KnowledgeHeading[] = [
  'pay',
  'location',
  'timings',
  'the_call',
  'the_interview',
  'after',
  'company',
  'other',
];

export const HEADING_LABELS: Readonly<Record<KnowledgeHeading, string>> = {
  pay: 'Pay',
  location: 'Location and office',
  timings: 'Timings',
  the_call: 'The phone call',
  the_interview: 'The interview',
  after: 'After the interview',
  company: 'Company',
  other: 'Other',
};

export const HEADING_HINTS: Readonly<Record<KnowledgeHeading, string>> = {
  pay: "Write the pay exactly as candidates may be told it, for example 'Fixed pay is 3.5 to 5 LPA plus monthly incentives.' The bot sends it word for word, only when an admin allows pay.",
  the_call: "Christy only. For example 'The phone call takes about 10 minutes.'",
  the_interview: "Lexy only. For example 'The interview is in English and takes about 20 minutes.'",
  location: 'Facts a candidate can read, in plain words.',
  timings: 'Facts a candidate can read, in plain words.',
  after: 'Facts a candidate can read, in plain words.',
  company: 'Facts a candidate can read, in plain words.',
  other: 'Facts a candidate can read, in plain words.',
};

export const BOT_LABELS: Readonly<Record<KnowledgeBot, string>> = {
  christy: 'Christy',
  lexy: 'Lexy',
  both: 'Christy and Lexy',
};

export const TOPIC_LABELS: Readonly<Record<KnowledgeTopic, string>> = {
  salary: 'Pay',
  location: 'Location and office',
  work_hours: 'Timings',
  job_details: 'About the job',
  company: 'Company',
  interview: 'The interview',
  booking: 'Booking',
  process: 'What happens next',
  other: 'Other',
};

/** The save-time refusals, word for word as the spec gives them (the API sends the same lines). */
export const BLOCK_MESSAGES: Readonly<Record<Exclude<KnowledgeBlockReason, 'wrong_heading'>, string>> = {
  money: 'This mentions money. Pay can only go under the Pay heading.',
  money_shorthand: 'This looks like a pay figure (for example 4.5L, 6 LPA, 20% or OTE). Pay can only go under the Pay heading.',
  promise: 'This promises something (a job, an offer, a call or a reply from someone). The bots never promise anything.',
  results: 'This talks about selection or results. The bots never say who is selected or when results come.',
  contact: 'Remove the email address or phone number. The bots never share contact details.',
  link: 'Remove the link or web address. An admin sets the official website in Settings, and the bot sends it itself.',
  person_name: "Remove the person's name. The bots never name someone on the team.",
  to_the_bot: "Write facts a candidate can read, not instructions for the bot (for example not 'tell candidates' or 'ignore').",
  source: "Do not say where candidates' details come from (job sites or referrals).",
};

export function blockMessage(reason: KnowledgeBlockReason, heading: KnowledgeHeading): string {
  if (reason === 'wrong_heading') {
    return heading === 'the_interview' ? "'The interview' is for Lexy only." : "'The phone call' is for Christy only.";
  }
  return BLOCK_MESSAGES[reason] ?? 'This text cannot be saved. Change it and try again.';
}

export const COPY = {
  title: 'Bot knowledge',
  subtitle: 'What Christy and Lexy know when they chat with candidates on WhatsApp.',
  badgeOn: 'On: the bots use live knowledge (nothing changes until an item is live)',
  badgeOff: 'Off: the bots use the job description and built-in facts only',
  changeInSettings: 'Change in Settings',
  notReady: 'Not ready yet: the database update for this page is not applied.',
  loadFailed: 'Could not load Bot knowledge. Try again.',
  loading: 'Loading Bot knowledge…',
  notArmed: 'Bot knowledge is switched off on this server.',
  // Knowledge tab
  addKnowledge: 'Add knowledge',
  botFilter: 'Bot',
  jobFilter: 'Job',
  allJobs: 'All jobs',
  allBots: 'All',
  showArchived: 'Show archived',
  payNotCounted: 'Pay is sent by code and is not counted.',
  meterFull: 'Full: make something else not live first.',
  noMatch: 'Nothing here for this bot and job.',
  listFailed: 'Could not load the knowledge. Try again.',
  listLoading: 'Loading knowledge…',
  emptyIntro:
    'The bots only know the job description and their built-in facts. Start with what candidates asked most in our tests:',
  needsAdminNote: 'Only an admin can make pay or all-jobs knowledge live.',
  // Editor
  editorAdd: 'Add knowledge',
  editorEdit: 'Edit knowledge',
  headingField: 'Heading',
  botField: 'Which bot',
  jobField: 'Which jobs',
  allJobsNeedsAdmin: 'An admin makes all-jobs knowledge live.',
  questionField: 'How candidates ask it (optional)',
  bodyField: 'Text',
  saveDraft: 'Save draft',
  saveAndLive: 'Save and make live',
  cancel: 'Cancel',
  saved: 'Saved as a draft. Not live yet.',
  savedLiveChanges: 'Saved. The bots keep using the live text until you make these changes live.',
  madeLive: 'Live. The bots use it from their next reply.',
  alreadyLive: 'Already live. Nothing changed.',
  conflict: 'Someone changed this while you were editing. Reload to see their version.',
  forbiddenScope: 'Only an admin can make pay or all-jobs knowledge live.',
  tooBig: 'Too much for one job. Shorten or archive something before making it live.',
  checking: 'Checking the text…',
  checkFailed: 'The text could not be checked just now. It is checked again when you save.',
  // Teach tab
  teachNote: "Christy's questions are listed under Other. Pick the right heading when you answer.",
  teachEmpty:
    'No unanswered questions in the last 30 days. When a candidate asks something the bots cannot answer, it appears here.',
  teachFailed: 'Could not load the questions. Try again.',
  teachLoading: 'Loading questions…',
  answerThis: 'Answer this',
  showWords: 'Show what they wrote',
  hideWords: 'Hide what they wrote',
  notForBot: 'Not for the bot',
  dismissTitle: 'Hide this question?',
  dismissBody: 'It leaves this list. The bots are not changed.',
  dismissConfirm: 'Hide question',
  dismissed: 'Question hidden. The bots are not changed.',
  wordsTitle: 'What the candidate wrote',
  wordsNote: 'Names, numbers, emails and links are hidden. Nothing here is copied into the knowledge.',
  wordsLoading: 'Loading what they wrote…',
  wordsFailed: 'Could not load what they wrote. Try again.',
  wordsNone: 'There are no words saved for this question.',
  // Try it
  tryBanner: 'Test only. Nothing is sent on WhatsApp. Do not paste real candidate messages.',
  tryEmpty: 'Ask anything a candidate might ask. Replies use your choice of drafts or live knowledge.',
  tryFirst: '(The first message goes here.)',
  tryThinking: 'Thinking...',
  tryTooMany: 'Too many tries in a short time. Wait a minute and try again.',
  tryFailed: 'That try did not work. Try again.',
  tryPlaceholder: 'Type as a candidate',
  trySend: 'Send',
  tryStartAgain: 'Start again',
  tryNoKnowledge: 'No knowledge used',
  tryPayLine: 'Pay line sent by the system',
  tryWebsite: 'Website sent by the system',
  tryWouldList: 'Would be listed in Teach the bot',
  tryAddedBySystem: 'Added by the system:',
  // History
  historyEmpty: 'No changes yet.',
  historyFailed: 'Could not load the history. Try again.',
  historyLoading: 'Loading history…',
  loadMore: 'Load more',
  restoreText: 'Restore this text',
  restoreTitle: 'Restore this text as a draft?',
  restoreBody: 'The live text does not change until someone makes it live. Settings are not changed.',
  restoreConfirm: 'Restore as draft',
  restored: 'Text restored as a draft. Not live yet.',
  // Settings
  settingsOn: 'Bot knowledge on',
  settingsPay: 'Bots may send pay',
  settingsTa: 'Let TAs use this page',
  settingsWebsite: 'Official website',
  settingsWebsiteNote:
    'The bots never type this address. When a candidate asks, the bot sends one fixed line with it.',
  settingsWebsiteError: 'Enter a full https address, for example https://www.example-hiring.test',
  settingsConflict: 'Someone changed the settings. Reload to see them.',
  settingsSaved: 'Settings saved.',
  legalNote:
    "Tell Legal before you make knowledge live: what staff write here reaches candidates through the bot's AI provider.",
} as const;

export const STARTERS: ReadonlyArray<{ question: string; heading: KnowledgeHeading }> = [
  { question: "What happens after Christy's call?", heading: 'after' },
  { question: 'How long is the call, and what will she ask?', heading: 'the_call' },
  { question: 'What language is the interview in?', heading: 'the_interview' },
  { question: 'When will I hear back?', heading: 'after' },
  { question: 'Is this a real company? Is the booking link genuine?', heading: 'company' },
  { question: 'Is my notice period ok?', heading: 'other' },
  { question: 'What is the salary?', heading: 'pay' },
  { question: 'Where exactly is the office?', heading: 'location' },
];

export const HISTORY_ACTION_WORDS: Readonly<Record<KnowledgeRevision['action'], string>> = {
  create: 'added',
  edit: 'edited',
  make_live: 'made live',
  archive: 'archived',
  restore: 'restored text in',
};

export const CHRISTY_SITUATIONS: ReadonlyArray<{ value: NonNullable<KnowledgeTryRequest['christy_situation']>; label: string }> = [
  { value: 'warm_before_call', label: 'Warm, before the call' },
  { value: 'cold_waiting', label: 'Cold, waiting for Yes' },
  { value: 'cold_said_yes', label: 'Cold, said Yes' },
];

export const LEXY_SITUATIONS: ReadonlyArray<{ value: NonNullable<KnowledgeTryRequest['lexy_status']>; label: string }> = [
  { value: 'not_booked', label: 'Not booked' },
  { value: 'booked', label: 'Booked' },
  { value: 'interviewed', label: 'Interviewed' },
];

export const TRY_CHIPS: readonly string[] = [
  'What is the salary?',
  'Is this real?',
  'How long is the call?',
  'Can I do it in Hindi?',
  'When will I hear back?',
];

/** Plain words for a dropped sentence's filter code (the API sends the same lines in `message`). */
export const DROPPED_REASONS: Readonly<Record<string, string>> = {
  filter_money: 'Money not written under Pay',
  filter_link: 'A web address',
  filter_contact: 'Contact details',
  filter_promise: 'A promise',
  filter_offer: 'An offer to check or pass it on',
  filter_call_fact: 'A fact about the call that is not written anywhere',
  filter_unapproved_fact: 'A fact that is not written anywhere',
  filter_time: 'A time that is not written anywhere',
  filter_call_promise: 'A promise to call',
  filter_caller: 'Says someone else calls',
  filter_screening: 'A screening question',
  filter_human: 'Claims to be a person',
  filter_source: 'Says where the details came from',
  filter_leak: 'Talks about its own rules',
  filter_gender: "Assumes the candidate's gender",
  filter_booking_claim: 'Claims a booking it cannot see',
  filter_long: 'Too long',
};

export function droppedReasonLine(reason: string): string {
  return DROPPED_REASONS[reason] ?? 'Not allowed';
}

/** "1,200" style figures. */
export function figure(n: number): string {
  return Math.max(0, Math.round(n)).toLocaleString('en-US');
}
