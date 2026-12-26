/**
 * Sources (M067): every word the tab shows, in one place. Short, plain words for recruiting staff: no codes,
 * no engineering terms. `botSourcesCopy.test.ts` guards the wording and that every code has words.
 */
import type { SourceBot, SourceKind } from '../../lib/bot-sources-types';
import type { SourceView } from '../../lib/bot-sources';
import type { StatusTone } from '../design';
import { figure } from './botKnowledgeCopy';

export const KIND_WORDS: Readonly<Record<SourceKind, string>> = {
  link: 'Web page',
  pdf: 'PDF',
  word: 'Word file',
  html: 'Saved web page',
};

export const VIEW_WORDS: Readonly<Record<SourceView, { label: string; tone: StatusTone }>> = {
  waiting: { label: 'Waiting to be read', tone: 'info' },
  reading: { label: 'Reading', tone: 'info' },
  failed: { label: 'Could not be read', tone: 'danger' },
  needs_review: { label: 'Needs review', tone: 'warning' },
  live: { label: 'Live', tone: 'success' },
  ready: { label: 'Ready (sources are off)', tone: 'neutral' },
  page_changed: { label: 'Page changed', tone: 'warning' },
  job_removed: { label: 'Not used: job no longer set up', tone: 'warning' },
  archived: { label: 'Archived', tone: 'neutral' },
  unknown: { label: 'Open to see more', tone: 'neutral' },
};

/** A file does not change by itself: somebody added a new copy. */
export function viewWords(view: SourceView, kind: SourceKind): { label: string; tone: StatusTone } {
  if (view === 'page_changed' && kind !== 'link') return { label: 'New copy to review', tone: 'warning' };
  return VIEW_WORDS[view];
}

/** After "Held back: " and "Locked: ". */
export const HELD_WORDS: Readonly<Record<string, string>> = {
  money: 'mentions money, a fee or a bond',
  promise: 'sounds like a promise',
  results: 'talks about selection or results',
  contact: 'phone number, email or another way to make contact',
  link: 'web address',
  person_name: 'names a person to contact',
  to_the_bot: 'tells the bot what to do',
  source: "says where candidates' details come from",
  not_judged: 'not checked yet',
  jobs_differ: 'jobs differ. Write a note for this job, or add this source for one job',
  unfair: 'asks for a gender, age or family status',
  hidden_characters: 'has hidden characters in it',
};

export function heldWords(reason: string | null | undefined): string {
  return (reason && Object.hasOwn(HELD_WORDS, reason) ? HELD_WORDS[reason] : undefined) ?? 'candidates should not be told this';
}

/** Why a reading failed and what to do about it. `{host}` is the other site's name. */
export const READ_WORDS: Readonly<Record<string, string>> = {
  refused_address: 'We cannot open this address. Use a full public address that starts with https.',
  other_site: 'This address leads to another site ({host}). Add that address instead.',
  login_needed: 'This page needs a login. Save it as a PDF and upload it.',
  not_found: 'The site says this page does not exist. Check the address. If it opens in your browser, save it as a PDF and upload it.',
  no_such_site: 'We found no site at this address. Check the spelling and add it again.',
  site_refused: 'This site does not let us read the page. Save it as a PDF and upload it.',
  site_error: 'The site did not answer properly. Try again later.',
  too_slow: 'The page took too long to open. Try again later.',
  too_big: 'Too big: 5 MB for a page, 10 MB for a file.',
  wrong_type: 'We can read web pages, PDF and Word (.docx) files only.',
  password_protected: 'This file has a password. Save it without one and upload it again.',
  unreadable: 'We could not open this file. Save it again as a PDF and upload it.',
  no_text: 'This page has almost no text we can read. Save it as a PDF and upload it.',
  no_text_pdf: 'This PDF has only pictures. Upload one with real text.',
  infected: 'The virus check did not pass this file. It was not kept.',
  scan_unavailable: 'The virus check is not available now. Try again later.',
  scan_busy: 'The virus check is busy. Try again in a few minutes.',
  interrupted: 'The upload was interrupted. Add the file again.',
  read_error: 'Something went wrong on our side. Try again.',
};

/** Fixed addresses and files: reading the same thing again cannot help, so the button is not "Try again". */
const NEW_FILE_HELPS: ReadonlySet<string> = new Set(['login_needed', 'site_refused', 'no_text', 'too_big', 'wrong_type', 'refused_address', 'other_site']);

