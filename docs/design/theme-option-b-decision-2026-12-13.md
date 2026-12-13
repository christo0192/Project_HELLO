# Theme Option B, "terracotta leads" (2026-12-13)

**Status:** owner decision, 2026-12-13. Applies to every page of the web app (`app/web`), the sign-in page and the candidate-facing pages included.
**Pictures:** the approved set is `pages/B/*.png` (37 pages) from the 2026-12-13 theme samples; `pages/current/` is the state before.
**Scope:** colours only. No layout, spacing, type, wording, radius or shadow-geometry change. The one non-colour change is the sign-in page (below), which the owner asked for in the same message.

## What the owner said

- "we are making a theme change on our dashboard and are only using the colour pallete these images have. but striclty no change in other areas like ux. so we are going to change the colours only."
- "i like option B. lets fix that and make sure you make this change in all the pages including the sign in page as well. in signin page remove the email and password text box and keep only the google login as only that is allowed."
- On the text on terracotta buttons: "White text, as pictured".
- On scope: "Every page, candidates too".

Not in part 1, and left for a separate task: the booking pages and their orb (`src/styles/r1-book-lexy.css`, `r1-book-orb-engine.ts`), done in part 2 below, and the Meet tile glow (`src/styles/r1-meet-glow.css`, `glow-engine.ts`), which stays as approved (owner, 2026-12-04).

## What the owner was told

- **There is no violet in Option B.** The `closed` family (ended, no judgement, and the Reject verdict) is grey: `#8b8a83` as a mark, `#5c5b57` as text.
- **Terracotta is now two things:** the candidate's voice on the call strip and transcript, as before, and the action colour (the primary button, a switch that is on, a selected segment, the current page in the sidebar, the focus outline, a text link's underline).
- **White on terracotta is 3.12:1,** under the 4.5:1 text rule. The owner accepted it as pictured. It is the one exception, and the axe fixture exempts that pair only.

## The reference palette

| Name | Value |
|---|---|
| canvas | `#f3f3ee` |
| sidebar | `#eceae2` |
| nav active | `#dcdbd3` |
| card | `#ffffff` |
| track | `#efede6` |
| hairline | `#e6e3da` |
| control edge | `#d6d2c6` |
| ink | `#1f1e1e` |
| body grey | `#5c5b57` |
| light grey | `#8b8a83` |
| terracotta | `#d97757` |
| terracotta tint | `#fbefe9` |
| green | `#3c7a56` |
| blue | `#3266c9` |
| amber | `#b4761c` |
| amber tint | `#fbf0dc` |
| red | `#b23f37` |

## Token mapping (`src/index.css`)

| Token | Was | Now | From |
|---|---|---|---|
| `--desk` | `#e9e7e0` | `#eceae2` | sidebar |
| `--paper` | `#fbfaf6` | `#ffffff` | card |
| `--field` | `#f2f0ea` | `#f3f3ee` | canvas |
| `--rule` | `#e2dfd7` | `#e6e3da` | hairline |
| `--rule-2` | `#cfcbc1` | `#d6d2c6` | control edge |
| `--control` | `#827d74` | `#8b8a83` | light grey |
| `--ink` | `#1b1915` | `#1f1e1e` | ink |
| `--ink-2` | `#48443d` | `#5c5b57` | body grey |
| `--ink-3` | `#66615a` | `#5c5b57` | body grey (the reference has one) |
| `--voice` | `#a8460c` | `#9c563f` | terracotta, deepened for text (below) |
| `--voice-mark` | `#cf5a12` | `#d97757` | terracotta |
| `--wash` | `#fde0c5` | `#fbf0dc` | amber tint |
| `--accent-tint` | (new) | `#fbefe9` | terracotta tint |
| `--ai` | `#8c877e` | `#8b8a83` | light grey |
| `--danger` | `#a01c3c` | `#b23f37` | red |
| `--go` / `--go-strong` | `#2f7a4f` / `#2a6e47` | `#3c7a56` / `#366e4d` | green, and green shaded 10% for hover |
| `--moving` / `-light` / `-text` / `-deep` / `-soft` | `#2f8bc3` / `#72baeb` / `#015e8c` / = text / `#ddf0fe` | `#3266c9` / `#99b3e4` / `#3265c7` / `#204181` / `#e6edf9` | blue |
| `--ready` / `-light` / `-text` / `-soft` | `#0a693c` / `#349d62` / = mark / `#dff3e5` | `#3c7a56` / `#94b6a2` / `#3a7553` / `#e8efeb` | green |
| `--unresolved` / `-light` / `-text` / `-soft` | `#958d0f` / `#b7af47` / `#6b6620` / `#efeed9` | `#b4761c` / `#d6b482` / `#905e16` / `#fbf0dc` | amber, amber tint |
| `--closed` / `-light` / `-text` / `-soft` | `#5d408a` / `#ae96da` / = mark / `#efe9fd` | `#8b8a83` / `#d6d2c6` / `#5c5b57` / `#efede6` | light grey, control edge, body grey, track |
| `--ink-rgb`, `--ink-muted-rgb`, `--info-rgb`, `--danger-rgb` | | `31 30 30`, `139 138 131`, `217 119 87`, `178 63 55` | |

