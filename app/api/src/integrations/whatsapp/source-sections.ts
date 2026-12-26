/**
 * whatsapp/source-sections.ts: the text of a web page or file ("Sources" in Bot knowledge) as the sections
 * staff review, with the held lines taken out.
 *
 * Input: the lines of lib/source-extract.mjs. Output: `sections` exactly as the database function
 * `whatsapp_source_read_done` takes them. Which sections start on, what changed since the last reading and
 * which choices are carried over is worked out by the database, so it is not worked out here a second time.
 *
 * A bot may only ever be given `title` and `body` of a section that is on. Both have passed the check.
 */
import {
  cleanSourceText, isAmountHeader, isBenefitLine, isPayHeader, isPayLabel, isPayTitle, isPeriodHeader, sourceLineReasons, type SourceHoldReason,
} from './source-check-text.js';

export const SOURCE_MAX_SECTIONS = 60;
export const SOURCE_SECTION_MAX_CHARS = 1_200;
export const SOURCE_TITLE_MAX_CHARS = 80;
/** The database takes at most this many held lines a section, of this length. */
const MAX_HELD = 200;
const HELD_MAX_CHARS = 2_000;
/** S31: no text of any length reaches a pattern. A line is at most one section long; a heading or page title this. */
const HEADING_MAX_CHARS = 300;

/** One block of the page: a heading (1 to 6), or a text line (0). */
export interface SourceLine {
  level: number;
  text: string;
  /** The page hides it (a closed answer, `hidden`, `aria-hidden`, `display:none`). */
  hidden: boolean;
}

export interface HeldLine {
  text: string;
  reason: SourceHoldReason;
}

export interface SourceSection {
  title: string;
  /** The text a bot may read, one block per line; null when everything was held. */
  body: string | null;
  /** What the check took out, a title it refused first. Never usable text. */
  held: HeldLine[];
  /** Text the page hides, kept as its own section ("May be hidden on the page"). */
  hidden: boolean;
  /** `money`: a table about pay, which staff cannot switch on (S32). Else null: what is left is staff's to judge. */
  lock_reason: 'money' | null;
}

export interface SourceText {
  /** The page's own title, for the name field ('' when it has none or it was held). */
  page_title: string;
  /** At most 60. None at all: the page has no text to use, treat it as `no_text`. */
  sections: SourceSection[];
  /** Text was left out: more than 60 sections, or the page was longer than the reader keeps. */
  cut: boolean;
}

const chars = (s: string): number => Array.from(s).length;

/** The reader's text as lines; the page title apart. Anything that is not such a line is dropped. */
export function parseSourceLines(text: string): { pageTitle: string; lines: SourceLine[] } {
  let pageTitle = '';
  const lines: SourceLine[] = [];
  for (const row of text.split('\n')) {
    const m = /^(P|T|H([1-6]))(-?)\t(.+)$/.exec(row);
    if (m === null) continue;
    if (m[1] === 'P') { if (pageTitle === '') pageTitle = headingAndRest(cleanSourceText(m[4]!))[0]; continue; }
    // Not cleaned here: the check must see a disguised character before it is removed.
    const level = m[2] === undefined ? 0 : Number(m[2]);
    const hidden = m[3] === '-';
    const [text, rest] = level === 0 ? [m[4]!, ''] : headingAndRest(m[4]!);
    lines.push({ level, text, hidden });
    if (rest !== '') lines.push({ level: 0, text: rest, hidden });
  }
  return { pageTitle, lines };
}

/** S31: a heading of any length as one of at most 300 characters; what is over it is text under the heading. */
function headingAndRest(text: string): [heading: string, rest: string] {
  if (text.length <= HEADING_MAX_CHARS) return [text, ''];
  // Twice the limit is enough: a character is at most two of these units.
  const start = Array.from(text.slice(0, HEADING_MAX_CHARS * 2)).slice(0, HEADING_MAX_CHARS).join('');
  if (start.length === text.length) return [text, ''];
  const space = start.lastIndexOf(' ');
  const heading = space > HEADING_MAX_CHARS / 2 ? start.slice(0, space) : start;
  return [heading, text.slice(heading.length).trim()];
}

// ---------------------------------------------------------------------------------------------
// Splitting
// ---------------------------------------------------------------------------------------------

interface Raw {
  level: number;
  /** The heading as printed; '' for text before the first heading. */
  heading: string;
  parent: string;
  hidden: boolean;
  lines: string[];
  /** A visible heading whose text is hidden (a closed answer): the hidden section carries its words. */
  opensHidden?: boolean;
  /** S32: a table about pay, on its own. */
  payTable?: boolean;
}

