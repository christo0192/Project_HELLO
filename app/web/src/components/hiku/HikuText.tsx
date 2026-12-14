/**
 * HikuText — the ONLY renderer for model prose in the Ask Hiku chat (design 5.3).
 *
 * A tiny hand-written parser that turns a string into React elements. It supports exactly:
 *   - paragraphs (separated by a blank line; single newlines inside one are kept as line breaks),
 *   - `**bold**`,
 *   - numbered lists (`1. `) and bullet lists (`- `) at the start of a line,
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
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      flush();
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
