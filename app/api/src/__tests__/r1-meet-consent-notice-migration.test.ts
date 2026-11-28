/**
 * 0145 (M035 S10): the R1 consent notices that describe the Google Meet interview with Lexy as
 * well as the browser interview, read as TEXT. A LEGAL DRAFT until the owner and Legal approve it.
 *
 * The behavioural proof (rows exist, are immutable, admission accepts consent to them and refuses
 * consent to the superseded releases) is in app/supabase/tests/r1_foundation_assert.sql, which
 * runs in supabase-ci against the full chain. This file is the cheap half, in the style of
 * r1-consent-templates-migration.test.ts (0123, 0129):
 *   - the frame: data only, one INSERT of two rows and one read-only verification block;
 *   - the rows: both audiences at ONE version that sorts after every shipped release, 0129's
 *     titles and the same four required consents, so admission and the public RPC take it as is;
 *   - the text: true for both channels (the browser page and the Google Meet), names Lexy and
 *     never Dex, and states the Meet facts the owner decided (guest participant "Lexy" that may
 *     show as unverified, an open meeting whose link must not be shared, audio only, recorded by
 *     our service, Google and Recall.ai as processors, the manage link);
 *   - the exact sentences removed from 0129, so the list given to Legal cannot drift;
 *   - the LEGAL DRAFT gate: open questions for Legal are whole lines of one exact form, and none
 *     may be left once the draft header is gone;
 *   - the md5 digests a sign-off is bound to, in the migration and in the SQL assertions.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { R1_CONSENT_ITEMS, r1ConsentItems } from '../lib/r1/consent-items.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SUPABASE = path.resolve(HERE, '../../../supabase');
const MIGRATIONS = path.join(SUPABASE, 'migrations');
const FILE = '0145_r1_meet_consent_notice.sql';
const PREVIOUS_FILE = '0129_r1_consent_thirty_minutes.sql';

/** Windows checkouts may be CRLF; the repository content is LF. */
const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const read = (name: string): string => lf(readFileSync(path.join(MIGRATIONS, name), 'utf8'));

const MIGRATION = read(FILE);
const ASSERT_SQL = lf(readFileSync(path.join(SUPABASE, 'tests', 'r1_foundation_assert.sql'), 'utf8'));
const RUNBOOK_FILE = path.resolve(SUPABASE, '..', '..', 'docs', 'runbooks', 'r1-operations.md');
const RUNBOOK = lf(readFileSync(RUNBOOK_FILE, 'utf8'));

const CANDIDATE = 'en-IN';
const STAFF = 'en-IN-x-staff';
const KEYS = ['ai_interview', 'video_audio_recording', 'ai_evaluation', 'data_processing'];
const DRAFT_HEADER = '-- LEGAL DRAFT, NOT APPROVED.';
/** The only form an open question for Legal may take inside a body: one whole bullet line. */
const LEGAL_QUESTION = /^- \[Question for Legal: [^\]]*\]$/gm;

interface Row {
  version: string;
  locale: string;
  title: string;
  body: string;
  requiredConsents: string[];
  isActive: boolean;
}

const ROW = new RegExp(
  [
    String.raw`\(\s*'([^']+)',\s*'([^']+)',\s*'([^']+)',`,
    String.raw`\s*replace\(\$notice\$([\s\S]*?)\$notice\$, chr\(13\), ''\),`,
    String.raw`\s*'(\[[^\]]*\])'::jsonb,\s*(true|false)\s*\)`,
  ].join(''),
  'g',
);

function rowsOf(text: string): Row[] {
  return [...text.matchAll(ROW)].map((m) => ({
    version: m[1],
    locale: m[2],
    title: m[3],
    body: m[4],
    requiredConsents: JSON.parse(m[5]) as string[],
    isActive: m[6] === 'true',
  }));
}

const ROWS = rowsOf(MIGRATION);
const PREVIOUS = rowsOf(read(PREVIOUS_FILE));

