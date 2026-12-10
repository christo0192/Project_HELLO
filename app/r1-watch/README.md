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
   lowercase-UUID booking id, engines ready, capacity (12 sockets) and `POST /bind` with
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
   until the next wake or connection.

Rules run live: `face_absent`, `faces_multiple`, `still_face_in_view`,
`head_turned_while_speaking`, `eyes_away_while_speaking`, `speech_without_lip_movement`,
`other_participant_speech`, `candidate_unclear` (task B1) and the same-person rules
`voice_mismatch`, `face_mismatch`, `identity_after_rejoin` (task B2). Thresholds come from bind
(contracts section 7 defaults when missing or invalid). The post-call pass and compose are later
tasks: `/v1/postcall*` and `/v1/compose*` answer `501 {"error":"not_built"}`.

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
anything older than 24 h at start and on every idle tick. Nothing is uploaded (compose is task B3).

**Ephemeral disk.** Fly machines lose their root disk on stop, restart or deploy. The watcher does
not idle-exit while a capture younger than `R1_WATCH_CAPTURE_HOLD_S` (3 h) is on disk; after that,
or on any forced stop, the capture is gone and a multi-person call can only be composed from
Recall's 360p separate MP4 (design 1.3 last resort).

## Routes (contracts section 4)

| Route | Auth | Answer |
|---|---|---|
| `GET /healthz` | none | `200 ok` |
| `POST /v1/wake` | bearer `R1_WATCH_INBOUND_SECRET` | `202 {"waking":true}` |
| `GET /v1/ready` | bearer | `{"ready","version","machine","engines":{pb_face,pb_vad,pb_identity_face,pb_identity_voice}}` |
| `GET /v1/recall/<booking_id>/` | Recall signature + bind | websocket, 4 MiB message cap, 30 s heartbeat |
| `POST /v1/capture/delete` | bearer | deletes the booking's capture; `{"deleted":true}` (idempotent) |
| `/v1/postcall`, `/v1/postcall/<id>`, `/v1/compose`, `/v1/compose/<id>` | bearer | `501 {"error":"not_built"}` |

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
`identity_face` (AuraFace-v1), `identity_voice` (both exported speaker models; only where the export
ran, i.e. CI). CI exports the speaker models with PyTorch in a separate venv, sets
`R1_WATCH_REQUIRE_HEAVY=1` (a missing engine or model fails) and rejects a run with any skip.
Lint: `ruff check .` (config in `ruff.toml`).

## Tools

- `tools/fake_recall.py`: signs the upgrade like Recall and streams a capture folder
  (`messages.jsonl`, one Recall message per line) or a synthetic call into a watcher.
- `tools/replay.py`: runs the real pipeline over a capture folder and writes flags as JSONL
  (`--fake-engines` for fake-codec folders).
- `tools/score.py`: matches flags against labels per rule (recall, precision, delays). Skeleton for
  the section-12 evaluation.
- `tools/fetch_models.py`: downloads and verifies the model files (used by the Dockerfile and CI).
- `tools/export_voice_models.py`: the one-time ONNX export of the two speaker models with its parity
  gate (needs `requirements-export.txt`: PyTorch CPU; the Dockerfile's `voice-export` stage and CI).
- `tools/replay.py --voice-engine ecapa|redimnet2`: the same capture folder once per voice engine,
  for the engine comparison of section 12.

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
  R1_WATCH_ALLOWED_HOSTS=<the R2 endpoint host>,<Recall download hosts> \
  --stage
fly secrets set -a project-hello-api R1_INTEGRITY_SERVICE_SECRET=<same> R1_WATCH_INBOUND_SECRET=<same> --stage
fly tokens create deploy -a project-hello-r1-watch   # store as repository secret FLY_API_TOKEN_R1_WATCH
```

Then run the GitHub workflow "Deploy R1 watcher (Fly)" (manual, main only; type the app name),
check `fly scale count 2 -a project-hello-r1-watch`, and give the API `R1_WATCH_URL`
(`https://project-hello-r1-watch.fly.dev`) and `R1_WATCH_MACHINE_IDS` (from
`fly machine list -a project-hello-r1-watch`). The watcher refuses to start (exit 78, logged as
`r1_watch_config_invalid` with a closed word) while any required secret is missing or unusable.
