# M036 responsive caller (test tools only)

The phone simulator and the audio rig replay recorded candidates. The default
replay (`--caller recorded` in the simulator, `--caller scripted` in the rig)
plays the candidate's recorded lines in order and is unchanged. Once the bot
asks something different (it skips a question already answered, says a value
back, asks a follow-up, re-asks, checks presence), a recorded next line can be
the wrong reply. `--caller responsive` fixes that: the recorded line is played
when it still fits what the bot was heard to say, and otherwise a reply is
generated from that call's verified facts card.

No production module changes. All examples below use invented paths.

## 1. Build the facts cards once (private data)

```
python tools/m036_caller_cards.py build --source-dir /data/calls \
  --persona-dir /private/personas/v2 --env-file /private/sim.env \
  --max-requests 260 --concurrency 2
python tools/m036_caller_cards.py verify --source-dir /data/calls --persona-dir /private/personas/v2
```

- One request per call (one retry for truncated JSON or low trust). The cards,
  raw model output and journal stay in `--persona-dir`, which must be outside
  every git checkout. Never commit them.
- `verify --refresh-from-raw` re-derives every card from its stored raw output
  with the current verifier (0 requests).
- Every fact is checked deterministically (rules T1-T9 in
  `tools/m036_caller_persona.py`): quotes are contiguous words of a candidate
  turn, numbers come from one quote, current/expected CTC sit after their own
  cue words, a flag needs its cue (or a yes to a bot question about it), and
  the plan key comes from a fixed per-call slot map.

## 2. Simulator

```
python tools/m036_phone_simulator.py --mode deterministic --source-dir /data/calls \
  --variants off,on --seeds 17 --call-ids <ids> --caller responsive \
  --persona-dir /private/personas/v2 --out /private/runs/resp-det
```

Flags (responsive only): `--persona-dir`, `--caller-max-generated` (12),
`--caller-max-requests` (16, provider only), `--caller-judge auto|off`
(deterministic forces off), `--caller-cache-dir` (default under the persona
dir, bound to the caller configuration), `--caller-fidelity-min` (0.95),
`--caller-estimate-per-run` (6, provider projection).

- Responsive units carry a `caller` identity (versions, caps, card-set digest,
  tool digest); their run ids differ from recorded ones, and a baseline from
  another caller configuration is refused.
- Provider mode: the caller's requests use their own journal bucket
  (`caller:<call>`), are capped per call inside the caller, and are reserved
  from `--max-model-calls` before the bot's per-session cap is derived.
- Each result gains `caller` (journal, line states, counters) and
  `responsive_audit`; the report gains `caller` (recorded versus generated per
  arm and per call, fidelity, confidence tiers, invalid runs).

## 3. Rig

```
python tools/m036_live_rig.py run --arm new --scenarios invented --caller responsive \
  --env-file /private/rig.env --out /private/rig/resp --max-audio-minutes 15 --concurrency 1
```

- Every scenario gets a deterministic card from its own lines (0 requests).
- What the caller hears is the TTS-node text gated by the audio that played: a
  line that never played is unheard (the caller asks for a repeat), a cut line
  keeps the share of words that played.
- Generated lines are synthesized with the caller voice on the fly (cached by
  text); preflight reserves 0.5 extra caller-TTS minutes per scenario.
- The rig runs one arm per invocation; a paired rig comparison needs two runs.

## 4. Reading the results

Line states: `recorded` (played unchanged, HISTORICAL provenance, audited by
the unchanged audit), `generated` (template, reuse, card_quote or model) and
`not needed` (accounted with a reason, re-justified on the final ledger).

New failure codes (responsive only; no existing code is loosened):
`generated_lost`, `generated_wrong_owner`, `generated_unpersisted`,
`unjustified_not_needed`, `passed_with_missing_fact`, `bot_reask_after_answer`
(above the recorded call's own count), `bot_sayback_unsupported`,
`bot_text_objective_mismatch`, `unheard_question_answered` (must be 0),
`presence_after_content`, `caller_exhausted_by_bot_loop`,
`caller_lost_patience`, `answer_needed_redelivery`.

Confidence per run by generated share: high <= 10%, medium <= 25%, low above;
`invalid` for caller-side causes (generation cap without a bot loop, a guard
escape, a low-trust card, a refused caller request). Never claim an
improvement from low or invalid pairs; count regressions on all pairs.

Fidelity (deterministic OFF): `F_source` = recorded lines played / non-gate
source turns >= `--caller-fidelity-min`. Offline checks:

```
python tools/m036_caller_cards.py fidelity --source-dir /data/calls \
  --responsive-out /private/runs/resp-det --recorded-out /private/runs/rec-det
python tools/m036_caller_cards.py symptoms --source-dir /data/calls --out /private/runs/rec-det
```

`fidelity` also pairs responsive OFF against recorded OFF (anchor within 1
point; not-needed share within 1 point of the recorded skipped share) and
writes every OFF line generated while a recorded line was available to a
private file for a human read. `symptoms` computes caller-artefact symptoms
for any stored run, recorded mode included, without changing that run.

## 5. Known limits

- The persona and any judge are the same model family as the bot.
- A fact missing from the card makes the persona say it is not sure (or that
  it has nothing to add on a key it already answered).
- Rig cards for historical scenarios come from their scrubbed lines, not from
  the model-extracted card.
- Backchannels spoken over the bot and generated tail barges are not built in
  the simulator; recorded barges and splits keep their recorded timing.
