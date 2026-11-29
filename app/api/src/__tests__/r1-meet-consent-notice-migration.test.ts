/**
 * 0149 (M035 S10): the R1 consent notices that describe the Google Meet interview with Lexy as well
 * as the browser interview, read as TEXT. A LEGAL DRAFT until the owner and Legal approve it.
 *
 * The Meet wording is a second axis next to M037's interview length (0148), so 0149 ships TWO
 * releases, both INACTIVE, and the notice in force is one corner of a square:
 *
 *                     Meet wording off        Meet wording on
 *   legacy (30 min)   2026-10-16.1 (0129)     2026-12-03.1 (0149)
 *   staged (35 min)   2026-12-02.1 (0148)     2026-12-03.2 (0149)
 *
 * The behavioural proof (rows inactive, every edge of the square both ways, the refused steps, the
 * paused guard, idempotent repeats, immutability, re-consent, readiness and grants) is
 * app/supabase/tests/r1_meet_consent_assert.sql, which runs in supabase-ci against the full chain.
 * This file is the cheap half:
 *   - the frame: one function naming the versions, four inactive rows, four replaced or new
 *     functions, a read-only verification block; the trigger of 0148 is not touched;
 *   - the rows: per audience, each Meet body is its base body with the SAME Meet sentences, and the
 *     two Meet bodies differ only in the length sentence; the md5 digests a sign-off is bound to;
 *   - the text: true for both channels, Lexy never Dex, the booking-page-only facts scoped;
 *   - the LEGAL DRAFT gate: open questions are whole lines of one exact form;
 *   - the functions: the edges the selection allows, the Meet switch, the rollout keeping the Meet
 *     wording, readiness under either staged notice, owner-only grants;
 *   - the API and web constants agree with the migration's one place for the versions;
 *   - the runbook carries the owner steps and every refusal status.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { R1_CONSENT_ITEMS, R1_MEET_CONSENT_ITEMS, r1ConsentItems } from '../lib/r1/consent-items.js';
import {
  R1_LEGACY_CONSENT_RELEASE,
  R1_LEGACY_MEET_CONSENT_RELEASE,
  R1_MEET_CONSENT_RELEASES,
  R1_STAGED_CONSENT_RELEASE,
  R1_STAGED_MEET_CONSENT_RELEASE,
} from '../lib/r1/consent-releases.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SUPABASE = path.resolve(HERE, '../../../supabase');
const MIGRATIONS = path.join(SUPABASE, 'migrations');
const REPO = path.resolve(SUPABASE, '..', '..');
const FILE = '0149_r1_meet_consent_notice.sql';

/** Windows checkouts may be CRLF; the repository content is LF. */
const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const read = (name: string): string => lf(readFileSync(path.join(MIGRATIONS, name), 'utf8'));
const readRepo = (rel: string): string => lf(readFileSync(path.join(REPO, rel), 'utf8'));

const MIGRATION = read(FILE);
const SUITE = readRepo('app/supabase/tests/r1_meet_consent_assert.sql');
const RUNNER = readRepo('scripts/test-r1-foundation.sh');
const RUNBOOK = readRepo('docs/runbooks/r1-operations.md');
const WEB_NOTICE = readRepo('app/web/src/lib/r1/r1-notice-text.ts');
const numbered = readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();

const CANDIDATE = 'en-IN';
const STAFF = 'en-IN-x-staff';
const KEYS = ['ai_interview', 'video_audio_recording', 'ai_evaluation', 'data_processing'];
const DRAFT_HEADER = '-- LEGAL DRAFT, NOT APPROVED.';
/** The only form an open question for Legal may take inside a body: one whole bullet line. */
const LEGAL_QUESTION = /^- \[Question for Legal: [^\]]*\]$/gm;
const LEGACY_LENGTH = 'speaks with you by voice for about 30 minutes.';
const STAGED_LENGTH = 'speaks with you by voice for about 35 minutes.';

const md5 = (text: string): string => createHash('md5').update(text, 'utf8').digest('hex');
const between = (text: string, start: string, end: string): string => {
  const at = text.indexOf(start);
  expect(at, start).toBeGreaterThan(-1);
  const stop = text.indexOf(end, at + start.length);
  expect(stop, end).toBeGreaterThan(at);
  return text.slice(at, stop);
};

/** §1: the version of each corner, as the migration names it (the one place). */
const LOOKUP = between(MIGRATION, 'create or replace function screening_v2.r1_consent_release_for(', '\n$$;');
const corner = (pattern: RegExp): string => {
  const m = LOOKUP.match(pattern);
  if (!m) throw new Error(`r1_consent_release_for is missing ${pattern}`);
  return m[1]!;
};
const V = {
  legacy: corner(/when not p_staged and not p_meet then '([^']+)'/),
  staged: corner(/when p_staged and not p_meet then '([^']+)'/),
  legacyMeet: corner(/when not p_staged and p_meet then '([^']+)'/),
  stagedMeet: corner(/else '([^']+)'/),
};
const versionOf = (staged: string, meet: string): string => {
  const table: Record<string, string> = {
    'false,false': V.legacy, 'true,false': V.staged, 'false,true': V.legacyMeet, 'true,true': V.stagedMeet,
  };
  return table[`${staged},${meet}`]!;
};

