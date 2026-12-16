/**
 * The Candidates page's two date filters (owner, 2026-12-16): "Date added" (the day the
 * candidate was added, the list's Date column) and "Scorecard date" (the day Christy
 * scored the assessment behind the row's recommendation).
 *
 * THE ADDRESS. `added=` and `scored=`, each one of `today`, `yesterday`, `7d`, `30d` or a
 * custom range `YYYY-MM-DD..YYYY-MM-DD` (both days included). Anything else is dropped,
 * as every other filter drops what it cannot read.
 *
 * INDIA DAYS. A day is an IST calendar day, whatever the browser's own zone, because the
 * team works in India and the server counts the same days. `7d` is today and the six days
 * before it; `30d` today and the 29 before. A preset is worked out with the clock when it
 * is used, so a link saying "today" means the day it is opened.
 *
 * A candidate with no scorecard time never matches a Scorecard date filter.
 */
import { addIstDays, isIstDate, istDateOf, istToday, type IstDate } from '../../lib/ist-datetime';

export const DATE_PRESETS = ['today', 'yesterday', '7d', '30d'] as const;
export type DatePreset = (typeof DATE_PRESETS)[number];

export type DateFilter =
  | { kind: 'preset'; preset: DatePreset }
  | { kind: 'range'; from: IstDate; to: IstDate };

/** The words for each preset, as the dropdowns and chips print them. */
export const DATE_PRESET_LABEL: Readonly<Record<DatePreset, string>> = {
  today: 'Today',
  yesterday: 'Yesterday',
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
};

/** Days before today each preset reaches back, and how many days it ends before today. */
const PRESET_SPAN: Readonly<Record<DatePreset, { back: number; end: number }>> = {
  today: { back: 0, end: 0 },
  yesterday: { back: 1, end: 1 },
  '7d': { back: 6, end: 0 },
  '30d': { back: 29, end: 0 },
};

const RANGE = /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/;

/**
 * A real day in this century. A date field reports every digit of a typed year (0002, 0020, 0202, 2026),
 * and the server refuses a day before 2000, so a half-typed year is not a day yet.
 */
export function isFilterDay(value: string): value is IstDate {
  return isIstDate(value) && value.startsWith('20');
}

/** A date filter from its address value; null for none or anything it cannot read. */
export function parseDateFilter(raw: string | null | undefined): DateFilter | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if ((DATE_PRESETS as readonly string[]).includes(value)) return { kind: 'preset', preset: value as DatePreset };
  const match = RANGE.exec(value);
  if (!match) return null;
  const [, from, to] = match;
  if (!isFilterDay(from) || !isFilterDay(to) || from > to) return null;
  return { kind: 'range', from, to };
}

/** The address value of a date filter. */
export function formatDateFilter(filter: DateFilter): string {
  return filter.kind === 'preset' ? filter.preset : `${filter.from}..${filter.to}`;
}

/** The first and last IST day a filter covers, with the clock `now`. */
export function resolveDateFilter(filter: DateFilter, now: number = Date.now()): { from: IstDate; to: IstDate } {
  if (filter.kind === 'range') return { from: filter.from, to: filter.to };
  const today = istToday(new Date(now));
  const span = PRESET_SPAN[filter.preset];
  return { from: addIstDays(today, -span.back), to: addIstDays(today, -span.end) };
}

/** The IST day of an instant, or null when it is not a readable time. */
export function istDayOfInstant(value: unknown): IstDate | null {
  return typeof value === 'string' && value.trim() !== '' ? istDateOf(value) : null;
}

/** Whether an instant falls inside the filter's days. No filter matches everything; no instant matches no filter. */
export function matchesDateFilter(instant: unknown, filter: DateFilter | null | undefined, now: number = Date.now()): boolean {
  if (!filter) return true;
  const day = istDayOfInstant(instant);
  if (day === null) return false;
  const { from, to } = resolveDateFilter(filter, now);
  return day >= from && day <= to;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "5 Dec 2026" for an IST day. */
export function formatIstDay(day: IstDate): string {
  if (!isIstDate(day)) return day;
  return `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`;
}

/** "Last 7 days", or a range: "5 Dec 2026", "1 – 5 Dec 2026", "28 Nov – 5 Dec 2026", "28 Dec 2025 – 3 Jan 2026". */
export function dateFilterLabel(filter: DateFilter): string {
  if (filter.kind === 'preset') return DATE_PRESET_LABEL[filter.preset];
  const { from, to } = filter;
  if (from === to) return formatIstDay(from);
  const [fy, fm, fd] = [from.slice(0, 4), Number(from.slice(5, 7)), Number(from.slice(8, 10))];
  const [ty, tm] = [to.slice(0, 4), Number(to.slice(5, 7))];
  if (fy === ty && fm === tm) return `${fd} – ${formatIstDay(to)}`;
  if (fy === ty) return `${fd} ${MONTHS[fm - 1]} – ${formatIstDay(to)}`;
  return `${formatIstDay(from)} – ${formatIstDay(to)}`;
}

/** True when both are absent, or both name the same days in the same words. */
export function sameDateFilter(a: DateFilter | null | undefined, b: DateFilter | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return formatDateFilter(a) === formatDateFilter(b);
}

/** A date dropdown's choice: `any`, a preset, or `custom` (DateFilterControl.tsx). */
export type DateChoice = 'any' | DatePreset | 'custom';

/** The dropdown's choice for a filter: Custom range while its fields are open or a range is set. */
export function dateChoiceOf(filter: DateFilter | null | undefined, customOpen: boolean): DateChoice {
  if (customOpen || filter?.kind === 'range') return 'custom';
  return filter?.kind === 'preset' ? filter.preset : 'any';
}