Semantic names: `--info` is now `var(--voice-mark)` (it was `var(--ink)`), the new `--info-text` is `var(--voice)` (Tailwind `info-text`), and `--error-soft` is `var(--accent-tint)` (it was paper). The focus outline and `.textlink`'s underline are `var(--info)`, `::selection` is the terracotta tint, and the select chevron is body grey.

The light steps and soft washes that the reference does not name are tints of the family's own mark (blue light 50%, soft 88%; green light 45%, soft 88%), or reference colours where one fits (amber tint, track, control edge).

Class swaps, colour only:

- The current page in the sidebar (`NavLinkItem.tsx`): `bg-ink` to `bg-info`, white words as pictured. Its focus ring went from `ring-info` to `ring-ink`, so the ring keeps 3:1 on the desk (terracotta there would be 2.59; ink is 13.81).
- Words printed in the accent: `text-info` to `text-info-text` in `Combobox.tsx` (the selected chip), `PhoneQueueList.tsx` ("Today"), `PhoneWeekTable.tsx`, `RecordingCard.tsx`, and `hover:text-info-text` in `AshbyMissionControlPage.tsx` and `DashboardPage.tsx`. The combobox chevron and tick stay `text-info`: they are icons, 3.12 on paper, over the 3:1 a graphic needs.

## Derived shades, with their ratios

For text, the exact reference colour is kept wherever it reads 4.5:1. Where it does not, the text takes the smallest deepening of the same hue (multiplied toward black in 1% steps) that reads 4.5:1 on every ground it is printed on. Marks keep the exact reference colour.

| Token | Value | Derived from | Ratios |
|---|---|---|---|
| `--voice` (`--info-text`) | `#9c563f` | terracotta `#d97757`, 28% | paper 5.50, field 4.94, desk 4.57, wash 4.87, accent-tint 4.88, the 12% terracotta selected chip `#faefeb` 4.88 |
| `--moving-text` | `#3265c7` | blue `#3266c9`, 1% | paper 5.49, field 4.94, desk 4.56, moving-soft 4.67 |
| `--ready-text` | `#3a7553` | green `#3c7a56`, 4% | paper 5.46, field 4.90, desk 4.53, ready-soft 4.67, unresolved-soft 4.83, closed-soft 4.66 |
| `--unresolved-text` | `#905e16` | amber `#b4761c`, 20% | paper 5.53, field 4.97, desk 4.59, unresolved-soft 4.90, ready-soft 4.73, closed-soft 4.72 |
| `--closed-text` | `#5c5b57` | body grey (a reference colour) | paper 6.80, field 6.11, desk 5.64, closed-soft 5.80, ready-soft 5.82, unresolved-soft 6.02 |
| `--moving-deep` | `#204181` | blue, 36% | a mark, not text: delta E 15.0 from `--moving` under full colour vision, so the queued and screening steps of the status bar stay apart; paper on it 9.84 |
| `--go-strong` | `#366e4d` | green, 10% | paper on it 6.01 (hover of Resume calling) |

Other text pairs: ink on paper 16.63, desk 13.81; body grey on paper 6.80, desk 5.64; red on paper 5.74, on the accent tint 5.09; white on green 5.11, on red 5.74, on blue 5.41.

## The exception

**White text on the terracotta fill, 3.12:1**, owner decision 2026-12-13, "as pictured". It covers every filled-accent control: the primary button, the current page in the sidebar, a switch that is on, a selected `SegmentedControl` segment, the phone filter bar's pressed chips, the Screening KPI selection and the Roles page drop badge.

It is implemented in `e2e/fixtures/axe.ts` as narrowly as the axe result allows. A `color-contrast` node is dropped only when all of these hold: it has a single target, axe reports its foreground as `#ffffff`, axe reports its background as the colour the page's own `--info-rgb` resolves to, the ratio is at least 3, and the first ancestor with a painted background really is `rgb(217, 119, 87)`. Each dropped node is recorded in the axe record's `exempt` list, and a violation left with no nodes is removed. Anything else on terracotta (grey text, a red word, a smaller ratio) still fails. `logsheet-tokens.test.ts` checks that the fixture still carries the decision comment and reads `--info-rgb`.

