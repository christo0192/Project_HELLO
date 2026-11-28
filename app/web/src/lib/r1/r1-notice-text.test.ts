import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { consentLabel, parseNoticeBlocks, R1_CONSENT_FALLBACK_LABELS } from './r1-notice-text';

describe('parseNoticeBlocks', () => {
  it('splits headings, paragraphs and bullet lists', () => {
    const blocks = parseNoticeBlocks(
      [
        '# What we collect',
        '',
        'Camera video, voice, transcript',
        'and scores.',
        '',
        '- Sarvam AI (speech)',
        '- LiveKit Cloud (media relay)',
        '',
        '## Your choices',
        'You can withdraw at any time.',
      ].join('\n'),
    );
    expect(blocks).toEqual([
      { kind: 'heading', text: 'What we collect' },
      { kind: 'paragraph', text: 'Camera video, voice, transcript and scores.' },
      { kind: 'list', items: ['Sarvam AI (speech)', 'LiveKit Cloud (media relay)'] },
      { kind: 'heading', text: 'Your choices' },
      { kind: 'paragraph', text: 'You can withdraw at any time.' },
    ]);
  });

  it('handles Windows line endings and numbered lists', () => {
    const blocks = parseNoticeBlocks('1. First\r\n2) Second\r\n\r\nDone');
    expect(blocks).toEqual([
      { kind: 'list', items: ['First', 'Second'] },
      { kind: 'paragraph', text: 'Done' },
    ]);
  });

  it('strips inline markers and HTML but keeps a link readable', () => {
    const [block] = parseNoticeBlocks(
      'Read **this** and `that`, <script>alert(1)</script> or [withdraw](https://example.test/w).',
    );
    expect(block).toEqual({
      kind: 'paragraph',
      text: 'Read this and that, alert(1) or withdraw (https://example.test/w).',
    });
  });

  it('never emits markup: every block is plain strings', () => {
    const blocks = parseNoticeBlocks('![x](http://e.test/a.png)\n\n<img src=x onerror=alert(1)>');
    const text = JSON.stringify(blocks);
    expect(text).not.toContain('<');
    expect(text).not.toContain('onerror');
  });

  it('returns nothing for empty input', () => {
    expect(parseNoticeBlocks('')).toEqual([]);
    expect(parseNoticeBlocks('\n\n  \n')).toEqual([]);
  });
});

describe('consentLabel', () => {
  /** The `required_consents` both 0123 notices (candidate and staff dry run) carry. */
  const R1_NOTICE_KEYS = [
    'ai_interview',
    'video_audio_recording',
    'ai_evaluation',
    'data_processing',
  ];

  it('prefers the template label', () => {
    expect(consentLabel('video_audio_recording', 'Agree to recording')).toBe('Agree to recording');
  });

  it('has its own wording for every purpose the R1 notices require', () => {
    expect(Object.keys(R1_CONSENT_FALLBACK_LABELS)).toEqual(R1_NOTICE_KEYS);
    for (const key of R1_NOTICE_KEYS) {
      const label = consentLabel(key, undefined);
      // Never the generic "I agree to <key>." humanised fallback.
      expect(label, key).not.toBe(`I agree to ${key.replace(/_/g, ' ')}.`);
      expect(label, key).toMatch(/^[\x20-\x7e]+$/);
    }
    // 0145 (Google Meet): a Meet records only the voice, so the camera is scoped to the web page.
    expect(consentLabel('video_audio_recording', undefined)).toMatch(
      /^I agree to my voice, and my camera video on the interview web page, being recorded/,
    );
    expect(consentLabel('video_audio_recording', undefined)).not.toMatch(/camera video and voice/);
    expect(consentLabel('data_processing', undefined)).toMatch(/DeepSeek in the People's/);
  });

  it('keeps the audience-specific purposes true for both notices', () => {
    // The staff notice says no decision is made about the person: no status change, no
    // "hiring team" in the fallback of the evaluation or the recording.
    for (const key of ['video_audio_recording', 'ai_evaluation']) {
      expect(consentLabel(key, undefined), key).not.toMatch(/application status|hiring team/);
    }
  });

  it('humanises an unknown purpose rather than showing nothing', () => {
    expect(consentLabel('exam_proctoring', undefined)).toBe('I agree to exam proctoring.');
  });
});

describe('the 0145 notices (Google Meet and browser) render as plain blocks', () => {
  // The bodies the page receives as `body_md` (M035 S10, LEGAL DRAFT), read from the migration.
  const sql = readFileSync(
    resolve(process.cwd(), '../supabase/migrations/0145_r1_meet_consent_notice.sql'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const bodies = [...sql.matchAll(/replace\(\$notice\$([\s\S]*?)\$notice\$, chr\(13\), ''\)/g)].map(
    (m) => m[1],
  );

  it('finds the candidate and the staff body', () => {
    expect(bodies).toHaveLength(2);
  });

  it('keeps every heading and bullet, word for word, with no markup', () => {
    for (const body of bodies) {
      const blocks = parseNoticeBlocks(body);
      const headings = blocks.filter((b) => b.kind === 'heading').map((b) => b.text);
      expect(headings[0]).toMatch(/: notice and consent$/);
      expect(headings).toContain('Who processes your data, and where');
      expect(headings.some((h) => /^Where the (interview|dry run) takes place$/.test(h))).toBe(true);
      const items = blocks.flatMap((b) => (b.kind === 'list' ? b.items : []));
      const bullets = body.split('\n').filter((line) => line.startsWith('- ')).map((l) => l.slice(2));
      expect(items).toEqual(bullets);
      expect(items).toContain('The AI joins the Google Meet as a guest participant named "Lexy".');
      expect(items).toContain(
        'If you booked on our booking page, the meeting is open to anyone who has its link.',
      );
      expect(items).toContain('Do not share the meeting link with anyone.');
      expect(JSON.stringify(blocks)).not.toMatch(/[<>*_`~#]/);
      expect(JSON.stringify(blocks)).not.toMatch(/\bDex\b/);
    }
  });
});