interface Row {
  version: string;
  locale: string;
  title: string;
  body: string;
  requiredConsents: string[];
  isActive: boolean;
}

/** A row of 0149 names its version through r1_consent_release_for; earlier ones by literal. */
const ROW = new RegExp(
  [
    String.raw`\(\s*(?:'([^']+)'|screening_v2\.r1_consent_release_for\((true|false), (true|false)\)),`,
    String.raw`\s*'([^']+)',\s*'([^']+)',`,
    String.raw`\s*replace\(\$notice\$([\s\S]*?)\$notice\$, chr\(13\), ''\),`,
    String.raw`\s*'(\[[^\]]*\])'::jsonb,\s*(true|false)\s*\)`,
  ].join(''),
  'g',
);
function rowsOf(text: string): Row[] {
  return [...text.matchAll(ROW)].map((m) => ({
    version: m[1] ?? versionOf(m[2]!, m[3]!),
    locale: m[4]!,
    title: m[5]!,
    body: m[6]!,
    requiredConsents: JSON.parse(m[7]!) as string[],
    isActive: m[8] === 'true',
  }));
}

const ROWS = rowsOf(MIGRATION);
const BASE = [...rowsOf(read('0129_r1_consent_thirty_minutes.sql')), ...rowsOf(read('0148_r1_staged_consent.sql'))];
const find = (rows: Row[], version: string, locale: string): Row => {
  const found = rows.find((r) => r.version === version && r.locale === locale);
  if (!found) throw new Error(`no ${version} ${locale} row`);
  return found;
};
const meet = (staged: boolean, locale: string): Row => find(ROWS, staged ? V.stagedMeet : V.legacyMeet, locale);
const base = (staged: boolean, locale: string): Row => find(BASE, staged ? V.staged : V.legacy, locale);
const CORNERS = [false, true].flatMap((staged) => [CANDIDATE, STAFF].map((locale) => ({ staged, locale })));

const VERIFY = (MIGRATION.match(/\ndo \$verify\$([\s\S]*?)\$verify\$;/) ?? ['', ''])[1]!;
/** The migration with comments, dollar-quoted bodies and string literals blanked out. */
const CODE = MIGRATION.replace(/\$notice\$[\s\S]*?\$notice\$/g, "''")
  .replace(/--[^\n]*/g, '')
  .replace(/'(?:[^']|'')*'/g, "''");
/** The migration's own comment text. */
const COMMENTS = MIGRATION.replace(/\$notice\$[\s\S]*?\$notice\$/g, '')
  .split('\n')
  .filter((line) => line.startsWith('--'))
  .map((line) => line.replace(/^--\s?/, ''))
  .join('\n');
const fn = (name: string): string =>
  between(MIGRATION, `create or replace function screening_v2.${name}(`, '\n$$;');

const questionsOf = (body: string): string[] => body.match(LEGAL_QUESTION) ?? [];
const withoutQuestions = (body: string): string => body.replace(LEGAL_QUESTION, '');
const IS_DRAFT = MIGRATION.includes(`\n${DRAFT_HEADER} `);
/** Lines of `after` not in `before`, and of `before` not in `after`, in order. */
const lineDiff = (before: string, after: string) => {
  const was = new Set(before.split('\n'));
  const now = new Set(after.split('\n'));
  return {
    added: after.split('\n').filter((l) => !was.has(l)),
    removed: before.split('\n').filter((l) => !now.has(l)),
  };
};

