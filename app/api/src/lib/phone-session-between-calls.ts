/**
 * Which `in_progress` phone interviews have nobody on the line (0269).
 *
 * After a hang-up the interview stays open until the next call goes on with it, at the earliest the next day.
 * Its `call_sessions.status` stays `in_progress` all that time, so the status alone no longer says "a call is
 * running": the screening's own state does.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

/** The states of a screening with a call on the line, or with one that follows within minutes. */
const ON_THE_LINE: ReadonlySet<string> = new Set(['dialing', 'in_call', 'reconnecting']);

interface SessionRow { readonly id?: unknown; readonly status?: unknown; readonly phone_engagement_id?: unknown }

/**
 * The ids of the given sessions that wait for their next call. One read, and none when no phone interview is
 * open. A failed read answers the empty set: the sessions then read as they always have.
 */
export async function sessionsBetweenCalls(
  client: Pick<SupabaseClient, 'from'>,
  sessions: readonly SessionRow[],
): Promise<ReadonlySet<string>> {
  const waiting = new Set<string>();
  const open = sessions.filter((s) => s.status === 'in_progress'
    && typeof s.id === 'string' && typeof s.phone_engagement_id === 'string');
  if (open.length === 0) return waiting;
  const ids = [...new Set(open.map((s) => s.phone_engagement_id as string))];
  try {
    const { data, error } = await client.from('phone_engagements').select('id,state').in('id', ids).limit(ids.length);
    if (error) return waiting;
    const states = new Map((data ?? []).map((row) => [(row as { id: string }).id, (row as { state: string }).state]));
    for (const s of open) {
      const state = states.get(s.phone_engagement_id as string);
      if (state !== undefined && !ON_THE_LINE.has(state)) waiting.add(s.id as string);
    }
  } catch {
    waiting.clear();
  }
  return waiting;
}
