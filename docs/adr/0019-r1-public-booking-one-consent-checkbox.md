# ADR-0019: One consent checkbox on the R1 public booking pages

**Status:** Accepted

**Decision owner:** The product owner, with Legal's agreement (2026-12-07)

**Plan references:** M035 (public booking), D-M035-6 and D-M035-8 (the booking form's consent),
migration 0163

## Context

The public booking page `/book` and the re-consent view of `/book/manage` asked a candidate to
tick five boxes: one per consent item of the notice (`ai_interview`, `video_audio_recording`,
`ai_evaluation`, `data_processing`) and "I confirm I am located in India.". The booking notice
component said so in its own words: "each purpose is its own checkbox with NO select-all".

The owner asked for one checkbox. His answers on 2026-12-07, verbatim: "1. i agree to the sentence
above 2. keep them fold it into the single sentence 3. Booking page and manage page only 4. legal
has agreed to this."

Constraints: consent history is never rewritten; the notice body and the four item labels are not
reworded; no vendor name is added; the browser interview join page and the staff dry run keep
their own boxes. A new notice release was ruled out: every live consent (browser, staff, HR-attested
Ashby Meet and public Meet) would stop being current and need re-consent.

## Decision

On `/book` and on the re-consent view of `/book/manage` only, the candidate sees the notice, the
four consent items as a plain list (their labels, unchanged) and ONE checkbox:

"I have read and understood the notice above, I agree to each of the points listed, and I confirm
I am located in India."

- The legend is "Your consent"; the error is "Tick the box to agree and to confirm that you are
  located in India."; the notice-updated message ends "tick the box." The sentence is served by
  the API (`lib/r1/meet/public/agreement.ts`, version `2026-12-07.1`), the rest lives in
  `r1-book-copy.ts`.
- One tick is recorded as before (the four keys in `consents`, `india_location_confirmed`, the same
  template and method) plus `proof.agreement = {form: 'single_checkbox', version, id, text, items}`
  with the exact sentence and points, written in the same transaction (migration 0163). A row
  without `agreement` was given on the five-box form.
- The switch `R1_MEET_PUBLIC_SINGLE_CONSENT` on the API is on by default; `off` brings back the five
  boxes with no other change.

This supersedes the D-M035-6/D-M035-8 rule "each purpose its own checkbox, no select-all" for these
two pages only. The join page and the staff dry run keep one box per purpose.

## Consequences

- Validity, interviews and scores do not change: no reader of consent looks at `proof.agreement`.
  Consents given on five boxes stay current everywhere.
- The record of a single-checkbox consent is self-contained: what was ticked and what was listed
  can be shown from the row alone, without code history. Five-box rows record the keys and the
  notice, as before.
- The notice body still says "Each item is a separate agreement" and "By agreeing to an item you
  confirm that you have read this notice." Legal agreed to the change with the body unchanged; a
  later notice release may reword those sentences.
- The agreement id covers the sentence, its version, the notice version and every listed point, so
  a consent is never recorded under wording the page did not show (409 `consent_stale`).

## Evidence

- `app/supabase/migrations/0163_r1_public_single_consent.sql`,
  `app/supabase/tests/r1_public_single_consent_assert.sql` (real Postgres, CI).
- `app/api/src/__tests__/r1-public-single-consent.test.ts`,
  `app/api/src/__tests__/r1-public-single-consent-migration.test.ts`,
  `app/api/src/__tests__/r1-meet-public-e2e.test.ts` (section 7).
- `app/web/src/pages/R1BookPage.single.test.tsx`, `R1BookManagePage.single.test.tsx`,
  `r1-book-single-consent-structure.test.ts`, `app/web/e2e/r1-book-single.e2e.ts`.
- Runbook: `docs/runbooks/r1-operations.md`, "The booking pages' consent: one checkbox".

## Supersession

None. Supersedes, for `/book` and `/book/manage` only, the five-box rule of D-M035-6/D-M035-8.
