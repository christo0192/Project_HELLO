# HIKU design system: Logsheet

**Status:** adopted 2026-11-05 for the whole web app (`app/web`), recruiter and candidate-facing. See the decision records: [logsheet-decision-2026-11-05.md](logsheet-decision-2026-11-05.md), and for what colour means, [logsheet-colour-decision-2026-11-06.md](logsheet-colour-decision-2026-11-06.md). The colours are theme Option B since 2026-12-13 ("terracotta leads"): [theme-option-b-decision-2026-12-13.md](theme-option-b-decision-2026-12-13.md). Only the colours changed.
**Replaces:** the frosted-glass system of 2026-09-05. The file keeps its old name, and `GlassPanel` and the `.glass*` classes keep theirs, so that every page re-skinned without a per-page edit. There is no glass.
**Gate:** `node scripts/validate-hr-design-system.mjs` in CI, and `app/web/src/__tests__/logsheet-tokens.test.ts`.

## 1. Intent

HIKU phones candidates for the Interview Kickstart talent team, interviews them in a named AI voice, records and transcribes the call, and scores it on the role's rubric. Recruiters see the evidence, and a person makes the decision in Ashby.

- **Character:** attentive, exact, answerable. It shows who spoke and for how long. It gives timecodes and counts, never a mood. It shows its working, marks what it could not score, and hands the decision to a person.
- **World:** a taped interview and its log sheet. One sheet of paper lies on a desk, typed in carbon ink. The lines are ruled. A highlighter marks the quote you would play to a colleague. It is not a courtroom, a KPI wall, a chat app or a magazine.
- **Material:** opaque and flat. No blur, no gradient, no glow, no fixed ground. Hierarchy comes from printed rules, weight and ink. Colour says what state a thing is in, and nothing else.
- **Motion:** none on arrival. Nothing enters, reveals or counts up.

## 2. Tokens (`src/index.css`)

The palette is the whole palette. Every semantic name points at one of these, so a hue changes in one place.

| Token | Value | Use |
|---|---|---|
| `--desk` | `#eceae2` | frame and sidebar: the desk the sheet lies on |
| `--paper` | `#ffffff` | the sheet: every working surface, opaque |
| `--field` | `#f3f3ee` | a shaded printed field (the reference canvas) |
| `--rule` | `#e6e3da` | printed row rules (decorative) |
| `--rule-2` | `#d6d2c6` | sheet edge, box edges |
| `--control` | `#8b8a83` | control borders: 3.46 on paper, 3.11 on field, 2.88 on desk |
| `--ink` | `#1f1e1e` | ink: names, words, figures, pressed and selected fills, focus on the desk |
| `--ink-2` | `#5c5b57` | body text |
| `--ink-3` | `#5c5b57` | labels, meta, turn numbers (the reference has one body grey) |
| `--voice` | `#9c563f` | terracotta as text: the candidate's voice, and accent words (`text-info-text`) |
| `--voice-mark` | `#d97757` | terracotta as a mark and a fill: strip segments, swatches, the primary button, the current page |
| `--wash` | `#fbf0dc` | highlighter swipe: words cited as evidence |
| `--accent-tint` | `#fbefe9` | the terracotta tint: a fault's wash, the text selection |
| `--ai` | `#8b8a83` | the interviewer's segments on the call strip |
| `--danger` | `#b23f37` | faults on our side, and Halt all calling (filled) |
| `--plate` | `#ffffff` | the white plate behind the IK logo on candidate pages |
| `--go` / `--go-strong` | `#3c7a56` / `#366e4d` | the "Resume calling" button and nothing else (owner request, 2026-09-29) |

**The terracotta pair** is the only place the accent is declared. Since theme Option B (2026-12-13) it is both the candidate's voice and the action colour: `--info` points at `--voice-mark`, so the primary button, a switch that is on, a selected segment, the current page in the sidebar and the focus outline are terracotta. It is never a verdict or a warning.

### The four status families

