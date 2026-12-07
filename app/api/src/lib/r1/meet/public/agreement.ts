/**
 * The ONE consent checkbox of the public booking pages (owner 2026-12-07: "1. i agree to the
 * sentence above 2. keep them fold it into the single sentence 3. Booking page and manage page
 * only 4. legal has agreed to this.").
 *
 * The page shows the notice, its four consent items as a plain list (their labels from
 * consent-items.ts, unchanged) and one checkbox with the sentence below. One tick is still
 * recorded as agreement to each of the four items and as the India confirmation (the same four
 * keys and `in_india: true` as the five-box form), and the consent row's proof also gets
 * `agreement`: the form, this version, the id, the exact sentence and the exact points listed
 * (migration 0163). A row without `agreement` was given on the five-box form.
 *
 * The id is a sha256 over the version, the sentence, the notice version and locale, and every
 * listed point (type and label), so it changes with any word of any of them. The notice answer
 * carries it; the page sends it back with its consent; the booking and re-consent commands accept
 * the consent only when it equals the id built from the notice in force NOW (else 409
 * consent_stale, nothing written), so a consent is never recorded under wording the person did
 * not see.
 *
 * A change of the sentence needs a new `R1_PUBLIC_AGREEMENT_VERSION` and the owner's and Legal's
 * sign-off (the sentence is pinned in r1-public-agreement.test.ts).
 */
import { createHash } from 'node:crypto';
import type { ConsentTemplate } from '../../consent.js';
import { r1ConsentItems, type R1ConsentItem } from '../../consent-items.js';

/** The version of the sentence below. */
export const R1_PUBLIC_AGREEMENT_VERSION = '2026-12-07.1';

/** The one checkbox's label, exactly as the owner approved it. */
export const R1_PUBLIC_AGREEMENT_TEXT =
  'I have read and understood the notice above, I agree to each of the points listed, and I '
  + 'confirm I am located in India.';

/** What the stored proof carries (migration 0163 checks this closed shape). */
export interface R1PublicAgreementRecord {
  readonly form: 'single_checkbox';
  readonly version: string;
  readonly id: string;
  readonly text: string;
  readonly items: readonly Readonly<R1ConsentItem>[];
}

/** What the notice answer offers the page: the id, the version and the sentence. */
export interface R1PublicAgreementOffer {
  readonly id: string;
  readonly version: string;
  readonly text: string;
}

function digest(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex');
}

/**
 * The agreement for this notice, or null when any required key has no label (the page then keeps
 * the five boxes: one checkbox is never shown over a partial or generic list).
 */
export function r1PublicAgreement(
  template: Pick<ConsentTemplate, 'version' | 'locale' | 'required_consents'>,
): R1PublicAgreementRecord | null {
  const items = r1ConsentItems(template.locale, template.required_consents);
  if (!items || items.length === 0) return null;
  const listed = items.map((item) => Object.freeze({ type: item.type, label: item.label }));
  const id = digest([
    'r1-public-agreement', R1_PUBLIC_AGREEMENT_VERSION, R1_PUBLIC_AGREEMENT_TEXT,
    template.version, template.locale, listed.map((item) => [item.type, item.label]),
  ]);
  return Object.freeze({
    form: 'single_checkbox' as const,
    version: R1_PUBLIC_AGREEMENT_VERSION,
    id,
    text: R1_PUBLIC_AGREEMENT_TEXT,
    items: Object.freeze(listed),
  });
}

/** The part of the agreement the notice answer carries. */
export function r1PublicAgreementOffer(agreement: R1PublicAgreementRecord): R1PublicAgreementOffer {
  return Object.freeze({ id: agreement.id, version: agreement.version, text: agreement.text });
}

/**
 * The form's consent against the notice in force: `none` (the five-box form: no id sent), `ok`
 * with the agreement to record, or `stale` (an id that is not this notice's agreement: the page
 * read other wording, so it must read the notice again).
 */
export type R1PublicAgreementCheck =
  | { readonly status: 'none' }
  | { readonly status: 'ok'; readonly agreement: R1PublicAgreementRecord }
  | { readonly status: 'stale' };

export function checkR1PublicAgreement(
  template: Pick<ConsentTemplate, 'version' | 'locale' | 'required_consents'>,
  agreementId: string | undefined,
): R1PublicAgreementCheck {
  if (agreementId === undefined) return { status: 'none' };
  const agreement = r1PublicAgreement(template);
  if (!agreement || agreement.id !== agreementId) return { status: 'stale' };
  return { status: 'ok', agreement };
}
