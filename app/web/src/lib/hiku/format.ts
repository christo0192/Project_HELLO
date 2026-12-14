/**
 * Ask Hiku (M047): times and groupings the chat shows. Every clock time is India time (IST), as the
 * rest of HIKU writes it.
 */
import { cleanLine } from './text';
import type { HikuConversationSummary } from './types';

const IST = 'Asia/Kolkata';

const timeFormat = new Intl.DateTimeFormat('en-GB', { timeZone: IST, hour: '2-digit', minute: '2-digit', hour12: false });
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit' });
const dateFormat = new Intl.DateTimeFormat('en-GB', { timeZone: IST, day: 'numeric', month: 'short' });

/** "12:05" (IST), or '' for a bad date. */
export function istTime(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? '' : timeFormat.format(ms);
}

/** "14 Dec, 09:00" (IST). */
export function istDateTime(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? '' : `${dateFormat.format(ms)}, ${timeFormat.format(ms)}`;
}

function istDayIndex(ms: number): number {
  const [y, m, d] = dayFormat.format(ms).split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

export interface ChatGroup {
  label: 'Today' | 'This week' | 'Earlier';
  items: HikuConversationSummary[];
}

/** Today / This week (the six IST days before today) / Earlier, newest first (F1). */
export function groupConversations(list: HikuConversationSummary[], nowMs: number): ChatGroup[] {
  const today = istDayIndex(nowMs);
  const groups: ChatGroup[] = [
    { label: 'Today', items: [] },
    { label: 'This week', items: [] },
    { label: 'Earlier', items: [] },
  ];
  const sorted = [...list].sort((a, b) => Date.parse(b.last_message_at) - Date.parse(a.last_message_at));
  for (const item of sorted) {
    const ms = Date.parse(item.last_message_at);
    const age = Number.isNaN(ms) ? Infinity : today - istDayIndex(ms);
    groups[age <= 0 ? 0 : age < 7 ? 1 : 2].items.push(item);
  }
  return groups.filter((g) => g.items.length > 0);
}

/** "6 min 12 s" (F3). */
export function callDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const min = Math.floor(s / 60);
  const rest = s % 60;
  if (min === 0) return `${rest} s`;
  return rest === 0 ? `${min} min` : `${min} min ${rest} s`;
}

/** "9:05" for a countdown. */
export function mmss(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** A server label for a status line or log row: cleaned, one line, at most 80 characters (ruling R33). */
export function clampLabel(text: string): string {
  const one = cleanLine(text);
  return one.length > 80 ? `${one.slice(0, 79)}…` : one;
}
