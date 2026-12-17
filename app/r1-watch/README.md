# R1 Meet integrity watcher (`app/r1-watch`)

A separate Fly app (`project-hello-r1-watch`, region `sin`, two performance-2x machines with 4 GB)
that watches the candidate's live Google Meet media during an R1 interview and reports behaviour
episodes to the API. Milestone M044, lane B. Wire contracts: `contracts.md` (version 1); design:
`design.md` revision 5 with its addendum (both in the M044 research folder).

What it never does: change a status, score or verdict; store or log frames, embeddings, names,
booking ids, participant ids or URLs; talk to the candidate (Lexy speaks only through the API and
the voice worker). It writes nothing itself: only the API writes data, through its internal routes.

## How it works

1. Recall connects to `wss://<watcher>/v1/recall/<booking_id>/` (Recall is the client). The upgrade
   is accepted only after, in this order: the per-IP failed-upgrade limit, Recall's signature
   (`webhook-id/-timestamp/-signature`, HMAC-SHA256 with `RECALL_WEBHOOK_SECRET` over an empty
   payload, +-5 minutes; a port of `app/api/src/integrations/recall/webhook-verify.ts`), a
   lowercase-UUID booking id, the replay guard (task B4, M2: the exact signed `webhook-id` +
   `webhook-timestamp` pair is accepted once, and a `webhook-id` only for the booking it first
   came with; 10 min memory, at most 8192 entries; refusals are `401` with the log reason
   `replayed` / `id_other_booking`), engines ready, capacity (12 sockets) and `POST /bind` with
   `new_socket: true` (the API's epoch fence). Every message must carry the bound `data.bot.id`.
2. A worker thread per call runs the pipeline: H.264 decode per participant stream (PyAV, from the
   first IDR, errors and gaps counted, one latest-frame slot), face analysis at 2 frames a second
   plus face crops at up to 5 a second while the candidate speaks, Silero VAD on each participant's
   16 kHz audio (speech under 300 ms dropped, gaps under 1.5 s merged into answers), the sticky
   candidate rule, and the rules. Frames more than 10 s old are skipped (the stale rule).
3. Results go to the API through an ordered outbox: map writes, flag starts, ends, and up to three
   JPEG stills per visual flag (start, middle, end; at most 300 KB each) uploaded to the presigned
   URL the API hands out. Transient failures are held and retried while the call lasts and for 15
   minutes after it; flags are idempotent on `detection_id`. A `409 stale_epoch` closes the socket.
4. Health (contracts 3.7) every 60 s and at close. The process exits on its own after 10 minutes
   with no socket, no pending delivery and an empty `GET /live`; Fly then leaves the machine stopped
   until the next wake or connection. A 404 from `/live` (the API switch is off) counts as empty.
   Any request through Fly's proxy starts a stopped machine, so a machine that no authenticated
   request or signed socket has reached exits after 2 minutes instead (`idle_unwoken`, task B4 M3).
   Idle keep-alive connections are closed after 5 s, a plain request on the websocket route is
   refused (400) before any signature work, and the proxy counts requests, not connections
   (`fly.toml`: soft 12, hard 64; the app's own cap of 12 Recall sockets answers 503 past it).

Rules run live: `face_absent`, `faces_multiple`, `still_face_in_view`,
`head_turned_while_speaking`, `eyes_away_while_speaking`, `speech_without_lip_movement`,
`other_participant_speech`, `candidate_unclear` (task B1) and the same-person rules
`voice_mismatch`, `face_mismatch`, `identity_after_rejoin` (task B2). Thresholds come from bind
(contracts section 7 defaults when missing or invalid). Task B3 adds the post-call pass, the
candidate-only composite, the vision-AI engine for the evaluation, the evaluation capture and the
replay / score tools (sections below).

A rule set to `vlm` or `pb_vlm_confirm` runs its purpose-built engine LIVE (logged as
`r1_watch_vlm_fallback` with the rule count): the vision AI is used only after the call and in the
evaluation tools (see "Vision-AI engine").

## Same-person checks (task B2)

Engines (`/v1/ready` reports both truthfully; `R1_WATCH_IDENTITY=off` leaves them unbuilt):

- `pb_identity_voice` (`engines/voice.py`): one of two interchangeable speaker models, chosen by
  `R1_WATCH_VOICE_ENGINE` (`ecapa`, the default until the section-12 evaluation picks, or
  `redimnet2`). 16 kHz, 3 s windows with a 1.5 s hop over the candidate's own NET speech (voiced
  frames only). The export ships each model's features -> embedding graph; the front end is a numpy
  port proven against the original PyTorch model at export time (see Models). ECAPA: SpeechBrain
  `Fbank`. ReDimNet2: the pinned `b3-vox2-lm` checkpoint's `model_config` says `feat_type: tf`, so its
  front end is `TFMelBanks` (signal normalisation, pre-emphasis 0.97, a windowed-DFT conv with a
  symmetric Hamming window and bins 0-255, ReDimNet2's own mel matrix, log, time-mean removal), ported
  as `redimnet_tf`; the export compares the module's own kernel and mel buffers with the port before
  the parity gate. (`redimnet_mel`, the `feat_type: pt` front end, stays for other checkpoints.)
- `pb_identity_face` (`engines/face_id.py`): AuraFace-v1 recognition only, on a 112x112 face aligned
  with the Face Landmarker's five points (eye-corner midpoints, nose tip, mouth corners) at the best
  resolution the H.264 stream gives. At most one crop a second is cut; per 10 s slot the sharpest
  frontal single-face crop is embedded (gates: one face, face 80 px or taller, |yaw| <= 25,
  |pitch| <= 20, eyes open, sharpness >= 25).

Baselines: voice = the centroid of the candidate's first 45 s of net speech (at least 15 windows;
`insufficient` if not reached by minute 8, strictly: a late baseline could enrol someone else);
face = a gallery of 8 good crops in the first 3 minutes (from 4 crops after 3 minutes; `insufficient`
below 4 by minute 8). Members far below the enrolment's median similarity are trimmed once.
`voice_mismatch`: `bad` of the last `window` windows below `sim` starts (at the first bad window),
`clear` of the last `window` matching ends. `face_mismatch`: `bad` consecutive checks whose best
gallery match is below `sim` start; a matching check ends. `measured` carries similarity numbers,
window/check counts, the source face size, the engine word and the enrolment spread, never vectors.

Fusion (addendum A7): every same-person episode's `measured` has `other_modality` = `differs` (the
other modality's own mismatch episode overlaps: "both differ"), `matches` (checked in the span, at
least half matched) or `unavailable` (no baseline, no checks, or inconclusive), plus
`other_checks` and `other_ok_ratio`. The value is final in the episode's end.

Echo filter (design 3): a candidate window is dropped when half or more of its voiced frames
coincide with the bot's own audio stream being voiced, or when its embedding is within cosine 0.55
of a bank of embeddings made LIVE from the bot's own stream in this call (up to 24, memory only). No
reference audio of anyone is stored or shipped; Lexy's and the learner's voices are only ever taken
from the call itself. Without a bot stream the filter reports `echo_ref: none` (Meet's own echo
cancellation still applies).

Rejoin (design 2): a `provisional` id is compared with the baseline by face (up to 3 frontal crops
within `face_wait_s`) and voice (the first `voice_speech_s` of its speech, median similarity; up to
3 minutes). A match by either, with no difference, makes it `candidate` at once (`decided_by` face or
voice, written to the candidate map); a difference waits for the other modality and then raises
`identity_after_rejoin` (one complete flag with both results) and the id stays provisional. Several
new ids are judged one by one; the matching one becomes the candidate and the rest `other`. No
evidence at all leaves the decision to the post-call pass. After a restart (a candidate in the bind
map), the health words are `restarted`, a new baseline is built for live hints only, and rejoin
decisions stay open.

