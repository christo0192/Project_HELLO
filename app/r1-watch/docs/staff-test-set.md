# Running the staff test set and reading the report

This is how the team checks, with staff volunteers, whether each integrity check is accurate enough
before it is ever allowed to speak to a real candidate (design section 12). It needs no code
changes: only staff-trial bookings, a few files and two commands.

## 1. Before the calls

- Mark each test booking as a **staff trial** on the Meet bookings admin page before the bot is
  created. Only those bookings get `capture: true`, which makes the watcher keep a copy of what it
  analysed. Real candidates are never captured.
- If the copies must survive a machine restart, the watcher needs a Fly volume mounted at
  `R1_WATCH_EVAL_DIR` (ask the engineer on call). Otherwise copy each call's folder off on the same
  day (step 3).
- Agree the script for each call (design 12.2): honest stretches, leaving the frame, a second
  person, looking at a second screen, and so on. Write down roughly when each happens.

## 2. During the calls

Behave as scripted. Nothing changes for the person on the call: the checks run quietly in the
background (the switch is `staff`, so Lexy only says something if the admin settings allow it).

## 3. After each call: collect the material

For each call you need:

1. The watcher's evaluation folder: `<R1_WATCH_EVAL_DIR>/<date>-<code>-e<n>/` on the watcher
   machine. Copy it to your laptop, for example
   `fly ssh sftp get -a project-hello-r1-watch <path>`.
2. Optionally the stored recording and the worker's audio, for the after-call check.

**These folders contain staff faces and voices.** Keep them on an encrypted laptop, never in email
or chat, and delete them when the evaluation is done. The watcher deletes its own copy after 30
days by itself; to delete it sooner, remove the folder on each watcher machine
(`fly ssh console -a project-hello-r1-watch -C "rm -rf <path>"`).

## 4. Label what really happened

Two people watch each recording and mark every scripted moment in a spreadsheet, saved as
`labels.csv` with one row per moment:

| call_id | rule_id | started_ms | ended_ms |
|---|---|---|---|
| call01 | face_absent | 1765012345000 | 1765012385000 |

- `call_id`: any short name, the same in every file.
- `rule_id`: the check that should catch it (`face_absent`, `faces_multiple`,
  `head_turned_while_speaking`, `eyes_away_while_speaking`, `speech_without_lip_movement`,
  `voice_mismatch`, `face_mismatch`, `other_participant_speech`, ...).
- times in milliseconds on the call's clock (the replay prints the clock of each flag; the first
  frame's time is in the folder name of `frames/`).

A third person settles disagreements. Also fill in `calls.csv`, one row per call:

| call_id | duration_s | honest | glasses | light | device | resolution_bucket |
|---|---|---|---|---|---|---|
| call01 | 1260 | false | yes | dim | laptop | 540p |
| call02 | 1200 | true | no | bright | phone | 720p |

`honest = true` marks an honest control call (no scripted behaviour at all). Every extra column is
a subgroup the report breaks results down by; add any you need (skin tone only if volunteered).

## 5. Run the checks on the recordings

For each call and each configuration you want to compare (for example the purpose-built engines
against the vision AI), run the replay. From `app/r1-watch`:

```bash
python tools/replay.py --folder <call folder> --out flags/pb/call01.jsonl
python tools/replay.py --folder <call folder> --out flags/vlm/call01.jsonl \
    --config vlm.json --vlm gemini
```

`vlm.json` names the checks the vision AI should run, for example
`{"rules": {"face_absent": {"engine": "vlm"}, "faces_multiple": {"engine": "pb_vlm_confirm"}}}`.
The vision AI needs an evaluation key in the environment variable `R1_WATCH_GEMINI_API_KEY` (never
the production key); it costs roughly $0.2-0.4 per call. `--speed 1` replays in real time if you
want to watch the timing; the default is as fast as possible.

The same can be done for the after-call check with the stored file and the worker's audio:

```bash
python tools/replay.py --postcall --video call01.mp4 --audio call01.ogg \
    --recording-started-at 2026-12-14T09:30:00.000Z --out flags/postcall/call01.jsonl
```

Then list every run in `runs.csv`:

| config | call_id | flags_path |
|---|---|---|
| pb | call01 | flags/pb/call01.jsonl |
| vlm | call01 | flags/vlm/call01.jsonl |

## 6. Make the report

```bash
python tools/score.py --labels labels.csv --meta calls.csv --runs runs.csv --json report.json --table
```

The table shows, for every check and every configuration side by side:

- **recall [95% interval]**: the share of labelled moments the check caught, within 5 seconds.
  With few labelled moments the interval is wide: "0.90 [0.70, 0.97] (n=20)" means the true value
  is very likely between 70% and 97%. Look at the lower number.
- **false / honest h**: flags where nothing was labelled, per hour of honest behaviour.
- **false / honest interview**: false flags per honest control call.
- **delay p50 / p95 s**: how long after the moment started the flag started, for half and for 95%
  of the caught moments.

`report.json` adds the same numbers per subgroup (glasses, light, device, resolution...) and
`false_rate_ratio_max`: how many times worse the worst subgroup's false rate is than the average.
The fairness gate wants it at 2 or lower, and every subgroup must meet the target on its own.

## 7. Compare against the targets

The targets are in design section 12.4 (for example `face_absent`: recall at least 0.95, at most
one false intervention per 20 hours, 95% caught within 8 seconds). A check may speak to candidates
only when its row meets them; otherwise it stays record-only or hidden. When two configurations
both meet a target, the cheaper local one (`pb`) wins a tie.
