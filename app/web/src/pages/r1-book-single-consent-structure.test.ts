import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The one consent checkbox (owner 2026-12-07) is for the booking page and the manage page ONLY.
 * The browser join page, the staff dry run and the shared consent pieces stay exactly as they were:
 *
 *  - four small shared files are pinned byte for byte (line endings normalised). A change to one
 *    of them needs a review that the join page still asks one box per purpose and the staff locale
 *    keeps its own labels, and then a new pin;
 *  - the join page, its consent component, the browser consent routes and the shared parser never
 *    learn about the agreement;
 *  - the five-box mode of the booking pages is still there (it is the switch-off and old-API path).
 *
 * Runs from app/web (vitest's working directory).
 */

const WEB = process.cwd();
const REPO = resolve(WEB, '..', '..');

function read(fromRepo: string): string {
  return readFileSync(resolve(REPO, fromRepo), 'utf8').replace(/\r\n/g, '\n');
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const PINNED: Readonly<Record<string, string>> = {
  'app/web/src/components/candidate-r1/R1NoticeConsent.tsx':
    '109718a947347aa3b77d56ce47400c70d6117f55d428208a6a61122e6a0096d7',
  'app/web/src/lib/r1/r1-notice-text.ts': 'fc8130a961dee3fbc8db8b3659668b9eb1b76e12ac9a8239878cf90aa13580ca',
  'app/api/src/lib/r1/consent-items.ts': '59c4844b97bba15b91833faf1397ed95803ce40358b78b5f106d5dc947f4796b',
  'app/api/src/lib/r1/consent.ts': '3fc425f3b15cfc4e3a74ed527385538b2cfb81d219eb05289d2f4139c760a01e',
};

describe('the one consent checkbox stays on the booking pages', () => {
  it.each(Object.entries(PINNED))('%s is byte for byte the file before the change', (file, digest) => {
    expect(sha256(read(file))).toBe(digest);
  });

  it.each([
    'app/web/src/pages/CandidateJoinPage.tsx',
    'app/web/src/components/candidate-r1/R1NoticeConsent.tsx',
    'app/web/src/lib/r1/r1-api.ts',
    'app/web/src/lib/r1/r1-notice-text.ts',
    'app/api/src/routes/r1-candidate.ts',
    'app/api/src/lib/r1/consent-items.ts',
    'app/api/src/lib/r1/consent.ts',
  ])('%s never learns about the agreement', (file) => {
    const text = read(file);
    expect(text).not.toMatch(/agreement_id|agreementLegend|noticeChangedSingle|agreement_required/);
    expect(text).not.toMatch(/single-consent|meet\/public\/agreement|from '\.\/r1-book-api'|lib\/r1\/r1-book-api'/);
  });

  it('the booking notice keeps its five-box mode beside the one box', () => {
    const notice = read('app/web/src/components/candidate-r1/R1BookNotice.tsx');
    expect(notice).toContain('R1_BOOK_COPY.form.purposesLegend');
    expect(notice).toContain('R1_BOOK_COPY.form.indiaLabel');
    expect(notice).toContain('`${idPrefix}-consent-${type}`');
    expect(notice).toContain('R1_BOOK_COPY.form.agreementLegend');
    expect(notice).toContain('{agreement.text}');
  });

  it('only the two booking pages render the booking notice', () => {
    const users = ['R1BookPage.tsx', 'R1BookManagePage.tsx', 'CandidateJoinPage.tsx'].filter((page) =>
      read(`app/web/src/pages/${page}`).includes('R1BookNotice'));
    expect(users).toEqual(['R1BookPage.tsx', 'R1BookManagePage.tsx']);
  });
});
