/**
 * M067 Sources: the database calls (integrations/whatsapp/source-store.ts) against the functions of 0259.
 * Names and arguments are compared with the migration itself, so a renamed parameter fails here.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseSourceStore, type SourceStore } from '../integrations/whatsapp/source-store.js';
import { JOB, SECTION, SRC, T, WAITING, sectionJson, sourceJson, sourceSqlAnswers, versionJson } from './support/whatsapp-sources-fixtures.js';

const sql = readFileSync(fileURLToPath(new URL('../../../supabase/migrations/0259_whatsapp_sources.sql', import.meta.url)), 'utf8');
const parametersOf = (fn: string): string[] => {
  const m = new RegExp(`create or replace function screening_v2\\.${fn}\\(([^)]*)\\)`).exec(sql);
  if (m === null) throw new Error(`no such function: ${fn}`);
  return [...m[1]!.matchAll(/\b(p_[a-z_]+)\s/g)].map((x) => x[1]!).sort();
};

type Reply = { data?: unknown; error?: unknown } | Error;
function client(answer: (fn: string) => Reply = (fn) => ({ data: sourceSqlAnswers[fn] })) {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const rpc = async (fn: string, args: Record<string, unknown>) => {
    calls.push({ fn, args });
    const a = answer(fn);
    if (a instanceof Error) throw a;
    return { data: a.data ?? null, error: a.error ?? null };
  };
  return { calls, store: createSupabaseSourceStore({ rpc } as unknown as SupabaseClient) };
}
const P = { expectedVersion: 3, actorId: 'person', now: T };
const EVERY: Array<[string, (s: SourceStore) => Promise<{ ok: boolean }>]> = [
  ['whatsapp_source_list', (s) => s.list(true, T)],
  ['whatsapp_source_get', (s) => s.get(SRC, T)],
  ['whatsapp_source_overview', (s) => s.overview(T)],
  ['whatsapp_source_add', (s) => s.add({ kind: 'link', label: 'About us', url: 'https://about.example/', fileLabel: null, bot: 'both', jobMappingId: null }, 'person', T)],
  ['whatsapp_source_read_again', (s) => s.readAgain(SRC, 'person', T)],
  ['whatsapp_source_section_use', (s) => s.sectionUse(SRC, SECTION, false, WAITING, P)],
  ['whatsapp_source_make_live', (s) => s.makeLive(SRC, WAITING, P)],
  ['whatsapp_source_edit_live', (s) => s.editLive(SRC, P)],
  ['whatsapp_source_keep_old', (s) => s.keepOld(SRC, WAITING, P)],
  ['whatsapp_source_set_job', (s) => s.setJob(SRC, JOB, P)],
  ['whatsapp_source_archive', (s) => s.archive(SRC, P)],
  ['whatsapp_source_restore', (s) => s.restore(SRC, P)],
  ['whatsapp_source_delete', (s) => s.remove(SRC, P)],
  ['whatsapp_source_settings_write', (s) => s.settingsWrite(true, P)],
  ['whatsapp_source_read_start', (s) => s.readStart(SRC, 1, T)],
  ['whatsapp_source_judged', (s) => s.judged(SRC, [{ title: 'Benefits', body: 'Health cover.' }])],
  ['whatsapp_source_read_done', (s) => s.readDone({ id: SRC, attempt: 1, kind: 'link', fileLabel: null, sections: [], cut: false, now: T })],
  ['whatsapp_source_read_failed', (s) => s.readFailed(SRC, 1, 'not_found', null, T)],
  ['whatsapp_source_check_claim', (s) => s.checkClaim(1, T)],
];

describe('the source store', () => {
  it.each(EVERY)('%s: called with exactly the parameters of 0259, and its answer is understood', async (fn, run) => {
    const c = client();
    expect((await run(c.store)).ok).toBe(true);
    expect(c.calls.map((x) => x.fn)).toEqual([fn]);
    expect(Object.keys(c.calls[0]!.args).sort()).toEqual(parametersOf(fn));
    if ('p_actor_role' in c.calls[0]!.args) expect(c.calls[0]!.args.p_actor_role).toBe('admin');
  });

  it.each(EVERY)('%s: missing function, error, throw and nonsense are statuses, never the error text', async (_fn, run) => {
    const secretish = 'https://private.example/plan';
    const cases: Array<[Reply, string]> = [
      [{ error: { code: 'PGRST202', message: secretish } }, 'not_deployed'],
      [{ error: { code: '57014', message: secretish } }, 'db_error'],
      [new Error(secretish), 'db_error'],
      [{ data: null }, 'bad_answer'],
      [{ data: [1] }, 'bad_answer'],
      [{ data: { message: secretish } }, 'bad_answer'],
    ];
    for (const [reply, status] of cases) {
      const r = await run(client(() => reply).store);
      expect(r).toMatchObject({ ok: false, status });
      expect(JSON.stringify(r)).not.toContain('private');
    }
  });

  it('a refusal passes through with its fields', async () => {
    const c = client(() => ({ data: { status: 'over_limit', reason: 'live_chars', chars: 25_000 } }));
    expect(await c.store.makeLive(SRC, WAITING, P)).toEqual({ ok: false, status: 'over_limit', reason: 'live_chars', chars: 25_000 });
  });

  it('an ok answer in another shape is bad_answer, and keys nobody asked for are dropped', async () => {
    const list = sourceSqlAnswers.whatsapp_source_list!;
    const odd = [sourceJson({ status: 'sleeping' }), sourceJson({ version: '3' }), sourceJson({ read: null }), sourceJson({ waiting: versionJson({ counts: {} }) })];
    for (const source of odd) expect(await client(() => ({ data: { ...list, sources: [source] } })).store.list(false, T)).toMatchObject({ ok: false, status: 'bad_answer' });
    const more = await client(() => ({ data: { ...list, sources: [sourceJson({ created_by: 'a-person', raw: 'x' })] } })).store.list(false, T);
    expect(more.ok && more.sources[0]).toEqual(sourceJson());
  });

  it('S14: a claim of the daily check gives what a reading needs; outside the hours or switched off it is empty', async () => {
    expect(await client().store.checkClaim(1, T)).toEqual({ ok: true, items: [{ id: SRC, url: 'https://about.example/', all_jobs: true, attempt: 2 }] });
    for (const reason of ['outside_hours', 'switched_off']) {
      expect(await client(() => ({ data: { status: 'ok', items: [], reason } })).store.checkClaim(1, T)).toEqual({ ok: true, items: [] });
    }
    expect(await client(() => ({ data: { status: 'ok', items: [{ id: SRC }] } })).store.checkClaim(1, T)).toMatchObject({ ok: false, status: 'bad_answer' });
  });

  it('a section with only held lines is shown as locked: SQL refuses its switch (S11)', async () => {
    const waiting = { ...versionJson(), sections: [sectionJson({ body: null, use: false, held: [{ text: 'Sum insured 5,00,000', reason: 'money' }] })] };
    const r = await client(() => ({ data: { ...sourceSqlAnswers.whatsapp_source_get, source: sourceJson({ waiting }) } })).store.get(SRC, T);
    expect(r.ok && r.source.waiting!.sections[0]).toMatchObject({ locked: true, lock_reason: null, body: null });
  });
});
