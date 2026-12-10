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

Rules run live in this task: `face_absent`, `faces_multiple`, `still_face_in_view`,
`head_turned_while_speaking`, `eyes_away_while_speaking`, `speech_without_lip_movement`,
`other_participant_speech`, `candidate_unclear`. Thresholds come from bind (contracts section 7
defaults when missing or invalid). Identity engines, the post-call pass, compose and capture are
later tasks: `/v1/postcall*` and `/v1/compose*` answer `501 {"error":"not_built"}`, and
`/v1/capture/delete` answers `{"deleted":true}` because no capture exists yet.

## Routes (contracts section 4)

| Route | Auth | Answer |
|---|---|---|
| `GET /healthz` | none | `200 ok` |
| `POST /v1/wake` | bearer `R1_WATCH_INBOUND_SECRET` | `202 {"waking":true}` |
| `GET /v1/ready` | bearer | `{"ready","version","machine","engines":{pb_face,pb_vad,pb_identity_face,pb_identity_voice}}` |
| `GET /v1/recall/<booking_id>/` | Recall signature + bind | websocket, 4 MiB message cap, 30 s heartbeat |
| `POST /v1/capture/delete` | bearer | `{"deleted":true}` |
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
deterministic fakes (`r1_watch/testing.py`). Tests marked `heavy` need the native engines and the
models; CI sets `R1_WATCH_REQUIRE_HEAVY=1`, which turns a missing engine or model into a failure,
and rejects a run with any skip. Lint: `ruff check .` (config in `ruff.toml`).

## Tools

- `tools/fake_recall.py`: signs the upgrade like Recall and streams a capture folder
  (`messages.jsonl`, one Recall message per line) or a synthetic call into a watcher.
- `tools/replay.py`: runs the real pipeline over a capture folder and writes flags as JSONL
  (`--fake-engines` for fake-codec folders).
- `tools/score.py`: matches flags against labels per rule (recall, precision, delays). Skeleton for
  the section-12 evaluation.
- `tools/fetch_models.py`: downloads and verifies the model files (used by the Dockerfile and CI).

## Models and licences

| File | Engine | Source (pinned) | Licence |
|---|---|---|---|
| `face_landmarker.task` | pb_face | storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1 | Apache-2.0 (MediaPipe model card) |
| `blaze_face_short_range.tflite` | pb_face | storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1 | Apache-2.0 (MediaPipe model card) |
| `silero_vad.onnx` | pb_vad | github.com/snakers4/silero-vad, tag v5.1.2 | MIT |

Checksums and sizes are in `models.json`; nothing binary is committed.

Python dependencies (all pinned in `requirements.txt`): aiohttp and its helpers (Apache-2.0 /
MIT), numpy (BSD-3), Pillow (MIT-CMU / HPND), PyAV `av` (BSD-3; bundles FFmpeg built as
"LGPL version 3 or later" without `--enable-nonfree`; the 19.0.2 wheel inspected on Windows also
bundles libx264, which is GPL-2.0+, so legal should confirm that running, not distributing, the
image is acceptable; the watcher only decodes), onnxruntime (MIT),
mediapipe (Apache-2.0) with opencv-contrib-python (Apache-2.0), matplotlib (PSF-style), absl-py,
flatbuffers, protobuf (Apache-2.0 / BSD-3), sounddevice (MIT).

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