**Templates stay in memory.** Voice centroids, enrolment windows, the interviewer bank, the face
gallery and the aligned crops live only in the call's `IdentityHub` (process memory, one call). They
are dropped at the end of the call (socket close) and never written to disk, logs or the API; tests
check the disk and the outputs.

**Accuracy is not proven here.** The tests prove the plumbing, the state machines and the export
parity on synthetic inputs; they cannot show that `sim` 0.30, `bad`/`window`/`clear`, the face gates
or the 0.55 echo threshold suit Meet audio and H.264 faces. Every rule threshold arrives through
bind; the evaluation (design 12) must measure, per engine (ECAPA vs ReDimNet2, AuraFace): the
same-speaker and different-speaker similarity distributions on our own Meet audio (window level and
centroid level), takeover recall within +-5 s and false flags per honest interview, detection delay,
the echo filter's drop rate on honest calls, rejoin decisions, liveness correctness, results by
subgroup and by source face size, and CPU per call. Deepfake / virtual-camera detection is out of
scope (addendum A8, slot `ext_deepfake`); the liveness prompt and the lip rule are this build's only
defences against it.

## After Lexy speaks: after-checks and the liveness response (addendum A6, contracts 3.5)

The watcher is never told when Lexy speaks. It keeps the `flag8` each `POST /flags` returns and reads
the spoken lines from an `InterventionFeed`. The B2 contract PROPOSAL (lane A owns the API half):

> 3.1 bind 200 gains an optional `"interventions": [{"flag8": "<8 hex>", "rule_id": "<rule>",
> "spoken_at": "<time>"}]`: the intervention rows of the booking's current session with outcome
> `spoken` and a non-null `spoken_at` (the worker's value, when the line started), oldest first, at
> most 16; `[]` when none. The watcher re-binds with `{"booking_id","epoch"}` every 30 s for the
> whole socket and judges each new flag8 once from its buffers.

Without the field nothing happens (no after-check is sent). Each line is judged once its window has
passed (media time): the routine-check line (same-person rules and lips) gets `liveness_response`
done / not_done / unknown (head yaw 20 degrees or more and back within 10, one face throughout, at
least 1 s of the candidate's voice, within 15 s after the line ends; the line's end is read from the
bot's own stream, else spoken_at + 9 s) and an `after_check` from the identity checks of the next
60 s; `face_absent`: face back within 20 s; `faces_multiple` / `still_face_in_view`: one face for
10 s within 60 s; head, eyes and lips: the next long-enough answer does not trigger the rule;
`other_participant_speech`: the others are quiet. Results go to `POST /flags/after-check`.

## Temporary capture (design 1.3, MUST 7)

During every call with `video: true` the watcher writes a stream copy (no re-encode) of the
candidate's (and any provisional id's) webcam and screen-share H.264, from the first IDR, with a
20-byte index record per access unit (absolute ms, offset, size), to
`R1_WATCH_CAPTURE_DIR/<sha256(booking_id)[:32]>/` (no id, name or biometric data in the layout).
Caps: `R1_WATCH_CAPTURE_CALL_MB` (768), `R1_WATCH_CAPTURE_TOTAL_MB` (4096) and a free-disk floor
`R1_WATCH_CAPTURE_MIN_FREE_MB` (1024); past a cap the call's capture stops and keeps what it has.
`POST /v1/capture/delete` deletes it (idempotent, also stops a live writer); a sweeper deletes
anything older than 24 h at start and on every idle tick. Nothing is uploaded except a composite
made from it (below).

Bookkeeping added in B3 (all in the same folder, nothing biometric):
- `roles.jsonl`: every candidate-map write of the call (`{"p","role","t"}`), so a compose job keeps
  only the ids that ended as `candidate`;
- `sessions.jsonl`: the media span each socket saw (`{"from","to"}`); `complete` = no gap of 10 s or
  more between them (a machine switch or a lost socket shows as a gap);
- `p<id>.nrg` / `bot.nrg`: an energy envelope per audio chunk (time, sample count, mean square;
  16 bytes, never the audio): used only to MEASURE the stored file's and the worker audio's clock
  offsets (design 1.7);
- coverage: `CaptureReader.intervals` (rows closer than 2 s join) against the camera-on time;
- `GET /v1/capture/<booking_id>` (contracts v1.5 R23, bearer): `{"held","live","webcam_s","share_s",
  "complete","machine"}`, every field in every answer (zeros and false when nothing is held), so the
  API can send a compose job to the machine that holds the capture (`fly-force-instance-id`);
- deletion: `POST /v1/capture/delete`, after a successful compose upload, or the 24 h sweeper. A
  delete during a job waits until the job releases its reader (new readers are refused at once).

**Ephemeral disk.** Fly machines lose their root disk on stop, restart or deploy. A capture holds
the machine's idle exit (task B4, M9) only while the API may still decide about it: while it is
written; for `R1_WATCH_CAPTURE_ASK_WINDOW_S` (30 min) after its call; and, once the API has asked
(`GET /v1/capture/<booking_id>` finding it, or a job reading it), until `R1_WATCH_CAPTURE_HOLD_S`
(3 h) after it was created or until the API composes or deletes it. When the API never asks (its
recording lane is off or failed), the machine idle-exits about 40 minutes after the call and the
capture is lost with it; a multi-person call can then only be composed from Recall's 360p separate
MP4 (design 1.3 last resort). An `erased` answer from the API (any write) closes the socket (4005),
and deletes the booking's capture and evaluation capture at once (every epoch); neither reopens for
that booking on this machine.

## Post-call pass (task B3; design 1.8, contracts 4.4 and 3.3 `origin: "post_call"`)

A TEMPORARY testing aid behind the API's `R1_MEET_INTEGRITY_POSTCALL` (addendum A2): nothing in the
watcher depends on it; stills and flags work from the live path alone.

1. Downloads `video_url` (may be null) and `audio_url` (the worker's stereo OGG: left = candidate
   side, right = interviewer) to `R1_WATCH_JOB_DIR` (allowed hosts only, https, no redirects, 2 GiB
   a file, 3 GiB a job, 20 min a transfer, a free-disk floor; streamed, never held whole). Recall's
   part links (`candidate_only_inputs.parts`, compose `fallback_parts`) also pass on the API's Recall
   host classes (see "One-time setup").
2. Clocks (design 1.7): when this machine still holds the call's capture, the stored file's audio
   energy is cross-correlated with the live candidate + bot energy to MEASURE `offset_file_ms`
   (abs = `recording_started_at` + file time + `offset_file_ms`); the OGG is placed against the
   file's audio (or the live energy). Confidence: `good` (peak correlation >= 0.6, 60 s overlap, a
   clear peak), `low` (>= 0.3, 20 s), `none` (nominal clock, offset 0). The OGG's nominal start is
   the request's `audio_started_at_ms` (contracts v1.5 R19; `recording_started_at` only from an API
   older than v1.5); `offset_audio_ms` (R20) is added to it.
3. Runs the SAME rule state machines as live: presence, count and head at 5 frames a second; eye and
   lip measures on full-resolution face crops at up to 10 a second while the candidate speaks;
   `faces_multiple`'s frame counts scaled to the same span of time as live (5 of 6 at 2 fps =
   13 of 15 at 5 fps); face continuity every 5 s against a gallery enrolled over the first 3 minutes
   (8 crops, one per 22.5 s); voice continuity on the left channel with the echo filter fed by the
   right channel; Silero VAD on both channels (the right one excludes interviewer time).
4. Sends every episode as ONE complete flag (`origin: "post_call"`, `epoch: 0`, the request's
   `job_id`, `ended_at` set, `participant_role: "candidate"`), then up to three stills per visual
   episode cut from the same frames the rules saw (the stored file by seeking; the candidate-only
   inputs by a second pass); each still request (`still-url` and `still-done`) carries `epoch: 0`
   and the same `job_id` (R21). Stills have their own bounded queue (see "Delivery"). A flag
   answered `"stills": false` (R36: the API folded the detection into a flag without recording it)
   sends none of its stills. Files and templates are deleted with the job.
