/**
 * M045 S13: two reads of the candidate page (`GET /api/candidates/:id`, routes/candidates.ts) that
 * used to cost the web or the database more than their answer.
 *
 * `loadCandidateRoleTitle` — the title of the candidate's role, so the page no longer loads the
 * whole roles list to show one title. It follows the roles list's own rule (routes/roles.ts): an
 * interviewer sees a role only if they own it; admin and viewer see every role; a shared viewer
 * (M039) may not read the roles list at all, so gets none. Null whenever the title cannot be stood
 * behind (no role, not visible, a failed read): the page then shows no role, as it does today when
 * the role is not in the list. Never rejects.
 *
 * `readSessionWordCounts` — migration 0185's `candidate_session_word_counts`: per session, its
 * non-gate transcript turns and the candidate's words, counted in SQL with the TypeScript split rule,
 * instead of transferring every turn. Null when the call fails or answers anything but a list of
 * counts: the caller then counts from the turns, as before. Never rejects.
 */
import { supabase } from './supabase.js';

export interface RoleTitleViewer {
  readonly id?: string;
  readonly appRole?: string;
  readonly shared?: boolean;
}

export async function loadCandidateRoleTitle(roleId: unknown, viewer: RoleTitleViewer | null | undefined): Promise<string | null> {
  if (!viewer || viewer.shared === true) return null;
  if (typeof roleId !== 'string' || roleId === '') return null;
  try {
    let q = supabase.from('roles').select('title').eq('id', roleId);
    if (viewer.appRole === 'interviewer') q = q.eq('owner_id', viewer.id ?? '');
    const { data, error } = await q.maybeSingle();
    if (error || !data) return null;
    const title = (data as { title?: unknown }).title;
    return typeof title === 'string' ? title : null;
  } catch {
    return null;
  }
}

export interface SessionWordCount {
  /** Non-gate transcript turns of the session, any speaker. */
  turns: number;
  /** Words the candidate said in those turns. */
  words: number;
}

function count(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export async function readSessionWordCounts(candidateId: string): Promise<Map<string, SessionWordCount> | null> {
  try {
    const { data, error } = await supabase.rpc('candidate_session_word_counts', { p_candidate_id: candidateId });
    if (error || !Array.isArray(data)) return null;
    const counts = new Map<string, SessionWordCount>();
    for (const row of data as unknown[]) {
      if (typeof row !== 'object' || row === null) return null;
      const { session_id: sessionId, turns, candidate_words: words } = row as Record<string, unknown>;
      const turnCount = count(turns);
      const wordCount = count(words);
      if (typeof sessionId !== 'string' || turnCount === null || wordCount === null) return null;
      counts.set(sessionId, { turns: turnCount, words: wordCount });
    }
    return counts;
  } catch {
    return null;
  }
}