export function readWords(code: string | null | undefined, kind: SourceKind, host?: string | null): string {
  if (code === 'interrupted' && kind === 'link') return 'The reading was interrupted. Try again.';
  if (code === 'other_site' && !host) return 'This address leads to another site. Add the address of that page instead.';
  if (code === 'no_text' && kind !== 'link') return 'We found almost no text in this file. Upload one with real text.';
  if (code === 'too_big') return kind === 'link' ? 'This page is over 5 MB, the most we can read. Save it as a PDF and upload it.' : 'This file is over 10 MB, the most we can read.';
  const line = (code && Object.hasOwn(READ_WORDS, code) ? READ_WORDS[code] : undefined) ?? READ_WORDS.read_error;
  return line.replace('{host}', host ?? '');
}

/** May pressing "Try again" on this link help? (Otherwise the reason says what to add instead.) */
export function tryAgainHelps(code: string | null | undefined): boolean {
  return !code || !NEW_FILE_HELPS.has(code);
}

/** "<name> <words>, <when>". */
export const EVENT_WORDS: Readonly<Record<string, string>> = {
  add: 'added it',
  read_again: 'asked to read it again',
  read: 'read the text',
  read_failed: 'could not read it',
  page_changed: 'found new text',
  check_failed: 'could not check the page',
  edit_live: 'started to change sections',
  make_live: 'made it live',
  keep_old: 'kept the old text',
  job_set: 'chose the job',
  archive: 'archived it',
  restore: 'restored it',
  delete: 'deleted it',
  enabled_on: 'switched sources on',
  enabled_off: 'switched sources off',
};
const EVENTS_BY_HIKU: ReadonlySet<string> = new Set(['read', 'read_failed', 'page_changed', 'check_failed']);

export function eventWords(action: string): string {
  return (Object.hasOwn(EVENT_WORDS, action) ? EVENT_WORDS[action] : undefined) ?? 'changed it';
}

export function eventWho(action: string, name: string | null): string {
  return name ?? (EVENTS_BY_HIKU.has(action) ? 'HIKU' : 'Someone');
}

export const botWords = (bot: SourceBot): string => (bot === 'both' ? 'Christy and Lexy' : bot === 'lexy' ? 'Lexy' : 'Christy');
const s = (bot: SourceBot) => (bot === 'both' ? '' : 's');
const plural = (n: number, one: string, many = `${one}s`) => `${figure(n)} ${n === 1 ? one : many}`;

