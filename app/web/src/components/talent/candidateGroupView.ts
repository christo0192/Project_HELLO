/**
 * The candidate group on the page: a row's group, its colour, and the counts the colour
 * bar draws. The rule itself is `candidate-group.ts` (shared byte for byte with the API);
 * this is the web's side of it.
 *
 * A ROW'S GROUP. The API sends `group` (and `group_sub` for Disconnected) on every list
 * row. An older API sends neither: the group is then worked out here from what the row
 * does carry (stored status, display status key, recommendation). Where the application
 * stands in Ashby is not on such a row, so the TA decision stands in for it: `accepted`
 * (moved past Hello Christy) reads as Advanced, `rejected` (archived) as archived. Such a row
 * cannot tell Reference Check and later (Hired, owner's C1) from the stages before it, so a
 * hire reads as Advanced there until the API sends the group. Either
 * way every row lands in exactly one group, so the eight counts always add up.
 *
 * THE STATUS FILTER NEXT TO IT. `status=` stays for old links (the Dashboard's tiles) and
 * for the Disconnected sub-statuses. With no group chosen it keeps its old meaning: the
 * row's status key is one of them (a Disconnected row's sub-status also counts). With
 * groups chosen it narrows Disconnected only: a Disconnected row must have one of the
 * chosen sub-statuses, and the other chosen groups are left whole.
 */
import type { StatusTone } from '../design/StatusBadge';
import { markFamilyTone, type MarkTone } from '../design/tones';
import type { Candidate } from '../../types';
import {
  CANDIDATE_GROUP_LABEL,
  CANDIDATE_GROUP_ORDER,
  DISCONNECTED_SUB_LABEL,
  candidateGroupOf,
  disconnectedSubLabel,
  isCandidateGroup,
  type AshbyPosition,
  type CandidateGroup,
  type CandidateGroupResult,
} from './candidate-group';
import { candidateStatusKey } from './status';

export { CANDIDATE_GROUP_LABEL, CANDIDATE_GROUP_ORDER, disconnectedSubLabel, isCandidateGroup };
export type { CandidateGroup, CandidateGroupResult };

/**
 * Each group's colour, by meaning (components/design/tones.ts). Select, Borderline and
 * Reject take the recommendation's own family, as the verdict mark does. In process,
 * Advanced and Hired are the pipeline moving (lighter to deeper as a candidate gets
 * further). No response is unresolved, Disconnected ended. Eight groups, eight steps.
 */
export const CANDIDATE_GROUP_MARK: Readonly<Record<CandidateGroup, MarkTone>> = {
  in_process: 'moving-light',
  select: 'ready',
  borderline: 'unresolved',
  reject: 'closed',
  no_response: 'unresolved-light',
  disconnected: 'closed-light',
  advanced: 'moving',
  hired: 'moving-deep',
};

/** The badge tone of a group: its colour's family. */
export function candidateGroupTone(group: CandidateGroup): StatusTone {
  return markFamilyTone(CANDIDATE_GROUP_MARK[group]);
}

export function candidateGroupLabel(group: CandidateGroup): string {
  return CANDIDATE_GROUP_LABEL[group];
}

/** Sub-statuses the address accepts beyond the status keys: they are not status keys themselves. */
export const EXTRA_SUB_STATUS_KEYS = ['stage_conflict', 'archived_unscreened'] as const;

/** The known Disconnected sub-statuses, in the order their entries are drawn when counts tie. */
export const DISCONNECTED_SUB_ORDER: readonly string[] = Object.keys(DISCONNECTED_SUB_LABEL);

/** An older row's stand-in for where its application stands in Ashby (see the header). */
function positionFromTaDecision(c: Pick<Candidate, 'ta_decision'>): AshbyPosition {
  if (c.ta_decision === 'accepted') return 'advanced';
  if (c.ta_decision === 'rejected') return 'archived';
  return null;
}

/** Whether every row carries the server's group (an API that sends it sends it on every row). */
export function rowsCarryGroup(rows: ReadonlyArray<Candidate>): boolean {
  return rows.length > 0 && rows.every((row) => isCandidateGroup(row.group));
}

/** A row's group and, for Disconnected, its sub-status. */
export function candidateRowGroup(c: Candidate): CandidateGroupResult {
  if (isCandidateGroup(c.group)) {
    if (c.group !== 'disconnected') return { group: c.group, sub: null };
    const sub = typeof c.group_sub === 'string' && c.group_sub.trim() !== '' ? c.group_sub.trim() : candidateStatusKey(c);
    return { group: 'disconnected', sub };
  }
  return candidateGroupOf({
    status: c.status,
    status_key: candidateStatusKey(c),
    latest_recommendation: c.latest_recommendation ?? null,
    ashby_position: positionFromTaDecision(c),
  });
}

