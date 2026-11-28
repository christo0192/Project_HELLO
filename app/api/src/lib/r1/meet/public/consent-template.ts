/** Small notice reader; agrees with candidate consent's cross-locale maximum predicate. */
import type { supabase } from '../../../supabase.js';
import { loadNewestTemplate, type ConsentTemplate } from '../../consent.js';
import { r1ConsentItems } from '../../consent-items.js';
import { R1MeetJobError, R1_MEET_DB_ERROR } from '../jobs.js';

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
  const items = r1ConsentItems(template.locale, template.required_consents);
  return Object.freeze({ version: template.version, locale: 'en-IN' as const, title: template.title, body_md: template.body_md,
    required_consents: Object.freeze([...template.required_consents]),
    ...(items ? { consent_items: Object.freeze(items.map((item) => Object.freeze({ type: item.type, label: item.label }))) } : {}),
  });
}