describe('0149 file frame', () => {
  it('is the only 0149 migration, an R1-lane file after M037\'s 0148, and 0145 stays unused', () => {
    expect(numbered.filter((f) => f.startsWith('0149_'))).toEqual([FILE]);
    expect(numbered.filter((f) => f.startsWith('0145_'))).toEqual([]);
    expect(FILE).toMatch(/^0149_r1_[a-z0-9_]+\.sql$/);
    expect(numbered.indexOf(FILE)).toBeGreaterThan(numbered.indexOf('0148_r1_staged_consent.sql'));
  });

  it('opens with a LOCAL lock_timeout, ends by reloading PostgREST, keeps lines within 100 columns', () => {
    expect(MIGRATION.startsWith("set local lock_timeout = '10s';\n")).toBe(true);
    expect(MIGRATION.endsWith("notify pgrst, 'reload schema';\n")).toBe(true);
    expect(MIGRATION.split('\n').filter((line) => [...line].length > 100)).toEqual([]);
    expect(MIGRATION).not.toMatch(/\r/);
  });

  it('defines exactly the version lookup, the selection, the Meet switch, the rollout and readiness', () => {
    expect([...CODE.matchAll(/create or replace function screening_v2\.([a-z0-9_]+)\(/g)].map((m) => m[1])).toEqual([
      'r1_consent_release_for',
      'r1_select_consent_release',
      'r1_set_meet_notice',
      'r1_set_staged_rollout',
      'r1_staged_readiness',
    ]);
    // 0148's immutability trigger is kept as shipped: is_active changes only inside the selection.
    expect(CODE).not.toMatch(/prevent_interview_round_consent_template_mutation/);
    expect(CODE).not.toMatch(/\b(create|alter|drop) (table|trigger|index|view|policy|type)\b/i);
    expect(CODE).not.toMatch(/\b(truncate|delete from)\b/i);
  });

  it('writes the template table only by its INSERT and inside the selection, never anything else', () => {
    const writes = [...CODE.matchAll(/\b(insert into|update)\s+(screening_v2\.\w+)/g)].map((m) => `${m[1]} ${m[2]}`);
    expect(writes).toEqual([
      'insert into screening_v2.interview_round_consent_templates',
      'update screening_v2.interview_round_consent_templates',
      'update screening_v2.interview_round_consent_templates',
    ]);
    const select = fn('r1_select_consent_release');
    expect(select.match(/update screening_v2\.interview_round_consent_templates/g)).toHaveLength(2);
    expect(MIGRATION.match(/set_config\('screening_v2\.r1_consent_release_change', 'on', true\)/g)).toHaveLength(1);
    expect(MIGRATION.match(/set_config\('screening_v2\.r1_consent_release_change', 'off', true\)/g)).toHaveLength(1);
    expect(select).toContain("set_config('screening_v2.r1_consent_release_change', 'on', true)");
    expect(select).toContain("set_config('screening_v2.r1_consent_release_change', 'off', true)");
  });

  it('names every version in ONE place: r1_consent_release_for', () => {
    const literal = /'\d{4}-\d{2}-\d{2}\.\d+'/g;
    const code = MIGRATION.replace(/\$notice\$[\s\S]*?\$notice\$/g, '').replace(/--[^\n]*/g, '');
    const outside = code.replace(LOOKUP, '');
    // The comments on the functions are prose; none of them may carry a version either.
    expect(outside.match(literal) ?? []).toEqual([]);
    expect(LOOKUP.match(literal)).toHaveLength(4);
  });

  it('re-applies as a no-op and strips the carriage returns of a Windows checkout', () => {
    expect(CODE).toMatch(/on conflict \(version, locale\) do nothing/);
    expect(MIGRATION.match(/replace\(\$notice\$/g)).toHaveLength(4);
    expect(MIGRATION.match(/, chr\(13\), ''\)/g)).toHaveLength(4);
  });
});

describe('0149 versions', () => {
  it('names the two plain releases of 0129 and 0148 and two later Meet releases', () => {
    expect(V.legacy).toBe('2026-10-16.1');
    expect(V.staged).toBe('2026-12-02.1');
    expect(new Set(Object.values(V)).size).toBe(4);
    for (const v of [V.legacyMeet, V.stagedMeet]) expect(v).toMatch(/^\d{4}-\d{2}-\d{2}\.\d$/);
  });

  it('sorts both Meet releases after every release any other migration ships', () => {
    const others = numbered.filter((f) => f !== FILE).flatMap((f) => rowsOf(read(f)).map((r) => r.version));
    expect(others).toContain('2026-12-02.1');
    for (const version of others) {
      expect(V.legacyMeet > version, `${V.legacyMeet} must sort above ${version}`).toBe(true);
      expect(V.stagedMeet > version, `${V.stagedMeet} must sort above ${version}`).toBe(true);
    }
  });

  it('agrees with the API constants and the web constant', () => {
    expect([R1_LEGACY_CONSENT_RELEASE, R1_STAGED_CONSENT_RELEASE, R1_LEGACY_MEET_CONSENT_RELEASE, R1_STAGED_MEET_CONSENT_RELEASE])
      .toEqual([V.legacy, V.staged, V.legacyMeet, V.stagedMeet]);
    expect(R1_MEET_CONSENT_RELEASES).toEqual([V.legacyMeet, V.stagedMeet]);
    expect(WEB_NOTICE).toContain(
      `R1_MEET_NOTICE_RELEASES: readonly string[] = Object.freeze(['${V.legacyMeet}', '${V.stagedMeet}']);`,
    );
  });
});

describe('0149 rows', () => {
  it('ships a candidate row and a staff row for each Meet release, all INACTIVE', () => {
    expect(ROWS.map((r) => `${r.version} ${r.locale}`)).toEqual([
      `${V.legacyMeet} ${CANDIDATE}`, `${V.legacyMeet} ${STAFF}`,
      `${V.stagedMeet} ${CANDIDATE}`, `${V.stagedMeet} ${STAFF}`,
    ]);
    expect(ROWS.every((r) => !r.isActive)).toBe(true);
    const insert = between(MIGRATION, 'insert into screening_v2.interview_round_consent_templates', 'on conflict');
    expect(insert.match(/^ {4}false$/gm)).toHaveLength(4);
    expect(insert).not.toMatch(/^ {4}true$/m);
  });

  it.each(CORNERS)('keeps the title and keys of its base release (staged $staged, $locale)', ({ staged, locale }) => {
    expect(meet(staged, locale).title).toBe(base(staged, locale).title);
    expect(meet(staged, locale).requiredConsents).toEqual(KEYS);
    expect(meet(staged, locale).requiredConsents).toEqual(base(staged, locale).requiredConsents);
    expect(meet(staged, locale).body.startsWith(`# ${meet(staged, locale).title}\n`)).toBe(true);
  });

  it.each([CANDIDATE, STAFF])('%s: the two Meet bodies differ only in the length sentence', (locale) => {
    const legacy = meet(false, locale).body;
    const staged = meet(true, locale).body;
    expect(legacy.split(LEGACY_LENGTH)).toHaveLength(2);
    expect(staged).toBe(legacy.replace(LEGACY_LENGTH, STAGED_LENGTH));
    expect(staged).not.toMatch(/about 30 minutes\./);
    // The other thirties are the manage cutoff and the calendar retention, and stay.
    expect(staged).toMatch(/cannot cancel in the last 30 minutes before the start/);
    expect(staged).toMatch(/about 30 days after the (interview|dry run)/);
  });

  it.each([CANDIDATE, STAFF])('%s: the Meet sentences are the same against either base', (locale) => {
    const onLegacy = lineDiff(base(false, locale).body, meet(false, locale).body);
    const onStaged = lineDiff(base(true, locale).body, meet(true, locale).body);
    const sameLength = (lines: string[]) => lines.map((l) => l.replace(/about 3[05] minutes\./, 'about N minutes.'));
    expect(sameLength(onStaged.added)).toEqual(sameLength(onLegacy.added));
    expect(sameLength(onStaged.removed)).toEqual(sameLength(onLegacy.removed));
  });

  it('removes exactly these sentences of the base, the list the PR gives Legal', () => {
    const common = (length: string) => [
      `- An AI interviewer, not a person, ${length}`,
      '- Your camera video and your voice.',
    ];
    const tail = [
      '- LiveKit: relays live audio and video between your browser and our interview service.',
      '- Cloudflare R2: stores the video recording, if one is made.',
      '- Video recording: 90 days, then it is deleted.',
    ];
    for (const staged of [false, true]) {
      const length = staged ? STAGED_LENGTH : LEGACY_LENGTH;
      expect(lineDiff(base(staged, CANDIDATE).body, meet(staged, CANDIDATE).body).removed).toEqual([
        ...common(length),
        '- Video and audio recording: your camera video and voice may be recorded for the hiring team.',
        ...tail,
        '- Use the withdraw option on your interview page, or contact the hiring team.',
        '- We then delete any video recording of you.',
      ]);
      expect(lineDiff(base(staged, STAFF).body, meet(staged, STAFF).body).removed).toEqual([
        ...common(length),
        '- Video and audio recording: your camera video and voice may be recorded for the project team.',
        ...tail,
        '- Use the withdraw option on your interview page, or contact the project team.',
        '- We then delete any video recording of you.',
      ]);
    }
  });

  it('shows the Meet recording label at the point of consent under these releases only', () => {
    const agreement: Record<string, string> = {
      ai_interview: '- AI interview: ',
      video_audio_recording: '- Video and audio recording: ',
      ai_evaluation: '- AI evaluation: ',
      data_processing: '- Data processing: ',
    };
    for (const r of ROWS) {
      expect(r.body).toMatch(/^- Video and audio recording: your voice, and your camera video on our web page, may be/m);
      expect(r1ConsentItems(r.locale, r.requiredConsents, r.version)).toEqual(R1_MEET_CONSENT_ITEMS[r.locale]);
      for (const key of r.requiredConsents) expect(r.body, `${r.locale} ${key}`).toContain(agreement[key]);
      const label = R1_MEET_CONSENT_ITEMS[r.locale]!.find((item) => item.type === 'video_audio_recording')?.label;
      expect(label, r.locale).toMatch(/^I agree to my voice, and my camera video on the interview web page, being recorded /);
    }
    // The bases keep their own label: shipping 0149 changes nothing a person agrees to.
    for (const r of BASE) {
      expect(r1ConsentItems(r.locale, r.requiredConsents, r.version)).toEqual(R1_CONSENT_ITEMS[r.locale]);
    }
  });
});

describe('0149 text: true for the browser interview and for the Google Meet', () => {
  const ALL: [string, RegExp][] = [
    ['Lexy, an AI', /^- An AI interviewer named Lexy, not a person, speaks with you by voice/m],
    ['both channels', /either on our interview web page or in a Google Meet\./],
    ['browser camera', /On our interview web page, the page uses your camera and microphone\./],
    ['Meet is audio only', /In a Google Meet, only your voice is used\./],
    ['booking-page organiser', /^- If you booked on our booking page, the Google Meet is organised by Lexy's account\.$/m],
    ['Lexy in the Workspace', /^- Lexy's account is in our company Google Workspace\.$/m],
    ['other organiser', /^- If someone else booked the Google Meet for you, it is organised by the person who booked/m],
    ['guest participant', /joins the Google Meet as a guest participant named "Lexy"\./],
    ['may show unverified', /Google Meet may show Lexy as not signed in or as unverified\./],
    ['booking-page open meeting', /^- If you booked on our booking page, the meeting is open to anyone who has its link\.$/m],
    ['do not share', /^- Do not share the meeting link with anyone\.$/m],
    ['recorded by our service', /^- Our service records the (interview|dry run), not Google\./m],
    ['browser collects video', /^- On our interview web page: your camera video and your voice\.$/m],
    ['Meet collects voice and names', /^- In a Google Meet: your voice, the names shown in the meeting, and when people join and/m],
    ['booking page no plaintext', /^- We do not store what you type in readable form\.$/m],
    ['booking page digests', /we keep coded values of your email, mobile number and IP address\.$/m],
    ['recording consent', /your voice, and your camera video on our web page, may be recorded\./],
    ['Google processor', /^- Google \(Google Meet and Google Calendar\): hosts the Google Meet/m],
    ['Recall.ai processor', /^- Recall\.ai \(Tokyo, Japan\): runs the AI participant/m],
    ['Recall.ai keeps no media', /^- Recall\.ai is set to keep no audio, video or transcript of the meeting\.$/m],
    ['Recall.ai keeps names an hour', /^- Recall\.ai keeps the names shown in the meeting, and when people join and leave, for one/m],
    ['DeepSeek in the PRC', /DeepSeek processes and stores data in the People's Republic of China/],
    ['LiveKit fallback', /LiveKit runs on a server we operate at Fly\.io \(Singapore\) or/],
    ['Vercel hosting', /Vercel: hosts the interview web page and passes your requests/],
    ['recording retention', /^- Video or audio recording: 90 days, then it is deleted\.$/m],
    ['browser withdraw', /^- On our interview web page, use the withdraw option/m],
    ['booking-page manage link', /^- If you booked on our booking page, use the manage link in your invitation to cancel/m],
    ['manage cutoff', /^- The manage link cannot cancel in the last 30 minutes before the start:/m],
    ['other withdraw', /^- If someone else booked your Google Meet, contact the (hiring|project) team/m],
    ['withdrawal deletes', /^- We then delete any video or audio recording of you\.$/m],
    ['not penalised', /^- Withdrawing will not count against you\.$/m],
    ['complaints first', /^- Send questions and complaints about your data to the same contact/m],
    ['Data Protection Board', /Data Protection Board of India/],
  ];

  it.each(CORNERS)('states every Meet fact (staged $staged, $locale)', ({ staged, locale }) => {
    const body = meet(staged, locale).body;
    for (const [label, pattern] of ALL) expect(body, label).toMatch(pattern);
    expect(body).toContain(staged ? STAGED_LENGTH : LEGACY_LENGTH);
  });

  it('speaks of the dry run, not the interview, in every Meet line of the staff notice (S10 review R7)', () => {
    // "interview web page" and "interview service" are names the staff base already uses.
    for (const staged of [false, true]) {
      const added = lineDiff(base(staged, STAFF).body, meet(staged, STAFF).body).added;
      const stray = added.filter((l) => /\bthe interview\b/.test(l.replace(/interview (web page|service)/g, '')));
      expect(stray, `staged ${staged}`).toEqual([]);
      expect(added).toContain('- LiveKit: relays the live audio and video of the dry run to and from our interview service.');
      expect(added).toContain("- Booking page invitations: Lexy's calendar event is deleted about 30 days after the dry run.");
    }
    for (const staged of [false, true]) {
      expect(meet(staged, CANDIDATE).body).toContain(
        '- LiveKit: relays the live audio and video of the interview to and from our interview service.',
      );
    }
  });

  it('keeps each audience its own: the hiring team for candidates, the project team for staff', () => {
    for (const staged of [false, true]) {
      expect(meet(staged, CANDIDATE).body).toMatch(/hiring team will arrange a human interview with you instead/);
      expect(meet(staged, CANDIDATE).body).toMatch(/may automatically update your application status/);
      expect(meet(staged, STAFF).body).toMatch(/It is not a real job application/);
      expect(meet(staged, STAFF).body).toMatch(/It is not used to make any decision about you/);
      expect(meet(staged, STAFF).body).not.toMatch(/hiring team/);
    }
  });

  it('states the booking-page-only facts only for a booking-page booking (an Ashby Meet differs)', () => {
    // M034 (D-M034-11): an Ashby Meet is organised by the HR scheduler, its access is runbook item
    // B3 and its invitation has no manage link, and HR attests consent to this same template.
    const scoped = /organised by Lexy's account|open to anyone|use the manage link/;
    for (const r of ROWS) {
      const lines = r.body.split('\n').filter((line) => scoped.test(line));
      expect(lines, r.locale).toHaveLength(3);
      for (const line of lines) expect(line).toMatch(/^- If you booked on our booking page, /);
    }
  });

  it('names Lexy and never Dex or Christy', () => {
    for (const r of ROWS) {
      expect(r.body).not.toMatch(/\bDex\b/);
      expect(r.body).not.toMatch(/christy/i);
      expect(r.body).toMatch(/\bLexy\b/);
    }
  });

  it('is clean ASCII text outside the open questions, and safe for the plain renderers', () => {
    for (const r of ROWS) {
      expect(withoutQuestions(r.body)).not.toMatch(/placeholder|todo|tbd|lorem|[[\]{}]/i);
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
});

describe('0149 LEGAL DRAFT gate', () => {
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
      expect(MIGRATION).not.toContain('LEGAL DRAFT');
      expect(open).toEqual([]);
    }
  });

  it('asks the same open questions in all four bodies (only the candidate/participant word differs)', () => {
    const norm = (q: string): string => q.replace(/\b(candidate|participant)\b/, 'person');
    const first = questionsOf(meet(false, CANDIDATE).body).map(norm);
    for (const { staged, locale } of CORNERS) {
      expect(questionsOf(meet(staged, locale).body).map(norm), `${staged} ${locale}`).toEqual(first);
    }
  });

  it('records the sign-off, the labels and the renumbering in the header', () => {
    expect(COMMENTS).toMatch(/SIGN-OFF: Legal and the owner sign off the exact four bodies/);
    expect(COMMENTS).toMatch(/the 0129 and 0148 sign-offs do not carry over/);
    expect(COMMENTS).toMatch(/renumbered to 0149 after M037's 0147 and 0148 merged/);
    expect(COMMENTS).toMatch(/Consent template\s+releases/);
    expect(COMMENTS).toContain('app/api/src/lib/r1/consent-items.ts');
    expect(COMMENTS).toMatch(/Under\s+the two Meet releases only, the recording label reads/);
  });
});

describe('0149 functions', () => {
  it('the selection allows the eight edges of the square and nothing else, paused, idempotent', () => {
    const select = fn('r1_select_consent_release');
    expect(select).toContain('c_legacy constant text := screening_v2.r1_consent_release_for(false, false);');
    expect(select).toContain('c_staged_meet constant text := screening_v2.r1_consent_release_for(true, true);');
    const edges = between(select, '(p_expected_version, p_target_version) not in (', ') then');
    expect([...edges.matchAll(/\((c_\w+), (c_\w+)\)/g)].map((m) => `${m[1]}>${m[2]}`).sort()).toEqual([
      'c_legacy>c_legacy_meet', 'c_legacy>c_staged', 'c_legacy_meet>c_legacy', 'c_legacy_meet>c_staged_meet',
      'c_staged>c_legacy', 'c_staged>c_staged_meet', 'c_staged_meet>c_legacy_meet', 'c_staged_meet>c_staged',
    ]);
    expect(select).toContain('from screening_v2.r1_settings where singleton for update');
    for (const status of ['invalid_request', 'settings_missing', 'release_conflict', 'not_paused', 'sessions_live', 'meet_live', 'release_unavailable']) {
      expect(select, status).toContain(`'${status}'`);
    }
    expect(select.indexOf("'changed', false")).toBeLessThan(select.indexOf("'not_paused'"));
    // S10 review R5: "already there" is ok only in a clean corner; a mixed state is release_conflict.
    expect(select.indexOf('if not v_clean then')).toBeGreaterThan(-1);
    expect(select.indexOf('if not v_clean then')).toBeLessThan(select.indexOf("'changed', false"));
    expect(select).toContain("return jsonb_build_object('status', 'release_conflict', 'version', v_current, 'clean', false);");
    expect(select).toMatch(/where is_active and version > c_legacy and version <> v_current\);/);
    // The release replaced goes off, except the legacy rows, which are never turned off.
    expect(select).toContain('where version = p_expected_version and version <> c_legacy and is_active;');
    expect(select).toMatch(/version in \(c_staged, c_legacy_meet, c_staged_meet\)\s+and version <> p_target_version/);
  });

  it('the Meet switch keeps the length in force and steps through the selection', () => {
    const meetSwitch = fn('r1_set_meet_notice');
    expect(meetSwitch).toContain("p_target_mode not in ('on', 'off')");
    expect(meetSwitch).toContain('from screening_v2.r1_settings where singleton for update');
    expect(meetSwitch).toContain("return jsonb_build_object('status', 'release_conflict', 'version', v_current);");
    expect(meetSwitch).toContain('screening_v2.r1_consent_release_for(v_staged, not v_on)');
    expect(meetSwitch).toContain('screening_v2.r1_consent_release_for(v_staged, v_on), p_now)');
    expect(meetSwitch).not.toMatch(/set_config|update screening_v2/);
  });

  it('the rollout moves the length within the Meet wording in force, all or nothing, hold first', () => {
    const rollout = fn('r1_set_staged_rollout');
    expect(rollout.indexOf('r1_set_admission_hold(')).toBeLessThan(rollout.indexOf('select max(version) into v_current'));
    expect(rollout.indexOf('select max(version) into v_current')).toBeLessThan(rollout.indexOf('r1_select_consent_release('));
    expect(rollout).toContain('screening_v2.r1_consent_release_for(not v_staged, v_meet)');
    expect(rollout).toContain('screening_v2.r1_consent_release_for(v_staged, v_meet), p_now)');
    expect(rollout).toContain('exception when raise_exception then');
    expect(rollout).toContain("'hold_refused'");
    expect(rollout).toContain("'notice_refused'");
  });

  it('readiness is ready under the staged notice of the Meet wording in force, counts only', () => {
    const readiness = fn('r1_staged_readiness');
    expect(readiness).toContain('stable');
    expect(readiness).toContain('v_staged_release := screening_v2.r1_consent_release_for(true, v_meet);');
    expect(readiness).toMatch(/v_ready := v_hold = 85 and v_bound = 2490 and v_current = v_staged_release\s+and v_staged_rows = 2;/);
    // The same on | off form as the Meet switch and the rollout answer (S10 review R6).
    expect(readiness).toContain("'meet_wording', case when v_meet then 'on' else 'off' end,");
    expect(readiness).toContain('select t.version = v_staged_release as on_staged');
    expect(readiness).not.toMatch(/'id'|\.id\b\s*,|candidate_id|email|name/);
  });

  it('grants: everything but readiness to no API role; readiness to service_role only', () => {
    for (const sig of [
      'r1_consent_release_for(boolean, boolean)',
      'r1_select_consent_release(text, text, timestamptz)',
      'r1_set_meet_notice(text, timestamptz)',
      'r1_set_staged_rollout(text, timestamptz)',
    ]) {
      expect(MIGRATION, sig).toContain(`revoke all on function screening_v2.${sig}\n  from public, anon, authenticated, service_role;`);
    }
    expect(MIGRATION).toContain('revoke all on function screening_v2.r1_staged_readiness(timestamptz)\n  from public, anon, authenticated;');
    expect(MIGRATION.match(/^grant /gm)).toEqual(['grant ']);
    expect(MIGRATION).toContain('grant execute on function screening_v2.r1_staged_readiness(timestamptz) to service_role;');
  });
});

describe('0149 verification block and the SQL assertions', () => {
  it('is a read-only block after the insert and the functions', () => {
    expect(VERIFY).not.toBe('');
    expect(MIGRATION.indexOf('do $verify$')).toBeGreaterThan(MIGRATION.indexOf('create or replace function screening_v2.r1_staged_readiness('));
    const code = VERIFY.replace(/'(?:[^']|'')*'/g, "''");
    expect(code).not.toMatch(/\b(insert|update|delete|create|alter|drop|grant|revoke|truncate|set_config)\b/i);
  });

  it('pins the md5 digest of each Meet body as shipped', () => {
    expect(VERIFY).toContain(`v_legacy_meet_candidate_md5 constant text := '${md5(meet(false, CANDIDATE).body)}'`);
    expect(VERIFY).toContain(`v_legacy_meet_staff_md5 constant text := '${md5(meet(false, STAFF).body)}'`);
    expect(VERIFY).toContain(`v_staged_meet_candidate_md5 constant text := '${md5(meet(true, CANDIDATE).body)}'`);
    expect(VERIFY).toContain(`v_staged_meet_staff_md5 constant text := '${md5(meet(true, STAFF).body)}'`);
    expect(new Set(ROWS.map((r) => md5(r.body))).size).toBe(4);
    // The base digests are still the bodies 0129 and 0148 pinned (so the extraction is the stored text).
    expect(BASE.map((r) => md5(r.body))).toEqual([
      '6f950eeda8dc15b59f76be0179bf3227', 'defbb70680828d785179758cfd34606a',
      'e8f74c283fd65622f5ab75a78294f8cf', '45a13ddf60e50ee654467370cd66ac65',
    ]);
  });

  it('holds on a fresh database and in production: 0 or 2 active, any corner in force', () => {
    expect(VERIFY).toMatch(/if v_active not in \(0, 2\) then/);
    expect(VERIFY).toMatch(/v_in_force not in \(v_legacy, v_staged, v_legacy_meet, v_staged_meet\)/);
    expect(VERIFY).toContain("replace(b.body_md, 'for about 30 minutes.', 'for about 35 minutes.')");
    expect(VERIFY).toMatch(/more than one release above % is active/);
    expect(VERIFY).not.toMatch(/v_newest is distinct from v_release/);
  });

  it('the SQL suite is wired into the R1 runner and pins the same digests and every edge', () => {
    expect(RUNNER).toContain('< "$TESTS/r1_meet_consent_assert.sql"');
    expect(RUNNER.indexOf('r1_staged_consent_assert.sql')).toBeLessThan(RUNNER.indexOf('r1_meet_consent_assert.sql'));
    for (const r of ROWS) expect(SUITE).toContain(`md5(body_md) = '${md5(r.body)}'`);
    for (const label of [
      'each Meet release ships exactly the candidate and staff rows, all INACTIVE',
      'is_active of a Meet row cannot be changed by a direct UPDATE',
      'a Meet row cannot be deleted',
      'only an edge of the square (and on | off) may be asked for',
      'the Meet switch refuses while admission is open',
      'the Meet switch refuses while an R1 session is live',
      'L -> LM: the Meet wording is on',
      'L -> LM: asking again is a no-op',
      'LM: the plain staged step is release_conflict',
      'LM -> SM: the rollout sets hold 85 and the staged Meet notice',
      'SM: readiness says ready under the staged Meet notice',
      'SM -> S: the Meet wording is off',
      'S -> SM: the Meet wording on under the staged length',
      'SM -> LM: the rollback sets hold 65 and the legacy Meet notice',
      'LM -> L: the Meet wording is off',
      'no consent row was rewritten or deleted by any step',
      'the Meet switch never replaces a release that is not a corner',
      'a refused notice still undoes the hold it followed (all or nothing)',
      'is not callable by',
      'r1_staged_readiness is service_role only',
    ]) {
      expect(SUITE, label).toContain(label);
    }
    expect(SUITE.trimEnd().endsWith('rollback;')).toBe(true);
  });
});

describe('0149 runbook', () => {
  const section = (() => {
    const at = RUNBOOK.indexOf('## Consent template releases');
    expect(at).toBeGreaterThan(-1);
    const next = RUNBOOK.indexOf('\n## ', at + 1);
    return RUNBOOK.slice(at, next === -1 ? undefined : next);
  })();

  it('gives the owner steps to switch the Meet wording on and off, and how it meets the rollback', () => {
    expect(section).toContain("select screening_v2.r1_set_meet_notice('on');");
    expect(section).toContain("select screening_v2.r1_set_meet_notice('off');");
    expect(section).toContain("r1_set_staged_rollout('legacy')");
    expect(section).toContain(V.legacyMeet);
    expect(section).toContain(V.stagedMeet);
  });

  it('explains every refusal status of the switch and the rollout', () => {
    for (const status of ['invalid_request', 'settings_missing', 'release_conflict', 'not_paused', 'sessions_live', 'meet_live', 'release_unavailable', 'hold_refused', 'notice_refused']) {
      expect(section, status).toContain(`\`${status}\``);
    }
  });

  it('keeps the go-live gates: S06, the Workspace check and the facts the text relies on', () => {
    expect(section).toMatch(/\*\*Workspace check \(blocking, before Legal approves the text and again/);
    expect(section).toMatch(/units of\s+the HR schedulers who book Lexy in Ashby/);
    expect(section).toMatch(/`R1_MEET_PUBLIC_MANAGE_CUTOFF_MINUTES` stays 30/);
    expect(section).toMatch(/participant names and join and leave events for one hour/);
    expect(section).toMatch(/keyed digests \(HMAC\) of the typed email and mobile number/);
  });

  it('S10 review R1: confirms the deployed API before the switch and the candidate status after it', () => {
    const on = section.slice(section.indexOf('### Switching the Meet wording on'), section.indexOf('### Switching it off'));
    expect(on).toMatch(/\*\*Deploy \(Fly\)\*\*/);
    expect(on).toMatch(/`deploy-api` job ran \(not skipped\)/);
    expect(on).toMatch(/does\s+NOT prove this/);
    expect(on.indexOf('Confirm the deployed API')).toBeLessThan(on.indexOf("r1_set_meet_notice('on')"));
    const status = on.slice(on.indexOf('Check what a candidate sees'));
    expect(status).toContain('POST /api/r1/status');
    expect(status).toContain('`availability: "open"`');
    expect(status).toContain('`format.duration_minutes: 35`');
    expect(status).toContain("select screening_v2.r1_set_meet_notice('off');");
  });

  it('S10 review R6: readiness counts are under inventory, the flag goes off first, the freeze query is every open booking', () => {
    expect(section).toContain('`inventory.live_sessions` and `inventory.meet_live` must be 0');
    const off = section.slice(section.indexOf('### Switching it off'), section.indexOf('### How it combines'));
    expect(off.indexOf('R1_MEET_PUBLIC_BOOKING_ENABLED')).toBeLessThan(off.indexOf("r1_set_meet_notice('off')"));
    expect(section).toContain("where status not in ('completed', 'cancelled', 'failed', 'drained')");
    expect(section).not.toMatch(/where status in \('pending', 'blocked'/);
  });
});

describe('0149 legal draft gate in CI (S10 review R2)', () => {
  const GATE = readRepo('.github/workflows/legal-draft-gate.yml');
  const PATTERN = /^- \[Question for Legal:|^-- LEGAL DRAFT/;

  it('runs on every pull request event that can change the draft state, with read-only rights', () => {
    expect(GATE).toContain('types: [opened, synchronize, reopened, ready_for_review, converted_to_draft]');
    expect(GATE).toMatch(/permissions:\n {2}contents: read\n/);
    expect(GATE).not.toMatch(/write/);
    expect(GATE).toMatch(/uses: actions\/checkout@[0-9a-f]{40} # v4/);
    expect(GATE.match(/uses: /g)).toHaveLength(1);
    expect(GATE).toContain('IS_DRAFT: ${{ github.event.pull_request.draft }}');
  });

  it('greps the migrations for the same whole-line forms, passes on a draft and fails otherwise', () => {
    expect(GATE).toContain(String.raw`grep -rnE '^- \[Question for Legal:|^-- LEGAL DRAFT' app/supabase/migrations`);
    const run = GATE.slice(GATE.indexOf('run: |'));
    expect(run.indexOf('if [ "$IS_DRAFT" = "true" ]; then')).toBeLessThan(run.indexOf('exit 1'));
    expect(run).toMatch(/::notice::[^\n]*will fail once it is marked ready for review/);
  });

  it('finds the open questions of this LEGAL DRAFT, and only in 0149', () => {
    const hits = numbered.filter((f) => read(f).split('\n').some((line) => PATTERN.test(line)));
    if (IS_DRAFT) expect(hits).toEqual([FILE]);
    else expect(hits).toEqual([]);
    const lines = MIGRATION.split('\n').filter((line) => PATTERN.test(line));
    expect(lines.length).toBe(ROWS.flatMap((r) => questionsOf(r.body)).length + (IS_DRAFT ? 1 : 0));
  });
});