export const SOURCES_COPY = {
  tab: 'Sources',
  title: 'Sources',
  intro: 'Web pages and files the bots can answer from. The bots use a source only after you read it and press Make live.',
  rules: 'Pay is never answered from a source. Your notes in Knowledge win over a source.',
  /** S7: in the review and the open view of a source for all jobs, never of one for one job. */
  allJobsRule:
    'This source is for all jobs. The bots do not use it for working hours, shifts, place of work, weekly offs, notice period or training length. Write a note for the job, or add the source for one job.',
  notDeployed: 'Sources are not available yet.',
  switchedOff: 'Sources are not open just now. Ask an admin if you need them.',
  adminsOnly: 'Only an admin can use sources.',
  listLoading: 'Loading sources…',
  listFailed: 'Could not load the sources. Try again.',
  openLoading: 'Loading this source…',
  openFailed: 'Could not load this source. Try again.',
  // The switch
  switchLabel: 'Bots may answer from sources',
  switchOnLine: 'On: from their next reply, Christy and Lexy can answer from every live source.',
  switchOffLine: 'Off: the bots use no source. You can still add, read and review sources. Candidates notice nothing.',
  switchHeldLine: 'This is on, but Bot knowledge is off in Settings, so the bots use no source.',
  openSettings: 'Open Settings',
  switchOnTitle: 'Let the bots answer from sources?',
  switchHeldBody: 'Bot knowledge is off in Settings, so the bots still use no source until you switch that on too.',
  switchOnConfirm: 'Switch on',
  switchOffTitle: 'Stop the bots answering from sources?',
  switchOffBody: 'They stop with their next reply. Nothing is deleted: live sources wait as Ready until you switch this on again.',
  switchOffConfirm: 'Switch off',
  switchedOnDone: 'Sources are on.',
  switchedOnHeld: 'Sources are on, but the bots use none until Bot knowledge is on in Settings.',
  switchedOffDone: 'Sources are off. The bots stop using them from their next reply.',
  switchLegal: "Check with Legal first: the text of a live source goes to the bots' AI provider and can reach candidates.",
  // List
  addLink: 'Add link',
  uploadFile: 'Upload file',
  showArchived: 'Show archived',
  empty: 'No sources yet.',
  emptyHint: 'Add a web page or a file. The bots use it only after you press Make live.',
  allArchived: 'Every source is archived.',
  allArchivedHint: 'Show archived to see them and restore what you need.',
  open: 'Open',
  review: 'Review',
  readAgain: 'Read again',
  tryAgain: 'Try again',
  newCopy: 'Upload a new copy',
  archive: 'Archive',
  restore: 'Restore',
  remove: 'Delete',
  changeJob: 'Choose another job',
  chooseJob: 'Choose the job again',
  jobRemoved: 'This job is no longer set up. Choose the job again.',
  jobRemovedLive: 'This job is no longer set up, so the bots do not use this source. Choose the job again.',
  waitingLine: 'Other sources are read first. You can leave this page.',
  readingLine: 'This can take a few minutes. You can leave this page.',
  readingAgain: 'Reading it again',
  waitingAgain: 'Waiting to be read again',
  oldTextStays: 'The text you have stays as it is until then.',
  changedInUse: 'The bots still use the old text.',
  changedNotInUse: 'The old text stays until you make the new text live.',
  editsWaiting: 'You have changes to the sections that are not live yet.',
  lastReadFailed: 'The last reading did not work.',
  textStays: 'The text you have is still there.',
  // Add
  addLinkTitle: 'Add a web page',
  addFileTitle: 'Upload a file',
  urlField: 'Web address',
  urlHint: 'Only this one page is read. If a site has an India page, add that address (for example one ending in /in).',
  urlMissing: 'Enter the web address of the page.',
  fileField: 'File',
  fileHint: 'PDF, Word (.docx) or a saved web page (.html), up to 10 MB.',
  chooseFile: 'Choose a file',
  chooseOther: 'Choose another file',
  noFile: 'No file chosen',
  fileMissing: 'Choose a file.',
  fileWrongType: 'We can read PDF, Word (.docx) and saved web pages (.html) only.',
  fileEmpty: 'This file is empty. Choose another one.',
  fileTooBig: 'This file is over 10 MB, the most we can read.',
  fileNotKept: 'We keep the text, not the file.',
  /** S35 */
  fileColumns: 'Check PDFs with columns carefully: lines from two columns can be mixed.',
  nameField: 'Name (optional)',
  nameHintLink: 'If you leave this empty, we use the name of the site.',
  nameHintFile: 'If you leave this empty, we use the name of the file.',
  botField: 'Which bot?',
  jobField: 'Which job?',
  jobPlaceholder: 'Choose a job, or all jobs',
  jobMissing: 'Choose a job, or all jobs.',
  jobPlaceholderOne: 'Choose a job',
  jobMissingOne: 'Choose a job.',
  allJobs: 'All jobs',
  allJobsNote:
    'The bots do not use a source for all jobs for working hours, shifts, place of work, weekly offs, notice period or training length. For those, choose one job.',
  cancel: 'Cancel',
  addLinkConfirm: 'Add link',
  addFileConfirm: 'Upload file',
  sending: 'Sending…',
  duplicate: 'This page is already in the list for this bot and job.',
  openIt: 'Open it',
  copyTitle: 'Upload a new copy',
  copyBody: 'Its text waits for your review. The bots keep the text they have until you make the new one live.',
  // Job
  jobTitle: 'Which job is this source for?',
  jobBody: 'The bots use it for this job only, after you make it live.',
  jobAllNote: 'To use a source for all jobs, add it again and choose all jobs.',
  jobConfirm: 'Save job',
  jobSaved: 'Job saved. Review the source, then make it live.',
  jobSavedReadAgain: 'Job saved. Press Read again to get back lines that were held back only because jobs differ.',
  // Review
  back: 'All sources',
  reminder: 'Please read each section. Candidates can be told anything that is on.',
  onlyHeld: 'Only sections with held lines',
  noneHeld: 'No section has held lines.',
  heldBack: 'Held back',
  heldRest: 'Switch this on only if the rest is still true without the lines that were held back.',
  hiddenBadge: 'May be hidden on the page',
  hiddenNote: 'Visitors may not see this text on the page. Check that it is right before you switch it on.',
  // The second check of a page (ruling S39).
  jobToJobBadge: 'Says something that differs from job to job',
  interviewBadge: 'Says what happens in an interview',
  interviewNote: 'Ask the hiring team if this is right before you switch it on. Candidates can be told it as it stands here.',
  notCheckedBadge: 'Not checked yet, read it yourself',
  notCheckedNote: 'The second check has not looked at this section. Switch it on only if it says nothing about pay, promises, interviews, or the hours and place of one job.',
  mustCheckBadge: 'Not checked yet',
  mustCheckNote: 'This section stays off until it is checked. Press Read again for a page, or Upload a new copy for a file, to have it checked.',
  newBadge: 'New',
  changedBadge: 'Changed',
  lockedBadge: 'Cannot be used',
  allHeld: 'Every line here was held back, so this section stays off.',
  writeNote: 'Write a note in Knowledge if candidates should know this.',
  on: 'On',
  off: 'Off',
  newOrChanged: 'New or changed',
  sameAsBefore: 'Same as before',
  gone: 'No longer on the page:',
  newText: 'New text',
  yourChanges: 'Your changes',
  textNow: 'Text in use now',
  textNowOff: 'Old text',
  whichText: 'Which text to show',
  changeSections: 'Change sections',
  makeLive: 'Make live',
  keepOld: 'Keep the old text',
  discard: 'Discard changes',
  saving: 'Saving…',
  nothingOn: 'No section is on. Switch on at least one to make this live.',
  jobFirst: 'Choose the job again before you make this live.',
  lastChanges: 'Last changes',
  noChanges: 'No changes yet.',
  thisWouldMake: 'Live with this source: ',
  fullest: 'Fullest: ',
  overWords: 'Over the limit',
  // Questions before a change
  makeLiveTitle: 'Make this source live?',
  keepOldTitle: 'Keep the old text until the next change?',
  keepOldFileTitle: 'Keep the old text?',
  discardTitle: 'Discard your changes?',
  discardBody: 'The sections go back to how they are now. The live text does not change.',
  archiveTitle: 'Archive this source?',
  archiveInUse: 'The bots stop using it from their next reply. To bring it back, tick Show archived and press Restore.',
  archiveNotInUse: 'It leaves the list. To bring it back, tick Show archived and press Restore.',
  restoreTitle: 'Restore this source?',
  restoreBody: 'It comes back to the list. The bots use it only after somebody reads it and makes it live.',
  deleteTitle: 'Delete this source for good?',
  deleteBody: 'Its text, name and address are deleted. You cannot undo this.',
  deleteConfirm: 'Delete for good',
  // Done
  added: 'Added. We are reading it now. You can leave this page.',
  copyAdded: 'Uploaded. We are reading the new copy now. You can leave this page.',
  readingStarted: 'We are reading it again. You can leave this page.',
  madeLive: 'Live. The bots can use it from their next reply.',
  madeReady: 'Ready. The bots use it once sources are switched on.',
  keptOld: 'Old text kept. You see this again when the page changes once more.',
  keptOldFile: 'Old text kept. The new copy is gone.',
  discarded: 'Changes discarded. The live text did not change.',
  editing: 'You can change the sections now. The bots keep the live text until you press Make live.',
  archived: 'Archived. The bots stop using it from their next reply.',
  archivedNotInUse: 'Archived.',
  restored: 'Restored. It is not live.',
  deleted: 'Deleted.',
  // Faults
  conflict: 'Somebody else changed this source a moment ago. We loaded it again. Please check it, then try again.',
  switchConflict: 'Somebody else changed this switch a moment ago. We loaded it again.',
  readDuring: 'The page was read again. Please look at the new text.',
  alreadyLive: 'Somebody already made this text live. We loaded it again.',
  locked: 'This section cannot be switched on. Write a note in Knowledge if candidates should know this.',
  busy: 'This source is being read just now. Wait until that is done.',
  queueFull: 'Other sources are being read. Try again in a few minutes.',
  stateArchived: 'This source is archived. Restore it first.',
  stateChanged: 'This is no longer possible for this source. We loaded it again.',
  stateLive: 'The job of a live source cannot be changed. Add the source again for the other job.',
  jobGone: 'That job is no longer set up. Choose another job.',
  sourceGone: 'This source is no longer there.',
  tooManyReads: 'You can add or read again 10 sources in an hour. Wait a while and try again.',
  tooManyChanges: 'Too many changes in a short time. Wait a minute and try again.',
  notReached: 'HIKU could not be reached. Check your connection and try again.',
  unavailable: 'Sources are not available just now. Try again in a minute.',
  badRequest: 'HIKU could not use this. Check what you entered and try again.',
  failed: "That didn't go through. Try again in a moment.",
} as const;

