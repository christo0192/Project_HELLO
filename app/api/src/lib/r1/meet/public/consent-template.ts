/** Small notice reader; agrees with candidate consent's cross-locale maximum predicate. */
import type { supabase } from '../../../supabase.js';
import { loadNewestTemplate, type ConsentTemplate } from '../../consent.js';
import { r1ConsentItems } from '../../consent-items.js';
import { R1MeetJobError, R1_MEET_DB_ERROR } from '../jobs.js';
import type { R1MeetLog } from '../recall-actions.js';
import { r1PublicAgreement, r1PublicAgreementOffer } from './agreement.js';
import { r1PublicError, type R1PublicHttpAnswer } from './http.js';
import { createR1PublicReadCache, readR1PublicCached, type R1PublicReadCache, type R1PublicReadMiss } from './read-cache.js';
import { R1_MEET_PUBLIC_SINGLE_CONSENT_SWITCH_INVALID, r1MeetPublicSingleConsentSwitch } from './single-consent-config.js';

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

/**
 * The template id is private; labels come from the existing, audience-specific copy. With `single`
 * (the R1_MEET_PUBLIC_SINGLE_CONSENT switch, on by default) the answer also offers the one-checkbox
 * agreement (agreement.ts), only when every required key has its label; without it the answer is
 * exactly the five-box answer.
 */
export function r1PublicConsentTemplate(template: ConsentTemplate, options: { readonly single?: boolean } = {}) {
  const items = r1ConsentItems(template.locale, template.required_consents);
  const agreement = options.single === true && items ? r1PublicAgreement(template) : null;
  return Object.freeze({ version: template.version, locale: 'en-IN' as const, title: template.title, body_md: template.body_md,
    required_consents: Object.freeze([...template.required_consents]),
    ...(items ? { consent_items: Object.freeze(items.map((item) => Object.freeze({ type: item.type, label: item.label }))) } : {}),
    ...(agreement ? { agreement: r1PublicAgreementOffer(agreement) } : {}),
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
  /** For the one closed alert of a malformed R1_MEET_PUBLIC_SINGLE_CONSENT value. */
  readonly log?: R1MeetLog;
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
  // The one-checkbox switch (single-consent-config.ts), read per answer; at most one closed alert.
  const single = r1MeetPublicSingleConsentSwitch(deps.source);
  if (single.invalid) {
    try { deps.log?.error({ error_category: R1_MEET_PUBLIC_SINGLE_CONSENT_SWITCH_INVALID }); } catch { /* closed metadata only */ }
  }
  return Object.freeze({ status: 200, headers: Object.freeze({ 'Cache-Control': 'no-store' }),
    body: r1PublicConsentTemplate(template, { single: single.on }) });
}