function rowIn(rows: Row[], locale: string, label: string): Row {
  const found = rows.find((r) => r.locale === locale);
  if (!found) throw new Error(`${label} has no ${locale} row`);
  return found;
}
const row = (locale: string): Row => rowIn(ROWS, locale, '0145');
const previous = (locale: string): Row => rowIn(PREVIOUS, locale, '0129');

const md5 = (text: string): string => createHash('md5').update(text, 'utf8').digest('hex');

const VERIFY = (MIGRATION.match(/\ndo \$verify\$([\s\S]*?)\$verify\$;/) ?? ['', ''])[1];

/** The migration with comments, dollar-quoted bodies and string literals blanked out. */
const CODE = MIGRATION.replace(/\$notice\$[\s\S]*?\$notice\$/g, "''")
  .replace(/\$verify\$[\s\S]*?\$verify\$/g, "''")
  .replace(/--[^\n]*/g, '')
  .replace(/'(?:[^']|'')*'/g, "''");

/** The migration's own comment text. */
const COMMENTS = MIGRATION.replace(/\$notice\$[\s\S]*?\$notice\$/g, '')
  .split('\n')
  .filter((line) => line.startsWith('--'))
  .map((line) => line.replace(/^--\s?/, ''))
  .join('\n');

const questionsOf = (body: string): string[] => body.match(LEGAL_QUESTION) ?? [];
const withoutQuestions = (body: string): string => body.replace(LEGAL_QUESTION, '');
const IS_DRAFT = MIGRATION.startsWith(`${DRAFT_HEADER} `);

function sqlConstant(pattern: RegExp): string {
  const m = ASSERT_SQL.match(pattern);
  if (!m) throw new Error(`r1_foundation_assert.sql is missing ${pattern}`);
  return m[1];
}

describe('0145 file frame', () => {
  it('is the only 0145 migration, an R1-lane file between 0144 and 0146', () => {
    const numbered = readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    expect(numbered.filter((f) => f.startsWith('0145_'))).toEqual([FILE]);
    expect(FILE).toContain('_r1_');
    const at = numbered.indexOf(FILE);
    expect(numbered[at - 1]).toBe('0144_r1_meet_public_import.sql');
    expect(numbered.slice(at + 1)).toEqual(['0146_r1_meet_calendar_fencing.sql']);
  });

  it('sets a LOCAL lock_timeout before the only write', () => {
    const lock = MIGRATION.indexOf("set local lock_timeout = '10s';");
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(MIGRATION.indexOf('insert into'));
  });

  it('keeps every line within 100 columns, in LF and ASCII', () => {
    expect(MIGRATION.split('\n').filter((line) => line.length > 100)).toEqual([]);
    expect(MIGRATION).toMatch(/^[\x20-\x7E\n]+$/);
  });

  it('is data only: one INSERT, then one verification block; no DDL, function or grant', () => {
    const statements = CODE.split(';')
      .map((s) => s.trim())
      .filter((s) => s !== '');
    expect(statements).toHaveLength(3);
    expect(statements[0]).toMatch(/^set local lock_timeout = ''$/);
    expect(statements[1]).toMatch(/^insert into screening_v2\.interview_round_consent_templates\b/);
    expect(statements[2]).toBe("do ''");
    expect(CODE).not.toMatch(/\b(create|alter|drop|grant|revoke|truncate|update|delete)\b/i);
  });

  it('writes only the R1 template table, never the phone or legacy consent tables', () => {
    expect(CODE).not.toMatch(/\bconsent_templates\b/);
    expect(CODE).not.toMatch(/\bconsent_records\b/);
    expect(CODE.match(/screening_v2\.\w+/g)).toEqual([
      'screening_v2.interview_round_consent_templates',
    ]);
  });

  it('re-applies as a no-op and strips the carriage returns of a Windows checkout', () => {
    expect(CODE).toMatch(/on conflict \(version, locale\) do nothing/);
    expect(MIGRATION.match(/replace\(\$notice\$/g)).toHaveLength(2);
    expect(MIGRATION.match(/, chr\(13\), ''\)/g)).toHaveLength(2);
  });
});

