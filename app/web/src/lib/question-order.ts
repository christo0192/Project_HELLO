/**
 * Ordering, bucketing and ids for the screening-question editor.
 *
 * THE ARRAY IS THE CALL. `phone_normalize_question_plan` (0103) copies
 * `screening_template` into the call's plan in array order, and the worker
 * asks the plan by index, so the order a recruiter leaves the rows in is the
 * order the bot asks them. Nothing here stores a position: moving a row is
 * moving it in the array.
 *
 * A "bucket" is a run of rows that share a `category`. The editor shows a
 * heading wherever the category changes from the row above, so the same
 * category can appear as two runs if a recruiter puts it in two places. The
 * functions below work on runs, which is what the recruiter sees.
 *
 * Kept free of React so every rule can be tested on its own.
 */
import {
  SCREENING_CATEGORY_LABELS,
  UNCATEGORISED_SECTION_LABEL,
  type ScreeningCategory,
} from '../types';

/** Anything with a compartment. The editor's row type satisfies it. */
export interface Bucketed {
  category?: ScreeningCategory;
}

/**
 * The key shape the plan builder accepts (`0044` / `0103`:
 * `^[A-Za-z0-9_.:-]{1,100}$`). An id outside it saves through the API, whose
 * schema only bounds the length, and then refuses every call for the role as
 * `invalid_role_template`.
 */
export const PLAN_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,100}$/;

/**
 * What a bucket is called in words, for the live region and the drop line.
 *
 * Total over a category this build does not know (the value arrives off the
 * wire, cast rather than parsed), so a sentence never says "undefined".
 */
export const UNKNOWN_SECTION_LABEL = 'Unrecognised section';

export function bucketLabel(category: string | undefined): string {
  if (category == null) return UNCATEGORISED_SECTION_LABEL;
  return (SCREENING_CATEGORY_LABELS as Record<string, string>)[category] ?? UNKNOWN_SECTION_LABEL;
}

/**
 * How two ids are compared: trimmed and lower-cased, the way
 * `validatePhoneQuestionTemplate` compares them for `duplicate_key`.
 */
export function questionIdKey(id: string): string {
  return id.trim().toLocaleLowerCase('en-IN');
}

/**
 * The lowest `qN` no row already uses.
 *
 * NOT `q${rows.length + 1}`. Remove q3 from ten questions and that mints a
 * second `q10`, which fails the save as a duplicate id (and would refuse the
 * call if it ever reached the database).
 */
export function nextQuestionId(ids: Iterable<string>): string {
  const taken = new Set<string>();
  for (const id of ids) taken.add(questionIdKey(id));
  let n = 1;
  while (taken.has(`q${n}`)) n += 1;
  return `q${n}`;
}

/**
 * The ids to SAVE, one per row, in row order.
 *
 * An id that is already valid and unique is kept exactly (trimmed, which the
 * API schema does anyway). Only a blank id, a duplicate of an earlier row's id
 * (compared as `questionIdKey` does) or one the plan builder would refuse is
 * replaced, with the lowest `qN` that no kept id uses. The first row holding
 * an id keeps it, so the questions already asked under that id keep it.
 *
 * Kept ids are settled BEFORE any replacement is minted, so a replacement can
 * never collide with a valid id further down the list.
 */
export function normaliseQuestionIds(ids: readonly string[]): string[] {
  const taken = new Set<string>();
  const keeps = ids.map((raw) => {
    const id = (raw ?? '').trim();
    const key = questionIdKey(id);
    if (!PLAN_KEY_PATTERN.test(id) || taken.has(key)) return false;
    taken.add(key);
    return true;
  });
  return ids.map((raw, index) => {
    if (keeps[index]) return raw.trim();
    const minted = nextQuestionId(taken);
    taken.add(minted);
    return minted;
  });
}

/** The row with this category, or with none. Never mutates. */
export function withCategory<T extends Bucketed>(row: T, category: ScreeningCategory | undefined): T {
  const next = { ...row } as Bucketed;
  // Removed rather than set to `undefined`, so a row with no bucket looks the
  // same as one that never had one (the save sends `category` only when set).
  if (category === undefined) delete next.category;
  else next.category = category;
  return next as T;
}

export interface StepResult<T> {
  rows: T[];
  /** Where the row is now. */
  index: number;
  /** True when the row changed bucket in place rather than changing position. */
  joined: boolean;
}

/**
 * One press of Move up / Move down.
 *
 * Inside a bucket it swaps the row with its neighbour. At a bucket's edge it
 * does NOT jump over the boundary: the row first JOINS the neighbouring bucket
 * (its category changes, its position does not), so it becomes that bucket's
 * last row (up) or first row (down). The next press then moves it within that
 * bucket. Crossing a boundary therefore costs exactly one press, and every
 * press has a single, nameable result.
 *
 * Null at the ends of the list, which is what the guarded handler checks.
 */
export function stepQuestion<T extends Bucketed>(
  rows: readonly T[],
  index: number,
  direction: 'up' | 'down',
): StepResult<T> | null {
  const target = direction === 'up' ? index - 1 : index + 1;
  if (index < 0 || index >= rows.length || target < 0 || target >= rows.length) return null;
  const row = rows[index];
  const neighbour = rows[target];
  const next = rows.slice();
  if (neighbour.category === row.category) {
    next[index] = neighbour;
    next[target] = row;
    return { rows: next, index: target, joined: false };
  }
  next[index] = withCategory(row, neighbour.category);
  return { rows: next, index, joined: true };
}

/**
 * A drop: the row at `from` goes into the gap `gap` (0 = before the first row,
 * `rows.length` = after the last), in `category`.
 *
 * `gap` counts gaps in the list AS IT IS, before the row is lifted out. Null
 * when nothing would change (dropped back where it was), so a drop on itself
 * neither re-renders nor announces.
 */
export function moveQuestionTo<T extends Bucketed>(
  rows: readonly T[],
  from: number,
  gap: number,
  category: ScreeningCategory | undefined,
): { rows: T[]; index: number } | null {
  if (from < 0 || from >= rows.length || gap < 0 || gap > rows.length) return null;
  const row = rows[from];
  const at = gap > from ? gap - 1 : gap;
  if (at === from && row.category === category) return null;
  const next = rows.filter((_, i) => i !== from);
  next.splice(at, 0, withCategory(row, category));
  return { rows: next, index: at };
}

/** Where a new row goes when it is inserted directly after `index`, and in which bucket. */
export function insertAfter<T extends Bucketed>(rows: readonly T[], index: number, row: T): T[] {
  const at = Math.min(Math.max(index + 1, 0), rows.length);
  const next = rows.slice();
  next.splice(at, 0, withCategory(row, rows[index]?.category));
  return next;
}
