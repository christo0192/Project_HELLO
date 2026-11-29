/** Small notice reader; agrees with candidate consent's cross-locale maximum predicate. */
import type { supabase } from '../../../supabase.js';
import { loadNewestTemplate, type ConsentTemplate } from '../../consent.js';
import { r1ConsentItems } from '../../consent-items.js';
import { R1MeetJobError, R1_MEET_DB_ERROR } from '../jobs.js';
import { r1PublicError, type R1PublicHttpAnswer } from './http.js';
import { createR1PublicReadCache, readR1PublicCached, type R1PublicReadCache, type R1PublicReadMiss } from './read-cache.js';

export async function loadR1PublicUsableTemplate(db: typeof supabase): Promise<ConsentTemplate | null> {
  try {
    const localized = await loadNewestTemplate(db, 'en-IN');
    const authoritative = await loadNewestTemplate(db);
    if (!localized.ok || !authoritative.ok) throw new R1MeetJobError(R1_MEET_DB_ERROR);
    const template = localized.value;
    if (!template || !authoritative.value || template.version !== authoritative.value.version
      || template.locale !== 'en-IN' || template.version.length < 1 || template.version.length > 64
      || !template.title.trim() || !template.body_md.trim()
      || template.required_consents.length < 1 || template.required_consents.length > 8
      || new Set(template.required_consents).size !== template.required_consents.length) return null;
    return Object.freeze({ ...template, required_consents: Object.freeze([...template.required_consents]) as unknown as string[] });
  } catch { throw new R1MeetJobError(R1_MEET_DB_ERROR); }
}

/** The template id is private; labels come from the existing, audience-specific copy. */
export function r1PublicConsentTemplate(template: ConsentTemplate) {
  const items = r1ConsentItems(template.locale, template.required_consents, template.version);
  return Object.freeze({ version: template.version, locale: 'en-IN' as const, title: template.title, body_md: template.body_md,
    required_consents: Object.freeze([...template.required_consents]),
    ...(items ? { consent_items: Object.freeze(items.map((item) => Object.freeze({ type: item.type, label: item.label }))) } : {}),
  });
}

/**
 * How long one usable notice serves GET /api/r1/book/consent-template (S06 fix round, S06-DRK-2).
 * The booking and re-consent commands always read the newest notice themselves, and the router
 * forgets the cached one on any consent_stale answer, so a new release shows within this window.
 */
export const R1_PUBLIC_TEMPLATE_CACHE_MS = 30000;
export function createR1PublicTemplateCache(): R1PublicReadCache<ConsentTemplate> {
  return createR1PublicReadCache<ConsentTemplate>(R1_PUBLIC_TEMPLATE_CACHE_MS);
}

/** The GET answer. No usable notice is never cached; it and a read failure throw (503 at the router). */
export async function getR1PublicConsentTemplate(deps: {
  readonly db: typeof supabase; readonly now: () => number; readonly check: () => void;
  readonly source?: NodeJS.ProcessEnv; readonly reads?: R1PublicReadMiss<ConsentTemplate>;
}): Promise<R1PublicHttpAnswer> {
  const read = async (): Promise<ConsentTemplate> => {
    deps.check();
    const usable = await loadR1PublicUsableTemplate(deps.db);
    if (!usable) throw new R1MeetJobError(R1_MEET_DB_ERROR);
    return usable;
  };
  // A read failure (or no usable notice) throws: the router's bounded read answers it.
  const template = deps.reads ? await readR1PublicCached(deps.reads, 'en-IN', deps, read) : await read();
  if (template === null) return r1PublicError('temporarily_unavailable');
  return Object.freeze({ status: 200, headers: Object.freeze({ 'Cache-Control': 'no-store' }), body: r1PublicConsentTemplate(template) });
}
