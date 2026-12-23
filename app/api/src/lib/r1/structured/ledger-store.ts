/**
 * Structured Lexy bots: the worker's ledger write (design v3, sections 2.6, 3.2 and 3.3; m22, M15).
 *
 * The worker (S5) posts its per-session ledger as the interview goes, and the final one before its
 * terminal write. `r1_structured_record_run` stores it when the session is a browser session of a
 * round pinned to the ledger's `bot_version_id` (the version id alone, no sha; S1 ruling R4) and the
 * sequence number is newer; a completed or failed session is still accepted for 10 minutes so the
 * final ledger is never lost. `final` is sticky.
 *
 * Never gated on a switch: a tied or pinned round runs on its bot whatever the switches say
 * (section 8.1), and its ledger must land.
 */
import { StructuredStoreError, type StructuredDb } from './store.js';

/** The session a worker room names, or null when the room is not an R1 browser session of a round. */
export async function findLedgerSession(db: StructuredDb, room: string): Promise<{ id: string; round_id: string } | null> {
  const { data, error } = await db
    .from('call_sessions')
    .select('id,interview_round_id,mode,external_call_id')
    .eq('external_call_id', room)
    .maybeSingle();
  if (error) throw new StructuredStoreError('session_read_failed');
  const row = data as { id?: unknown; interview_round_id?: unknown; mode?: unknown; external_call_id?: unknown } | null;
  if (!row || row.mode !== 'browser' || typeof row.id !== 'string' || typeof row.interview_round_id !== 'string' || row.external_call_id !== room) {
    return null;
  }
  return { id: row.id, round_id: row.interview_round_id };
}

export type LedgerWriteAnswer = 'stored' | 'ignored' | 'session_mismatch' | 'invalid';

/** `r1_structured_record_run`, its answer reduced to what the route answers. */
export async function recordLedger(
  db: StructuredDb,
  input: { sessionId: string; seq: number; final: boolean; ledger: unknown },
): Promise<LedgerWriteAnswer> {
  const { data, error } = await db.rpc('r1_structured_record_run', {
    p_session_id: input.sessionId,
    p_seq: input.seq,
    p_final: input.final,
    p_ledger: input.ledger,
  });
  if (error || !data || typeof data !== 'object') throw new StructuredStoreError('ledger_write_failed');
  switch ((data as { status?: unknown }).status) {
    case 'ok': return 'stored';
    case 'ignored': return 'ignored';
    case 'session_mismatch':
    case 'session_closed': return 'session_mismatch';
    case 'invalid': return 'invalid';
    default: throw new StructuredStoreError('ledger_write_failed');
  }
}