/** "Switch on": what goes on when the switch goes on. */
export function switchOnBody(live: number): string {
  return live === 0
    ? 'No source is live yet, so nothing changes until you make one live.'
    : `Christy and Lexy can answer from ${plural(live, 'live source')} from their next reply.`;
}

export function openCountLine(open: number, max: number): string {
  if (open >= max) return `${figure(open)} of ${figure(max)} sources, the most allowed. Archive one to add another.`;
  return `${figure(open)} of ${figure(max)} sources`;
}

/** "31 sections, 7,716 characters". */
export function eventNumbers(on: number, chars: number): string {
  return `${plural(on, 'section')}, ${plural(chars, 'character')}`;
}

/** "31 of 32 sections on, 7,716 characters". */
export function countsLine(on: number, sections: number, chars: number): string {
  return `${figure(on)} of ${plural(sections, 'section')} on, ${plural(chars, 'character')}`;
}

export function heldLine(held: number): string | null {
  return held === 0 ? null : `${plural(held, 'line')} held back.`;
}

export function onlyHeldLabel(sections: number): string {
  return `${SOURCES_COPY.onlyHeld} (${figure(sections)})`;
}

export function moreHeldLabel(all: number): string {
  return `Show all ${figure(all)} held lines`;
}
export const fewerHeldLabel = 'Show fewer held lines';

