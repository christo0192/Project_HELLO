/**
 * whatsapp/knowledge-store.ts: the database calls of "Bot knowledge" (M057, migration 0238). Every call is
 * one service-role RPC; every decision is in SQL. A failed call answers `{ status: 'db_error' }` (the error
 * text is never passed on: it could hold a value), or `{ status: 'not_deployed' }` when the function does
 * not exist yet (the API is newer than the migration). Never throws.
 *
 * Argument names are the SQL parameter names. Nothing here logs.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { isMissingFunction, type Json } from './store.js';

export type KnowledgeRole = 'admin' | 'interviewer';

export interface KnowledgeSaveInput {
  id: string | null;
  bot: string;
  jobMappingId: string | null;
  heading: string;
  question: string | null;
  body: string;
  sourceQuestionId: string | null;
  expectedVersion: number | null;
}

export interface KnowledgeStore {
  overview(now: string): Promise<Json>;
  list(bot: 'christy' | 'lexy' | null, jobMappingId: string | null, includeArchived: boolean): Promise<Json>;
  /**
   * One item by id; `{status:'not_found'}` when absent. Fix round (review M3): read from the NON-archived list
   * (at most 500 rows, the table's own cap, so it is always complete), never the archived-inclusive one, which
   * is cut at 500 and could miss an item that exists. `includeArchived` looks in the archived-inclusive list
   * only when the item is not among the non-archived ones (for an action that may take an archived item).
   */
  item(id: string, includeArchived?: boolean): Promise<Json>;
  save(w: KnowledgeSaveInput, actorId: string, now: string): Promise<Json>;
  makeLive(id: string, expectedVersion: number, actorId: string, role: KnowledgeRole, now: string): Promise<Json>;
  archive(id: string, expectedVersion: number, actorId: string, role: KnowledgeRole, now: string): Promise<Json>;
  restore(id: string, revisionId: string, expectedVersion: number, actorId: string, now: string): Promise<Json>;
  history(itemId: string | null, cursor: string | null, limit: number): Promise<Json>;
  settingsRead(): Promise<Json>;
  settingsWrite(enabled: boolean, payAllowed: boolean, website: string | null, taAccess: boolean, expectedVersion: number, actorId: string, role: KnowledgeRole, now: string): Promise<Json>;
  questions(bot: 'christy' | 'lexy' | null, jobMappingId: string | null, since: string): Promise<Json>;
  questionWords(questionId: string, actorId: string, now: string): Promise<Json>;
  /** whatsapp_open_question_resolve(p_id, 'dismiss', null, p_actor, p_now) (0222, reused unchanged). */
  questionDismiss(questionId: string, actorId: string, now: string): Promise<Json>;
  tryItems(bot: 'christy' | 'lexy', jobMappingId: string | null, useDrafts: boolean): Promise<Json>;
  /** Quality round: Try it's read of the staff-approved answers (0222 `whatsapp_answers_list`, active rows only). */
  answersList?(): Promise<Json>;
  forThread(threadId: string): Promise<Json>;
  forInvite(inviteId: string): Promise<Json>;
}

/** What Try it may use: one read, nothing else. */
export type KnowledgeTryStore = Pick<KnowledgeStore, 'tryItems'>;

function asJson(data: unknown): Json {
  return data !== null && typeof data === 'object' && !Array.isArray(data) ? (data as Json) : { status: 'bad_answer' };
}

export function createSupabaseKnowledgeStore(client: SupabaseClient): KnowledgeStore {
  async function call(fn: string, args: Record<string, unknown>): Promise<Json> {
    try {
      const { data, error } = await client.rpc(fn, args);
      if (error) return { status: isMissingFunction(error) ? 'not_deployed' : 'db_error' };
      return asJson(data);
    } catch {
      return { status: 'db_error' };
    }
  }
  const list = (bot: 'christy' | 'lexy' | null, jobMappingId: string | null, includeArchived: boolean) =>
    call('whatsapp_knowledge_list', { p_bot: bot, p_job_mapping_id: jobMappingId, p_include_archived: includeArchived });
  return {
    overview: (now) => call('whatsapp_knowledge_overview', { p_now: now }),
    list,
    async item(id, includeArchived = false) {
      const find = (j: Json): unknown => (Array.isArray(j.items) ? j.items : []).find(
        (i) => i !== null && typeof i === 'object' && (i as Json).id === id,
      );
      const open = await list(null, null, false);
      if (open.status !== 'ok') return open;
      let found = find(open);
      if (found === undefined && includeArchived) {
        const all = await list(null, null, true);
        if (all.status !== 'ok') return all;
        found = find(all);
      }
      return found === undefined ? { status: 'not_found', what: 'item' } : { status: 'ok', item: found };
    },
    save: (w, actorId, now) => call('whatsapp_knowledge_save', {
      p_id: w.id,
      p_bot: w.bot,
      p_job_mapping_id: w.jobMappingId,
      p_heading: w.heading,
      p_question: w.question,
      p_body: w.body,
      p_source_question_id: w.sourceQuestionId,
      p_expected_version: w.expectedVersion,
      p_actor: actorId,
      p_now: now,
    }),
    makeLive: (id, expectedVersion, actorId, role, now) => call('whatsapp_knowledge_make_live', {
      p_id: id, p_expected_version: expectedVersion, p_actor: actorId, p_actor_role: role, p_now: now,
    }),
    archive: (id, expectedVersion, actorId, role, now) => call('whatsapp_knowledge_archive', {
      p_id: id, p_expected_version: expectedVersion, p_actor: actorId, p_actor_role: role, p_now: now,
    }),
    restore: (id, revisionId, expectedVersion, actorId, now) => call('whatsapp_knowledge_restore', {
      p_id: id, p_revision_id: revisionId, p_expected_version: expectedVersion, p_actor: actorId, p_now: now,
    }),
    history: (itemId, cursor, limit) => call('whatsapp_knowledge_history', { p_item_id: itemId, p_cursor: cursor, p_limit: limit }),
    settingsRead: () => call('whatsapp_knowledge_settings_read', {}),
    settingsWrite: (enabled, payAllowed, website, taAccess, expectedVersion, actorId, role, now) => call('whatsapp_knowledge_settings_write', {
      p_enabled: enabled,
      p_pay_allowed: payAllowed,
      p_website: website,
      p_ta_access: taAccess,
      p_expected_version: expectedVersion,
      p_actor: actorId,
      p_actor_role: role,
      p_now: now,
    }),
    questions: (bot, jobMappingId, since) => call('whatsapp_knowledge_questions', { p_bot: bot, p_job_mapping_id: jobMappingId, p_since: since }),
    questionWords: (questionId, actorId, now) => call('whatsapp_knowledge_question_words', { p_question_id: questionId, p_actor: actorId, p_now: now }),
    questionDismiss: (questionId, actorId, now) => call('whatsapp_open_question_resolve', {
      p_id: questionId, p_op: 'dismiss', p_answer_id: null, p_actor: actorId, p_now: now,
    }),
    tryItems: (bot, jobMappingId, useDrafts) => call('whatsapp_knowledge_try_items', { p_bot: bot, p_job_mapping_id: jobMappingId, p_use_drafts: useDrafts }),
    answersList: () => call('whatsapp_answers_list', { p_include_archived: false }),
    forThread: (threadId) => call('whatsapp_knowledge_for_thread', { p_thread_id: threadId }),
    forInvite: (inviteId) => call('whatsapp_knowledge_for_invite', { p_invite_id: inviteId }),
  };
}
