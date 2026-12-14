/**
 * The JD upload's checks before any request and its refusal sentences (setup slice): the same sentences
 * the server sends (copy.ts HIKU_UPLOAD_TEXT, copied from setup-messages.ts).
 */
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api-client';
import { parseCard } from '../cards';
import { HIKU_UPLOAD_TEXT } from '../copy';
import { UPLOAD_MAX_BYTES, precheckUpload, uploadErrorText } from '../upload';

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

  it('the sentences are the server ones, word for word', () => {
    expect(HIKU_UPLOAD_TEXT.unsupported).toBe('I can read PDF, Word (.docx) or plain text files up to 10 MB.');
    expect(HIKU_UPLOAD_TEXT.tooLarge).toBe('That file is over 10 MB. I can read PDF, Word (.docx) or plain text files up to 10 MB.');
    expect(HIKU_UPLOAD_TEXT.tooMany).toBe('This chat already has 3 files. Start a new chat for another job description.');
    expect(HIKU_UPLOAD_TEXT.archived).toBe('This chat is archived. Start a new chat to upload a file.');
  });
});

describe('uploadErrorText', () => {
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
