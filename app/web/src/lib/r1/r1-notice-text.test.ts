import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  consentLabel,
  parseNoticeBlocks,
  R1_CONSENT_FALLBACK_LABELS,
  R1_MEET_CONSENT_FALLBACK_LABELS,
  R1_MEET_NOTICE_RELEASES,
} from './r1-notice-text';

/** The notice in force before 0149's Meet wording is switched on (0129), and 0148's. */
const LEGACY = '2026-10-16.1';
const STAGED = '2026-12-02.1';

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
    expect(consentLabel('video_audio_recording', 'Agree to recording', LEGACY)).toBe('Agree to recording');
  });

  it('has its own wording for every purpose the R1 notices require', () => {
    expect(Object.keys(R1_CONSENT_FALLBACK_LABELS)).toEqual(R1_NOTICE_KEYS);
    for (const key of R1_NOTICE_KEYS) {
      const label = consentLabel(key, undefined, LEGACY);
      // Never the generic "I agree to <key>." humanised fallback.
      expect(label, key).not.toBe(`I agree to ${key.replace(/_/g, ' ')}.`);
      expect(label, key).toMatch(/^[\x20-\x7e]+$/);
    }
    expect(consentLabel('video_audio_recording', undefined, LEGACY)).toMatch(/camera video and voice/);
    expect(consentLabel('data_processing', undefined, LEGACY)).toMatch(/DeepSeek in the People's/);
  });

  it('keeps the audience-specific purposes true for both notices', () => {
    // The staff notice says no decision is made about the person: no status change, no
    // "hiring team" in the fallback of the evaluation or the recording.
    for (const key of ['video_audio_recording', 'ai_evaluation']) {
      expect(consentLabel(key, undefined, LEGACY), key).not.toMatch(/application status|hiring team/);
    }
  });

  it('humanises an unknown purpose rather than showing nothing', () => {
    expect(consentLabel('exam_proctoring', undefined, LEGACY)).toBe('I agree to exam proctoring.');
  });
});

describe('consentLabel per release (M035 S10, 0149)', () => {
  it('keeps the camera-and-voice fallback under every plain release', () => {
    for (const version of [LEGACY, STAGED, '2026-10-06.1']) {
      expect(consentLabel('video_audio_recording', undefined, version)).toBe(
        R1_CONSENT_FALLBACK_LABELS.video_audio_recording,
      );
      expect(consentLabel('video_audio_recording', undefined, version)).toMatch(/camera video and voice/);
    }
  });

  it('scopes the camera to the web page under a Meet-aware release, and nothing else changes', () => {
    expect(R1_MEET_NOTICE_RELEASES).toEqual(['2026-12-03.1', '2026-12-03.2']);
    for (const version of R1_MEET_NOTICE_RELEASES) {
      expect(consentLabel('video_audio_recording', undefined, version)).toMatch(
        /^I agree to my voice, and my camera video on the interview web page, being recorded/,
      );
      expect(consentLabel('video_audio_recording', undefined, version)).not.toMatch(/camera video and voice/);
      for (const key of ['ai_interview', 'ai_evaluation', 'data_processing']) {
        expect(consentLabel(key, undefined, version), key).toBe(R1_CONSENT_FALLBACK_LABELS[key]);
      }
      expect(consentLabel('video_audio_recording', 'From the server', version)).toBe('From the server');
      expect(consentLabel('exam_proctoring', undefined, version)).toBe('I agree to exam proctoring.');
    }
    expect(Object.keys(R1_MEET_CONSENT_FALLBACK_LABELS)).toEqual(Object.keys(R1_CONSENT_FALLBACK_LABELS));
    expect(R1_MEET_CONSENT_FALLBACK_LABELS.video_audio_recording).not.toMatch(/application status|hiring team/);
  });

  it('never reads a prototype name as a label', () => {
    expect(consentLabel('constructor', undefined, LEGACY)).toBe('I agree to constructor.');
  });
});

describe('the 0149 notices (Google Meet and browser) render as plain blocks', () => {
  // The bodies the page receives as `body_md` (M035 S10, LEGAL DRAFT), read from the migration.
  const sql = readFileSync(
    resolve(process.cwd(), '../supabase/migrations/0149_r1_meet_consent_notice.sql'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const bodies = [...sql.matchAll(/replace\(\$notice\$([\s\S]*?)\$notice\$, chr\(13\), ''\)/g)].map(
    (m) => m[1],
  );

  it('finds the candidate and the staff body of both Meet releases', () => {
    expect(bodies).toHaveLength(4);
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
