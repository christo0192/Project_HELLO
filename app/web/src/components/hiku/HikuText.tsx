/**
 * HikuText — the ONLY renderer for model prose in the Ask Hiku chat (design 5.3).
 *
 * A tiny hand-written parser that turns a string into React elements. It supports exactly:
 *   - paragraphs (separated by a blank line; single newlines inside one are kept as line breaks),
 *   - `**bold**`,
 *   - numbered lists (`1. `) and bullet lists (`- `) at the start of a line,
 *   - headings (`# `, `## `, `### ` at the start of a line; calibration slice 2: a continuous reply keeps them),
 *   - tables (consecutive lines that start and end with `|`; a `|---|` second line makes the first a header row),
 *   - `cand:<uuid>` references, which become a name chip (not a link) whose name the browser reads from
 *     the authorised candidate route.
 * Everything else is literal text: `<b>`, `<img …>`, `![x](y)`, `[text](url)`, bare URLs, `javascript:`
 * and code fences are shown verbatim and are never clickable. No `dangerouslySetInnerHTML`, no markdown
 * library, no HTML pass-through: React escapes every text node.
 *
 * Invisible and drawing-changing characters are removed before parsing (lib/hiku/text.ts), so model text
 * cannot reorder what the reader sees (a right-to-left override turning "txt.exe" into "exe.txt") or hide
 * characters between the visible ones.
 *
 * Candidate chips read the candidate's name for the first MAX_CHIP_LOOKUPS distinct candidates of one
 * message only; the rest show the neutral word and read nothing.
 */
import { Fragment, type ReactNode } from 'react';
import { cleanText } from '../../lib/hiku/text';
import { CandidateChip } from './CandidateChip';

/** At most this many distinct candidates per message have their name looked up. */
export const MAX_CHIP_LOOKUPS = 10;

const CAND_REF = /cand:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
const ORDERED = /^(\d{1,3})\. (.*)$/;
const BULLET = /^- (.*)$/;
const HEADING = /^(#{1,3}) (.*)$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|(?:\s*:?-{2,}:?\s*\|)+\s*$/;
/** The widest table shown (columns past it are dropped, rows past it are cut with a note). */
export const TABLE_MAX_COLUMNS = 12;
export const TABLE_MAX_ROWS = 200;
/**
 * `**bold**` inside one line: the content starts and ends with a character that is neither a space nor
 * `*`, and holds no `*` (no lookbehind, so every browser the app supports reads it).
 */
const BOLD = /\*\*([^*\s](?:[^*\n]*[^*\s])?)\*\*/g;

/** The text HikuText shows for `input` (lib/hiku/text.ts `cleanText`). */
export function cleanHikuText(input: string): string {
  return cleanText(input);
}

type Block =
  | { type: 'h'; level: 1 | 2 | 3; text: string }
  | { type: 'table'; head: string[] | null; rows: string[][]; cut: number }
  | { type: 'p'; lines: string[] }
  | { type: 'ol'; start: number; items: string[] }
  | { type: 'ul'; items: string[] };

/** Split cleaned text into blocks. Exported for tests. */
export function parseBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let current: Block | null = null;
  const flush = () => {
    if (current) blocks.push(current);
    current = null;
  };
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') {
      flush();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      blocks.push({ type: 'h', level: heading[1].length as 1 | 2 | 3, text: heading[2] });
      continue;
    }
    if (TABLE_ROW.test(line) && i + 1 < lines.length && TABLE_ROW.test(lines[i + 1])) {
      flush();
      const rows: string[][] = [];
      let head: string[] | null = null;
      let j = i;
      for (; j < lines.length && TABLE_ROW.test(lines[j]); j += 1) {
        if (j === i + 1 && TABLE_RULE.test(lines[j])) {
          head = rows.shift() ?? null;
          continue;
        }
        if (TABLE_RULE.test(lines[j])) continue;
        rows.push(splitRow(lines[j]));
      }
      i = j - 1;
      blocks.push({ type: 'table', head, rows: rows.slice(0, TABLE_MAX_ROWS), cut: Math.max(0, rows.length - TABLE_MAX_ROWS) });
      continue;
    }
    const ordered = ORDERED.exec(line);
    const bullet = ordered ? null : BULLET.exec(line);
    if (ordered) {
      if (current?.type !== 'ol') {
        flush();
        current = { type: 'ol', start: Number(ordered[1]), items: [] };
      }
      current.items.push(ordered[2]);
    } else if (bullet) {
      if (current?.type !== 'ul') {
        flush();
        current = { type: 'ul', items: [] };
      }
      current.items.push(bullet[1]);
    } else {
      if (current?.type !== 'p') {
        flush();
        current = { type: 'p', lines: [] };
      }
      current.lines.push(line);
    }
  }
  flush();
  return blocks;
}

