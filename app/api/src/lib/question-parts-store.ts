/**
 * The service-role store behind the question-parts jobs, the call-start
 * attach and the editor's read. `screening_v2.question_parts` (0164).
 *
 * Every read is bounded (at most 100 hashes per `in (...)`), and every error is
 * thrown as a content-free code: callers that must never fail (the attach, the
 * editor) catch it and fall back to "no parts".
 */
import { supabase } from './supabase.js';
import { asCandidateTemplate } from './candidate-question-store.js';
import { templateFingerprint } from './candidate-questions.js';
import { DERIVER_VERSION, PREVIOUS_DERIVER_VERSIONS, type QuestionPart } from './question-parts.js';
import type { QuestionPartsStore, StoredPartsRow } from './question-parts-jobs.js';

const READ_BATCH = 100;

function textsOf(template: unknown): string[] {
  return asCandidateTemplate(template).map((q) => q.question);
}

export function createQuestionPartsStore(client: typeof supabase = supabase): QuestionPartsStore {
  return {
    async readRows(hashes): Promise<Map<string, StoredPartsRow>> {
      const out = new Map<string, StoredPartsRow>();
      const unique = [...new Set(hashes)];
      for (let start = 0; start < unique.length; start += READ_BATCH) {
        const { data, error } = await client
          .from('question_parts')
          .select('text_hash,deriver_version,status,parts,created_at')
          .in('deriver_version', [DERIVER_VERSION, ...PREVIOUS_DERIVER_VERSIONS])
          .in('text_hash', unique.slice(start, start + READ_BATCH));
        if (error) throw new Error('question_parts_read_error');
        for (const row of (data ?? []) as Array<Record<string, unknown>>) {
          const status = row.status;
          if (typeof row.text_hash !== 'string') continue;
          if (status !== 'ready' && status !== 'single' && status !== 'failed') continue;
          // K8: the current version's row wins; an older version's row is kept
          // only when it is READY and the current version has none yet.
          const older = row.deriver_version !== DERIVER_VERSION;
          if (older && (status !== 'ready' || typeof row.deriver_version !== 'string')) continue;
          const held = out.get(row.text_hash);
          if (held && (older || !held.version)) continue;
          out.set(row.text_hash, {
            ...(older ? { version: row.deriver_version as string } : {}),
            status,
            parts: Array.isArray(row.parts) ? (row.parts as QuestionPart[]) : null,
            createdAt: typeof row.created_at === 'string' ? row.created_at : null,
          });
        }
      }
      return out;
    },

    async writeRows(rows): Promise<void> {
      // Review V1: a retried row replaces an existing FAILED row only, never a
      // ready or single one (a concurrent job may have written it meanwhile),
      // and its time is refreshed so the next retry waits another hour.
      for (const r of rows.filter((row) => row.retry)) {
        const { error } = await client
          .from('question_parts')
          .update({
            status: r.status, parts: r.parts, error_reason: r.errorReason, model: r.model,
            created_at: new Date().toISOString(),
          })
          .eq('text_hash', r.textHash)
          .eq('deriver_version', DERIVER_VERSION)
          .eq('status', 'failed');
        if (error) throw new Error('question_parts_write_error');
      }
      const fresh = rows.filter((row) => !row.retry);
      if (fresh.length === 0) return;
      const { error } = await client
        .from('question_parts')
        .upsert(
          fresh.map((r) => ({
            text_hash: r.textHash,
            deriver_version: DERIVER_VERSION,
            status: r.status,
            parts: r.parts,
            error_reason: r.errorReason,
            model: r.model,
          })),
          // FIRST WRITE WINS: a row is immutable per (hash, version), so two
          // legs of one call and two candidates can never see different parts.
          { onConflict: 'text_hash,deriver_version', ignoreDuplicates: true },
        );
      if (error) throw new Error('question_parts_write_error');
    },

    async roleQuestionTexts(roleId): Promise<string[] | null> {
      const { data, error } = await client
        .from('roles')
        .select('screening_template')
        .eq('id', roleId)
        .maybeSingle();
      if (error) throw new Error('question_parts_role_read_error');
      if (!data) return null;
      return textsOf((data as Record<string, unknown>).screening_template);
    },

    async engagementQuestionTexts(engagementId): Promise<string[] | null> {
      const { data, error } = await client
        .from('candidate_screening_questions')
        .select('questions')
        .eq('engagement_id', engagementId)
        .eq('status', 'ready')
        .maybeSingle();
      if (error) throw new Error('question_parts_set_read_error');
      if (!data) return null;
      return textsOf((data as Record<string, unknown>).questions);
    },

    async activeRoles(): Promise<Array<{ roleId: string; fingerprint: string }>> {
      const { data, error } = await client
        .from('roles')
        .select('id,screening_template')
        .eq('is_active', true);
      if (error) throw new Error('question_parts_roles_read_error');
      return ((data ?? []) as Array<Record<string, unknown>>)
        .filter((row) => typeof row.id === 'string')
        .map((row) => ({
          roleId: row.id as string,
          fingerprint: templateFingerprint(asCandidateTemplate(row.screening_template)),
        }));
    },

    async defaultPlanTexts(): Promise<string[]> {
      // The database's own default plan (0065), so its text is never copied here.
      const { data, error } = await client.rpc('phone_default_question_plan');
      if (error) throw new Error('question_parts_default_plan_read_error');
      if (!Array.isArray(data)) return [];
      return (data as Array<Record<string, unknown>>)
        .map((q) => (typeof q?.text === 'string' ? q.text : ''))
        .filter((t) => t.trim().length > 0);
    },
  };
}
