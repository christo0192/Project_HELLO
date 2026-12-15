/**
 * The TA feedback store (0205): what the worker keeps of one Ashby feedback submission and one candidate
 * note (integrations/ashby/ta-feedback-parse.ts), and the two new client reads.
 *
 * Pins: text cleaned and bounded (NUL and controls removed, lone surrogates replaced, cut with
 * `truncated`), answer VALUES only for the closed list of field types (CHALLENGE M9), the Score shape
 * `{score, comments}` with comments as a string, as `{type, value}` and as null, labels from the entry's
 * own form read under the FORM id (S4), unknown paths dropped, never an email, bot cards only on proof
 * (M2), the R1 form by a human is a TA card, a card with no user is readable (S5), notes' author kinds,
 * and the client bodies exactly `{applicationId, limit, cursor}` / `{candidateId, limit, cursor}`.
 *
 * Every fixture is made up; cursors are built at run time.
 */
import { describe, expect, it } from 'vitest';
import {
  AshbyClient,
  ASHBY_OPERATIONS,
  type AshbyTransport,
  type AshbyTransportRequest,
} from '../integrations/ashby/index.js';
import {
  MAX_ANSWERS,
  MAX_ANSWERS_BYTES,
  MAX_ANSWER_TEXT,
  MAX_NOTE_TEXT,
  answerFor,
  cutToJsonBytes,
  isSensitiveTitle,
  classifyFeedback,
  cleanText,
  parseFeedbackEntry,
  parseNote,
  type TaFeedbackContext,
} from '../integrations/ashby/ta-feedback-parse.js';
import type { ProbeFormField } from '../integrations/ashby/probe.js';

const CHRISTY_FORM = '11111111-1111-4111-8111-111111111111';
const R1_FORM = '22222222-2222-4222-8222-222222222222';
const DEX = '33333333-3333-4333-8333-333333333333';
const TA_FORM = '44444444-4444-4444-8444-444444444444';
const TA_USER = '55555555-5555-4555-8555-555555555555';

const CTX: TaFeedbackContext = { christyFormIds: new Set([CHRISTY_FORM]), r1FormId: R1_FORM, dexUserId: DEX };

/** The 0205 answers CHECK: octet_length(answers::text) <= 131072. */
const ANSWERS_OCTETS = 131_072;

