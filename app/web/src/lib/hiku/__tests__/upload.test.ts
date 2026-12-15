/**
 * The JD upload's checks before any request and its refusal sentences (setup slice): the same sentences
 * the server sends (copy.ts HIKU_UPLOAD_TEXT, copied from setup-messages.ts).
 */
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api-client';
import { parseCard } from '../cards';
import { HIKU_UPLOAD_TEXT } from '../copy';
import { UPLOAD_MAX_BYTES, precheckUpload, uploadErrorText, uploadableFile } from '../upload';

const f = (name: string, size: number, type: string) => ({ name, size, type });

describe('precheckUpload', () => {
  it('takes PDF, .docx and text up to 10 MB', () => {
    expect(precheckUpload(f('jd.pdf', 10, 'application/pdf'))).toBeNull();
    expect(precheckUpload(f('jd.docx', 10, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'))).toBeNull();
    expect(precheckUpload(f('jd.docx', 10, 'application/octet-stream'))).toBeNull();
    expect(precheckUpload(f('jd.txt', 10, 'text/plain'))).toBeNull();
    expect(precheckUpload(f('JD.PDF', 10, ''))).toBeNull();
    expect(precheckUpload(f('jd.pdf', UPLOAD_MAX_BYTES, 'application/pdf'))).toBeNull();
  });

  it('refuses other types, an empty file and anything over 10 MB with the server sentences', () => {
    expect(precheckUpload(f('cv.png', 10, 'image/png'))).toBe(HIKU_UPLOAD_TEXT.unsupported);
    expect(precheckUpload(f('jd.doc', 10, 'application/msword'))).toBe(HIKU_UPLOAD_TEXT.unsupported);
    expect(precheckUpload(f('jd.pdf', 10, 'image/png'))).toBe(HIKU_UPLOAD_TEXT.unsupported);
    expect(precheckUpload(f('jd', 10, ''))).toBe(HIKU_UPLOAD_TEXT.unsupported);
    expect(precheckUpload(f('jd.txt', 0, 'text/plain'))).toBe(HIKU_UPLOAD_TEXT.unsupported);
    expect(precheckUpload(f('jd.pdf', UPLOAD_MAX_BYTES + 1, 'application/pdf'))).toBe(HIKU_UPLOAD_TEXT.tooLarge);
  });

  it('the declared type must equal the extension\'s exactly, as the server guard requires', () => {
    expect(precheckUpload(f('jd.pdf', 10, 'text/plain'))).toBe(HIKU_UPLOAD_TEXT.unsupported);
    expect(precheckUpload(f('jd.txt', 10, 'application/pdf'))).toBe(HIKU_UPLOAD_TEXT.unsupported);
  });

  it('mirrors the server\'s name rules: "..", a leading dot, an inner known extension', () => {
    expect(precheckUpload(f('jd..pdf', 10, 'application/pdf'))).toBe(HIKU_UPLOAD_TEXT.unsupported);
    expect(precheckUpload(f('a..b.txt', 10, 'text/plain'))).toBe(HIKU_UPLOAD_TEXT.unsupported);
    expect(precheckUpload(f('.jd.pdf', 10, 'application/pdf'))).toBe(HIKU_UPLOAD_TEXT.unsupported);
    expect(precheckUpload(f('jd.txt.pdf', 10, 'application/pdf'))).toBe(HIKU_UPLOAD_TEXT.unsupported);
    expect(precheckUpload(f('jd.DOCX.txt', 10, 'text/plain'))).toBe(HIKU_UPLOAD_TEXT.unsupported);
    // Not stricter than the server: an inner dot that is not a known extension is fine.
    expect(precheckUpload(f('Senior v2.1 JD.pdf', 10, 'application/pdf'))).toBeNull();
    expect(precheckUpload(f('jd.final.pdf', 10, 'application/pdf'))).toBeNull();
  });
});

describe('uploadableFile', () => {
  it('re-labels a file with no type or a generic one with its extension\'s type; leaves a right one alone', () => {
    const blank = new File(['%PDF'], 'jd.pdf', { type: '' });
    expect(uploadableFile(blank).type).toBe('application/pdf');
    expect(uploadableFile(blank).name).toBe('jd.pdf');
    const generic = new File(['PK'], 'jd.docx', { type: 'application/octet-stream' });
    expect(uploadableFile(generic).type).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    const right = new File(['x'], 'jd.txt', { type: 'text/plain' });
    expect(uploadableFile(right)).toBe(right);
  });

  it('the sentences are the server ones, word for word', () => {
    expect(HIKU_UPLOAD_TEXT.unsupported).toBe('I can read PDF, Word (.docx) or plain text files up to 10 MB.');
    expect(HIKU_UPLOAD_TEXT.tooLarge).toBe('That file is over 10 MB. I can read PDF, Word (.docx) or plain text files up to 10 MB.');
    expect(HIKU_UPLOAD_TEXT.tooMany).toBe('This chat already has 3 files. Start a new chat for another job description.');
    expect(HIKU_UPLOAD_TEXT.archived).toBe('This chat is archived. Start a new chat to upload a file.');
  });
});

describe('uploadErrorText', () => {
  it('a 429 is the neutral sentence; a 404 says Hiku is off (no "Try again")', () => {
    expect(uploadErrorText(new ApiError('Too many requests. Please try again later.', 429))).toBe('Too many requests just now. Try again in a bit.');
    expect(uploadErrorText(new ApiError('x', 404, 'not_found'))).toBe('Hiku is switched off right now.');
    expect(uploadErrorText(new ApiError('x', 404, 'not_found'))).not.toMatch(/Try again/);
  });

  it('a 413 without a code is too large; anything unknown is the plain failure', () => {
    expect(uploadErrorText(new ApiError('x', 413))).toBe(HIKU_UPLOAD_TEXT.tooLarge);
    expect(uploadErrorText(new ApiError('x', 500, 'hiku_error'))).toBe(HIKU_UPLOAD_TEXT.failed);
    expect(uploadErrorText(new Error('boom'))).toBe(HIKU_UPLOAD_TEXT.failed);
  });
});

describe('the attachment card', () => {
  const card = { type: 'attachment', attachment_id: 'a1', filename: 'jd.pdf', chars: 1200, truncated: false };
  it('parses, and its name is cleaned text', () => {
    expect(parseCard(card)).toEqual({ kind: 'attachment', card });
    const rlo = String.fromCharCode(0x202e);
    expect(parseCard({ ...card, filename: `jd${rlo}fdp.exe` })).toMatchObject({ card: { filename: 'jdfdp.exe' } });
  });
  for (const [name, bad] of [
    ['no id', { ...card, attachment_id: '' }],
    ['name not text', { ...card, filename: 7 }],
    ['chars negative', { ...card, chars: -1 }],
    ['chars fractional', { ...card, chars: 1.5 }],
    ['truncated not a boolean', { ...card, truncated: 'no' }],
  ] as const) {
    it(`${name}: null (the plain notice)`, () => {
      expect(parseCard(bad)).toBeNull();
    });
  }
});