/** One table line's cells (`| a | b |` -> ['a', 'b']), at most TABLE_MAX_COLUMNS. */
function splitRow(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim()).slice(0, TABLE_MAX_COLUMNS);
}

/** The candidates of one message whose name is looked up (the first MAX_CHIP_LOOKUPS distinct). */
type ChipBudget = Set<string>;

/** Candidate references inside a run of plain text. */
function withChips(text: string, keyBase: string, budget: ChipBudget): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(CAND_REF)) {
    const at = match.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    const id = match[1].toLowerCase();
    if (!budget.has(id) && budget.size < MAX_CHIP_LOOKUPS) budget.add(id);
    out.push(<CandidateChip key={`${keyBase}-c${at}`} candidateId={id} lookup={budget.has(id)} />);
    last = at + match[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Bold runs inside one line; anything else stays literal. */
function inline(text: string, keyBase: string, budget: ChipBudget): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(BOLD)) {
    const at = match.index ?? 0;
    if (at > last) out.push(...withChips(text.slice(last, at), `${keyBase}-t${last}`, budget));
    out.push(
      <strong key={`${keyBase}-b${at}`} className="font-semibold">
        {withChips(match[1], `${keyBase}-b${at}`, budget)}
      </strong>,
    );
    last = at + match[0].length;
  }
  if (last < text.length) out.push(...withChips(text.slice(last), `${keyBase}-t${last}`, budget));
  return out;
}

export interface HikuTextProps {
  text: string;
  className?: string;
}

export function HikuText({ text, className }: HikuTextProps) {
  const blocks = parseBlocks(cleanHikuText(text));
  const budget: ChipBudget = new Set();
  return (
    <div className={['space-y-2 [overflow-wrap:anywhere]', className].filter(Boolean).join(' ')} data-hiku-text="">
      {blocks.map((block, b) => {
        const key = `k${b}`;
        if (block.type === 'h') {
          // Inside a chat message the headings sit below the page's own (h1 page, h2 panel).
          const Tag = (['h3', 'h4', 'h5'] as const)[block.level - 1];
          return (
            <Tag key={key} className={block.level === 1 ? 'pt-1 text-base font-semibold' : 'pt-1 text-sm font-semibold'}>
              {inline(block.text, key, budget)}
            </Tag>
          );
        }
        if (block.type === 'table') {
          return (
            <div key={key} className="overflow-x-auto" data-hiku-table="">
              <table className="w-full border-collapse text-left text-sm">
                {block.head && (
                  <thead>
                    <tr>
                      {block.head.map((cell, c) => (
                        <th key={`${key}-h${c}`} scope="col" className="border-b border-line-strong px-2 py-1 font-semibold">{inline(cell, `${key}-h${c}`, budget)}</th>
                      ))}
                    </tr>
                  </thead>
                )}
                <tbody>
                  {block.rows.map((row, r) => (
                    <tr key={`${key}-r${r}`}>
                      {row.map((cell, c) => (
                        <td key={`${key}-r${r}-${c}`} className="border-b border-line px-2 py-1 align-top">{inline(cell, `${key}-r${r}-${c}`, budget)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              {block.cut > 0 && <p className="pt-1 text-xs text-ink-secondary">{`${block.cut} more rows not shown.`}</p>}
            </div>
          );
        }
        if (block.type === 'p') {
          return (
            <p key={key}>
              {block.lines.map((line, i) => (
                <Fragment key={`${key}-${i}`}>
                  {i > 0 && <br />}
                  {inline(line, `${key}-${i}`, budget)}
                </Fragment>
              ))}
            </p>
          );
        }
        if (block.type === 'ol') {
          return (
            <ol key={key} start={block.start} className="list-decimal space-y-1 pl-5">
              {block.items.map((item, i) => (
                <li key={`${key}-${i}`}>{inline(item, `${key}-${i}`, budget)}</li>
              ))}
            </ol>
          );
        }
        return (
          <ul key={key} className="list-disc space-y-1 pl-5">
            {block.items.map((item, i) => (
              <li key={`${key}-${i}`}>{inline(item, `${key}-${i}`, budget)}</li>
            ))}
          </ul>
        );
      })}
    </div>
  );
}