/** jsonb's text form as Postgres prints it: a space after every `:` and `,` outside strings. */
function pgJsonbText(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(pgJsonbText).join(', ')}]`;
  if (v !== null && typeof v === 'object') {
    return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${pgJsonbText(x)}`).join(', ')}}`;
  }
  return JSON.stringify(v);
}
const octets = (v: unknown): number => Buffer.byteLength(pgJsonbText(v), 'utf8');
/** Whether a text is whole UTF-16: no lone surrogate (a character cut in half). */
const whole = (t: string): boolean => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(t);

const field = (over: Partial<ProbeFormField>): ProbeFormField => ({
  id: 'f1', title: 'Made up field', path: 'p1', type: 'String', required: null, options: [], optionsTruncated: false, ...over,
});

/** A form definition as applicationFeedback.list carries it. */
function form(fields: Array<{ path: string; title: string; type: string; options?: Array<{ value: string; label: string }> }>) {
  return {
    sections: [{
      title: 'Made up section',
      fields: fields.map((f, i) => ({
        isRequired: false,
        field: {
          id: `field-${i}`, path: f.path, title: f.title, type: f.type,
          ...(f.options ? { selectableValues: f.options } : {}),
        },
      })),
    }],
  };
}

function entry(over: Record<string, unknown> = {}) {
  return {
    id: 'fb-entry-1',
    applicationId: 'app-1',
    feedbackFormDefinitionId: TA_FORM,
    interviewId: 'int-1',
    submittedAt: '2026-12-01T10:00:00.000Z',
    submittedByUser: { id: TA_USER, firstName: 'Made', lastName: 'Upname', email: 'made.upname@example.test' },
    creditedToUser: { id: TA_USER, firstName: 'Made', lastName: 'Upname', email: 'made.upname@example.test' },
    formDefinition: form([
      { path: 'overall_recommendation', title: 'Overall recommendation', type: 'ValueSelect',
        options: [{ value: '1', label: 'Strong No' }, { value: '4', label: 'Strong Yes' }] },
      { path: 'why', title: 'Why', type: 'RichText' },
      { path: 'comm', title: 'Communication', type: 'Score' },
      { path: 'email', title: 'Contact email', type: 'Email' },
      { path: 'salary', title: 'Expected pay', type: 'Compensation' },
      { path: 'city', title: 'Current city', type: 'Location' },
    ]),
    submittedValues: {
      overall_recommendation: '1',
      why: 'Made up reason the TA gave',
      comm: { score: 2, comments: 'Made up score comment' },
      email: 'someone@example.test',
      salary: { min: 1, max: 2, currency: 'USD' },
      city: { country: 'Made', city: 'Up' },
      not_in_form: 'Made up stray value',
    },
    ...over,
  };
}

describe('cutToJsonBytes', () => {
  it('cuts on a character boundary, counting UTF-8 and JSON escapes', () => {
    expect(cutToJsonBytes('abc', 2)).toBe('ab');
    expect(cutToJsonBytes('कख', 5)).toBe('क');
    expect(cutToJsonBytes('a😀b', 4)).toBe('a');
    expect(cutToJsonBytes('a😀b', 5)).toBe('a😀');
    expect(cutToJsonBytes('"x', 2)).toBe('"');
    expect(cutToJsonBytes('"x', 1)).toBe('');
  });
});

describe('cleanText', () => {
  it('removes NUL and control characters, keeps tab, newline and return', () => {
    expect(cleanText('a\u0000b\u0007c\td\ne\rf\u007f\u0085', 100)).toEqual({ text: 'abc\td\ne\rf', truncated: false });
  });
  it('replaces a lone surrogate, keeps a pair', () => {
    expect(cleanText('x\uD800y\uDE00z😀', 100).text).toBe('x�y�z😀');
  });
  it('cuts at the bound with truncated, never between the halves of a pair', () => {
    expect(cleanText('abcdef', 3)).toEqual({ text: 'abc', truncated: true });
    expect(cleanText('ab😀', 3)).toEqual({ text: 'ab', truncated: true });
  });
  it('empty, blank and non-string are null', () => {
    expect(cleanText('', 10).text).toBeNull();
    expect(cleanText(' \n ', 10).text).toBeNull();
    expect(cleanText(42, 10).text).toBeNull();
  });
  it('keeps text as received: no HTML stripping, "<5 years" stays', () => {
    expect(cleanText('<5 years <img src=x onerror=alert(1)>', 100).text).toBe('<5 years <img src=x onerror=alert(1)>');
  });
});

describe('answerFor: values only for the allowlisted types (M9)', () => {
  it('Score with comments as a string, as {type, value} and as null; a bare number', () => {
    const f = field({ type: 'Score', title: 'Skill' });
    expect(answerFor(f, { score: 3, comments: 'Made up' })).toEqual({ title: 'Skill', type: 'Score', score: 3, text: 'Made up' });
    expect(answerFor(f, { score: 4, comments: { type: 'PlainText', value: 'Made up wrapped' } }))
      .toEqual({ title: 'Skill', type: 'Score', score: 4, text: 'Made up wrapped' });
    expect(answerFor(f, { score: 1, comments: null })).toEqual({ title: 'Skill', type: 'Score', score: 1 });
    expect(answerFor(f, 2)).toEqual({ title: 'Skill', type: 'Score', score: 2 });
    expect(answerFor(f, { comment: 'the wrong key is not read' })).toBeNull();
  });
  it('ValueSelect and MultiValueSelect take labels from the form', () => {
    const opts = [{ value: 'a', label: 'Made up A' }, { value: 'b', label: 'Made up B' }];
    expect(answerFor(field({ type: 'ValueSelect', options: opts }), 'b')).toEqual({ title: 'Made up field', type: 'ValueSelect', label: 'Made up B' });
    expect(answerFor(field({ type: 'MultiValueSelect', options: opts }), ['a', 'b']))
      .toEqual({ title: 'Made up field', type: 'MultiValueSelect', labels: ['Made up A', 'Made up B'] });
  });
  it('Boolean, Number, RichText, String and LongText', () => {
    expect(answerFor(field({ type: 'Boolean' }), false)).toMatchObject({ bool: false });
    expect(answerFor(field({ type: 'Number' }), 7)).toMatchObject({ number: 7 });
    expect(answerFor(field({ type: 'Number' }), Number.NaN)).toBeNull();
    expect(answerFor(field({ type: 'RichText' }), { type: 'PlainText', value: 'Made up rich' })).toMatchObject({ text: 'Made up rich' });
    expect(answerFor(field({ type: 'String' }), 'Made up string')).toMatchObject({ text: 'Made up string' });
    expect(answerFor(field({ type: 'LongText' }), 'x'.repeat(MAX_ANSWER_TEXT + 5)))
      .toMatchObject({ text: 'x'.repeat(MAX_ANSWER_TEXT), truncated: true });
  });
  it.each(['Email', 'Phone', 'File', 'Url', 'Location', 'Compensation', 'Currency', 'Date', 'CandidateReference', null])(
    '%s keeps title and type only, never the value', (type) => {
      const answer = answerFor(field({ type, title: 'Made up title' }), { value: 'secret-value', city: 'x' });
      expect(answer).toEqual({ title: 'Made up title', type });
    });
  it.each([
    ['Number', 'Expected CTC (LPA)', 18],
    ['Number', 'Current salary', 1200000],
    ['String', 'Current city', 'Made up city'],
    ['String', 'Preferred location', 'Made up place'],
    ['LongText', 'Home address', 'Made up street'],
    ['String', 'Phone number', '00000'],
    ['String', 'Personal e-mail', 'made.up@example.test'],
    ['ValueSelect', 'Compensation band', 'b'],
    ['Number', 'Expected pay', 10],
    ['RichText', 'Current package', 'Made up package'],
  ])('a %s answer titled "%s" keeps title and type only (S5)', (type, title, value) => {
    const opts = [{ value: 'b', label: 'Made up band' }];
    expect(answerFor(field({ type, title, options: opts }), value)).toEqual({ title, type });
  });
  it('the title denylist is whole words: unrelated titles keep their values', () => {
    for (const t of ['Why', 'Communication', 'Payment terms understood', 'Capacity to learn', 'Overall recommendation', 'Relocation?']) {
      expect(isSensitiveTitle(t)).toBe(false);
    }
    expect(isSensitiveTitle(null)).toBe(false);
    expect(answerFor(field({ type: 'Number', title: 'Years of experience' }), 4)).toMatchObject({ number: 4 });
  });
  it('nothing submitted is no answer', () => {
    expect(answerFor(field({ type: 'String' }), null)).toBeNull();
    expect(answerFor(field({ type: 'String' }), undefined)).toBeNull();
  });
});

describe('parseFeedbackEntry', () => {
  it('copies by name: author name, never the email; overall; allowlisted values; unknown paths dropped', () => {
    const row = parseFeedbackEntry(entry(), CTX);
    expect(row).not.toBeNull();
    expect(row).toMatchObject({
      ashby_feedback_id: 'fb-entry-1', author_kind: 'ta', form_kind: 'other', author_user_id: TA_USER,
      author_name: 'Made Upname', form_definition_id: TA_FORM, interview_id: 'int-1',
      submitted_at: '2026-12-01T10:00:00.000Z', overall_value: '1', overall_label: 'Strong No', truncated: false,
    });
    expect(row!.answers).toEqual([
      { title: 'Overall recommendation', type: 'ValueSelect', label: 'Strong No' },
      { title: 'Why', type: 'RichText', text: 'Made up reason the TA gave' },
      { title: 'Communication', type: 'Score', score: 2, text: 'Made up score comment' },
      { title: 'Contact email', type: 'Email' },
      { title: 'Expected pay', type: 'Compensation' },
      { title: 'Current city', type: 'Location' },
    ]);
    const json = JSON.stringify(row);
    expect(json).not.toContain('@');
    expect(json).not.toContain('USD');
    expect(json).not.toContain('Made up stray value');
  });
  it('reads the form under the FORM id when the entry id differs (S4)', () => {
    const row = parseFeedbackEntry(entry({ id: 'fb-other-id' }), CTX);
    expect(row!.ashby_feedback_id).toBe('fb-other-id');
    expect(row!.answers.length).toBe(6);
  });
  it('an entry with no usable id is null', () => {
    expect(parseFeedbackEntry(entry({ id: 'has space' }), CTX)).toBeNull();
    expect(parseFeedbackEntry(null, CTX)).toBeNull();
  });
  it('a NUL inside an answer is cleaned, never refused (M8)', () => {
    const row = parseFeedbackEntry(entry({ submittedValues: { why: 'Made\u0000 up' } }), CTX);
    expect(row!.answers).toEqual([{ title: 'Why', type: 'RichText', text: 'Made up' }]);
  });
  it('caps the answers per card and marks the card truncated', () => {
    const fields = Array.from({ length: MAX_ANSWERS + 5 }, (_, i) => ({ path: `q${i}`, title: `Q${i}`, type: 'String' }));
    const values = Object.fromEntries(fields.map((f) => [f.path, 'x']));
    const row = parseFeedbackEntry(entry({ formDefinition: form(fields), submittedValues: values }), CTX);
    expect(row!.answers.length).toBeLessThanOrEqual(MAX_ANSWERS);
    expect(row!.truncated).toBe(true);
  });
  it('caps the answers by size too', () => {
    const fields = Array.from({ length: 20 }, (_, i) => ({ path: `q${i}`, title: `Q${i}`, type: 'LongText' }));
    const values = Object.fromEntries(fields.map((f) => [f.path, 'y'.repeat(MAX_ANSWER_TEXT)]));
    const row = parseFeedbackEntry(entry({ formDefinition: form(fields), submittedValues: values }), CTX);
    expect(octets(row!.answers)).toBeLessThanOrEqual(MAX_ANSWERS_BYTES);
    expect(row!.truncated).toBe(true);
  });
  it.each([
    ['Devanagari (3 bytes a letter)', 'क'],
    ['CJK (3 bytes)', '字'],
    ['emoji (4 bytes, a surrogate pair)', '😀'],
    ['quotes and newlines (escaped to 2 bytes)', '"\n'],
  ])('counts UTF-8 bytes the way Postgres does: %s stays under the column CHECK (S1)', (_label, unit) => {
    const fields = Array.from({ length: 40 }, (_, i) => ({ path: `q${i}`, title: `Q${i}`, type: 'LongText' }));
    const text = unit.repeat(Math.floor(MAX_ANSWER_TEXT / unit.length));
    const values = Object.fromEntries(fields.map((f) => [f.path, text]));
    const row = parseFeedbackEntry(entry({ formDefinition: form(fields), submittedValues: values }), CTX);
    expect(octets(row!.answers)).toBeLessThanOrEqual(MAX_ANSWERS_BYTES);
    expect(octets(row!.answers)).toBeLessThan(ANSWERS_OCTETS);
    expect(row!.truncated).toBe(true);
    // The answer at the bound is cut to the room left, on a character boundary, and marked.
    const last = row!.answers[row!.answers.length - 1];
    expect(last.truncated).toBe(true);
    expect(last.text!.length).toBeLessThan(text.length);
    expect(whole(last.text!)).toBe(true);
    expect(text.startsWith(last.text!)).toBe(true);
  });
  it('a card under the byte bound is kept whole', () => {
    const fields = Array.from({ length: 3 }, (_, i) => ({ path: `q${i}`, title: `Q${i}`, type: 'LongText' }));
    const values = Object.fromEntries(fields.map((f) => [f.path, 'क'.repeat(1_000)]));
    const row = parseFeedbackEntry(entry({ formDefinition: form(fields), submittedValues: values }), CTX);
    expect(row!.truncated).toBe(false);
    expect(row!.answers.map((a) => a.text)).toEqual(['क'.repeat(1_000), 'क'.repeat(1_000), 'क'.repeat(1_000)]);
  });
  it('a card with no submitting or credited user is readable, classified by form (S5)', () => {
    const row = parseFeedbackEntry(entry({ submittedByUser: null, creditedToUser: null }), CTX);
    expect(row).toMatchObject({ author_kind: 'ta', author_user_id: null, author_name: null });
    const bot = parseFeedbackEntry(entry({ submittedByUser: null, creditedToUser: null, feedbackFormDefinitionId: CHRISTY_FORM }), CTX);
    expect(bot).toMatchObject({ author_kind: 'bot_christy', form_kind: 'christy' });
  });
});

describe('classifyFeedback: a bot card only on proof (M2)', () => {
  const base = { formDefinitionId: TA_FORM, submittedByUserId: TA_USER, creditedToUserId: TA_USER };
  it('a Christy form is our bot', () => {
    expect(classifyFeedback({ ...base, formDefinitionId: CHRISTY_FORM }, CTX)).toEqual({ authorKind: 'bot_christy', formKind: 'christy' });
  });
  it('the Dex user, submitting or credited, any case, is the R1 bot', () => {
    expect(classifyFeedback({ ...base, submittedByUserId: DEX.toUpperCase() }, CTX).authorKind).toBe('bot_r1');
    expect(classifyFeedback({ ...base, creditedToUserId: DEX }, CTX).authorKind).toBe('bot_r1');
  });
  it('a human on the R1 form is a TA card (form kind r1)', () => {
    expect(classifyFeedback({ ...base, formDefinitionId: R1_FORM }, CTX)).toEqual({ authorKind: 'ta', formKind: 'r1' });
  });
  it('anyone else is TA; no Dex configured means no R1 bot', () => {
    expect(classifyFeedback(base, CTX)).toEqual({ authorKind: 'ta', formKind: 'other' });
    expect(classifyFeedback({ ...base, submittedByUserId: DEX }, { ...CTX, dexUserId: null }).authorKind).toBe('ta');
  });
});

describe('parseNote', () => {
  const note = (over: Record<string, unknown> = {}) => ({
    id: 'note-1', createdAt: '2026-12-02T10:00:00Z', isPrivate: true, content: 'Made up note',
    author: { id: TA_USER, firstName: 'Made', lastName: 'Upname', email: 'made.upname@example.test' }, ...over,
  });
  it('keeps the private note with its text (D1), the author name, never the email', () => {
    const row = parseNote(note(), CTX);
    expect(row).toEqual({
      ashby_note_id: 'note-1', author_kind: 'ta', author_user_id: TA_USER, author_name: 'Made Upname',
      noted_at: '2026-12-02T10:00:00.000Z', is_private: true, content_text: 'Made up note', truncated: false,
    });
    expect(JSON.stringify(row)).not.toContain('@');
  });
  it('no author is a system note; the Dex user is the bot', () => {
    expect(parseNote(note({ author: null }), CTX)!.author_kind).toBe('system');
    expect(parseNote(note({ author: { id: DEX } }), CTX)!.author_kind).toBe('bot');
  });
  it('a 25,000-character note is cut to its bound, a NUL removed (M8)', () => {
    const row = parseNote(note({ content: 'z\u0000' + 'z'.repeat(25_000) }), CTX)!;
    expect(row.content_text!.length).toBe(MAX_NOTE_TEXT);
    expect(row.content_text).not.toContain('\u0000');
    expect(row.truncated).toBe(true);
  });
  it('content as {type, value}; not private by default; no id is null', () => {
    expect(parseNote(note({ content: { type: 'PlainText', value: 'Made up wrapped' }, isPrivate: undefined }), CTX))
      .toMatchObject({ content_text: 'Made up wrapped', is_private: false });
    expect(parseNote(note({ id: '' }), CTX)).toBeNull();
  });
});

describe('the client reads (0205)', () => {
  function client() {
    const calls: AshbyTransportRequest[] = [];
    const transport: AshbyTransport = async (req) => {
      calls.push(req);
      return {
        status: 200, ok: true, headers: { get: () => null },
        text: async () => JSON.stringify({ success: true, results: [], moreDataAvailable: false }),
      };
    };
    return { c: new AshbyClient({ apiKey: 'synthetic-key', transport, sleep: async () => {}, random: () => 0.5 }), calls };
  }
  const cursor = ['made', 'up', 'cursor'].join('-');

  it('both operations are registry reads', () => {
    expect(ASHBY_OPERATIONS['applicationFeedback.list']).toEqual({ path: '/applicationFeedback.list', mutation: false });
    expect(ASHBY_OPERATIONS['candidate.listNotes']).toEqual({ path: '/candidate.listNotes', mutation: false });
  });
  it('applicationFeedbackListPage sends exactly {applicationId, limit, cursor}', async () => {
    const { c, calls } = client();
    await c.applicationFeedbackListPage({ applicationId: 'app-1', limit: 500, cursor, deadlineAt: Date.now() + 10_000, failFastPastDeadline: true });
    expect(calls[0].url).toMatch(/\/applicationFeedback\.list$/);
    expect(JSON.parse(calls[0].body)).toEqual({ applicationId: 'app-1', cursor, limit: 100 });
  });
  it('candidateListNotes sends exactly {candidateId, limit, cursor}', async () => {
    const { c, calls } = client();
    await c.candidateListNotes({ candidateId: 'cand-1', limit: 50 });
    await c.candidateListNotes({ candidateId: 'cand-1', cursor });
    expect(calls[0].url).toMatch(/\/candidate\.listNotes$/);
    expect(JSON.parse(calls[0].body)).toEqual({ candidateId: 'cand-1', limit: 50 });
    expect(JSON.parse(calls[1].body)).toEqual({ candidateId: 'cand-1', cursor });
  });
  it('refuses a bad id before sending anything', async () => {
    const { c, calls } = client();
    await expect(c.candidateListNotes({ candidateId: '' })).rejects.toMatchObject({ code: 'invalid_id' });
    expect(calls).toHaveLength(0);
  });
  it('the old applicationFeedbackList(applicationId, extra) is unchanged for the R1 Meet path', async () => {
    const { c, calls } = client();
    await c.applicationFeedbackList('app-1', { limit: 20 });
    expect(JSON.parse(calls[0].body)).toEqual({ applicationId: 'app-1', limit: 20 });
  });
});