/** The group filter and the status filter together (see the header). */
export function matchesGroupAndStatus(
  c: Candidate,
  groups: readonly string[],
  statuses: readonly string[],
): boolean {
  if (groups.length === 0 && statuses.length === 0) return true;
  const { group, sub } = candidateRowGroup(c);
  if (groups.length > 0 && !groups.includes(group)) return false;
  if (statuses.length === 0) return true;
  if (groups.length > 0 && group !== 'disconnected') return true;
  if (group === 'disconnected' && sub !== null && statuses.includes(sub)) return true;
  return statuses.includes(candidateStatusKey(c));
}

export interface GroupCounts {
  /** Every group, zero included. */
  counts: Record<CandidateGroup, number>;
  /** Disconnected's sub-statuses that have anyone. */
  subs: Map<string, number>;
  /** The sum of the eight. */
  total: number;
}

export function emptyGroupCounts(): Record<CandidateGroup, number> {
  return Object.fromEntries(CANDIDATE_GROUP_ORDER.map((g) => [g, 0])) as Record<CandidateGroup, number>;
}

/** The eight counts and the sub-status counts over these rows. */
export function countGroups(rows: ReadonlyArray<Candidate>): GroupCounts {
  const counts = emptyGroupCounts();
  const subs = new Map<string, number>();
  for (const row of rows) {
    const { group, sub } = candidateRowGroup(row);
    counts[group] += 1;
    if (group === 'disconnected' && sub !== null) subs.set(sub, (subs.get(sub) ?? 0) + 1);
  }
  return { counts, subs, total: rows.length };
}

/**
 * The server's counts as the page draws them, or null when they cannot be drawn: the
 * eight must add up to the total the server gives (a bar that does not add up is never
 * drawn), and the sub-statuses must add up to Disconnected (else they are left out).
 */
export function groupCountsFromServer(
  group: Record<string, number> | undefined,
  groupSub: Record<string, number> | undefined,
  groupTotal: number | undefined,
): GroupCounts | null {
  if (!group) return null;
  const counts = emptyGroupCounts();
  let sum = 0;
  for (const [key, value] of Object.entries(group)) {
    if (!isCandidateGroup(key)) return null;
    counts[key] = value;
    sum += value;
  }
  if (typeof groupTotal === 'number' && groupTotal !== sum) return null;
  const subs = new Map<string, number>(Object.entries(groupSub ?? {}).filter(([, n]) => n > 0));
  const subSum = [...subs.values()].reduce((a, b) => a + b, 0);
  return { counts, subs: subSum === counts.disconnected ? subs : new Map(), total: sum };
}

/** Sub-statuses biggest first; ties in the known order, then by name. */
export function orderedSubs(subs: ReadonlyMap<string, number>, selected: readonly string[] = []): Array<[string, number]> {
  const entries = new Map(subs);
  for (const key of selected) if (!entries.has(key)) entries.set(key, 0);
  const rank = (key: string) => {
    const at = DISCONNECTED_SUB_ORDER.indexOf(key);
    return at === -1 ? DISCONNECTED_SUB_ORDER.length : at;
  };
  return [...entries.entries()].sort((a, b) => b[1] - a[1] || rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]));
}

/** The groups in the address, in the bar's order. Unknown names are dropped. */
export function parseGroups(raw: string | null | undefined): CandidateGroup[] {
  if (!raw) return [];
  const asked = raw.split(',').map((part) => part.trim());
  return CANDIDATE_GROUP_ORDER.filter((group) => asked.includes(group));
}

/**
 * The next choice after a press on a group: on, or off again. A status chosen with it that
 * is not a Disconnected sub-status is let go (the groups now say what is shown), and so are
 * the sub-statuses once Disconnected is no longer chosen.
 */
export function toggleGroup(
  current: { groups: readonly CandidateGroup[]; statuses: readonly string[] },
  group: CandidateGroup,
  isSubStatus: (key: string) => boolean,
): { groups: CandidateGroup[]; statuses: string[] } {
  const on = current.groups.includes(group);
  const groups = CANDIDATE_GROUP_ORDER.filter((g) => (g === group ? !on : current.groups.includes(g)));
  const statuses = groups.includes('disconnected') ? current.statuses.filter(isSubStatus) : [];
  return { groups, statuses };
}
