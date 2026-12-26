/**
 * whatsapp/source-reader.ts: the page reader (source-read.ts) and the section builder (source-sections.ts) in the
 * shape the reading queue and the routes use. Nothing is changed on the way: the builder's sections are what
 * `whatsapp_source_read_done` takes.
 */
import type { SourceKind } from '../../routes/whatsapp-sources-types.js';
import {
  normaliseSourceUrl, readSourceFile, readSourceLink, sourceFileKind, sourceFileLabel, type SourceReadDeps, type SourceReadResult,
} from './source-read.js';
import { buildSourceTextInSteps } from './source-sections.js';
import type { SourceReader, SourceReading } from './source-queue.js';

/** What the routes ask before anything is saved: no network, no parsing. */
export interface SourceIntake {
  link(typed: string): { ok: true; url: string; host: string } | { ok: false };
  /** Null: a type the page does not offer. */
  fileKind(name: string): Exclude<SourceKind, 'link'> | null;
  fileLabel(name: string): string;
}

export const sourceIntake: SourceIntake = {
  link: normaliseSourceUrl,
  fileKind: sourceFileKind,
  fileLabel: sourceFileLabel,
};

async function reading(r: SourceReadResult, link: boolean, allJobs: boolean): Promise<SourceReading> {
  if (!r.ok) return { ok: false, code: r.code, host: r.host ?? null };
  const { sections, cut } = await buildSourceTextInSteps(r.extracted, { allJobs, truncated: r.truncated });
  if (sections.length === 0) return { ok: false, code: 'no_text' };
  // A link keeps the kind "link", also when it led to a PDF.
  return { ok: true, kind: link ? 'link' : r.kind, sections, cut };
}

/** `deps` is for tests only. */
export const createSourceReader = (deps?: SourceReadDeps): SourceReader => ({
  readLink: async (url, { allJobs }) => reading(await readSourceLink(url, deps), true, allJobs),
  readFile: async (file, { allJobs }) => reading(await readSourceFile(file, deps), false, allJobs),
});

export const sourceReader: SourceReader = createSourceReader();