describe('0145 rows', () => {
  it('ships exactly a candidate row and a staff dry-run row, both active, at one version', () => {
    expect(ROWS.map((r) => r.locale)).toEqual([CANDIDATE, STAFF]);
    expect(ROWS.every((r) => r.isActive)).toBe(true);
    expect(new Set(ROWS.map((r) => r.version)).size).toBe(1);
    expect(ROWS[0].version).toMatch(/^\d{4}-\d{2}-\d{2}\.\d$/);
  });

  it('sorts after every release any other migration ships (admission takes the greatest)', () => {
    const others = readdirSync(MIGRATIONS)
      .filter((f) => f.endsWith('.sql') && f !== FILE)
      .flatMap((f) => rowsOf(read(f)).map((r) => r.version));
    expect(others.length).toBeGreaterThanOrEqual(4);
    for (const version of others) {
      expect(ROWS[0].version > version, `${ROWS[0].version} must sort above ${version}`).toBe(true);
    }
  });

  it("keeps 0129's titles and the same four keys, so admission and the public RPC take it", () => {
    for (const locale of [CANDIDATE, STAFF]) {
      expect(row(locale).title).toBe(previous(locale).title);
      expect(row(locale).requiredConsents).toEqual(KEYS);
      expect(row(locale).requiredConsents).toEqual(previous(locale).requiredConsents);
      expect(row(locale).body.startsWith(`# ${row(locale).title}\n`)).toBe(true);
    }
  });

  it('shows a recording label true for both channels, matching the agreement line', () => {
    // A Google Meet records only the voice: no label may agree to camera video for every channel.
    for (const r of ROWS) {
      expect(r.body).toMatch(
        /^- Video and audio recording: your voice, and your camera video on our web page, may be/m,
      );
      const label = (R1_CONSENT_ITEMS[r.locale] ?? []).find(
        (item) => item.type === 'video_audio_recording',
      )?.label;
      expect(label, r.locale).toMatch(
        /^I agree to my voice, and my camera video on the interview web page, being recorded /,
      );
      for (const item of R1_CONSENT_ITEMS[r.locale] ?? []) {
        expect(item.label).not.toMatch(/camera video and voice/);
      }
    }
  });

  it('keeps a label for every key at the point of consent, matching an agreement line', () => {
    const agreement: Record<string, string> = {
      ai_interview: '- AI interview: ',
      video_audio_recording: '- Video and audio recording: ',
      ai_evaluation: '- AI evaluation: ',
      data_processing: '- Data processing: ',
    };
    for (const r of ROWS) {
      expect(r1ConsentItems(r.locale, r.requiredConsents)).toEqual(R1_CONSENT_ITEMS[r.locale]);
      for (const key of r.requiredConsents) {
        expect(r.body, `${r.locale} ${key}`).toContain(agreement[key]);
      }
    }
  });
});

