/**
 * M067 Sources: the queue with the REAL reader and the real parser child (only the network, the scanner and the
 * database are fakes), so a change of shape between the two parts fails here. Every page and file is invented.
 */
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSourceQueue } from '../integrations/whatsapp/source-queue.js';
import type { SourceReadDeps } from '../integrations/whatsapp/source-read.js';
import { createSourceReader } from '../integrations/whatsapp/source-reader.js';
import { createSupabaseSourceStore, type SourceReadSection } from '../integrations/whatsapp/source-store.js';
import { benefitsPdf } from './fixtures/source-documents.js';
import { SRC, sourceSqlAnswers } from './support/whatsapp-sources-fixtures.js';

vi.setConfig({ testTimeout: 60_000 });

const LONG = 'We are a small team that builds learning products for engineers in many countries. '.repeat(4);
const PAGE = `<!doctype html><html><head><title>Our page</title></head><body><h2>About us</h2><p>${LONG}</p><h2>Reach us</h2><p>Write to asha@people.example today.</p></body></html>`;
const ok = (bytes: Buffer, contentType: string) => ({ kind: 'body' as const, status: 200, contentType, bytes, overLimit: false });

async function run(options: { file?: { buffer: Buffer; originalname: string }; net?: Partial<SourceReadDeps> }) {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const store = createSupabaseSourceStore({
    rpc: async (fn: string, args: Record<string, unknown>) => { calls.push({ fn, args }); return { data: sourceSqlAnswers[fn], error: null }; },
  } as unknown as SupabaseClient);
  const reader = createSourceReader({
    resolve: async () => ['93.184.216.34'],
    transport: async () => ok(Buffer.from(PAGE), 'text/html; charset=utf-8'),
    scanner: { name: 'fake', scan: async () => ({ safe: true, status: 'clean', detail: '' }) },
    tryAcquireScan: () => () => undefined,
    sleep: async () => undefined,
    ...options.net,
  });
  const queue = createSourceQueue({ store, reader });
  queue.reserve()!.start({ id: SRC, attempt: 1, file: options.file ?? null, fileLabel: options.file ? 'Benefits.pdf' : null });
  await queue.idle();
  expect(calls.map((c) => c.fn)).toHaveLength(2);
  return calls[1]!;
}
/** The rules of 0259 for one section; one that breaks them refuses the whole reading. */
const accepted = (s: SourceReadSection): boolean => {
  const n = (v: string) => Array.from(v).length;
  return JSON.stringify(Object.keys(s).sort()) === '["body","held","hidden","lock_reason","title"]' && n(s.title) >= 1 && n(s.title) <= 120
    && (s.body === null ? s.held.length > 0 : n(s.body) >= 1 && n(s.body) <= 1_200) && typeof s.hidden === 'boolean' && s.lock_reason === null
    && s.held.length <= 200 && s.held.every((h) => n(h.text) >= 1 && n(h.text) <= 2_000 && /^[a-z_]{1,40}$/.test(h.reason));
};

describe('a reading from end to end', () => {
  it('a web page becomes sections the database takes, with the contact line held', async () => {
    const { fn, args } = await run({});
    expect(fn).toBe('whatsapp_source_read_done');
    expect(args).toMatchObject({ p_id: SRC, p_attempt: 1, p_kind: 'link', p_file_label: null, p_cut: false });
    const sections = args.p_sections as SourceReadSection[];
    expect(sections.every(accepted)).toBe(true);
    expect(sections.some((s) => s.body?.includes('learning products'))).toBe(true);
    expect(sections.some((s) => s.body?.includes('asha@'))).toBe(false);
    expect(sections.flatMap((s) => s.held).map((h) => h.reason)).toContain('contact');
  });
  it('a PDF file keeps its kind and name; a link to a PDF stays a link', async () => {
    const file = await run({ file: { buffer: benefitsPdf(), originalname: 'benefits.pdf' } });
    expect(file).toMatchObject({ fn: 'whatsapp_source_read_done', args: { p_kind: 'pdf', p_file_label: 'Benefits.pdf' } });
    expect((file.args.p_sections as SourceReadSection[]).every(accepted)).toBe(true);
    const link = await run({ net: { transport: async () => ok(benefitsPdf(), 'application/pdf') } });
    expect(link).toMatchObject({ fn: 'whatsapp_source_read_done', args: { p_kind: 'link', p_file_label: null } });
  });
  it('a private address behind a public name is never fetched, and ends as a code', async () => {
    const transport = vi.fn(async () => ok(Buffer.from(PAGE), 'text/html'));
    expect(await run({ net: { resolve: async () => ['10.0.0.5'], transport } })).toMatchObject({ fn: 'whatsapp_source_read_failed', args: { p_code: 'refused_address', p_host: null } });
    expect(transport).not.toHaveBeenCalled();
  });
  it('S12: while another scan runs a file waits and then says so; it never takes the scan', async () => {
    const scan = vi.fn();
    const r = await run({ file: { buffer: benefitsPdf(), originalname: 'benefits.pdf' }, net: { tryAcquireScan: () => null, scanWaitMs: 5, sleep: (ms) => new Promise((d) => { setTimeout(d, Math.min(ms, 10)); }), scanner: { name: 'fake', scan } } });
    expect(r).toMatchObject({ fn: 'whatsapp_source_read_failed', args: { p_code: 'scan_busy' } });
    expect(scan).not.toHaveBeenCalled();
  });
});