export function cutLine(sections: number, kind: SourceKind): string {
  return `This ${kind === 'link' ? 'page' : 'file'} is long. Only the first ${plural(sections, 'section')} are kept.`;
}

/** Whose text it is: a named job, every job, or (when some jobs have sources of their own) the others. */
export function poolWho(bot: 'christy' | 'lexy', job: string | null, othersHaveOwn: boolean): string {
  return `${botWords(bot)}, ${job ?? (othersHaveOwn ? 'all other jobs' : 'all jobs')}`;
}

export function poolLine(who: string, chars: number, max: number): string {
  return `${who}: ${figure(chars)} of ${figure(max)} characters`;
}

export function overLimitWords(who: string, chars: number, max: number, thisSource: number): string {
  return `Too much text for ${who}: ${figure(chars)} characters, and ${figure(max)} is the most. This source has ${figure(thisSource)}. Switch sections off, or archive another source.`;
}

export function tooManySources(max: number): string {
  return `You have ${figure(max)} sources, the most allowed. Archive one, then try again.`;
}

export function makeLiveBody(bot: SourceBot, job: string | null, on: number, chars: number, switchedOn: boolean): string {
  const what = `${botWords(bot)} can answer from ${plural(on, 'section')} (${plural(chars, 'character')}) for ${job ?? 'all jobs'}`;
  return `${what}, ${switchedOn ? 'from the next reply' : 'once sources are switched on'}.`;
}

export function keepOldBody(bot: SourceBot, inUse: boolean, readOn: string, kind: SourceKind): string {
  const first = inUse ? `${botWords(bot)} go${bot === 'both' ? '' : 'es'} on with the text from ${readOn}.` : `The text from ${readOn} stays.`;
  return kind === 'link'
    ? `${first} The new text is thrown away. You are told again when the page changes once more.`
    : `${first} The new copy is thrown away.`;
}

export function changedLine(kind: SourceKind, bot: SourceBot, inUse: boolean, readOn: string): string {
  const what = kind === 'link' ? 'The page changed.' : 'A new copy was added.';
  return inUse
    ? `${what} ${botWords(bot)} still use${s(bot)} the old text from ${readOn}.`
    : `${what} The old text from ${readOn} stays until you make the new text live.`;
}

/** S33: since when, why (the words the tab has for that code), and that nothing changed for candidates. */
export function checkFailedLine(since: string, code: string | null, host: string | null): string {
  return [`The page could not be checked since ${since}.`, code ? readWords(code, 'link', host) : '', 'The text you have is still used as before.']
    .filter((part) => part !== '')
    .join(' ');
}

/** What the page says when a reading ends. */
export function newsLine(news: 'read' | 'changed' | 'same' | 'failed', label: string, reason: string): string {
  switch (news) {
    case 'read':
      return `${label}: read. Review it, then make it live.`;
    case 'changed':
      return `${label}: there is new text to review.`;
    case 'failed':
      return `${label}: could not be read. ${reason}`;
    default:
      return `${label}: read again. There is nothing new to review.`;
  }
}