Each colour means one thing on every screen (owner's request, 2026-11-06). Colour is never the only signal: the printed word stays, and shapes and dashes stay. Plain totals stay ink: if everything is coloured, nothing is. A count with nobody in it stays ink too, whatever its family, because a bucket with nothing in it says nothing.

| Family | Means | Mark | Light step | Text | Soft wash |
|---|---|---|---|---|---|
| `moving` | Underway, the process has it | `--moving` `#3266c9` | `--moving-light` `#99b3e4` | `--moving-text` `#3265c7`; the deep mark is its own `--moving-deep` `#204181` | `--moving-soft` `#e6edf9` |
| `ready` | A good or ready result | `--ready` `#3c7a56` | `--ready-light` `#94b6a2` | `--ready-text` `#3a7553` | `--ready-soft` `#e8efeb` |
| `unresolved` | Unfinished, or needs a second look | `--unresolved` `#b4761c` | `--unresolved-light` `#d6b482` | `--unresolved-text` `#905e16` | `--unresolved-soft` `#fbf0dc` |
| `closed` | Ended, no judgement implied | `--closed` `#8b8a83` | `--closed-light` `#d6d2c6` | `--closed-text` `#5c5b57` | `--closed-soft` `#efede6` |

**No text on `--unresolved` or `--closed`:** paper on them is 3.78 and 3.46. Paper may sit on `--moving`, `--moving-text`, `--moving-deep`, `--ready` and `--ready-text`. Each text shade is the smallest deepening of its mark that reads 4.5:1 on paper, field, desk and every wash it is printed on; the decision record lists them.

`components/design/tones.ts` holds the shared helpers: `figureToneClass` for a figure's text shade, `countTone` for a counted figure, which keeps a zero in ink, `markVar` for a segment's step, `toneMark` for the swatch beside a word that has a badge tone, and `verdictFamily`, `ratingFamily`, `rulerLabelClass`, `FAMILY_CLASSES` and `evidenceNumberClass` for a verdict and a rating. `components/talent/status.ts` holds the status table (`candidateStatusMark`, `candidateStatusTone`) and the Ashby workflow's tones. A state keeps its family on every screen, and `state-word-family.test.ts` fails if a printed word takes a second one.

### Semantic names

The old names stay, mapped, so pages re-skin:

| Name | Maps to |
|---|---|
| `--surface` / `--surface-secondary` / `--surface-tertiary` | `--paper` / `--field` / `--desk` |
| `--ink-secondary` / `--ink-tertiary` / `--ink-muted` | `--ink-2` / `--ink-3` / `--control` |
| `--line` / `--line-strong` | `--rule` / `--rule-2` |
| `--info` / `--info-text` / `--info-soft` | `--voice-mark` / `--voice` / `--field` |
| `--success` / `--success-text` / `--success-soft` | `--ready` / `--ready-text` / `--ready-soft` |
| `--warning` / `--warning-text` / `--warning-soft` | `--unresolved` / `--unresolved-text` / `--unresolved-soft` |
| `--error`, `--error-text` / `--error-soft` | `--danger` / `--accent-tint` |
| `--glass-ring` / `--glass-ring-strong` | `--rule` / `--rule-2` |

`--info` is the terracotta accent: the primary fill, a switch that is on, the current page and the focus outline. Words in the accent take `text-info-text` (`--voice`), because terracotta itself is 3.12 on paper; an icon may stay `text-info`. Pressed segments, tabs and other selections stay ink. `info` means the `moving` family only in the tone maps of `StatusBadge`, `BarList` and `MetricStrip`. A notice's `info` is a plain note, not "underway", and stays on the field. Tailwind's colour map names the fault colour `error`, so write `text-error-text` or `bg-error`: `text-danger` compiles to nothing, and the design gate refuses it.

The `--c-*` names in `src/styles/candidate-palette.css` hold no colour of their own. They reach the candidate-facing pages and a scorecard's chips (a skill, a gap, a signal level), which are neither a verdict nor a rating, so they stay on ink and read no family. `/appeal` and `/status`, the two public pages that use the status names, hold them on ink with `.keep-ink`. The stock `emerald` and `amber` scales stay on ink too: colour that means something is written with a family.

### What each mark means

| Mark | Means | And nothing else |
|---|---|---|
| Terracotta (`--voice`, `--voice-mark`) | The candidate's voice: strip segments, the speaker label; and, since 2026-12-13, the action colour: the primary button, the current page, focus | Never verdicts, warnings or a pipeline stage |
| Blue (`moving`) | Underway, the process has it | |
| Green (`ready`) | A good or ready result | Not the "Resume calling" fill, which is `--go` |
| Amber (`unresolved`) | Unfinished, or needs a second look | Not a fault known to be ours. It also covers a cycle that can end either way: `screening_abandoned` stays amber even on the reason that says the call was cut off on our side, and its words say which |
| Grey (`closed`) | Ended, no judgement implied | There is no violet in Option B, so Reject and ended are grey |
| Highlighter wash (`--wash`) | Words cited as evidence | Never the only marker |
| Dashed pencil outline | Not firm: Provisional, Insufficient evidence, a week still filling in | |
| 1px diagonal hatch | The consent gate | |
| Small ink flag | A reviewer's note on the call strip | Human words, never labelled AI |
| Red (`--danger`) | Faults on our side, plus Halt all calling (filled) | |
| Terracotta fill | The one primary action on a screen, a switch that is on, the current page | White text on it is 3.12:1, the owner's one exception (2026-12-13) |
| Ink fill | Pressed or selected states | |

**A verdict and a rating take a family.** The owner's decision of 2026-11-06, in [logsheet-colour-decision-2026-11-06.md](logsheet-colour-decision-2026-11-06.md).

- **Verdict:** Select (`advance`) `ready`, Borderline (`hold`) `unresolved`, Reject (`reject`) `closed`. No recommendation has no hue. A Reject is never crimson, because it is not a fault. This is `VerdictMark` everywhere it is printed, the figure beside it, and every aggregate.
- **Rating, by position on the metric's own scale** (`ratingFamily`): at or above 0.75 `ready`, at or above 0.5 `unresolved`, below 0.5 `closed`. On the 4-point scale: 4 and 3, then 2, then 1 and 0. On the 5-point scale: 5 and 4, then 3, then 2, 1 and 0. Insufficient evidence is no rating, and `unresolved`.
- **The block on Review:** the family's soft wash and a full 1px edge in its mark, solid when firm and dashed while Provisional. No side stripes. "Not scored" has no hue.
- **The ruler (`RulerZones`):** three painted zones, Reject then Borderline then Select, each behind a 2px gap with the wash showing through. The stored verdict's zone takes its family's mark and the other two their light step, so the ruler never says more than the word above it. That is the zone the score falls in, unless a rule capped the verdict (R1's integrity floor), and a score on a cut-off is the verdict that cut-off starts. Each label is in its family, the current one semibold. The score mark stays ink at the raw score, to read across any zone. With no verdict, the zones are `--rule-2` and the labels `--ink-3`.
- **No hue where colour would say more than the words:** a scorecard held for thin evidence (verdict, figure, ruler, ratings and evidence numbers, wherever the hold notice is printed), R1 ratings under "no usable result" on every page that opens that row (`isResultDisowned`), a legacy score that is missing and prints as 0, and the hold notice's own heading. A pending rejection on the R1 review header is neutral too: it only follows from the verdict, which carries the family. The Candidates row is a known gap: its API select carries no `evidence_grade`.
- **Evidence numbers on Review:** the family of the rating of the metric they cite, by `evidenceNumberClass`: paper with the family's mark as its edge and its text shade as the digit, or its text shade filled with paper text when pressed. A tag has no word, and the text shades of Select and Borderline collapse for a colour-blind reader, so the mark carries the family. A metric with no score stays ink. The strip's stem and a pressed seek chip stay ink, because ink is selection.
- **What needs a second look:** "Provisional", on Review, on the R1 stamp and as the notice under a verdict on the Session scorecard and the R1 review, in the header's rating summary, the alert icon and the leading words of "Check before deciding" are `unresolved`, and never crimson.
- **The verdict stays a word and a circle.** The owner parked the verdict stamps on 2026-11-06, so no image replaces `VerdictMark` anywhere. The "Provisional" stamp above is the existing text on the verdict box.

A skill, a gap, a signal level, a resume conflict or the legacy card's red flag chip is neither a verdict nor a rating, and stays ink, with the group label and the word carrying the meaning. `StatusBadge`'s `ink` and `ink-2` tones print these, and darker ink is the only weight they get. A `Meter` colours by the band it prints, so it cannot disagree with its own word, and Impact stays ink because a high one is not a good one. The Session and Screening card's bars read the same band map, so one number keeps one colour on both legacy cards. The legacy card's Overall score bar takes the verdict's family instead, because its bands are not the verdict's cuts and it sits right under the verdict. Metric names and weights stay ink. Candidate-facing pages and the exported report print what they always printed.

### Contrast

Computed from the tokens by `logsheet-tokens.test.ts` and the CI gate.

| Foreground | Background | Ratio | Needs | Used for |
|---|---|---|---|---|
| ink | paper / field / desk / wash | 16.63 / 14.94 / 13.81 / 14.73 | 4.5 | names, figures, sidebar text, highlighted quotes |
| ink-2 (= ink-3) | paper / field / desk / wash | 6.80 / 6.11 / 5.64 / 6.02 | 4.5 | body text, labels, meta, nav labels |
| voice | paper / field / desk / wash / accent-tint | 5.50 / 4.94 / 4.57 / 4.87 / 4.88 | 4.5 | the candidate's speaker label, accent words |
| paper | voice-mark | 3.12 | 4.5 | the primary button and the current page: **the owner's exception**, see below |
| paper | ink | 16.63 | 4.5 | a pressed or selected fill |
| danger, paper | paper, danger | 5.74 | 4.5 | fault text, Halt all calling |
| danger | accent-tint | 5.09 | 4.5 | a fault's words on its wash |
| paper | go / go-strong | 5.11 / 6.01 | 4.5 | Resume calling, resting and hovered |
| control | paper / field | 3.46 / 3.11 | 3 | control borders |
| voice-mark | paper | 3.12 | 3 | candidate segments, swatches, focus outline |
| ai | paper | 3.46 | 3 | interviewer segments |
| moving-text | paper / field / desk / moving-soft | 5.49 / 4.94 / 4.56 / 4.67 | 4.5 | a figure or a badge, underway |
| ready-text | paper / field / desk / ready-soft | 5.46 / 4.90 / 4.53 / 4.67 | 4.5 | a figure or a badge, good or ready |
| unresolved-text | paper / field / desk / unresolved-soft | 5.53 / 4.97 / 4.59 / 4.90 | 4.5 | a figure or a badge, needs a second look |
| closed-text | paper / field / desk / closed-soft | 6.80 / 6.11 / 5.64 / 5.80 | 4.5 | a figure or a badge, ended |
| paper | moving / moving-deep / ready / ready-text | 5.41 / 9.84 / 5.11 / 5.46 | 4.5 | paper text on a family's fill |
| unresolved, closed | paper | 3.78 / 3.46 | 3 | marks, never under text |
| ink-2 | ready-soft / unresolved-soft / closed-soft | 5.82 / 6.02 / 5.80 | 4.5 | body text on a verdict's wash |
| ready-text | unresolved-soft / closed-soft | 4.83 / 4.66 | 4.5 | the ruler's Select label on another verdict's wash |
| unresolved-text | ready-soft / closed-soft | 4.73 / 4.72 | 4.5 | the ruler's Borderline label on another verdict's wash |
| closed-text | ready-soft / unresolved-soft | 5.82 / 6.02 | 4.5 | the ruler's Reject label on another verdict's wash |
| paper | unresolved-text | 5.53 | 4.5 | a pressed evidence number |

**Under the floor, and accepted (2026-12-13):** paper on the terracotta fill is 3.12, the owner's decision ("White text, as pictured"); `e2e/fixtures/axe.ts` exempts exactly that pair and nothing else. `--control` on the desk is 2.88, the terracotta focus outline on the field 2.80 and on the desk 2.59 (the sidebar's rings stay ink for that reason), and `--ready-light` on paper 2.22. `logsheet-tokens.test.ts` pins each of these, so a new one fails.

Below 3:1 on purpose: voice-mark against ai (told apart by height and speaker labels), wash on paper (every quote is also numbered, ticked and repeated as a button), the two rules on paper or desk (decorative; no state depends on them), the family light steps other than `--ready-light` (every segment in one has a printed, labelled chip with its count), and the amber mark as a dot on its own wash (3.35) or on the desk (3.14), where the printed word beside it carries the status. On a verdict's wash, all three light steps and `--unresolved` itself sit under 3:1: each ruler zone has its printed label under it, and the circle has its word. Option B's families are closer than the old ones: ready, unresolved and closed are under the validator's floors pair by pair (worst 7.9 colour-blind, 11.6 normal), and the 2px gaps, the labels and the words relieve them. [theme-option-b-decision-2026-12-13.md](theme-option-b-decision-2026-12-13.md) lists every pair and the validator's own output.

`logsheet-tokens.test.ts` ports the dataviz validator's Machado CVD and OKLab calculation, so these fail CI if a token moves: the pairs of the four families and how far under the floor each one is, the distance from `--voice-mark` and `--danger`, the neighbours of the Candidates status bar, and each ramp.

That validation has limits, and the test names each exception so a new one fails. Colour-blind readers tell these apart least well by colour: green and red (`#3c7a56`, `#b23f37`, delta E 5.3), so Completed and Failed are close on Mission Control's Session status mix, and amber, grey and the terracotta voice (6.2 and 6.1). The status bar draws no segment for an empty bucket, so any two statuses can touch, including pairs under a floor. [The decision record](logsheet-colour-decision-2026-11-06.md) lists them all. A word carries the status in every case, plus a crimson edge on a fault's badge and a 2px gap and a labelled chip on the bar.

Status is never carried by colour alone: every status has a word, and a fault has a word and an edge.

## 3. Typography

### Typeface: IBM Plex Sans + IBM Plex Mono

Self-hosted from `@fontsource-variable/ibm-plex-sans` and `@fontsource/ibm-plex-mono` (SIL OFL 1.1), imported once in `src/main.tsx`. The Sans is the width-axis build (`wdth.css`: weight 100-700, width 75-100). The CSP is `font-src 'self'`, so no CDN: Vite emits each subset as a hashed same-origin woff2, and a browser downloads only the subsets a page renders.

- **Form labels** are 12px at `font-stretch: 87.5%` (`.form-label`), like the condensed labels printed on a form. `Field`, `Th` and the `MetricStrip` labels use it.
- **Plex Mono** is for timecodes, turn numbers and evidence numbers only: positions in a recording. Durations, scores and ids stay in Plex Sans. `SeekableTranscript`, both call strips (`CallStrip` on the R1 review page, `ReviewCallStrip` on the phone Review tab), the phone tape, the Review scorecard and the R1 review page print it today, and the design gate holds that list.

### Figures

`body` sets `font-variant-numeric: tabular-nums`, so every figure in a column lines up. Nothing sets `font-feature-settings`.

### Scale

12 / 13 / 14 / 16 / 20 / 24 / 30, in a fixed `rem` scale. Weights 400, 500 and 600 only. No negative tracking below 24px. Nothing below 12px. No arbitrary `text-[…]` sizes.

| Step | Tailwind | Size / line, weight | Use |
|---|---|---|---|
| Figure | `text-stat` | 30/36, 600 | the one answer figure on a screen |
| Title | `text-title` | 24/32, 600 | page `h1` (`PageHeader`) |
| Large figure | `text-2xl` | 24/32 | a figure in a strip |
| Figure | `text-xl` | 20/28 | a compact figure |
| Section | `text-section` | 16/24, 600 | `h2`/`h3`, at both levels (level is outline, not size) |
| Body | `text-sm` | 14/20, 400 | table cells, notices, prose |
| Label | `text-label` | 13/20 | labels (+ `font-medium`), descriptions |
| Meta | `text-meta` | 12/16 | badges, tags, captions |

### Labels are sentence case

No label is uppercase, on any surface, including the exported report. The only uppercase is an acronym as the source writes it (IST, SLO), and the HIKU wordmark.

## 4. Surfaces

- **The sheet:** one opaque page on the desk, inset 8px from the window, with a 1px `--rule-2` edge, radius 8, no shadow (`.sheet`).
- **Sections:** `GlassPanel level="ruled"` (`.sheet-section`) is a section of the sheet: no box, one 1px `--rule-2` rule across the top. This is the default for a block on a page. A page reads as one sheet ruled into sections, as on a form.
- **Panels:** `GlassPanel` and `.glass` are printed boxes on the sheet: paper, a 1px `--rule-2` edge, radius 4. A block earns a box only when it is a separate task. `level="sunken"` is a shaded `--field` with no edge. Boxes never nest.
- **Shadows** exist on floating layers only: dialogs, drawers, menus, the combobox list, chart tooltips, the skip link and the captions' jump button (`--shadow-pop`, `.glass-modal`). A zero-blur ring or inset line is a printed edge, not a shadow.
- **Radii:** sheet 8, boxes and controls 4, chips 3, evidence boxes and highlights 2. Dots and toggles stay round. No arbitrary `rounded-[…]`.
- **Edges are real borders**, not inset shadows, because Windows contrast themes keep borders and drop shadows. The one exception is the rule under a tab row: the row scrolls sideways, so a tab overlapping a border by 1px would reserve a vertical scrollbar. That rule is an inset line, and the forced-colours block gives the row a border.
- **Spacing:** 4px base; sheet padding 24; control height 36, or 28 for small controls. A coarse pointer takes 44 (`[@media(pointer:coarse)]:min-h-11`).

## 5. Shell

- A 232px sidebar on the desk, sticky on desktop: the HIKU logo (the owner's pick of 2026-12-17, drawn inline by `Brand`; a scope line under it below 1024px), the grouped nav, and the signed-in user with sign-out at the foot.
- The active nav item is a paper tab with a 3:1 `--control` edge, shown statically.
- A skip link to `#main-content`. A 2px terracotta focus outline on every control (the sidebar's rings stay ink, because terracotta is 2.59 on the desk); a ring on a filled control takes a paper offset or goes inset, and a scroller leaves it room. A forced-colours rule in `index.css` for every state drawn with a fill or a shadow.
- Under forced colours a selection, including the transcript turn being played, is `Highlight` with `HighlightText` on everything inside it. The option the arrow keys are on is a `Highlight` outline, a filled button keeps an edge through its transparent border, and a data fill (`.data-fill`: bars, meters, legend swatches) is `CanvasText`.
- A canvas keeps its author colours in every theme, so a chart and its legend key stay on paper (`.chart-paper`, `[data-series-key]`) and the HIKU logo's letters take the theme's text colour. Without that, a dark contrast theme puts carbon ink on black.
- The page is keyed on the path, so a read still in flight cannot land on the next record.
- A calling halt is in the shell for admins and interviewers, the two roles `GET /api/phone/health` answers: "Calling halted — operator pause", in red below the nav, or under the top bar on a narrow screen. A viewer's shell asks nothing, so there is no 403 on their routes. The rest of the calling state (window, on a call, queued) still needs a read that is safe for every role.

## 6. Primitives (`src/components/design`)

`GlassPanel` (`raised | strong | sunken | ruled`) · `SectionHeader` · `Button` (`primary | secondary | ghost | danger | danger-quiet | go`, `sm | md | lg`) · `Switch` · `TextField` · `SelectField` · `Combobox` · `Field` · `SegmentedControl` · `Pagination` + `usePagination` · `ScrollArea` · `InlineNotice` · `EmptyPanel` · `ErrorPanel` · `Dialog` / `SlideOver` (on `useModal`) · `MetricStrip`, `ChartCard` (`ruled`), `Table` (`flush`), `StatusBadge`, `PageHeader`, and `VerdictMark` in `src/components/session`.

- **`Combobox`:** every picker on a recruiter or admin screen, because a native select opens the operating system's list. Opens INLINE; APG "combobox with listbox popup" keyboard contract; Escape closes the list, not the modal around it; option values are never rendered. `searchable={false}` drops the search box for a short fixed list. `floating` is for a page toolbar only, so opening it moves nothing below; `floating="up"` at the foot of a page. Never float one inside a `Dialog`, a `SlideOver` or a `Table`, which clip it. `no-native-select.test.ts` fails on a new `<select>`. `SelectField` stays for the pages a candidate opens on their own device.
- **`VerdictMark`:** every AI verdict on one candidate: a circle beside the word, full for Select, half for Borderline, empty for Reject, with the score after it, all in the verdict's family, or in ink (`plain`) on a held scorecard. The word is the name; the circle is decoration. An svg keeps an author colour under forced colours, so `index.css` hands the circle its word's forced colour.
- **`HeaderRatings`:** the scorecard at a glance in the candidate page header, on the Phone screening tab. Provisional first when the verdict box says it, then one button per metric in rubric order: its name in ink, the rubric row's own `Pips` in the rating's family, and the figure. The rating word is in `title` and the accessible name. A metric with no score has a dashed `unresolved` mark and a dash. Pressing one opens that row and moves focus to it, and plays nothing. `TranscriptionSyncWorkspace` portals it into a place `CandidateHeader` offers, from the card its panel is showing, so it hides wherever the panel hides scores and never shows another call's figures. The header measures the room beside the name: 500 px or more takes the name row, three columns by two rows at no extra height, and less takes a line of its own, reserved blank before the scorecard arrives. That line adds 20 px, or 44 px on two rows, which a provisional card takes below 1350 wide. What it adds comes out of the panes' floor, so the page still does not scroll. An R1 result line stands among the facts beside the name, and its room is kept from the first paint for anyone with an R1 session, so the rounds answering moves nothing. Below `sm` it stacks. Each item is at least 24 px tall, and 44 px on a coarse pointer. Legal has not seen it. See [logsheet-colour-decision-2026-11-06.md](logsheet-colour-decision-2026-11-06.md).
- **`StatusBadge`:** the family's soft wash, its text shade and a dot in its mark, plus the word. Tones `info` (`moving`), `success` (`ready`), `warning` (`unresolved`), `closed`, `danger` and `neutral`. A chip with no status of its own (intake, resume) stays `neutral`.
- **`MetricStrip`:** `figureTone` prints a figure in its family's text shade, `tone` adds the dot before its label, and `attention` outranks both. A plain total has neither. A "—" that could not be read stays ink, and a counted figure passes `countTone`, so a zero does too. A figure with `href` is a link; one with `onActivate` is a button that opens something on the same page (Business impact's list), handed itself so focus can come back to it.
- **`SlideOver`:** `size="wide"` is for a table of several columns (Business impact's list); the default is the reading width.
- **`Table`:** `focusWhenScrolling` makes the scroll box a named, focusable region while the table is wider than it, so a keyboard can scroll a table with no control in it (axe `scrollable-region-focusable`); while it fits, it adds no tab stop.
- **`danger-quiet`:** a destructive action that is not the point of its surface ("Archive" beside "Edit"). The filled `danger` is for the confirmation step itself.

Rules:
1. Never nest a box in a box. Inside a `GlassPanel`, use `.glass-sunken` wells or plain rows.
2. Section titles are `h2`/`h3` at 16/24, 600 (`text-section`); descriptions are one sentence, 13/20 (`text-label`), tertiary ink.
3. Labels are sentence case. The only uppercase is a user's own acronym.
4. Small text never uses a mark colour: `--control`, `--voice-mark`, `--ai`, `--moving` and `--unresolved` are below 4.5:1. A family's words and figures use its text shade.
5. Controls are at least 36px tall (28 for small, 44 on touch surfaces), radius 4, with a `--control` border that clears 3:1.
6. Tables: sticky header inside the box, 44px rows, no zebra, no header band, hover tint, paginated at 10 by default.
7. Any list longer than about 8 items lives in a `ScrollArea` or is paginated.
8. Candidate-scoped files (see `candidate-scope-palette.test.ts`) may not write raw colours; use the primitives and the `--c-*` names.
9. **A strip, not a card wall.** Related figures share ONE box and are separated by rules inside it, never a grid of identical cards. A block earns its own box only when it is a separate task.
10. **Danger stays quiet until the confirmation.** One `primary` per surface; everything else `secondary` or `ghost`. A destructive action on a row or beside other actions is `danger-quiet`; the filled `danger` appears only on the confirmation step itself, and on Halt all calling.
11. **Loading, failed and empty are three different states.** A block shows its empty copy only after its read succeeded. While loading it shows its frame at its final size. When its read fails it names what is missing, says what to do and offers a Retry (`RetryButton`, which keeps focus in the panel) that re-runs that read alone; a failed figure is a dash and never a 0. It never prints a raw API code: words come from `lib/api-error-copy.ts`, and `ErrorPanel` replaces any machine text it is handed. A failure stays in the panels that needed that read. Only an identity failure (`/api/me`) may take the whole page. A failed write is not a failed read: it says what did not happen, and has no Retry that reloads a list.
12. **An action written as words is underlined at rest** (`.textlink`: an accent underline, offset 3px, darkening on hover). The words stay ink, so the underline, not the hue of the text, says "link". A name in a list keeps the hover underline: its place in the row says what it is.
13. **A control on paper needs an edge.** With no fill to separate it from its cell, a calendar chip takes a `--control` edge and a hover fill; a withdrawn one has neither at rest, so the calls that will happen lead.

## 7. What each screen is for

Each screen answers one question and leads with one element.

| Screen | The question | It leads with |
|---|---|---|
| Dashboard | Who needs me today? | The review queue |
| Candidates | Where is this person, and who is next? | The list, with its filters above it |
| Review | Should this person move on, and why? | The call, drawn to scale, beside the scorecard |
| Session detail | What happened on this call? | The scorecard, with the call's record beside it |
| Agents | What does each agent ask, and how is it scored? | The list of agents |
| Phone calendar | What is next, and what did we miss? | The week |
| Business impact | What happened to the applications Christy screened, once a person took over in Ashby? | The pipeline: a strip of the headline counts over the step table |
| Ashby Live Jobs | Which jobs are live, and what is stuck? | The job mappings |
| Mission Control | Is anything off, and can I stop it? | Halt all calling, and the figures |

Halt all calling lives in Mission Control and nowhere else. It is filled there, and no recruiter screen carries it.

## 8. Words

**Voice.** Copy says what the reader can do or must know. It never names an API, an HTTP code, a table, a PII class or a guard. A failure names the block, in the form "The audit log couldn't load", and says what to do.

**Glossary.**

| Say | Not | Meaning |
|---|---|---|
| Select, Borderline, Reject | Advance, Hold | The AI recommendation. The stored values stay `advance`, `hold`, `reject` |
| AI recommendation | Decision, verdict | What the AI suggests. A person decides in Ashby |
| Review | Review & decide | The action on a screened candidate. HIKU records no decision |
| Christy (AI) | Bot, a bare first name | The AI interviewer on the record. Consent text keeps its own wording |
| Agent | Role, where the agent is meant | What screens candidates for one job |
| Phone rang | Phone reached | A call that rang, whether or not anyone answered |
| Finished | Terminal | A session or cycle that can't change |
| Calling limit | Fleet limit | How many calls can run at once |
| Open calling window, free line | Call gates, admission gates | What a call waits for |
| Viewer, Interviewer, Admin | viewer, interviewer, admin | The access roles |

Status labels keep the stored words: that is the owner's decision, and they are not merged into headline states. Consent, recording, opt-out, appeal and jurisdiction wording changes only with Legal.

## 9. Charts (`src/components/charts/theme.ts`)

Every chart colour comes from the tokens, in one place: `chartPalette()` reads the computed custom properties. The categorical cycle is `moving`, `ready`, `unresolved`, `closed`, then `--ink-3`. A series that means a verdict or an outcome passes its family (`family: 'ready'`), never its place in the cycle, and an arc that means a state reads `families`. A series is still told apart by its printed label, its dash and its marker shape. Markers are hidden past 20 points, so the dash is what holds on a dense series, and the legend prints each line's own dash and marker. Axis, label and legend text stays ink, because a coloured mark beside the text carries the identity. The voice hue never appears in a chart. Lines are straight, bars start from zero, and a chart is printed, not drawn in: `animation: false` at every setting.

`BarList` draws a bar with no meaning of its own in ink, and a category with one in its tone or step. Its figures stay ink.

`PipelineBar` is an outlined box, each segment one step of one family (`candidateStatusMark`), with Select `ready`, Borderline `unresolved` and Reject `closed` on the recommendation bar. A step sits lighter or deeper so neighbours in one family stay apart, and the swatch is the link from legend to bar, so each step draws differently. A 2px paper gap sets each segment off, and every segment has a printed, labelled chip with its count. Two keys may share a step (`opted_out` and `phone_cancelled`), and then the gap and the chips are what keep them apart.

## 10. Motion

- No entrance, no reveal and no count-up anywhere.
- Hover changes colour in 120ms (`duration-hover`). Press scales to 0.97. Chevrons rotate in 150ms.
- Overlay motion stays: dialog 160ms, slide-over 220ms, combobox 140ms, disclosure 180ms.
- `prefers-reduced-motion` removes all of it, including the press scale.
- There is no motion library. Everything left is CSS.

## 11. Dark mode

Retired. `main.tsx` forced the light theme in production, so no user could ever reach a dark app, and no direction defines one. `lib/theme.tsx`, `ThemeToggle`, every `.dark` rule and the Tailwind class strategy are gone.

The one exception is the **exported candidate report**. It is a standalone file a reader opens in their own browser, so it does follow `prefers-color-scheme`. Its dark block maps every Logsheet token to a warm dark counterpart, and `reportStyles.test.ts` checks every text pair for AA in both schemes.

## 12. Accessibility contract

WAI-ARIA tabs for section navigation (roving tabindex, arrow keys); `role="switch"` for booleans; `aria-pressed` on segmented filters; `nav[aria-label]` for pagination; scroll regions are focusable and labelled; all text pairs clear WCAG AA against every ground they sit on (computed, and verified in Playwright with axe at reduced motion).