function split(lines: readonly SourceLine[]): Raw[] {
  // One top heading is the page's name and says nothing about a section; several are chapters.
  const topHeadings = lines.filter((l) => l.level === 1 && !l.hidden).length;
  const out: Raw[] = [];
  const open: Array<{ level: number; text: string }> = [];
  const parentOf = (level: number): string => {
    const p = open.filter((h) => h.level < level && !(h.level === 1 && topHeadings === 1)).at(-1);
    return p?.text ?? '';
  };
  let shown: Raw = { level: 0, heading: '', parent: '', hidden: false, lines: [] };
  // Hidden lines under one shown heading (tooltips) are one section; a hidden heading opens its own.
  let veiled: Raw | null = null;
  let ownHeading = false;
  out.push(shown);
  for (const l of lines) {
    if (l.hidden) {
      if (veiled === null || l.level > 0) {
        veiled = { level: l.level || shown.level, heading: l.level > 0 ? l.text : shown.heading, parent: l.level > 0 ? shown.heading : shown.parent, hidden: true, lines: [] };
        ownHeading = l.level > 0;
        if (!ownHeading) shown.opensHidden = true;
        out.push(veiled);
      }
      if (l.level === 0) veiled.lines.push(l.text);
      continue;
    }
    if (l.level > 0 || ownHeading) veiled = null;
    if (l.level === 0) { shown.lines.push(l.text); continue; }
    while (open.length > 0 && open.at(-1)!.level >= l.level) open.pop();
    shown = { level: l.level, heading: l.text, parent: parentOf(l.level), hidden: false, lines: [] };
    open.push({ level: l.level, text: l.text });
    out.push(shown);
  }
  return withoutEmpty(out);
}

/**
 * A heading with no text: its words are the parent name of the deeper sections after it, a question nobody
 * answers on the page is dropped, and anything else ("25,000+" drawn as a heading) joins the section before it.
 */
function withoutEmpty(raw: readonly Raw[]): Raw[] {
  const out: Raw[] = [];
  raw.forEach((s, i) => {
    if (s.lines.length > 0) { out.push(s); return; }
    if (s.heading === '' || s.hidden || s.opensHidden || s.heading.endsWith('?')) return;
    const next = raw[i + 1];
    if (next !== undefined && next.level > s.level) return;
    const last = out.at(-1);
    if (last !== undefined && !last.hidden) last.lines.push(s.heading);
  });
  return out;
}