Also under 3:1 and accepted, all non-text and pinned by `logsheet-tokens.test.ts` so a new one fails: `--control` on the desk 2.88; the terracotta focus outline on the field 2.80 and on the desk 2.59 (the sidebar's rings are ink for that reason); `--ready-light` on paper 2.22 (a ruler zone, always labelled).

## Distinguishability

`logsheet-tokens.test.ts` ports the dataviz validator's Machado CVD and OKLab maths. With Option B:

- Family pairs under the floors (colour-blind 8, normal 15): ready and unresolved, ready and closed, unresolved and closed. Worst: 7.9 colour-blind, 11.6 normal.
- Candidates status bar, eleven keys, neighbours under the floor: advanced and rejected; abandoned (no answer) and phone failed; and, only when "wrong number" is empty, screening abandoned and opted out. The full bar adds opted out and phone cancelled.
- Near the reserved colours under full colour vision: unresolved and voice-mark 8.9, unresolved and danger 13.6, closed and voice-mark 13.2.
- Colour-blind: ready and danger 5.3, ready and voice 6.9, unresolved and voice 6.2, closed and voice 6.1.

Every one of these keeps its printed word, and the bar keeps its 2px gaps and labelled chips. The palette was not changed to pass the validator: it is the owner's.

### Validator output, verbatim

Run on the four families plus body grey, `#3266c9,#3c7a56,#b4761c,#8b8a83,#5c5b57`:

```
Palette (light, surface #ffffff, categorical): 5 slots
  [PASS] Lightness band         all 5 inside L 0.43–0.78
  [FAIL] Chroma floor           below floor (reads gray): [["#3c7a56",0.087],["#8b8a83",0.01],["#5c5b57",0.006]]
  [WARN] CVD separation         worst all-pairs #5c5b57↔#3c7a56 ΔE 6.1 (deutan) · tritan 4.4
  [FAIL] Normal-vision floor    worst all-pairs #5c5b57↔#3c7a56 ΔE 10.1 (normal) — below 15, hard to tell apart even with full color vision
  [PASS] Contrast vs surface    all 5 >= 3:1
  → FAILED — fix the marked checks  (CVD in the 6–8 floor band is legal ONLY with secondary encoding: direct labels, gaps, or texture)
```

Run on the four families alone, `#3266c9,#3c7a56,#b4761c,#8b8a83` (exit 1):

```
Lightness band PASS
Chroma floor FAIL [["#3c7a56",0.087],["#8b8a83",0.01]]
CVD separation WARN worst #b4761c↔#3c7a56 ΔE 7.9 (protan) · tritan 4.4
Normal-vision floor FAIL #8b8a83↔#b4761c ΔE 11.6
Contrast vs surface PASS
FAILED
```

The grey `closed` family reads as grey by design (there is no violet); the words and gaps are the secondary encoding the validator asks for.

## Hard-coded colours re-mapped

Every hex colour under `app/web/src` outside the four excluded files and the Google logo was checked. Only `src/lib/candidate-report/reportStyles.ts` (the exported candidate report) held palette colours:

- Light: `--bg` `#e9e7e0` to `#eceae2`; `--panel` `#fbfaf6` to `#ffffff`; `--sunken` and `--accent-bg` `#f2f0ea` to `#f3f3ee`; `--ink` and `--accent` `#1b1915` to `#1f1e1e`; `--ink-2`, `--pos`, `--warn`, `--neg` `#48443d` to `#5c5b57`; `--pos-bg`, `--warn-bg`, `--neg-bg` `#f2f0ea` to `#f3f3ee`; `--line` `#cfcbc1` to `#d6d2c6`; `--active` `#e2dfd7` to `#e6e3da`.
- Dark scheme: `--panel` `#1f1d19` to `#1f1e1e`; `--ink` and `--accent` `#f2f0ea` to `#f3f3ee`; `--ink-2` `#c9c5bb` to `#d6d2c6`; `--line` `#48443d` to `#5c5b57`. The other dark grounds (`#171613`, `#2a2823`, `#38352f`) have no Option B counterpart and are kept.
- Print: `#fefefe` to `#ffffff`, `#f1f1f5` to `#f3f3ee`, the panel border `#bbbbc8` to `#8b8a83`.

`PhoneAppointmentButton.tsx` holds only a historical hex in a comment; nothing to re-map. The Google logo's four colours on the sign-in page are Google's and stay.

## The sign-in page

`src/pages/LoginPage.tsx` now offers Google Workspace only, behind the existing `VITE_SSO_PROVIDERS` gate. The email field, the password field, the "Sign in" button and the "or continue with" divider are gone. When Google is not configured for an environment, the page shows one plain notice: "Google sign-in is not configured for this environment." `src/lib/auth.tsx` is unchanged. The MFA pages only send a signed-out visitor to `/login`; none of them links to a password form.

## Known differences from the pictures

- The status bar's screening segment is `--moving-deep` `#204181`, darker than the mock, which used the same blue for queued and screening (delta E 0.4, so the two steps looked identical).
- Text in the accent and the family text shades are the derived shades above, slightly deeper than the pictured marks.
- The sidebar's focus rings are ink, not terracotta.
- The primary button's hover and press deepen to `--info-text` (#9c563f, white on it 5.50:1), so the fill stays terracotta.
- Every focus ring on the desk chrome (sidebar links, Sign out, the menu buttons) is ink: terracotta on the desk is 2.59:1.

## Follow-up 2026-12-13: lines are ink, fills are terracotta

The one adversarial review of part 1 measured the accent used as a LINE: a focus ring or selection outline in terracotta is 2.80 to 2.94:1 on the field and on the accent tints (under the 3:1 a non-text cue needs), and terracotta against the fault red is only 14.8 apart (OKLab x100), so a focused Scorebar cell and an invalid one read alike. A deepened terracotta is worse on the second count (5.8 from the red). The owner left the choice open ("you decide which one is aesthetically appealing"), so:

- Every focus ring and selection outline is ink: the global `:focus-visible` outline, every `ring-info` (now `ring-ink`) and every inset `var(--info)` ring (now `var(--ink)`). Ink is 14.94:1 on the field, 15.33:1 on the 8% accent tint, and 32.8 from the fault red.
- Terracotta stays a FILL: primary buttons, the current-page pill, the Switch, selected segments, the slider track and thumb, and the underline of a text link.
- The dot of a plain (info) notice is ink again, so only a fault notice carries a warm dot.
- Left as pictured: the danger wash (`--error-soft`) stays the terracotta tint. It is nearly the same as the Borderline wash (1.8 apart), but a danger badge or notice always carries a red edge and red words.

## Part 2: candidate pages

**Scope:** the pages a candidate sees: the audio screening join page, the R1 notice, device check and interview room, the screening-ended page (all inside `.candidate-experience`), and the two booking pages `/book` and `/book/manage` (`.r1-lexy`). Colours only: no wording, layout, spacing, type or behaviour changed. `/status`, `/appeal` and `/privacy-notice` are built from the staff design components and moved with part 1. Out of scope and untouched: the Meet tile glow (`r1-meet-glow.css`, `components/r1-meet-glow/*`).

### The join page and the R1 interview room

`src/styles/candidate-palette.css` gains three names on `.candidate-scope`, each equal to what it replaced on the staff surfaces (so the staff Candidates and Candidate Detail pages do not change): `--c-accent-text` (ink), `--c-accent-hover` (ink-2) and `--c-ring` (`--c-accent`). A new block, `.candidate-scope.candidate-experience`, re-points the accent for the candidate-facing chrome only:

| Name | Staff surfaces | Candidate-facing pages |
|---|---|---|
| `--c-accent` | `var(--ink)` | `var(--info)`, terracotta `#d97757` |
| `--c-accent-text` | `var(--ink)` | `var(--info-text)`, `#9c563f` |
| `--c-accent-hover` | `var(--ink-2)` | `var(--info-text)`, `#9c563f` |
| `--c-accent-light` | `var(--field)` | `var(--accent-tint)`, `#fbefe9` |
| `--c-ring` | `var(--c-accent)` | `var(--ink)` |

What moved: the primary button (`.candidate-primary-cta`, and the frozen `ui.tsx` primary button through the compatibility block), "I'm ready", the captions' jump button and a pressed control are terracotta with white words; the primary button and "I'm ready" deepen to the deep shade on hover. The eyebrow, the speaker label in the captions, the back link, the consent details summary, the withdraw link and the ended card's link print in the text shade. The role-play phase card has a terracotta edge on the tint, the role-play clock sits on the tint, the notice's bullets and the active device-check row are terracotta marks, and the consent checkboxes use the terracotta as their accent colour. Focus rings stay ink, as every outline these pages draw themselves (terracotta on the desk would be 2.59:1).

### The booking pages

The dark "Same Lexy" look became light, with the layout, Figtree, every word and the orb's shape, size, position and motion as approved. Every colour in `r1-book-lexy.css` is now a token of `index.css` or a tint of one (`rgb(var(--info-rgb) / a)`); the file holds no hex of its own (the checkbox tick's data URI is white, `%23ffffff`).