describe('0145 text: true for the browser interview and for the Google Meet', () => {
  const BOTH: [string, RegExp][] = [
    ['Lexy, an AI', /^- An AI interviewer named Lexy, not a person, speaks with you by voice/m],
    ['about 30 minutes', /by voice for about 30 minutes\./],
    ['both channels', /either on our interview web page or in a Google Meet\./],
    ['browser camera', /On our interview web page, the page uses your camera and microphone\./],
    ['Meet is audio only', /In a Google Meet, only your voice is used\./],
    [
      'booking-page organiser',
      /^- If you booked on our booking page, the Google Meet is organised by Lexy's account\.$/m,
    ],
    ['Lexy in the Workspace', /^- Lexy's account is in our company Google Workspace\.$/m],
    [
      'other organiser',
      /^- If someone else booked the Google Meet for you, it is organised by the person who booked/m,
    ],
    ['guest participant', /joins the Google Meet as a guest participant named "Lexy"\./],
    ['may show unverified', /Google Meet may show Lexy as not signed in or as unverified\./],
    [
      'booking-page open meeting',
      /^- If you booked on our booking page, the meeting is open to anyone who has its link\.$/m,
    ],
    ['do not share', /^- Do not share the meeting link with anyone\.$/m],
    ['recorded by our service', /^- Our service records the (interview|dry run), not Google\./m],
    ['browser collects video', /^- On our interview web page: your camera video and your voice\.$/m],
    [
      'Meet collects voice and names',
      /^- In a Google Meet: your voice, the names shown in the meeting, and when people join and/m,
    ],
    ['booking page no plaintext', /^- We do not store what you type in readable form\.$/m],
    [
      'booking page digests',
      /we keep coded values of your email, mobile number and IP address\.$/m,
    ],
    ['recording consent', /your voice, and your camera video on our web page, may be recorded\./],
    ['Google processor', /^- Google \(Google Meet and Google Calendar\): hosts the Google Meet/m],
    ['Recall.ai processor', /^- Recall\.ai \(Tokyo, Japan\): runs the AI participant/m],
    [
      'Recall.ai keeps no media',
      /^- Recall\.ai is set to keep no audio, video or transcript of the meeting\.$/m,
    ],
    [
      'Recall.ai keeps names an hour',
      /^- Recall\.ai keeps the names shown in the meeting, and when people join and leave, for one/m,
    ],
    ['DeepSeek in the PRC', /DeepSeek processes and stores data in the People's Republic of China/],
    ['LiveKit fallback', /LiveKit runs on a server we operate at Fly\.io \(Singapore\) or/],
    ['Vercel hosting', /Vercel: hosts the interview web page and passes your requests/],
    ['recording retention', /^- Video or audio recording: 90 days, then it is deleted\.$/m],
    ['browser withdraw', /^- On our interview web page, use the withdraw option/m],
    [
      'booking-page manage link',
      /^- If you booked on our booking page, use the manage link in your invitation to cancel/m,
    ],
    ['manage cutoff', /^- The manage link cannot cancel in the last 30 minutes before the start:/m],
    ['other withdraw', /^- If someone else booked your Google Meet, contact the (hiring|project) team/m],
    ['withdrawal deletes', /^- We then delete any video or audio recording of you\.$/m],
    ['not penalised', /^- Withdrawing will not count against you\.$/m],
    ['complaints first', /^- Send questions and complaints about your data to the same contact/m],
    ['Data Protection Board', /Data Protection Board of India/],
  ];

  it.each(BOTH)('the candidate notice states: %s', (_label, pattern) => {
    expect(row(CANDIDATE).body).toMatch(pattern);
  });

  it.each(BOTH)('the staff dry-run notice states: %s', (_label, pattern) => {
    expect(row(STAFF).body).toMatch(pattern);
  });

  it('keeps each audience its own: the hiring team for candidates, the project team for staff', () => {
    expect(row(CANDIDATE).body).toMatch(/hiring team will arrange a human interview with you instead/);
    expect(row(CANDIDATE).body).toMatch(/may automatically update your application status/);
    expect(row(STAFF).body).toMatch(/It is not a real job application/);
    expect(row(STAFF).body).toMatch(/It is not used to make any decision about you/);
    expect(row(STAFF).body).not.toMatch(/hiring team/);
  });

  it('states the booking-page-only facts only for a booking-page booking (an Ashby Meet differs)', () => {
    // M034 (D-M034-11): an Ashby Meet is organised by the HR scheduler, its access is runbook item
    // B3 and its invitation has no manage link, and HR attests consent to this same template.
    const scoped = /organised by Lexy's account|open to anyone|use the manage link/;
    for (const r of ROWS) {
      const lines = r.body.split('\n').filter((line) => scoped.test(line));
      expect(lines, r.locale).toHaveLength(3);
      for (const line of lines) expect(line).toMatch(/^- If you booked on our booking page, /);
      expect(r.body).not.toMatch(/It is not stored\./);
      expect(r.body).not.toMatch(/used only to find your application/);
    }
  });

  it('names Lexy and never Dex or Christy', () => {
    for (const r of ROWS) {
      expect(r.body).not.toMatch(/\bDex\b/);
      expect(r.body).not.toMatch(/christy/i);
      expect(r.body).toMatch(/\bLexy\b/);
    }
  });

  it('is clean text outside the open questions, and safe for the plain renderers', () => {
    for (const r of ROWS) {
      const rest = withoutQuestions(r.body);
      expect(rest).not.toMatch(/placeholder|todo|tbd|lorem|[[\]{}]/i);
      expect(r.body).not.toContain('\r');
      expect(r.body).toMatch(/^[\x20-\x7E\n]+$/);
      // The legacy join page strips `* _ ~ > backtick # before showing a body as plain text.
      expect(r.body.replace(/^#{1,2} /gm, '')).not.toMatch(/[*_`~>#]/);
      for (const line of r.body.split('\n')) {
        expect(line.length).toBeLessThanOrEqual(100);
        expect(line).not.toMatch(/^\s+/);
      }
    }
  });

  it('removes exactly these 0129 sentences, the list the PR gives Legal', () => {
    const removed = (locale: string): string[] => {
      const now = new Set(row(locale).body.split('\n'));
      return previous(locale).body.split('\n').filter((line) => !now.has(line));
    };
    const common = [
      '- An AI interviewer, not a person, speaks with you by voice for about 30 minutes.',
      '- Your camera video and your voice.',
    ];
    const tail = [
      '- LiveKit: relays live audio and video between your browser and our interview service.',
      '- Cloudflare R2: stores the video recording, if one is made.',
      '- Video recording: 90 days, then it is deleted.',
    ];
    expect(removed(CANDIDATE)).toEqual([
      ...common,
      '- Video and audio recording: your camera video and voice may be recorded for the hiring team.',
      ...tail,
      '- Use the withdraw option on your interview page, or contact the hiring team.',
      '- We then delete any video recording of you.',
    ]);
    expect(removed(STAFF)).toEqual([
      ...common,
      '- Video and audio recording: your camera video and voice may be recorded for the project team.',
      ...tail,
      '- Use the withdraw option on your interview page, or contact the project team.',
      '- We then delete any video recording of you.',
    ]);
  });
});

describe('0145 LEGAL DRAFT gate', () => {
  it('puts every open question for Legal on a whole line of one exact form', () => {
    for (const r of ROWS) {
      const brackets = r.body.split('\n').filter((line) => /[[\]]/.test(line));
      expect(brackets).toEqual(questionsOf(r.body));
      for (const q of questionsOf(r.body)) expect(q).toMatch(/\?\]$/);
    }
  });

  it('carries the draft header exactly while any question is open, and no question after', () => {
    const open = ROWS.flatMap((r) => questionsOf(r.body));
    if (IS_DRAFT) {
      expect(open.length).toBeGreaterThan(0);
      expect(COMMENTS).toMatch(/Do not merge or deploy until the owner and Legal approve/);
    } else {
      // Approved: the header is gone, so no question for Legal may ship to a candidate.
      expect(MIGRATION).not.toContain('LEGAL DRAFT');
      expect(open).toEqual([]);
    }
  });

  it('asks both audiences the same open questions (only the candidate/participant word differs)', () => {
    const norm = (q: string): string => q.replace(/\b(candidate|participant)\b/, 'person');
    expect(questionsOf(row(STAFF).body).map(norm)).toEqual(
      questionsOf(row(CANDIDATE).body).map(norm),
    );
  });

  it('ignores open questions in the SQL clean-text check by the same whole-line form', () => {
    expect(sqlConstant(/legal_question constant text := '([^']+)'/)).toBe(
      String.raw`^- \[Question for Legal: [^]]*\]$`,
    );
    expect(ASSERT_SQL).toMatch(/regexp_replace\(body, legal_question, '', 'gn'\)/);
  });

  it('records the sign-off, release and renumbering rules in the header', () => {
    expect(COMMENTS).toMatch(/SIGN-OFF: Legal and the owner sign off the exact two bodies/);
    expect(COMMENTS).toMatch(/the 0129 sign-off does not carry over/);
    expect(COMMENTS).toMatch(/renumber to the next free number before merge/);
    expect(COMMENTS).toContain('Consent template releases');
    expect(COMMENTS).toContain('app/api/src/lib/r1/consent-items.ts');
    expect(COMMENTS).toMatch(/This release CHANGES the recording label/);
    expect(COMMENTS).toMatch(/merge S06 before this release/);
  });

  it('gates the release in the runbook on S06, the Workspace check and its other facts', () => {
    const at = RUNBOOK.indexOf('## Consent template releases');
    expect(at).toBeGreaterThan(-1);
    const next = RUNBOOK.indexOf('\n## ', at + 1);
    const section = RUNBOOK.slice(at, next === -1 ? undefined : next);
    expect(section).toMatch(/\*\*S06 merges before 0145\*\*/);
    expect(section).toMatch(/check that S06 \(the manage-page re-consent route\) is on main/);
    expect(section).toMatch(/\*\*Workspace check \(blocking, before Legal approves the text and again/);
    expect(section).toMatch(/units of\s+the HR schedulers who book Lexy in Ashby/);
    expect(section).toMatch(/`R1_MEET_PUBLIC_MANAGE_CUTOFF_MINUTES` stays 30/);
    expect(section).toMatch(/participant names and join and leave events for one hour/);
    expect(section).toMatch(/keyed digests \(HMAC\) of the typed email and mobile number/);
    expect(section).toMatch(/0145\s+changes the recording label/);
  });
});

describe('0145 verification block and the SQL assertions', () => {
  it('is a read-only block after the insert', () => {
    expect(VERIFY).not.toBe('');
    expect(MIGRATION.indexOf('do $verify$')).toBeGreaterThan(MIGRATION.indexOf('insert into'));
    const code = VERIFY.replace(/'(?:[^']|'')*'/g, "''");
    expect(code).not.toMatch(/\b(insert|update|delete|create|alter|drop|grant|revoke|truncate)\b/i);
  });

  it('pins the release, the keys and the md5 digest of each body as shipped', () => {
    expect(VERIFY).toContain(`v_release constant text := '${ROWS[0].version}'`);
    const keys = VERIFY.match(/v_keys constant jsonb :=\s*'(\[[^\]]*\])'::jsonb/);
    expect(keys && (JSON.parse(keys[1]) as string[])).toEqual(KEYS);
    expect(VERIFY).toContain(`v_candidate_md5 constant text := '${md5(row(CANDIDATE).body)}'`);
    expect(VERIFY).toContain(`v_staff_md5 constant text := '${md5(row(STAFF).body)}'`);
    expect(md5(row(CANDIDATE).body)).not.toBe(md5(row(STAFF).body));
  });

  it('raises unless both rows, keys, digests and the greatest active version hold', () => {
    expect(VERIFY).toMatch(/v_rows <> 2 or v_active <> 2/);
    expect(VERIFY).toMatch(/locale = 'en-IN' and is_active\s+and required_consents = v_keys/);
    expect(VERIFY).toMatch(/locale = 'en-IN-x-staff' and is_active\s+and required_consents = v_keys/);
    expect(VERIFY).toMatch(/select max\(version\) into v_newest[\s\S]*where is_active;/);
    expect(VERIFY).toMatch(/v_newest is distinct from v_release/);
    expect(VERIFY.match(/raise exception '0145: /g)).toHaveLength(4);
  });

  it('is the release the SQL assertions prove, with the same digests and the 0129 release superseded', () => {
    expect(sqlConstant(/\brelease constant text := '([^']+)'/)).toBe(ROWS[0].version);
    expect(sqlConstant(/\bcandidate_md5 constant text := '([0-9a-f]{32})'/)).toBe(
      md5(row(CANDIDATE).body),
    );
    expect(sqlConstant(/\bstaff_md5 constant text := '([0-9a-f]{32})'/)).toBe(md5(row(STAFF).body));
    expect(sqlConstant(/\bsuperseded constant text := '([^']+)'/)).toBe(PREVIOUS[0].version);
    expect(ASSERT_SQL).toContain('a full consent to the superseded candidate notice refuses admission');
    expect(ASSERT_SQL).toContain('a full consent to the first staff notice refuses admission');
  });
});
