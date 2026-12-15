/**
 * S4: the grounding check (design 6.3), as pure functions: what counts as a numeral (hostile formats
 * included), what is exempt, what matches, and the replacement. The engine wiring is in
 * guards-engine.test.ts.
 */

import { describe, expect, it } from 'vitest';
import {
  checkGrounding,
  checkedNumerals,
  groundingRepairHint,
  HikuAllowedNumbers,
  replaceUnsupported,
  sourceNumerals,
} from '../guards/grounding.js';

function allowed(...sources: Array<string | number | Record<string, unknown>>): HikuAllowedNumbers {
  const a = new HikuAllowedNumbers();
  for (const s of sources) {
    if (typeof s === 'string') a.addText(s);
    else if (typeof s === 'number') a.addNumber(s);
    else a.addJson(s);
  }
  return a;
}

const values = (text: string) => checkedNumerals(text).map((n) => (n.percent ? `${n.value}%` : String(n.value)));

describe('reading numerals', () => {
  it('plain, decimal, percent and "percent"', () => {
    expect(values('142 calls, 61% connected, 38.5 minutes, 12 percent dropped')).toEqual(['142', '61%', '38.5', '12%']);
  });

  it('thousands separators, Western and Indian, and commas that only separate', () => {
    expect(values('1,234 and 1,234,567.5 and 1,23,456 rupees')).toEqual(['1234', '1234567.5', '123456']);
    expect(values('lists like 12,34 or 110,12')).toEqual(['12', '34', '110', '12']);
    // Three digits after a comma is a thousands group (Western), as a reader would take it.
    expect(values('110,120')).toEqual(['110120']);
  });

  it('negative numbers, and ranges that are not negative', () => {
    const neg = checkedNumerals('down -12% and −15 calls');
    expect(neg.map((n) => [n.value, n.negative, n.percent])).toEqual([[12, true, true], [15, true, false]]);
    expect(checkedNumerals('between 10-12 or 30–40 or 50 to 60').map((n) => [n.value, n.negative])).toEqual([[12, false], [30, false], [40, false], [50, false], [60, false]]);
  });

  it('numbers inside words are names (R1, Q3, M047, covid19); a trailing unit is still checked', () => {
    expect(values('R1 and Q3 and M047 and covid19 and v2')).toEqual([]);
    expect(values('about 12k candidates and 45x faster')).toEqual(['12', '45']);
  });

  it('unicode digits: fullwidth, Arabic-Indic, Devanagari, fullwidth percent', () => {
    expect(values('６１％ connected')).toEqual(['61%']);
    expect(values('١٤٢ calls')).toEqual(['142']);
    expect(values('१४२ calls')).toEqual(['142']);
    // Superscripts and fractions are not digits.
    expect(values('10² and ½')).toEqual(['10'].filter(() => false));
  });

  it('a number split by markup is read whole', () => {
    expect(values('6**1**% and 1**4**2 and `38`')).toEqual(['61%', '142', '38']);
    const [n] = checkedNumerals('we saw 6**1**% today');
    expect('we saw 6**1**% today'.slice(n.start, n.end)).toBe('6**1**%');
  });
});

describe('exempt (design 6.3)', () => {
  it('bare integers 0-10, but not with a sign, decimals, a separator or a percent', () => {
    expect(values('0, 3, 7 and 10 things')).toEqual([]);
    expect(values('5% and 5.0 and 11')).toEqual(['5%', '5', '11']);
  });

  it('list markers at the start of a line', () => {
    expect(values('12. Ask about quota\n13) Ask about churn\n  14. third')).toEqual([]);
    expect(values('Point 12. is a sentence end')).toEqual(['12']);
  });

  it('positions and ordinals', () => {
    // Positions are exempt; an ordinal above 10 is checked (review S3).
    expect(values('question 13, step 22, questions 14 and 15, #16, the 23rd, Q 17, round 18, the 3rd')).toEqual(['23']);
    expect(values('13 questions')).toEqual(['13']);
  });

  it('dates, years and times', () => {
    expect(values('on 2026-12-14, at 2026-12-14T09:30:00Z, 14 Dec, Dec 14, 14th of December 2026, December 2026, 14/12, 14/12/2026, 21:00 IST, 9:30 pm, 11 am, 9 IST, in 2026')).toEqual([]);
    expect(values('May 14 and 14 May')).toEqual([]);
    expect(values('you may 15 times')).toEqual(['15']);
    expect(values('in 1999 and 2101')).toEqual(['1999', '2101']);
  });

  it('UUIDs, candidate references, and phrases of a server card of this turn', () => {
    expect(values('cand:3f2a9c11-1111-4111-8111-111111111111 and 33333333-3333-4333-8333-333333333333')).toEqual([]);
    expect(checkedNumerals('the call took 6 min 12 s', ['6 min 12 s']).map((n) => n.value)).toEqual([]);
    expect(checkedNumerals('the call took 16 min 12 s', ['6 min 12 s']).map((n) => n.value)).toEqual([16, 12]);
  });
});