5. Answers `GET /v1/postcall/<job_id>` with R20's `offset_audio_ms`, `offset_audio_confidence` and
   `source` (`file`, `candidate_inputs` for the capture or the parts, `audio_only`; null until done).

Scope (design 1.8): `video_url` is treated as a CANDIDATE-ONLY file (one-person `gallery_view_v2`, or
a composite); the API sends null for `speaker_view`. When candidate-only inputs are given, the video
rules run on them only and never on the stored file. Frames inside known share intervals of the
stored file are skipped (not a missing face); frames that are almost uniformly dark are a camera-off
card (gallery "name on black", our own "Camera off"), never a missing face. Not run after the call:
`other_participant_speech` (needs each person's own audio), `participant_joined` (the API),
`candidate_unclear` and `identity_after_rejoin` (need the live participant timeline). Voice episodes
carry `channel: mixed_left` (the left channel holds every non-bot voice: "partial").

Failure words: `host_not_allowed`, `redirect_refused`, `download_refused`, `download_failed`,
`download_timeout`, `download_truncated`, `download_empty`, `file_too_large`, `job_too_large`,
`disk_full`, `media_unusable`, `video_unusable`, `audio_unusable`, `no_candidate_video` (video only,
and the candidate-only inputs it asked for are not on this machine), `erased`, `unknown_job`,
`api_unavailable`, `cancelled`, `timeout` (45 min), `shutdown`, `internal_error`.

## Candidate-only composite (task B3; design 1.3 and 1.5, contracts 4.5)

One MP4 (H.264 High via libx264 `veryfast` CRF 23, AAC 96 kb/s mono, 1280x720, 30 fps, faststart):
camera full frame; while the candidate shares, the share fills the frame and the camera is a
bottom-right inset of at most 320x180; a plain "Camera off" card (no name, no person) where there is
no camera picture; the worker's audio (both channels mixed to mono) is the master timeline.

- `composite_source` from this machine's capture when it covers at least 98% of the candidate's
  camera-on time (the union of the webcam parts in `fallback_parts`; without parts, only a capture
  whose sessions are complete). Else `composite_360` from `fallback_parts` (downloaded). Else failed
  `no_video_source`. No or unreadable audio: failed `audio_unusable` (never a video without audio).
- Only the ids in `fallback_parts` (or, without parts, the ids whose last capture map row is
  `candidate`) are ever read: no other participant can appear.
- Clock (contracts v1.5 R22): a camera or share frame of absolute time `t` is placed at
  `t - audio_started_at_ms + av_offset_ms` (`av_offset_ms` is only the calibration constant, default
  0); when the capture holds the live energy envelopes, the placement is MEASURED instead (good or
  low confidence). A request without `audio_started_at_ms` (an API older than v1.5) places the audio
  at the earliest webcam part start (else the capture's first camera time).
- Uploaded in parts of exactly `part_bytes` (the last shorter; 5 MiB to 256 MiB) to the first
  `ceil(bytes / part_bytes)` part URLs; the answer lists `{n, etag}` per part plus `bytes`, `sha256`,
  `duration_ms`, `width`, `height`, `content`. The capture is deleted after a successful upload and
  kept after a failure (a retry may use it).

Failure words: the transfer words above plus `no_video_source`, `audio_unusable`, `audio_too_long`,
`encoder_unavailable`, `output_invalid`, `not_enough_part_urls`, `part_size_invalid`,
`upload_refused`, `upload_failed`, `upload_no_etag`, `timeout` (60 min).

Measured on this laptop (one core, synthetic media; Fly performance-2x is comparable per core):
post-call 60 s / 120 s of 720p30 + OGG = 10.9 s / 21.4 s (peak process memory 229 MB with MediaPipe
loaded; flat with call length, everything streams); compose of 60 s / 120 s from a 640x480 15 fps
capture = 12.1 s / 25.4 s (+92 MB over the process's baseline). Estimate for a 25-minute call:
post-call about 5 min of decode and whole-frame analysis plus up to 3 min of face crops during
speech and 1 min of embeddings (6 to 9 min); compose 5 to 9 min depending on the camera's frame rate.

## Vision-AI engine (task B3; design 4 and 12.6)

`engines/vlm.py`: `vlm` (one frame every 2 s to a vision AI; its strict JSON verdict
`{faces_visible, candidate_face_visible, head, eyes, second_person}` becomes a sample for the SAME
rule state machines) and `pb_vlm_confirm` (the purpose-built episode's stills go to the vision AI;
the flat answer travels as the flag's `vlm_verdict`: `status`, `agree`, `frames`, `frames_ok`,
`frames_agree`, `faces_visible_max`). Provider-neutral `VisionClient`; one concrete client for
Google's Gemini through its OpenAI-compatible chat-completions endpoint (temperature 0,
`response_format: json_object`, 10 s timeout, one retry on 429/5xx/timeout, no redirects, standard
library only). JPEG frames of at most 640 px and 150 KB. Per call / job budget: 900 model calls and
1.5 M input tokens; counters for calls, failures, timeouts, parse errors, tokens in/out, budget skips,
fallbacks and "not configured".

OFF by default: the optional secret `R1_WATCH_GEMINI_API_KEY` configures it (`R1_WATCH_VLM_MODEL`,
default `gemini-3.1-flash-lite`; `R1_WATCH_VLM_BASE_URL`). Without it every `vlm` rule falls back
to `pb` (counted). It runs only after the call and in `tools/replay.py`; LIVE a `vlm` rule always
runs `pb` (a model call would block the call's analysis thread; design 4 allows a vision AI in
production only where it wins section 12). A vision AI never judges identity or lips:
`voice_mismatch`, `face_mismatch`, `identity_after_rejoin`, `speech_without_lip_movement` and
`other_participant_speech` always run `pb`. Tests use a fake client; nothing calls the network.

## Evaluation capture: STAFF RECORDINGS ONLY (task B3; design 12.1)

Only when bind says `capture: true` (the API sets it for `staff_trial` bookings, never for a
candidate) the watcher also keeps what its analysis saw, for `tools/replay.py`:
`R1_WATCH_EVAL_DIR/<YYYYMMDD>-<sha256(booking)[:12]>-e<epoch>/` with `bind.json`, `meta.json`,
`frames/p<id>/<abs_ms>.jpg` (every analysed frame, source resolution, JPEG 90),
`audio/<p<id>|bot>.pcm` + `.idx` (16 kHz as received) and `events.jsonl`. `bind.json` keeps the
rules and no id in clear: the booking only as its hash (`booking_key`), the bot, attempt and round
ids as placeholders. An erase (the API's `erased` answer) closes the call's open files and renames
its folders to tombstones (`.erased.<hex>`) under the same lock every write takes, so a late write can
never bring a folder back; the delete itself runs after the lock is released, so other calls never
wait for it (a rename the system refuses deletes in place under the lock). A tombstone a crash leaves
is removed by the sweeper, is never counted against the caps and is never replayed.
**These folders hold
recordings of staff faces and voices.** They are never uploaded or logged, are capped
(`R1_WATCH_EVAL_CALL_MB` 1536 per call, `R1_WATCH_EVAL_TOTAL_MB` 8192 in all, plus the capture's
free-disk floor) and deleted by a sweeper 30 days after they were made (`R1_WATCH_EVAL_DAYS`, at
most 30), at start and on every idle tick.

To keep them past a machine stop, mount a Fly volume at `R1_WATCH_EVAL_DIR`; otherwise copy a call's
folder off right after the call (`fly ssh sftp get -a project-hello-r1-watch ...`). To delete one
call's data at once: `fly ssh console -a project-hello-r1-watch -C "rm -rf <R1_WATCH_EVAL_DIR>/<folder>"`
on each machine; to delete everything: the same on the root folder. How to run the staff test set:
`docs/staff-test-set.md`.

## What `measured` carries (contracts v1.3 R13: the web reads these names)

Every value is a number, a boolean or a closed word. Names never change once shipped.

| Rule | Names |
|---|---|
| every episode still open when its socket closes (task B4, M7) | `duration_s`, `ended_by` = `call_end` (Recall closed the stream normally: the call ended), `socket_lost` (any other close), `superseded` (a newer socket of the booking took over, on this machine or the other), `shutdown` (this machine stopped); also `reclassified` (another-voice episode of an id that turned out to be a possible rejoin) and `not_candidate` (the bot's own tile, taken back) |
| `face_absent` | `absent_ratio`, `frame_coverage`, `window_s`, `duration_s`, `ended_by` (`face_back`, `camera_off`, `call_end`) |
| `faces_multiple` | `faces_max`, `hits`, `window`, `duration_s`, `ended_by` (`single_face`, `camera_off`, `call_end`) |
| `still_face_in_view` | `still_s`, `presence`, `height_ratio`, `duration_s`, `ended_by` (`face_gone`, `call_end`) |
| `head_turned_while_speaking` | `speech_s`, `visible_s`, `turned_s`, `turned_ratio`, `yaw_delta_med_deg`, `pitch_delta_med_deg`, `excluded_s`, `baseline` (`ready`, `provisional`, `none`) |
| `eyes_away_while_speaking` | `speech_s`, `measurable_s`, `away_s`, `away_ratio`, `small_eye_samples`, `blink_samples`, `head_out_samples`, `eye_px_med`, `excluded_s`, `baseline` |
| `speech_without_lip_movement` | `voiced_s`, `measured_s`, `lip_moving_ratio`, `excluded_s` |
| `other_participant_speech` | `voiced_s`, `window_s`, `duration_s`, `ended_by` (`quiet`, `call_end`) |
| `candidate_unclear` | `humans`, `guests`, `duration_s` |
| `voice_mismatch` | start: `sim_med`, `sim_min`, `bad_windows`, `windows`; end: `duration_s`, `sim_med`, `sim_min`, `windows`, `ended_by` (`voice_matches`, `call_end`); always: `engine` (`ecapa`, `redimnet2`), `enrol` (`done`, `restarted`), `enrol_windows`, `enrol_sim_med`, `enrol_sim_p10`, `echo_ref` (`live`, `none`), `echo_dropped` |
| `face_mismatch` | start: `sim_med`, `sim_min`, `bad_checks`, `face_px_med`; end: `duration_s`, `sim_med`, `sim_min`, `checks`, `match_sim`, `face_px_last`, `ended_by` (`face_matches`, `call_end`); always: `gallery_n`, `enrol` |
| `identity_after_rejoin` | `face_result`, `voice_result` (`match`, `differ`, `none`), `face_checks`, `voice_windows`, `face_sim_max`, `face_px_med`, `voice_sim_med` |
| same-person fusion (R12) | `other_modality` = exactly `differs`, `matches` or `unavailable`; `other_checks`, `other_ok_ratio` |
| post-call flags (all) | `pass_fps` (5), `clock` (`good`, `low`, `none`, or `absolute` for capture / parts frames), `audio_clock` (`good`, `low`, `none`); visual rules: `source` (`file`, `capture`, `parts`), `share_known` (file only); `voice_mismatch`: `channel` = `mixed_left` |

## Contract notes (v1.5)

The B3 proposals were accepted as contracts v1.5 R19 to R25 and are built (task B4):
- R19: 4.4 `candidate_only_inputs` is null or exactly `{"capture": true|false, "parts": [<rows as
  in 4.5 fallback_parts>]}` (both keys; anything else is 400 with the field). `capture: true` =
  analyse this machine's capture of the candidate's camera (the API routes the job to the holder);
  `parts` = Recall's 360p parts of the candidate's ids (webcam parts analysed, screen-share parts
  used for their times). With null, the video rules run on `video_url`, which the API must keep
  candidate-only. At least one of `video_url` and `audio_url`. `audio_started_at_ms` is the OGG's
  nominal start (accepted as absent or null only from an API older than v1.5).
- R20: the post-call status answer carries `offset_audio_ms`, `offset_audio_confidence`, `source`.
- R21: a post-call flag's `participant_id` may be null; its stills carry `epoch: 0` and its `job_id`.
- R22: compose placement as above.
- R23: `GET /v1/capture/<booking_id>`, every field in every answer.
- R24: health `vlm_calls`, `vlm_fallbacks`, `vlm_tokens_in` (live: always 0 calls, the vision AI
  is not called live; fallbacks = rules set to a vision-AI engine that ran purpose-built).
- R25: the `measured` table above is the reference.

PROPOSED by task B4 (built behind a seam that works today without them):
- M7a (3.1 bind, API side only): when a bind with `new_socket: true` raises the epoch, the API ends
  every still-open LIVE flag of an older epoch of that booking itself (`ended_at` = the bind time,
  `measured.ended_by = "superseded"`). The old socket's own `/flags/end` carries its old epoch and is
  refused by the fence (409 `stale_epoch`), and a machine that died sends nothing, so without this
  those rows stay open. No watcher change needed.
- M7b (3.1 bind answer; ruled R28, amended by R33): optional `rule_counts` `{"<rule_id>": <live flags
  stored for this booking, all epochs>}`, so the per-rule cap of 50 counts the booking's earlier
  sockets. It comes only in the answer to a new socket's bind whose epoch is above 1; absent means
  none. The watcher reads it once, when it builds the call's pipeline from that bind (unknown rule
  ids and bad values skipped); the 30 s re-binds never change the counts.
- M7c (3.3 `measured`): the closed words of `ended_by` listed in the table above (`socket_lost`,
  `superseded`, `shutdown`, `reclassified`, `not_candidate` beside `call_end`).
- B4-W1 (3.7 health; ruled R30, amended by R34 and R35): two optional non-negative integers,
  `loop_lag_max_ms` (the worst event-loop wake-up delay in the row's window; process-wide, every call
  on the machine shares the loop) and `task_failures` (background tasks of the process that died with
  an exception; the process's running total). The watcher sends them by default;
  `R1_WATCH_HEALTH_EXTRAS=0` leaves them out (the body is then v1.5 exactly). The API accepts them
  since migration 0176 (main eee43e98), which deploys before any watcher. Either way
  `r1_watch_task_failed` (`task`, `error` = the exception's class), `r1_watch_loop_lag` (at most
  once a minute) and `r1_watch_loop_blocked` (a daemon thread sees a loop that does not wake for 5 s,
  once per stall) are logged (`r1_watch/watchdog.py`). asyncio's default exception handler, which
  prints exception text and tracebacks to stderr, is replaced by one that logs the class only.

Contracts v1.8:
- R36 (3.3 answer for `origin: "post_call"`; 3.6 stills): the API answers `"stills": false` next to
  `flag_id` and `flag8` when it folded the detection into a flag WITHOUT recording it there (every
  matching live flag already carries another detection of the job, or the episode's post-call flag
  already exists). The watcher then never asks `still-url` or `still-done` for that detection: its
  stills are dropped quietly (`stills_skipped`, not `stills_failed`; no `r1_watch_still_failed`; one
  `r1_watch_stills_skipped` line with `reason: not_recorded` at most per call or job, no ids). Any
  other answer (no field, `true`, anything else) uploads as before (`r1_watch/outbox.py`).

## Routes (contracts section 4)

| Route | Auth | Answer |
|---|---|---|
| `GET /healthz` | none | `200 ok` |
| `POST /v1/wake` | bearer `R1_WATCH_INBOUND_SECRET` | `202 {"waking":true}` |
| `GET /v1/ready` | bearer | `{"ready","version","machine","engines":{pb_face,pb_vad,pb_identity_face,pb_identity_voice}}` |
| `GET /v1/recall/<booking_id>/` | Recall signature + bind | websocket, 4 MiB message cap, 30 s heartbeat |
| `POST /v1/capture/delete` | bearer | deletes the booking's capture; `{"deleted":true}` (idempotent) |
| `GET /v1/capture/<booking_id>` (contracts v1.5 R23) | bearer | `{"held","live","webcam_s","share_s","complete","machine"}` |
| `POST /v1/postcall` | bearer | `202 {"job_id"}` (contracts 4.4); `400 invalid_request` + field; `503 not_ready` / `busy` with Retry-After |
| `GET /v1/postcall/<job_id>` | bearer | `{"status","coverage":{"video_s","audio_s","eyes_small_frames"},"offset_file_ms","offset_file_confidence","offset_audio_ms","offset_audio_confidence","source","error"}`; 404 `not_found` |
| `POST /v1/compose` | bearer | `202 {"job_id"}` (contracts 4.5) |
| `GET /v1/compose/<job_id>` | bearer | `{"status","content","bytes","sha256","duration_ms","width","height","parts":[{"n","etag"}],"error"}`; 404 `not_found` |

Jobs are idempotent on `job_id` (a retry, even with freshly signed URLs, gets the same job), run one
at a time per machine (`max 8 queued`), keep their answer 24 h in memory, and hold the idle exit
while queued or running. A machine stop forgets them: `GET` then answers 404 and the API starts a
new job with a new id. Every failure is a closed word in `error`.

## Memory for 12 calls (task B4, M4)

The machine has 4096 MB (`fly.toml`) and takes at most 12 Recall sockets. Bounds per call, from the
constants in the code (MiB):

| Item | Bound | Where |
|---|---|---|
| inbound backlog (past 12 video is dropped, past 20 everything) | 20 | `session.QUEUE_HARD_BYTES` |
| one websocket message being received + its base64 decode | 4 + 3 | `max_message_bytes`, `pipeline.MAX_B64_CHARS` |
| H.264 decoder of each WATCHED camera (720p, references + threads; estimate) | 25 | FFmpeg (M8: nobody else is decoded) |
| latest-frame slot of each watched camera (720p) | 3 | `LatestSlot` (one frame) |
| still ring of each watched camera | 8 | `stills.RING_MAX_BYTES` |
| still upload queue | 4 | `outbox.MAX_STILL_BYTES` |
| flag queue (1000 ops of at most ~2 KB, no JPEG) | 2 | `outbox max_ops` |
| samples, answers, voice windows, templates (estimate) | 6 | `pipeline`, `identity` deques |

One watched camera (the normal case): 20 + 7 + 25 + 3 + 8 + 4 + 2 + 6 = **75 MiB a call**; 12 calls
= **900 MiB**. Each further watched camera (only while the candidate is unclear) adds 36 MiB. Process
baseline (an estimate: 229 MB measured with MediaPipe loaded, plus the 260 MB recognition model and
the speaker model in ONNX Runtime, plus two face workers): about 1000 MiB. One post-call or compose
job: about 230 MiB more (measured, flat with call length). Total about **2.1 GB of 4 GB**, so 12 calls
with two extra watched cameras each (+860 MiB) still fit. Past the soft bound the event loop never
parses a message: `session.peek_event` and `peek_video_stream` classify it by a bounded scan, and
`slow_classify` counts the messages the scan could not read (expected 0). Stills are JPEG-encoded
once a second per watched camera without `optimize`. `tests/test_b4_memory.py` checks the bounds.

## Why aiohttp

One maintained library (aio-libs, Apache-2.0) covers everything the service needs: HTTP routes
with JSON bodies, a websocket upgrade whose request headers can be checked BEFORE the upgrade is
accepted, a per-message size cap, heartbeats, and the HTTP client for the API. `websockets` alone
serves only GET upgrades, so it could not host `POST /v1/wake` or `POST /v1/capture/delete`.

## Tests

```bash
python -m venv /tmp/wv && /tmp/wv/bin/pip install -r requirements-test.txt
python tools/fetch_models.py --dest models            # pinned URLs, sha256 checked
R1_WATCH_TEST_MODEL_DIR=models python -m pytest        # everything
python -m pytest                                       # without models: engine tests are skipped
```

All protocol, auth, routing, backpressure, identity, rule and API-client logic runs without
MediaPipe, ONNX Runtime, PyAV or OpenCV: engines and the decoder sit behind interfaces with
deterministic fakes (`r1_watch/testing.py`; fake embedders map a synthetic face id or a tone pitch to
a fixed vector, so no person's face or voice is ever used). The ONNX adapters also run on tiny
synthetic graphs built in the tests. Markers: `heavy` (MediaPipe, PyAV, Silero and the B1 models),
`media` (PyAV only: the post-call and compose jobs on small synthetic H.264/AAC/Opus media made in
the tests, with real HTTP to local fakes of the stored files, Recall's parts and R2's part URLs),
`identity_face` (AuraFace-v1), `identity_voice` (both exported speaker models; only where the export
ran, i.e. CI). CI exports the speaker models with PyTorch in a separate venv, sets
`R1_WATCH_REQUIRE_HEAVY=1` (a missing engine or model fails) and rejects a run with any skip.
Lint: `ruff check .` (config in `ruff.toml`).

The fake API (`tests/fake_api.py`, task B4 M10) is strict to contracts.md v1.5 field by field, not
to the watcher's own reading: required fields, types and closed words per route (detection ids are
UUIDs, times ISO-8601 UTC with milliseconds, `measured` flat and under 4 KB, health words), unknown
fields refused, bind answers that may be null early (`bot_participant_id`, `session_id`,
`round_id`), 404 on every route when the switch is off, post-call stills only with their job (R21),
`erased` and the other R14 refusals on demand. Every end-to-end test asserts that the watcher sent
no request the fake refused as a contract breach.

Identity and socket scenarios written as tests (task B4; H1, H2, M7):

| Scenario | Test |
|---|---|
| the candidate rejoins under a new id BEFORE the old id leaves | `test_b4_identity.py::test_s1_*` |
| the candidate rejoins AFTER the old id left | `test_b4_identity.py::test_s2_*` |
| the bot's own id unknown at first, then known (bind null early) | `test_b4_identity.py::test_s3*`, `test_b4_server.py::test_m10_bind_with_the_bot_id_and_session_unknown_at_first` |
| the bot alone in the call for 2 minutes | `test_b4_identity.py::test_s4_*` |
| a host observer present all along | `test_b4_identity.py::test_s5_*` |
| a co-guest present long before the candidate drops | `test_b4_identity.py::test_s6_*` |
| the candidate's id stays gone, only an earlier guest remains | `test_b4_identity.py::test_s7_*` |
| a map row from an older socket that made the bot the candidate | `test_b4_identity.py::test_s8_*` |
| the bot's own id never known for the whole call, one human with a face (the real call of 2026-12-14) | `test_b4_identity.py::test_s9_*`, `test_b4_server.py::test_s9_*` |
| socket lost and re-established on the SAME machine (capture open) | `test_b4_server.py::test_c1_*`, `test_m7_open_episodes_end_with_the_reason_the_socket_closed` (superseded) |
| socket lost and re-established on ANOTHER machine | `test_server_e2e.py::test_epoch_fence_across_two_machines_closes_the_stale_socket`, `test_b4_server.py::test_m5_a_takeover_row_counts_one_connection` |
| two sockets for one booking | `test_server_e2e.py::test_a_second_socket_for_the_same_booking_on_one_machine_supersedes_the_first` |
| socket lost / call ended / machine shut down with an episode open | `test_b4_server.py::test_m7_open_episodes_end_with_the_reason_the_socket_closed` |

Who is the candidate when the bot's own id never arrives (`r1_watch/identity.py`). On the first
real calls (2026-12-14) Recall never sent a participant event for the bot, so the bind answered
`bot_participant_id: null` for the whole call; the rule then never established anyone and the
watcher analysed nothing (13,108 messages, 0 frames decoded). Now, while no candidate is
established and the bot's id is unknown, the pending pick (the one present participant, else the
single non-host; never a meeting host) is probed: its webcam alone is decoded and sampled for a face at the usual 2 a
second, and nothing else happens (no rule, baseline, enrolment, capture, stills, flag or map row).
The pick is established (`decided_by: rule`) after the usual 10 s when, within the last 15 s, at
least 6 samples had a proof face (detector confidence 0.5 or more, alignment points, at least 40 px
tall) spanning at least 3 s, and at least 60% of the samples had one. From then on everything is
the normal established-candidate behaviour, including the `BotCorrection` if a later bind names
the candidate's id as the bot. With the bot's id known nothing changes. Probe frames count in
`frames_decoded` and `busy_ms` (and in the lag and skipped-frame figures), never in
`frames_analysed`, so "decoded above 0, analysed 0" means probed but never proved. One `r1_watch_identity_summary` log line per socket (closed numbers
only: `people_seen`, `webcam_streams`, `unlisted_audio`, `probe_samples`, `probe_faces`, `probe_src_px`,
`probe_face_px`, `established`, `bot_known`, `interviewer_ref`) shows what happened on a real call. Audio from an id
that never joined (on the real call, id 2147483647 ran for the whole call; very likely the bot's
own audio, unverified) never makes that id present and never raises anything.

Known gaps (not made worse by the probe):

- two guests present from the first second while the bot's id is unknown: no pick, no probe,
  nobody watched live (`candidate_unclear` still needs the bot's id);
- the bot listed but unmarked together with a human: unwatched; when the human is the meeting host
  the bot's tile is the pick and is probed (and never proved) for the whole call;
- after a face-proved establishment there is no interviewer exclusion and no echo reference: the
  bot's audio is not known to be the bot's;
- if Recall ever sends video for the bot under an unlisted id, that video makes the id present,
  two are present, there is no pick, and the probe does not apply;
- a candidate who is the meeting's host is never proved (a host is never probed), and a guest
  observer who is alone in the room with their camera on for 10 s before the candidate joins is
  taken for the candidate (as with the bot's id known);
- with the bind's `video: false`, or with no face engine, there is no probe: while the bot's id
  is unknown nobody is established, so the audio rules do not run either.

`tools/replay.py` binds with bot id -1 (the bot counts as known), so a replay never exercises the
probe.

## Tools

- `tools/fake_recall.py`: signs the upgrade like Recall and streams a capture folder
  (`messages.jsonl`, one Recall message per line) or a synthetic call into a watcher.
- `tools/replay.py`: runs the real pipeline over a capture folder (`messages.jsonl`, or an
  evaluation folder) or, with `--postcall`, the post-call pass over a stored MP4 + OGG; any engine
  configuration (`--config`), the vision AI (`--vlm off|fake|gemini`), real or faster speed
  (`--speed`); flags as JSONL plus a summary line.
- `tools/score.py`: recall with 95% Wilson intervals, false flags per honest hour and per honest
  interview, detection delay p50/p95, per-subgroup results and the fairness ratio, and `--table`: one
  comparison table of every configuration over the same calls (`docs/staff-test-set.md`).
- `tools/fetch_models.py`: downloads and verifies the model files (used by the Dockerfile and CI).
- `tools/export_voice_models.py`: the one-time ONNX export of the two speaker models with its parity
  gate (needs `requirements-export.txt`: PyTorch CPU; the Dockerfile's `voice-export` stage and CI).
- `tools/replay.py --voice-engine ecapa|redimnet2`: the same capture folder once per voice engine,
  for the engine comparison of section 12.
- `tools/lexy_lab/` with `tools/lexy-lab.ps1`: Lexy lab, local camera tests on a laptop (below).

## Lexy lab: local camera tests

A test tool for the owner's own Windows laptop and webcam. It calibrates the face-missing check
and compares the vision models without booking a Google Meet interview. It runs the watcher's REAL
code where it matters: the `pb_face` analyser (MediaPipe BlazeFace + Face Landmarker), the real
`FaceAbsentRule`, and the vision JPEG encoder of `engines/vlm.py`. Nothing here touches
production, the database or Fly.

**Start.** In Windows PowerShell (a launcher outside the repository calls
`tools/lexy-lab.ps1`, which picks `C:\tmp\m044\wv\Scripts\python.exe` unless
`$env:LEXY_LAB_PYTHON` is set, and sets `R1_WATCH_MODEL_DIR` to `C:\tmp\m044\models` when unset):

```powershell
C:\tmp\lexy-vision\lab.ps1 check
# if Windows refuses to run scripts:
powershell -ExecutionPolicy Bypass -File C:\tmp\lexy-vision\lab.ps1 check
```

**Keys** (only for `see`, `bakeoff`, `ask` and `talk`). The launcher `C:\tmp\lexy-vision\lab.ps1` loads
them into its PowerShell window by itself: `DEEPSEEK_API_KEY` from the hosting provider's secret
store (the API app's secrets), and the speech keys `SARVAM_API_KEY` and `INWORLD_API_KEY` when they are available. A key you set by hand
in the window takes precedence and is never replaced. Keys are never shown, logged or written to a
file, and the lab prints only which key NAMES are set. To set one by hand (never in a chat or a
file; it lasts until the window closes):

```powershell
$env:DEEPSEEK_API_KEY = '...'
$env:GEMINI_API_KEY = '...'
```

(`R1_WATCH_DEEPSEEK_API_KEY` and `R1_WATCH_GEMINI_API_KEY` work too.) The DeepSeek key the
launcher loads is production's: lab traffic uses the same DeepSeek account, its rate limits and its
bill, so keep bake-off repeats modest (the default 3, concurrency 4). Every mode that sends a
camera frame out prints one line first naming the company that receives it; `ask --no-model`
sends nothing (no answer and no scene note, unless `--vision` is given).

| Command | What it does |
|---|---|
| `lab.ps1 check` | Packages, model files, the colour camera (frame size, frames per second), a face on the last frame, microphone, key names, free disk. PASS / WARN / FAIL lines with the next step. |
| `lab.ps1 face` | Live calibration of the face-missing check with a preview window. Leave the view and come back; keys `f` = that trigger was false (you were in view), `m` = a miss (you were out and nothing fired), `q` = quit. Beeps when she would speak. |
| `lab.ps1 face --no-meet-like` | The same on the raw camera picture instead of the Meet-like one. |
| `lab.ps1 face --absent-s 1.0 --fps 10` | Other settings (defaults: `--absent-s 1.4 --fps 5 --coverage 0.75 --ratio 1.0 --repeat-s 10 --legs-ms 400`). |
| `lab.ps1 face --seconds 60 --no-window` | Unattended run that stops by itself. `--save-frames` keeps the frame at each trigger and line. |
| `lab.ps1 see` | One frame now to DeepSeek and Gemini; scene notes side by side with latency, tokens and cost. `--models deepseek`, `--image C:\path\photo.jpg`, `--dry-run` (no key, fake answers). |
| `lab.ps1 capture` | Asks a short scene card (people, glasses, top colour and type, facial hair, background, lighting, objects, a scene name), then saves 8 frames, one every 0.5 s, with `labels.json` under `C:\tmp\lexy-vision\lab-runs\labelled\<scene>`. Capture one scene per look: with and without glasses, different tops, out of view (people 0), a second person, dim light, backlit. |
| `lab.ps1 bakeoff` | Every labelled frame through `deepseek-flash` and `gemini-3.1-flash-lite`, 3 repeats each, identical settings (same prompt, 640 px and at most 150 KB JPEG, temperature 0, JSON output, 200 max tokens, 4 s timeout, no retries). Writes `report.md` and `results.csv`. `--px 960`, `--models deepseek,gemini,gemini35`, `--dry-run`. |
| `lab.ps1 ask` | Type "can you see me?" and similar; she answers from the camera facts. `--vision gemini` or `--vision none`; `--no-model` shows the facts and the true fallback line without any key, and sends no frame. The facts say `present` only while a face is in the newest sample, else `unknown` until the rule decides `absent`. This previews the wording only: it is not the production prompt or guard. |
| `lab.ps1 talk` | A hands-free spoken chat with Lexy while the camera watches, like a Meet interview (below). Speech to text is Sarvam `saaras:v4` when `SARVAM_API_KEY` is set, else the Windows recogniser; her voice is Inworld `inworld-tts-2` (voice Sarah) when `INWORLD_API_KEY` is set, else the Windows voice. Keys in the window: `f` false trigger, `m` miss, `q` quit. |
| `lab.ps1 talk --stt windows --tts windows` | Everything spoken stays on the laptop (only text and camera frames go to DeepSeek). |
| `lab.ps1 talk --headphones` | With headphones you may talk over her; an ordinary reply stops, a face line does not. Without, the microphone is off while she speaks and for 0.25 s after. |
| `lab.ps1 talk --mute --seconds 30 --no-window` | Synthesises and times her speech but plays nothing aloud (no output device opened). Also `--no-meet-like`, `--meet-kbps`, `--absent-s`, `--fps`, `--repeat-s 10`, `--note-every 10`, `--save-media` (keeps what you said as WAV and the note frames; needs 150 MB free). |
| `lab.ps1 talk --say "Hi, I'm Lexy."` | One line with the chosen voice; prints the time to first audio. Add `--mute` to keep it silent. |
| `lab.ps1 talk --check-stt` | One sentence from the microphone (or `--clip file.wav`, or with `--mute` a clip the Windows voice speaks, with the microphone closed) through the chosen recogniser; prints the timing. |
| `lab.ps1 talk --dry-run` | A scripted 60 s conversation with fakes on a virtual clock: no camera, microphone, speakers, key or network. |
| `lab.ps1 talk --no-compliments` | She gives no compliment at all (by default: at most one unprompted, see below). |
| `lab.ps1 voice` | Not built: same-microphone calibration needs the voice model, which is not on the laptop. |

Outputs go to `C:\tmp\lexy-vision\lab-runs\<yyyyMMdd-HHmmss>-<mode>\` (`--out` to change). No frame
is saved unless asked, and never with less than 150 MB free on the disk.

**What the `face` numbers mean.** Every camera frame is analysed on the raw picture (the ground
truth); five times a second the picture the rule sees goes to the real `FaceAbsentRule`.

- *Detection delay*: from the first raw frame with no face to the moment the rule fires. With
  `absent_s` 1.4 at 5 samples a second it is about 1.4 to 1.6 s. The raw picture counts as "face
  back" only after 3 face frames in a row, so one false face on a single frame (a poster, a
  detector glitch) does not move the time you left.
- *Verdict*: PASS needs a median time to her voice of at most 2.5 s, no misses and no false
  triggers (your `f` presses and the lab's own hint); flicker is reported with it.
- *Estimated time to her voice*: the detection delay plus `--legs-ms` (watcher to API to voice,
  400 ms assumed) plus 100 ms for a prepared clip. Target: median at most 2.5 s, and no misses.
  Recall's own video lag (unmeasured, design-v2 section C step b) comes on top in a real call.
- *Repeats*: a new line every `--repeat-s` after the previous one while the face stays away. A
  line due after the face is back is said in the past tense.
- *Rule end after the face is back*: how long the rule needs to see the face again (4 of 5 samples).
- *False triggers*: your `f` presses; *triggers while the raw picture still had a face* is the
  lab's own hint of the same.
- *Misses*: your `m` presses, plus *possible misses*: the raw picture had no face for about 2 s and
  nothing fired.
- *Flicker*: an episode that ended and restarted within 3 s.
- An episode with no face since the start of the run is not measured (nobody left).

**How `talk` behaves.** She opens, then answers each thing you say in one or two short sentences
from `deepseek-flash` (thinking off), streamed and spoken sentence by sentence. Every sentence goes
through the same reply check as `ask`, against the presence at the moment the sentence is ready, and
through a conversation-safe forbidden list (skin, age, gender, ethnicity, weight, body, health,
religion or headwear, a romantic register; only the offending clause is removed, ordinary words such
as "short", "old" or "calm" are fine). Once the face goes away nothing more of her reply is said: the
model call stops and sentences not yet playing are dropped. A camera question ("can you see me",
"what colour is my shirt", "how many people can you see" ...) adds the camera facts: presence and
the scene note, only a fresh one (a note older than 3 s is refreshed first; if that refresh fails
there is no note, never the old one). The facts go with that one message and are not kept in the
history. A camera answer is never silent: if the checks (or an accusation such as "is someone
helping you with the answers") empty it, she says the true line for the presence. With no face in
the newest sample she never says `present`. Her eyes are the real `FaceAbsentRule` at 5 samples a second (`--absent-s 1.4`); an
episode ends when 5 of the last 6 samples have a face, she thanks you once the face has been back
1 s, and a face lost again within 3 s continues the same episode. While the face is away she speaks
every time: a first line, then a different line 10 s after the end of her previous one, the past
tense if the face is back before she could speak, then a short thank-you and either her question
again or "you were saying, please go on". If you are talking she waits up to 1 s for a pause, then
speaks over you; if she is talking she waits up to 1 s, then cuts herself off. What you say while
out of view is written down but not answered, except a question, which gets a short true answer that
asks again. Two faces for 2 s and a scene note that sees other people: she asks once, as a question.
If the video stalls long enough for her closing line, the episode ends; when the video comes back
with the face still away, a new episode starts and she speaks again. Lost again right after her
thank-you: the next line comes at once, not after 10 s.
Her face lines are written by her model at start-up (one call, each line checked: at most 16 words,
a request, no accusation, no appearance words); when fewer lines than asked for came back, the fixed
lines are added so she never says the same line twice in a row; a fixed line alone is used only for
a kind that failed, and the log says which. No audio or frame is saved unless `--save-media`.

**Compliments in `talk`** (the owner's rules, 2026-12-17). She may give ONE light, professional
compliment per conversation unprompted, plus at most one more when answering a camera question, on
a different subject. Subjects: glasses, the top (colour or type), the background or room, the
lighting or set-up, the face in a friendly general way (a smile, "you look bright and fresh"), the
hair style, a beard or moustache, jewellery named generically (earrings, necklace, ring, watch,
bracelet) and the overall look ("you look sharp", "great posture"). Never skin, age, gender,
ethnicity, weight, body shape, size, height or a body part below the face, a romantic register,
disability or a medical device, religious dress or headwear, or anyone else in view. Only from a
valid scene note under 10 s old with `confidence: high`, the face present, one face and nobody else
in view, never during a face-missing episode and never with a face line or the second-person
question in the same turn. The turn's message lists what the note backs (`[compliment option: ...]`)
and she words it herself; after generation a deterministic check keeps a compliment only when its
subject was offered and its value matches the note (a "blue shirt" when the note says black, hair
when the note says covered, not visible or unsure, a smile without `smiling: yes`, jewellery that is
not listed: removed, the rest of the sentence stands). An unprompted offer is made on at most three
turns until she gives one. The scene note has the fields for this: `smiling` (yes, no, unsure),
`hair` (short, medium, long, tied_back, covered, not_visible, unsure), `accessories` (a list of
earrings, necklace, watch, ring, bracelet, or none or unsure), `overall_look` (formal, smart_casual,
casual, unsure), plus `facial_hair`; the bake-off reports them but they are not in its bar. Each
turn's record carries `compliment: {subject, unprompted}`; the summary counts them and the ones the
check removed. `--no-compliments` switches it off.

**What the `talk` numbers mean** (`transcript.jsonl` per turn, `summary.md` medians).

- *End of his speech*: the end of the last voiced microphone frame (Silero VAD), stamped when it
  was captured (the input latency the audio driver reports is taken off). Every "end of his speech"
  number includes the 0.7 s of silence that decides his turn is over.
- *-> text ready*: that wait plus the speech-to-text call (also shown alone).
- *-> her first token / first audio*: her model's first word; the first sentence starting to be
  HEARD (the output latency the driver reports is added; a driver that reports none adds nothing,
  and the summary prints what it reported). Ordinary turns and camera turns (which may include a
  fresh note) are separate rows.
- *Added delay of a fresh note*: the scene note taken first because the newest was older than 3 s.
- *Face left -> her voice*: the first face-less sample the rule counted to her first face line
  starting to play. *Face back -> acknowledgement*: the face's return to her thank-you. Both
  medians leave out the episodes you marked false (`f`); their number is shown.
- *Face lines*: by kind (first, repeat, past, ack, answer, stalled, close) and generated or fixed;
  *said over him* and *cut her own reply* count the 1 s cut-ins.
- *False triggers / misses*: your `f` and `m` presses.

**What the bake-off numbers mean.** Accuracy per field over valid notes where the label is known
("unsure" is not counted as right, and not as wrong); *confident-wrong* = a wrong answer in a note
marked `confidence: high`; valid-JSON rate over answered calls; errors include timeouts; latency
p50 and p95 over answered calls; cost per call and per 30-minute interview (200 calls) from the
price constants in `tools/lexy_lab/models.py` (DeepSeek at its peak price, off-peak shown too). The
bar: glasses at least 95%, top colour family at least 90%, facial hair at least 85%, one versus
two-or-more people at least 98%, face visible at least 97%, confident-wrong at most 3%, zero
forbidden-attribute mentions, valid JSON at least 99%, p50 at most 1.2 s, p95 at most 3 s, errors
at most 1%. A check with no labelled frames reads "n/a" and the model is INCOMPLETE. The last line
recommends DeepSeek if it passes, else Gemini if it passes, else neither (a dry run recommends
nothing). "One vs two-or-more people" compares your head-count of people with the note's
`other_people` (the note's `faces` also counts photos and screens). One untimed warm-up call per
model goes first, so connection setup is not in the latencies. Gemini's reasoning tokens (its
thinking cannot be switched off) are reported and costed as output, not counted as errors. A broken
`labels.json` is skipped with a WARN line.

**Honest limits.** A laptop camera is not Meet: the Meet-like mode only approximates Meet's
640x360 low-bitrate picture, the lab has no Recall lag, and the laptop's light and angle are not a
candidate's. The lab's numbers choose the model and the starting thresholds; one real staff-trial
call still confirms them before anything is switched on. Gemini 3 models cannot switch thinking off;
the bake-off runs them at `reasoning_effort: "minimal"` and says so in the report. The
`detail: low` image field is sent to both models; if one refuses it, run with `--detail none`.
In `talk`, speech to text runs once his turn has ended (production streams it), and each sentence
of hers starts playing when its whole audio has arrived (production streams the audio), so both add
a little time compared with a real call; the Windows recogniser is far less accurate than Sarvam.

## Models and licences

| File | Engine | Source (pinned) | Licence |
|---|---|---|---|
| `face_landmarker.task` | pb_face | storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1 | Apache-2.0 (MediaPipe model card) |
| `blaze_face_short_range.tflite` | pb_face | storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1 | Apache-2.0 (MediaPipe model card) |
| `silero_vad.onnx` | pb_vad | github.com/snakers4/silero-vad, tag v5.1.2 | MIT |
| `glintr100.onnx` (260,694,151 B, sha256 `a7933ea5...5c60`) | pb_identity_face | huggingface.co/fal/AuraFace-v1 at revision af6d057c | Apache-2.0 (model card + LICENSE.md); only this recognition file is fetched |
| `voice_ecapa.onnx` + `.json` (exported) | pb_identity_voice | speechbrain/spkrec-ecapa-voxceleb `embedding_model.ckpt` at revision 0f99f2d0 (sha256 `0575cb64...26a2`) | Apache-2.0 |
| `voice_redimnet2.onnx` + `.json` (exported) | pb_identity_voice | PalabraAI/redimnet2 release v1.0.0 `b3-vox2-lm.pt` (sha256 `02d14efd...a2`), code at commit c5bbe0b7 | MIT |

Checksums and sizes are in `models.json` (`models` for downloads, `exports` for the export sources);
nothing binary is committed. The exported files carry their own sha256, the parity numbers, the
source checksums and the library versions in their `.json` sidecar.

Licence notes: AuraFace-v1's repository also holds InsightFace detector, landmark and gender-age
files under the same Apache-2.0 file; those are not used (the watcher aligns with MediaPipe). The
recognition file keeps InsightFace's name `glintr100.onnx`, but the model card says AuraFace was
trained on commercially usable data. ReDimNet2's weights are release assets of the MIT-licensed
repository with no separate weights licence; only the VoxCeleb2-only variant is used (the VoxBlink2
variants are trained on research-only data). Both speaker models learned from VoxCeleb (CC BY 4.0).
Legal should confirm both before production use.

Python dependencies (all pinned in `requirements.txt`): aiohttp and its helpers (Apache-2.0 /
MIT), numpy (BSD-3), Pillow (MIT-CMU / HPND), PyAV `av` (BSD-3; bundles FFmpeg built as
"LGPL version 3 or later" without `--enable-nonfree`; the 19.0.2 wheel inspected on Windows also
bundles libx264, which is GPL-2.0+, so legal should confirm that running, not distributing, the
image is acceptable; the watcher only decodes), onnxruntime (MIT),
mediapipe (Apache-2.0) with opencv-contrib-python (Apache-2.0), matplotlib (PSF-style), absl-py,
flatbuffers, protobuf (Apache-2.0 / BSD-3), sounddevice (MIT; installed as a MediaPipe dependency but
never imported, see `engines/face.py: import_mediapipe`). Export stage only (never in the runtime
image): torch / torchaudio CPU (BSD-3), speechbrain (Apache-2.0), onnx (Apache-2.0), scipy (BSD-3).

## One-time setup (the owner, in his own terminal; secret NAMES only)

```bash
fly apps create project-hello-r1-watch --org <org>
fly secrets set -a project-hello-r1-watch \
  RECALL_WEBHOOK_SECRET=<copy of the API's> \
  R1_INTEGRITY_SERVICE_SECRET=<32+ chars, same value on project-hello-api> \
  R1_WATCH_INBOUND_SECRET=<32+ chars, different, same value on project-hello-api> \
  R1_WATCH_API_URL=https://project-hello-api.fly.dev \
  R1_WATCH_ALLOWED_HOSTS=<account id>.r2.cloudflarestorage.com \
  --stage
fly secrets set -a project-hello-api R1_INTEGRITY_SERVICE_SECRET=<same> R1_WATCH_INBOUND_SECRET=<same> --stage
fly tokens create deploy -a project-hello-r1-watch   # store as repository secret FLY_API_TOKEN_R1_WATCH
# also store R1_INTEGRITY_SERVICE_SECRET and R1_WATCH_INBOUND_SECRET (the same values) as repository
# secrets: the deploy workflow asks the API's /live before deploying and every machine's /v1/ready after
```

`R1_WATCH_ALLOWED_HOSTS` is only our own object store's endpoint host (the R2 endpoint the API's
recording storage uses; path-style links, so the bucket is not part of the host). Recall's media part
links need no entry: their downloads also accept the closed host classes the API accepts for them
(`recall.ai` and its subdomains, and Amazon S3 hosts, https only, no user name, no port but the
default, redirects refused; `r1_watch/transfer.py: recall_media_class`). Uploads and downloads of our
own store's links use the exact list only.

Then run the GitHub workflow "Deploy R1 watcher (Fly)" (manual, main only; type the app name),
check `fly scale count 2 -a project-hello-r1-watch`, and give the API `R1_WATCH_URL`
(`https://project-hello-r1-watch.fly.dev`) and `R1_WATCH_MACHINE_IDS` (from
`fly machine list -a project-hello-r1-watch`). The watcher refuses to start (exit 78, logged as
`r1_watch_config_invalid` with a closed word) while any required secret is missing or unusable.
