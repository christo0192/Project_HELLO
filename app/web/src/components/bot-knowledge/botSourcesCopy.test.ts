/**
 * Sources (M067): the words staff see. Short, plain, no engineering terms, no dashes or curly quotes; every
 * code the server can send has words, and an unknown one never reaches the page as a code.
 */
import { describe, expect, it } from 'vitest';
import * as copy from './botSourcesCopy';
import { sourcesErrorLine } from './botSourcesErrors';
import { apiError } from '../../test/botKnowledgeFixtures';

const { SOURCES_COPY, HELD_WORDS, READ_WORDS, EVENT_WORDS, VIEW_WORDS, KIND_WORDS } = copy;

const MADE = [
  copy.switchOnBody(0),
  copy.switchOnBody(1),
  copy.switchOnBody(3),
  copy.openCountLine(3, 30),
  copy.openCountLine(30, 30),
  copy.countsLine(1, 32, 7716),
  copy.heldLine(1),
  copy.heldLine(11),
  copy.onlyHeldLabel(4),
  copy.moreHeldLabel(200),
  copy.fewerHeldLabel,
  copy.cutLine(60, 'link'),
  copy.cutLine(60, 'pdf'),
  copy.poolWho('christy', null, true),
  copy.poolLine('Christy, all jobs', 7716, 24000),
  copy.overLimitWords('Lexy, Inside Sales Associate', 25100, 24000, 9000),
  copy.tooManySources(30),
  copy.makeLiveBody('both', null, 31, 7716, true),
  copy.makeLiveBody('lexy', 'Inside Sales Associate', 1, 20, false),
  copy.keepOldBody('both', true, '14 Sep 2026', 'link'),
  copy.keepOldBody('christy', false, '14 Sep 2026', 'pdf'),
  copy.changedLine('link', 'christy', true, '14 Sep 2026'),
  copy.changedLine('word', 'both', false, '14 Sep 2026'),
  copy.checkFailedLine('14 Sep 2026', 'site_refused', null),
  copy.newsLine('read', 'About us page', ''),
  copy.newsLine('changed', 'About us page', ''),
  copy.newsLine('same', 'About us page', ''),
  copy.newsLine('failed', 'About us page', 'Try again.'),
] as string[];

const ALL = [
  ...Object.values(SOURCES_COPY),
  ...Object.values(HELD_WORDS),
  ...Object.values(READ_WORDS),
  ...Object.values(EVENT_WORDS),
  ...Object.values(KIND_WORDS),
  ...Object.values(VIEW_WORDS).map((v) => v.label),
  ...MADE,
];