| Part | Now |
|---|---|
| Lexy's panel | desk `#eceae2`, its edge control edge `#d6d2c6` |
| The page (the sheet) | paper `#ffffff`; html and body under a short page too |
| Fields, chips, the notice box, consent rows | canvas `#f3f3ee`, borders light grey `#8b8a83` (3.46 on paper, 3.11 on the field) |
| Words | ink; hints and labels body grey |
| The accent | terracotta: the primary button, the chosen time, the ticked box, the chosen application's radio, the chosen day's edge and underline; white words on its fill. Focus rings are ink |
| Words in the accent | `#9c563f`: the eyebrow, links, the valid-field tick |
| Chosen day, the booked time card, the manage notice | terracotta tint `#fbefe9` |
| Problems | red `#b23f37` for the field errors, the error summary's border and links, the "!" badge (white on it); the summary's wash is the terracotta tint; the "time taken" notice is ink on the tint with a red border |

**The orb.** It is the Rive file "AI Glow" (shared with the Meet tile), and the file's own colours (cyan, blue, pink) cannot be changed from code: the low-level runtime only draws what the file carries. So the Rive canvas is drawn through an SVG gradient map rendered by `R1BookOrb` (`#r1-lexy-orb-tone`): the canvas's light is read as grey and mapped onto a ramp of palette tokens, `--voice` `#9c563f` (darkest), `--voice-mark` `#d97757` (held for the middle third), `--accent-tint` `#fbefe9` (lightest). While a problem shows, the grey ramp (`#r1-lexy-orb-grey`: `--ink-2`, `--control`, `--rule`) replaces the old `grayscale(1) brightness(0.6)`. The shell of points the engine draws reads its colours from the page's tokens at start (`--voice-mark` points and haze, `--voice` hot tips, `--control` and `--ink-2` greys); the plain CSS core is `--accent-tint` to terracotta to a terracotta haze, grey `--rule` to `--control` on a problem. No ink panel was needed behind it: on the desk it reads as a terracotta orb with its light rim. Other filters were tried on the real orb and rejected: a hue rotation left green and pink in it, and a sepia chain went yellow.