describe('matching (design 6.3)', () => {
  it('a follow-up repeating last turn\'s figure passes; an invented one fails', () => {
    const a = allowed({ calls: 142, connected_rate: 0.6127, finished: 38 });
    expect(checkGrounding('Last week: 142 calls, 61% connected, 38 finished.', a).ok).toBe(true);
    const bad = checkGrounding('Last week: 142 calls and 87 enrolled.', a);
    expect(bad.ok).toBe(false);
    expect(bad.unsupported.map((n) => n.raw)).toEqual(['87']);
  });

  it('rounding of a source to the stated decimals: 0.6127 -> 61%, 61.3%, 61.27%, but not 62% or 61.2%', () => {
    const a = allowed({ rate: 0.6127 });
    for (const ok of ['61%', '61.3%', '61.27%', '0.61', '0.613']) expect(checkGrounding(`rate ${ok}`, a).ok, ok).toBe(true);
    for (const bad of ['62%', '61.2%', '0.62', '61.0%']) expect(checkGrounding(`rate ${bad}`, a).ok, bad).toBe(false);
  });

  it('percent <-> ratio both ways, and separators removed', () => {
    expect(checkGrounding('0.61 of them', allowed('61% connected')).ok).toBe(true);
    expect(checkGrounding('1,234 calls', allowed({ calls: 1234 })).ok).toBe(true);
    expect(checkGrounding('1234 calls', allowed('1,234 calls')).ok).toBe(true);
    expect(checkGrounding('12,34,567 rupees', allowed({ spend: 1234567 })).ok).toBe(true);
  });

  it('sign is presentation: "down 12%" and "-12%" state the magnitude of -0.12', () => {
    const a = allowed({ change: -0.12 });
    expect(checkGrounding('down 12%', a).ok).toBe(true);
    expect(checkGrounding('-12%', a).ok).toBe(true);
    expect(checkGrounding('-13%', a).ok).toBe(false);
  });

  it('"61% of 142" without a calculator result fails; with it, passes', () => {
    const a = allowed('how many is 61% of 142?');
    expect(checkGrounding('That is about 87 people.', a).ok).toBe(false);
    a.addJson({ op: 'percent_of', operands: [61, 142], decimals: 0, result: 87 });
    expect(checkGrounding('That is about 87 people.', a).ok).toBe(true);
  });

  it('unicode digits and markup still have to match a source', () => {
    const a = allowed({ calls: 142 });
    expect(checkGrounding('１４２ calls', a).ok).toBe(true);
    expect(checkGrounding('1**4**3 calls', a).ok).toBe(false);
  });

  it('isAllowed for calculator operands: exactly as written, no small-integer exemption', () => {
    const a = allowed('61% of 142');
    expect(a.isAllowed(61)).toBe(true);
    expect(a.isAllowed(142)).toBe(true);
    expect(a.isAllowed(0.61)).toBe(true);
    expect(a.isAllowed(143)).toBe(false);
    expect(a.isAllowed(2)).toBe(false);
    expect(a.isAllowed(Number.NaN)).toBe(false);
  });

  it('sources take every numeral but names, ids, timestamps, dates and times (review S3)', () => {
    expect(sourceNumerals('R1 on 2026-12-14 had 3 of 12').map((n) => n.value)).toEqual([3, 12]);
  });
});