/** Sentences, kept whole ("e.g. a", "8.30 PM" do not end one). */
function sentences(line: string): string[] {
  return line.split(/(?<=[.!?…]["'”’)]?)\s+(?=["'“‘(]?[\p{Lu}\p{Lo}\p{N}])|(?<=।)\s*/u).map((s) => s.trim()).filter((s) => s !== '');
}

/** Lines no longer than a section, cut at a sentence, else at a word. */
function bounded(line: string): string[] {
  if (chars(line) <= SOURCE_SECTION_MAX_CHARS) return [line];
  return joined(sentences(line).flatMap((s) => (chars(s) <= SOURCE_SECTION_MAX_CHARS ? [s] : byWord(s))));
}
// A "word" longer than a section is broken as it is: no text is lost and no section is too long.
const byWord = (text: string): string[] => joined(text.split(' ').flatMap((x) => (x.length <= 600 ? (x === '' ? [] : [x]) : x.match(/[\s\S]{1,600}/gu) ?? [])));
/** Pieces with a space between them, as lines of at most one section. Counted as it goes, so a long line costs once (S56). */
function joined(pieces: readonly string[]): string[] {
  const out: string[] = [];
  let at: string[] = [];
  let size = 0;
  for (const piece of pieces) {
    const n = chars(piece);
    if (at.length > 0 && size + 1 + n > SOURCE_SECTION_MAX_CHARS) { out.push(at.join(' ')); at = []; size = 0; }
    size += n + (at.length > 0 ? 1 : 0);
    at.push(piece);
  }
  if (at.length > 0) out.push(at.join(' '));
  return out;
}

/** A section's lines in parts of at most 1,200 characters. */
function parts(lines: readonly string[]): string[][] {
  const out: string[][] = [[]];
  let size = 0;
  for (const line of lines.flatMap(bounded)) {
    const n = chars(line) + 1;
    if (size > 0 && size + n > SOURCE_SECTION_MAX_CHARS + 1) { out.push([]); size = 0; }
    out.at(-1)!.push(line);
    size += n;
  }
  return out;
}

/** Over the limit of 60: small neighbours under one parent become one section ("Laptop: ..." per line). */
function mergeSmall(raw: readonly Raw[]): Raw[] {
  const size = (s: Raw): number => chars(s.lines.join('\n')) + chars(s.heading);
  const out: Raw[] = [];
  let merged: Raw | null = null;
  const asLines = (s: Raw): string[] => (s.heading === '' ? s.lines : [`${s.heading}: ${s.lines[0]}`, ...s.lines.slice(1)]);
  for (const s of raw) {
    const last = out.at(-1);
    if (last !== undefined && !s.hidden && !last.hidden && s.parent !== '' && s.parent === last.parent && s.level === last.level
      && size(last) + size(s) <= 700) {
      if (merged !== last) {
        merged = { ...last, heading: last.parent, parent: '', lines: asLines(last) };
        out[out.length - 1] = merged;
        merged.parent = s.parent;
      }
      merged.lines.push(...asLines(s));
      continue;
    }
    out.push(s);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Tables (S32)
// ---------------------------------------------------------------------------------------------

/** A cell of a table drawn as separate blocks. */
const SHORT_CELL = 48;
const isRow = (line: string): boolean => line.includes(' | ');
const hasNumber = (line: string): boolean => /\p{Nd}/u.test(line);
/** Only a figure, as a cell of its own ("8,500", "4.5 L"). */
const isFigure = (line: string): boolean => line.length <= SHORT_CELL && /^[^\p{L}\p{N}]*\p{Nd}[\p{Nd}.,\s+%/-]*(?:[a-z]{1,3}|\p{Lo}\p{M}*)?[^\p{L}\p{N}]*$/iu.test(line);

/** Runs of lines that belong together, as [from, to). */
function runs(lines: readonly string[], test: (line: string, i: number) => boolean): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  lines.forEach((l, i) => {
    if (!test(l, i)) return;
    const last = out.at(-1);
    if (last !== undefined && last[1] === i) last[1] = i + 1;
    else out.push([i, i + 1]);
  });
  return out;
}

/**
 * A table is one thing (S32). Line by line "B | 8500" says nothing, so the table's header and the section's title are
 * read with it:
 *  - the title or the header (the first row, or a short line right above it) is about pay: the whole table cannot be
 *    used. It becomes a section of its own, so the text around it can;
 *  - under a title about pay every other line with a figure is held too ("L1 - 4.5", S51), but not a sentence about
 *    leave or insurance (S54);
 *  - the header is about cover or a fee, or another row is about pay: every row with a number is held (`numbers`);
 *  - cells drawn as separate blocks have no header we can be sure of: there the bare figures are held.
 */
function payTables(section: Raw): { sections: Raw[]; numbers: ReadonlySet<string> } {
  const lines = section.lines.flatMap(bounded);
  const numbers = new Set<string>();
  // A cell over several columns prints as a line of its own between two rows: still the same table.
  const tables = runs(lines, (l, i) => isRow(l) || (l.length <= SHORT_CELL && isRow(lines[i - 1] ?? '') && isRow(lines[i + 1] ?? '')));
  const payTitle = isPayTitle(section.heading) || isPayTitle(section.parent);
  if (payTitle) lines.forEach((l, i) => { if (hasNumber(l) && !isBenefitLine(l) && !tables.some(([from, to]) => i >= from && i < to)) numbers.add(l); });
  const locked: Array<[number, number]> = [];
  for (const [from, to] of tables) {
    const rows = lines.slice(from, to);
    const above = lines[from - 1] ?? '';
    const header = above.length <= SHORT_CELL ? [above, rows[0]!] : [rows[0]!];
    // One row alone has no header.
    if (payTitle || (rows.length > 1 && (header.some(isPayHeader) || (header.some(isPeriodHeader) && rows.slice(1).some(hasNumber))))) locked.push([from, to]);
    else if ((rows.length > 1 && header.some(isAmountHeader)) || rows.some(isPayLabel)) for (const r of rows) if (hasNumber(r)) numbers.add(r);
  }
  for (const [from, to] of runs(lines, (l) => !isRow(l) && l.length <= SHORT_CELL)) {
    const cells = lines.slice(from, to);
    if (cells.length > 3 && cells.some((c) => !hasNumber(c) && isPayLabel(c))) for (const c of cells) if (isFigure(c)) numbers.add(c);
  }
  if (locked.length === 0) return { sections: [{ ...section, lines }], numbers };
  const inTable = (i: number): boolean => locked.some(([from, to]) => i >= from && i < to);
  return {
    sections: [
      { ...section, lines: lines.filter((_, i) => !inTable(i)) },
      ...locked.map(([from, to]) => ({ ...section, lines: lines.slice(from, to), payTable: true })),
    ].filter((s) => s.lines.length > 0),
    numbers,
  };
}

// ---------------------------------------------------------------------------------------------
// The check, line by line
// ---------------------------------------------------------------------------------------------

interface Checked { use: string[]; held: HeldLine[] }

/**
 * One section's lines through the check. A paragraph with a held sentence is split into its sentences, so only
 * that sentence is struck out; the section still starts off, because what is left can mean something else (S10).
 */
function* checkLines(lines: readonly string[], title: string, allJobs: boolean, numbers: ReadonlySet<string>): Generator<void, Checked> {
  const units: Array<{ text: string; reason: SourceHoldReason | null }> = [];
  for (const [i, line] of lines.entries()) {
    yield;
    const near = { before: i === 0 ? title : lines[i - 1], after: lines[i + 1] };
    if (numbers.has(line)) { units.push({ text: line, reason: 'money' }); continue; }
    const whole = sourceLineReasons(line, { allJobs, near })[0] ?? null;
    if (whole === null) { units.push({ text: line, reason: null }); continue; }
    const pieces = sentences(line);
    const reasons = pieces.map((p, k) => sourceLineReasons(p, { allJobs, near: { before: pieces[k - 1], after: pieces[k + 1] } })[0] ?? null);
    // A hit only the whole line shows (a number and its word in two sentences) holds the whole line.
    if (pieces.length < 2 || reasons.every((r) => r === null)) { units.push({ text: line, reason: whole }); continue; }
    pieces.forEach((p, k) => {
      const prev = units.at(-1);
      // Neighbouring good sentences stay one line.
      if (k > 0 && reasons[k] === null && reasons[k - 1] === null && prev) prev.text += ` ${p}`;
      else units.push({ text: p, reason: reasons[k]! });
    });
  }
  // A number or an order split over printed lines ("Reach us on 98765" / "43210"): the lines that make it go.
  for (let span = 2; span <= 3; span += 1) {
    const free = units.filter((u) => u.reason === null);
    for (let i = 0; i + span <= free.length; i += 1) {
      const group = free.slice(i, i + span);
      if (group.some((u) => u.reason !== null || u.text.length > 200)) continue;
      yield;
      const hit = sourceLineReasons(group.map((u) => cleanSourceText(u.text)).join(' '), { allJobs: false })
        .find((r) => r === 'contact' || r === 'link' || r === 'to_the_bot');
      if (hit !== undefined) for (const u of group) u.reason = hit;
    }
  }
  const out: Checked = { use: [], held: [] };
  for (const u of units) {
    const text = cleanSourceText(u.text).replace(/\n/g, ' ');
    if (text === '') continue;
    if (u.reason === null) out.use.push(text);
    else out.held.push({ text, reason: u.reason });
  }
  return out;
}

const cutTitle = (s: string, max: number): string => (chars(s) <= max ? s : `${Array.from(s).slice(0, max - 3).join('').trimEnd()}...`);
function titleOf(heading: string, parent: string): string {
  const own = cutTitle(heading, SOURCE_TITLE_MAX_CHARS);
  const room = SOURCE_TITLE_MAX_CHARS - chars(own) - 3;
  return parent === '' || parent === heading || room < 8 ? own : `${cutTitle(parent, room)} / ${own}`;
}

/** The held lines within the database's limits: what is over 200 is joined into the last ones, none is dropped silently. */
function boundedHeld(held: readonly HeldLine[]): HeldLine[] {
  const out = held.slice(0, MAX_HELD).map((h) => ({ ...h, text: cutTitle(h.text, HELD_MAX_CHARS) }));
  const last = out.at(-1);
  if (held.length > MAX_HELD && last) last.text = cutTitle(held.slice(MAX_HELD - 1).map((h) => h.text).join(' / '), HELD_MAX_CHARS);
  return out;
}

type BuildOptions = { allJobs: boolean; truncated?: boolean };

/** The sections of a page or file, checked. Stops at every line, so the caller can give the thread back (S31). */
function* build(extracted: string, options: BuildOptions): Generator<void, SourceText> {
  const { pageTitle, lines } = parseSourceLines(extracted);
  const ok = (s: string): boolean => sourceLineReasons(s, options).length === 0;
  let raw = split(lines);
  if (raw.length > SOURCE_MAX_SECTIONS) raw = mergeSmall(raw);
  const seen = new Set<string>();
  const wanted: Array<{ s: Raw; own: string[]; at: number }> = [];
  raw.forEach((s, at) => {
    // A slider or a mobile copy repeats lines and whole sections.
    const own = s.lines.filter((l, i) => l !== s.lines[i - 1]);
    const key = JSON.stringify([s.heading, own]);
    if (seen.has(key)) return;
    seen.add(key);
    wanted.push({ s, own, at });
  });
  // The text a visitor sees comes first and hidden text fills what is left; what is over the limit is never checked.
  wanted.sort((a, b) => Number(a.s.hidden) - Number(b.s.hidden) || a.at - b.at);
  const found: Array<{ at: number; part: number; untitled: boolean; section: SourceSection }> = [];
  let cut = options.truncated === true;
  all: for (const { s, own, at } of wanted) {
    const heading = cleanSourceText(s.heading);
    const parent = cleanSourceText(s.parent);
    yield;
    // A title a bot may not say is shown struck through as the section's first line.
    const headingWhy = heading === '' ? undefined : sourceLineReasons(s.heading, options)[0];
    const headingOk = heading !== '' && headingWhy === undefined;
    const parentOk = parent !== '' && ok(s.parent);
    const { sections, numbers } = payTables({ ...s, lines: own });
    let n = 0;
    const used = { text: 0, table: 0 };
    for (const piece of sections) {
      const kind = piece.payTable && sections.length > 1 ? 'table' : 'text';
      for (const part of parts(piece.lines)) {
        if (found.length >= SOURCE_MAX_SECTIONS) { cut = true; break all; }
        const name = headingOk ? titleOf(heading, parentOk ? parent : '') : parentOk ? titleOf(parent, '') : '';
        // Two sections of one name would be taken for each other at the next reading.
        used[kind] += 1;
        const suffix = `${kind === 'table' ? ' (table)' : ''}${used[kind] > 1 ? ` (${used[kind]})` : ''}`;
        const title = suffix === '' ? name : `${cutTitle(name, SOURCE_TITLE_MAX_CHARS - chars(suffix))}${suffix}`;
        const checked: Checked = piece.payTable ? lockedLines(part) : yield* checkLines(part, heading, options.allJobs, numbers);
        const held = headingWhy !== undefined && n === 0 ? [{ text: heading, reason: headingWhy }, ...checked.held] : checked.held;
        n += 1;
        if (held.length === 0 && checked.use.length === 0) continue;
        found.push({ at, part: n, untitled: name === '', section: {
          title, body: checked.use.join('\n') || null, held: boundedHeld(held), hidden: s.hidden, lock_reason: piece.payTable ? 'money' : null,
        } });
      }
    }
  }
  // Back in the order of the page.
  found.sort((a, b) => a.at - b.at || a.part - b.part);
  let untitled = 0;
  for (const f of found) if (f.untitled) { untitled += 1; f.section.title = `Part ${untitled}`; }
  return {
    page_title: pageTitle !== '' && ok(pageTitle) ? cutTitle(pageTitle, SOURCE_TITLE_MAX_CHARS) : '',
    sections: found.map((f) => f.section),
    cut,
  };
}

const lockedLines = (part: readonly string[]): Checked => ({
  use: [], held: part.map((l) => ({ text: cleanSourceText(l).replace(/\n/g, ' '), reason: 'money' as const })).filter((h) => h.text !== ''),
});

/** The whole text at once: for tests and scripts. */
export function buildSourceText(extracted: string, options: BuildOptions): SourceText {
  const steps = build(extracted, options);
  for (;;) { const s = steps.next(); if (s.done === true) return s.value; }
}

/** S31: the same, giving the thread back about every 20 ms, so a long page does not hold up the server's other work. */
export async function buildSourceTextInSteps(extracted: string, options: BuildOptions): Promise<SourceText> {
  const steps = build(extracted, options);
  let since = performance.now();
  for (;;) {
    const s = steps.next();
    if (s.done === true) return s.value;
    if (performance.now() - since < STEP_MS) continue;
    await new Promise<void>((done) => { setImmediate(done); });
    since = performance.now();
  }
}
const STEP_MS = 20;