describe('the words of the Sources tab', () => {
  it('never uses engineering words with staff', () => {
    for (const line of ALL) {
      expect(line, line).not.toMatch(/\b(?:server|endpoint|API|database|token|prompt|model|parse[dr]?|fetch(?:ed)?|queue[ds]?|version|sync\w*|cache\w*|crawl\w*|scrap\w*|URL|HTTP|timeout|payload|flag|toggle|enabled?|disabled?|pool|null|undefined)\b/i);
    }
  });

  it('uses plain signs: no long dashes, no curly quotes, no codes with underscores', () => {
    for (const line of ALL) expect(line, line).not.toMatch(/[\u2013\u2014\u2018\u2019\u201c\u201d_]/);
  });

  it('keeps sentences short: 26 words at the most', () => {
    for (const line of ALL) {
      for (const sentence of line.split(/(?<=[.?!])\s+/)) expect(sentence.split(/\s+/).length, sentence).toBeLessThanOrEqual(26);
    }
  });

  it('S7: a source for all jobs says what the bots do not use it for, in the review and when it is added', () => {
    for (const line of [SOURCES_COPY.allJobsRule, SOURCES_COPY.allJobsNote]) {
      for (const topic of ['working hours', 'shifts', 'place of work', 'weekly offs', 'notice period', 'training length']) expect(line).toContain(topic);
      expect(line).toContain('one job');
    }
  });

  it('S9: says that staff review is the real guard', () => {
    expect(SOURCES_COPY.reminder).toBe('Please read each section. Candidates can be told anything that is on.');
  });

  it('S22: "Ready (sources are off)", the page changed line and "until the next change"', () => {
    expect(VIEW_WORDS.ready.label).toBe('Ready (sources are off)');
    expect(copy.changedLine('link', 'christy', true, '14 Sep 2026')).toBe('The page changed. Christy still uses the old text from 14 Sep 2026.');
    expect(copy.changedLine('link', 'both', true, '14 Sep 2026')).toContain('Christy and Lexy still use the old text');
    expect(SOURCES_COPY.keepOldTitle).toBe('Keep the old text until the next change?');
  });

  it('S13, S17, S21: the three fixed sentences', () => {
    expect(copy.readWords('interrupted', 'pdf')).toBe('The upload was interrupted. Add the file again.');
    expect(SOURCES_COPY.readDuring).toBe('The page was read again. Please look at the new text.');
    expect(SOURCES_COPY.jobRemoved).toBe('This job is no longer set up. Choose the job again.');
  });

  it('S15: every reading fault has its own words, and says what to do', () => {
    const codes = [
      'refused_address', 'other_site', 'login_needed', 'not_found', 'no_such_site', 'site_refused', 'site_error', 'too_slow', 'too_big', 'wrong_type',
      'password_protected', 'unreadable', 'no_text', 'no_text_pdf', 'infected', 'scan_unavailable', 'scan_busy', 'interrupted', 'read_error',
    ];
    expect(Object.keys(READ_WORDS).sort()).toEqual([...codes].sort());
    expect(new Set(codes.map((c) => READ_WORDS[c])).size).toBe(codes.length);
    expect(copy.readWords('other_site', 'link', 'jobs.example.org')).toContain('jobs.example.org');
    expect(copy.readWords('other_site', 'link', null)).not.toMatch(/[{}()]/);
    expect(copy.readWords('interrupted', 'link')).toBe('The reading was interrupted. Try again.');
    expect(copy.readWords('something_new', 'link')).toBe(READ_WORDS.read_error);
    expect(copy.readWords('constructor', 'link')).toBe(READ_WORDS.read_error);
    expect(copy.readWords(null, 'pdf')).toBe(READ_WORDS.read_error);
  });

  it('S33: a failed check says since when, why and that the text stays; without a code only the first and the last', () => {
    expect(copy.checkFailedLine('12 Sep 2026', 'not_found', null)).toBe(
      'The page could not be checked since 12 Sep 2026. The site says this page does not exist. Check the address. If it opens in your browser, save it as a PDF and upload it. The text you have is still used as before.',
    );
    expect(copy.checkFailedLine('12 Sep 2026', 'other_site', 'jobs.example.org')).toContain('(jobs.example.org)');
    expect(copy.checkFailedLine('12 Sep 2026', null, null)).toBe('The page could not be checked since 12 Sep 2026. The text you have is still used as before.');
  });

  it('S35: the upload form warns about columns, word for word as ruled', () => {
    expect(SOURCES_COPY.fileColumns).toBe('Check PDFs with columns carefully: lines from two columns can be mixed.');
  });

  it('S11: every reason to hold a line back has words, and an unknown one stays plain', () => {
    expect(Object.keys(HELD_WORDS).sort()).toEqual(
      ['money', 'promise', 'results', 'contact', 'link', 'person_name', 'to_the_bot', 'source', 'jobs_differ', 'unfair', 'hidden_characters', 'not_judged'].sort(),
    );
    expect(copy.heldWords('brand_new')).toBe('candidates should not be told this');
    expect(copy.heldWords('toString')).toBe('candidates should not be told this');
  });

  it('S19: every action in the last changes has words; an unknown one is "changed it"', () => {
    for (const a of ['add', 'read_again', 'read', 'read_failed', 'page_changed', 'check_failed', 'edit_live', 'make_live', 'keep_old', 'job_set', 'archive', 'restore', 'delete', 'enabled_on', 'enabled_off']) {
      expect(copy.eventWords(a)).not.toBe('changed it');
    }
    expect(copy.eventWords('later_action')).toBe('changed it');
    expect(copy.eventWho('read', null)).toBe('HIKU');
    expect(copy.eventWho('archive', null)).toBe('Someone');
  });

  it('every refusal of the server is a sentence, never a code', () => {
    const refusals: Array<[number, Record<string, unknown>]> = [
      [400, { error: 'invalid_request', field: 'url' }], [403, { error: 'admin_only' }], [404, { error: 'not_found', what: 'source' }], [404, { error: 'not_found', what: 'job' }],
      [404, { error: 'not_found', what: 'section' }], [409, { error: 'version_conflict', version: 3 }], [409, { error: 'waiting_changed' }], [409, { error: 'already_live' }],
      ...['archived', 'not_archived', 'live', 'not_live', 'waiting', 'not_a_link', 'not_a_file', 'later'].map((reason): [number, Record<string, unknown>] => [409, { error: 'invalid_state', reason }]),
      [409, { error: 'job_removed' }], [409, { error: 'nothing_on' }], [409, { error: 'locked' }], [409, { error: 'duplicate', id: 'x' }], [409, { error: 'busy' }], [409, { error: 'queue_full' }],
      [409, { error: 'over_limit', reason: 'too_many_sources', max_open: 30 }],
      [409, { error: 'over_limit', reason: 'live_chars', bot: 'lexy', job_mapping_id: null, job_title: null, chars: 25100, this_source_chars: 9000, max_chars: 24000 }],
      [413, { error: 'too_big' }], [422, { error: 'refused_address' }], [422, { error: 'wrong_type' }], [422, { error: 'empty_file' }], [429, {}],
      [503, { error: 'not_armed' }], [503, { error: 'not_deployed' }], [503, { error: 'sources_unavailable' }], [500, {}], [0, {}], [409, { error: 'later_code' }],
    ];
    for (const [status, body] of refusals) {
      for (const action of ['load', 'open', 'read', 'change', 'switch'] as const) {
        const line = sourcesErrorLine(apiError(status, body), action);
        expect(line, `${status} ${JSON.stringify(body)}`).toMatch(/^[A-Z].*[.]$/);
        expect(line).not.toMatch(/_|undefined|null|NaN/);
      }
    }
    expect(sourcesErrorLine(apiError(409, { error: 'over_limit', reason: 'live_chars', bot: 'lexy', job_title: null, chars: 25100, this_source_chars: 9000, max_chars: 24000 }), 'change')).toBe(
      'Too much text for Lexy, all jobs: 25,100 characters, and 24,000 is the most. This source has 9,000. Switch sections off, or archive another source.',
    );
  });
});