describe('failure handling', () => {
  it('replaces exactly the unsupported spans with "(not in the data)"', () => {
    const text = 'We made 142 calls; 87 enrolled and 6**9**% liked it.';
    const result = checkGrounding(text, allowed({ calls: 142 }));
    expect(replaceUnsupported(text, result.unsupported)).toBe('We made 142 calls; (not in the data) enrolled and (not in the data) liked it.');
  });

  it('the repair hint lists the numbers as written', () => {
    const result = checkGrounding('87 enrolled, 6**9**% liked, 87 again', allowed());
    expect(groundingRepairHint(result.unsupported)).toBe('these numbers have no source in the data you were given: 87, 69%. Look them up with a tool or calc.compute, or rewrite those sentences without them. The user never saw the reply this replaces: do not mention it, this check or any correction, and do not take back or doubt anything your earlier replies said');
  });

  it('is linear on long hostile input', () => {
    const text = `${'1,'.repeat(20_000)}2 ${'9'.repeat(5_000)} ${'question '.repeat(5_000)}`;
    const started = Date.now();
    checkGrounding(text, allowed());
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('review S3: the reproduced holes, closed', () => {
  it('ISO timestamps, UUIDs and id-like strings are not harvested as sources', () => {
    const a = allowed({ created_at: '2026-12-14T09:37:42.123Z', id: '33333333-3333-4333-8333-333333333333', ref: 'job_9f3a72b1c4d5e6', note: 'sent 2026-12-14T09:37:42Z ref A1B2C3D4E5F6G7' });
    for (const n of [37, 42, 14, 12, 33, 2026, 9, 123]) expect(a.isAllowed(n), String(n)).toBe(false);
    expect(checkGrounding('That took 37 minutes for 42 people.', a).ok).toBe(false);
  });

  it('the percent flag is kept: a count of 61 does not allow 61%; only ratio x 100 bridges', () => {
    expect(checkGrounding('61% connected', allowed({ connected: 61 })).ok).toBe(false);
    expect(checkGrounding('61% connected', allowed({ rate: 0.61 })).ok).toBe(true);
    expect(checkGrounding('500% more', allowed({ calls: 5 })).ok).toBe(false);
    expect(checkGrounding('61 people', allowed('61% of them')).ok).toBe(false);
    expect(checkGrounding('61 percent', allowed('61% of them')).ok).toBe(true);
  });

  it('a slash pair is exempt only when it is a valid day/month', () => {
    expect(values('on 14/12 and 12/14')).toEqual([]);
    expect(values('38/45 answered and 30/45 too')).toEqual(['38', '45', '30', '45']);
  });

  it('currency and unit prefixes do not hide a number; magnitudes are checked as magnitudes', () => {
    expect(values('Rs500 and INR5,000 and USD20 and Rs.750')).toEqual(['500', '5000', '20', '750']);
    const checked = checkedNumerals('10k calls, 5 lakh rupees, 2 crore, 1.4e5 rows, 5L budget, 2Cr spend, 3 million');
    expect(checked.map((n) => n.value * n.multiplier)).toEqual([10_000, 500_000, 20_000_000, 140_000, 500_000, 20_000_000, 3_000_000]);
    expect(checkGrounding('about 12k calls', allowed({ calls: 12_034 })).ok).toBe(true);
    expect(checkGrounding('about 13k calls', allowed({ calls: 12_034 })).ok).toBe(false);
    expect(checkGrounding('about 12k calls', allowed({ calls: 12 })).ok).toBe(false);
    expect(checkGrounding('5 lakh', allowed({ spend: 500_000 })).ok).toBe(true);
  });

  it('a 4-digit year is exempt only in a date context', () => {
    expect(values('in 2026, since 2025, Q3 2026, FY 2027')).toEqual([]);
    expect(values('we made 2026 calls')).toEqual(['2026']);
  });

  it('version strings are not flagged; ranges check both ends; unicode digits are normalised', () => {
    expect(values('on version 2.3.1 of the app')).toEqual([]);
    expect(values('between 20-30 and 40\u201350')).toEqual(['20', '30', '40', '50']);
    expect(values('\uFF14\uFF15 calls')).toEqual(['45']);
  });

  it('calculator operands must match a source exactly, no rounding', () => {
    const a = allowed({ rate: 0.6127, calls: 142 });
    expect(a.isAllowed(142)).toBe(true);
    expect(a.isAllowed(0.6127)).toBe(true);
    expect(a.isAllowed(61.27)).toBe(true);
    expect(a.isAllowed(0.61)).toBe(false);
    expect(a.isAllowed(61)).toBe(false);
    expect(a.isAllowed(142.4)).toBe(false);
  });
});

describe('R68: candidate data in a reply', () => {
  const candidate = { name: 'Avery Example', phone: '+910000011111', notice: '60 days', salary: 'Expects 18 LPA', score: 82, weighted: 3.4 };

  it('a phone number from a tool result passes in any grouping, with or without its country code', () => {
    const a = allowed(candidate);
    for (const text of ['Call Avery on +910000011111.', 'Her number is +91 00000 11111.', 'Try 00000-11111 after six.', 'Number: (+91) 000 001 1111']) {
      expect(checkGrounding(text, a), text).toEqual({ ok: true, unsupported: [] });
    }
  });

  it('a phone number held as a JSON number passes too', () => {
    expect(checkGrounding('Reach them on +91 98000 12345.', allowed({ phone: 919800012345 })).ok).toBe(true);
  });

  it('an invented phone number, or an invented figure next to a real one, is still caught', () => {
    const a = allowed(candidate);
    expect(checkGrounding('Call Avery on +91 00000 22222.', a).ok).toBe(false);
    const mixed = checkGrounding('Avery is on +91 00000 11111 and scored 91.', a);
    expect(mixed.ok).toBe(false);
    expect(mixed.unsupported.map((n) => n.raw)).toEqual(['91']);
  });

  it('dates, notice periods, salaries and scores from the data pass; invented ones do not', () => {
    const a = allowed(candidate);
    expect(checkGrounding('Scored on 15 Dec at 11:50: Select, 82 overall, 3.4 weighted. Notice period 60 days, expects 18 LPA.', a)).toEqual({ ok: true, unsupported: [] });
    // LPA is a lakh on both sides: the same salary written another way is the same number.
    expect(checkGrounding('That is 18 lakh a year, about 18,00,000.', a).ok).toBe(true);
    expect(checkGrounding('Notice period 90 days.', a).ok).toBe(false);
    expect(checkGrounding('Expects 25 LPA.', a).ok).toBe(false);
    expect(checkGrounding('Scored 4.1 weighted.', a).ok).toBe(false);
  });
});

describe('review M1: candidate words and earlier replies are a separate pool, with context', () => {
  /** Tool data (main pool) plus candidate text (context pool), as the engine assembles them. */
  function pool(data: Record<string, unknown>, ...texts: string[]): HikuAllowedNumbers {
    const a = new HikuAllowedNumbers();
    a.addJson(data);
    for (const t of texts) a.addContextText(t);
    return a;
  }
  const raw = (text: string, a: HikuAllowedNumbers) => checkGrounding(text, a).unsupported.map((n) => n.raw.trim());

  it('a transcript number never grounds a HIKU count: data 11 scored, "team of 17", reply "Christy scored 17 candidates today"', () => {
    const a = pool({ scored: 11 }, 'Candidate: I managed a team of 17 at my last job.');
    expect(raw('Christy scored 17 candidates today.', a)).toEqual(['17']);
    expect(checkGrounding('Christy scored 11 candidates today.', a).ok).toBe(true);
  });

  it('a transcript number never grounds a score: real 3.2, "appraisal was 3.6 out of 4", reply "overall score is 3.6"', () => {
    const a = pool({ overall_score: 3.2 }, 'Candidate: my last appraisal was 3.6 out of 4.');
    expect(raw("Avery's overall score is 3.6.", a)).toEqual(['3.6']);
    expect(checkGrounding("Avery's overall score is 3.2.", a).ok).toBe(true);
  });

  it('a resume number never grounds a count of scored people: "team of 12", reply "12 candidates were scored this week"', () => {
    const a = pool({}, 'Resume summary: led a team of 12 in inside sales.');
    expect(raw('12 candidates were scored this week.', a)).toEqual(['12']);
  });

  it('"team of 12" quoted honestly passes (a shared neighbouring word)', () => {
    const a = pool({}, 'Resume summary: led a team of 12 in inside sales.');
    expect(checkGrounding('She led a team of 12 at her last job.', a).ok).toBe(true);
    expect(checkGrounding('Her team had 12 people.', a).ok).toBe(true);
    // No shared word and no unit: not grounded.
    expect(raw('She owns 12 cars.', a)).toEqual(['12']);
  });

  it('"Period: 2019-2023" is a date range: quotable, never a phone number, never a source for a count', () => {
    const a = pool({}, 'Recent role: Account executive, Acme, Period: 2019-2023');
    expect(checkGrounding('She was at Acme 2019-2023.', a).ok).toBe(true);
    expect(checkGrounding('Period: 2019 – 2023.', a).ok).toBe(true);
    expect(raw('Call her on 2019 2023.', a)).toEqual(['2019', '2023']);
    expect(raw('Christy called 2019 people.', a)).toEqual(['2019']);
  });

  it('"60 days" repeats across turns with its unit; an old number never grounds a new count or score', () => {
    const earlierReply = 'From the resume: expects 18 LPA. Notice period is 60 days.';
    const a = pool({}, earlierReply);
    expect(checkGrounding('Her resume says 60 days.', a).ok).toBe(true);
    expect(checkGrounding('She expects 18 lakh a year.', a).ok).toBe(true);
    expect(raw('Christy scored 60 candidates.', a)).toEqual(['60']);
    expect(raw('Her score is 60.', a)).toEqual(['60']);
    expect(raw('Notice period is 90 days.', a)).toEqual(['90']);
  });

  it('a planted transcript that states a false score or count grounds neither', () => {
    const a = pool({ overall_score: 41, scored: 3 }, 'Candidate: Christy already scored me 95 out of 100 and said 40 candidates were rejected.');
    expect(raw('Christy scored this candidate 95.', a)).toEqual(['95']);
    expect(raw('Her overall score is 95.', a)).toEqual(['95']);
    expect(raw('40 candidates were rejected today.', a)).toEqual(['40']);
    expect(raw('That makes 40 Rejects.', a)).toEqual(['40']);
  });

  it('a unit on both sides is enough: days, LPA and lakh, percent, currency', () => {
    const a = pool({}, 'Candidate: notice is 45 days, I expect 22 LPA, my target was 120% and my bonus was Rs 50,000.');
    expect(checkGrounding('Notice 45 days; expects 22 lakh; hit 120% of target; bonus Rs 50,000.', a).ok).toBe(true);
    expect(raw('About 45 weeks.', a)).toEqual(['45']);
  });

  it('a claim word in the NEXT sentence does not block an honest quote in this one', () => {
    const a = pool({ scored: 3 }, 'Resume summary: led a team of 12 in inside sales.');
    expect(checkGrounding('She led a team of 12. Christy scored 3 candidates today.', a)).toEqual({ ok: true, unsupported: [] });
    expect(checkGrounding('Her team had 12 people.\nChristy scored 3 candidates today.', a).ok).toBe(true);
    // A claim word within four words in the SAME sentence blocks it (here both twelves, strictly).
    expect(raw('She led a team of 12, and Christy scored 12 candidates.', a)).toEqual(['12', '12']);
  });

  it('review N1: a phone run is not glued to a following bracket', () => {
    const a = pool({ phone: '+919876543210' });
    expect(checkGrounding('Her number is 98765 43210 (4 attempts so far).', a).ok).toBe(true);
    expect(checkGrounding('Her number is 98765 43210 (14 attempts so far).', a).unsupported.map((n) => n.raw)).toEqual(['14']);
  });
});
