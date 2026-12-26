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
import { cleanSourceText, sourceLineReasons, type SourceHoldReason } from './source-check-text.js';

export const SOURCE_MAX_SECTIONS = 60;
export const SOURCE_SECTION_MAX_CHARS = 1_200;
export const SOURCE_TITLE_MAX_CHARS = 80;
/** The database takes at most this many held lines a section, of this length. */
const MAX_HELD = 200;
const HELD_MAX_CHARS = 2_000;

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
  /** Text the page hides, kept as its own section ("Hidden on the page"). */
  hidden: boolean;
  /** Always null: a section without a body cannot be switched on, and one with a body is staff's to judge. */
  lock_reason: null;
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
    if (m[1] === 'P') { if (pageTitle === '') pageTitle = cleanSourceText(m[4]!); continue; }
    // Not cleaned here: the check must see a disguised character before it is removed.
    lines.push({ level: m[2] === undefined ? 0 : Number(m[2]), text: m[4]!, hidden: m[3] === '-' });
  }
  return { pageTitle, lines };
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
  const out: string[] = [];
  let at = '';
  for (const part of sentences(line).flatMap((s) => (chars(s) <= SOURCE_SECTION_MAX_CHARS ? [s] : byWord(s)))) {
    if (at !== '' && chars(at) + 1 + chars(part) > SOURCE_SECTION_MAX_CHARS) { out.push(at); at = ''; }
    at = at === '' ? part : `${at} ${part}`;
  }
  if (at !== '') out.push(at);
  return out;
}
function byWord(text: string): string[] {
  const out: string[] = [];
  let at = '';
  // A "word" longer than a section is broken as it is: no text is lost and no section is too long.
  for (const w of text.split(' ').flatMap((x) => x.match(/[\s\S]{1,600}/gu) ?? [])) {
    if (at !== '' && chars(at) + 1 + chars(w) > SOURCE_SECTION_MAX_CHARS) { out.push(at); at = ''; }
    at = at === '' ? w : `${at} ${w}`;
  }
  if (at !== '') out.push(at);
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
// The check, line by line
// ---------------------------------------------------------------------------------------------

interface Checked { use: string[]; held: HeldLine[] }

/**
 * One section's lines through the check. A paragraph with a held sentence is split into its sentences, so only
 * that sentence is struck out; the section still starts off, because what is left can mean something else (S10).
 */
function checkLines(lines: readonly string[], title: string, allJobs: boolean): Checked {
  const units: Array<{ text: string; reason: SourceHoldReason | null }> = [];
  lines.forEach((line, i) => {
    const near = { before: i === 0 ? title : lines[i - 1], after: lines[i + 1] };
    const whole = sourceLineReasons(line, { allJobs, near })[0] ?? null;
    if (whole === null) { units.push({ text: line, reason: null }); return; }
    const pieces = sentences(line);
    const reasons = pieces.map((p, k) => sourceLineReasons(p, { allJobs, near: { before: pieces[k - 1], after: pieces[k + 1] } })[0] ?? null);
    // A hit only the whole line shows (a number and its word in two sentences) holds the whole line.
    if (pieces.length < 2 || reasons.every((r) => r === null)) { units.push({ text: line, reason: whole }); return; }
    pieces.forEach((p, k) => {
      const prev = units.at(-1);
      // Neighbouring good sentences stay one line.
      if (k > 0 && reasons[k] === null && reasons[k - 1] === null && prev) prev.text += ` ${p}`;
      else units.push({ text: p, reason: reasons[k]! });
    });
  });
  // A number or an order split over printed lines ("Reach us on 98765" / "43210"): the lines that make it go.
  for (let span = 2; span <= 3; span += 1) {
    const free = units.filter((u) => u.reason === null);
    for (let i = 0; i + span <= free.length; i += 1) {
      const group = free.slice(i, i + span);
      if (group.some((u) => u.reason !== null || u.text.length > 200)) continue;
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

/** The sections of a page or file, checked. */
export function buildSourceText(extracted: string, options: { allJobs: boolean; truncated?: boolean }): SourceText {
  const { pageTitle, lines } = parseSourceLines(extracted);
  const ok = (s: string): boolean => sourceLineReasons(s, options).length === 0;
  let raw = split(lines);
  if (raw.length > SOURCE_MAX_SECTIONS) raw = mergeSmall(raw);
  const seen = new Set<string>();
  const all: SourceSection[] = [];
  let untitled = 0;
  for (const s of raw) {
    // A slider or a mobile copy repeats lines and whole sections.
    const own = s.lines.filter((l, i) => l !== s.lines[i - 1]);
    const key = JSON.stringify([s.heading, own]);
    if (seen.has(key)) continue;
    seen.add(key);
    const heading = cleanSourceText(s.heading);
    const parent = cleanSourceText(s.parent);
    parts(own).forEach((part, n) => {
      // A title a bot may not say is shown struck through as the section's first line.
      const headingOk = heading !== '' && ok(s.heading);
      const parentOk = parent !== '' && ok(s.parent);
      let title = headingOk ? titleOf(heading, parentOk ? parent : '') : parentOk ? titleOf(parent, '') : '';
      if (title === '') { untitled += 1; title = `Part ${untitled}`; }
      if (n > 0) title = `${cutTitle(title, SOURCE_TITLE_MAX_CHARS - 5)} (${n + 1})`;
      const checked = checkLines(part, heading, options.allJobs);
      const held = heading !== '' && !headingOk && n === 0
        ? [{ text: heading, reason: sourceLineReasons(s.heading, options)[0]! }, ...checked.held]
        : checked.held;
      if (held.length === 0 && checked.use.length === 0) return;
      all.push({ title, body: checked.use.join('\n') || null, held: boundedHeld(held), hidden: s.hidden, lock_reason: null });
    });
  }
  // Over the limit the text a visitor sees comes first: hidden sections go, from the end, then the rest is cut.
  const total = all.length;
  for (let i = all.length - 1; i >= 0 && all.length > SOURCE_MAX_SECTIONS; i -= 1) if (all[i]!.hidden) all.splice(i, 1);
  const sections = all.slice(0, SOURCE_MAX_SECTIONS);
  return {
    page_title: pageTitle !== '' && ok(pageTitle) ? cutTitle(pageTitle, SOURCE_TITLE_MAX_CHARS) : '',
    sections,
    cut: options.truncated === true || total > sections.length,
  };
}