### Ratios (computed, WCAG 2.1)

Text, 4.5:1:

| Pair | Ratio |
|---|---|
| ink on paper / desk / canvas / tint | 16.63 / 13.81 / 14.94 / 14.75 |
| body grey on paper / desk / canvas / tint | 6.80 / 5.64 / 6.11 / 6.03 |
| `#9c563f` on paper / desk / canvas / tint | 5.50 / 4.57 / 4.94 / 4.88 |
| red on paper / canvas / tint | 5.74 / 5.16 / 5.09 |
| white on `#9c563f` (hovered primary) | 5.50 |
| white on red (the "!" badge) | 5.74 |
| body grey on control edge (a disabled candidate button, unchanged) | 4.50 |

The exception, owner's decision: white on terracotta 3.12, on every filled-accent control above (the axe fixture's rule from part 1 covers them: white on the page's `--info-rgb`).

Non-text, 3:1: terracotta against paper 3.12 (the fills, the chosen day's edge, the phase card's edge, bullets, all drawn on paper); light grey field borders 3.46 on paper and 3.11 on the canvas; ink focus rings 13.81 on the desk and 16.63 on paper; the unticked box's body-grey edge 6.11 on the canvas; the valid tick `#9c563f` 4.94 on the canvas.

Under 3:1 and so never the only cue: terracotta on the canvas 2.80, on the tint 2.77, on the desk 2.59. Two marks do sit on the tint, the ticked consent box and the chosen application's radio (2.77 at their edge); the white tick or dot inside them (3.12) and the row's own border against paper (3.12) carry the state. That is why the error summary's links ring in ink (they sit on the tint), and why the join and interview pages keep ink rings.

### Known differences

- The classic Meet tile (`R1MeetTile`, the `R1_MEET_TILE=classic` fallback) shares the R1 classes, so its eyebrow and role-play phase follow the candidate pages. The glow tile, which is the default, is unchanged.
- No new hex value was introduced. The gradient-map tables in `src/lib/r1/r1-book-orb.ts` restate the six ramp tokens as channel fractions (an SVG filter cannot read a CSS variable); `R1BookOrb.test.tsx` checks each against `index.css`.
